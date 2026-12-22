package com.personal.murmur
import android.content.Context
import android.content.Intent
import com.getcapacitor.JSObject

/** User-initiated entry. Android still owns background activity/microphone restrictions. */
object VoiceTriggerManager {
    fun intent(context: Context, source: String = "button") = Intent(context, VoiceCaptureActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra("voice_trigger", source)
    fun launch(context: Context, source: String = "headset"): Boolean = try {
        context.startActivity(intent(context, source).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true
    } catch (_: Exception) {
        restoreAudio()
        NativeEvents.emit("onVoiceError", JSObject().put("message", "Android bloqueó la apertura en segundo plano. Usa el mosaico de voz o abre MURMUR."))
        false
    }
    fun beginListening(context: Context) { duck(); ListeningCue.play(context) }
    /** Only lowers the music; the beep goes apart when it must not wait for this thread. */
    fun duck() { HybridMediaService.instance?.setDucking(true) }
    fun restoreAudio() { HybridMediaService.instance?.setDucking(false) }
}
