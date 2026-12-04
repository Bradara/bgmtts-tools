package io.github.bradara.bgmtts

import android.content.Context
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Log to logcat and to files/diag.log (some phones drop app logs; `adb shell run-as <pkg> cat files/diag.log`). */
object Diag {
    @Volatile private var file: File? = null
    private val fmt = SimpleDateFormat("HH:mm:ss.SSS", Locale.ROOT)

    /** The app's external files dir (readable with adb also in a release build:
     *  adb shell cat /sdcard/Android/data/io.github.bradara.bgmtts/files/diag.log), else the internal one. */
    fun init(context: Context) {
        if (file != null) return
        val app = context.applicationContext
        val dir = try { app.getExternalFilesDir(null) } catch (_: Exception) { null } ?: app.filesDir
        file = File(dir, "diag.log").also { if (it.length() > 256 * 1024) it.delete() }
    }

    /** The last [lines] lines of the log (shown on the test screen). */
    fun tail(lines: Int = 60): String = try {
        file?.readLines()?.takeLast(lines)?.joinToString("\n").orEmpty()
    } catch (_: Exception) { "" }

    @Synchronized
    fun log(msg: String, e: Throwable? = null) {
        if (e == null) Log.i(Engine.TAG, msg) else Log.e(Engine.TAG, msg, e)
        val f = file ?: return
        try {
            f.appendText("${fmt.format(Date())} [${Thread.currentThread().name}] $msg${e?.let { "\n" + Log.getStackTraceString(it) } ?: ""}\n")
        } catch (_: Exception) {}
    }
}
