package com.personal.murmur.spotify

import android.content.Context
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.*

/** Square WebSdkEngine adapted to MURMUR's Media3/queue adapter. Chromium owns audio focus. */
class SpotifyWebBackend(private val context:Context,private val tokenProvider:(Boolean)->String,private val engineFactory:((Context,(Boolean)->String)->WebSdkEngine)?=null):SpotifyEngineBackend {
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
    private fun begin(runtime:WebSdkEngine){pending=false;needsLoad=true;runtime.play(uri,positionMs=resumeAt)}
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
                    needsLoad=true
                    if(wantPlay && restartJob?.isActive!=true){
                        pending=true;events.onEvent("loading",uri,resumeAt)
                        val wait=if(restarts++==0)0L else 1_500L
                        restartJob=scope.launch{delay(wait);if(runtime===engine && wantPlay)runtime.restart()}
                    }
                }
                state.error!=null -> events.onEvent("web_error:${state.error}",uri,state.position)
                state.stage=="ready" && pending && wantPlay -> begin(runtime)
                state.uri==uri && uri.isNotBlank() && !state.busy -> {
                    needsLoad=false
                    if(!state.inactive)resumeAt=state.position
                    if(!state.paused)restarts=0
                    if(!wantPlay && !state.paused){runtime.command("pause");return@collect}
                    events.onEvent(if(state.ended)"end_of_track" else if(state.paused)"paused" else "playing",uri,state.position)
                }
            }
        }}
        runtime.connect()
    }}
    override fun load(uri:String){handler.post{this.uri=uri;resumeAt=0;restarts=0;pending=true;needsLoad=true;wantPlay=true;events?.onEvent("loading",uri,0);engine?.let(::ensure)}}
    override fun play(){handler.post{
        wantPlay=true
        val runtime=engine ?: return@post
        val state=runtime.state.value
        restarts=0
        if(state.stage!="ready" || needsLoad || state.uri!=uri || state.busy || state.inactive)ensure(runtime) else runtime.resume()
    }}
    override fun pause(){handler.post{wantPlay=false;pending=false;engine?.cancelPendingPlay();engine?.command("pause")}}
    override fun seek(position:Long){handler.post{resumeAt=position.coerceAtLeast(0);engine?.seek(position)}}
    override fun volume(gain:Float){handler.post{engine?.command("volume",(gain.coerceIn(0f,1f)*1000).toLong())}}
    override fun shutdown(){handler.post{wantPlay=false;pending=false;needsLoad=false;restartJob?.cancel();observer?.cancel();observer=null;engine?.release();engine=null;events=null;uri=""}}
    private companion object {
        const val MAX_RESTARTS=2
        val RECOVERABLE=setOf("device_offline","connect_error","sdk_timeout","sdk_load_error","renderer_error","command_error","network_error","http_404","http_500","http_502","http_503")
    }
}
