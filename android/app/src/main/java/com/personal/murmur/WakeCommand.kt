package com.personal.murmur

import android.content.ComponentName
import android.content.Context
import android.media.AudioFormat
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * The request after "Ok MURMUR", without letting go of the microphone. The listener keeps recording
 * and hands every frame here; Google's recognizer reads them from a pipe. Nothing said is lost while
 * the recognizer starts, so the person can go on in the same breath: «Ok MURMUR, pon…».
 *
 * A session that only caught the tail of the phrase (or silence) is replaced by a new one that goes
 * on from the next frame, until something is asked or the time runs out.
 */
class WakeCommand(
    private val context: Context,
    /** What was already recorded when the phrase was confirmed. */
    before: List<ShortArray>,
    private val done: (Outcome) -> Unit,
) {
    sealed interface Outcome {
        data class Heard(val text: String) : Outcome
        object Nothing : Outcome
        /** The recognizer did not work; [audio] keeps what was said for the phone's own model. */
        class Unavailable(val error: Int, val audio: () -> List<ShortArray>) : Outcome
    }

    private val main = Handler(Looper.getMainLooper())
    private val lock = Object()
    private val frames = ArrayList(before)
    private val started = SystemClock.elapsedRealtime()
    private var recognizer: SpeechRecognizer? = null
    /** Our reading end stays open while the session lives: the recognizer may take its copy late. */
    private var source: ParcelFileDescriptor? = null
    @Volatile private var session = 0
    @Volatile private var finished = false
    private var closing = false
    /** Connections lost in a row: Google's service drops one opened right after closing another. */
    private var drops = 0

    /** From the capture thread: one more frame of the microphone. */
    fun push(frame: ShortArray) = synchronized(lock) { if (!finished) { frames.add(frame); lock.notifyAll() } }

    /** Call on the main thread. */
    fun start() { if (!finished) { main.postDelayed(timeout, LIMIT_MS); open(0) } }

    fun cancel() = close()

    private val timeout = Runnable { finish(Outcome.Nothing) }

    private fun close() {
        synchronized(lock) { finished = true; lock.notifyAll() }
        session++
        main.removeCallbacks(timeout)
        release()
    }

    private fun release() {
        recognizer?.destroy(); recognizer = null
        runCatching { source?.close() }; source = null
    }

    private fun finish(outcome: Outcome) { if (!finished) { close(); done(outcome) } }

    private fun open(from: Int) {
        val mine = ++session
        synchronized(lock) { closing = false }
        release()
        val (reader, writer) = try { ParcelFileDescriptor.createPipe().let { it[0] to it[1] } }
            catch (_: java.io.IOException) { finish(Outcome.Unavailable(3) { copy() }); return }
        val created = try { SpeechRecognizer.createSpeechRecognizer(context) }
            catch (_: Exception) { reader.close(); writer.close(); finish(Outcome.Unavailable(5) { copy() }); return }
        recognizer = created; source = reader
        created.setRecognitionListener(object : RecognitionListener {
            /** With audio of our own, the final words may come as the last partial and an empty result. */
            private var best: String? = null
            private fun mine() = mine == session && !finished
            private fun keep(bundle: Bundle?) {
                VoiceHints.join(bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION))?.let { best = it }
            }
            private fun settle() {
                if (!mine()) return
                val text = WakePhrase.withoutPhrase(best)
                if (text != null) finish(Outcome.Heard(text)) else again()
            }
            /** Only the phrase's tail or silence: keep waiting for the request, from what came after. */
            private fun again() {
                if (SystemClock.elapsedRealtime() - started > LIMIT_MS - 3_000) { finish(Outcome.Nothing); return }
                later(maxOf(from, synchronized(lock) { frames.size } - OVERLAP))
            }
            override fun onPartialResults(partialResults: Bundle?) { if (mine()) keep(partialResults) }
            override fun onEndOfSpeech() {
                if (!mine()) return
                // The end of the audio is what makes it answer at once.
                synchronized(lock) { closing = true; lock.notifyAll() }
                main.postDelayed({ settle() }, ANSWER_MS)
            }
            override fun onResults(results: Bundle?) { if (mine()) { keep(results); settle() } }
            override fun onError(error: Int) {
                if (!mine()) return
                when {
                    WakePhrase.withoutPhrase(best) != null -> settle()
                    error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> again()
                    (error == SERVER_DISCONNECTED || error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY || error == SpeechRecognizer.ERROR_CLIENT) && drops < 3 -> { drops++; later(from) }
                    else -> finish(Outcome.Unavailable(error) { copy() })
                }
            }
            override fun onReadyForSpeech(params: Bundle?) { if (mine()) drops = 0 }
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        Thread({ feed(writer, from, mine) }, "MurmurVoiceCommand").start()
        try {
            created.startListening(VoiceHints.request(context, false)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, reader)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, WakeDetector.RATE))
        } catch (_: Exception) { finish(Outcome.Unavailable(5) { copy() }) }
    }

    /** Closes this session and opens the next once the service has let go; the frames wait meanwhile. */
    private fun later(from: Int) {
        val ended = ++session
        synchronized(lock) { lock.notifyAll() }
        release()
        main.postDelayed({ if (session == ended && !finished) open(from) }, REOPEN_MS)
    }

    private fun copy() = synchronized(lock) { frames.toList() }

    private fun feed(writer: ParcelFileDescriptor, from: Int, mine: Int) {
        var next = from
        // A recognizer that went away breaks the pipe; its own error already says what happened.
        runCatching {
            ParcelFileDescriptor.AutoCloseOutputStream(writer).use { stream ->
                while (true) {
                    val frame = synchronized(lock) {
                        while (next >= frames.size && mine == session && !finished && !closing) lock.wait(500)
                        if (mine != session || finished || closing) null else frames[next++]
                    } ?: break
                    val bytes = ByteBuffer.allocate(frame.size * 2).order(ByteOrder.LITTLE_ENDIAN)
                    frame.forEach { bytes.putShort(it) }
                    stream.write(bytes.array())
                }
            }
        }
    }

    companion object {
        private const val LIMIT_MS = 14_000L
        /** How long the last words may take once the voice ended. */
        private const val ANSWER_MS = 1_500L
        private const val REOPEN_MS = 250L
        private const val SERVER_DISCONNECTED = 11
        /** Frames shared by two sessions in a row, so a word that starts in between is whole. */
        private const val OVERLAP = 3
        private val google = setOf("com.google.android.tts", "com.google.android.googlequicksearchbox")

        /** Android 13+ with Google's recognizer, the one known to take the app's own audio. */
        fun supported(context: Context): Boolean = Build.VERSION.SDK_INT >= 33 && runCatching {
            val service = Settings.Secure.getString(context.contentResolver, "voice_recognition_service")
            ComponentName.unflattenFromString(service)?.packageName in google
        }.getOrDefault(false) && SpeechRecognizer.isRecognitionAvailable(context) && !VoiceHints.preferOnDevice(context)
    }
}
