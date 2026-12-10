package expo.modules.pgnative;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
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

  /** Temps accordé pour recevoir la demande ; l'envoi lui-même peut durer (vidéo en pause). */
  static final int HEAD_MS = 5000;
  static final int WRITE_MS = 30000;
  static final int CHUNK = 256 * 1024;

  private static final Pattern TOKEN = Pattern.compile("^/m/([A-Za-z0-9_-]{8,64})(?:\\.[A-Za-z0-9]{1,5})?$");
  private static final Pattern RANGE = Pattern.compile("^bytes=(\\d*)-(\\d*)$");

  private final ServerSocket socket;
  private final Catalog catalog;
  private final ExecutorService workers = Executors.newFixedThreadPool(6, r -> {
    Thread t = new Thread(r, "pixelguard-tv-req");
    t.setDaemon(true);
    return t;
  });
  private volatile boolean running = true;
  /** La seule adresse servie (la télé choisie) ; null : personne. */
  private volatile String allowed;

  public TvServer(int port, InetAddress bind, Catalog catalog) throws IOException {
    ServerSocket s;
    try {
      s = new ServerSocket(port, 16, bind);
    } catch (IOException e) {
      s = new ServerSocket(0, 16, bind);
    }
    socket = s;
    this.catalog = catalog;
    Thread t = new Thread(this::loop, "pixelguard-tv");
    t.setDaemon(true);
    t.start();
  }

  public int port() {
    return socket.getLocalPort();
  }

  public void allow(String ip) {
    allowed = ip;
  }

  public synchronized void stop() {
    running = false;
    try {
      socket.close();
    } catch (IOException ignored) {
    }
    workers.shutdownNow();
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
      try {
        workers.execute(() -> {
          try (Socket client = c) {
            client.setSoTimeout(HEAD_MS);
            InputStream in = client.getInputStream();
            Request req = readRequest(in);
            client.setSoTimeout(WRITE_MS);
            respond(catalog, req, client.getOutputStream());
          } catch (IOException ignored) {
            // La télé coupe souvent la connexion (photo suivante, avance dans la vidéo) : normal.
          }
        });
      } catch (RejectedExecutionException e) {
        try {
          c.close();
        } catch (IOException ignored) {
        }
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
      long n = Long.parseLong(to);
      start = Math.max(0, size - n);
      end = size - 1;
    } else {
      start = Long.parseLong(from);
      end = to.isEmpty() ? size - 1 : Math.min(Long.parseLong(to), size - 1);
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
