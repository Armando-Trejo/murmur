package com.personal.murmur

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.media.audiofx.LoudnessEnhancer
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import androidx.core.app.NotificationCompat
import androidx.media3.common.*
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.datasource.DataSourceBitmapLoader
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.session.CacheBitmapLoader
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.LibraryResult
import androidx.media3.common.MediaItem
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import androidx.media3.session.CommandButton
import android.os.Bundle
import com.getcapacitor.JSObject
import kotlinx.coroutines.*
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.*

@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class HybridMediaService : MediaLibraryService() {
    companion object {
        var instance: HybridMediaService? = null
            private set
        const val SLEEP_AT_TRACK_END = -2
        /** What a pocket can trigger on the lock screen's player (PocketGuard). */
        private val TRANSPORT_COMMANDS = setOf(Player.COMMAND_PLAY_PAUSE, Player.COMMAND_STOP, Player.COMMAND_SEEK_TO_DEFAULT_POSITION,
            Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM, Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
            Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, Player.COMMAND_SEEK_TO_MEDIA_ITEM,
            Player.COMMAND_SEEK_BACK, Player.COMMAND_SEEK_FORWARD)
        /** Overlap used to hide AudioTrack start-up latency when tracks follow each other without Auto-Mix. */
        const val TAIL_HANDOFF_MS = 240L
        /** RMS below this (about -52 dBFS) counts as the silent tail many uploads end with. */
        const val SILENT_TAIL = 0.0025f
        /** A parked preload must still be at its start; beyond this it is rewound before use. */
        const val PRELOAD_START_TOLERANCE_MS = 400L
        const val METERED_PRELOAD_AFTER_MS = 12_000L
        /** On mobile data a song is brought whole once it is clear it was not a passing tap. */
        const val METERED_WHOLE_AFTER_MS = 5_000L
        const val METERED_NEXT_WHOLE_MS = 60_000L
        /** A connection that is gone this long is gone, not changing from Wi-Fi to mobile data. */
        const val OFFLINE_SURE_MS = 2_000L
        /** Nothing sounds and the connection was already known to be gone: there is nothing to wait for. */
        const val OFFLINE_QUIET_MS = 700L
        /** The network says it is there, but this song did not come. */
        const val UNREACHABLE_MS = 5_000L
        /** A song that was sounding and ran out of data: nothing arrived for all the time it had loaded ahead. */
        const val RAN_DRY_MS = 4_000L
        /** A signal that exists but brings nothing. */
        const val DEAD_SIGNAL_MS = 15_000L
        /** The next song has had this long to bring its first seconds. */
        const val STARVED_MS = 8_000L
        /** A song that is on the phone waits for no network: a busy phone may take a while to open it. */
        const val KEPT_START_MS = 8_000L
        const val COVER_BEFORE_MS = 40_000L
        const val CUT_FADE_MS = 5_000L
        const val SPOTIFY_STILL_MS = 4_000L
        /** True while MURMUR's own screen is visible; progress events to the WebView slow down otherwise. */
        @Volatile var uiVisible = true
        /** Music level while the person talks to MURMUR (about -26 dB): low enough for the recognizer, still continuous. */
        const val DUCK_GAIN = 0.05f
        /** 25 s of sound at one sample every 100 ms (a song's first seconds alone mislead). */
        const val MEASURE_SAMPLES = 250
        /** Music level under the presenter's voice: a dip you still hear (about -9 dB), not a mute. */
        const val TALK_GAIN = 0.35f
        /** Spotify needs about this long from the order to the sound: asked for before the song ends. */
        const val SPOTIFY_LEAD_MS = 1_600L
        /** The previous song never outlasts this while Spotify opens the next one. */
        const val CARRY_LIMIT_MS = 8_000L
        /** A dropped connection is waited for this long before MURMUR asks for help. */
        private const val LEAVING_WEB_MS = 6_000L
        const val NETWORK_WAIT_MS = 600_000L
        /** How long the web layer has to play a failed song from another source before the next one goes on. */
        const val WEB_ANSWER_MS = 25_000L
        const val MAX_UNOPENED = 4
    }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val handler = Handler(Looper.getMainLooper())
    lateinit var primaryPlayer: ExoPlayer
    private lateinit var secondaryPlayer: ExoPlayer
    private var session: MediaLibrarySession? = null
    /** One LoudnessEnhancer per player: quiet songs come up (also the incoming one during a mix). */
    private val enhancers = mutableMapOf<ExoPlayer, LoudnessEnhancer>()
    private var fade: Job? = null
    private var preparing: Job? = null
    private var volumeFade:Job?=null
    private var selectionPending:Long?=null
    private var preloadRetryAt=0L
    var track: JSONObject? = null; private set
    private var nextTrack: JSONObject? = null
    private var upcoming = mutableListOf<JSONObject>()
    private val played=ArrayDeque<JSONObject>()
    private val previousCommand=SessionCommand("murmur.previous",Bundle.EMPTY)
    private val nextCommand=SessionCommand("murmur.next",Bundle.EMPTY)
    private fun remember(data:JSONObject){val before=track;if(before!=null && before.optString("queueId",before.optString("id"))!=data.optString("queueId",data.optString("id"))){played.addLast(before);if(played.size>100)played.removeFirst()}}
    private var transportPlayer:TransportPlayer?=null
    private inner class TransportPlayer(val engine:Player):ForwardingPlayer(engine){
        override fun getAvailableCommands():Player.Commands {
            val commands=super.getAvailableCommands().buildUpon().removeAll(Player.COMMAND_SEEK_TO_PREVIOUS,Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,Player.COMMAND_SEEK_TO_NEXT,Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
            if(track!=null)commands.addAll(Player.COMMAND_SEEK_TO_PREVIOUS,Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
            if(upcoming.isNotEmpty())commands.addAll(Player.COMMAND_SEEK_TO_NEXT,Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
            return commands.build()
        }
        override fun isCommandAvailable(command:Int)=availableCommands.contains(command)
        override fun pause() {
            PlaybackRequests.next()
            pausePlayback()
        }
        override fun seekToPrevious()=previousNative()
        override fun seekToPreviousMediaItem()=previousNative()
        override fun seekToNext()=advanceNative()
        override fun seekToNextMediaItem()=advanceNative()
        // Android Auto (or any media browser) asks to play one of MURMUR's own items: MURMUR builds
        // the queue itself instead of handing raw ids to ExoPlayer.
        private fun fromBrowser(items:List<MediaItem>,index:Int):Boolean{
            if(items.isEmpty())return autoStarting
            val id=items.getOrNull(index.coerceAtLeast(0))?.mediaId ?: items.firstOrNull()?.mediaId ?: return false
            if(!id.startsWith("song:")&&!id.startsWith("list:"))return false
            playFromBrowser(id);return true
        }
        override fun setMediaItems(items:MutableList<MediaItem>){if(!fromBrowser(items,0))super.setMediaItems(items)}
        override fun setMediaItems(items:MutableList<MediaItem>,resetPosition:Boolean){if(!fromBrowser(items,0))super.setMediaItems(items,resetPosition)}
        override fun setMediaItems(items:MutableList<MediaItem>,startIndex:Int,startPositionMs:Long){if(!fromBrowser(items,startIndex))super.setMediaItems(items,startIndex,startPositionMs)}
        override fun setMediaItem(item:MediaItem){if(!fromBrowser(listOf(item),0))super.setMediaItem(item)}
        override fun setMediaItem(item:MediaItem,resetPosition:Boolean){if(!fromBrowser(listOf(item),0))super.setMediaItem(item,resetPosition)}
        override fun setMediaItem(item:MediaItem,startPositionMs:Long){if(!fromBrowser(listOf(item),0))super.setMediaItem(item,startPositionMs)}
        override fun addMediaItems(items:MutableList<MediaItem>){if(!fromBrowser(items,0))super.addMediaItems(items)}
        override fun prepare(){if(!autoStarting)super.prepare()}
        override fun play(){if(autoStarting)return;super.play()}

    }
    private fun sessionPlayer(player:Player){val wrapper=TransportPlayer(player);transportPlayer=wrapper;session?.setPlayer(wrapper);MurmurWidget.sync(this)}
    private fun updateMediaButtons(){transportPlayer?.let{sessionPlayer(it.engine)}}
    private fun emitNativeTrack(data:JSONObject, prepared: Boolean = true){
        val local=if(spotifyActive)spotifyIntegrated.webState()else null
        NativeEvents.emit("onNativeTrackChanged",JSObject().put("id",data.optString("id")).put("queueId",data.optString("queueId")).put("prepared",prepared).put("playing",local?.optBoolean("is_playing")?:primaryPlayer.isPlaying).put("loading",local?.optBoolean("loading")?:(primaryPlayer.playbackState==Player.STATE_BUFFERING)).put("transport",if(spotifyActive)"integrated" else "youtube")
            // Where the new song already is (a crossfade starts it seconds in) and its real length.
            .put("positionMs", if (spotifyActive) spotifyIntegrated.positionMs else youtubePositionMs.coerceAtLeast(0))
            .put("durationMs", if (spotifyActive) 0L else primaryPlayer.duration.takeIf { it > 0 } ?: 0L))
        // Gapless and crossfaded changes never stop playing, so the presenter also listens here.
        if (prepared) SpokenReplies.announce(this, data)
    }
    fun previousNative() {
        val position = if (spotifyActive) spotifyIntegrated.positionMs else youtubePositionMs
        val previous = played.lastOrNull()
        if (position > 3000 || previous == null) {
            if (recoveryPositionMs == null) {
                PlaybackRequests.next()
                sourceEpoch++
            }
            selectionPending = null
            if (spotifyActive) {
                cancelOverlap()
                spotifyIntegrated.seekIntegrated(0)
            } else if (recoveryPositionMs != null) {
                // The in-flight resolver is still meant for this same queue entry.
                recoveryPositionMs = 0
            } else {
                cancelOverlap()
                primaryPlayer.seekTo(0)
            }
            return
        }
        switchNative(previous, forward = false)
    }
    private var pendingTrack: JSONObject? = null
    private var mode = "smooth"
    private var sleepAt = 0L
    /** Set by the "end of this track" sleep option; consumed once by the next natural ending. */
    var sleepAtTrackEnd = false; private set
    private var ducking = false
    private val meters = mutableMapOf<ExoPlayer, Meter>()
    private val loads = mutableMapOf<ExoPlayer, WholeSongLoadControl>()
    val visualPlaying get() = if (spotifyActive) spotifyIntegrated.playing else primaryPlayer.isPlaying
    /**
     * Whether music plays, readable from any thread ("Ok MURMUR" listens on its own thread; ExoPlayer
     * may only be asked on the main thread, and asking from elsewhere stopped the listener after a pause).
     */
    @Volatile var playingAnyThread = false; private set
    val visualAmplitude get()=if(spotifyActive)spotifyIntegrated.visualAmplitude else if(primaryPlayer.isPlaying)meters[primaryPlayer]?.amplitude ?: 0f else 0f
    private val visualAnalyzer = SpectrumAnalyzer()
    /** Spectrum + beat analysis of what is audible now. Main thread; idempotent per frame time. */
    fun visualSpectrum(frameTimeNanos: Long = System.nanoTime()): VisualSpectrum = visualAnalyzer.update(
        if (spotifyActive) spotifyIntegrated.visualTap else meters[primaryPlayer]?.tap, visualPlaying, frameTimeNanos)
    private var presses = 0
    private var sourceTrackId = ""
    private val alternatives = ArrayDeque<PlaybackSource>()
    private var sourceAttempts = 0
    private var refreshedSource=false
    private val integratedDelegate=lazy { com.personal.murmur.spotify.SpotifyIntegratedPlayer(this,onNext={ advanceNative() },onEnded={ spotifyTrackEnded() },onKeysRefused={ code -> fallBackFromEngine(code) }) }
    private var engineFallbackFor = ""
    /**
     * Spotify may refuse audio keys to the librespot engine (it still logs in), and its official Web
     * player fails on WebViews without the DRM it wants. Instead of stopping:
     * - with the Spotify app installed, switch to Connect (the official app plays, MURMUR controls it)
     *   and ask the web layer to replay the same song through that route;
     * - otherwise, from the integrated engine, try the Web player when its scopes were granted.
     * The chosen mode is kept and can be changed back in Conexiones. One switch per song.
     */
    private fun fallBackFromEngine(code: String = ""): Boolean {
        val data = track ?: return false
        if (!spotifyActive) return false
        val id = entryIdentity(data)
        if (engineFallbackFor == id) return false
        engineFallbackFor = id
        // Never depend on the Spotify app: the web layer plays the same song from YouTube Music
        // through MURMUR's own engine (gapless, cache, visualizer, lock screen all keep working).
        val twin = { NativeEvents.emit("onSpotifyEngineError", JSObject().put("trackId", data.optString("id")).put("queueId", data.optString("queueId"))
            .put("code", "SPOTIFY_RETRY_YOUTUBE")
            // Only a route that can never work on this phone (no DRM, keys refused to librespot) is
            // remembered; a single song Spotify Web could not start plays its twin just this once.
            // Without signal every engine fails to start: that says nothing about the account.
            .put("permanent", code != "playback_error" && NetworkState.online(this)).put("reason", code)
            .put("message", "Spotify no pudo reproducir esta canción aquí. MURMUR toca la misma grabación desde YouTube Music.")) }
        // Without signal the twin cannot be brought either: a song that is on the phone goes on.
        val covered = reserveReady() && !NetworkState.online(this)
        if (covered) cover(start = true, comeBack = true, otherwise = twin)
        spotifyIntegrated.deactivate()
        if (!covered) twin()
        return true
    }
    private val nativeIntegrated by integratedDelegate
    private val webSession by lazy{SpotifySession.stored(this)}
    private val webDelegate=lazy{com.personal.murmur.spotify.SpotifyIntegratedPlayer(this,onNext={advanceNative()},backend=com.personal.murmur.spotify.SpotifyWebBackend(this,tokenProvider={force->webSession.webToken(force)}),manageFocus=false,deviceLabel="MURMUR · Web",tokenSupplier={webSession.webToken()},onEnded={spotifyTrackEnded()},onKeysRefused={code->fallBackFromEngine(code)})}
    private val webIntegrated by webDelegate
    private var selectedWeb=false
    private val spotifyIntegrated get()=if(selectedWeb)webIntegrated else nativeIntegrated
    private var sourceEpoch=0L
    private var recoveryPositionMs: Long? = null
    val youtubePositionMs get() = recoveryPositionMs ?: primaryPlayer.currentPosition
    val youtubeLoading get() = recoveryPositionMs != null ||
        (primaryPlayer.playbackState == Player.STATE_BUFFERING && primaryPlayer.playWhenReady)
    var spotifyActive=false;private set
    suspend fun playIntegrated(data:JSONObject,web:Boolean=false,rememberTrack:Boolean=true) {
        if(rememberTrack)remember(data)
        volumeFade?.cancel()
        sourceEpoch++
        val previousEngine = if (spotifyActive && selectedWeb != web) spotifyIntegrated else null
        // What sounds now goes on until Spotify has the new song: stopping it first left one to three
        // seconds of silence at every change. The web player swaps its own song by itself.
        val carryYouTube = !spotifyActive && primaryPlayer.isPlaying
        if (carryYouTube || (spotifyActive && web && selectedWeb)) settleForSpotify() else pausePlayback()
        clearChain()
        previousEngine?.deactivate()
        selectedWeb=web;spotifyActive=true;track=data;sessionPlayer(spotifyIntegrated)
        if (carryYouTube) carryUntilSpotify()
        spotifyIntegrated.load(data)
        updateMediaButtons()
    }
    /** Everything [pausePlayback] clears, except the sound itself. */
    private fun settleForSpotify() {
        recoveryPositionMs = null
        selectionPending = null
        preparing?.cancel()
        pendingTrack = null
        cancelOverlap()
        secondaryPlayer.pause()
        secondaryPlayer.seekTo(0)
        secondaryPlayer.volume = 0f
    }
    /** The YouTube song still sounding while Spotify opens the next one. */
    private var carry: Job? = null
    val carrying get() = carry != null
    private fun carryUntilSpotify() {
        // Spotify's player asks for the audio focus when it starts: this song must not stop because of it.
        primaryPlayer.setAudioAttributes(audioAttributes(), false)
        val started = android.os.SystemClock.elapsedRealtime()
        carry?.cancel()
        carry = scope.launch {
            while (primaryPlayer.isPlaying && spotifyIntegrated.loading && !spotifyIntegrated.playing &&
                android.os.SystemClock.elapsedRealtime() - started < CARRY_LIMIT_MS) delay(40)
            // Spotify says "playing" a moment before it is heard: the old song leaves softly under it.
            val from = primaryPlayer.volume
            val fading = android.os.SystemClock.elapsedRealtime()
            while (primaryPlayer.isPlaying && spotifyIntegrated.playing) {
                val p = (android.os.SystemClock.elapsedRealtime() - fading) / 900f
                if (p >= 1f) break
                primaryPlayer.volume = from * (1 - p) * (1 - p)
                delay(30)
            }
            carry = null
            closeCarry()
        }
    }
    private fun closeCarry() {
        primaryPlayer.pause()
        primaryPlayer.volume = baseGain()
        primaryPlayer.setAudioAttributes(audioAttributes(), true)
    }
    private fun endCarry() {
        val running = carry ?: return
        carry = null
        running.cancel()
        closeCarry()
    }
    fun integratedState()=spotifyIntegrated.webState()
    fun pauseIntegrated() { endCarry(); spotifyIntegrated.pauseIntegrated() }
    fun resumeIntegrated() {check(spotifyIntegrated.resumeIntegrated()) { "Vuelve a cargar la canción de Spotify integrado." }}
    fun seekIntegrated(ms:Long)=spotifyIntegrated.seekIntegrated(ms)
    fun shutdownIntegrated(clearCache:Boolean=false):Job {endCarry();sourceEpoch++;spotifyActive=false;sessionPlayer(primaryPlayer);return scope.launch{if(integratedDelegate.isInitialized())nativeIntegrated.shutdown(clearCache).join();if(webDelegate.isInitialized())webIntegrated.shutdown().join();if(clearCache)withContext(Dispatchers.IO){com.personal.murmur.spotify.SpotifyEngineAuthorization.clearRuntimeFiles(this@HybridMediaService)}}}
    /** The car refreshes its lists after the app wrote a new library copy. */
    fun libraryChanged(){val current=session?:return;listOf(AutoLibrary.ROOT,"folder:foryou","folder:playlists","folder:albums").forEach{current.notifyChildrenChanged(it,Int.MAX_VALUE,null)}}
    @Volatile private var autoStarting=false
    /**
     * Starts a list chosen in Android Auto. With MURMUR's screen alive, the app plays it (so the queue,
     * Spotify player and twins behave as usual); otherwise the service plays the songs it can start
     * by itself (YouTube and Spotify's in-app player).
     */
    fun playFromBrowser(mediaId:String){
        val (list,start)=AutoLibrary.locate(this,mediaId) ?: return
        val tracks=list.optJSONArray("tracks") ?: return
        autoStarting=true
        handler.postDelayed({autoStarting=false},1500)
        if(NativeEvents.plugin!=null){
            NativeEvents.emit("onAutoPlay",JSObject().put("collection",list.optString("id")).put("index",start).put("tracks",tracks))
            return
        }
        val mode=com.personal.murmur.spotify.SpotifyEngineAuthorization(this).mode()
        val stamp=System.nanoTime()
        val entries=(0 until tracks.length()).map{i->JSONObject(tracks.getJSONObject(i).toString()).put("queueId","auto-$stamp-$i")}
        val playable=entries.withIndex().filter{AutoLibrary.playableAlone(it.value,mode)}
        val first=playable.indexOfFirst{it.index>=start}.takeIf{it>=0} ?: return
        played.clear();played.addAll(playable.take(first).map{it.value})
        setUpcoming(playable.drop(first).map{it.value})
        advanceNative()
    }
    fun advanceNative() = advanceNative(ended = false)
    /** [ended]: the song finished by itself, so whatever happens next must not be silence. */
    private fun advanceNative(ended: Boolean) {
        // Without signal, a song that is not on the phone would only bring silence.
        if (reserveReady() && offlineForSure() && !nextIsWhole(upcoming.firstOrNull(), 0))
            cover(start = true, comeBack = false) { advanceQueue(ended) }
        else advanceQueue(ended)
    }
    private fun advanceQueue(ended: Boolean) {
        val next = upcoming.firstOrNull() ?: run {
            // Nothing handed over yet: the queue lives in the web layer, which also finds more music.
            if (NativeEvents.plugin != null) {
                if (ended) emitEnded() else NativeEvents.emit("onRequestNext")
                return
            }
            PlaybackRequests.next()
            pausePlayback()
            return
        }
        switchNative(next, forward = true, ended = ended)
    }
    private fun emitEnded() = NativeEvents.emit("onTrackEnded", JSObject().put("trackId", track?.optString("id"))
        .put("queueId", track?.optString("queueId")))

    /** Songs in a row that would not open. */
    private var unopened = 0
    /**
     * The next song could not be opened. Pausing there left the music stopped «after certain songs»:
     * that song becomes the current one and either waits for the signal or is handed to the web layer,
     * which plays it from its other source. If nobody answers, the one after it plays.
     */
    private fun goOnWithout(target: JSONObject, code: String?, reason: String) {
        val spotify = target.optString("source") == "spotify"
        if (upcoming.isNotEmpty()) upcoming.removeAt(0)
        pausePlayback()
        if (spotifyActive && !spotify) { leaveSpotify(); sessionPlayer(primaryPlayer) }
        remember(target)
        track = target
        val ticket = PlaybackRequests.snapshot()
        val identity = entryIdentity(target)
        emitNativeTrack(target, prepared = false)
        if (!spotify && code == "AUDIO_NETWORK") { waitForNetwork(target, 0, ticket, false); return }
        NativeEvents.emit(if (spotify) "onSpotifyEngineError" else "onTrackError",
            JSObject().put("trackId", target.optString("id")).put("queueId", target.optString("queueId"))
                .put("code", code ?: "AUDIO_UNAVAILABLE").put("message", reason))
        val web = NativeEvents.plugin != null
        // YouTube asking to wait: the web layer tries again later; running through the queue would not help.
        if ((web && code == "AUDIO_RATE_LIMIT") || ++unopened > MAX_UNOPENED) { unopened = 0; return }
        scope.launch {
            val awake = runCatching { getSystemService(android.os.PowerManager::class.java)
                .newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "murmur:next").apply { acquire(WEB_ANSWER_MS + 5_000) } }.getOrNull()
            try {
                delay(if (web) WEB_ANSWER_MS else 300L)
                if (PlaybackRequests.isCurrent(ticket) && identity == entryIdentity(track) && upcoming.isNotEmpty()) advanceNative(ended = true)
            } finally { runCatching { if (awake?.isHeld == true) awake.release() } }
        }
    }

    private fun switchNative(target: JSONObject, forward: Boolean, ended: Boolean = false) {
        val ticket = PlaybackRequests.next()
        beginSelection(ticket)
        // Going back waits for its answer first: if it cannot be brought, it comes again after the kept song.
        switching = if (forward) ticket else -1L
        val from = entryIdentity(track)
        val key = entryIdentity(target)
        val spotify = target.optString("source") == "spotify"
        val playback = if (spotify) com.personal.murmur.spotify.SpotifyEngineAuthorization(this).mode() else ""
        if (playback == "connect") {
            finishSelection(ticket)
            NativeEvents.emit(if (forward) "onRequestNext" else "onRequestPrevious")
            return
        }
        if (!spotify && forward && playPrepared(target, announce = true)) {
            finishSelection(ticket)
            return
        }
        scope.launch {
            try {
                val sources = if (spotify) emptyList() else withContext(Dispatchers.IO) { sourcesFor(target) }
                val candidate = if (forward) upcoming.firstOrNull() else played.lastOrNull()
                if (!PlaybackRequests.isCurrent(ticket) || from != entryIdentity(track)) return@launch
                if (key != entryIdentity(candidate)) {
                    // The queue changed while this track was resolving (an addition, a reorder).
                    // If the outgoing track already finished, continue with the new next entry
                    // instead of staying silent.
                    if (forward && (ended || !spotifyActive && primaryPlayer.playbackState == Player.STATE_ENDED)) advanceNative(ended = true)
                    return@launch
                }
                if (forward) upcoming.removeAt(0)
                else {
                    played.removeLast()
                    track?.let { upcoming.add(0, it) }
                }
                if (spotify) playIntegrated(target, playback == "web", rememberTrack = forward)
                else playSources(sources, target, rememberTrack = forward)
                if (PlaybackRequests.isCurrent(ticket) && key == entryIdentity(track)) { unopened = 0; emitNativeTrack(target) }
            } catch (failure: Exception) {
                if (!PlaybackRequests.isCurrent(ticket) || failure is CancellationException) return@launch
                val reason = (failure as? ProviderFailure)?.message
                    ?: "No se pudo abrir esta pista. Abre MURMUR para reintentar."
                if (key == entryIdentity(track)) {
                    emitNativeTrack(target, prepared = false)
                    NativeEvents.emit(if (spotify) "onSpotifyEngineError" else "onTrackError",
                        JSObject().put("trackId", target.optString("id")).put("queueId", target.optString("queueId"))
                            .put("code", (failure as? ProviderFailure)?.code).put("message", reason))
                } else if (!forward) {
                    // The previous song does not open: the one that plays goes on.
                    NativeEvents.emit("onPlaybackNotice", JSObject().put("message", reason))
                } else if (key == entryIdentity(upcoming.firstOrNull())) goOnWithout(target, (failure as? ProviderFailure)?.code, reason)
                else advanceNative(ended = true)
            } finally {
                finishSelection(ticket)
                updateMediaButtons()
            }
        }
    }

    private inner class Meter : BaseAudioProcessor() {
        @Volatile var amplitude = 0f
            private set
        /** Lock-free PCM tap for the visualizer (written here on the playback thread). */
        val tap = VisualPcmTap()

        override fun onFlush() { amplitude = 0f; tap.discontinuity() }
        override fun onConfigure(input: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat = input
        override fun queueInput(input: ByteBuffer) {
            if(!input.hasRemaining())return
            val size = input.remaining(); val format = inputAudioFormat
            amplitude = tap.write(input, format.encoding, format.channelCount, format.sampleRate)
            replaceOutputBuffer(size).put(input).flip()
        }
    }
    private fun audioAttributes() = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build()
    private fun createPlayer(handleAudioFocus: Boolean = true): ExoPlayer {
        val meter = Meter()
        val factory = object : DefaultRenderersFactory(this) {
            override fun buildAudioSink(context: android.content.Context, enableFloatOutput: Boolean, enableAudioTrackPlaybackParams: Boolean): AudioSink = VisualClockSink(DefaultAudioSink.Builder(context).setAudioProcessors(arrayOf(meter)).build(), meter.tap)
        }
        val http = OkHttpDataSource.Factory(NativeNetwork.mediaClient)
            .setDefaultRequestProperties(mapOf("User-Agent" to NativeNetwork.USER_AGENT,"Referer" to "https://www.youtube.com/"))
        val upstream = AudioRangeDataSource.Factory(DefaultDataSource.Factory(this, http))
        val cached = androidx.media3.datasource.cache.CacheDataSource.Factory()
            .setCache(MediaCache.get(this))
            .setUpstreamDataSourceFactory(upstream)
            .setFlags(androidx.media3.datasource.cache.CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
        val sources = DefaultMediaSourceFactory(MediaCache.RoutingFactory(cached, upstream))
        val selector = androidx.media3.exoplayer.trackselection.DefaultTrackSelector(this).apply { setParameters(buildUponParameters().setTrackTypeDisabled(C.TRACK_TYPE_VIDEO,true)) }
        // At least 45–90 s of audio (with 20 s, one connection that hung emptied the buffer and the music
        // stopped), and then the whole song: once it started, it ends even if the signal is gone.
        // 700 ms to start keeps a tap feeling immediate; 2 s after a stall avoids stutter loops.
        val load = WholeSongLoadControl()
        return ExoPlayer.Builder(this, factory).setLoadControl(load).setLooper(Looper.getMainLooper()).setMediaSourceFactory(sources).setTrackSelector(selector).build().apply {
            meters[this] = meter
            loads[this] = load
            setAudioAttributes(audioAttributes(), handleAudioFocus)
            // NETWORK also holds a Wi-Fi lock while playing, so streaming does not stall with the screen off.
            setHandleAudioBecomingNoisy(true); setWakeMode(C.WAKE_MODE_NETWORK)
        }
    }
    override fun onCreate() {
        super.onCreate(); instance = this; mode = getSharedPreferences("playback", 0).getString("mix_mode", "smooth") ?: "smooth"
        Loudness.init(this)
        OpenConnections.watch(this)
        handler.post(loudnessSampler)
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("hybrid_playback", "Reproducción", NotificationManager.IMPORTANCE_LOW))
        setMediaNotificationProvider(DefaultMediaNotificationProvider.Builder(this).setNotificationId(1001).setChannelId("hybrid_playback").build().apply{setSmallIcon(R.drawable.ic_stat_sound)})
        startForeground(1001, NotificationCompat.Builder(this, "hybrid_playback").setSmallIcon(R.drawable.ic_stat_sound).setContentTitle("MURMUR").setContentText("Preparando audio").setOngoing(true).build())
        primaryPlayer = createPlayer(); secondaryPlayer = createPlayer(false); attach(primaryPlayer)
        val open=android.app.PendingIntent.getActivity(this,0,Intent(this,MainActivity::class.java).apply{putExtra("open_player",true);flags=Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP},android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE)
        val initialTransport=TransportPlayer(primaryPlayer);transportPlayer=initialTransport
        session = MediaLibrarySession.Builder(this, initialTransport, object : MediaLibrarySession.Callback {
            override fun onGetLibraryRoot(session:MediaLibrarySession,browser:MediaSession.ControllerInfo,params:LibraryParams?):ListenableFuture<LibraryResult<MediaItem>> =
                Futures.immediateFuture(LibraryResult.ofItem(AutoLibrary.root(),params))
            override fun onGetChildren(session:MediaLibrarySession,browser:MediaSession.ControllerInfo,parentId:String,page:Int,pageSize:Int,params:LibraryParams?):ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
                val all=AutoLibrary.children(this@HybridMediaService,parentId)
                val from=(page.toLong()*pageSize).coerceAtMost(all.size.toLong()).toInt();val to=(from+pageSize).coerceAtMost(all.size)
                return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(if(pageSize>0)all.subList(from,to) else all),params))
            }
            override fun onGetItem(session:MediaLibrarySession,browser:MediaSession.ControllerInfo,mediaId:String):ListenableFuture<LibraryResult<MediaItem>> =
                Futures.immediateFuture(AutoLibrary.item(this@HybridMediaService,mediaId)?.let{LibraryResult.ofItem(it,null)} ?: LibraryResult.ofError(androidx.media3.session.SessionError.ERROR_BAD_VALUE))
            override fun onSearch(session:MediaLibrarySession,browser:MediaSession.ControllerInfo,query:String,params:LibraryParams?):ListenableFuture<LibraryResult<Void>> {
                session.notifySearchResultChanged(browser,query,AutoLibrary.search(this@HybridMediaService,query).size,params)
                return Futures.immediateFuture(LibraryResult.ofVoid())
            }
            override fun onGetSearchResult(session:MediaLibrarySession,browser:MediaSession.ControllerInfo,query:String,page:Int,pageSize:Int,params:LibraryParams?):ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> =
                Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(AutoLibrary.search(this@HybridMediaService,query)),params))
            /** A spoken request to the car ("pon ...") arrives as a search query. */
            override fun onAddMediaItems(session:MediaSession,controller:MediaSession.ControllerInfo,items:MutableList<MediaItem>):ListenableFuture<MutableList<MediaItem>> {
                val query=items.firstOrNull()?.requestMetadata?.searchQuery
                if(!query.isNullOrBlank()){
                    if(NativeEvents.plugin!=null){NativeEvents.emit("onAutoSearch",JSObject().put("query",query));autoStarting=true;handler.postDelayed({autoStarting=false},1500);return Futures.immediateFuture(mutableListOf())}
                    val found=AutoLibrary.search(this@HybridMediaService,query,1).firstOrNull()
                    return Futures.immediateFuture(if(found!=null)mutableListOf(found) else mutableListOf())
                }
                return Futures.immediateFuture(items)
            }
            override fun onConnect(session:MediaSession,controller:MediaSession.ControllerInfo)=MediaSession.ConnectionResult.AcceptedResultBuilder(session).setAvailableSessionCommands(MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.buildUpon().add(previousCommand).add(nextCommand).build()).build()
            @Deprecated("Media3 keeps it as the place to refuse a command")
            override fun onPlayerCommandRequest(session:MediaSession,controller:MediaSession.ControllerInfo,command:Int):Int =
                if(command in TRANSPORT_COMMANDS && PocketGuard.blocksSystem(this@HybridMediaService,controller.packageName)) androidx.media3.session.SessionError.ERROR_PERMISSION_DENIED else SessionResult.RESULT_SUCCESS
            override fun onCustomCommand(session:MediaSession,controller:MediaSession.ControllerInfo,command:SessionCommand,args:Bundle):com.google.common.util.concurrent.ListenableFuture<SessionResult>{if(PocketGuard.blocksSystem(this@HybridMediaService,controller.packageName))return com.google.common.util.concurrent.Futures.immediateFuture(SessionResult(androidx.media3.session.SessionError.ERROR_PERMISSION_DENIED));when(command.customAction){"murmur.previous"->previousNative();"murmur.next"->advanceNative();else->return com.google.common.util.concurrent.Futures.immediateFuture(SessionResult(androidx.media3.session.SessionError.ERROR_NOT_SUPPORTED))};return com.google.common.util.concurrent.Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))}
            override fun onMediaButtonEvent(session: MediaSession, controllerInfo: MediaSession.ControllerInfo, intent: Intent): Boolean {
                val key = if (android.os.Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java) else @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT)
                // Media3 only delivers the press (ACTION_DOWN); waiting for the release left headphone buttons dead.
                val pressed = key?.action == KeyEvent.ACTION_DOWN && key.repeatCount == 0
                if(key!=null && key.keyCode in listOf(KeyEvent.KEYCODE_MEDIA_NEXT,KeyEvent.KEYCODE_MEDIA_PREVIOUS)){if(pressed){if(key.keyCode==KeyEvent.KEYCODE_MEDIA_NEXT)advanceNative()else previousNative()};return true}
                if (key?.keyCode in listOf(KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE)) { if (pressed) { presses++; handler.removeCallbacks(headset); handler.postDelayed(headset, 420) }; return true }
                return super.onMediaButtonEvent(session, controllerInfo, intent)
            }
        }).setSessionActivity(open).setBitmapLoader(CacheBitmapLoader(DataSourceBitmapLoader(
            DataSourceBitmapLoader.DEFAULT_EXECUTOR_SERVICE.get(), DefaultDataSource.Factory(this, OkHttpDataSource.Factory(Covers.client(this)))
        ))).build()
        addSession(session!!)
        updateMediaButtons()
        handler.post(ticker)
    }
    private val headset = Runnable { if (presses >= 2) { VoiceTriggerManager.launch(this, "headset") } else if(spotifyActive){if(spotifyIntegrated.playing)spotifyIntegrated.pauseIntegrated()else spotifyIntegrated.resumeIntegrated()}else if (primaryPlayer.isPlaying) primaryPlayer.pause() else primaryPlayer.play(); presses = 0 }
    private val listener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) { if(!spotifyActive) playingAnyThread = isPlaying; if(spotifyActive)return; if (!isPlaying && fade != null && !primaryPlayer.playWhenReady) pausePlayback(); NativeEvents.emit("onPlaybackStateChanged", JSObject().put("trackId",track?.optString("id")).put("queueId",track?.optString("queueId")).put("playing", isPlaying).put("loading", youtubeLoading).put("waiting", waitingNetwork)); MurmurWidget.sync(this@HybridMediaService)
            // Presenter (off by default): names a song once, when it actually starts sounding.
            if (isPlaying) SpokenReplies.announce(this@HybridMediaService, track) }
        override fun onPlaybackStateChanged(state: Int) {
            if(spotifyActive)return
            NativeEvents.emit("onPlaybackStateChanged", JSObject().put("trackId",track?.optString("id")).put("queueId",track?.optString("queueId")).put("playing", primaryPlayer.isPlaying).put("loading", youtubeLoading).put("waiting", waitingNetwork))
            if (state == Player.STATE_ENDED && primaryPlayer.playWhenReady && fade == null && selectionPending == null) advanceAfterEnd()
        }
        override fun onPlayerError(error: PlaybackException) {
            // A song that breaks while it is being mixed out is already being replaced.
            if (spotifyActive || selectionPending != null || recoveryPositionMs != null || fade != null) return
            // A paused song whose connection broke stays paused: recovering it here made it sound by
            // itself. The next press of play prepares it again (see onPlayWhenReadyChanged).
            if (!primaryPlayer.playWhenReady) return
            val request = PlaybackRequests.snapshot()
            val failed = track ?: return
            val identity = entryIdentity(failed)
            // A kept copy that cannot be read is worth nothing: the song is brought again.
            if (error.errorCode in 3_000..4_999 && primaryPlayer.currentMediaItem?.localConfiguration?.uri?.host == MediaCache.KEPT_HOST)
                scope.launch(Dispatchers.IO) { MediaCache.forget(this@HybridMediaService, failed.optString("videoId")) }
            val http = generateSequence(error as Throwable?) { it.cause }.filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull()?.responseCode
            val position = primaryPlayer.currentPosition.coerceAtLeast(0)
            val networkFailure = error.errorCode in setOf(
                PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
                PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
                PlaybackException.ERROR_CODE_IO_UNSPECIFIED
            )
            val retryable = error.errorCode in setOf(PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS, PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED, PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED, PlaybackException.ERROR_CODE_DECODING_FAILED, PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED, PlaybackException.ERROR_CODE_DECODER_INIT_FAILED)
            if (retryable && http !in listOf(401, 403, 410, 429) &&
                sourceTrackId == failed.optString("id") && alternatives.isNotEmpty() && sourceAttempts < 3) {
                val next = alternatives.removeFirst(); sourceAttempts++
                primaryPlayer.setMediaItem(item(next.uri, track!!, next.mime), position); primaryPlayer.prepare(); primaryPlayer.play()
                NativeEvents.emit("onPlaybackStateChanged", JSObject().put("trackId", failed.optString("id"))
                    .put("queueId", failed.optString("queueId")).put("playing", false).put("loading", true))
                return
            }
            val data=failed
            if(!refreshedSource && data.optString("videoId").matches(Regex("[A-Za-z0-9_-]{11}"))==true && (networkFailure || http in listOf(401,403,410) || error.errorCode in listOf(PlaybackException.ERROR_CODE_DECODING_FAILED,PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED))) {
                refreshedSource = true
                recoveryPositionMs = position
                val ticket = sourceEpoch
                NativeEvents.emit("onPlaybackStateChanged", JSObject().put("trackId", data.optString("id"))
                    .put("queueId", data.optString("queueId")).put("playing", false).put("loading", true))
                scope.launch { try {
                    val replacement=withContext(Dispatchers.IO){NativeNetwork.resolveAudio(data.getString("videoId"),true)}
                    if (ticket != sourceEpoch || !PlaybackRequests.isCurrent(request) || identity != entryIdentity(track)) return@launch
                    val resumeAt = recoveryPositionMs ?: return@launch
                    playSources(replacement.sources, data, recovery = true, startPosition = resumeAt)
                } catch (failure: Exception) {
                    if (failure is CancellationException || ticket != sourceEpoch ||
                        !PlaybackRequests.isCurrent(request) || identity != entryIdentity(track)) return@launch
                    val detail = failure as? ProviderFailure
                    if (detail?.code == "AUDIO_NETWORK") { waitForNetwork(data, recoveryPositionMs ?: position, request, false); return@launch }
                    emitYouTubeError(data, detail?.code ?: "AUDIO_UNAVAILABLE",
                        detail?.message ?: "No se pudo recuperar el audio. Pulsa Reintentar o elige otra versión.")
                } }
                return
            }
            val refused = http in AudioRangeDataSource.REFUSED
            if ((networkFailure || refused || http in 500..599) && primaryPlayer.playWhenReady &&
                data.optString("videoId").matches(Regex("[A-Za-z0-9_-]{11}"))) {
                waitForNetwork(data, position, request, refused)
                return
            }
            val missing = error.errorCode == PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND
            val message = when {
                http == 429 -> "YouTube limitó las solicitudes de audio. Espera un momento y pulsa Reintentar."
                networkFailure -> "Se interrumpió la conexión de audio. Revisa tu red y pulsa Reintentar."
                else -> when(error.errorCode) {
                    PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS -> "El servidor rechazó el enlace de audio. Pulsa Reintentar o elige otra versión."
                    PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND -> "El archivo local no está disponible. Pulsa Reintentar para abrir la misma pista en línea."
                    PlaybackException.ERROR_CODE_DECODING_FAILED, PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED -> "Android no pudo decodificar este formato. Pulsa Reintentar o elige otra versión."
                    else -> "No se pudo reproducir este audio. Pulsa Reintentar o busca otra versión."
                }
            }
            emitYouTubeError(failed, when {
                missing -> "AUDIO_NOT_FOUND"
                networkFailure -> "AUDIO_NETWORK"
                http == 429 -> "AUDIO_RATE_LIMIT"
                else -> "AUDIO_PLAYBACK_FAILED"
            }, message)
        }
        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            if (spotifyActive) return
            if (playWhenReady) {
                if (primaryPlayer.playbackState == Player.STATE_IDLE && primaryPlayer.playerError != null && recoveryPositionMs == null) primaryPlayer.prepare()
                return
            }
            if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS && takeFocusBack()) return
            // Paused from the notification, the headset or a call while the song was being recovered.
            val position = recoveryPositionMs ?: return
            recoveryPositionMs = null
            sourceEpoch++
            primaryPlayer.seekTo(position)
            NativeEvents.emit("onPlaybackStateChanged", JSObject().put("trackId", track?.optString("id"))
                .put("queueId", track?.optString("queueId")).put("playing", false).put("loading", false))
        }
        override fun onAudioSessionIdChanged(audioSessionId: Int) { configureEnhancer(primaryPlayer, track) }
        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            if (spotifyActive || primaryPlayer.currentMediaItemIndex == 0) return
            chainedTrack?.let { adoptChained(it) }
        }
    }
    /** Until when a late Spotify web player may still ask for the sound it no longer has to play. */
    private var leavingWebUntil = 0L
    private fun leaveSpotify() {
        spotifyIntegrated.deactivate()
        spotifyActive = false
        leavingWebUntil = if (selectedWeb) android.os.SystemClock.elapsedRealtime() + LEAVING_WEB_MS else 0L
    }
    /**
     * Picking a YouTube song while a Spotify one was still starting: its web player asked for the audio
     * focus a moment later and Android paused the song just picked. That is MURMUR against itself, not
     * another app or a call, so the song goes on.
     */
    private fun takeFocusBack(): Boolean {
        if (android.os.SystemClock.elapsedRealtime() >= leavingWebUntil) return false
        if (getSystemService(android.media.AudioManager::class.java).mode != android.media.AudioManager.MODE_NORMAL) return false
        val request = PlaybackRequests.snapshot()
        val ticket = sourceEpoch
        handler.post {
            if (ticket == sourceEpoch && !spotifyActive && PlaybackRequests.isCurrent(request) && recoveryPositionMs == null) primaryPlayer.play()
        }
        return true
    }
    private var waitingEpoch = -1L
    /** The song stopped because the connection dropped; MURMUR goes on with it by itself. */
    val waitingNetwork get() = recoveryPositionMs != null && waitingEpoch == sourceEpoch
    /** Recoveries in a row that did not get the song going again. */
    private var networkRounds = 0
    private var networkRoundAt = ""
    /**
     * The signal dropped for longer than the buffer: instead of stopping with an error, the song waits
     * and goes on at the same second when the connection is back. A pause, another song or ten minutes
     * end the wait.
     *
     * [refused]: the connection is fine but YouTube turns the links down for a moment. A few more tries,
     * each with another format first, and then another version of the song or the next one: a JAM or a
     * phone in a pocket has nobody to press «Reintentar».
     */
    private fun waitForNetwork(data: JSONObject, position: Long, request: Long, refused: Boolean) {
        val identity = entryIdentity(data)
        val mark = "$identity:${position / 5_000}"
        networkRounds = if (networkRoundAt == mark) networkRounds + 1 else 0
        networkRoundAt = mark
        recoveryPositionMs = position
        waitingEpoch = if (refused) -1L else sourceEpoch
        refusedEpoch = if (refused) sourceEpoch else -1L
        if (!refused) unreachable = identity
        val ticket = sourceEpoch
        val current = { ticket == sourceEpoch && PlaybackRequests.isCurrent(request) && identity == entryIdentity(track) }
        val message = "Se interrumpió la conexión de audio. Revisa tu red y pulsa Reintentar."
        if (refused && networkRounds > 3) {
            emitYouTubeError(data, "AUDIO_UNAVAILABLE", "YouTube no pudo abrir esta versión. Reintenta o elige otra versión.")
            return
        }
        if (networkRounds > 8) { emitYouTubeError(data, "AUDIO_NETWORK", message); return }
        NativeEvents.emit("onPlaybackStateChanged", JSObject().put("trackId", data.optString("id"))
            .put("queueId", data.optString("queueId")).put("playing", false).put("loading", true).put("waiting", !refused))
        scope.launch {
            // With nothing playing the player lets the phone sleep, and a sleeping phone would never resume.
            val awake = runCatching { getSystemService(android.os.PowerManager::class.java)
                .newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "murmur:network").apply { acquire(NETWORK_WAIT_MS) } }.getOrNull()
            try {
                val started = android.os.SystemClock.elapsedRealtime()
                var pause = minOf(1_000L shl networkRounds.coerceAtMost(4), 15_000L)
                var told = refused
                while (true) {
                    delay(pause)
                    if (!current()) return@launch
                    val waited = android.os.SystemClock.elapsedRealtime() - started
                    if (waited >= NETWORK_WAIT_MS) { emitYouTubeError(data, "AUDIO_NETWORK", message); return@launch }
                    if (!told && waited >= 4_000) {
                        told = true
                        NativeEvents.emit("onPlaybackNotice", JSObject().put("kind", "info").put("message", "Se fue la señal. La canción sigue donde iba en cuanto vuelva."))
                    }
                    if (!NetworkState.online(this@HybridMediaService)) { pause = 1_000; continue }
                    try {
                        val replacement = withContext(Dispatchers.IO) { NativeNetwork.resolveAudio(data.getString("videoId"), forceRefresh = true) }
                        if (!current()) return@launch
                        val turn = if (refused) (networkRounds + 1) % replacement.sources.size.coerceAtLeast(1) else 0
                        playSources(replacement.sources.drop(turn) + replacement.sources.take(turn), data, recovery = true, startPosition = recoveryPositionMs ?: position)
                        return@launch
                    } catch (failure: Exception) {
                        if (failure is CancellationException) throw failure
                        if (!current()) return@launch
                        val detail = failure as? ProviderFailure
                        if (detail?.code != "AUDIO_NETWORK") {
                            emitYouTubeError(data, detail?.code ?: "AUDIO_UNAVAILABLE",
                                detail?.message ?: "No se pudo recuperar el audio. Pulsa Reintentar o elige otra versión.")
                            return@launch
                        }
                        pause = (pause * 2).coerceAtMost(15_000)
                    }
                }
            } finally { runCatching { if (awake?.isHeld == true) awake.release() } }
        }
    }
    private fun emitYouTubeError(data: JSONObject, code: String, message: String) {
        val position = youtubePositionMs.coerceAtLeast(0)
        recoveryPositionMs = null
        primaryPlayer.pause()
        NativeEvents.emit("onTrackError", JSObject().put("trackId", data.optString("id"))
            .put("queueId", data.optString("queueId")).put("code", code)
            .put("message", message).put("positionMs", position))
    }

    private fun attach(player: ExoPlayer) { player.addListener(listener) }
    /**
     * «Volumen parejo»: a quiet song is brought up to the reference with the enhancer (loud ones go
     * down with the player's volume, see [baseGain]). Live and bootleg uploads keep their small lift
     * while their level is unknown.
     */
    private fun configureEnhancer(player: ExoPlayer, data: JSONObject?) {
        val known = Loudness.correctionDb(data?.optString("videoId"))
        if (android.util.Log.isLoggable(DEBUG_TAG, android.util.Log.DEBUG))
            android.util.Log.d(DEBUG_TAG, "level ${data?.optString("videoId")} correction=$known volume=${attenuation(data)} boostMb=${Loudness.boostMb(data?.optString("videoId"))}")
        val gain = if (known != null) Loudness.boostMb(data?.optString("videoId"))
            else if (data?.optJSONArray("tags")?.toString()?.contains(Regex("live|bootleg")) == true) 400 else 0
        val id = player.audioSessionId
        val current = enhancers[player]
        if (gain == 0 || id == C.AUDIO_SESSION_ID_UNSET) { current?.let { runCatching { it.enabled = false } }; return }
        try {
            val enhancer = current?.takeIf { enhancerSessions[player] == id } ?: run {
                current?.release()
                LoudnessEnhancer(id).also { enhancers[player] = it; enhancerSessions[player] = id }
            }
            enhancer.setTargetGain(gain)
            enhancer.enabled = true
        } catch (_: Exception) { }
    }
    private val enhancerSessions = mutableMapOf<ExoPlayer, Int>()
    /** Player volume for a song with «Volumen parejo»: loud songs are turned down to the reference. */
    private fun attenuation(data: JSONObject?) = Loudness.attenuation(data?.optString("videoId"))
    private fun item(url: String, data: JSONObject, mime: String? = null) = MediaItem.Builder().setUri(url).setMimeType(mime).setMediaId(data.optString("id"))
        .setCustomCacheKey(MediaCache.key(url, data.optString("videoId"))).setMediaMetadata(MediaMetadata.Builder().setTitle(data.optString("title")).setArtist(data.optString("artist")).setCover(data).build()).build()
    fun play(url: String, data: JSONObject) = playSources(listOf(PlaybackSource(url)), data)
    /** A download or a whole copy kept while listening goes first: it opens at once and needs no signal. */
    private fun sourcesFor(data: JSONObject): List<PlaybackSource> = OfflineReserve.source(this, data)?.let { listOf(it) }
        ?: NativeNetwork.resolveAudio(data.getString("videoId")).sources
    fun playSources(sources: List<PlaybackSource>, data: JSONObject, recovery:Boolean=false,rememberTrack:Boolean=true,startPosition:Long=0) {
        if(!recovery&&rememberTrack)remember(data)
        volumeFade?.cancel()
        endCarry()
        sourceEpoch++
        if(!recovery)refreshedSource=false
        if(spotifyActive){leaveSpotify();sessionPlayer(primaryPlayer)}
        val first = sources.firstOrNull() ?: error("No hay un formato de audio reproducible")
        recoveryPositionMs = null
        fade?.cancel(); fade = null; preparing?.cancel(); secondaryPlayer.stop(); secondaryPlayer.clearMediaItems(); nextTrack = null; pendingTrack = null; chainedTrack = null
        sourceTrackId = data.optString("id"); sourceAttempts = 1; alternatives.clear(); alternatives.addAll(sources.drop(1))
        track = data; primaryPlayer.volume = baseGain()
        primaryPlayer.setMediaItem(item(first.uri, data, first.mime), startPosition); primaryPlayer.prepare(); primaryPlayer.play(); configureEnhancer(primaryPlayer, data)
        lookUpLevel(data)
        updateMediaButtons()
    }
    private fun entryIdentity(data:JSONObject?) = data?.optString("queueId")?.takeIf{it.isNotBlank()} ?: data?.optString("id").orEmpty()
    fun snapshotQueue(): org.json.JSONArray { val result = org.json.JSONArray();played.forEach{result.put(it)}; track?.let { result.put(it) }; upcoming.forEach { result.put(it) }; return result }
    fun setUpcoming(tracks: List<JSONObject>,previous:List<JSONObject>?=null) {if(previous!=null){played.clear();played.addAll(previous.takeLast(100))}; if (entryIdentity(tracks.firstOrNull()) != entryIdentity(nextTrack ?: pendingTrack ?: chainedTrack)) { cancelOverlap(); preparing?.cancel(); pendingTrack = null; nextTrack = null; clearChain(); secondaryPlayer.stop(); secondaryPlayer.clearMediaItems() }; upcoming = tracks.toMutableList();updateMediaButtons() }
    fun beginSelection(ticket: Long) {
        selectionPending = ticket
        sourceEpoch++
        recoveryPositionMs = null
        cancelOverlap()
    }

    fun finishSelection(ticket: Long) {
        if (selectionPending == ticket) selectionPending = null
    }

    private fun cancelOverlap() {
        val active = fade ?: return
        fade = null
        active.cancel()
        secondaryPlayer.pause()
        secondaryPlayer.seekTo(0)
        secondaryPlayer.volume = 0f
        primaryPlayer.volume = baseGain()
    }

    /**
     * The next entry appended to the primary player's own playlist. ExoPlayer then moves into it on
     * the same AudioTrack, so the last sample of one song meets the first of the next with no gap:
     * the 2.8.0 two-player handoff opened a new AudioTrack per song, which was audible on albums.
     */
    private var chainedTrack: JSONObject? = null

    /** Gapless when Auto-Mix is off, and always inside an album, where songs are meant to run together. */
    fun wantsGapless(current: JSONObject?, next: JSONObject): Boolean {
        if (sleepAtTrackEnd) return false
        if (mode == "off") return true
        val albumId = current?.optString("albumId").orEmpty()
        if (albumId.isNotBlank() && albumId == next.optString("albumId")) return true
        val album = current?.optString("album")?.trim()?.lowercase().orEmpty()
        return album.isNotBlank() && album == next.optString("album").trim().lowercase() &&
            current?.optString("artist").orEmpty().equals(next.optString("artist"), ignoreCase = true)
    }

    private fun chainNext(source: PlaybackSource, data: JSONObject) {
        clearChain()
        if (spotifyActive || primaryPlayer.mediaItemCount != 1) return
        primaryPlayer.addMediaItem(item(source.uri, data, source.mime))
        chainedTrack = data
        pendingTrack = null
    }

    private fun clearChain() {
        chainedTrack = null
        if (!::primaryPlayer.isInitialized) return
        while (primaryPlayer.mediaItemCount > primaryPlayer.currentMediaItemIndex + 1)
            primaryPlayer.removeMediaItem(primaryPlayer.mediaItemCount - 1)
    }

    /** The player entered the chained entry (naturally or by Siguiente): make it the current track. */
    private fun adoptChained(target: JSONObject) {
        chainedTrack = null
        while (primaryPlayer.currentMediaItemIndex > 0) primaryPlayer.removeMediaItem(0)
        remember(target)
        track = target
        if (entryIdentity(upcoming.firstOrNull()) == entryIdentity(target)) upcoming.removeAt(0)
        sourceEpoch++
        recoveryPositionMs = null
        sourceTrackId = target.optString("id")
        refreshedSource = false
        sourceAttempts = 1
        alternatives.clear()
        nextTrack = null
        pendingTrack = null
        tailIdentity = ""
        // Gapless: the new song's level as it starts.
        if (fade == null && volumeFade?.isActive != true) primaryPlayer.volume = baseGain()
        configureEnhancer(primaryPlayer, target)
        // This runs inside the player's own change notice. Replacing the session's player here would drop
        // the session from that notice, and the lock screen would keep the previous song's title.
        handler.post { updateMediaButtons() }
        emitNativeTrack(target)
    }

    fun playPrepared(data: JSONObject, announce: Boolean = false): Boolean {
        if (chainedTrack != null && entryIdentity(data) == entryIdentity(chainedTrack) && primaryPlayer.mediaItemCount > 1) {
            cancelOverlap()
            primaryPlayer.seekTo(primaryPlayer.currentMediaItemIndex + 1, 0)
            primaryPlayer.play()
            return true
        }
        if (entryIdentity(data) != entryIdentity(nextTrack)) return false
        cancelOverlap()
        val state = secondaryPlayer.playbackState
        // A preload that is still buffering keeps its progress: promoting it is faster than a cold start.
        if (state != Player.STATE_READY && state != Player.STATE_BUFFERING) return false
        if (secondaryPlayer.currentPosition > PRELOAD_START_TOLERANCE_MS) secondaryPlayer.seekTo(0)
        promotePrepared(data, announce)
        return true
    }

    fun preloadSource(source: PlaybackSource, data: JSONObject) {
        if (fade != null) return
        // The standby player may be a former primary whose playWhenReady is still true:
        // without this it would play the next song silently and enter it a minute late.
        secondaryPlayer.playWhenReady = false
        secondaryPlayer.setMediaItem(item(source.uri, data, source.mime), 0L)
        secondaryPlayer.volume = 0f
        secondaryPlayer.prepare()
        configureEnhancer(secondaryPlayer, data)
        nextTrack = data
        pendingTrack = null
    }

    fun seekYouTube(position: Long) {
        if (spotifyActive) return
        cancelOverlap()
        val target = position.coerceAtLeast(0)
        if (recoveryPositionMs != null) recoveryPositionMs = target
        else primaryPlayer.seekTo(target)
    }

    fun setMode(value: String) {
        mode = value
        if (value == "off") {
            cancelOverlap()
            if (!spotifyActive && primaryPlayer.playWhenReady && primaryPlayer.playbackState == Player.STATE_ENDED && selectionPending == null) advanceAfterEnd()
        }
    }

    fun pausePlayback() {
        covering?.cancel()
        endCarry()
        sourceEpoch++
        recoveryPositionMs = null
        selectionPending = null
        preparing?.cancel()
        pendingTrack = null
        if (spotifyActive) spotifyIntegrated.pauseIntegrated()
        cancelOverlap()
        volumeFade?.cancel()
        primaryPlayer.pause()
        secondaryPlayer.pause()
        secondaryPlayer.seekTo(0)
        primaryPlayer.volume = baseGain()
        secondaryPlayer.volume = 0f
    }
    /** Extra level while the presenter or a spoken answer talks (1 = normal), eased in and out. */
    private var talkGain = 1f
    private var talkFade: Job? = null
    /** Level the players sit at when nothing else fades them: listening duck × presenter dip. */
    private fun baseGain() = levelGain() * attenuation(track)
    /** Listening duck × presenter dip, without the song's own level. */
    private fun levelGain() = (if (ducking) DUCK_GAIN else 1f) * talkGain

    /**
     * Presenter voice over the music: the song dips to [TALK_GAIN] in 0.3 s and, when the voice
     * ends, comes back to normal in 0.8 s (like a radio host talking over an intro).
     */
    fun setTalkOver(value: Boolean) {
        val target = if (value) TALK_GAIN else 1f
        talkFade?.cancel()
        talkFade = scope.launch {
            if (!value) delay(250)
            val from = talkGain
            val duration = if (value) 300L else 800L
            val start = android.os.SystemClock.elapsedRealtime()
            while (isActive) {
                val p = ((android.os.SystemClock.elapsedRealtime() - start).toFloat() / duration).coerceIn(0f, 1f)
                val eased = p * p * (3 - 2 * p)
                talkGain = from + (target - from) * eased
                // Auto-Mix fades and the sleep fade apply baseGain() themselves on every step.
                // Both engines follow the same level: the song may switch between Spotify and YouTube
                // while the presenter talks (it speaks right at the change), and must come back on either.
                if (fade == null && volumeFade?.isActive != true) primaryPlayer.volume = baseGain()
                if (integratedDelegate.isInitialized()) nativeIntegrated.talk(talkGain)
                if (webDelegate.isInitialized()) webIntegrated.talk(talkGain)
                if (p >= 1f) break
                delay(30)
            }
            if (android.util.Log.isLoggable(DEBUG_TAG, android.util.Log.DEBUG))
                android.util.Log.d(DEBUG_TAG, "talkover ${if (value) "down" else "up"} gain=$talkGain volume=${primaryPlayer.volume}")
        }
    }

    fun setDucking(value: Boolean) {
        if(spotifyActive)spotifyIntegrated.duck(value)
        if (value == ducking) return
        val ratio = if (value) DUCK_GAIN else 1f / DUCK_GAIN
        ducking = value
        primaryPlayer.volume = (primaryPlayer.volume * ratio).coerceIn(0f, 1f)
        secondaryPlayer.volume = (secondaryPlayer.volume * ratio).coerceIn(0f, 1f)
    }
    fun sleep(minutes: Int) { if (minutes == -1) { fadeVolume(5000); return }; if (minutes == SLEEP_AT_TRACK_END) { sleepAt = 0; sleepAtTrackEnd = true; clearChain(); return }; sleepAtTrackEnd = false; if(minutes<=0){volumeFade?.cancel();if(spotifyActive)spotifyIntegrated.fadeGain(1f);if(fade==null)primaryPlayer.volume=baseGain()}; sleepAt = if (minutes <= 0) 0 else System.currentTimeMillis() + minutes * 60_000L }
    private fun fadeVolume(duration: Long) {
        volumeFade?.cancel();val native=spotifyActive;val id=track?.optString("id")
        volumeFade=scope.launch {val initial=primaryPlayer.volume;val start=android.os.SystemClock.elapsedRealtime()
            while(isActive && android.os.SystemClock.elapsedRealtime()-start<duration){if(native!=spotifyActive || track?.optString("id")!=id){if(native)spotifyIntegrated.fadeGain(1f)else primaryPlayer.volume=baseGain();return@launch};val p=(android.os.SystemClock.elapsedRealtime()-start).toFloat()/duration;val gain=(1-p).pow(2);if(native)spotifyIntegrated.fadeGain(gain)else primaryPlayer.volume=initial*gain;delay(30)}
            if(native)spotifyIntegrated.pauseIntegrated()else primaryPlayer.pause();if(native)spotifyIntegrated.fadeGain(1f)else primaryPlayer.volume=baseGain()
        }
    }
    private fun finishSleepAtTrackEnd(): Boolean {
        if (!sleepAtTrackEnd) return false
        sleepAtTrackEnd = false
        PlaybackRequests.next()
        pausePlayback()
        NativeEvents.emit("onSleepTimerFinished", JSObject().put("reason", "track_end"))
        return true
    }
    private fun spotifyTrackEnded() { if (!finishSleepAtTrackEnd()) advanceNative(ended = true) }
    private fun advanceAfterEnd() {
        if (finishSleepAtTrackEnd()) return
        if (upcoming.isNotEmpty() || reserveReady() && offlineForSure()) advanceNative(ended = true) else emitEnded()
    }

    fun manualMix() {
        if (mode == "off" || !startOverlap(4_000)) advanceNative()
    }

    private fun promotePrepared(target: JSONObject, announce: Boolean) {
        endCarry()
        val outgoing = primaryPlayer
        if (spotifyActive) leaveSpotify()
        outgoing.removeListener(listener)
        chainedTrack = null
        // stop() keeps playWhenReady; clear it so the next preload on this player stays silent and parked.
        outgoing.playWhenReady = false
        outgoing.stop()
        outgoing.clearMediaItems()
        outgoing.setAudioAttributes(audioAttributes(), false)
        primaryPlayer = secondaryPlayer
        secondaryPlayer = outgoing
        remember(target)
        track = target
        nextTrack = null
        pendingTrack = null
        if (entryIdentity(upcoming.firstOrNull()) == entryIdentity(target)) upcoming.removeAt(0)
        sourceEpoch++
        recoveryPositionMs = null
        sourceTrackId = target.optString("id")
        refreshedSource = false
        sourceAttempts = 1
        alternatives.clear()
        primaryPlayer.setAudioAttributes(audioAttributes(), true)
        primaryPlayer.volume = baseGain()
        secondaryPlayer.volume = 0f
        attach(primaryPlayer)
        primaryPlayer.play()
        configureEnhancer(primaryPlayer, target)
        sessionPlayer(primaryPlayer)
        if (announce) emitNativeTrack(target)
    }

    private fun startOverlap(duration: Long, force: Boolean = false): Boolean {
        val target = nextTrack ?: return false
        if ((mode == "off" && !force) || fade != null || spotifyActive || !primaryPlayer.isPlaying ||
            secondaryPlayer.playbackState != Player.STATE_READY || selectionPending != null ||
            entryIdentity(upcoming.firstOrNull()) != entryIdentity(target)) return false
        if (secondaryPlayer.currentPosition > PRELOAD_START_TOLERANCE_MS) {
            // Never mix in a preload that drifted from its start; rewind and let the end handoff take it.
            secondaryPlayer.playWhenReady = false
            secondaryPlayer.seekTo(0)
            return false
        }
        fade = scope.launch {
            val outgoing = primaryPlayer
            val incoming = secondaryPlayer
            incoming.play()
            val started = android.os.SystemClock.elapsedRealtime()
            while (isActive) {
                if (incoming.playbackState != Player.STATE_READY || !outgoing.playWhenReady) {
                    cancelOverlap()
                    if (outgoing.playWhenReady && (outgoing.playbackState == Player.STATE_ENDED || outgoing.playerError != null)) advanceAfterEnd()
                    return@launch
                }
                val fraction = ((android.os.SystemClock.elapsedRealtime() - started).toDouble() / duration).coerceIn(0.0, 1.0)
                val gains = AutoMixCurve.gains(fraction)
                val level = levelGain()
                outgoing.volume = gains.first * level * attenuation(track)
                incoming.volume = gains.second * level * attenuation(target)
                if (fraction >= 1) break
                delay(25)
            }
            fade = null
            promotePrepared(target, announce = true)
        }
        return true
    }
    // ---------- Beat-aligned Auto-Mix ----------
    private val beatTimes = ArrayDeque<Long>()
    private var beatIdentity = ""
    private var beatMixFor = ""
    private var sampling = false
    private val beatSampler = object : Runnable {
        override fun run() {
            if (!sampling) return
            val identity = entryIdentity(track)
            if (identity != beatIdentity) { beatIdentity = identity; beatTimes.clear() }
            val spectrum = visualSpectrum(System.nanoTime())
            if (spectrum.beat) {
                beatTimes.addLast(android.os.SystemClock.elapsedRealtime())
                while (beatTimes.size > 48) beatTimes.removeFirst()
            }
            handler.postDelayed(this, 30)
        }
    }
    private fun startBeatSampling() { if (!sampling) { sampling = true; handler.post(beatSampler) } }
    private fun stopBeatSampling() { sampling = false; handler.removeCallbacks(beatSampler) }

    /**
     * The track's beat period from the last onsets: the median interval, only when the pulse is steady
     * (most intervals within 12 % of it) and plausible (40–240 BPM). Null for ballads and loose intros.
     */
    private fun beatPeriodMs(): Long? {
        if (beatIdentity != entryIdentity(track) || beatTimes.size < 8) return null
        val times = beatTimes.toList()
        val intervals = times.zipWithNext { a, b -> b - a }.filter { it in 250..1500 }
        if (intervals.size < 6) return null
        val median = intervals.sorted()[intervals.size / 2]
        val steady = intervals.count { kotlin.math.abs(it - median) <= median * 0.12 }
        return if (steady >= intervals.size * 0.6) median else null
    }

    /** Starts the crossfade on the next predicted beat, lasting a whole number of beats. */
    private fun scheduleBeatMix(fadeMs: Long, period: Long) {
        val identity = entryIdentity(track)
        if (beatMixFor == identity || fade != null) return
        val last = beatTimes.lastOrNull() ?: return
        val now = android.os.SystemClock.elapsedRealtime()
        var next = last
        while (next < now + 40) next += period
        beatMixFor = identity
        handler.postDelayed({
            if (entryIdentity(track) == identity && fade == null) startOverlap(fadeMs)
        }, next - now)
    }

    private var tailIdentity = ""
    private var quietSince = 0L
    private var signalIdentity = ""
    private val tailHandoff = Runnable {
        val scheduled = tailIdentity
        tailIdentity = ""
        if (spotifyActive || fade != null || selectionPending != null || sleepAtTrackEnd ||
            volumeFade?.isActive == true || scheduled != entryIdentity(track)) return@Runnable
        val duration = primaryPlayer.duration.takeIf { it > 0 } ?: return@Runnable
        // A seek after scheduling moves the end away; the ticker schedules a new handoff later.
        if (duration - primaryPlayer.currentPosition > TAIL_HANDOFF_MS * 3) return@Runnable
        startOverlap(TAIL_HANDOFF_MS, force = true)
    }
    /** Hands over a few hundred milliseconds early so the next track starts with no audible gap. */
    private fun watchTail(duration: Long, remaining: Long, now: Long) {
        leadIntoSpotify(duration, remaining)
        if (spotifyActive || !primaryPlayer.isPlaying || fade != null || duration <= 0 || nextTrack == null ||
            sleepAtTrackEnd || volumeFade?.isActive == true) { quietSince = 0; return }
        val identity = entryIdentity(track)
        if (remaining in 1..1_600 && tailIdentity != identity) {
            tailIdentity = identity
            handler.removeCallbacks(tailHandoff)
            handler.postDelayed(tailHandoff, (remaining - TAIL_HANDOFF_MS).coerceAtLeast(0))
        }
        val level = visualAmplitude
        if (level > SILENT_TAIL * 8) signalIdentity = identity
        if (signalIdentity != identity || duration < 30_000 || remaining !in 1..6_000 || level >= SILENT_TAIL) {
            quietSince = 0
            return
        }
        if (quietSince == 0L) quietSince = now
        else if (now - quietSince >= 700) {
            quietSince = 0
            startOverlap(if (mode == "off") 450 else minOf(if (mode == "dj") 10_000L else 5_000L, remaining.coerceAtLeast(800)), force = true)
        }
    }
    /**
     * Spotify's player starts a song more than a second after it is asked. With a Spotify song next, it
     * is asked while this one plays its last seconds, so one meets the other.
     */
    private fun leadIntoSpotify(duration: Long, remaining: Long) {
        val identity = entryIdentity(track)
        if (spotifyActive || !primaryPlayer.isPlaying || fade != null || selectionPending != null || sleepAtTrackEnd ||
            volumeFade?.isActive == true || duration < 30_000 || remaining !in 1..SPOTIFY_LEAD_MS + 600 || tailIdentity == identity) return
        val next = upcoming.firstOrNull()?.takeIf { it.optString("source") == "spotify" } ?: return
        tailIdentity = identity
        // The Spotify app (Connect) cuts in at once: that one waits for the end.
        if (com.personal.murmur.spotify.SpotifyEngineAuthorization(this).mode() == "connect" || !NetworkState.online(this)) return
        handler.postDelayed({
            val left = primaryPlayer.duration - primaryPlayer.currentPosition
            if (!spotifyActive && primaryPlayer.isPlaying && selectionPending == null && !sleepAtTrackEnd && volumeFade?.isActive != true &&
                entryIdentity(track) == identity && entryIdentity(upcoming.firstOrNull()) == entryIdentity(next) && left in 1..SPOTIFY_LEAD_MS * 2) advanceNative()
            else if (entryIdentity(track) == identity) tailIdentity = ""
        }, (remaining - SPOTIFY_LEAD_MS).coerceAtLeast(0))
    }
    private val connectivity by lazy { getSystemService(android.net.ConnectivityManager::class.java) }
    /** On mobile data a quick skip should not have paid for the next song: wait a few seconds first. */
    private fun meteredNetwork() = runCatching { connectivity?.isActiveNetworkMetered == true }.getOrDefault(false)
    private var tickCount = 0L
    private var lastProgress = ""
    /** Something time-critical is happening: transitions, preloads and fades need the fast tick. */
    private val busy get() = (!spotifyActive && (primaryPlayer.isPlaying || youtubeLoading)) ||
        (spotifyActive && (spotifyIntegrated.playing || spotifyIntegrated.loading)) || fade != null || preparing?.isActive == true ||
        selectionPending != null || covering?.isActive == true
    /**
     * Measures a song YouTube gave no level for: the tapped RMS (before the player's volume and the
     * enhancer) over its first seconds, ignoring silence. At 25 s of sound the level is applied, eased
     * in, and kept for next time. Songs with YouTube's level are also measured once, only to log both
     * numbers (calibration of [Loudness.measureOffsetDb], adb setprop log.tag.MURMUR DEBUG).
     */
    private var measuring = ""
    private var measureSum = 0.0
    private var measureCount = 0
    private val loudnessSampler = object : Runnable {
        override fun run() {
            if (::primaryPlayer.isInitialized && !spotifyActive && primaryPlayer.isPlaying && fade == null) {
                val data = track
                val videoId = data?.optString("videoId").orEmpty()
                val identity = entryIdentity(data)
                if (identity != measuring) { measuring = identity; measureSum = 0.0; measureCount = 0 }
                val rms = meters[primaryPlayer]?.amplitude ?: 0f
                if (videoId.isNotBlank() && measureCount >= 0 && rms > 0.003f) {
                    measureSum += rms.toDouble() * rms
                    measureCount++
                    if (measureCount == MEASURE_SAMPLES) {
                        val estimate = Loudness.fromMeanSquare(measureSum / measureCount)
                        val reported = Loudness.known(videoId)
                        if (android.util.Log.isLoggable(DEBUG_TAG, android.util.Log.DEBUG))
                            android.util.Log.d(DEBUG_TAG, "loudness $videoId youtube=$reported measured=$estimate rmsOffset=${Loudness.measureOffsetDb}")
                        if (reported == null && !estimate.isNaN()) {
                            Loudness.measure(videoId, estimate)
                            applyMeasuredLevel(data!!)
                        }
                        measureCount = -1 // done with this song
                    }
                }
            }
            handler.postDelayed(this, 100)
        }
    }
    /**
     * A downloaded song plays from the phone, so YouTube was not asked: its level is looked up once in
     * the background (and kept); meanwhile the song plays as it is.
     */
    private fun lookUpLevel(data: JSONObject) {
        val videoId = data.optString("videoId")
        if (data.optString("offlinePath").isBlank() || !videoId.matches(Regex("[A-Za-z0-9_-]{11}")) ||
            Loudness.known(videoId) != null || !Loudness.enabled()) return
        scope.launch {
            val found = withContext(Dispatchers.IO) { runCatching { NativeNetwork.extract(videoId) }.isSuccess && Loudness.known(videoId) != null }
            if (found) applyMeasuredLevel(data)
        }
    }
    /** A level just learned for the song that plays: eased in over a second, never a jump. */
    private fun applyMeasuredLevel(data: JSONObject) {
        if (entryIdentity(data) != entryIdentity(track)) return
        // Turning the enhancer on in the middle of a song cuts the sound for an instant on some phones:
        // a song that needs it starts with it the next time.
        if (Loudness.boostMb(data.optString("videoId")) == 0 || enhancers[primaryPlayer]?.enabled == true) configureEnhancer(primaryPlayer, data)
        if (fade != null || volumeFade?.isActive == true) return
        val from = primaryPlayer.volume
        scope.launch {
            val start = android.os.SystemClock.elapsedRealtime()
            while (isActive && entryIdentity(data) == entryIdentity(track) && fade == null) {
                val p = ((android.os.SystemClock.elapsedRealtime() - start) / 1200f).coerceIn(0f, 1f)
                primaryPlayer.volume = from + (baseGain() - from) * p * p * (3 - 2 * p)
                if (p >= 1f) break
                delay(40)
            }
        }
    }
    /** «Volumen parejo» switched in Opciones: the song that plays follows at once. */
    fun refreshLoudness() {
        if (!::primaryPlayer.isInitialized || spotifyActive) return
        configureEnhancer(primaryPlayer, track)
        if (fade == null && volumeFade?.isActive != true) primaryPlayer.volume = baseGain()
    }
    private var pocketWatched = false
    /**
     * The player Android shows on the lock screen works without MURMUR's own screen: the proximity
     * sensor has to be listening there too, and only there (locked, with a song loaded).
     */
    private fun watchPocket() {
        val wanted = track != null && PocketGuard.enabled(this) && PocketGuard.locked(this)
        if (wanted == pocketWatched) return
        pocketWatched = wanted
        if (wanted) PocketGuard.watch(this) else PocketGuard.unwatch(this)
    }
    // ---------- Music without signal ----------
    /** When the phone lost its connection (0: it has one), looked at once a second. */
    private var offlineSince = 0L
    private var networkSeenAt = 0L
    /** The signal is back and the kept song that waits is still to be taken out. */
    private var signalBack = false
    private var silentSince = 0L
    /** The request that silence belongs to: each song that is asked for gets its own time to open. */
    private var silentFor = -1L
    private var spotifyAt = -1L
    private var spotifyMovedAt = 0L
    /** The next song, known to be whole on the phone. */
    private var keptNext: String? = null
    /** The next song, which the network did not bring. */
    private var unreachable: String? = null
    /** The next song, which asks for data that does not arrive, and since when. */
    private var starving: String? = null
    private var starvingSince = 0L
    /** Where the song in play was last heard. */
    private var heardOf: String? = null
    private var heardAt = 0L
    private var covering: Job? = null
    private var coverRetryAt = 0L
    private var reserveTold = false
    private var refusedEpoch = -1L
    /** The last change of song started here; what the listener picks on screen is covered by the web layer. */
    private var switching = -1L

    private fun reserveReady() = !OfflineReserve.held && !sleepAtTrackEnd && OfflineReserve.enabled(this)

    /** The screen put a kept song in the place of the chosen one, and says so itself. */
    fun reserveGiven() { reserveTold = true }
    private fun offlineForSure() = offlineSince > 0L && android.os.SystemClock.elapsedRealtime() - offlineSince >= OFFLINE_SURE_MS
    private fun currentIsWhole(duration: Long) = MediaCache.onThePhone(primaryPlayer.currentMediaItem?.localConfiguration?.uri) ||
        duration > 0 && primaryPlayer.bufferedPosition >= duration - 1_000

    /** [left]: what remains of the song in play, for a next song chained to it in the same player. */
    private fun nextIsWhole(next: JSONObject?, left: Long): Boolean {
        val identity = entryIdentity(next ?: return false)
        if (identity == keptNext) return true
        if (next.optString("source") == "spotify") return false
        if (OfflineReserve.localFile(this, next.optString("offlinePath")) != null) return true
        if (nextTrack != null && identity == entryIdentity(nextTrack)) {
            val length = secondaryPlayer.duration
            return MediaCache.onThePhone(secondaryPlayer.currentMediaItem?.localConfiguration?.uri) ||
                length > 0 && secondaryPlayer.bufferedPosition >= length - 1_000
        }
        val chained = primaryPlayer.currentMediaItemIndex + 1
        if (chainedTrack != null && identity == entryIdentity(chainedTrack) && primaryPlayer.mediaItemCount > chained) {
            if (MediaCache.onThePhone(primaryPlayer.getMediaItemAt(chained).localConfiguration?.uri)) return true
            val length = (next.optDouble("duration", 0.0) * 1000).toLong()
            return length > 0 && primaryPlayer.totalBufferedDuration >= left + length - 2_000
        }
        return false
    }

    /**
     * The phone says it has a network, but the next song has been asking for its first seconds in vain.
     * Only from the moment the one in play is [whole]: before that a slow network has not got to the
     * next one, and the player does not even ask for a song chained to this one.
     */
    private fun starved(next: JSONObject?, whole: Boolean, left: Long, now: Long): Boolean {
        val identity = entryIdentity(next)
        val waiting = whole && next != null && when {
            pendingTrack === next -> true
            nextTrack != null && identity == entryIdentity(nextTrack) -> secondaryPlayer.playbackState == Player.STATE_BUFFERING
            chainedTrack != null && identity == entryIdentity(chainedTrack) ->
                loads[primaryPlayer]?.nextWhole == true && primaryPlayer.totalBufferedDuration <= left + 500
            else -> false
        }
        if (!waiting) starving = null
        else if (starving != identity) { starving = identity; starvingSince = now }
        return waiting && now - starvingSince >= STARVED_MS
    }

    /** Where the listener was last seen, and where the listening began: at the start or after a jump. */
    private var pacedAt = 0L
    private var settledFrom = 0L

    /** First the song in play to its last second, then the next one; mobile data waits a little for each. */
    private fun paceDownloads(position: Long, duration: Long) {
        val metered = meteredNetwork()
        val at = if (spotifyActive) spotifyIntegrated.positionMs else position
        if (at < pacedAt || at > pacedAt + 4_000) settledFrom = at
        pacedAt = at
        loads.values.forEach { it.sparing = metered }
        loads[primaryPlayer]?.whole = !metered || at - settledFrom >= METERED_WHOLE_AFTER_MS
        val half = if (duration > 0) duration / 2 else METERED_NEXT_WHOLE_MS
        val next = (spotifyActive || currentIsWhole(duration)) && (!metered || at >= minOf(METERED_NEXT_WHOLE_MS, half))
        loads[primaryPlayer]?.nextWhole = next
        loads[secondaryPlayer]?.whole = next
    }

    /** Since when nothing sounds although it should (0: all is well). */
    private fun silence(now: Long, sure: Boolean): Long {
        if (spotifyActive) {
            val at = spotifyIntegrated.positionMs
            if (at != spotifyAt || !spotifyIntegrated.playing) { spotifyAt = at; spotifyMovedAt = now }
            // Spotify keeps saying «playing» when its data runs out: the clock that stands still tells.
            if (sure && spotifyIntegrated.playing && now - spotifyMovedAt >= SPOTIFY_STILL_MS) return spotifyMovedAt
        } else spotifyAt = -1L
        val quiet = when {
            selectionPending != null -> selectionPending == switching && !(if (spotifyActive) spotifyIntegrated.playing else primaryPlayer.isPlaying)
            spotifyActive -> spotifyIntegrated.loading
            else -> youtubeLoading && !(recoveryPositionMs != null && refusedEpoch == sourceEpoch)
        }
        val asked = PlaybackRequests.snapshot()
        silentSince = if (!quiet) 0L else if (silentSince == 0L || asked != silentFor) now else silentSince
        silentFor = asked
        return silentSince
    }

    /**
     * The music never stops for lack of signal: a song that is on the phone follows when the next one
     * cannot be brought, and replaces the one in play if that was cut.
     */
    private fun keepPlaying(now: Long, position: Long, duration: Long) {
        if (now - networkSeenAt >= 1_000) {
            networkSeenAt = now
            if (!NetworkState.online(this)) { if (offlineSince == 0L) offlineSince = now; signalBack = false }
            else {
                if (offlineSince > 0L) {
                    offlineSince = 0L; signalBack = true
                    // What failed without a signal says nothing of this network: the next song is asked for right away.
                    unreachable = null; starving = null; preloadRetryAt = 0L
                }
                if (signalBack) signalBack = !uncover(position, duration)
            }
        }
        val sure = offlineForSure()
        if (!spotifyActive && primaryPlayer.isPlaying) { heardOf = entryIdentity(track); heardAt = position }
        val quietSince = silence(now, sure)
        // Said once: the kept song that waits or plays is still the same cut, whoever put it there.
        if (track?.optBoolean("reserve") == true) reserveTold = true
        else if (offlineSince == 0L && quietSince == 0L && upcoming.none { it.optBoolean("reserve") }) reserveTold = false
        if (covering?.isActive == true || now < coverRetryAt || !reserveReady()) return
        if (quietSince > 0L) {
            val identity = entryIdentity(track)
            val opening = if (selectionPending != null) keptNext != null && keptNext == entryIdentity(upcoming.firstOrNull())
                else !spotifyActive && recoveryPositionMs == null && MediaCache.onThePhone(primaryPlayer.currentMediaItem?.localConfiguration?.uri)
            val limit = when {
                opening -> KEPT_START_MS
                sure -> if (spotifyActive) OFFLINE_SURE_MS else OFFLINE_QUIET_MS
                spotifyActive || selectionPending != null -> DEAD_SIGNAL_MS
                // Not a jump to a part that was not loaded: it stopped right where it was sounding.
                heardOf == identity && position > 5_000 && position - heardAt in 0..2_000 -> RAN_DRY_MS
                unreachable != null && unreachable == identity -> UNREACHABLE_MS
                else -> DEAD_SIGNAL_MS
            }
            // What the listener skipped does not come back.
            if (now - quietSince >= limit) cover(start = true, comeBack = selectionPending == null)
            return
        }
        val next = upcoming.firstOrNull()
        if (spotifyActive) {
            // Nobody knows how much of a Spotify song is already here: the kept one waits ready from now on.
            if (sure && spotifyIntegrated.playing && !nextIsWhole(next, 0)) cover(start = false, comeBack = false)
            return
        }
        if (!primaryPlayer.isPlaying || selectionPending != null || fade != null || duration <= 0) return
        val whole = currentIsWhole(duration)
        val left = (if (whole) duration else minOf(duration, primaryPlayer.bufferedPosition)) - position
        if (nextIsWhole(next, left)) {
            if (!sure || whole) return
            // The song in play will be cut and a kept one is ready: a mix instead of a silence.
            if (chainedTrack != null && left <= COVER_BEFORE_MS) clearChain()
            else if (left <= CUT_FADE_MS && startOverlap(left.coerceAtLeast(800L), force = true) && position < duration / 2) againLater()
            return
        }
        // With a network, a song that is still on its way is not about to be cut.
        val stuck = starved(next, whole, left, now) || whole && unreachable != null && unreachable == entryIdentity(next)
        if (sure && left <= COVER_BEFORE_MS || stuck && left < 12_000) cover(start = false, comeBack = false)
    }

    private fun secondChance(data: JSONObject) = JSONObject(data.toString()).put("queueId", "again-${java.util.UUID.randomUUID()}")
    /** A song cut before its half comes back after the kept one. */
    private fun againLater() {
        val kept = upcoming.firstOrNull() ?: return
        val copy = secondChance(track?.takeIf { !it.optBoolean("reserve") } ?: return)
        upcoming.add(1, copy)
        announceQueue(kept, listOf(copy), emptyList(), start = false)
    }
    private fun announceQueue(after: JSONObject?, add: List<JSONObject>, remove: List<String>, start: Boolean) =
        NativeEvents.emit("onQueueCovered", JSObject().put("afterQueueId", after?.optString("queueId").orEmpty())
            .put("afterId", after?.optString("id").orEmpty()).put("add", org.json.JSONArray(add))
            .put("remove", org.json.JSONArray(remove)).put("start", start))

    /**
     * The signal came back before the kept song started: what was waiting plays as planned.
     * False in the middle of a change of song, or too close to the end: to be asked again.
     */
    private fun uncover(position: Long, duration: Long): Boolean {
        if (covering?.isActive == true) return false
        val kept = upcoming.filter { it.optBoolean("reserve") }.map { it.optString("queueId") }
        if (kept.isEmpty()) return true
        if (fade != null || selectionPending != null) return false
        if (!spotifyActive && duration > 0 && duration - position < 15_000) return false
        keptNext = null
        setUpcoming(upcoming.filterNot { it.optBoolean("reserve") })
        announceQueue(track, emptyList(), kept, start = false)
        return true
    }

    /**
     * Puts a song that is on the phone right after the one in play. [start]: it plays now, nothing else
     * sounds. [comeBack]: the song that was cut waits after it. [otherwise]: nothing is kept on this phone.
     */
    private fun cover(start: Boolean, comeBack: Boolean, otherwise: () -> Unit = {}) {
        covering?.cancel()
        // It is the network that brings nothing, not the signal that was away: this one stays.
        if (offlineSince == 0L) signalBack = false
        val ticket = PlaybackRequests.snapshot()
        val current = track
        val identity = entryIdentity(current)
        val waiting = upcoming.toList()
        val recent = (played.toList() + listOfNotNull(current)).flatMap { listOf(it.optString("id"), it.optString("videoId")) }.filter { it.isNotBlank() }
        val at = if (spotifyActive) spotifyIntegrated.positionMs else youtubePositionMs
        val length = ((current?.optDouble("duration", 0.0) ?: 0.0) * 1000).toLong()
        covering = scope.launch {
            // Nothing sounds, so nothing else keeps a phone in a pocket awake.
            val awake = if (!start) null else runCatching { getSystemService(android.os.PowerManager::class.java)
                .newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "murmur:cover").apply { acquire(20_000) } }.getOrNull()
            try {
                val choice = withContext(Dispatchers.IO) { OfflineReserve.choose(this@HybridMediaService, waiting, recent) }
                if (!PlaybackRequests.isCurrent(ticket) || identity != entryIdentity(track)) return@launch
                if (choice == null || choice.moved && upcoming.none { entryIdentity(it) == entryIdentity(choice.track) }) {
                    coverRetryAt = android.os.SystemClock.elapsedRealtime() + 15_000
                    otherwise()
                    return@launch
                }
                val kept = if (choice.moved) choice.track else JSONObject(choice.track.toString())
                    .put("queueId", "kept-${java.util.UUID.randomUUID()}").put("reserve", true).put("platformSet", true)
                val key = entryIdentity(kept)
                val copy = current?.takeIf { comeBack && !it.optBoolean("reserve") && length > 0 && at < length / 2 }?.let(::secondChance)
                val asPlanned = copy == null && key == entryIdentity(upcoming.firstOrNull())
                keptNext = key
                preloadRetryAt = 0L
                if (!asPlanned) {
                    val gone = upcoming.filter { it.optBoolean("reserve") || entryIdentity(it) == key }.map { it.optString("queueId") }
                    setUpcoming(listOfNotNull(kept, copy) + upcoming.filter { entryIdentity(it) != key && !it.optBoolean("reserve") })
                    announceQueue(current, listOfNotNull(kept, copy), gone, start)
                }
                if (!reserveTold && (start || !asPlanned)) {
                    reserveTold = true
                    NativeEvents.emit("onPlaybackNotice", JSObject().put("kind", "info").put("message",
                        if (offlineSince > 0L) "Sin señal: sigue tu música guardada." else "La conexión no responde: sigue tu música guardada."))
                }
                if (offlineSince == 0L) OpenConnections.drop(inUse = false)
                if (start) switchNative(kept, forward = true, ended = true)
            } finally { runCatching { if (awake?.isHeld == true) awake.release() } }
        }
    }

    private val ticker = object : Runnable {
        override fun run() {
            if (::primaryPlayer.isInitialized) {
                tickCount++
                if (tickCount % 2 == 0L) watchPocket()
                playingAnyThread = if (spotifyActive) spotifyIntegrated.playing else primaryPlayer.isPlaying
                val duration = primaryPlayer.duration.takeIf { it > 0 } ?: 0L; val position = youtubePositionMs
                // Progress wakes the WebView: every 500 ms on screen, every 2 s in the background,
                // and only on change while paused, so an idle or locked phone does no repaint work.
                val progress = "${track?.optString("queueId")}:${position / 500}:$duration"
                val playingNow = !spotifyActive && (primaryPlayer.isPlaying || youtubeLoading)
                val due = if (playingNow) uiVisible || tickCount % 4 == 0L else progress != lastProgress
                if (!spotifyActive && due) {
                    lastProgress = progress
                    NativeEvents.emit("onPlaybackProgress", JSObject().put("trackId",track?.optString("id")).put("queueId",track?.optString("queueId")).put("positionMs", position).put("durationMs", duration))
                }
                if (!spotifyActive && primaryPlayer.isPlaying) YouTubeListening.tick(this@HybridMediaService, track, position)
                val now = android.os.SystemClock.elapsedRealtime()
                paceDownloads(position, duration)
                keepPlaying(now, position, duration)
                val remaining = duration - position; val next = upcoming.firstOrNull()
                if ((primaryPlayer.isPlaying && !spotifyActive || spotifyActive && spotifyIntegrated.playing) &&
                    selectionPending == null && next?.optString("source") == "youtube" &&
                    nextTrack == null && pendingTrack == null && chainedTrack == null && fade == null && now >= preloadRetryAt &&
                    (!meteredNetwork() || position >= METERED_PRELOAD_AFTER_MS || remaining in 1..90_000 || keptNext == entryIdentity(next))) {
                    pendingTrack = next
                    Covers.bring(this@HybridMediaService, next)
                    preparing = scope.launch {
                        try {
                            val source = withContext(Dispatchers.IO) { sourcesFor(next).first() }
                            if (pendingTrack === next && entryIdentity(upcoming.firstOrNull()) == entryIdentity(next)) {
                                // A song about to be cut is left with a mix, and only the other player can mix.
                                if (!spotifyActive && wantsGapless(track, next) && (offlineSince == 0L || currentIsWhole(primaryPlayer.duration))) chainNext(source, next)
                                else preloadSource(source, next)
                                unreachable = null
                            }
                        } catch (failure: Exception) {
                            if ((failure as? ProviderFailure)?.code == "AUDIO_NETWORK") unreachable = entryIdentity(next)
                            if (failure !is CancellationException) preloadRetryAt = android.os.SystemClock.elapsedRealtime() + 8_000
                        } finally {
                            if (pendingTrack === next) pendingTrack = null
                        }
                    }
                }
                if (nextTrack != null && secondaryPlayer.playerError != null && fade == null) {
                    // The cached link is what failed; the retry must resolve a fresh one.
                    nextTrack?.optString("videoId")?.takeIf { it.isNotBlank() }?.let { id ->
                        NativeNetwork.forget(id)
                        if (secondaryPlayer.currentMediaItem?.localConfiguration?.uri?.host == MediaCache.KEPT_HOST)
                            scope.launch(Dispatchers.IO) { MediaCache.forget(this@HybridMediaService, id) }
                    }
                    unreachable = entryIdentity(nextTrack)
                    keptNext = null
                    nextTrack = null
                    secondaryPlayer.clearMediaItems()
                    preloadRetryAt = now + 8_000
                }
                val fadeMs = minOf(if (mode == "dj") 10_000L else 5_000L, duration / 3)
                if (sleepAtTrackEnd && !spotifyActive && primaryPlayer.isPlaying && fade == null && duration > 0 && remaining in 1..6_000) {
                    // Close the track softly just before its end so a later Play resumes instead of ending.
                    sleepAtTrackEnd = false
                    fadeVolume(maxOf(1_200L, remaining - 400))
                    NativeEvents.emit("onSleepTimerFinished", JSObject().put("reason", "track_end"))
                }
                val mixing = !sleepAtTrackEnd && volumeFade?.isActive != true && !spotifyActive && mode != "off" && nextTrack != null
                // Listen for the beat in the last 25 s so the mix can land on the music's pulse.
                if (mixing && primaryPlayer.isPlaying && remaining in 1..25_000) startBeatSampling() else if (remaining > 25_000 || !mixing) stopBeatSampling()
                val period = beatPeriodMs()
                val beatFade = period?.let { (it * (if (mode == "dj") 16 else 8)).coerceIn(3_000L, if (mode == "dj") 12_000L else 7_000L).coerceAtMost(duration / 3) }
                if (mixing && beatFade != null && period != null && remaining in 1..(beatFade + period * 2)) scheduleBeatMix(beatFade, period)
                else if (mixing && beatFade == null && remaining in 1..fadeMs) startOverlap(fadeMs)
                watchTail(duration, remaining, now)
                if (sleepAt > 0 && System.currentTimeMillis() >= sleepAt - 15_000) { sleepAt = 0; fadeVolume(15_000); NativeEvents.emit("onSleepTimerFinished", JSObject().put("reason", "timer")) }
                // Home-screen widget: compares a small key, redraws only when song or play state changed.
                MurmurWidget.sync(this@HybridMediaService)
            }
            handler.postDelayed(this, if (!::primaryPlayer.isInitialized || busy || sleepAt > 0) 500 else 2_000)
        }
    }
    override fun onTaskRemoved(rootIntent: Intent?) { PlaybackRequests.next();pausePlayback();preparing?.cancel();stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();super.onTaskRemoved(rootIntent) }
    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session
    override fun onDestroy() { if(pocketWatched){pocketWatched=false;PocketGuard.unwatch(this)};if(integratedDelegate.isInitialized())nativeIntegrated.shutdown();if(webDelegate.isInitialized())webIntegrated.shutdown();handler.removeCallbacksAndMessages(null); scope.cancel(); enhancers.values.forEach { runCatching { it.release() } }; session?.release(); primaryPlayer.release(); secondaryPlayer.release(); instance = null; MurmurWidget.sync(this); super.onDestroy() }
}
