package com.personal.murmur
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Test
import org.junit.Assume.assumeTrue
import org.junit.Assert.*
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.search.SearchInfo
import org.schabi.newpipe.extractor.stream.StreamInfoItem
class ExtractorNetworkSmokeTest {
    @Test fun publicYouTubeSearchAndStreamExtraction() {
        assumeTrue("Opt-in live network smoke", System.getProperty("murmur.networkSmoke") == "true")
        NativeNetwork.init()
        val search = SearchInfo.getInfo(ServiceList.YouTube, ServiceList.YouTube.searchQHFactory.fromQuery("Caifanes Afuera", emptyList(), ""))
        val track = search.relatedItems.filterIsInstance<StreamInfoItem>().firstOrNull { it.duration > 0 } ?: error("No public search results")
        val id = track.url.substringAfter("v=").substringBefore('&')
        val info = NativeNetwork.extract(id)
        val stream = NativeNetwork.audio(info)
        assertTrue(info.duration > 0)
        assertTrue(stream.content.startsWith("https://"))
        assertTrue(stream.averageBitrate > 0)
        val resolved=NativeNetwork.resolveAudio(id).sources.first()
        val agent=if(resolved.uri.toHttpUrl().queryParameter("c")=="ANDROID_MUSIC")YouTubeMusicResolver.USER_AGENT else NativeNetwork.USER_AGENT
        NativeNetwork.client.newCall(okhttp3.Request.Builder().url(resolved.uri).header("User-Agent",agent).header("Referer","https://www.youtube.com/").header("Range","bytes=0-1023").build()).execute().use { response ->
            assertTrue("Audio URL returned HTTP ${response.code}", response.isSuccessful)
            val bytes = response.body?.byteStream()?.readNBytes(1024) ?: byteArrayOf()
            assertTrue("Audio URL returned no media header", bytes.size > 16)
            val mp4 = String(bytes.copyOfRange(4,8), Charsets.US_ASCII) == "ftyp"
            val webm = bytes.take(4).map { it.toInt() and 255 } == listOf(0x1a,0x45,0xdf,0xa3)
            assertTrue("Returned body is not MP4/WebM audio", mp4 || webm)
        }
        NativeNetwork.client.newCall(okhttp3.Request.Builder().url(resolved.uri).header("User-Agent",agent).header("Referer","https://www.youtube.com/").header("Range","bytes=65536-66559").build()).execute().use { response ->
            assertEquals("The stream must support bounded follow-up reads",206,response.code)
            assertTrue(response.header("Content-Range").orEmpty().contains("65536-"))
            assertEquals(1024,response.body!!.byteStream().readNBytes(1024).size)
        }
    }
    /** A whole song saved the way the app does it: complete and with its real size. */
    @Test fun aWholeSongIsSavedOnDisk() {
        assumeTrue("Opt-in live network smoke", System.getProperty("murmur.networkSmoke") == "true")
        NativeNetwork.init()
        val directory = java.nio.file.Files.createTempDirectory("murmur").toFile()
        try {
            val started = System.currentTimeMillis()
            val file = OfflineDownload.save(directory, "9PnOG67flRA", "prueba")
            println("DESCARGA ${file.name} ${file.length()} bytes en ${System.currentTimeMillis() - started} ms")
            assertTrue(file.length() > 1_500_000)
        } finally { directory.deleteRecursively() }
    }
    /**
     * YouTube can serve the first megabyte of a link (about a minute) and then answer 403. Reads every
     * source at several points of the song: what is refused past the first minute shows up here.
     */
    @Test fun linksStayReadableToTheEndOfTheSong() {
        assumeTrue("Opt-in live network smoke", System.getProperty("murmur.networkSmoke") == "true")
        val ids = (System.getProperty("murmur.videoIds") ?: "9PnOG67flRA,qU9mHegkTc4,syjNM66O4qg").split(',')
        val report = StringBuilder()
        for (id in ids) {
            val paths = listOf<Pair<String, () -> List<PlaybackSource>>>(
                "directo" to { YouTubeMusicResolver.resolve(id).sources },
                "extractor" to { NativeNetwork.playbackSources(NativeNetwork.extract(id)) })
            for ((name, sources) in paths) {
                val found = try { sources() } catch (error: Exception) { report.append("$id $name: ${error.javaClass.simpleName} ${error.message?.take(90)}\n"); continue }
                for (source in found.take(6)) {
                    val url = source.uri.toHttpUrl()
                    val length = url.queryParameter("clen")?.toLongOrNull() ?: 0
                    val agent = if (url.queryParameter("c") == "ANDROID_MUSIC") YouTubeMusicResolver.USER_AGENT else NativeNetwork.USER_AGENT
                    val codes = listOf(0L, 900_000L, 1_100_000L, length / 2, length - 2_000).filter { it >= 0 }.map { at ->
                        NativeNetwork.client.newCall(okhttp3.Request.Builder().url(source.uri).header("User-Agent", agent)
                            .header("Range", "bytes=$at-${at + 1023}").build()).execute().use { it.code } }
                    report.append("$id $name c=${url.queryParameter("c")} itag=${url.queryParameter("itag")} pot=${url.queryParameter("pot") != null} ${source.mime} clen=$length $codes\n")
                }
            }
        }
        println(report)
    }

    /** Why songs do not open: the reason of each client, for the ids in MURMUR_VIDEO_IDS. */
    @Test fun whyASongDoesNotOpen() {
        assumeTrue(System.getProperty("murmur.networkSmoke")=="true")
        val ids = System.getenv("MURMUR_VIDEO_IDS").orEmpty().split(',').filter { it.length == 11 }
        for (id in ids) {
            val failure = runCatching { NativeNetwork.playbackSources(NativeNetwork.extract(id)).size }
            println("ABRE $id " + failure.fold({ "ok $it" }, { e -> generateSequence(e as Throwable?) { it.cause }.take(4).joinToString(" <- ") { it.javaClass.simpleName + ": " + it.message?.take(140) } }))
        }
    }
}
