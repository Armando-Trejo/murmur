package com.personal.murmur

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Looper
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetworkCapabilities
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** The signal drops for longer than the buffer: the song waits and goes on by itself, unless it was paused. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class NetworkRecoveryTest {
    private val song = JSONObject().put("id", "yt:AAAAAAAAAAA").put("queueId", "q-a").put("videoId", "AAAAAAAAAAA")
        .put("source", "youtube").put("title", "A").put("artist", "Artista")
    private val wait = HybridMediaService::class.java.getDeclaredMethod("waitForNetwork", JSONObject::class.java,
        java.lang.Long.TYPE, java.lang.Long.TYPE, java.lang.Boolean.TYPE).apply { isAccessible = true }

    private fun signal(service: HybridMediaService, on: Boolean) {
        val manager = service.getSystemService(ConnectivityManager::class.java)
        val capabilities = ShadowNetworkCapabilities.newInstance()
        if (on) shadowOf(capabilities).addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        else shadowOf(capabilities).removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        shadowOf(manager).setNetworkCapabilities(manager.activeNetwork, capabilities)
    }

    private fun pass(seconds: Long) = repeat(seconds.toInt() * 2) {
        shadowOf(Looper.getMainLooper()).idleFor(500, TimeUnit.MILLISECONDS); Thread.sleep(15)
    }

    private fun scenario(refused: Boolean = false, body: (HybridMediaService, AtomicInteger) -> Unit) {
        val controller = Robolectric.buildService(HybridMediaService::class.java).create()
        val service = controller.get()
        val asked = AtomicInteger()
        val source = YouTubeMusicResolver.Audio(200, "", listOf(PlaybackSource("https://127.0.0.1:1/fresh")))
        NativeNetwork.directResolver = { asked.incrementAndGet(); source }
        NativeNetwork.extractorResolver = { asked.incrementAndGet(); source }
        try {
            service.playSources(listOf(PlaybackSource("https://127.0.0.1:1/old")), song)
            wait.invoke(service, song, 61_000L, PlaybackRequests.snapshot(), refused)
            body(service, asked)
        } finally { controller.destroy() }
    }

    @After fun restore() = NativeNetwork.restoreForTests()

    @Test fun goesOnAtTheSameSecondWhenTheSignalIsBack() = scenario { service, asked ->
        signal(service, false)
        pass(40)
        assertTrue("Still waiting without a signal", service.waitingNetwork)
        assertTrue("It counts as loading, not as stopped", service.youtubeLoading)
        assertEquals("No request is spent without a network", 0, asked.get())
        signal(service, true)
        pass(3)
        assertTrue(asked.get() >= 1)
        assertEquals("https://127.0.0.1:1/fresh", service.primaryPlayer.currentMediaItem?.localConfiguration?.uri.toString())
        assertTrue(service.primaryPlayer.playWhenReady)
        assertEquals(61_000L, service.youtubePositionMs)
    }

    @Test fun pausingEndsTheWait() = scenario { service, asked ->
        signal(service, false)
        pass(3)
        PlaybackRequests.next(); service.pausePlayback()
        assertFalse(service.waitingNetwork)
        signal(service, true)
        pass(5)
        assertEquals("A paused song never starts by itself", 0, asked.get())
        assertFalse(service.primaryPlayer.playWhenReady)
    }

    @Test fun pausingFromTheNotificationEndsTheWaitAndPlayGoesOn() = scenario { service, asked ->
        signal(service, false)
        pass(3)
        service.primaryPlayer.pause()
        pass(1)
        assertFalse(service.waitingNetwork)
        signal(service, true)
        pass(20)
        assertEquals("A paused song never starts by itself", 0, asked.get())
        assertFalse(service.primaryPlayer.playWhenReady)
        assertEquals("It keeps its second", 61_000L, service.primaryPlayer.currentPosition)
        service.primaryPlayer.play()
        pass(20)
        assertTrue("Play recovers it", asked.get() >= 1)
        assertTrue(service.primaryPlayer.playWhenReady)
    }

    @Test fun aSongYouTubeKeepsRefusingIsHandedOverInsteadOfWaitingForever() = scenario(refused = true) { service, _ ->
        assertTrue("It counts as loading while it tries", service.youtubeLoading)
        assertFalse("It is not a lost signal", service.waitingNetwork)
        repeat(3) { wait.invoke(service, song, 61_000L, PlaybackRequests.snapshot(), true) }
        assertTrue("Still trying", service.primaryPlayer.playWhenReady)
        wait.invoke(service, song, 61_000L, PlaybackRequests.snapshot(), true)
        assertFalse("It gives up, and the queue finds another version or goes on", service.primaryPlayer.playWhenReady)
        pass(5)
        assertFalse(service.waitingNetwork)
    }

    /** Android hands the sound to somebody else for good. */
    private fun loseFocus(service: HybridMediaService) {
        val request = shadowOf(service.getSystemService(android.media.AudioManager::class.java)).lastAudioFocusRequest
        val listener = request.listener ?: request.audioFocusRequest.let { it.javaClass
            .getDeclaredMethod("getOnAudioFocusChangeListener").apply { isAccessible = true }.invoke(it) as android.media.AudioManager.OnAudioFocusChangeListener }
        listener.onAudioFocusChange(android.media.AudioManager.AUDIOFOCUS_LOSS)
        pass(1)
    }

    @Test fun theSpotifySongLeftBehindDoesNotPauseTheOneJustPicked() {
        val controller = Robolectric.buildService(HybridMediaService::class.java).create()
        val service = controller.get()
        try {
            service.playSources(listOf(PlaybackSource("https://127.0.0.1:1/song")), song)
            shadowOf(Looper.getMainLooper()).idle()
            val until = HybridMediaService::class.java.getDeclaredField("leavingWebUntil").apply { isAccessible = true }
            until.setLong(service, android.os.SystemClock.elapsedRealtime() + 5_000)
            loseFocus(service)
            assertTrue("MURMUR does not pause itself", service.primaryPlayer.playWhenReady)
            until.setLong(service, 0)
            loseFocus(service)
            assertFalse("Another app does pause it", service.primaryPlayer.playWhenReady)
        } finally { controller.destroy() }
    }
}
