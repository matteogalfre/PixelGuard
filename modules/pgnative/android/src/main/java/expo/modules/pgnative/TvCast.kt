package expo.modules.pgnative

import android.content.Context
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Network
import android.net.wifi.WifiManager
import com.hierynomus.smbj.share.DiskShare
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.UUID
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Les photos du PC sur la télé (DLNA). Le téléphone cherche la télé sur le Wi-Fi (SSDP), lui
 * parle en HTTP (SOAP) et lui sert les fichiers avec TvServer :
 * - une photo est lue sur le PC puis réduite à la taille d'un écran 4K, en JPEG (la télé
 *   l'affiche vite, et le HEIC ou une très grande photo passent quand même) ;
 * - une vidéo est lue sur le PC au fil de ce que la télé demande, sans copie sur le téléphone ;
 * - les photos et vidéos du téléphone lui-même passent de la même façon, depuis la galerie.
 */
internal class TvCast(
  private val context: () -> Context,
  private val share: () -> DiskShare,
  private val maxRead: () -> Int,
) {
  private sealed class Entry
  private class Local(val file: File) : Entry()
  private class Remote(val path: String, val size: Long, val mime: String) : Entry()
  private class Phone(val uri: android.net.Uri, val size: Long, val mime: String) : Entry()

  private val entries = LinkedHashMap<String, Entry>()
  private val lock = Any()
  private var server: TvServer? = null
  private var boundIp: String? = null

  private fun dir() = File(context().cacheDir, "pg-tv").apply { mkdirs() }

  /** Démarre (ou garde) le serveur sur l'adresse Wi-Fi du téléphone, ouvert à la seule télé `tvIp`. */
  fun start(bind: Inet4Address, tvIp: String): Map<String, Any?> = synchronized(lock) {
    if (server != null && boundIp != bind.hostAddress) {
      server?.stop()
      server = null
    }
    val s = server ?: TvServer(8810, bind) { token -> open(token) }.also {
      server = it
      boundIp = bind.hostAddress
    }
    s.allow(tvIp)
    mapOf("ip" to bind.hostAddress, "port" to s.port())
  }

  fun stop() {
    synchronized(lock) {
      server?.stop()
      server = null
      boundIp = null
      entries.clear()
    }
    File(context().cacheDir, "pg-tv").deleteRecursively()
  }

  /**
   * Prépare un fichier du PC pour la télé. Renvoie son jeton (adresse /m/jeton) et, pour une
   * photo, l'image préparée (à montrer aussi sur le téléphone).
   */
  fun prepare(path: String, size: Long, video: Boolean): Map<String, Any?> {
    val token = UUID.randomUUID().toString().replace("-", "")
    if (video) {
      val mime = videoMime(path)
      remember(token, Remote(path, size, mime))
      return mapOf("token" to token, "uri" to null, "mime" to mime, "size" to size.toDouble(), "width" to 0, "height" to 0)
    }
    if (size > 200L shl 20) throw PgError("TOO_BIG", "Trop lourd pour la télé")
    val folder = dir()
    val src = File(folder, "src-$token")
    val out = File(folder, "$token.jpg")
    var w = 0
    var h = 0
    try {
      FileOutputStream(src).use { SmbCore.download(share(), path, size, maxRead(), it, { }, { false }) }
      val bmp = try {
        decodeFit(ImageDecoder.createSource(src), 3840, 2160)
      } catch (e: OutOfMemoryError) {
        decodeFit(ImageDecoder.createSource(src), 1920, 1080)
      }
      w = bmp.width
      h = bmp.height
      FileOutputStream(out).use { bmp.compress(Bitmap.CompressFormat.JPEG, 90, it) }
      bmp.recycle()
    } catch (e: PgError) {
      out.delete()
      throw e
    } catch (e: IOException) {
      out.delete()
      throw e
    } catch (e: Exception) {
      out.delete()
      throw PgError("PREVIEW", "Impossible d'ouvrir cette photo")
    } finally {
      src.delete()
    }
    remember(token, Local(out))
    return mapOf(
      "token" to token,
      "uri" to android.net.Uri.fromFile(out).toString(),
      "mime" to "image/jpeg",
      "size" to out.length().toDouble(),
      "width" to w,
      "height" to h,
    )
  }

  /**
   * Pareil pour une photo ou une vidéo du téléphone (adresse de la galerie, content://media/…) :
   * la photo est réduite en JPEG, la vidéo est servie telle quelle depuis la galerie.
   */
  fun prepareLocal(uriString: String, size: Long, video: Boolean): Map<String, Any?> {
    val uri = android.net.Uri.parse(uriString)
    if (uri.scheme != "content" || uri.authority != "media") throw PgError("TV", "Pas une photo de la galerie")
    val resolver = context().contentResolver
    val token = UUID.randomUUID().toString().replace("-", "")
    if (video) {
      val mime = resolver.getType(uri)?.takeIf { it.startsWith("video/") } ?: "video/mp4"
      remember(token, Phone(uri, size, mime))
      return mapOf("token" to token, "uri" to null, "mime" to mime, "size" to size.toDouble(), "width" to 0, "height" to 0)
    }
    val out = File(dir(), "$token.jpg")
    var w = 0
    var h = 0
    try {
      val bmp = try {
        decodeFit(ImageDecoder.createSource(resolver, uri), 3840, 2160)
      } catch (e: OutOfMemoryError) {
        decodeFit(ImageDecoder.createSource(resolver, uri), 1920, 1080)
      }
      w = bmp.width
      h = bmp.height
      FileOutputStream(out).use { bmp.compress(Bitmap.CompressFormat.JPEG, 90, it) }
      bmp.recycle()
    } catch (e: Exception) {
      out.delete()
      throw PgError("PREVIEW", "Impossible d'ouvrir cette photo")
    }
    remember(token, Local(out))
    return mapOf(
      "token" to token,
      "uri" to android.net.Uri.fromFile(out).toString(),
      "mime" to "image/jpeg",
      "size" to out.length().toDouble(),
      "width" to w,
      "height" to h,
    )
  }

  /** Garde les 16 derniers fichiers préparés : la photo affichée, les suivantes et quelques précédentes. */
  private fun remember(token: String, e: Entry) {
    val dropped = ArrayList<Entry>()
    synchronized(lock) {
      entries[token] = e
      while (entries.size > 16) {
        val first = entries.keys.first()
        entries.remove(first)?.let { dropped.add(it) }
      }
    }
    for (d in dropped) if (d is Local) d.file.delete()
  }

  private fun open(token: String): TvServer.Media? {
    val e = synchronized(lock) { entries[token] } ?: return null
    return when (e) {
      is Local -> {
        if (!e.file.isFile) return null
        val raf = RandomAccessFile(e.file, "r")
        object : TvServer.Media {
          override fun mime() = "image/jpeg"
          override fun size() = raf.length()
          override fun video() = false
          override fun read(offset: Long, buf: ByteArray, len: Int): Int {
            raf.seek(offset)
            return raf.read(buf, 0, len)
          }
          override fun close() = try { raf.close() } catch (_: Exception) {}
        }
      }
      is Phone -> {
        val pfd = try {
          context().contentResolver.openFileDescriptor(e.uri, "r")
        } catch (x: Exception) {
          null
        } ?: return null
        val channel = java.io.FileInputStream(pfd.fileDescriptor).channel
        val size = if (pfd.statSize > 0) pfd.statSize else e.size
        object : TvServer.Media {
          override fun mime() = e.mime
          override fun size() = size
          override fun video() = true
          override fun read(offset: Long, buf: ByteArray, len: Int): Int =
            channel.read(java.nio.ByteBuffer.wrap(buf, 0, len), offset)
          override fun close() {
            try { channel.close() } catch (_: Exception) {}
            try { pfd.close() } catch (_: Exception) {}
          }
        }
      }
      is Remote -> {
        val f = try {
          SmbCore.openRead(share(), e.path)
        } catch (x: Exception) {
          throw IOException("PC injoignable", x)
        } ?: return null
        val chunk = max(4096, min(TvServer.CHUNK, maxRead()))
        object : TvServer.Media {
          override fun mime() = e.mime
          override fun size() = e.size
          override fun video() = true
          override fun read(offset: Long, buf: ByteArray, len: Int): Int = try {
            SmbCore.readOpen(f, buf, offset, min(len, chunk))
          } catch (x: Exception) {
            throw IOException("Lecture coupée", x)
          }
          override fun close() = try { f.close() } catch (_: Exception) {}
        }
      }
    }
  }

  companion object {
    fun videoMime(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
      "mov" -> "video/quicktime"
      "3gp", "3g2" -> "video/3gpp"
      "mkv" -> "video/x-matroska"
      "webm" -> "video/webm"
      "avi" -> "video/x-msvideo"
      else -> "video/mp4"
    }

    /** Décode la photo (JPEG, HEIC, PNG…) déjà tournée selon l'EXIF, réduite pour tenir dans `box` (dans un sens ou l'autre). */
    fun decodeFit(source: ImageDecoder.Source, long: Int, short: Int): Bitmap =
      ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
        val w = info.size.width
        val h = info.size.height
        val scale = min(1.0, min(long.toDouble() / max(w, h), short.toDouble() / min(w, h)))
        if (scale < 1.0) decoder.setTargetSize(max(1, (w * scale).roundToInt()), max(1, (h * scale).roundToInt()))
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
      }

    /**
     * Recherche SSDP des lecteurs DLNA (télés) : un M-SEARCH en multicast sur le Wi-Fi. Renvoie
     * l'adresse de la description de chaque appareil.
     */
    fun search(ctx: Context, bind: Inet4Address?, timeoutMs: Int): List<Map<String, String>> {
      val wifi = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
      // Sans ce verrou, beaucoup de téléphones ignorent les réponses multicast.
      val lock = wifi.createMulticastLock("pixelguard-tv")
      lock.setReferenceCounted(false)
      lock.acquire()
      val found = LinkedHashMap<String, Map<String, String>>()
      val socket = if (bind != null) DatagramSocket(InetSocketAddress(bind, 0)) else DatagramSocket()
      try {
        socket.soTimeout = 400
        val message = listOf(
          "M-SEARCH * HTTP/1.1",
          "HOST: 239.255.255.250:1900",
          "MAN: \"ssdp:discover\"",
          "MX: 2",
          "ST: urn:schemas-upnp-org:device:MediaRenderer:1",
          "",
          "",
        ).joinToString("\r\n").toByteArray()
        val group = InetAddress.getByName("239.255.255.250")
        // Deux envois : l'UDP peut se perdre.
        repeat(2) { socket.send(DatagramPacket(message, message.size, group, 1900)) }
        val deadline = System.currentTimeMillis() + timeoutMs.coerceIn(500, 10000)
        val buffer = ByteArray(4096)
        while (System.currentTimeMillis() < deadline) {
          try {
            val packet = DatagramPacket(buffer, buffer.size)
            socket.receive(packet)
            val text = String(packet.data, 0, packet.length, Charsets.ISO_8859_1)
            val location = text.split("\r\n").drop(1).firstNotNullOfOrNull { line ->
              val i = line.indexOf(':')
              if (i > 0 && line.substring(0, i).trim().equals("location", true)) line.substring(i + 1).trim() else null
            }
            if (location != null) found[location] = mapOf("location" to location, "address" to (packet.address?.hostAddress ?: ""))
          } catch (_: SocketTimeoutException) {
            // Pas de réponse dans ce créneau : on attend jusqu'au bout du délai.
          }
        }
      } finally {
        socket.close()
        lock.release()
      }
      return found.values.toList()
    }

    /**
     * Une requête HTTP vers la télé, seulement sur le réseau local, par le Wi-Fi. Faite à la main
     * (socket) : Android refuse le HTTP en clair à l'appli, et on ne l'ouvre pas pour tout.
     */
    fun http(network: Network?, url: String, method: String, headers: Map<String, String>, body: String, timeoutMs: Int): Map<String, Any?> {
      val m = Regex("^http://([0-9.]+)(?::(\\d+))?(/[^\\s]*)?$").find(url) ?: throw PgError("TV", "Adresse de télé invalide")
      val host = m.groupValues[1]
      val port = m.groupValues[2].ifEmpty { "80" }.toInt()
      val path = m.groupValues[3].ifEmpty { "/" }
      val addr = InetAddress.getByName(host)
      if (addr !is Inet4Address || !(addr.isSiteLocalAddress || addr.isLinkLocalAddress)) throw PgError("TV", "La télé doit être sur le réseau local")
      if (method != "GET" && method != "POST") throw PgError("TV", "Requête invalide")
      val payload = body.toByteArray(Charsets.UTF_8)
      val sb = StringBuilder("$method $path HTTP/1.1\r\nHost: $host:$port\r\nConnection: close\r\n")
      for ((k, v) in headers) {
        if (k.any { it == '\r' || it == '\n' || it == ':' } || v.any { it == '\r' || it == '\n' }) throw PgError("TV", "En-tête invalide")
        sb.append(k).append(": ").append(v).append("\r\n")
      }
      if (method == "POST") sb.append("Content-Length: ").append(payload.size).append("\r\n")
      sb.append("\r\n")
      val socket = network?.socketFactory?.createSocket() ?: Socket()
      try {
        socket.connect(InetSocketAddress(addr, port), timeoutMs)
        socket.soTimeout = timeoutMs
        val out = socket.getOutputStream()
        out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        if (method == "POST") out.write(payload)
        out.flush()
        val raw = ByteArrayOutputStream()
        val buf = ByteArray(16384)
        val input = socket.getInputStream()
        while (raw.size() < (2 shl 20)) {
          val n = input.read(buf)
          if (n < 0) break
          raw.write(buf, 0, n)
        }
        return parseResponse(raw.toByteArray())
      } catch (e: PgError) {
        throw e
      } catch (e: IOException) {
        throw PgError("TV_OFF", "La télé ne répond pas. Est-elle allumée, sur le même Wi-Fi ?")
      } finally {
        try { socket.close() } catch (_: Exception) {}
      }
    }

    /** Code et corps d'une réponse HTTP (corps « chunked » remis bout à bout). */
    fun parseResponse(raw: ByteArray): Map<String, Any?> {
      var end = -1
      for (i in 0 until raw.size - 3) {
        if (raw[i] == '\r'.code.toByte() && raw[i + 1] == '\n'.code.toByte() && raw[i + 2] == '\r'.code.toByte() && raw[i + 3] == '\n'.code.toByte()) {
          end = i
          break
        }
      }
      if (end < 0) throw PgError("TV", "Réponse de la télé incomplète")
      val head = String(raw, 0, end, Charsets.ISO_8859_1).split("\r\n")
      val status = head.first().split(" ").getOrNull(1)?.toIntOrNull() ?: 0
      val chunked = head.drop(1).any { it.lowercase().startsWith("transfer-encoding:") && it.lowercase().contains("chunked") }
      var body = raw.copyOfRange(end + 4, raw.size)
      if (chunked) {
        val out = ByteArrayOutputStream()
        var i = 0
        while (i < body.size) {
          var j = i
          while (j + 1 < body.size && !(body[j] == '\r'.code.toByte() && body[j + 1] == '\n'.code.toByte())) j++
          val len = String(body, i, j - i, Charsets.ISO_8859_1).substringBefore(';').trim().toIntOrNull(16) ?: break
          if (len == 0) break
          val from = j + 2
          if (from + len > body.size) {
            out.write(body, from, body.size - from)
            break
          }
          out.write(body, from, len)
          i = from + len + 2
        }
        body = out.toByteArray()
      }
      return mapOf("status" to status, "body" to String(body, Charsets.UTF_8))
    }
  }
}
