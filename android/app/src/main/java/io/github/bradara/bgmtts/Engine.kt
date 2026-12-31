package io.github.bradara.bgmtts

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.Context
import android.os.SystemClock
import android.system.Os
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.nio.ByteBuffer
import java.nio.FloatBuffer
import java.nio.LongBuffer
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * bgmtts on Android: the text frontend (normalization, stress, G2P) runs as JavaScript in QuickJS ([Frontend]),
 * the three ONNX models run in onnxruntime-android (bgmtts2: text.fp16 + decoder.mix). The signal code below and in
 * [Dsp] is ported from core/engine.js (frames, deEss, applyGain, pauseFit, wsola) and must stay in step with it.
 */
class Engine private constructor(
    private val env: OrtEnvironment,
    private val textSess: OrtSession,
    private val decSess: OrtSession,
    private val stressSess: OrtSession,
    private val voices: List<String>,
    val loadMillis: Long,
) : Closeable {
    private lateinit var frontend: Frontend
    private var spaceId = -1L
    private var punctIds = emptySet<Long>()

    data class Block(val voice: String, val text: String)
    class Sentence(val text: String, val ids: LongArray)

    /** Text -> blocks of ~300 characters with their voice (sanitized, abbreviations written out). */
    fun blocks(text: String, voice: String): List<Block> {
        val a = JSONArray(frontend.call("blocks", text, voice, false))
        return List(a.length()) { a.getJSONObject(it).let { o -> Block(o.getString("voice"), o.getString("text")) } }
    }

    /** One block -> stressed sentences with their symbol ids; firstMax > 0 cuts the first one at a comma. */
    fun sentences(block: String, stress: Boolean = true, firstMax: Int = 0): List<Sentence> {
        val a = JSONArray(frontend.call("sentences", block, stress, firstMax))
        return List(a.length()) {
            val o = a.getJSONObject(it)
            val ids = o.getJSONArray("ids")
            Sentence(o.getString("text"), LongArray(ids.length()) { i -> ids.getLong(i) })
        }
    }

    /** One sentence -> float PCM at 24 kHz, trimmed, with the pause for its end mark. */
    fun synth(s: Sentence, voice: String, speed: Float): FloatArray {
        val sp = if (speed.isFinite() && speed > 0f) speed else 1f
        return if (sp > STRETCH_ABOVE) wsola(synthAt(s, voice, 1f), sp) else synthAt(s, voice, sp)
    }

    private fun synthAt(s: Sentence, voice: String, speed: Float): FloatArray {
        val ids = s.ids
        val n = ids.size
        val vi = max(0, voices.indexOf(voice)).toLong()
        OnnxTensor.createTensor(env, LongBuffer.wrap(ids), longArrayOf(1, n.toLong())).use { tokens ->
            OnnxTensor.createTensor(env, LongBuffer.wrap(longArrayOf(vi)), longArrayOf(1)).use { v ->
                textSess.run(mapOf("tokens" to tokens, "voice" to v)).use { r1 ->
                    val durT = r1.get("dur").get() as OnnxTensor
                    val dur = FloatArray(n).also { durT.floatBuffer.get(it) }
                    val d = frames(ids, dur, speed)
                    val t = d.sum()
                    val aln = FloatArray(n * t)
                    var f = 0
                    for (i in 0 until n) repeat(d[i]) { aln[i * t + f++] = 1f }
                    OnnxTensor.createTensor(env, FloatBuffer.wrap(aln), longArrayOf(1, n.toLong(), t.toLong())).use { alnT ->
                        val inputs = mapOf(
                            "h" to r1.get("h").get() as OnnxTensor,
                            "t_en" to r1.get("t_en").get() as OnnxTensor,
                            "aln" to alnT, "voice" to v,
                        )
                        decSess.run(inputs).use { r2 ->
                            val wb = (r2.get("wav").get() as OnnxTensor).floatBuffer
                            val raw = FloatArray(wb.remaining()).also { wb.get(it) }
                            // as core/engine.js: de-esser, gain per voice, the decoder's last 50 samples dropped
                            val w = Dsp.applyGain(Dsp.deEss(raw), vi.toInt())
                            return pauseFit(w.copyOf(max(0, w.size - 50)), s.text, speed)
                        }
                    }
                }
            }
        }
    }

    /** Stress model, called from JavaScript with the features of one sentence; returns [[vowel, conf], ...]. */
    private fun stressRun(json: String): String {
        val f = JSONObject(json)
        val ids = longs(f.getJSONArray("ids"))
        val tokWord = longs(f.getJSONArray("tok_word"))
        val nw = f.getInt("Nw")
        val l = f.getInt("L")
        val vn = f.getInt("V")
        val chars = longs2(f.getJSONArray("chars"))
        val vpos = longs2(f.getJSONArray("vpos"))
        val vmaskL = longs2(f.getJSONArray("vmask"))
        val capA = f.getJSONArray("cap")
        val cap = FloatArray(capA.length()) { capA.getDouble(it).toFloat() }
        val t = ids.size.toLong()
        val tensors = ArrayList<OnnxTensor>()
        fun i64(a: LongArray, vararg shape: Long) =
            OnnxTensor.createTensor(env, LongBuffer.wrap(a), shape).also { tensors += it }
        try {
            val vmask = ByteBuffer.allocateDirect(vmaskL.size).apply { vmaskL.forEach { put(if (it != 0L) 1 else 0) }; rewind() }
            val inputs = mapOf(
                "ids" to i64(ids, 1, t),
                "att" to i64(LongArray(ids.size) { 1 }, 1, t),
                "tok_word" to i64(tokWord, 1, t),
                "chars" to i64(chars, nw.toLong(), l.toLong()),
                "vpos" to i64(vpos, nw.toLong(), vn.toLong()),
                "vmask" to OnnxTensor.createTensor(env, vmask, longArrayOf(nw.toLong(), vn.toLong()),
                    ai.onnxruntime.OnnxJavaType.BOOL).also { tensors += it },
                "cap" to OnnxTensor.createTensor(env, FloatBuffer.wrap(cap), longArrayOf(nw.toLong())).also { tensors += it },
            )
            stressSess.run(inputs).use { r ->
                val lb = (r.get("logits").get() as OnnxTensor).floatBuffer
                val lg = FloatArray(lb.remaining()).also { lb.get(it) }
                val out = JSONArray()
                for (w in 0 until nw) {
                    var m = Float.NEGATIVE_INFINITY
                    var k = 0
                    for (v in 0 until vn) if (lg[w * vn + v] > m) { m = lg[w * vn + v]; k = v }
                    var z = 0.0
                    for (v in 0 until vn) z += kotlin.math.exp((lg[w * vn + v] - m).toDouble())
                    out.put(JSONArray().put(k).put(1.0 / z))
                }
                return out.toString()
            }
        } finally {
            tensors.forEach { it.close() }
        }
    }

    /** Frames (25 ms) per token, as frames() in core/engine.js. */
    private fun frames(ids: LongArray, dur: FloatArray, speed: Float): IntArray {
        val n = ids.size
        val d = IntArray(n)
        var cum = 0.0
        var prev = 0L
        for (i in 0 until n) {
            cum += dur[i].toDouble() / speed.toDouble()
            val fl = floor(cum).toLong()
            val fr = cum - fl
            val r = if (fr > 0.5) fl + 1 else if (fr < 0.5) fl else if (fl % 2 == 0L) fl else fl + 1
            d[i] = max(1L, r - prev).toInt()
            prev = r
        }
        d[0] = min(d[0], 4)
        for (i in 1 until n) {
            if (ids[i] == spaceId && ids[i - 1] !in punctIds && (i + 1 >= n || ids[i + 1] !in punctIds)) d[i] = min(d[i], 1)
        }
        return d
    }

    override fun close() {
        frontend.close()
        textSess.close(); decSess.close(); stressSess.close()
    }

    companion object {
        const val TAG = "bgmtts"
        const val SAMPLE_RATE = 24000
        const val STRETCH_ABOVE = 1.2f

        fun load(context: Context): Engine {
            val t0 = SystemClock.elapsedRealtime()
            Diag.log("engine: loading")
            val am = context.assets
            fun bytes(name: String) = am.open(name).use { it.readBytes() }
            fun text(name: String) = String(bytes(name), Charsets.UTF_8)

            // before onnxruntime is loaded: no telemetry (the manifest also removes its provider and network access)
            Os.setenv("ORT_DISABLE_TELEMETRY", "1", true)
            val env = OrtEnvironment.getEnvironment()
            val opts = OrtSession.SessionOptions().apply {
                setIntraOpNumThreads(min(4, Runtime.getRuntime().availableProcessors()))
                setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
            }
            val textSess = env.createSession(bytes("text.fp16.onnx"), opts)
            val decSess = env.createSession(bytes("decoder.mix.onnx"), opts)
            val stressSess = env.createSession(bytes("stress_small.onnx"), opts)
            val vj = JSONArray(text("voices.json"))
            val voices = List(vj.length()) { vj.getString(it) }
            val tModels = SystemClock.elapsedRealtime() - t0

            Diag.log("engine: models in $tModels ms, starting QuickJS")
            lateinit var engine: Engine
            val frontend = Frontend(text("frontend.js")) { json -> engine.stressRun(json) }
            frontend.init(
                mapOf(
                    "numStress" to text("num_stress.json"), "vocab" to text("vocab.txt"),
                    "acronyms" to text("acronyms.json"), "en" to text("en_bg.tsv"), "symbols" to text("symbols.json"),
                ),
            )
            val ms = SystemClock.elapsedRealtime() - t0
            engine = Engine(env, textSess, decSess, stressSess, voices, ms)
            engine.frontend = frontend
            val si = JSONObject(frontend.call("symInfo"))
            engine.spaceId = si.getLong("space")
            engine.punctIds = longs(si.getJSONArray("punct")).toSet()
            Diag.log("engine ready in $ms ms (models $tModels ms, frontend ${ms - tModels} ms)")
            return engine
        }

        private fun longs(a: JSONArray) = LongArray(a.length()) { a.getLong(it) }
        private fun longs2(a: JSONArray): LongArray {
            val rows = (0 until a.length()).map { a.getJSONArray(it) }
            val out = LongArray(rows.sumOf { it.length() })
            var k = 0
            for (r in rows) for (i in 0 until r.length()) out[k++] = r.getLong(i)
            return out
        }

        private val END_PAUSE = mapOf('.' to 0.65, '?' to 0.8, '!' to 0.8, '…' to 1.05, ',' to 0.25, ';' to 0.35, ':' to 0.35)

        /** Trim the model's silence (keep 60 ms) and add a pause by the end mark, as pauseFit() in core/engine.js. */
        fun pauseFit(w: FloatArray, sentence: String, speed: Float): FloatArray {
            val b = 240
            val nb = w.size / b
            if (nb < 3) return w.copyOf()
            var peak = 0f
            for (x in w) peak = max(peak, abs(x))
            // float32 like the Float32Array in engine.js
            val rms = FloatArray(nb) { k ->
                var e = 0.0
                for (i in k * b until k * b + b) e += w[i].toDouble() * w[i]
                sqrt(e / b).toFloat()
            }
            fun sq(x: Float) = x.toDouble() * x
            fun loud(k: Int) = sqrt(((if (k > 0) sq(rms[k - 1]) else 0.0) / 2 + sq(rms[k]) +
                (if (k < nb - 1) sq(rms[k + 1]) else 0.0) / 2) / 2) > 0.01 * peak
            var first = 0
            while (first < nb && !loud(first)) first++
            if (first >= nb) return w.copyOf()
            var last = nb - 1
            while (last > first && !loud(last)) last--
            val a = max(0, first * b - 1440)
            val z = min(w.size, (last + 1) * b + 1440)
            val mark = sentence.trimEnd { it == '"' || it == '»' || it == '“' || it == '”' || it == '\'' || it.isWhitespace() }
                .lastOrNull()
            val pad = (SAMPLE_RATE * (END_PAUSE[mark] ?: 0.65) / speed).roundToInt()
            val out = FloatArray(z - a + pad)
            System.arraycopy(w, a, out, 0, z - a)
            return out
        }

        /** Time-stretch with the pitch kept (WSOLA), as wsola() in core/engine.js. */
        fun wsola(x: FloatArray, rate: Float, win: Int = 720, tol: Int = 240): FloatArray {
            val nOut = (x.size / rate).toInt()
            if (rate == 1f) return x
            if (nOut == 0) return FloatArray(0)
            val hop = win shr 1
            val w = FloatArray(win) { (0.5 - 0.5 * cos(2 * Math.PI * it / win)).toFloat() }
            val xp = FloatArray(tol + x.size + win + tol + (hop * rate).toInt() + 1)
            System.arraycopy(x, 0, xp, tol, x.size)
            val out = FloatArray(nOut + win)
            var prev = tol
            var k = 0
            while (k * hop < nOut) {
                val target = tol + floor(k * hop * rate.toDouble() + 0.5).toInt()
                var best = target
                if (k > 0) {
                    val lo = max(0, target - tol)
                    val hi = target + tol
                    var bc = Double.NEGATIVE_INFINITY
                    for (s in lo..hi) {
                        var c = 0.0
                        for (j in 0 until win) c += xp[s + j].toDouble() * xp[prev + hop + j]
                        if (c > bc) { bc = c; best = s }
                    }
                }
                for (j in 0 until win) out[k * hop + j] += xp[best + j] * w[j]
                prev = best
                k++
            }
            return out.copyOf(nOut)
        }
    }
}
