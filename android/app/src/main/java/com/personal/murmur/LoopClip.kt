package com.personal.murmur

import android.content.Context
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.nio.ByteBuffer
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.math.abs

/**
 * The moving background of the player: a few silent seconds of the song's video, as a small MP4 for
 * `<video muted loop>`. YouTube's files open with an index of their fragments, so only the chosen ones are
 * downloaded. Every fragment starts with a key frame, normally on a scene cut: a good place for the loop to turn.
 */
object LoopClip {
    /** [file]: the MP4 to loop. [still]: the video is one fixed picture, there is nothing to show. Neither: not on the phone yet. */
    data class Clip(val file: File?, val still: Boolean = false)

    /**
     * What a song may cost, header and index included. Asking YouTube for the video apart from the music takes
     * some 90 KB more, which is why these are not the whole 1 MB and 2.5 MB.
     */
    internal const val BUDGET = 900_000
    internal const val SHARP_BUDGET = 2_400_000
    internal const val CAPACITY = 40L * 1024 * 1024
    private const val STILLS = 3_000
    private const val MIN_FREE = 60L * 1024 * 1024
    private const val SHORTEST = 5.0
    private const val LONGEST = 9.0
    /** YouTube often serves a link only up to about its first minute and refuses the rest. */
    private const val ALWAYS_SERVED = 55.0
    /** 480p, 360p and 240p; before them, 720p at 30 and at 60 frames. All H.264, which every phone decodes in hardware. */
    private val NORMAL = listOf(135, 134, 133)
    private val SHARP = listOf(136, 298) + NORMAL

    /** Where the video comes from; replaced in tests. */
    internal fun interface Origin { fun tracks(videoId: String, fresh: Boolean): List<NativeNetwork.VideoTrack> }
    private val youtube = Origin { videoId, fresh -> NativeNetwork.videoTracks(videoId, fresh) }
    private val inflight = ConcurrentHashMap<String, CompletableFuture<Clip>>()

    /** Never on the main thread. Throws [ProviderFailure] when the network fails or YouTube does not give the video. */
    fun get(context: Context, videoId: String, sharp: Boolean = false, savedOnly: Boolean = false): Clip =
        get(File(context.cacheDir, "clips"), videoId, sharp, savedOnly, NativeNetwork.mediaClient, youtube)

    internal fun get(directory: File, videoId: String, sharp: Boolean, savedOnly: Boolean, client: OkHttpClient, origin: Origin): Clip {
        require(videoId.matches(Regex("[A-Za-z0-9_-]{11}"))) { "ID de video inválido" }
        saved(directory, videoId, sharp, savedOnly)?.let { return it }
        if (savedOnly) return Clip(null)
        val name = if (sharp) "$videoId-hd" else videoId
        val mine = CompletableFuture<Clip>()
        val running = inflight.putIfAbsent(name, mine)
        if (running != null) return try { running.get(90, TimeUnit.SECONDS) }
            catch (failure: ExecutionException) { throw (failure.cause as? Exception) ?: failure }
            catch (failure: TimeoutException) { throw offline(failure) }
        try {
            // Another request may have finished between the first look and this one.
            val clip = saved(directory, videoId, sharp, false) ?: try { make(directory, videoId, name, sharp, client, origin) }
                // Without the sharp one, the plain one that is already here will do.
                catch (failure: ProviderFailure) { saved(directory, videoId, sharp, true) ?: throw failure }
            mine.complete(clip)
            return clip
        } catch (failure: Throwable) {
            mine.completeExceptionally(failure)
            throw failure
        } finally { inflight.remove(name, mine) }
    }

    /** What is already on the phone. Being used is what keeps a clip there when room is needed. */
    private fun saved(directory: File, videoId: String, sharp: Boolean, any: Boolean): Clip? {
        val plain = File(directory, "$videoId.mp4")
        val fine = File(directory, "$videoId-hd.mp4")
        val still = File(directory, "$videoId.still")
        val clips = if (!sharp) listOf(plain, fine) else if (any) listOf(fine, plain) else listOf(fine)
        val found = clips.firstOrNull { it.length() > 0 } ?: still.takeIf { it.exists() } ?: return null
        found.setLastModified(System.currentTimeMillis())
        return if (found == still) Clip(null, true) else Clip(found)
    }

    private fun failure(code: String, status: Int, message: String, cause: Throwable? = null): ProviderFailure =
        ProviderFailure(code, status, "youtube", "clip", message).also { if (cause != null) it.initCause(cause) }
    private fun offline(cause: Throwable) = failure("AUDIO_NETWORK", -1, "Se cortó la conexión al preparar el fondo de la canción.", cause)
    private fun full(cause: Throwable? = null) = failure("STORAGE_FULL", -1, "No queda espacio en el teléfono para el fondo de la canción.", cause)
    private fun unusable(cause: Throwable? = null) = failure("CLIP_UNAVAILABLE", -1, "YouTube no ofrece un video que sirva de fondo para esta canción.", cause)

    private fun make(directory: File, videoId: String, name: String, sharp: Boolean, client: OkHttpClient, origin: Origin): Clip {
        directory.mkdirs()
        if (directory.usableSpace in 1 until MIN_FREE) throw full()
        val reader = Reader(client, if (sharp) SHARP_BUDGET else BUDGET)
        var refused = -1
        for (fresh in listOf(false, true)) try {
            return cut(directory, videoId, name, if (sharp) SHARP else NORMAL, reader, origin.tracks(videoId, fresh))
        } catch (error: Refused) { refused = error.status }
        catch (error: IOException) { throw offline(error) }
        catch (error: TimeoutException) { throw offline(error) }
        catch (error: RuntimeException) { throw unusable(error) }
        throw failure("CLIP_REFUSED", refused, "YouTube no entregó el video de esta canción.")
    }

    private fun cut(directory: File, videoId: String, name: String, formats: List<Int>, reader: Reader, tracks: List<NativeNetwork.VideoTrack>): Clip {
        for (track in formats.mapNotNull { itag -> tracks.firstOrNull { it.itag == itag } }) {
            val head = reader.read(track.url, 0, track.indexEnd + 1)
            val pieces = LoopMp4.index(head)
            val pixels = track.width * track.height
            if (isStill(pieces, pixels)) return still(directory, videoId)
            val data = window(reader, track, pieces) ?: continue
            val frames = LoopMp4.frames(head, data)
            if (isFrozen(frames, pixels, LoopMp4.timescale(head))) return still(directory, videoId)
            return Clip(save(directory, name) { LoopMp4.write(head, data, frames, it) })
        }
        throw unusable()
    }

    private fun window(reader: Reader, track: NativeNetwork.VideoTrack, pieces: List<LoopMp4.Piece>): ByteArray? {
        fun read(range: IntRange) = reader.read(track.url, pieces[range.first].offset, range.sumOf { pieces[it].size })
        val best = choose(pieces, reader.left) ?: return null
        return try { read(best) } catch (error: Refused) {
            // The same link still gives its first minute, and asking for it is free; a new link takes as much as opening the song.
            read(choose(pieces, reader.left, ALWAYS_SERVED)?.takeIf { it != best } ?: throw error)
        }
    }

    /**
     * The run of whole fragments to loop: around 40 % of the song, away from intros and endings, of some 6 to 8 seconds
     * and at least as busy as the rest of the video (its bytes say how much moves). Null when none fits in [budget].
     */
    internal fun choose(pieces: List<LoopMp4.Piece>, budget: Int, until: Double = Double.MAX_VALUE): IntRange? {
        if (pieces.isEmpty()) return null
        val total = pieces.last().end
        val usual = pieces.sumOf { it.size.toLong() } / total
        var best: IntRange? = null
        var least = Double.MAX_VALUE
        for (first in pieces.indices) {
            var bytes = 0L
            for (last in first until pieces.size) {
                bytes += pieces[last].size
                val seconds = pieces[last].end - pieces[first].start
                if (bytes > budget || pieces[last].end > until || (last > first && seconds > LONGEST)) break
                if (seconds < SHORTEST && seconds < total) continue
                val away = abs((pieces[first].start + pieces[last].end) / 2 / total - .4)
                val quiet = (1 - bytes / seconds / usual).coerceAtLeast(0.0)
                val length = (abs(seconds - 7) - 1).coerceAtLeast(0.0)
                // Squared: around 40 % the busiest wins, and neither the intro nor the ending does, however still the middle is.
                val cost = away * away * 5 + quiet / 2 + length / 20
                if (cost < least) { least = cost; best = first..last }
            }
        }
        return best
    }

    /**
     * A fixed picture (cover art, «- Topic» uploads), told by the index alone. With no scene cuts the fragments come at
     * equal distances, and the same picture always weighs the same. In the 63 videos measured, covers vary under 1 % and
     * the calmest real footage over 3 %; under the lower rates there is at most a line of text changing on a fixed picture.
     */
    internal fun isStill(pieces: List<LoopMp4.Piece>, pixels: Int): Boolean {
        val middle = pieces.subList(pieces.size / 10, pieces.size - pieces.size / 10)
        if (middle.isEmpty()) return false
        val rate = middle.sumOf { it.size.toLong() } * 8.0 / (middle.last().end - middle.first().start) / pixels
        val usual = middle.map { it.size }.sorted()[middle.size / 2]
        val spread = middle.map { abs(it.size - usual) }.sorted()[middle.size / 2]
        val nothing = if (pixels > 500_000) .14 else .2
        return rate < nothing || (middle.size > 4 && spread < usual * .02 && rate < .6)
    }

    /** What the index could not tell: frames that only repeat the key frame weigh next to nothing. */
    internal fun isFrozen(frames: List<LoopMp4.Frame>, pixels: Int, timescale: Int): Boolean {
        val seconds = frames.sumOf { it.duration.toLong() } / timescale.toDouble()
        return frames.sumOf { if (it.key) 0 else it.size } * 8.0 / seconds / pixels < .04
    }

    private fun still(directory: File, videoId: String): Clip {
        runCatching { File(directory, "$videoId.still").createNewFile() }
        return Clip(null, true)
    }

    /** Complete or not there: written apart and renamed at the end. */
    private fun save(directory: File, name: String, write: (OutputStream) -> Unit): File {
        val partial = File(directory, "$name.part")
        val target = File(directory, "$name.mp4")
        try {
            FileOutputStream(partial).use { output -> write(output); output.fd.sync() }
            if (!partial.renameTo(target)) throw IOException("rename")
        } catch (error: IOException) { throw full(error) } finally { partial.delete() }
        trim(directory, target)
        return target
    }

    /** The clips used least recently go first. The «fixed picture» notes are empty files, so they stay much longer. */
    internal fun trim(directory: File, keep: File? = null, capacity: Long = CAPACITY) {
        val files = directory.listFiles().orEmpty().sortedByDescending { it.lastModified() }
        var total = keep?.length() ?: 0L
        for (clip in files) if (clip.extension == "mp4" && clip != keep) {
            total += clip.length()
            if (total > capacity) clip.delete()
        }
        files.filter { it.extension == "still" }.drop(STILLS).forEach { it.delete() }
        // Left by an app closed halfway.
        files.filter { it.extension == "part" && System.currentTimeMillis() - it.lastModified() > 600_000 }.forEach { it.delete() }
    }

    private class Refused(val status: Int) : IOException("HTTP $status")

    /** Reads exact ranges and never more than what a song may cost. */
    private class Reader(private val client: OkHttpClient, budget: Int) {
        var left = budget
            private set
        fun read(link: String, from: Long, size: Int): ByteArray {
            check(size <= left) { "$size bytes" }
            val agent = if (link.toHttpUrlOrNull()?.queryParameter("c") == "ANDROID_MUSIC") YouTubeMusicResolver.USER_AGENT else NativeNetwork.USER_AGENT
            val call = client.newCall(Request.Builder().url(link).header("User-Agent", agent).header("Referer", "https://www.youtube.com/")
                .header("Range", "bytes=$from-${from + size - 1}").build())
            // On a network this slow the music needs it all.
            call.timeout().timeout(45, TimeUnit.SECONDS)
            return call.execute().use { response ->
                if (response.code in listOf(401, 403, 404, 410)) throw Refused(response.code)
                // 200 would be the whole video.
                if (response.code != 206) throw IOException("HTTP ${response.code}")
                val data = ByteArray(size)
                response.body!!.source().readFully(data)
                left -= size
                data
            }
        }
    }
}

/** The little of the MP4 format a clip needs: YouTube's index and fragments, and a plain file with their frames. */
internal object LoopMp4 {
    /** One fragment: where it is in YouTube's file, and the seconds of the video it covers. */
    class Piece(val offset: Long, val size: Int, val start: Double, val end: Double)
    /** One frame: where it is in the downloaded bytes, how long it lasts and how much after its turn it is shown. */
    class Frame(val offset: Int, val size: Int, val duration: Int, val shift: Int, val key: Boolean)
    private class Box(val type: String, val start: Int, val body: Int, val end: Int)

    private fun boxes(data: ByteArray, from: Int = 0, to: Int = data.size): List<Box> {
        val found = mutableListOf<Box>()
        var at = from
        while (at < to) {
            val size = ByteBuffer.wrap(data).getInt(at)
            check(size in 8..to - at) { "MP4" }
            found += Box(String(data, at + 4, 4, Charsets.ISO_8859_1), at, at + 8, at + size)
            at += size
        }
        return found
    }
    private fun find(data: ByteArray, vararg path: String): Box {
        var box = Box("", 0, 0, data.size)
        for (type in path) box = boxes(data, box.body, box.end).first { it.type == type }
        return box
    }
    private fun numbers(data: ByteArray, from: Int) = ByteBuffer.wrap(data).also { it.position(from) }

    /** The `sidx` box: how big and how long each fragment is, one after another from the end of the index. */
    fun index(head: ByteArray): List<Piece> {
        val box = find(head, "sidx")
        val data = numbers(head, box.body)
        val long = data.int ushr 24 > 0
        data.int
        val timescale = data.int.toDouble()
        if (long) data.long else data.int
        var offset = box.end + if (long) data.long else data.int.toLong()
        val count = data.int and 0xffff
        var time = 0L
        return List(count) {
            val size = data.int
            val duration = data.int
            data.int
            // A negative size is a second level of indexes, which YouTube does not use.
            check(size > 0 && duration > 0) { "sidx" }
            Piece(offset, size, time / timescale, (time + duration) / timescale).also { offset += size; time += duration }
        }
    }

    fun timescale(head: ByteArray): Int {
        val mdhd = find(head, "moov", "trak", "mdia", "mdhd")
        return numbers(head, mdhd.body + if (head[mdhd.body].toInt() == 0) 12 else 20).int
    }

    /** Every frame of the downloaded fragments, in decoding order. */
    fun frames(head: ByteArray, data: ByteArray): List<Frame> {
        val defaults = numbers(head, find(head, "moov", "mvex", "trex").body + 12)
        val usual = IntArray(3) { defaults.int }
        val frames = mutableListOf<Frame>()
        for (moof in boxes(data).filter { it.type == "moof" }) {
            val traf = boxes(data, moof.body, moof.end).first { it.type == "traf" }
            val parts = boxes(data, traf.body, traf.end)
            val tfhd = numbers(data, parts.first { it.type == "tfhd" }.body)
            val given = tfhd.int
            tfhd.int
            if (given and 1 != 0) tfhd.long
            if (given and 2 != 0) tfhd.int
            val duration = if (given and 8 != 0) tfhd.int else usual[0]
            val size = if (given and 0x10 != 0) tfhd.int else usual[1]
            val flags = if (given and 0x20 != 0) tfhd.int else usual[2]
            var offset = moof.end + 8
            for (trun in parts.filter { it.type == "trun" }) {
                val run = numbers(data, trun.body)
                val has = run.int
                val count = run.int
                if (has and 1 != 0) offset = moof.start + run.int
                val opening = if (has and 4 != 0) run.int else flags
                repeat(count) { n ->
                    val lasts = if (has and 0x100 != 0) run.int else duration
                    val weighs = if (has and 0x200 != 0) run.int else size
                    val kind = if (has and 0x400 != 0) run.int else if (n == 0) opening else flags
                    val shift = if (has and 0x800 != 0) run.int else 0
                    frames += Frame(offset, weighs, lasts, shift, kind and 0x10000 == 0)
                    offset += weighs
                }
            }
        }
        check(frames.first().key && frames.all { it.size >= 0 && it.offset in 0..data.size - it.size }) { "moof" }
        return frames
    }

    /**
     * A plain MP4 with its tables in front. Fragments keep the time they had in the video, and a player that opens one
     * waits for it or shows a wrong length; here time starts at 0 and lasts what the frames last.
     */
    fun write(head: ByteArray, data: ByteArray, frames: List<Frame>, output: OutputStream) {
        val timescale = timescale(head)
        val length = frames.sumOf { it.duration }
        val tkhd = find(head, "moov", "trak", "tkhd")
        fun same(vararg path: String) = find(head, "moov", "trak", "mdia", *path).let { head.copyOfRange(it.start, it.end) }
        val table = arrayOf(same("minf", "stbl", "stsd"),
            box("stts", runs(0, frames.map { it.duration })),
            box("ctts", runs(if (frames.any { it.shift < 0 }) 1 shl 24 else 0, frames.map { it.shift })),
            box("stss", frames.indices.filter { frames[it].key }.let { ints(0, it.size, *it.map { n -> n + 1 }.toIntArray()) }),
            box("stsc", ints(0, 1, 1, frames.size, 1)),
            box("stsz", ints(0, 0, frames.size, *frames.map { it.size }.toIntArray())))
        fun moov(first: Int) = box("moov",
            box("mvhd", ints(0, 0, 0, timescale, length, 0x10000, 0x1000000, 0, 0, 0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000, 0, 0, 0, 0, 0, 0, 2)),
            box("trak",
                box("tkhd", ints(3, 0, 0, 1, 0, length), head.copyOfRange(tkhd.end - 60, tkhd.end)),
                // The first frame is shown a little after its turn; without this the clip would open with a gap.
                box("edts", box("elst", ints(0, 1, length, frames.first().shift, 0x10000))),
                box("mdia",
                    box("mdhd", ints(0, 0, 0, timescale, length, 0x55c40000)), same("hdlr"),
                    box("minf", same("minf", "vmhd"), same("minf", "dinf"), box("stbl", *table, box("stco", ints(0, 1, first)))))))
        val ftyp = box("ftyp", "isom".toByteArray(), ints(0x200), "isomiso2avc1mp41".toByteArray())
        output.write(ftyp)
        output.write(moov(ftyp.size + moov(0).size + 8))
        output.write(ints(8 + frames.sumOf { it.size }) + "mdat".toByteArray())
        for (frame in frames) output.write(data, frame.offset, frame.size)
    }
    private fun ints(vararg values: Int): ByteArray = ByteBuffer.allocate(values.size * 4).also { bytes -> values.forEach { bytes.putInt(it) } }.array()
    private fun box(type: String, vararg parts: ByteArray): ByteArray {
        val bytes = ByteArrayOutputStream()
        bytes.write(ints(8 + parts.sumOf { it.size }))
        bytes.write(type.toByteArray())
        parts.forEach { bytes.write(it) }
        return bytes.toByteArray()
    }
    /** «So many frames with this value», the way the time tables are written. */
    private fun runs(version: Int, values: List<Int>): ByteArray {
        val runs = mutableListOf<Int>()
        for (value in values) if (runs.isNotEmpty() && runs.last() == value) runs[runs.size - 2]++ else { runs += 1; runs += value }
        return ints(version, runs.size / 2, *runs.toIntArray())
    }
}
