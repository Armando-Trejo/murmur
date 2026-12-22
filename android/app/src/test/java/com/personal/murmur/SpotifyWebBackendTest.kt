package com.personal.murmur

import android.os.Looper
import com.personal.murmur.spotify.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.Mockito.*
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest=Config.NONE,sdk=[28])
class SpotifyWebBackendTest {
    private val uri="spotify:track:"+"A".repeat(22)
    private fun pump()=shadowOf(Looper.getMainLooper()).idle()
    private val told=mutableListOf<String>()
    private fun scenario(body:(SpotifyWebBackend,WebSdkEngine,MutableStateFlow<WebSdkState>)->Unit) {
        val context:android.app.Application=RuntimeEnvironment.getApplication()
        val state=MutableStateFlow(WebSdkState(stage="loading"));val runtime=mock(WebSdkEngine::class.java)
        `when`(runtime.state).thenReturn(state.asStateFlow())
        val backend=SpotifyWebBackend(context,{"synthetic"},{_,_->runtime})
        val events=object:SpotifyEngineEvents {override fun onEvent(type:String,uri:String,eventPosition:Long){told+=type}}
        try {backend.start(context,"synthetic","device","","",SpotifyPcmOutput(),events);backend.load(uri);pump();body(backend,runtime,state)}finally{backend.shutdown();pump()}
    }
    @Test fun pausedInitializationDoesNotPlayAtReadyButResumeSchedulesTheMissingUri()=scenario {backend,runtime,state->
        backend.pause();pump();state.value=WebSdkState(stage="ready",deviceId="fixture");pump()
        verify(runtime,never()).play(uri,emptyList(),0)
        backend.play();pump();verify(runtime).play(uri,emptyList(),0);verify(runtime,never()).resume()
    }
    @Test fun playingAgainWhileTheSongIsOnItsWayDoesNotStartItOver()=scenario {backend,runtime,state->
        state.value=WebSdkState(stage="ready",deviceId="fixture");pump();verify(runtime).play(uri,emptyList(),0)
        state.value=state.value.copy(busy=true);pump()
        backend.play();backend.play();pump();verify(runtime,times(1)).play(uri,emptyList(),0)
        // Nothing started for a good while: asking again is allowed.
        shadowOf(Looper.getMainLooper()).idleFor(7,java.util.concurrent.TimeUnit.SECONDS)
        backend.play();pump();verify(runtime,times(2)).play(uri,emptyList(),0)
    }
    @Test fun resumeBeforeReadyRetainsTheRequestedTrack()=scenario {backend,runtime,state->
        backend.pause();backend.play();pump();verify(runtime,never()).play(uri,emptyList(),0)
        state.value=WebSdkState(stage="ready",deviceId="fixture");pump();verify(runtime).play(uri,emptyList(),0)
    }
    @Test fun pausedInitialPutIsRetriedButAConfirmedPausedTrackResumesWithoutRestart()=scenario {backend,runtime,state->
        state.value=WebSdkState(stage="ready",deviceId="fixture");pump();verify(runtime).play(uri,emptyList(),0)
        state.value=state.value.copy(busy=true);pump();backend.pause();pump();verify(runtime).cancelPendingPlay()
        backend.play();pump();verify(runtime,times(2)).play(uri,emptyList(),0)
        state.value=state.value.copy(busy=false,uri=uri,paused=true,position=1234);pump()
        backend.pause();backend.play();pump();verify(runtime).resume();verify(runtime,times(2)).play(uri,emptyList(),0)
    }
    @Test fun theEndIsToldOncePerSong()=scenario {backend,_,state->
        state.value=WebSdkState(stage="ready",deviceId="fixture");pump()
        state.value=state.value.copy(busy=false,uri=uri,paused=false,position=1000);pump()
        state.value=state.value.copy(paused=true,ended=true,position=0);pump()
        state.value=state.value.copy(position=1);pump();state.value=state.value.copy(position=2);pump()
        assertEquals(1,told.count{it=="end_of_track"})
        // The same song again (repeat) ends again.
        backend.load(uri);pump()
        state.value=state.value.copy(busy=false,paused=false,ended=false,position=500);pump()
        state.value=state.value.copy(paused=true,ended=true);pump()
        assertEquals(2,told.count{it=="end_of_track"})
    }
}
