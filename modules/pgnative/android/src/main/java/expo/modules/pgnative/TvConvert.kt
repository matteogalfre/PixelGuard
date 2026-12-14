package expo.modules.pgnative

import android.content.Context
import android.graphics.Bitmap
import android.media.MediaDataSource
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.FrameDropEffect
import androidx.media3.effect.Presentation
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import com.hierynomus.smbj.share.DiskShare
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min

/**
 * Les vidéos pour la télé. La lecture DLNA des télés est fragile : drapeau « tourner de 90° »
 * ignoré, vidéo en hauteur étirée sur tout l'écran (image écrasée), HEVC, 4K, 60 images/s ou gros
 * débit qui saccadent. Seule une vidéo sûre part telle quelle (H.264, en largeur sans drapeau,
 * 1080p et 30 images/s au plus, débit modéré) ; toutes les autres sont converties sur le téléphone
 * (encodeur matériel) en H.264 1920 × 1080, 30 images/s au plus, débit fixé, l'image droite au
 * milieu de bandes noires. L'appli montre l'avancement en attendant : mieux vaut attendre que saccader.
 */
@OptIn(UnstableApi::class)
internal object TvConvert {
  /** Ce qu'on sait d'une vidéo avant de la donner à la télé. */
  data class Probe(val rotation: Int, val mime: String, val width: Int, val height: Int, val durationMs: Long, val fps: Float)

  /** Débit de la vidéo convertie : fluide en Wi-Fi, net sur une télé. */
  const val TARGET_BITRATE = 8_000_000

  /** Au-delà, une vidéo H.264 pourtant au bon format est convertie quand même (saccades en Wi-Fi). */
  private const val MAX_DIRECT_BITRATE = 20_000_000L

  /** Une vidéo du PC lue directement par morceaux (moov à la fin compris), sans la copier. */
  class SmbSource(private val file: com.hierynomus.smbj.share.File, private val total: Long, private val chunk: Int) : MediaDataSource() {
    private var tmp = ByteArray(0)

    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
      if (position >= total) return -1
      if (size <= 0) return 0
      val want = min(size.toLong(), min(chunk.toLong(), total - position)).toInt()
      if (offset == 0) return SmbCore.readOpen(file, buffer, position, want)
      if (tmp.size < want) tmp = ByteArray(want)
      val n = SmbCore.readOpen(file, tmp, position, want)
      if (n > 0) System.arraycopy(tmp, 0, buffer, offset, n)
      return n
    }

    override fun getSize(): Long = total

    override fun close() {
      try { file.close() } catch (_: Exception) {}
    }
  }

  fun openPc(share: DiskShare, path: String, size: Long, maxRead: Int): SmbSource {
    val f = SmbCore.openRead(share, path) ?: throw PgError("NOT_FOUND", "Introuvable sur le PC")
    return SmbSource(f, size, max(64 * 1024, min(maxRead, 1 shl 20)))
  }

  /** Rotation, codec, taille et durée de la piste vidéo, ou null si illisible. */
  fun probe(setSource: (MediaExtractor) -> Unit): Probe? {
    val ex = MediaExtractor()
    return try {
      setSource(ex)
      for (i in 0 until ex.trackCount) {
        val f = ex.getTrackFormat(i)
        val mime = f.getString(MediaFormat.KEY_MIME) ?: continue
        if (!mime.startsWith("video/")) continue
        val rot = if (f.containsKey(MediaFormat.KEY_ROTATION)) f.getInteger(MediaFormat.KEY_ROTATION) else 0
        val w = if (f.containsKey(MediaFormat.KEY_WIDTH)) f.getInteger(MediaFormat.KEY_WIDTH) else 0
        val h = if (f.containsKey(MediaFormat.KEY_HEIGHT)) f.getInteger(MediaFormat.KEY_HEIGHT) else 0
        val us = if (f.containsKey(MediaFormat.KEY_DURATION)) f.getLong(MediaFormat.KEY_DURATION) else 0L
        // Rangé en entier ou en décimal selon les fichiers : on essaie les deux.
        val fps = if (!f.containsKey(MediaFormat.KEY_FRAME_RATE)) 0f else try {
          f.getInteger(MediaFormat.KEY_FRAME_RATE).toFloat()
        } catch (_: Exception) {
          try { f.getFloat(MediaFormat.KEY_FRAME_RATE) } catch (_: Exception) { 0f }
        }
        return Probe(((rot % 360) + 360) % 360, mime, w, h, us / 1000, fps)
      }
      null
    } catch (e: Exception) {
      null
    } finally {
      try { ex.release() } catch (_: Exception) {}
    }
  }

  /**
   * Sûre pour la télé telle quelle : H.264, en largeur sans drapeau de rotation, 1080p et
   * 30 images/s au plus, débit modéré. Illisible (null) : pas sûre, on tente la conversion.
   */
  fun tvReady(p: Probe?, size: Long): Boolean {
    if (p == null || p.width <= 0 || p.height <= 0) return false
    val bitrate = if (p.durationMs > 0) size * 8000 / p.durationMs else 0L
    return p.mime.equals(MimeTypes.VIDEO_H264, true) &&
      p.rotation == 0 && p.width >= p.height &&
      p.width <= 1920 && p.height <= 1088 &&
      p.fps <= 31f &&
      bitrate <= MAX_DIRECT_BITRATE
  }

  fun needsConvert(p: Probe?, size: Long): Boolean = !tvReady(p, size)

  /** Place prise par la vidéo convertie (au débit visé, avec le son et une marge). */
  fun convertedSize(p: Probe?, size: Long): Long {
    val ms = p?.durationMs ?: 0L
    if (ms <= 0) return size
    return (TARGET_BITRATE + 256_000L) * ms / 8000 * 11 / 10
  }

  /** Une image de la vidéo (vers 1 s), réduite à `px` au plus, en JPEG dans `out`. */
  fun thumbnail(setSource: (MediaMetadataRetriever) -> Unit, px: Int, out: File): Boolean {
    val r = MediaMetadataRetriever()
    try {
      setSource(r)
      // Déjà tournée selon la vidéo (Android applique la rotation) : rien à corriger ici.
      val bmp = r.getScaledFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, px, px)
        ?: r.getScaledFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, px, px)
        ?: return false
      val tmp = File.createTempFile(out.name, ".tmp", out.parentFile)
      try {
        val ok = FileOutputStream(tmp).use { bmp.compress(Bitmap.CompressFormat.JPEG, 82, it) }
        if (!ok || tmp.length() == 0L) return false
        return tmp.renameTo(out) || out.isFile
      } finally {
        tmp.delete()
        bmp.recycle()
      }
    } catch (e: Exception) {
      return false
    } finally {
      try { r.release() } catch (_: Exception) {}
    }
  }

  /**
   * Convertit `input` (fichier ou galerie) pour la télé dans `out`. Bloque jusqu'à la fin.
   * `onProgress` : de 0 à 100. `cancelled` est regardé deux fois par seconde.
   */
  fun convert(ctx: Context, input: Uri, out: File, fps: Float, cancelled: () -> Boolean, onProgress: (Int) -> Unit) {
    val main = Handler(Looper.getMainLooper())
    val done = CountDownLatch(1)
    var error: Exception? = null
    var transformer: Transformer? = null
    val holder = ProgressHolder()
    // Transformer ne s'utilise que depuis le fil qui l'a créé, et celui-ci doit avoir une boucle :
    // celui de l'écran. Le travail lourd, lui, se fait dans ses propres fils.
    main.post {
      try {
        // Débit fixé : sans ça l'encodeur choisit parfois très haut, et la télé saccade à nouveau.
        val encoders = DefaultEncoderFactory.Builder(ctx)
          .setRequestedVideoEncoderSettings(VideoEncoderSettings.Builder().setBitrate(TARGET_BITRATE).build())
          .build()
        val t = Transformer.Builder(ctx)
          .setEncoderFactory(encoders)
          .setVideoMimeType(MimeTypes.VIDEO_H264)
          .setAudioMimeType(MimeTypes.AUDIO_AAC)
          .addListener(object : Transformer.Listener {
            override fun onCompleted(composition: Composition, exportResult: ExportResult) {
              done.countDown()
            }

            override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
              error = exportException
              done.countDown()
            }
          })
          .build()
        // 1920 × 1080, l'image entière dedans : une vidéo en hauteur arrive droite, avec des bandes.
        // 60 images/s (ou plus) ramenées à 30 : beaucoup de télés saccadent au-delà en DLNA.
        val effects = ArrayList<Effect>()
        if (fps > 31f) effects.add(FrameDropEffect.createDefaultFrameDropEffect(30f))
        effects.add(Presentation.createForWidthAndHeight(1920, 1080, Presentation.LAYOUT_SCALE_TO_FIT))
        val item = EditedMediaItem.Builder(MediaItem.fromUri(input))
          .setEffects(Effects(listOf(), effects))
          .build()
        transformer = t
        t.start(item, out.absolutePath)
      } catch (e: Exception) {
        error = e
        done.countDown()
      }
    }
    var last = -1
    while (!done.await(500, TimeUnit.MILLISECONDS)) {
      if (cancelled()) {
        main.post { try { transformer?.cancel() } catch (_: Exception) {} }
        out.delete()
        throw SmbCore.Cancelled()
      }
      val p = CountDownLatch(1)
      var pct = -1
      main.post {
        try {
          if (transformer?.getProgress(holder) == Transformer.PROGRESS_STATE_AVAILABLE) pct = holder.progress
        } catch (_: Exception) {}
        p.countDown()
      }
      p.await(1, TimeUnit.SECONDS)
      if (pct >= 0 && pct != last) {
        last = pct
        onProgress(pct)
      }
    }
    error?.let {
      out.delete()
      throw IOException("Conversion de la vidéo impossible", it)
    }
    if (!out.isFile || out.length() == 0L) throw IOException("Conversion de la vidéo impossible")
    onProgress(100)
  }
}
