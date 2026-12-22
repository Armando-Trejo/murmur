package com.personal.murmur.spotify

import android.content.Context
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.*

/** Square WebSdkEngine adapted to MURMUR's Media3/queue adapter. Chromium owns audio focus. */
class SpotifyWebBackend(private val context:Context,private val tokenProvider:(Boolean)->String,private val engineFactory:((Context,(Boolean)->String)->WebSdkEngine)?=null,private val awaitNetwork:suspend()->Boolean={com.personal.murmur.NetworkState.awaitOnline(context,NETWORK_WAIT_MS)}):SpotifyEngineBackend {
    private val handler=Handler(Looper.getMainLooper())
    private var engine:WebSdkEngine?=null
    private var observer:Job?=null
    private val scope=CoroutineScope(SupervisorJob()+Dispatchers.Main)
    private var events:SpotifyEngineEvents?=null
    private var uri=""
    private var pending=false
    private var needsLoad=false
    private var wantPlay=false
    /** Where the song goes on after the player had to be connected again. */
    private var resumeAt=0L
    private var restarts=0
    private var restartJob:Job?=null
    /** When the song on its way was asked for; 0 with none on its way. Asking again would start it over. */
    private var askedAt=0L
    private val onItsWay get()=askedAt>0 && android.os.SystemClock.elapsedRealtime()-askedAt<LOAD_PATIENCE_MS
    private fun begin(runtime:WebSdkEngine){pending=false;needsLoad=true;askedAt=android.os.SystemClock.elapsedRealtime();runtime.play(uri,positionMs=resumeAt)}
    /** Plays now, or as soon as the player is connected; a dropped player is connected again. */
    private fun ensure(runtime:WebSdkEngine){
        val stage=runtime.state.value.stage
        if(stage=="ready"){begin(runtime);return}
        pending=true
        if(stage!="loading" && restartJob?.isActive!=true)runtime.restart()
    }
    override fun start(context:Context,token:String,deviceId:String,credentials:String,cache:String,output:SpotifyPcmOutput,events:SpotifyEngineEvents){handler.post{
        this.events=events;engine?.release();observer?.cancel()
        val runtime=engineFactory?.invoke(this.context,tokenProvider) ?: WebSdkEngine(this.context,tokenProvider);engine=runtime
        observer=scope.launch {runtime.state.collect { state ->
            if(runtime!==engine)return@collect
            when {
                state.error!=null && state.error in RECOVERABLE && (!wantPlay || restarts<MAX_RESTARTS) -> {
                    // Opening the Spotify app, a network change or a long pause drops this player. Paused,
                    // it waits for the next Play; playing, it connects again and goes on where it was.
                    needsLoad=true;askedAt=0
                    if(wantPlay && restartJob?.isActive!=true){
                        pending=true;events.onEvent("loading",uri,resumeAt)
                        val wait=if(restarts++==0)0L else 1_500L
                        restartJob=scope.launch{delay(wait);if(awaitNetwork())restarts=0;if(runtime===engine && wantPlay)runtime.restart()}
                    }
                }
                state.error!=null -> events.onEvent("web_error:${state.error}",uri,state.position)
                state.stage=="ready" && pending && wantPlay -> begin(runtime)
                state.uri==uri && uri.isNotBlank() && !state.busy -> {
                    needsLoad=false;askedAt=0
                    if(!state.inactive)resumeAt=state.position
                    if(!state.paused)restarts=0
                    if(!wantPlay && !state.paused){runtime.command("pause");return@collect}
                    // The end is told once: the page repeats it until another song plays.
                    if(state.ended && endTold)return@collect
                    endTold=state.ended
                    events.onEvent(if(state.ended)"end_of_track" else if(state.paused)"paused" else "playing",uri,state.position)
                }
            }
        }}
        runtime.connect()
    }}
    private var endTold=false
    override fun load(uri:String){handler.post{this.uri=uri;endTold=false;askedAt=0;resumeAt=0;restarts=0;pending=true;needsLoad=true;wantPlay=true;events?.onEvent("loading",uri,0);engine?.let(::ensure)}}
    override fun play(){handler.post{
        wantPlay=true
        val runtime=engine ?: return@post
        val state=runtime.state.value
        if(onItsWay && state.error==null)return@post
        restarts=0
        if(state.stage!="ready" || needsLoad || state.uri!=uri || state.busy || state.inactive)ensure(runtime) else runtime.resume()
    }}
    override fun pause(){handler.post{wantPlay=false;pending=false;askedAt=0;engine?.cancelPendingPlay();engine?.command("pause")}}
    override fun seek(position:Long){handler.post{resumeAt=position.coerceAtLeast(0);engine?.seek(position)}}
    override fun volume(gain:Float){handler.post{engine?.command("volume",(gain.coerceIn(0f,1f)*1000).toLong())}}
    override fun shutdown(){handler.post{wantPlay=false;pending=false;needsLoad=false;restartJob?.cancel();observer?.cancel();observer=null;engine?.release();engine=null;events=null;uri=""}}
    private companion object {
        const val MAX_RESTARTS=2
        /** A song that has not started after this may be asked for again. */
        const val LOAD_PATIENCE_MS=6_000L
        /** How long a song waits for the signal to come back. */
        const val NETWORK_WAIT_MS=600_000L
        val RECOVERABLE=setOf("device_offline","connect_error","sdk_timeout","sdk_load_error","renderer_error","command_error","network_error","http_404","http_500","http_502","http_503")
    }
}
