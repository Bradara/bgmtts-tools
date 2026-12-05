package io.github.bradara.bgmtts

import android.content.Context
import android.media.AudioFormat
import android.os.SystemClock
import android.speech.tts.SynthesisCallback
import android.speech.tts.SynthesisRequest
import android.speech.tts.TextToSpeech
import android.speech.tts.TextToSpeechService
import android.speech.tts.Voice
import android.util.Log
import java.util.Locale
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.Future

/** The engine is loaded once per process, in the background, and shared by the service and the test screen. */
object EngineHolder {
    private val loader = Executors.newSingleThreadExecutor { Thread(it, "bgmtts-load") }
    private var future: Future<Engine>? = null

    /** Last utterance: "first sound after … ms, … s of audio in … s". */
    @Volatile var lastStats = ""

    /** The last load or synthesis error with its causes (shown on the test screen; there may be no adb). */
    @Volatile var lastError = ""

    fun report(what: String, e: Throwable) {
        Diag.log(what, e)
        val sb = StringBuilder(what)
        var c: Throwable? = e
        while (c != null) {
            sb.append('\n').append(c.javaClass.simpleName).append(": ").append(c.message)
            c.stackTrace.take(4).forEach { sb.append("\n  at ").append(it) }
            c = c.cause.takeIf { it !== c }
        }
        lastError = sb.toString()
    }

    /** Loading, ready or failed (for the test screen). */
    val state: String @Synchronized get() {
        val f = future ?: return if (lastError.isEmpty()) "idle" else "failed"
        if (!f.isDone) return "loading"
        return try { f.get(); "ready" } catch (_: Exception) { "failed" }
    }

    @Synchronized
    fun preload(context: Context): Future<Engine> {
        val app = context.applicationContext
        Diag.init(app)
        return future ?: loader.submit<Engine> { Engine.load(app) }.also { future = it }
    }

    /** Waits for the engine; a failed load is retried on the next call. */
    fun get(context: Context): Engine = try {
        preload(context).get()
    } catch (e: ExecutionException) {
        synchronized(this) { future = null }
        val cause = e.cause ?: e
        report("Двигателят не се зареди", cause)
        throw cause
    }

    val isReady: Boolean @Synchronized get() = future?.let { it.isDone && !it.isCancelled } == true
}

/** Voices offered to Android (bgmtts2): Симона, Симеон, Симона 2, Симеон 2, Симона 3. */
object Voices {
    const val SIMONA = "bg-BG-x-simona-local"
    const val SIMEON = "bg-BG-x-simeon-local"
    const val SIMONA2 = "bg-BG-x-simona2-local"
    const val SIMEON2 = "bg-BG-x-simeon2-local"
    const val SIMONA3 = "bg-BG-x-simona3-local"
    val locale: Locale = Locale.forLanguageTag("bg-BG")

    /** Android voice name -> engine voice (voices.json); the order is the one shown on the test screen. */
    val all = linkedMapOf(SIMONA to "woman", SIMEON to "man", SIMONA2 to "woman2", SIMEON2 to "man2", SIMONA3 to "woman3")

    /** Android voice name -> engine voice; unknown -> "woman". */
    fun engineVoice(name: String?) = all[name] ?: "woman"
}

class BgmTtsService : TextToSpeechService() {
    @Volatile private var stopped = false
    private val synthThread = Executors.newSingleThreadExecutor { Thread(it, "bgmtts-synth") }

    override fun onCreate() {
        super.onCreate()
        EngineHolder.preload(this)
    }

    override fun onIsLanguageAvailable(lang: String?, country: String?, variant: String?): Int {
        val l = lang?.lowercase()
        if (l != "bul" && l != "bg") {
            Diag.log("language not supported: $lang-$country")
            return TextToSpeech.LANG_NOT_SUPPORTED
        }
        val c = country?.uppercase()
        return if (c.isNullOrEmpty()) TextToSpeech.LANG_AVAILABLE
        else if (c == "BGR" || c == "BG") TextToSpeech.LANG_COUNTRY_AVAILABLE
        else TextToSpeech.LANG_AVAILABLE
    }

    override fun onGetLanguage(): Array<String> = arrayOf("bul", "BGR", "")

    override fun onLoadLanguage(lang: String?, country: String?, variant: String?): Int =
        onIsLanguageAvailable(lang, country, variant)

    override fun onGetVoices(): List<Voice> = Voices.all.keys.map {
        Voice(it, Voices.locale, Voice.QUALITY_HIGH, Voice.LATENCY_NORMAL, false, emptySet())
    }

    override fun onIsValidVoiceName(voiceName: String?): Int =
        if (voiceName in Voices.all) TextToSpeech.SUCCESS else TextToSpeech.ERROR

    override fun onLoadVoice(voiceName: String?): Int = onIsValidVoiceName(voiceName)

    override fun onGetDefaultVoiceNameFor(lang: String?, country: String?, variant: String?): String? =
        if (onIsLanguageAvailable(lang, country, variant) >= 0) Voices.SIMONA else null

    override fun onStop() {
        stopped = true
        Diag.log("onStop")
    }

    override fun onDestroy() {
        Diag.log("service destroyed")
        synthThread.shutdown()
        super.onDestroy()
    }

    override fun onSynthesizeText(request: SynthesisRequest, callback: SynthesisCallback) {
        stopped = false
        val text = request.charSequenceText?.toString().orEmpty()
        Diag.log("request: ${text.length} chars, lang=${request.language}-${request.country} voice=${request.voiceName} " +
            "rate=${request.speechRate} uid=${request.callerUid} \"${text.take(40).replace('\n', ' ')}\"")
        val voice = Voices.engineVoice(request.voiceName)
        // 100 = normal rate; the model is good from 0.5 to ~2, WSOLA above 1.2
        val speed = (request.speechRate / 100f).coerceIn(0.3f, 4f)
        val t0 = SystemClock.elapsedRealtime()

        val engine = try {
            EngineHolder.get(this)
        } catch (e: Throwable) {
            callback.error(TextToSpeech.ERROR_SERVICE)
            return
        }
        val started = callback.start(Engine.SAMPLE_RATE, AudioFormat.ENCODING_PCM_16BIT, 1)
        if (started != TextToSpeech.SUCCESS) {
            Diag.log("callback.start() = $started (stopped=$stopped): no audio for this request")
            return
        }

        var firstSound = -1L
        var samples = 0L
        var failed = 0
        var end = "done"
        // sentences are made lazily; the first one of the request is cut at a comma for an earlier first sound
        val items = sequence {
            var first = true
            for (block in engine.blocks(text, voice)) {
                for (s in engine.sentences(block.text, firstMax = if (first) FIRST_MAX else 0)) yield(block.voice to s)
                first = false
            }
        }.iterator()
        // the next sentence is synthesized while the current one plays: audioAvailable() blocks until playback catches up
        fun ahead(): Future<Pair<Engine.Sentence, FloatArray?>>? {
            if (stopped || !items.hasNext()) return null
            val (v, s) = items.next()
            return synthThread.submit<Pair<Engine.Sentence, FloatArray?>> {
                // a sentence the model fails on is skipped, as in core/engine.js; the rest is still read
                s to try { engine.synth(s, v, speed) } catch (e: Exception) {
                    EngineHolder.report("Изречението е пропуснато: ${s.text.take(60)}", e); null
                }
            }
        }
        var next: Future<Pair<Engine.Sentence, FloatArray?>>? = null
        try {
            next = ahead()
            while (next != null) {
                val (_, pcm) = next.get()
                if (stopped) { end = "stopped"; next = null; break }
                next = ahead()
                if (pcm == null) { failed++; continue }
                if (firstSound < 0) firstSound = SystemClock.elapsedRealtime() - t0
                samples += pcm.size
                val w = write(callback, pcm)
                if (w != TextToSpeech.SUCCESS) { end = "audioAvailable() = $w"; break }
            }
            next?.cancel(false)
            if (stopped && end == "done") end = "stopped"
        } catch (e: Throwable) {
            next?.cancel(false)
            EngineHolder.report("Грешка при синтеза", e)
            callback.error(TextToSpeech.ERROR_SYNTHESIS)
            return
        }
        if (samples == 0L && end == "done") {
            Diag.log("no audio: the text gave no sentences ($failed failed)")
            if (failed > 0) { callback.error(TextToSpeech.ERROR_SYNTHESIS); return }
        }
        val total = SystemClock.elapsedRealtime() - t0
        val audio = samples.toDouble() / Engine.SAMPLE_RATE
        EngineHolder.lastStats = "първи звук след $firstSound ms; %.1f s звук за %.1f s (%.1f× реално време)"
            .format(audio, total / 1000.0, if (total > 0) audio * 1000 / total else 0.0)
        Diag.log("$end: ${EngineHolder.lastStats}")
        callback.done() // after onStop() the framework already knows the request was stopped
    }

    private companion object {
        /** The first sentence of a request longer than this is cut at a comma (as the desktop client). */
        const val FIRST_MAX = 60
    }

    /** Float PCM -> 16-bit little endian in pieces the callback accepts; SUCCESS or the failing return code. */
    private fun write(callback: SynthesisCallback, pcm: FloatArray): Int {
        val bytes = ByteArray(pcm.size * 2)
        for (i in pcm.indices) {
            val s = pcm[i].coerceIn(-1f, 1f)
            val v = if (s < 0) (s * 0x8000).toInt() else (s * 0x7fff).toInt()
            bytes[2 * i] = v.toByte()
            bytes[2 * i + 1] = (v shr 8).toByte()
        }
        val max = callback.maxBufferSize
        var off = 0
        while (off < bytes.size) {
            if (stopped) return TextToSpeech.STOPPED
            val n = minOf(max, bytes.size - off)
            val r = callback.audioAvailable(bytes, off, n)
            if (r != TextToSpeech.SUCCESS) return r
            off += n
        }
        return TextToSpeech.SUCCESS
    }
}
