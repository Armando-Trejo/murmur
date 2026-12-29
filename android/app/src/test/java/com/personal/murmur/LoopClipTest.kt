package com.personal.murmur

import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.util.Collections
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit

/** The moving background of a song: a few of its seconds, little data and nothing broken on the phone. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class LoopClipTest {
    @get:Rule val folder = TemporaryFolder()
    private val id = "abcdefghijk"
    private lateinit var directory: File
    /** YouTube's files by format, and what each request gets: a status, or -1 for no network. */
    private val files = mutableMapOf<Int, ByteArray>()
    private var tracks = listOf<NativeNetwork.VideoTrack>()
    private var status: (link: String, from: Int) -> Int = { _, _ -> 206 }
    private val asked = Collections.synchronizedList(mutableListOf<Pair<Int, IntRange>>())
    private val fresh = Collections.synchronizedList(mutableListOf<Boolean>())
    private val origin = LoopClip.Origin { _, again -> fresh += again; tracks }
    private val client = OkHttpClient.Builder().addInterceptor { chain ->
        val request = chain.request()
        val (from, to) = request.header("Range")!!.removePrefix("bytes=").split("-").map { it.toInt() }
        val itag = request.url.queryParameter("itag")!!.toInt()
        asked += itag to from..to
        val code = status(request.url.toString(), from)
        if (code < 0) throw IOException("sin red")
        val body = when (code) { 206 -> files.getValue(itag).copyOfRange(from, to + 1); 200 -> files.getValue(itag); else -> ByteArray(0) }
        Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(code).message("").body(body.toResponseBody()).build()
    }.build()

    @Before fun setUp() { directory = File(folder.root, "clips"); NativeNetwork.resetForTests() }
    @After fun tearDown() = NativeNetwork.restoreForTests()

    private fun get(sharp: Boolean = false, savedOnly: Boolean = false, origin: LoopClip.Origin = this.origin) =
        LoopClip.get(directory, id, sharp, savedOnly, client, origin)
    private fun failure(sharp: Boolean = false) = assertThrows(ProviderFailure::class.java) { get(sharp) }.code
    private fun names() = directory.list().orEmpty().sorted()

    /* ---- A video laid out like YouTube's: header, index and one fragment after another ---- */

    private fun ints(vararg values: Int) = ByteBuffer.allocate(values.size * 4).also { bytes -> values.forEach { bytes.putInt(it) } }.array()
    private fun box(type: String, vararg parts: ByteArray) =
        ints(8 + parts.sumOf { it.size }) + type.toByteArray() + parts.fold(ByteArray(0)) { all, part -> all + part }
    /** Four frames a second shown in the order 0 2 1 4 3…, as video is really stored. Its key frame takes [key] of the bytes. */
    private fun fragment(number: Int, size: Int, seconds: Int, key: Double): ByteArray {
        val count = seconds * 4
        val header = 8 + 16 + 8 + 24 + 16 + 20 + count * 12
        val each = ((size - header - 8) * (1 - key) / (count - 1)).toInt()
        val rows = (0 until count).map { ints(if (it == 0) size - header - 8 - each * (count - 1) else each, if (it == 0) 0 else 0x10000,
            if (it == 0 || it == count - 1) 250 else if (it % 2 == 1) 500 else 0) }
        return box("moof", box("mfhd", ints(0, number + 1)), box("traf", box("tfhd", ints(0x2000a, 1, 1, 250)), box("tfdt", ints(0, number * seconds * 1000)),
            box("trun", ints(0xe01, count, header + 8), *rows.toTypedArray()))) + box("mdat", ByteArray(size - header - 8) { (it * 31 + number).toByte() })
    }
    private val moov = box("moov", box("mvhd", ByteArray(100)), box("mvex", box("trex", ints(0, 1, 1, 0, 0, 0))),
        box("trak", box("tkhd", ints(3, 0, 0, 1, 0, 0), ByteArray(60) { it.toByte() }), box("mdia", box("mdhd", ints(0, 0, 0, 1000, 0, 0)), box("hdlr", ints(1)),
            box("minf", box("dinf", ints(2)), box("stbl", box("stsd", ints(3)), box("stts", ints(0, 0))), box("vmhd", ints(4))))))
    private fun index(sizes: List<Int>, seconds: Int) = box("sidx", ints(0, 1, 1000, 0, 0, sizes.size), *sizes.map { ints(it, seconds * 1000, 0) }.toTypedArray())
    /** Publishes a video in format [itag], of [width] x 100 points, with one fragment for each of [sizes]. */
    private fun publish(itag: Int, sizes: List<Int>, width: Int = 100, seconds: Int = 6, key: Double = .4, n: Int = 1): Int {
        val head = box("ftyp", ints(0)) + moov + index(sizes, seconds)
        val all = ByteArrayOutputStream().apply { write(head); sizes.forEachIndexed { number, size -> write(fragment(number, size, seconds, key)) } }
        files[itag] = all.toByteArray()
        tracks = tracks.filter { it.itag != itag } + NativeNetwork.VideoTrack(itag, width, 100, "https://r1.googlevideo.com/videoplayback?itag=$itag&n=$n", head.size - 1)
        return head.size
    }
    private fun moving(size: Int = 6_000, count: Int = 30) = List(count) { size * (80 + it * 37 % 41) / 100 }
    private fun pieces(sizes: List<Int>, seconds: Double = 6.0): List<LoopMp4.Piece> {
        var offset = 0L
        return sizes.mapIndexed { n, size -> LoopMp4.Piece(offset, size, n * seconds, (n + 1) * seconds).also { offset += size } }
    }
    /** What is inside a box of a finished file, by its path. */
    private fun inside(file: ByteArray, path: String): ByteBuffer {
        val all = ByteBuffer.wrap(file)
        var from = 0
        var to = file.size
        for (type in path.split("/")) {
            while (String(file, from + 4, 4) != type) { from += all.getInt(from); check(from < to) { type } }
            to = from + all.getInt(from)
            from += 8
        }
        return ByteBuffer.wrap(file, from, to - from).slice()
    }
    private fun rows(file: ByteArray, path: String, skip: Int = 2) = inside(file, path).asIntBuffer().let { values -> List(values.remaining()) { values.get() }.drop(skip) }

    /* ---- The index and the choice ---- */

    @Test fun readsWhereEachFragmentIsAndWhatItLasts() {
        val before = box("ftyp", ints(0))
        val short = before + box("sidx", ints(0, 1, 24_000, 0, 10, 2), ints(700, 144_000, 0), ints(500, 36_000, 0))
        // The other version of the box, with long times and offsets.
        val long = before + box("sidx", ints(1 shl 24, 1, 24_000, 0, 0, 0, 10, 2), ints(700, 144_000, 0), ints(500, 36_000, 0))
        for (head in listOf(short, long)) {
            val (first, second) = LoopMp4.index(head)
            assertEquals(listOf(head.size + 10L, 700, 0.0, 6.0), listOf(first.offset, first.size, first.start, first.end))
            assertEquals(listOf(head.size + 710L, 500, 6.0, 7.5), listOf(second.offset, second.size, second.start, second.end))
        }
    }
    @Test fun theWindowIsNearFortyPercentOfTheSong() {
        for (seconds in listOf(2.0, 3.5, 5.0, 6.0, 7.8)) {
            val video = pieces(moving(count = 60), seconds)
            val window = LoopClip.choose(video, 900_000)!!
            val from = video[window.first].start
            val to = video[window.last].end
            assertTrue("$seconds: ${to - from} s", to - from in 5.0..9.0)
            assertEquals(.4, (from + to) / 2 / video.last().end, .06)
        }
    }
    @Test fun aQuietStretchGivesWayToOneThatMoves() {
        val sizes = MutableList(40) { 6_000 }
        for (n in 14..17) sizes[n] = 900
        val window = LoopClip.choose(pieces(sizes), 900_000)!!
        assertTrue("$window", window.all { sizes[it] == 6_000 } && window.first in 11..19)
    }
    @Test fun aBusierIntroOrEndingNeverWins() {
        val sizes = MutableList(40) { 1_000 }
        for (n in listOf(0, 1, 38, 39)) sizes[n] = 60_000
        for (until in listOf(Double.MAX_VALUE, 55.0)) {
            val window = LoopClip.choose(pieces(sizes), 900_000, until)!!
            assertTrue("$window", window.none { sizes[it] == 60_000 })
        }
    }
    @Test fun whatWeighsTooMuchIsShortenedOrLeftOut() {
        val video = pieces(List(60) { 100 }, 3.0)
        assertEquals(2, LoopClip.choose(video, 900)!!.count())
        assertEquals(2, LoopClip.choose(video, 200)!!.count())
        assertNull(LoopClip.choose(video, 199))
        // Of a video shorter than a window, all of it.
        assertEquals(0..0, LoopClip.choose(pieces(listOf(100), 4.0), 900))
        assertTrue(video[LoopClip.choose(video, 900, 55.0)!!.last].end <= 55)
    }

    /* ---- A fixed picture ---- */

    @Test fun aFixedPictureIsToldByItsIndexAndRemembered() {
        val head = publish(135, List(30) { 2_000 })
        assertEquals(LoopClip.Clip(null, true), get())
        assertEquals(listOf(135 to (0 until head)), asked.toList())
        assertEquals(LoopClip.Clip(null, true), get(savedOnly = true))
        assertEquals(LoopClip.Clip(null, true), get(sharp = true))
        assertEquals(1, asked.size)
        assertEquals(1, fresh.size)
    }
    @Test fun aPictureThatOnlyRepeatsIsFixedEvenIfItsIndexIsNotRegular() {
        publish(135, moving(), key = .995)
        assertEquals(LoopClip.Clip(null, true), get())
        assertEquals(listOf("$id.still"), names())
    }

    /* ---- The file ---- */

    @Test fun theClipStartsAtZeroAndLastsWhatItsFramesLast() {
        val head = publish(135, moving())
        val clip = get()
        assertFalse(clip.still)
        assertEquals(File(directory, "$id.mp4"), clip.file)
        val file = clip.file!!.readBytes()
        val trak = "moov/trak"
        val stbl = "$trak/mdia/minf/stbl"
        assertEquals(listOf(1000, 6000), rows(file, "moov/mvhd", 3).take(2))
        assertEquals(listOf(1000, 6000), rows(file, "$trak/mdia/mdhd", 3).take(2))
        assertEquals(6000, rows(file, "$trak/tkhd", 5).first())
        assertEquals("the time before the first picture is cut", listOf(6000, 250, 0x10000), rows(file, "$trak/edts/elst"))
        assertEquals("24 frames of 250 ms", listOf(24, 250), rows(file, "$stbl/stts"))
        assertEquals(listOf(1, 250, 1, 500, 1, 0), rows(file, "$stbl/ctts").take(6))
        assertEquals("only the first is a key frame", listOf(1), rows(file, "$stbl/stss"))
        // The frames are the ones in YouTube's file, one after another where the tables say.
        val (_, range) = asked.last()
        val fragment = files.getValue(135).copyOfRange(range.first, range.last + 1)
        val pictures = inside(fragment, "mdat").let { bytes -> ByteArray(bytes.remaining()).also { bytes.get(it) } }
        val sizes = rows(file, "$stbl/stsz", 3)
        val start = rows(file, "$stbl/stco").single()
        assertEquals(24, sizes.size)
        assertArrayEquals(pictures, file.copyOfRange(start, start + sizes.sum()))
        assertEquals(file.size, start + sizes.sum())
        assertEquals(listOf(135 to (0 until head), 135 to range), asked.toList())
    }
    @Test fun aClipOfSeveralFragmentsHasAKeyFrameForEach() {
        publish(135, moving(3_000, 60), seconds = 3)
        val file = get().file!!.readBytes()
        assertEquals(listOf(1, 13), rows(file, "moov/trak/mdia/minf/stbl/stss"))
        assertEquals(listOf(24, 250), rows(file, "moov/trak/mdia/minf/stbl/stts"))
    }

    /* ---- Data ---- */

    private fun spent() = asked.sumOf { (_, range) -> range.count() }
    @Test fun aSongNeverSpendsMoreThanItsLimit() {
        publish(135, moving(1_400_000, 12), width = 4_100)
        publish(134, moving(500_000, 12), width = 2_300)
        assertNotNull(get().file)
        assertEquals("480p did not fit", listOf(135, 134, 134), asked.map { it.first })
        assertTrue("${spent()}", spent() <= LoopClip.BUDGET)
        asked.clear()
        assertNotNull(get(sharp = true).file)
        assertEquals("without 720p, the best there is", listOf(135, 135), asked.map { it.first })
        assertTrue("${spent()}", spent() <= LoopClip.SHARP_BUDGET)
        publish(136, moving(4_000_000, 12), width = 9_200)
        publish(135, moving(4_000_000, 12), width = 4_100)
        publish(134, moving(4_000_000, 12), width = 2_300)
        File(directory, "$id-hd.mp4").delete(); File(directory, "$id.mp4").delete(); asked.clear()
        assertEquals("CLIP_UNAVAILABLE", failure(sharp = true))
        assertTrue("${spent()}", spent() < 10_000)
        // It would fit if its index were free.
        tracks = emptyList(); asked.clear()
        publish(135, List(12) { LoopClip.BUDGET })
        assertEquals("CLIP_UNAVAILABLE", failure())
        assertTrue("${spent()}", spent() < 10_000)
    }
    @Test fun savedOnlyNeverUsesTheNetwork() {
        status = { _, _ -> throw AssertionError("asked") }
        val nobody = LoopClip.Origin { _, _ -> throw AssertionError("asked") }
        assertEquals(LoopClip.Clip(null), get(savedOnly = true, origin = nobody))
        // Through the app's own folder.
        val context = RuntimeEnvironment.getApplication()
        assertEquals(LoopClip.Clip(null), LoopClip.get(context, id, savedOnly = true))
        val kept = File(File(context.cacheDir, "clips").apply { mkdirs() }, "$id.mp4").apply { writeText("clip") }
        assertEquals(LoopClip.Clip(kept), LoopClip.get(context, id, savedOnly = true))
        assertEquals(LoopClip.Clip(kept), LoopClip.get(context, id))
        assertEquals("the plain one is better than nothing", LoopClip.Clip(kept), LoopClip.get(context, id, sharp = true, savedOnly = true))
    }
    @Test fun aSavedClipIsNotDownloadedAgain() {
        publish(135, moving()); publish(136, moving(10_000), width = 200)
        val plain = get()
        asked.clear()
        assertEquals(plain, get())
        assertEquals(0, asked.size)
        val sharp = get(sharp = true)
        assertEquals(listOf(136, 136), asked.map { it.first })
        assertEquals("$id-hd.mp4", sharp.file!!.name)
        plain.file!!.delete(); asked.clear()
        assertEquals("the sharp one also serves the plain request", sharp, get())
        assertEquals(0, asked.size)
    }
    @Test fun withoutTheSharpOneThePlainOneWillDo() {
        publish(135, moving())
        val plain = get()
        status = { _, _ -> -1 }
        assertEquals(plain, get(sharp = true))
    }

    /* ---- The folder ---- */

    private fun hoursAgo(hours: Int) = System.currentTimeMillis() - hours * 3_600_000L
    @Test fun theClipsUnusedForLongestMakeRoom() {
        directory.mkdirs()
        val clips = (1..5).map { n -> File(directory, "$n.mp4").apply { writeBytes(ByteArray(100)); setLastModified(hoursAgo(9 - n)) } }
        val still = File(directory, "old.still").apply { createNewFile(); setLastModified(hoursAgo(90)) }
        val halfway = File(directory, "old.part").apply { createNewFile(); setLastModified(hoursAgo(90)) }
        val current = File(directory, "now.part").apply { createNewFile() }
        LoopClip.trim(directory, clips[0], 300)
        assertEquals("the new one and the two used last", listOf(true, false, false, true, true), clips.map { it.exists() })
        assertTrue(still.exists() && current.exists())
        assertFalse(halfway.exists())
    }
    @Test fun usingAClipKeepsItOnThePhone() {
        publish(135, moving())
        val clip = get().file!!
        clip.setLastModified(hoursAgo(9))
        get(savedOnly = true)
        assertTrue(clip.lastModified() > hoursAgo(1))
    }
    @Test fun twoAtOnceShareTheSameWork() {
        publish(135, moving())
        for (works in listOf(true, false)) {
            directory.deleteRecursively(); asked.clear(); fresh.clear()
            status = { _, _ -> if (works) 206 else -1 }
            val both = CountDownLatch(1)
            val slow = LoopClip.Origin { _, again -> fresh += again; both.await(5, TimeUnit.SECONDS); tracks }
            val requests = List(2) { CompletableFuture.supplyAsync { get(origin = slow) } }
            Thread.sleep(300)
            both.countDown()
            if (works) assertEquals(requests[0].get(), requests[1].get())
            else requests.forEach { assertEquals("AUDIO_NETWORK", (assertThrows(ExecutionException::class.java) { it.get() }.cause as ProviderFailure).code) }
            assertEquals(1, fresh.size)
            assertEquals(if (works) 2 else 1, asked.size)
        }
    }

    /* ---- What goes wrong ---- */

    @Test fun aCutConnectionLeavesNothingBehind() {
        val head = publish(135, moving())
        status = { _, from -> if (from >= head) -1 else 206 }
        assertEquals("AUDIO_NETWORK", failure())
        assertEquals(emptyList<String>(), names())
        // Cut in the middle of the answer.
        status = { _, _ -> 206 }
        val whole = files.getValue(135)
        files[135] = whole.copyOf(head + 100)
        val short = client.newBuilder().apply { interceptors().add(0) { chain ->
            val answer = chain.proceed(chain.request())
            val bytes = answer.body!!.bytes()
            answer.newBuilder().body(bytes.copyOf(bytes.size - 1).toResponseBody()).build()
        } }.build()
        files[135] = whole
        assertEquals("AUDIO_NETWORK", assertThrows(ProviderFailure::class.java) { LoopClip.get(directory, id, false, false, short, origin) }.code)
        assertEquals(emptyList<String>(), names())
        // The whole video instead of the piece that was asked for.
        status = { _, _ -> 200 }
        assertEquals("AUDIO_NETWORK", failure())
        assertEquals(emptyList<String>(), names())
        status = { _, _ -> 206 }
        assertNotNull("and the next time it works", get().file)
        assertEquals(listOf("$id.mp4"), names())
    }
    @Test fun whatCannotBeWrittenLeavesNothingBehind() {
        publish(135, moving())
        File(directory, "$id.part").mkdirs()
        assertEquals("STORAGE_FULL", failure())
        assertEquals(emptyList<String>(), names())
        assertNotNull(get().file)
    }
    @Test fun aLinkThatOnlyGivesItsFirstMinuteStillGivesAClip() {
        val head = publish(135, moving())
        status = { _, from -> if (from > head + 60_000) 403 else 206 }
        assertNotNull(get().file)
        assertEquals("with the same link", listOf(false), fresh.toList())
        assertEquals(3, asked.size)
    }
    @Test fun aRefusedVideoGetsNewLinksOnce() {
        publish(135, moving())
        status = { link, _ -> if (link.endsWith("n=1")) 403 else 206 }
        val renewing = LoopClip.Origin { _, again -> fresh += again; tracks.map { it.copy(url = it.url.replace("n=1", if (again) "n=2" else "n=1")) } }
        assertNotNull(get(origin = renewing).file)
        assertEquals(listOf(false, true), fresh.toList())
        get().file!!.delete(); fresh.clear()
        status = { _, _ -> 403 }
        assertEquals("CLIP_REFUSED", failure())
        assertEquals(listOf(false, true), fresh.toList())
        assertEquals(emptyList<String>(), names())
    }
    @Test fun aVideoWithoutAUsableFileIsNotTakenForAFixedPicture() {
        assertEquals("CLIP_UNAVAILABLE", failure())
        publish(135, moving())
        files[135] = ByteArray(files.getValue(135).size) { 1 }
        assertEquals("CLIP_UNAVAILABLE", failure())
        val blocked = LoopClip.Origin { _, _ -> throw ProviderFailure("AUDIO_BLOCKED", -1, "youtube", "playback", "") }
        assertEquals("AUDIO_BLOCKED", assertThrows(ProviderFailure::class.java) { get(origin = blocked) }.code)
        assertEquals(emptyList<String>(), names())
    }

    /* ---- The links ---- */

    @Test fun theLinksAreAskedOnceUntilTheyExpire() {
        var now = 1_000_000_000L
        var times = 0
        NativeNetwork.clock = { now }
        NativeNetwork.tracksResolver = { times++; listOf(NativeNetwork.VideoTrack(135, 854, 480, "https://r1.googlevideo.com/videoplayback?expire=${now / 1000 + 3_600}", 900)) }
        val first = NativeNetwork.videoTracks(id)
        assertEquals(first, NativeNetwork.videoTracks(id))
        assertEquals(1, times)
        now += 3_000_000
        NativeNetwork.videoTracks(id)
        assertEquals("they were about to expire", 2, times)
        NativeNetwork.videoTracks(id, fresh = true)
        assertEquals(3, times)
    }
    @Test fun whenYouTubeLimitsTheRequestsTheBackgroundsWait() {
        var now = 1_000_000_000L
        var times = 0
        NativeNetwork.clock = { now }
        NativeNetwork.tracksResolver = { times++; throw YoutubeSourceFailure("http", 429) }
        repeat(3) { assertEquals("AUDIO_RATE_LIMIT", assertThrows(ProviderFailure::class.java) { NativeNetwork.videoTracks(id) }.code) }
        assertEquals(1, times)
        now += 31 * 60_000
        assertThrows(ProviderFailure::class.java) { NativeNetwork.videoTracks(id) }
        assertEquals(2, times)
    }

    /**
     * Real videos, by hand: `-PnetworkSmoke=true`, with MURMUR_CLIP_IDS (`id`, or `id+` for the sharp one) and
     * MURMUR_CLIP_DIR to keep the files and look at them.
     */
    @Test fun clipsOfRealVideos() {
        assumeTrue("Opt-in live network smoke", System.getProperty("murmur.networkSmoke") == "true")
        val target = System.getenv("MURMUR_CLIP_DIR")?.let(::File) ?: directory
        for (wanted in (System.getenv("MURMUR_CLIP_IDS") ?: "q3lX2p_Uy9I,YijExK9xK70").split(",")) {
            var bytes = 0L
            val measured = NativeNetwork.mediaClient.newBuilder().addNetworkInterceptor { chain ->
                chain.proceed(chain.request()).also { bytes += it.header("Content-Length")?.toLong() ?: 0 }
            }.build()
            val started = System.currentTimeMillis()
            val report = try {
                val clip = LoopClip.get(target, wanted.removeSuffix("+"), wanted.endsWith("+"), false, measured) { videoId, again ->
                    NativeNetwork.videoTracks(videoId, again).also { println("CLIP $wanted enlaces en ${System.currentTimeMillis() - started} ms, nuevos=$again, ${it.map { track -> track.itag }}") }
                }
                clip.file?.let { "${it.name} ${it.length()} bytes" } ?: "imagen fija"
            } catch (failure: ProviderFailure) { "${failure.code} ${failure.status} ${failure.message}" }
            println("CLIP $wanted $report, $bytes bytes de video descargados, ${System.currentTimeMillis() - started} ms")
            Thread.sleep(1_500)
        }
    }
}
