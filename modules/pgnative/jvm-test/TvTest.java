import expo.modules.pgnative.TvServer;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

/** Le serveur qui passe les photos et vidéos à la télé : jetons, reprise (Range), télé seule servie. */
public class TvTest {
  static int fails = 0;

  static void check(String what, boolean ok) {
    System.out.println((ok ? "ok   " : "FAUX ") + what);
    if (!ok) fails++;
  }

  static TvServer.Media media(byte[] data, boolean video) {
    return new TvServer.Media() {
      public String mime() { return video ? "video/mp4" : "image/jpeg"; }
      public long size() { return data.length; }
      public boolean video() { return video; }
      public int read(long offset, byte[] buf, int len) {
        int n = (int) Math.min(len, data.length - offset);
        if (n <= 0) return -1;
        // Comme SMB : jamais plus de 1000 octets d'un coup.
        n = Math.min(n, 1000);
        System.arraycopy(data, (int) offset, buf, 0, n);
        return n;
      }
      public void close() {}
    };
  }

  /** Code, en-têtes (minuscules) et corps d'une requête brute. */
  static Object[] ask(int port, String method, String path, String range) throws IOException {
    try (Socket s = new Socket("127.0.0.1", port)) {
      s.setSoTimeout(3000);
      String req = method + " " + path + " HTTP/1.1\r\nHost: x\r\n" + (range == null ? "" : "Range: " + range + "\r\n") + "\r\n";
      s.getOutputStream().write(req.getBytes(StandardCharsets.ISO_8859_1));
      byte[] all = s.getInputStream().readAllBytes();
      String text = new String(all, StandardCharsets.ISO_8859_1);
      int end = text.indexOf("\r\n\r\n");
      if (end < 0) return new Object[] {0, new HashMap<String, String>(), new byte[0]};
      String[] lines = text.substring(0, end).split("\r\n");
      Map<String, String> h = new HashMap<>();
      for (int i = 1; i < lines.length; i++) {
        int k = lines[i].indexOf(':');
        h.put(lines[i].substring(0, k).trim().toLowerCase(), lines[i].substring(k + 1).trim());
      }
      return new Object[] {Integer.parseInt(lines[0].split(" ")[1]), h, Arrays.copyOfRange(all, end + 4, all.length)};
    } catch (SocketException e) {
      return new Object[] {-1, new HashMap<String, String>(), new byte[0]};
    }
  }

  public static void main(String[] a) throws Exception {
    byte[] video = new byte[3_000_000];
    new Random(1).nextBytes(video);
    byte[] photo = new byte[45_000];
    new Random(2).nextBytes(photo);
    Map<String, byte[]> files = new HashMap<>();
    files.put("video0123456789ab", video);
    files.put("photo0123456789ab", photo);
    TvServer s = new TvServer(0, InetAddress.getByName("127.0.0.1"),
        token -> files.containsKey(token) ? media(files.get(token), token.startsWith("video")) : null);
    int port = s.port();

    Object[] r = ask(port, "GET", "/m/photo0123456789ab.jpg", null);
    check("personne n'est servi tant qu'aucune télé n'est choisie", (int) r[0] <= 0);
    s.allow("192.168.1.50");
    r = ask(port, "GET", "/m/photo0123456789ab.jpg", null);
    check("une autre machine que la télé est refusée", (int) r[0] <= 0);
    s.allow("127.0.0.1");

    r = ask(port, "GET", "/m/photo0123456789ab.jpg", null);
    @SuppressWarnings("unchecked") Map<String, String> h = (Map<String, String>) r[1];
    check("photo entière : 200, image/jpeg, identique", (int) r[0] == 200 && "image/jpeg".equals(h.get("content-type")) && Arrays.equals((byte[]) r[2], photo));
    check("photo : mode Interactive (DLNA)", "Interactive".equals(h.get("transfermode.dlna.org")));

    r = ask(port, "GET", "/m/video0123456789ab", "bytes=1000000-1999999");
    h = (Map<String, String>) r[1];
    check("vidéo reprise au milieu : 206 et bon morceau", (int) r[0] == 206
        && Arrays.equals((byte[]) r[2], Arrays.copyOfRange(video, 1_000_000, 2_000_000))
        && "bytes 1000000-1999999/3000000".equals(h.get("content-range")));
    check("vidéo : mode Streaming (DLNA)", "Streaming".equals(h.get("transfermode.dlna.org")));

    r = ask(port, "GET", "/m/video0123456789ab", "bytes=2999000-");
    check("jusqu'à la fin : 1000 derniers octets", (int) r[0] == 206 && Arrays.equals((byte[]) r[2], Arrays.copyOfRange(video, 2_999_000, 3_000_000)));
    r = ask(port, "GET", "/m/video0123456789ab", "bytes=-500");
    check("les 500 derniers octets (bytes=-500)", (int) r[0] == 206 && Arrays.equals((byte[]) r[2], Arrays.copyOfRange(video, 2_999_500, 3_000_000)));
    r = ask(port, "GET", "/m/video0123456789ab", "bytes=5000000-");
    check("au-delà de la fin : 416", (int) r[0] == 416);
    r = ask(port, "HEAD", "/m/video0123456789ab", null);
    h = (Map<String, String>) r[1];
    check("HEAD : taille annoncée, pas de corps", (int) r[0] == 200 && "3000000".equals(h.get("content-length")) && ((byte[]) r[2]).length == 0);
    check("jeton inconnu : 404", (int) ask(port, "GET", "/m/inconnu0123456789", null)[0] == 404);
    check("autre chemin : 404", (int) ask(port, "GET", "/../etc/passwd", null)[0] == 404);
    check("POST : 405", (int) ask(port, "POST", "/m/photo0123456789ab", null)[0] == 405);
    s.stop();
    System.out.println(fails == 0 ? "Tout est bon." : fails + " échec(s).");
    System.exit(fails == 0 ? 0 : 1);
  }
}
