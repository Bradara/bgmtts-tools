package io.github.bradara.bgmtts

import org.junit.Assert.assertEquals
import org.junit.Test
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin

/** Dsp against core/engine.js: the reference numbers are deEss() + applyGain() of the same signal in Node. */
class DspTest {
    /** Sibilant-like 6 kHz parts (the de-esser acts) and 220 Hz parts (it does not), plus LCG noise. */
    private fun signal(): FloatArray {
        val n = 4800
        var s = 1L
        return FloatArray(n) { i ->
            s = (s * 16807L) % 2147483647L  // exact in JS doubles too
            val noise = (s / 2147483648.0 - 0.5) * 0.05
            val hf = 0.25 * sin(2 * PI * 6000 * i / 24000) + 0.05 * sin(2 * PI * 220 * i / 24000)
            ((if (i % 1200 < 600) hf else 0.3 * sin(2 * PI * 220 * i / 24000)) + noise).toFloat()
        }
    }

    private val idx = intArrayOf(0, 100, 777, 1234, 2400, 3599, 4799)

    private fun check(vi: Int, energy: Double, samples: DoubleArray) {
        val y = Dsp.applyGain(Dsp.deEss(signal()), vi)
        assertEquals(energy, y.sumOf { it.toDouble() * it }, 1e-4)
        idx.forEachIndexed { k, i -> assertEquals("voice $vi sample $i", samples[k], y[i].toDouble(), 1e-6) }
    }

    @Test fun woman() = check(0, 483.917286087,
        doubleArrayOf(0.0299091619, -0.0453985333, 0.374823302, 0.0969635993, 0.0242940020, -0.0358150564, -0.0107562002))

    @Test fun woman3() = check(4, 142.814116101,
        doubleArrayOf(0.0162481610, -0.0246627685, 0.203622892, 0.0526755080, 0.0131977247, -0.0194565412, -0.00584330922))

    @Test fun deEssChangesTheSibilants() {
        val x = signal()
        val d = Dsp.deEss(x)
        assertEquals(95.1704154, x.indices.sumOf { abs(d[it] - x[it]).toDouble() }, 1e-3)
    }

    @Test fun shortAndOffAreUntouched() {
        val x = FloatArray(63) { 0.5f }
        assert(Dsp.deEss(x) === x)
        val y = signal()
        assert(Dsp.deEss(y, db = 0.0) === y)
    }
}
