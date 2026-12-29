package com.personal.murmur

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
import java.util.concurrent.TimeUnit

/** «After certain songs the music pauses»: a next song that cannot be opened must not stop the queue. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class NextSongFailsTest {
    private fun song(letter: String) = JSONObject().put("id", "yt:" + letter.repeat(11)).put("queueId", "q-$letter")
        .put("videoId", letter.repeat(11)).put("source", "youtube").put("title", letter).put("artist", "Artista")
    private fun pass(seconds: Long) = repeat(seconds.toInt() * 2) {
        shadowOf(Looper.getMainLooper()).idleFor(500, TimeUnit.MILLISECONDS); Thread.sleep(15)
    }
    private fun titles(service: HybridMediaService) = service.snapshotQueue().let { q -> (0 until q.length()).map { q.getJSONObject(it).getString("title") } }
    private fun scenario(failing: Map<String, String>, body: (HybridMediaService) -> Unit) {
        val controller = Robolectric.buildService(HybridMediaService::class.java).create()
        val resolve = { id: String ->
            failing[id.take(1)]?.let { if (it == "AUDIO_NETWORK") throw java.net.UnknownHostException("sin señal"); throw ProviderFailure(it, 0, "youtube", "audio", "No abre") }
            YouTubeMusicResolver.Audio(200, "", listOf(PlaybackSource("https://127.0.0.1:1/$id")))
        }
        NativeNetwork.directResolver = { resolve(it) }
        NativeNetwork.extractorResolver = { resolve(it) }
        try {
            controller.get().playSources(listOf(PlaybackSource("https://127.0.0.1:1/a")), song("A"))
            controller.get().setUpcoming(listOf(song("B"), song("C"), song("D")))
            // A song in play has already opened the store; these short waits do not count that first time.
            MediaCache.complete(controller.get(), "AAAAAAAAAAA")
            body(controller.get())
        } finally { controller.destroy() }
    }
    private fun playing(service: HybridMediaService) = service.primaryPlayer.currentMediaItem?.mediaId

    @After fun restore() = NativeNetwork.restoreForTests()

    @Test fun goesOnWithTheOneAfterIt() = scenario(mapOf("B" to "AUDIO_UNAVAILABLE")) { service ->
        service.advanceNative(); pass(4)
        assertEquals("yt:CCCCCCCCCCC", playing(service))
        assertTrue(service.primaryPlayer.playWhenReady)
        assertEquals("Nothing is lost or repeated", listOf("A", "B", "C", "D"), titles(service))
    }
    @Test fun skipsSeveralInARow() = scenario(mapOf("B" to "AUDIO_BLOCKED", "C" to "AUDIO_UNAVAILABLE")) { service ->
        service.advanceNative(); pass(6)
        assertEquals("yt:DDDDDDDDDDD", playing(service))
    }
    @Test fun waitsForTheSignalInsteadOfSkipping() = scenario(mapOf("B" to "AUDIO_NETWORK")) { service ->
        service.advanceNative(); pass(2)
        assertTrue(service.waitingNetwork)
        assertTrue(service.youtubeLoading)
    }
    @Test fun aPauseMeanwhileIsRespected() = scenario(mapOf("B" to "AUDIO_UNAVAILABLE")) { service ->
        service.advanceNative()
        repeat(4) { Thread.sleep(15); shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS) }
        PlaybackRequests.next(); service.pausePlayback()
        pass(4)
        assertFalse(service.primaryPlayer.playWhenReady)
    }
}
