package com.personal.murmur

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/**
 * One song saved on the phone. YouTube serves long reads slowly and may refuse a link after its first
 * megabyte, so the file is read in blocks and a refused link is renewed at the same byte.
 */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
object OfflineDownload {
    private const val BLOCK = 1024L * 1024
    private const val MAX_BYTES = 1024L * 1024 * 1024
    private const val MIN_FREE = 60L * 1024 * 1024
    private val locks = ConcurrentHashMap<String, Any>()

    /** Where the audio comes from; replaced in tests. */
    interface Origin {
        fun sources(videoId: String, fresh: Boolean): List<PlaybackSource>
        fun renew(link: String): String?
    }
    private val youtube = object : Origin {
        override fun sources(videoId: String, fresh: Boolean) = NativeNetwork.resolveAudio(videoId, fresh, fresh).sources
        override fun renew(link: String) = NativeNetwork.links.renew(link)
    }

    fun directory(root: File) = File(root, "offline_tracks")
    private fun fileOf(source: PlaybackSource) = source.uri.startsWith("https://") &&
        source.mime?.let { !it.contains("mpegurl", true) && !it.contains("dash", true) } ?: true

    fun save(directory: File, videoId: String, title: String, client: OkHttpClient = NativeNetwork.client, origin: Origin = youtube): File {
        require(Regex("[A-Za-z0-9_-]{5,20}").matches(videoId)) { "ID de video inválido" }
        val name = title.replace(Regex("[^A-Za-z0-9_-]"), "_").take(80) + "-" + videoId
        // The same song asked twice (by hand and by the smart downloads) is written once.
        synchronized(locks.getOrPut(name) { Any() }) {
            directory.mkdirs()
            for (suffix in listOf("m4a", "webm")) File(directory, "$name.$suffix").let { if (it.isFile && it.length() > 0) return it }
            if (directory.usableSpace in 1 until MIN_FREE)
                throw full()
            val partial = File(directory, "$name.part")
            try {
                var refused: IOException? = null
                for (fresh in listOf(false, true)) {
                    val source = origin.sources(videoId, fresh).firstOrNull(::fileOf)
                        ?: throw ProviderFailure("AUDIO_NOT_DOWNLOADABLE", -1, "youtube", "download", "Esta emisión no ofrece un archivo de audio descargable. Puedes escucharla en línea.")
                    try {
                        copy(client, source.uri, partial, origin)
                        val target = File(directory, name + if (source.mime?.contains("webm") == true) ".webm" else ".m4a")
                        check(partial.renameTo(target)) { "No se pudo guardar la descarga" }
                        return target
                    } catch (error: Refused) { refused = error }
                }
                throw ProviderFailure("AUDIO_DOWNLOAD_REFUSED", (refused as? Refused)?.status ?: -1, "youtube", "download", "YouTube no entregó esta canción completa. Reintenta en un momento.")
            } catch (error: IOException) {
                if (directory.usableSpace in 1 until MIN_FREE / 4) throw full()
                throw ProviderFailure("AUDIO_NETWORK", -1, "youtube", "download", "Se cortó la conexión durante la descarga.")
            } finally { partial.delete() }
        }
    }

    private fun full() = ProviderFailure("STORAGE_FULL", -1, "youtube", "download", "No queda espacio en el teléfono para descargar más música.")
    private class Refused(val status: Int) : IOException("HTTP $status")

    private fun copy(client: OkHttpClient, first: String, partial: File, origin: Origin) {
        var link = first
        var position = 0L
        var total = Long.MAX_VALUE
        var renewed = -1L
        partial.outputStream().use { output ->
            while (position < total) {
                val agent = if (link.toHttpUrlOrNull()?.queryParameter("c") == "ANDROID_MUSIC") YouTubeMusicResolver.USER_AGENT else NativeNetwork.USER_AGENT
                val request = Request.Builder().url(link).header("User-Agent", agent).header("Referer", "https://www.youtube.com/")
                    .header("Range", "bytes=$position-${position + BLOCK - 1}").build()
                val refused = client.newCall(request).execute().use { response ->
                    // Exactly at the end of a file whose size was never told.
                    if (response.code == 416 && position > 0) { total = position; return@use 0 }
                    if (!response.isSuccessful) return@use response.code
                    val whole = response.code == 200
                    if (whole && position > 0) return@use 416
                    val size = response.header("Content-Range")?.substringAfterLast('/')?.toLongOrNull()
                    val body = response.body ?: return@use 204
                    val from = position
                    body.byteStream().use { input ->
                        val buffer = ByteArray(65536)
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            position += n
                            check(position <= MAX_BYTES) { "Archivo demasiado grande" }
                            output.write(buffer, 0, n)
                        }
                    }
                    total = when {
                        whole -> position
                        size != null -> size
                        position - from < BLOCK -> position
                        else -> total
                    }
                    if (position == from && position < total) throw IOException("El servidor interrumpió la descarga")
                    0
                }
                if (refused == 0) continue
                if (refused == 429 || refused >= 500) throw IOException("HTTP $refused")
                // A new link of the same file goes on at the same byte; refused twice there, it starts over.
                if (renewed == position) throw Refused(refused)
                renewed = position
                link = runCatching { origin.renew(first) }.getOrNull() ?: throw Refused(refused)
            }
        }
        if (position == 0L) throw IOException("Audio vacío")
    }
}
