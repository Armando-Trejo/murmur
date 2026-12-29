package com.personal.murmur

import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Timeline
import androidx.media3.exoplayer.LoadControl
import androidx.media3.exoplayer.analytics.PlayerId
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.SinglePeriodTimeline
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** A song that started is loaded to its last second; the window of 45–90 s left it at the mercy of the signal. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class WholeSongLoadControlTest {
    private val travelling = "https://rr1.googlevideo.com/videoplayback?itag=140&clen=9999999"
    private fun song(uri: String, minutes: Int = 20): Timeline =
        SinglePeriodTimeline(minutes * 60_000_000L, true, false, false, null, MediaItem.fromUri(uri))
    private fun control(cap: Int = 1 shl 20) = WholeSongLoadControl(cap).apply { onPrepared(PlayerId.UNSET) }
    private fun WholeSongLoadControl.goesOn(song: Timeline, position: Long = 0, buffered: Long = 100) = shouldContinueLoading(
        LoadControl.Parameters(PlayerId.UNSET, song, MediaSource.MediaPeriodId(song.getUidOfPeriod(0)), position * 1_000_000,
            buffered * 1_000_000, 1f, true, false, C.TIME_UNSET))

    @Test fun theUsualWindowStillStopsAtNinetySeconds() {
        val control = control()
        assertTrue(control.goesOn(song(travelling), buffered = 30))
        assertFalse(control.goesOn(song(travelling), buffered = 100))
    }

    @Test fun theSongInPlayIsBroughtToItsEnd() {
        val control = control().apply { whole = true }
        assertTrue(control.goesOn(song(travelling), buffered = 100))
        assertTrue(control.goesOn(song(travelling), position = 200, buffered = 900))
    }

    @Test fun theChainedSongWaitsForItsOwnPermission() {
        val control = control().apply { whole = true }
        assertFalse("It has not started: only the usual window", control.goesOn(song(travelling), position = -30, buffered = 100))
        control.nextWhole = true
        assertTrue(control.goesOn(song(travelling), position = -30, buffered = 100))
    }

    @Test fun aSongOnThePhoneKeepsTheShortWindow() {
        for (place in listOf("file:///data/offline_tracks/a.m4a", "https://${MediaCache.KEPT_HOST}/videoplayback?itag=140&clen=9")) {
            val control = control().apply { whole = true }
            assertTrue(control.goesOn(song(place), buffered = 30))
            assertFalse(place, control.goesOn(song(place)))
        }
    }

    @Test fun eachSongOfTheQueueIsLookedAtOnItsOwn() {
        // The player gives every song of its list a name of its own, which is what tells them apart.
        val control = control().apply { whole = true; nextWhole = true }
        val names = listOf("file:///data/offline_tracks/a.m4a", travelling).map { android.util.Pair(Any(), it) }
        val queue = object : Timeline() {
            override fun getWindowCount() = 2
            override fun getWindow(index: Int, window: Window, projection: Long) =
                song(names[index].second).getWindow(0, window, projection).also { it.firstPeriodIndex = index; it.lastPeriodIndex = index }
            override fun getPeriodCount() = 2
            override fun getPeriod(index: Int, period: Period, setIds: Boolean) = period.set(index, names[index].first, index, 1_200_000_000L, 0)
            override fun getIndexOfPeriod(uid: Any) = names.indexOfFirst { it.first == uid }
            override fun getUidOfPeriod(index: Int) = names[index].first
        }
        fun goesOn(index: Int) = control.shouldContinueLoading(LoadControl.Parameters(PlayerId.UNSET, queue,
            MediaSource.MediaPeriodId(names[index].first), if (index == 0) 0L else -30_000_000L, 100_000_000L, 1f, true, false, C.TIME_UNSET))
        assertFalse(goesOn(0)); assertTrue(goesOn(1)); assertFalse(goesOn(0)); assertTrue(goesOn(1))
    }

    @Test fun aVeryLongMixStopsAtTheMemoryLimit() {
        val control = control(cap = 3 * C.DEFAULT_BUFFER_SEGMENT_SIZE).apply { whole = true }
        val song = song(travelling)
        val held = List(3) { assertTrue(control.goesOn(song)); control.allocator.allocate() }
        assertFalse(control.goesOn(song))
        control.allocator.release(held.first())
        assertTrue("What was heard leaves room for what comes", control.goesOn(song))
    }

    @Test fun onMobileDataAMixOfHoursComesAFewMinutesAtATime() {
        val mobile = control().apply { whole = true; nextWhole = true; sparing = true }
        val mix = song(travelling, minutes = 90)
        assertTrue(mobile.goesOn(mix, position = 600, buffered = 290))
        assertFalse(mobile.goesOn(mix, position = 600, buffered = 310))
        assertTrue("What is left of the song before is not part of it", mobile.goesOn(mix, position = -200, buffered = 490))
        assertFalse(mobile.goesOn(mix, position = -200, buffered = 510))
        assertTrue("A song is still brought whole", mobile.goesOn(song(travelling, minutes = 9), buffered = 500))
        mobile.sparing = false
        assertTrue("And on Wi-Fi so is the mix, as far as the memory goes", mobile.goesOn(mix, position = 600, buffered = 310))
    }

    @Test fun theLimitFollowsTheMemoryOfThePhone() {
        val mb = 1024L * 1024
        assertEquals(12 * mb, WholeSongLoadControl.memoryBudget(96 * mb).toLong())
        assertEquals(16 * mb, WholeSongLoadControl.memoryBudget(192 * mb).toLong())
        assertEquals(28 * mb, WholeSongLoadControl.memoryBudget(1024 * mb).toLong())
    }
}
