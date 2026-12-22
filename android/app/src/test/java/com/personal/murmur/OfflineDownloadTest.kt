package com.personal.murmur

import okhttp3.*
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

/** A song saved on the phone is the whole song, or it is not there. */
class OfflineDownloadTest {
    @get:Rule val folder = TemporaryFolder()
    private val song = ByteArray(2_600_000) { (it * 31 % 251).toByte() }
    private val asked = mutableListOf<Pair<String, String>>()
    private var refuse: (String, Long) -> Int = { _, _ -> 0 }
    private var renewals = 0
    private var fresh = mutableListOf<Boolean>()
    private var renewed: String? = "https://r1.googlevideo.com/videoplayback?n=2"
    private var mime = "audio/mp4"
    private val origin = object : OfflineDownload.Origin {
        override fun sources(videoId: String, fresh: Boolean): List<PlaybackSource> {
            this@OfflineDownloadTest.fresh.add(fresh)
            return listOf(PlaybackSource("https://x/list.m3u8", "application/x-mpegURL"), PlaybackSource("https://r1.googlevideo.com/videoplayback?n=" + if (fresh) 3 else 1, mime))
        }
        override fun renew(link: String): String? { renewals++; return renewed }
    }
    private val client = OkHttpClient.Builder().addInterceptor { chain ->
        val request = chain.request()
        val from = request.header("Range")!!.substringAfter("=").substringBefore("-").toLong()
        val n = request.url.queryParameter("n")!!
        asked.add(n to request.header("Range")!!)
        val code = refuse(n, from)
        if (code < 0) throw IOException("sin red")
        val answer = Response.Builder().request(request).protocol(Protocol.HTTP_1_1).message("")
        if (code > 0) answer.code(code).body(ByteArray(0).toResponseBody()).build()
        else {
            val to = minOf(song.size.toLong(), request.header("Range")!!.substringAfter("-").toLong() + 1)
            answer.code(206).header("Content-Range", "bytes $from-${to - 1}/${song.size}").body(song.copyOfRange(from.toInt(), to.toInt()).toResponseBody()).build()
        }
    }.build()
    private lateinit var directory: File
    @Before fun setUp() { directory = File(folder.root, "offline_tracks") }
    private fun save() = OfflineDownload.save(directory, "abcdefghijk", "Canción 1", client, origin)

    @Test fun readsTheSongInBlocksAndNamesItWithItsVideo() {
        val file = save()
        assertArrayEquals(song, file.readBytes())
        assertEquals("Canci_n_1-abcdefghijk.m4a", file.name)
        assertEquals(3, asked.size)
        assertEquals(listOf(file.name), directory.list()!!.toList())
    }
    @Test fun aLinkRefusedHalfwayGoesOnAtTheSameByte() {
        refuse = { n, from -> if (n == "1" && from > 0) 403 else 0 }
        assertArrayEquals(song, save().readBytes())
        assertEquals(1, renewals)
        assertEquals(listOf(false), fresh)
    }
    @Test fun withoutTheSameFileItStartsOverWithAFreshLink() {
        renewed = null
        refuse = { n, from -> if (n == "1" && from > 0) 403 else 0 }
        assertArrayEquals(song, save().readBytes())
        assertEquals(listOf(false, true), fresh)
    }
    @Test fun aCutConnectionLeavesNothingBehind() {
        refuse = { _, from -> if (from > 0) -1 else 0 }
        val failure = assertThrows(ProviderFailure::class.java) { save() }
        assertEquals("AUDIO_NETWORK", failure.code)
        assertEquals(0, directory.list()!!.size)
    }
    @Test fun refusedForGoodIsNotTakenForANetworkProblem() {
        refuse = { _, _ -> 403 }
        assertEquals("AUDIO_DOWNLOAD_REFUSED", assertThrows(ProviderFailure::class.java) { save() }.code)
        assertEquals(0, directory.list()!!.size)
    }
    @Test fun aSongAlreadyOnThePhoneIsNotDownloadedAgain() {
        val first = save(); asked.clear()
        assertEquals(first, save())
        assertTrue(asked.isEmpty())
    }
    @Test fun webmKeepsItsOwnExtension() { mime = "audio/webm"; assertEquals("webm", save().extension) }
}
