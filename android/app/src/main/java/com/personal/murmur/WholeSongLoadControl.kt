package com.personal.murmur

import androidx.media3.common.C
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.LoadControl
import androidx.media3.exoplayer.upstream.DefaultAllocator

/**
 * A song that started must reach its end even if the signal goes away. The usual window (45 to 90 s
 * ahead) only covers a short tunnel, so once [whole] is set the song keeps downloading to its last byte.
 *
 * A song played from the phone keeps the short window (its file is already here), and a very long mix
 * stops at [capBytes], so the buffer never takes the phone's memory. On mobile data ([sparing]) that
 * mix comes a few minutes at a time: opening it for a moment must not cost more than a song does.
 */
@UnstableApi
class WholeSongLoadControl(val capBytes: Int = memoryBudget()) : DefaultLoadControl(
    DefaultAllocator(true, C.DEFAULT_BUFFER_SEGMENT_SIZE), 45_000, 90_000, 700, 2_000,
    C.LENGTH_UNSET, true, DEFAULT_BACK_BUFFER_DURATION_MS, DEFAULT_RETAIN_BACK_BUFFER_FROM_KEYFRAME
) {
    /** The song this player has open may be downloaded to its end. */
    @Volatile var whole = false
    /** So may the one chained behind it in the same player (songs joined without a gap). */
    @Volatile var nextWhole = false
    /** The network is paid by use. */
    @Volatile var sparing = false

    override fun shouldContinueLoading(parameters: LoadControl.Parameters): Boolean {
        if (super.shouldContinueLoading(parameters)) return true
        // The song being loaded has not started: its place is still before its first second.
        val waiting = parameters.playbackPositionUs < 0
        if (!(if (waiting) nextWhole else whole)) return false
        if (allocator.totalBytesAllocated >= capBytes || onThePhone(parameters)) return false
        // What is left of the song in play is not part of what is ahead in the one being loaded.
        val ahead = parameters.bufferedDurationUs + minOf(parameters.playbackPositionUs, 0L)
        return !sparing || ahead < SPARING_AHEAD_US || !veryLong(parameters)
    }

    private fun veryLong(parameters: LoadControl.Parameters): Boolean {
        val length = runCatching { parameters.timeline.getPeriodByUid(parameters.mediaPeriodId.periodUid, period).durationUs }
            .getOrDefault(C.TIME_UNSET)
        return length == C.TIME_UNSET || length > LONG_US
    }

    private val window = Timeline.Window()
    private val period = Timeline.Period()
    private var checked: Any? = null
    private var checkedOnPhone = false

    /** Asked on every pass of the player, so the answer is kept for as long as the song is the same. */
    private fun onThePhone(parameters: LoadControl.Parameters): Boolean {
        val id = parameters.mediaPeriodId.periodUid
        if (id == checked) return checkedOnPhone
        checkedOnPhone = runCatching {
            val index = parameters.timeline.getPeriodByUid(id, period).windowIndex
            val uri = parameters.timeline.getWindow(index, window).mediaItem.localConfiguration?.uri
            MediaCache.onThePhone(uri)
        }.getOrDefault(false)
        checked = id
        return checkedOnPhone
    }

    companion object {
        private const val MB = 1024 * 1024
        /** From here on it is a mix or a concert, not a song: about 10 MB. */
        private const val LONG_US = 10 * 60_000_000L
        private const val SPARING_AHEAD_US = 5 * 60_000_000L
        /** About 13 minutes of sound on a modest phone and 25 on a roomy one. */
        fun memoryBudget(heap: Long = Runtime.getRuntime().maxMemory()): Int = (heap / 12).coerceIn(12L * MB, 28L * MB).toInt()
    }
}
