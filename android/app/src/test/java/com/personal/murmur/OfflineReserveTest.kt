package com.personal.murmur

import androidx.media3.common.util.UnstableApi
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import kotlin.random.Random

/** What the phone holds whole, and which of it sounds when there is no signal. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
@androidx.annotation.OptIn(UnstableApi::class)
class OfflineReserveTest {
    private val context get() = RuntimeEnvironment.getApplication()
    private fun freshCache() = MediaCache::class.java.getDeclaredField("cache").apply { isAccessible = true }.let { field ->
        (field.get(MediaCache) as? androidx.media3.datasource.cache.SimpleCache)?.release(); field.set(MediaCache, null)
    }
    @Before fun start() { freshCache(); OfflineReserve.setEnabled(context, true); OfflineReserve.held = false }
    @After fun end() { freshCache(); OfflineReserve.held = false }

    private fun id(letter: Char) = letter.toString().repeat(11)
    /** Writes [bytes] of a song of [length], as a play that got that far leaves them. */
    private fun keep(letter: Char, length: Int = 4_000, bytes: Int = length, itag: Int = 140) {
        val cache = MediaCache.get(context)
        val key = MediaCache.key("https://rr1.googlevideo.com/videoplayback?itag=$itag&clen=$length&sig=x", id(letter))!!
        val hole = cache.startReadWrite(key, 0, bytes.toLong())
        val file = cache.startFile(key, 0, bytes.toLong())
        file.writeBytes(ByteArray(bytes) { 7 })
        cache.commitFile(file, bytes.toLong())
        cache.releaseHoleSpan(hole)
    }
    private fun song(letter: Char, source: String = "youtube") = JSONObject().put("id", "yt:${id(letter)}").put("videoId", id(letter))
        .put("queueId", "q-$letter").put("source", source).put("title", letter.toString())
    private fun reserve(vararg letters: Char) =
        OfflineReserve.save(context, JSONObject().put("tracks", JSONArray(letters.map { song(it) })).toString())
    private fun choose(waiting: List<JSONObject> = emptyList(), recent: List<String> = emptyList(), seed: Int = 1) =
        OfflineReserve.choose(context, waiting, recent, Random(seed))

    @Test fun onlyAWholeCopyCounts() {
        keep('a'); keep('b', bytes = 3_999)
        assertEquals("https://${MediaCache.KEPT_HOST}/videoplayback?itag=140&clen=4000", MediaCache.complete(context, id('a'))?.uri)
        assertNull("One byte missing would stop the song", MediaCache.complete(context, id('b')))
        assertNull(MediaCache.complete(context, id('c')))
        assertNull(MediaCache.complete(context, "../../x"))
        assertEquals(setOf(id('a'), id('b')), MediaCache.known(context))
    }

    @Test fun theKeptAddressReadsTheSameCopy() {
        keep('a')
        val kept = MediaCache.complete(context, id('a'))!!
        val key = MediaCache.key(kept.uri, id('a'))
        assertEquals("yt:${id('a')}:140:4000", key)
        assertTrue(MediaCache.onThePhone(android.net.Uri.parse(kept.uri)))
        assertFalse(MediaCache.onThePhone(android.net.Uri.parse("https://rr1.googlevideo.com/videoplayback?itag=140&clen=4000")))
        assertEquals("The size is on record: nothing is asked of the network", 4_000L,
            androidx.media3.datasource.cache.ContentMetadata.getContentLength(MediaCache.get(context).getContentMetadata(key!!)))
        MediaCache.forget(context, id('a'))
        assertNull(MediaCache.complete(context, id('a')))
    }

    @Test fun theBestOfTwoCopiesIsUsed() {
        keep('a', length = 3_000, itag = 139); keep('a', length = 9_000, itag = 251)
        assertTrue(MediaCache.complete(context, id('a'))!!.uri.contains("itag=251"))
    }

    @Test fun whatWasWaitingGoesFirst() {
        keep('b'); keep('r'); reserve('r')
        val choice = choose(waiting = listOf(song('x'), song('b'), song('c')))!!
        assertTrue(choice.moved)
        assertEquals("q-b", choice.track.optString("queueId"))
        val other = choose(waiting = listOf(song('x'), song('b', source = "spotify")))!!
        assertFalse("A Spotify song never sounds without its engine", other.moved)
        assertEquals("r", other.track.optString("title"))
    }

    @Test fun nothingKeptIsNotAChoice() {
        reserve('r')
        assertNull(choose())
        assertEquals(0, OfflineReserve.ready(context))
    }

    @Test fun itDoesNotRepeatWhatWasJustHeard() {
        "abc".forEach { keep(it) }; reserve('a', 'b', 'c')
        repeat(20) { seed -> assertEquals("c", choose(recent = listOf("yt:${id('a')}", id('b')), seed = seed)!!.track.optString("title")) }
        assertEquals("All heard: the one heard longest ago", "b",
            choose(recent = listOf(id('b'), id('c'), id('a')))!!.track.optString("title"))
        assertEquals(3, OfflineReserve.ready(context))
    }

    @Test fun whatIsHeardMostComesUpMoreOftenButNotAlways() {
        val letters = "abcdefghijklmnop".toList()
        letters.forEach { keep(it, length = 50) }; reserve(*letters.toCharArray())
        val drawn = (1..400).map { choose(seed = it)!!.track.optString("title")[0] }
        assertTrue(drawn.count { it == 'a' } > drawn.count { it == 'h' })
        assertTrue("Not the same song every time", drawn.toSet().size > 6)
        assertTrue("Only among the ones heard most", drawn.none { it > 'l' })
    }

    @Test fun aDownloadIsUsedOnlyFromItsFolder() {
        val folder = File(context.filesDir, "offline_tracks").apply { mkdirs() }
        val good = File(folder, "a.m4a").apply { writeText("x") }
        val outside = File(context.filesDir, "otro.m4a").apply { writeText("x") }
        assertEquals(good.absolutePath, OfflineReserve.source(context, song('a').put("offlinePath", good.absolutePath))?.uri)
        assertNull(OfflineReserve.source(context, song('a').put("offlinePath", outside.absolutePath)))
        assertNull(OfflineReserve.source(context, song('a').put("offlinePath", folder.absolutePath + "/../otro.m4a")))
        good.delete()
        assertNull(OfflineReserve.localFile(context, good.absolutePath))
    }

    @Test(expected = IllegalArgumentException::class) fun aListWithoutSongsIsRefused() = OfflineReserve.save(context, "{}")

    @Test fun aRoomyPhoneKeepsMore() {
        val mb = 1024L * 1024
        assertEquals(256 * mb, MediaCache.budget(500 * mb))
        assertEquals(400 * mb, MediaCache.budget(4_000 * mb))
        assertEquals(640 * mb, MediaCache.budget(60_000 * mb))
    }
}
