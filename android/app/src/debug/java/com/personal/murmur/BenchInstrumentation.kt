package com.personal.murmur

import android.app.Activity
import android.app.Instrumentation
import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Voice measurements without opening MURMUR, touching the microphone or making a sound. Installed
 * beside the owner's app (-PtestSuffix=.bench), theirs keeps playing:
 *   adb shell am instrument -w -e step command com.personal.murmur.bench/com.personal.murmur.BenchInstrumentation
 */
class BenchInstrumentation : Instrumentation() {
    private var step: String? = null
    override fun onCreate(arguments: Bundle?) { super.onCreate(arguments); step = arguments?.getString("step"); start() }

    override fun onStart() {
        val context = targetContext
        val out = StringBuilder()
        try {
            if (!WakeWordModel.available(context)) WakeWordModel.download(context)
            if (step == "command") command(context, out)
            else if (step == "whole") whole(context, out)
            else { WakeBenchReceiver().work(context, step); out.append(File(context.filesDir, "bench/result.txt").takeIf { it.exists() }?.readText().orEmpty()) }
        } catch (e: Throwable) { out.append(e.stackTraceToString()) }
        finish(Activity.RESULT_OK, Bundle().apply { putString("stream", "\n$out\n") })
    }

    private fun speak(context: Context, texts: List<String>): List<ShortArray> {
        val ready = CountDownLatch(1)
        val tts = TextToSpeech(context, { ready.countDown() }, "com.google.android.tts")
        ready.await(10, TimeUnit.SECONDS)
        tts.language = Locale("es", "MX")
        return texts.mapIndexed { i, text ->
            val done = CountDownLatch(1)
            tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(id: String?) {}
                override fun onDone(id: String?) { done.countDown() }
                @Deprecated("old") override fun onError(id: String?) { done.countDown() }
            })
            val file = File(context.cacheDir, "cmd$i.wav")
            tts.synthesizeToFile(text, null, file, "c$i"); done.await(15, TimeUnit.SECONDS)
            WakeBenchReceiver().read(file).let { d -> ShortArray(d.size) { d[it].toInt().coerceIn(-32768, 32767).toShort() } }
        }.also { tts.shutdown() }
    }

    /** The real thing at real speed: detector, beep moment and request, fed with recordings. */
    private fun whole(context: Context, out: StringBuilder) {
        out.append("audio propio admitido: ${WakeCommand.supported(context)}\n")
        val phrase = "Ok murmur"
        val asks = listOf("pon algo de Caifanes", "siguiente", "pausa la música", "pon Chop Suey de System of a Down", "sube el volumen")
        val joined = speak(context, asks.map { "$phrase, $it" })
        val alone = speak(context, listOf(phrase) + asks)
        val model = org.vosk.Model(WakeWordModel.directory(context).absolutePath)
        val main = Handler(Looper.getMainLooper())
        fun end(s: ShortArray) = s.indexOfLast { kotlin.math.abs(it.toInt()) > 600 }
        val phraseEnd = end(alone[0])
        for ((i, ask) in asks.withIndex()) for (gap in listOf(-1, 700, 2_500)) {
            val lead = ShortArray(16_000)
            val audio: ShortArray; val phraseAt: Int; val askEnd: Int
            if (gap < 0) { audio = lead + joined[i]; phraseAt = lead.size + phraseEnd; askEnd = lead.size + end(joined[i]) }
            else {
                val first = lead + alone[0].copyOf(phraseEnd + 1) + ShortArray(gap * 16)
                audio = first + alone[i + 1]; phraseAt = lead.size + phraseEnd; askEnd = first.size + end(alone[i + 1])
            }
            val random = java.util.Random(i.toLong())
            val all = (audio + ShortArray(16_000 * 8)).let { a -> ShortArray(a.size) { (a[it] * 0.5 + random.nextGaussian() * 40).toInt().toShort() } }
            var wokeAt = -1L; var answerAt = -1L; var answer = "(sin respuesta)"
            val done = CountDownLatch(1)
            var command: WakeCommand? = null
            val detector = WakeDetector(model) { recent, _ -> WakeCheck.passes(model, recent) }
            val started = SystemClock.elapsedRealtime()
            fun at() = SystemClock.elapsedRealtime() - started
            var offset = 0
            while (offset + WakeDetector.FRAME <= all.size && done.count > 0) {
                val due = (offset + WakeDetector.FRAME) / 16L - at(); if (due > 0) Thread.sleep(due)
                val frame = all.copyOfRange(offset, offset + WakeDetector.FRAME); offset += WakeDetector.FRAME
                val taking = command
                if (taking != null) { taking.push(detector.raised(frame, frame.size, false)); continue }
                if (detector.accept(frame, frame.size, false)) {
                    wokeAt = at()
                    command = WakeCommand(context, detector.sinceSpotted()) { outcome ->
                        answerAt = at()
                        answer = when (outcome) { is WakeCommand.Outcome.Heard -> outcome.text.replace("\n", " | "); is WakeCommand.Outcome.Unavailable -> "no disponible ${outcome.error}"; else -> "nada" }
                        done.countDown()
                    }.also { main.post { it.start() } }
                }
            }
            main.post { command?.cancel() }
            detector.close()
            out.append("${if (gap < 0) "de corrido" else "pausa $gap"}: pitido ${if (wokeAt < 0) "NUNCA" else "${wokeAt - phraseAt / 16} ms"} tras la frase · orden ${if (answerAt < 0) "-" else "${answerAt - askEnd / 16} ms"} tras hablar · «$ask» → $answer\n")
        }
        model.close()
    }

    /** Does the phone's recognizer take the audio MURMUR hands it, and how soon does it answer? */
    private fun command(context: Context, out: StringBuilder) {
        val texts = listOf("pon algo de Caifanes", "siguiente", "pon Chop Suey de System of a Down", "murmur, pausa la música")
        val main = Handler(Looper.getMainLooper())
        for ((i, speech) in speak(context, texts).withIndex()) {
            val silence = ShortArray(if (i == 2) 24_000 else 1_600)
            val (reader, writer) = ParcelFileDescriptor.createPipe().let { it[0] to it[1] }
            val done = CountDownLatch(1)
            val started = SystemClock.elapsedRealtime()
            fun at() = SystemClock.elapsedRealtime() - started
            val spoken = (silence.size + speech.indexOfLast { kotlin.math.abs(it.toInt()) > 600 }) / 16
            out.append("«${texts[i]}» termina de hablar en $spoken ms\n")
            var recognizer: SpeechRecognizer? = null
            main.post {
                recognizer = SpeechRecognizer.createSpeechRecognizer(context).apply {
                    setRecognitionListener(object : RecognitionListener {
                        fun text(b: Bundle?) = b?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.joinToString(" | ")
                        override fun onReadyForSpeech(p: Bundle?) { out.append("  ${at()} listo\n") }
                        override fun onBeginningOfSpeech() { out.append("  ${at()} empieza\n") }
                        override fun onRmsChanged(v: Float) {}
                        override fun onBufferReceived(b: ByteArray?) {}
                        override fun onEndOfSpeech() { out.append("  ${at()} fin de voz\n") }
                        override fun onError(e: Int) { out.append("  ${at()} ERROR $e\n"); done.countDown() }
                        override fun onResults(r: Bundle?) { out.append("  ${at()} RESULTADO ${text(r)}\n"); done.countDown() }
                        override fun onPartialResults(r: Bundle?) { out.append("  ${at()} parcial ${text(r)}\n") }
                        override fun onEvent(t: Int, p: Bundle?) {}
                    })
                    startListening(VoiceHints.request(context, false).putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, reader)
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, android.media.AudioFormat.ENCODING_PCM_16BIT)
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, 16_000))
                }
            }
            val feeder = Thread {
                val audio = silence + speech + ShortArray(16_000 * 6)
                val random = java.util.Random(1)
                runCatching {
                    ParcelFileDescriptor.AutoCloseOutputStream(writer).use { stream ->
                        var offset = 0
                        while (offset + 1600 <= audio.size && done.count > 0) {
                            val bytes = ByteBuffer.allocate(3200).order(ByteOrder.LITTLE_ENDIAN)
                            for (k in offset until offset + 1600) bytes.putShort((audio[k] + random.nextInt(60) - 30).coerceIn(-32768, 32767).toShort())
                            stream.write(bytes.array()); offset += 1600
                            val due = offset / 16L - at(); if (due > 0) Thread.sleep(due)
                        }
                    }
                }.onFailure { out.append("  ${at()} tubería: $it\n") }
                out.append("  ${at()} fin del audio\n")
            }.apply { start() }
            if (!done.await(14, TimeUnit.SECONDS)) out.append("  sin respuesta en 14 s\n")
            feeder.join(1_000)
            main.post { recognizer?.destroy() }
            runCatching { reader.close() }
        }
    }
}
