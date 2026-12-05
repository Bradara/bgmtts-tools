package io.github.bradara.bgmtts

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sqrt
import kotlin.math.tan

/**
 * Sound processing after the decoder, ported from core/engine.js (deEss, applyGain); no Android classes, so the unit
 * test checks it on the JVM against numbers from engine.js. Float32Array -> FloatArray, JS numbers -> Double, in the
 * same places, so the results match to float precision.
 */
object Dsp {
    const val SAMPLE_RATE = 24000

    /** Volume per voice (upstream GAIN, dB) in the order of voices.json: about -19 LUFS each. */
    private val GAIN = doubleArrayOf(5.1, 2.5, -0.1, 2.0, -0.2).map { 10.0.pow(it / 20) }

    /** Volume of the voice, with the peak kept at most 0.97, as applyGain() in core/engine.js. */
    fun applyGain(w: FloatArray, vi: Int): FloatArray {
        val g = GAIN.getOrElse(vi) { 1.0 }
        var pk = 0.0
        for (x in w) pk = max(pk, abs(x * g))
        val sc = if (pk > 0.97) g * 0.97 / pk else g
        return FloatArray(w.size) { (w[it] * sc).toFloat() }
    }

    /**
     * De-esser, as deEss() in core/engine.js (upstream bgmtts2 0.3.0+): where the share of energy above [hz]
     * (zero-phase 2nd-order high-pass, run forward and back) is high, that band goes down by up to [db].
     */
    fun deEss(x: FloatArray, db: Double = 6.0, hz: Double = 4500.0, ratio: Double = 0.35): FloatArray {
        if (!(db > 0) || x.size < 64) return x
        val w = tan(PI * hz / SAMPLE_RATE)
        val q = sqrt(0.5)
        val n = 1 / (1 + w / q + w * w)
        val b0 = n
        val b1 = -2 * n
        val b2 = n
        val a1 = 2 * (w * w - 1) * n
        val a2 = (1 - w / q + w * w) * n
        fun bq(src: FloatArray, dst: FloatArray, rev: Boolean) {
            var x1 = 0.0; var x2 = 0.0; var y1 = 0.0; var y2 = 0.0
            val len = src.size
            for (k in 0 until len) {
                val i = if (rev) len - 1 - k else k
                val v = src[i].toDouble()
                val y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
                x2 = x1; x1 = v; y2 = y1; y1 = y
                dst[i] = y.toFloat()
            }
        }
        val hb = FloatArray(x.size)
        bq(x, hb, false)
        bq(hb, hb, true)
        val a = exp(-1 / (4.0 / 1e3 * SAMPLE_RATE)) // 4 ms smoothing, forward and back
        val eb = FloatArray(x.size) { hb[it] * hb[it] }
        var v = 0.0
        for (i in eb.indices) { v = a * v + (1 - a) * eb[i]; eb[i] = v.toFloat() }
        v = 0.0
        for (i in eb.indices.reversed()) { v = a * v + (1 - a) * eb[i]; eb[i] = v.toFloat() }
        val ex = DoubleArray(x.size) { x[it].toDouble() * x[it] }
        v = 0.0
        for (i in ex.indices) { v = a * v + (1 - a) * ex[i]; ex[i] = v }
        v = 0.0
        for (i in ex.indices.reversed()) { v = a * v + (1 - a) * ex[i]; ex[i] = v }
        val lo = ratio
        val hi = min(0.95, lo + 0.3)
        return FloatArray(x.size) { i ->
            val r = eb[i] / (ex[i] + 1e-9)
            val t = min(1.0, max(0.0, (r - lo) / (hi - lo)))
            (x[i] - (1 - 10.0.pow(-db * t * t * (3 - 2 * t) / 20)) * hb[i]).toFloat()
        }
    }
}
