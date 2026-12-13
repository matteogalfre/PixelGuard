package expo.modules.pgnative;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Le serveur qui donne les photos et vidéos du PC à la télé (DLNA). La télé ne parle pas SMB :
 * elle demande une adresse web au téléphone, qui lit le fichier sur le PC (ou la photo déjà
 * préparée) et la lui passe. Il ne sert que les fichiers choisis (« /m/jeton »), seulement à
 * l'adresse de la télé, et sait reprendre au milieu d'une vidéo (Range).
 */
public final class TvServer {
  /** Un fichier à servir : préparé sur le téléphone (photo) ou lu sur le PC au fil de l'eau (vidéo). */
  public interface Media {
    String mime();

    long size();

    boolean video();

    /** Au plus `len` octets à partir de `offset` dans `buf` ; le nombre lu, 0 ou moins à la fin. */
    int read(long offset, byte[] buf, int len) throws IOException;

    void close();
  }

  /** Le fichier d'un jeton, ou null s'il n'existe pas (ou plus). */
  public interface Catalog {
    Media open(String token) throws IOException;
  }

  /** Temps accordé pour recevoir la demande ; l'envoi, lui, peut durer tant qu'il avance. */
  static final int HEAD_MS = 5000;
  /**
   * Une écriture vers la télé qui n'avance plus depuis ce délai : la télé a disparu (éteinte,
   * sortie du Wi-Fi). Java n'a pas de délai d'envoi : sans ça, le fil et le fichier resteraient
   * pris pour toujours. Une télé en pause cesse aussi de lire : 10 minutes, pour qu'une pause
   * ordinaire ne coupe pas la vidéo (toutes les télés ne redemandent pas la suite en repartant).
   * Six fils servent la télé : un pris 10 minutes par une télé disparue ne gêne pas les autres.
   */
  static final int WRITE_MS = 10 * 60_000;
  /** Le chien de garde passe toutes les 5 s au plus. */
  static final int WATCH_MS = 5000;
  static final int CHUNK = 256 * 1024;
  /** Écrit par morceaux de 64 Ko : chacun qui passe prouve que la télé lit encore. */
  private static final int PIECE = 64 * 1024;
  /** Six envois à la fois, huit demandes en attente : au-delà, la connexion est refusée. */
  private static final int WORKERS = 6;
  private static final int QUEUE = 8;

  private static final Pattern TOKEN = Pattern.compile("^/m/([A-Za-z0-9_-]{8,64})(?:\\.[A-Za-z0-9]{1,5})?$");
  private static final Pattern RANGE = Pattern.compile("^bytes=(\\d*)-(\\d*)$");

  private final ServerSocket socket;
  private final Catalog catalog;
  // File bornée : sans borne, une télé qui ouvre des connexions en rafale les empilerait sans fin
  // derrière six envois bloqués, et le refus (RejectedExecutionException) n'arriverait jamais.
  private final ThreadPoolExecutor workers = new ThreadPoolExecutor(WORKERS, WORKERS, 0L, TimeUnit.MILLISECONDS,
      new ArrayBlockingQueue<Runnable>(QUEUE), r -> {
        Thread t = new Thread(r, "pixelguard-tv-req");
        t.setDaemon(true);
        return t;
      });
  /** Les connexions ouvertes, pour les fermer à l'arrêt et surveiller leurs envois. */
  private final Set<Conn> clients = Collections.newSetFromMap(new ConcurrentHashMap<Conn, Boolean>());
  private final int stallMs;
  private final Thread watchdog;
  private volatile boolean running = true;
  /** La seule adresse servie (la télé choisie) ; null : personne. */
  private volatile String allowed;

  public TvServer(int port, InetAddress bind, Catalog catalog) throws IOException {
    this(port, bind, catalog, WRITE_MS);
  }

  /** `stallMs` : délai après lequel un envoi bloqué est coupé (raccourci pour les tests). */
  public TvServer(int port, InetAddress bind, Catalog catalog, int stallMs) throws IOException {
    ServerSocket s;
    try {
      s = new ServerSocket(port, 16, bind);
    } catch (IOException e) {
      s = new ServerSocket(0, 16, bind);
    }
    socket = s;
    this.catalog = catalog;
    this.stallMs = Math.max(1, stallMs);
    Thread t = new Thread(this::loop, "pixelguard-tv");
    t.setDaemon(true);
    t.start();
    watchdog = new Thread(this::watch, "pixelguard-tv-watch");
    watchdog.setDaemon(true);
    watchdog.start();
  }

  public int port() {
    return socket.getLocalPort();
  }

  public void allow(String ip) {
    allowed = ip;
  }

  /**
   * Ferme tout, envois en cours compris : couper la socket est le seul moyen de débloquer un fil
   * qui écrit vers la télé (une interruption n'y fait rien).
   */
  public synchronized void stop() {
    running = false;
    try {
      socket.close();
    } catch (IOException ignored) {
    }
    // Dans cet ordre : une connexion acceptée juste avant est soit déjà dans `clients` (fermée
    // ci-dessous), soit refusée par le pool arrêté (fermée par loop).
    workers.shutdownNow();
    watchdog.interrupt();
    for (Conn conn : clients) conn.kill();
    clients.clear();
  }

  private void loop() {
    while (running) {
      final Socket c;
      try {
        c = socket.accept();
      } catch (IOException e) {
        if (!running) return;
        continue;
      }
      String from = c.getInetAddress() == null ? null : c.getInetAddress().getHostAddress();
      String ok = allowed;
      if (ok == null || !ok.equals(from)) {
        try {
          c.close();
        } catch (IOException ignored) {
        }
        continue;
      }
      final Conn conn = new Conn(c);
      clients.add(conn);
      try {
        workers.execute(() -> serve(conn));
      } catch (RejectedExecutionException e) {
        // Trop de demandes à la fois, ou serveur arrêté : la télé redemandera.
        clients.remove(conn);
        conn.kill();
      }
    }
  }

  private void serve(Conn conn) {
    try (Socket client = conn.socket) {
      client.setSoTimeout(HEAD_MS);
      InputStream in = client.getInputStream();
      Request req = readRequest(in);
      respond(catalog, req, conn);
    } catch (Exception ignored) {
      // La télé coupe souvent la connexion (photo suivante, avance dans la vidéo) : normal. Et rien
      // de ce qu'elle envoie (en-tête bizarre, fichier illisible) ne doit faire tomber l'appli :
      // une exception qui sortirait de ce fil la fermerait. On ferme la connexion, c'est tout.
    } finally {
      clients.remove(conn);
    }
  }

  /** Ferme les connexions dont l'envoi n'avance plus depuis `stallMs`. */
  private void watch() {
    long limit = stallMs * 1_000_000L;
    long period = Math.max(50, Math.min(WATCH_MS, stallMs / 3));
    while (running) {
      try {
        Thread.sleep(period);
      } catch (InterruptedException e) {
        return;
      }
      long now = System.nanoTime();
      for (Conn conn : clients) {
        if (conn.stalled(now, limit)) conn.kill();
      }
    }
  }

  /**
   * Une connexion de la télé, et son flux d'envoi surveillé : on note quand chaque écriture
   * commence et finit. Une écriture qui ne finit pas veut dire que la télé ne lit plus.
   */
  static final class Conn extends OutputStream {
    final Socket socket;
    private OutputStream out;
    private volatile long since;
    private volatile boolean writing;

    Conn(Socket socket) {
      this.socket = socket;
    }

    private OutputStream out() throws IOException {
      if (out == null) out = socket.getOutputStream();
      return out;
    }

    @Override
    public void write(int b) throws IOException {
      write(new byte[] {(byte) b}, 0, 1);
    }

    @Override
    public void write(byte[] b, int off, int len) throws IOException {
      OutputStream o = out();
      while (len > 0) {
        int n = Math.min(len, PIECE);
        // `since` d'abord : le chien de garde qui voit `writing` voit aussi la bonne heure.
        since = System.nanoTime();
        writing = true;
        try {
          o.write(b, off, n);
        } finally {
          writing = false;
        }
        off += n;
        len -= n;
      }
    }

    @Override
    public void flush() throws IOException {
      out().flush();
    }

    boolean stalled(long now, long limit) {
      return writing && now - since > limit;
    }

    void kill() {
      try {
        socket.close();
      } catch (IOException ignored) {
      }
    }
  }

  /** Une demande : méthode, chemin et en-têtes (noms en minuscules). */
  static final class Request {
    final String method;
    final String path;
    final Map<String, String> headers;

    Request(String method, String path, Map<String, String> headers) {
      this.method = method;
      this.path = path;
      this.headers = headers;
    }
  }

  static Request readRequest(InputStream in) throws IOException {
    ByteArrayOutputStream head = new ByteArrayOutputStream();
    long deadline = System.nanoTime() + HEAD_MS * 1_000_000L;
    int a = -1, b = -1, c = -1, d;
    while (head.size() < 16384 && (d = in.read()) >= 0) {
      if (System.nanoTime() > deadline) throw new IOException("Demande trop lente");
      head.write(d);
      if (a == '\r' && b == '\n' && c == '\r' && d == '\n') break;
      a = b;
      b = c;
      c = d;
    }
    String[] lines = new String(head.toByteArray(), StandardCharsets.ISO_8859_1).split("\r\n");
    String[] first = lines.length > 0 ? lines[0].split(" ") : new String[0];
    Map<String, String> headers = new HashMap<>();
    for (int i = 1; i < lines.length; i++) {
      int k = lines[i].indexOf(':');
      if (k > 0) headers.put(lines[i].substring(0, k).trim().toLowerCase(Locale.ROOT), lines[i].substring(k + 1).trim());
    }
    String path = first.length > 1 ? first[1] : "/";
    int q = path.indexOf('?');
    if (q >= 0) path = path.substring(0, q);
    return new Request(first.length > 0 ? first[0] : "", path, headers);
  }

  /**
   * Un nombre de l'en-tête Range (des chiffres seulement, vu l'expression). Trop grand pour un
   * long (« bytes=99999999999999999999- ») : Long.parseLong lèverait, et l'appli tomberait. On le
   * prend pour le plus grand possible : un début au-delà du fichier donne 416, une fin au-delà est
   * ramenée à la fin du fichier, « les N derniers » donne tout le fichier.
   */
  private static long number(String digits) {
    try {
      return Long.parseLong(digits);
    } catch (NumberFormatException e) {
      return Long.MAX_VALUE;
    }
  }

  /** [début, fin] inclus d'une demande « Range », ou null : tout le fichier. Fin à -1 : invalide. */
  static long[] range(String header, long size) {
    if (header == null) return null;
    Matcher m = RANGE.matcher(header.trim());
    if (!m.matches() || size <= 0) return null;
    String from = m.group(1);
    String to = m.group(2);
    long start;
    long end;
    if (from.isEmpty()) {
      if (to.isEmpty()) return null;
      long n = number(to);
      start = Math.max(0, size - n);
      end = size - 1;
    } else {
      start = number(from);
      end = to.isEmpty() ? size - 1 : Math.min(number(to), size - 1);
    }
    if (start >= size || start > end) return new long[] {start, -1};
    return new long[] {start, end};
  }

  /** Les en-têtes que les télés DLNA attendent : lecture en flux pour une vidéo, d'un coup pour une photo. */
  static String dlna(Media m) {
    if (m.video()) {
      return "transferMode.dlna.org: Streaming\r\n"
          + "contentFeatures.dlna.org: DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000\r\n";
    }
    return "transferMode.dlna.org: Interactive\r\n"
        + "contentFeatures.dlna.org: DLNA.ORG_PN=JPEG_LRG;DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=00f00000000000000000000000000000\r\n";
  }

  static void respond(Catalog catalog, Request req, OutputStream out) throws IOException {
    boolean head = req.method.equals("HEAD");
    if (!head && !req.method.equals("GET")) {
      write(out, "405 Method Not Allowed", "Allow: GET, HEAD\r\nContent-Length: 0\r\n");
      return;
    }
    Matcher m = TOKEN.matcher(req.path);
    Media media = m.matches() ? catalog.open(m.group(1)) : null;
    if (media == null) {
      write(out, "404 Not Found", "Content-Length: 0\r\n");
      return;
    }
    try {
      long size = media.size();
      long[] r = range(req.headers.get("range"), size);
      if (r != null && r[1] < 0) {
        write(out, "416 Range Not Satisfiable", "Content-Range: bytes */" + size + "\r\nContent-Length: 0\r\n");
        return;
      }
      long start = r == null ? 0 : r[0];
      long end = r == null ? size - 1 : r[1];
      long length = Math.max(0, end - start + 1);
      StringBuilder h = new StringBuilder();
      h.append("Content-Type: ").append(media.mime()).append("\r\n");
      h.append("Accept-Ranges: bytes\r\n");
      h.append(dlna(media));
      h.append("Content-Length: ").append(length).append("\r\n");
      if (r != null) h.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(size).append("\r\n");
      write(out, r == null ? "200 OK" : "206 Partial Content", h.toString());
      if (head) return;
      byte[] buf = new byte[CHUNK];
      long at = start;
      while (at <= end) {
        int want = (int) Math.min(buf.length, end - at + 1);
        int n = media.read(at, buf, want);
        if (n <= 0) throw new IOException("Fichier plus court que prévu");
        out.write(buf, 0, n);
        at += n;
      }
      out.flush();
    } finally {
      media.close();
    }
  }

  private static void write(OutputStream out, String status, String headers) throws IOException {
    String text = "HTTP/1.1 " + status + "\r\n" + headers + "Cache-Control: no-store\r\nConnection: close\r\n\r\n";
    out.write(text.getBytes(StandardCharsets.ISO_8859_1));
    out.flush();
  }
}
