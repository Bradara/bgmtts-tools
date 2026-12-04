package io.github.bradara.bgmtts

import android.util.Log
import com.whl.quickjs.android.QuickJSLoader
import com.whl.quickjs.wrapper.JSCallFunction
import com.whl.quickjs.wrapper.JSFunction
import com.whl.quickjs.wrapper.JSObject
import com.whl.quickjs.wrapper.QuickJSContext
import java.io.Closeable
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors

/**
 * The bundled text frontend (assets/frontend.js, built from android/js/frontend.js) in a QuickJS context.
 * QuickJS is single-threaded: the context lives on its own thread and every call is handed to it.
 * [stressRun] is exposed to JavaScript as globalThis.__stressRun(featsJson) -> predsJson ("" on failure).
 */
class Frontend(script: String, private val stressRun: (String) -> String) : Closeable {
    // QuickJS recurses in C (regexes, JSON): a large native stack instead of the default ~1 MB
    private val thread = Executors.newSingleThreadExecutor { Thread(null, it, "bgmtts-js", 32L shl 20) }
    private lateinit var ctx: QuickJSContext
    private lateinit var bgm: JSObject
    private val fns = HashMap<String, JSFunction>()

    init {
        onThread {
            synchronized(Frontend::class.java) {
                if (!loaded) { QuickJSLoader.init(); loaded = true }
            }
            ctx = QuickJSContext.create()
            ctx.setConsole(object : QuickJSContext.Console {
                override fun log(info: String?) { Log.d(TAG, info.orEmpty()) }
                override fun info(info: String?) { Log.i(TAG, info.orEmpty()) }
                override fun warn(info: String?) { Diag.log("js: " + info.orEmpty()) }
                override fun error(info: String?) { Log.e(TAG, info.orEmpty()) }
            })
            ctx.globalObject.setProperty("__stressRun", JSCallFunction { args ->
                try {
                    stressRun(args[0] as String)
                } catch (e: Exception) {
                    Diag.log("stress model failed", e)
                    ""
                }
            })
            Diag.log("QuickJS: evaluating frontend.js")
            ctx.evaluate(script, "frontend.js")
            bgm = ctx.globalObject.getJSObject("bgm")
        }
    }

    /** bgm.init({...}) with the data files as strings. */
    fun init(data: Map<String, String>) = onThread {
        val o = ctx.createNewJSObject()
        for ((k, v) in data) o.setProperty(k, v)
        fn("init").call(o)
        o.release()
    }

    /** bgm.<name>(...args) -> its string result. */
    fun call(name: String, vararg args: Any): String = onThread { fn(name).call(*args) as String }

    private fun fn(name: String) = fns.getOrPut(name) { bgm.getJSFunction(name) }

    private fun <T> onThread(block: () -> T): T = try {
        thread.submit<T> { block() }.get()
    } catch (e: ExecutionException) {
        throw e.cause ?: e
    }

    override fun close() {
        try {
            onThread {
                fns.values.forEach { it.release() }
                bgm.release()
                ctx.destroy()
            }
        } finally {
            thread.shutdown()
        }
    }

    private companion object {
        const val TAG = "bgmtts-js"
        var loaded = false
    }
}
