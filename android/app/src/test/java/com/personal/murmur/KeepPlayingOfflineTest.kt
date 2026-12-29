package com.personal.murmur

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Looper
import com.personal.murmur.spotify.SpotifyEngineBackend
import com.personal.murmur.spotify.SpotifyEngineEvents
import com.personal.murmur.spotify.SpotifyIntegratedPlayer
import com.personal.murmur.spotify.SpotifyPcmOutput
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetworkCapabilities
import java.net.UnknownHostException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.TimeUnit

/** Without signal the music goes on with what the phone keeps, and the queue goes on when it is back. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class KeepPlayingOfflineTest {
    private val context: android.app.Application get() = RuntimeEnvironment.getApplication()
    private fun freshCache() = MediaCache::class.java.getDeclaredField("cache").apply { isAccessible = true }.let { field ->
        (field.get(MediaCache) as? androidx.media3.datasource.cache.SimpleCache)?.release(); field.set(MediaCache, null)
    }
    @Before fun start() {
        freshCache(); OfflineReserve.setEnabled(context, true); OfflineReserve.held = false; reserve()
        shadowOf(context).grantPermissions(context.packageName + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION")
        NativeNetwork.directResolver = { throw UnknownHostException("sin señal") }
        NativeNetwork.extractorResolver = { throw UnknownHostException("sin señal") }
    }
    @After fun end() { freshCache(); OfflineReserve.held = false; NativeNetwork.restoreForTests() }

    private fun id(letter: Char) = letter.toString().repeat(11)
    private fun song(letter: Char) = JSONObject().put("id", "yt:${id(letter)}").put("videoId", id(letter)).put("queueId", "q-$letter")
        .put("source", "youtube").put("title", letter.toString()).put("artist", "Artista").put("duration", 200)
    private fun reserve(vararg letters: Char) =
        OfflineReserve.save(context, JSONObject().put("tracks", JSONArray(letters.map { song(it) })).toString())
    private val sound = ByteBuffer.allocate(44 + 88_200).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("RIFF".toByteArray()); putInt(capacity() - 8); put("WAVEfmt ".toByteArray()); putInt(16); putShort(1); putShort(1)
        putInt(44100); putInt(88200); putShort(2); putShort(16); put("data".toByteArray()); putInt(88_200)
    }.array()
    private fun keep(letter: Char, bytes: ByteArray = sound) {
        val cache = MediaCache.get(context)
        val key = MediaCache.key("https://rr1.googlevideo.com/videoplayback?itag=140&clen=${bytes.size}&sig=x", id(letter))!!
        val hole = cache.startReadWrite(key, 0, bytes.size.toLong())
        val file = cache.startFile(key, 0, bytes.size.toLong())
        file.writeBytes(bytes)
        cache.commitFile(file, bytes.size.toLong())
        cache.releaseHoleSpan(hole)
    }

    private fun signal(service: HybridMediaService, on: Boolean) {
        val manager = service.getSystemService(ConnectivityManager::class.java)
        val capabilities = ShadowNetworkCapabilities.newInstance()
        if (on) shadowOf(capabilities).addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        else shadowOf(capabilities).removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        shadowOf(manager).setNetworkCapabilities(manager.activeNetwork, capabilities)
    }
    private fun pass(seconds: Int) = repeat(seconds * 2) {
        shadowOf(Looper.getMainLooper()).idleFor(500, TimeUnit.MILLISECONDS); Thread.sleep(20)
    }
    /** The phone's clock runs ahead of the threads that read the disk: those get their time too. */
    private fun until(seconds: Int, what: String, done: () -> Boolean) {
        repeat(seconds * 4) { if (done()) return; shadowOf(Looper.getMainLooper()).idleFor(250, TimeUnit.MILLISECONDS); Thread.sleep(20) }
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (!done() && System.nanoTime() < deadline) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(20) }
        assertTrue(what, done())
    }
    private fun follows(service: HybridMediaService, title: String, seconds: Int = 8) = until(seconds, "$title does not sound") { playing(service) == title }
    private fun entries(service: HybridMediaService) = service.snapshotQueue().let { queue -> (0 until queue.length()).map { queue.getJSONObject(it) } }
    private fun titles(service: HybridMediaService) = entries(service).joinToString("") { it.getString("title") }
    private fun playing(service: HybridMediaService) = service.track?.optString("title")
    private val wait = HybridMediaService::class.java.getDeclaredMethod("waitForNetwork", JSONObject::class.java,
        java.lang.Long.TYPE, java.lang.Long.TYPE, java.lang.Boolean.TYPE).apply { isAccessible = true }

    /** «a» sounds and its data runs out at [cutAt]; «b» and «c» wait. */
    private fun cut(cutAt: Long = 61_000L, on: Boolean = false, body: (HybridMediaService) -> Unit) = service { service ->
        signal(service, on)
        val first = song('a')
        service.playSources(listOf(PlaybackSource("https://127.0.0.1:1/a")), first)
        service.setUpcoming(listOf(song('b'), song('c')))
        wait.invoke(service, first, cutAt, PlaybackRequests.snapshot(), false)
        body(service)
    }
    private fun service(body: (HybridMediaService) -> Unit) {
        val controller = Robolectric.buildService(HybridMediaService::class.java).create()
        try { body(controller.get()) } finally { controller.destroy() }
    }

    @Test fun aKeptSongFollowsAndTheOneThatWasCutComesBack() {
        keep('r'); reserve('r')
        cut { service ->
            follows(service, "r")
            assertEquals("The cut song waits right after the kept one", "arabc", titles(service))
            val queue = entries(service)
            assertTrue(queue[1].getBoolean("reserve") && queue[1].getString("queueId").startsWith("kept-"))
            assertTrue(queue[2].getString("queueId").startsWith("again-") && !queue[2].has("reserve"))
            assertTrue(service.primaryPlayer.playWhenReady)
            until(3, "It is not read from the phone") { service.primaryPlayer.duration == 1_000L }
            assertNull(service.primaryPlayer.playerError)
        }
    }

    @Test fun whatWasWaitingAndIsOnThePhoneGoesFirst() {
        keep('c'); keep('r'); reserve('r')
        cut { service -> follows(service, "c"); assertEquals("acab", titles(service)) }
    }

    @Test fun aSongPastItsHalfDoesNotComeBack() {
        keep('r'); reserve('r')
        cut(cutAt = 150_000L) { service -> follows(service, "r"); assertEquals("arbc", titles(service)) }
    }

    @Test fun offWaitsForTheSignalAsBefore() {
        keep('r'); reserve('r'); OfflineReserve.setEnabled(context, false)
        cut { service -> pass(8); assertEquals("abc", titles(service)); assertTrue(service.waitingNetwork) }
    }

    @Test fun aGuestOfAJamHearsOnlyTheHost() {
        keep('r'); reserve('r'); OfflineReserve.held = true
        cut { service -> pass(8); assertEquals("abc", titles(service)); assertTrue(service.waitingNetwork) }
    }

    @Test fun withNothingKeptItWaitsAndLooksAgain() = cut { service ->
        pass(8)
        assertEquals("abc", titles(service)); assertTrue(service.waitingNetwork)
        keep('r'); reserve('r')
        follows(service, "r", 20)
    }

    @Test fun aPauseIsRespected() {
        keep('r'); reserve('r')
        cut { service ->
            pass(1); service.primaryPlayer.pause(); pass(10)
            assertEquals("a", playing(service)); assertEquals("abc", titles(service))
            assertFalse(service.primaryPlayer.playWhenReady)
        }
    }

    @Test fun aNetworkThatBringsNothingCountsToo() {
        keep('r'); reserve('r')
        cut(on = true) { service ->
            pass(3); assertEquals("Not yet: it may be a hiccup", "a", playing(service))
            follows(service, "r", 12)
            pass(3); assertTrue("The same cut is announced once", told(service))
        }
    }
    @Test fun eachSongThatIsAskedForGetsItsOwnTimeToOpen() {
        keep('r'); reserve('r')
        // It takes the call and never answers.
        java.net.ServerSocket(0).use { mute ->
            service { service ->
                signal(service, true)
                fun ask(letter: Char) {
                    PlaybackRequests.next()
                    service.playSources(listOf(PlaybackSource("http://127.0.0.1:${mute.localPort}/$letter")), song(letter))
                }
                ask('a'); pass(12); assertEquals("a", playing(service))
                ask('b'); pass(12); assertEquals("The silence of the song before does not count", "b", playing(service))
                follows(service, "r")
            }
        }
    }
    private fun told(service: HybridMediaService) =
        HybridMediaService::class.java.getDeclaredField("reserveTold").apply { isAccessible = true }.getBoolean(service)

    @Test fun whatTheScreenPutAndSaidIsNotAnnouncedAgain() {
        keep('r')
        service { service ->
            signal(service, true)
            service.playSources(listOf(MediaCache.complete(context, id('r'))!!), song('r').put("reserve", true))
            service.primaryPlayer.pause()
            assertFalse(told(service)); pass(2); assertTrue(told(service))
            // The listener's own music again, with signal: the next cut is another one.
            service.playSources(listOf(PlaybackSource("https://127.0.0.1:1/a")), song('a'))
            service.primaryPlayer.pause(); pass(2); assertFalse(told(service))
        }
    }

    @Test fun nextGoesToAKeptSong() {
        keep('r'); reserve('r')
        cut { service ->
            service.primaryPlayer.pause(); pass(4)
            assertEquals("a", playing(service))
            service.advanceNative(); follows(service, "r")
            assertEquals("What the listener skipped does not come back", "arbc", titles(service))
        }
    }

    @Test fun theSignalBackTakesOutTheKeptSongThatHadNotStarted() = service { service ->
        signal(service, false)
        service.playSources(listOf(PlaybackSource("https://127.0.0.1:1/a")), song('a'))
        service.primaryPlayer.pause()
        service.setUpcoming(listOf(song('r').put("reserve", true), song('b')))
        pass(4); assertEquals("arb", titles(service))
        signal(service, true); pass(2); assertEquals("ab", titles(service))
    }
    private fun field(name: String) = HybridMediaService::class.java.getDeclaredField(name).apply { isAccessible = true }
    private fun load(service: HybridMediaService) = (field("loads").get(service) as Map<*, *>)[service.primaryPlayer] as WholeSongLoadControl

    @Test fun theSignalBackInTheMiddleOfAMixIsNotForgotten() = service { service ->
        signal(service, false)
        service.playSources(listOf(PlaybackSource("https://127.0.0.1:1/a")), song('a'))
        service.primaryPlayer.pause()
        service.setUpcoming(listOf(song('r').put("reserve", true), song('b')))
        pass(4)
        field("fade").set(service, kotlinx.coroutines.Job())
        // Paused, the clock of the service looks every couple of seconds.
        signal(service, true); pass(3); assertEquals("arb", titles(service))
        field("fade").set(service, null); pass(3); assertEquals("ab", titles(service))
    }

    @Test fun whatFailedWithoutSignalDoesNotCountOnceItIsBack() = service { service ->
        signal(service, false)
        service.playSources(listOf(PlaybackSource("https://127.0.0.1:1/a")), song('a'))
        service.primaryPlayer.pause()
        service.setUpcoming(listOf(song('b')))
        // The next song was asked for in vain an instant before.
        field("unreachable").set(service, id('b')); field("preloadRetryAt").set(service, Long.MAX_VALUE)
        pass(4); assertNotNull(field("unreachable").get(service))
        signal(service, true); pass(3)
        assertNull(field("unreachable").get(service)); assertEquals("It is asked for again at once", 0L, field("preloadRetryAt").get(service))
    }

    @Test fun aSongStillOnItsWaySaysNothingOfTheOneChainedBehindIt() = service { service ->
        val starved = HybridMediaService::class.java.getDeclaredMethod("starved", JSONObject::class.java,
            java.lang.Boolean.TYPE, java.lang.Long.TYPE, java.lang.Long.TYPE).apply { isAccessible = true }
        val next = song('b')
        field("chainedTrack").set(service, next)
        fun gaveUp(whole: Boolean, second: Int) = starved.invoke(service, next, whole, 5_000L, second * 1_000L) as Boolean
        assertFalse(gaveUp(false, 1)); assertFalse("A slow network has not got to it", gaveUp(false, 60))
        assertFalse(gaveUp(true, 61)); assertFalse("Nobody has asked for it yet", gaveUp(true, 80))
        load(service).nextWhole = true
        assertFalse("Its time counts from here", gaveUp(true, 81)); assertFalse(gaveUp(true, 88)); assertTrue(gaveUp(true, 89))
    }

    @Test fun whoLooksForAPartOfAMixHasNotSettledOnItYet() = service { service ->
        signal(service, false) // Without a network it counts as paid by use.
        val pace = HybridMediaService::class.java.getDeclaredMethod("paceDownloads", java.lang.Long.TYPE, java.lang.Long.TYPE).apply { isAccessible = true }
        fun whole(vararg at: Long): Boolean { at.forEach { pace.invoke(service, it, 3_600_000L) }; return load(service).whole }
        assertFalse(whole(0, 2_000, 4_000)); assertTrue(whole(5_000)); assertTrue(load(service).sparing)
        assertFalse("A jump ahead", whole(1_800_000, 1_802_000, 1_804_000)); assertTrue(whole(1_805_000))
        assertFalse("And one back", whole(60_000, 62_000)); assertTrue(whole(65_000))
    }

    @Test fun aBrokenCopyIsForgottenAndDoesNotRepeat() {
        keep('r', ByteArray(4_000) { 7 }); reserve('r')
        cut { service ->
            follows(service, "r")
            until(12, "It cannot be offered again") { MediaCache.complete(context, id('r')) == null }
            pass(8)
            assertEquals("ar", titles(service).take(2)); assertEquals(1, titles(service).count { it == 'r' })
            keep('s'); reserve('s'); follows(service, "s", 20)
        }
    }

    // ---------- Spotify ----------
    private class Engine : SpotifyEngineBackend {
        var events: SpotifyEngineEvents? = null
        var says = "playing"
        override fun start(context: android.content.Context, token: String, deviceId: String, credentials: String, cache: String, output: SpotifyPcmOutput, events: SpotifyEngineEvents) { this.events = events }
        override fun load(uri: String) { events!!.onEvent(says, uri, 0) }
        override fun play() {}
        override fun pause() {}
        override fun seek(position: Long) {}
        override fun shutdown() {}
    }
    private val uri = "spotify:track:" + "A".repeat(22)
    private fun spotify(says: String, body: (HybridMediaService, Engine) -> Unit) = service { service ->
        val engine = Engine().apply { this.says = says }
        val player = SpotifyIntegratedPlayer(service, onNext = {}, backend = engine) { "test-token" }
        fun put(name: String, value: Any?) = HybridMediaService::class.java.getDeclaredField(name).apply { isAccessible = true }.set(service, value)
        put("integratedDelegate", lazyOf(player))
        val track = JSONObject().put("id", "sp:one").put("queueId", "q-e").put("spotifyUri", uri).put("source", "spotify")
            .put("title", "e").put("artist", "Artista").put("duration", 230)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
        try {
            signal(service, true)
            scope.launch { player.load(track) }
            until(10, "The player did not open") { engine.events != null }
            put("track", track); put("spotifyActive", true)
            service.setUpcoming(listOf(song('b')))
            pass(1)
            body(service, engine)
        } finally { scope.cancel() }
    }

    @Test fun spotifyThatStandsStillGivesWayToAKeptSong() {
        keep('r'); reserve('r')
        spotify("playing") { service, engine ->
            repeat(4) { engine.events!!.onEvent("position", uri, 60_000L + it * 1_000); pass(1) }
            assertEquals("With signal nothing changes", "e", playing(service))
            signal(service, false)
            repeat(4) { engine.events!!.onEvent("position", uri, 64_000L + it * 1_000); pass(1) }
            assertEquals("It still has data: it sounds to its last second", "e", playing(service))
            follows(service, "r", 10); assertFalse(service.spotifyActive)
            assertEquals("ereb", titles(service))
        }
    }

    @Test fun spotifyThatNeverStartsGivesWayToAKeptSong() {
        keep('r'); reserve('r')
        spotify("loading") { service, _ ->
            signal(service, false); follows(service, "r", 10)
            assertFalse(service.spotifyActive)
        }
    }
}
