package io.github.bradara.bgmtts

import android.app.Activity
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView

/** Test screen (also the engine's settings screen): speaks through Android's TextToSpeech with this engine. */
class MainActivity : Activity() {
    private var tts: TextToSpeech? = null
    private lateinit var status: TextView
    private lateinit var input: EditText
    private lateinit var voices: RadioGroup
    private lateinit var speedLabel: TextView
    private var speed = 100
    private val ui = Handler(Looper.getMainLooper())
    private var loadStart = SystemClock.elapsedRealtime()
    @Volatile private var directStop = false
    @Volatile private var ttsReady = false
    private var utterance = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Diag.init(this)
        EngineHolder.preload(this)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad, pad, pad) }

        col.addView(TextView(this).apply { text = getString(R.string.app_name); textSize = 22f })
        status = TextView(this).apply {
            text = getString(R.string.loading); setPadding(0, pad / 2, 0, pad / 2); setTextIsSelectable(true)
        }
        col.addView(status)

        input = EditText(this).apply {
            setText(R.string.sample_text)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            minLines = 4
            gravity = Gravity.TOP
        }
        col.addView(input)

        // five voices do not fit in one row on a phone: one per line
        voices = RadioGroup(this).apply { orientation = RadioGroup.VERTICAL }
        val names = mapOf(
            Voices.SIMONA to R.string.voice_simona, Voices.SIMEON to R.string.voice_simeon,
            Voices.SIMONA2 to R.string.voice_simona2, Voices.SIMEON2 to R.string.voice_simeon2,
            Voices.SIMONA3 to R.string.voice_simona3,
        )
        for (v in Voices.all.keys) voices.addView(RadioButton(this).apply {
            id = View.generateViewId(); text = getString(names.getValue(v)); tag = v; isChecked = v == Voices.SIMONA
        })
        col.addView(voices)

        speedLabel = TextView(this)
        col.addView(speedLabel)
        col.addView(SeekBar(this).apply {
            max = 250 - 50
            progress = speed - 50
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(s: SeekBar?, p: Int, fromUser: Boolean) { speed = p + 50; showSpeed() }
                override fun onStartTrackingTouch(s: SeekBar?) {}
                override fun onStopTrackingTouch(s: SeekBar?) {}
            })
        })
        showSpeed()

        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        row.addView(Button(this).apply { text = getString(R.string.speak); setOnClickListener { speak() } })
        row.addView(Button(this).apply { text = getString(R.string.stop); setOnClickListener { tts?.stop(); directStop = true } })
        col.addView(row)
        val row2 = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        row2.addView(Button(this).apply { text = getString(R.string.direct_test); setOnClickListener { directTest() } })
        row2.addView(Button(this).apply { text = getString(R.string.show_log); setOnClickListener { showLog() } })
        col.addView(row2)
        col.addView(Button(this).apply {
            text = getString(R.string.tts_settings)
            setOnClickListener { openTtsSettings() }
        })
        col.addView(TextView(this).apply { text = getString(R.string.about); setPadding(0, pad, 0, 0); textSize = 12f })

        val scroll = ScrollView(this).apply { addView(col); fitsSystemWindows = true }
        if (Build.VERSION.SDK_INT >= 30) {
            scroll.setOnApplyWindowInsetsListener { v, insets ->
                val b = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
                v.setPadding(b.left, b.top, b.right, b.bottom)
                WindowInsets.CONSUMED
            }
        }
        setContentView(scroll)

        tts = TextToSpeech(this, { code ->
            Diag.log("test screen: TTS connection = $code")
            ttsReady = code == TextToSpeech.SUCCESS
            if (!ttsReady) runOnUiThread { status.text = getString(R.string.tts_failed) }
        }, packageName)
        pollLoading()
        // adb shell am start -n io.github.bradara.bgmtts/.MainActivity --ez selftest true
        if (intent.getBooleanExtra("selftest", false)) directTest()
        tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String?) {}
            override fun onDone(id: String?) = runOnUiThread { status.text = readyText() + "\n" + EngineHolder.lastStats }
            @Deprecated("Deprecated in Java")
            override fun onError(id: String?) = onError(id, -1)
            override fun onError(id: String?, code: Int) = runOnUiThread {
                status.text = getString(R.string.speak_failed, code) + "\n" + EngineHolder.lastError
            }
        })
    }

    /** While the engine loads: elapsed seconds; then ready + whether it is the default engine, or the error. */
    private fun pollLoading() {
        when (EngineHolder.state) {
            "loading", "idle" -> {
                status.text = getString(R.string.loading_s, (SystemClock.elapsedRealtime() - loadStart) / 1000.0)
                ui.postDelayed({ pollLoading() }, 500)
            }
            "ready" -> status.text = readyText()
            else -> status.text = EngineHolder.lastError.ifEmpty { getString(R.string.load_failed) }
        }
    }

    /** Engine -> AudioTrack, without Android's TTS service: tells a problem of the engine from one of the service. */
    private fun directTest() {
        val text = input.text.toString()
        val voice = Voices.engineVoice(voices.findViewById<RadioButton>(voices.checkedRadioButtonId)?.tag as? String)
        val sp = speed / 100f
        directStop = false
        status.text = getString(R.string.direct_running)
        Thread {
            val log = StringBuilder()
            try {
                val t0 = SystemClock.elapsedRealtime()
                val engine = EngineHolder.get(this)
                log.append("двигател: ${SystemClock.elapsedRealtime() - t0} ms (зареждане ${engine.loadMillis} ms)\n")
                val track = AudioTrack.Builder()
                    .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                    .setAudioFormat(AudioFormat.Builder().setSampleRate(Engine.SAMPLE_RATE)
                        .setEncoding(AudioFormat.ENCODING_PCM_FLOAT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .setBufferSizeInBytes(Engine.SAMPLE_RATE * 4)
                    .build()
                track.play()
                var audio = 0L
                val t1 = SystemClock.elapsedRealtime()
                loop@ for (b in engine.blocks(text, voice)) {
                    val ts = SystemClock.elapsedRealtime()
                    val ss = engine.sentences(b.text)
                    log.append("ударения: ${SystemClock.elapsedRealtime() - ts} ms, ${ss.size} изр.\n")
                    for (s in ss) {
                        if (directStop) break@loop
                        val tv = SystemClock.elapsedRealtime()
                        val pcm = engine.synth(s, b.voice, sp)
                        log.append("глас: ${SystemClock.elapsedRealtime() - tv} ms за %.1f s — %s\n"
                            .format(pcm.size / 24000.0, s.text.take(40)))
                        runOnUiThread { status.text = log.toString() }
                        audio += pcm.size
                        track.write(pcm, 0, pcm.size, AudioTrack.WRITE_BLOCKING)
                    }
                }
                val total = SystemClock.elapsedRealtime() - t1
                track.stop(); track.release()
                log.append("общо %.1f s звук, синтез %.1f× реално време".format(audio / 24000.0, audio / 24.0 / maxOf(1, total)))
            } catch (e: Throwable) {
                EngineHolder.report("Пробата без услугата се провали", e)
                log.append(EngineHolder.lastError)
            }
            Diag.log("direct test: $log")
            runOnUiThread { status.text = log.toString() }
        }.start()
    }

    private fun readyText(): String {
        val default = Settings.Secure.getString(contentResolver, "tts_default_synth")
        val note = if (default == packageName) getString(R.string.is_default) else getString(R.string.not_default)
        return getString(R.string.ready) + " " + note
    }

    private fun showSpeed() { speedLabel.text = getString(R.string.speed, speed / 100f) }

    private fun speak() {
        val t = tts
        if (t == null || !ttsReady) {
            // speak() before onInit fails without a sound: say so instead
            status.text = getString(R.string.tts_connecting)
            Diag.log("test screen: speak pressed before the TTS connection was ready")
            return
        }
        val name = voices.findViewById<RadioButton>(voices.checkedRadioButtonId)?.tag as? String ?: Voices.SIMONA
        val v = t.voices?.firstOrNull { it.name == name }
        val setV = if (v != null) t.setVoice(v) else t.setLanguage(Voices.locale)
        t.setSpeechRate(speed / 100f)
        status.text = getString(if (EngineHolder.isReady) R.string.speaking else R.string.loading)
        val r = t.speak(input.text, TextToSpeech.QUEUE_FLUSH, null, "test-${++utterance}")
        Diag.log("test screen: speak() = $r (voice $name found=${v != null}, set=$setV)")
        if (r != TextToSpeech.SUCCESS) status.text = getString(R.string.speak_failed, r)
    }

    private fun showLog() {
        status.text = Diag.tail().ifEmpty { getString(R.string.log_empty) }
    }

    private fun openTtsSettings() {
        for (action in listOf("com.android.settings.TTS_SETTINGS", Settings.ACTION_ACCESSIBILITY_SETTINGS)) {
            try { startActivity(Intent(action)); return } catch (_: Exception) {}
        }
    }

    override fun onDestroy() {
        ui.removeCallbacksAndMessages(null)
        directStop = true
        tts?.shutdown()
        super.onDestroy()
    }
}

/** Android asks the engine which languages are installed: all of them are in the APK. */
class CheckVoiceDataActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setResult(TextToSpeech.Engine.CHECK_VOICE_DATA_PASS, Intent()
            .putStringArrayListExtra(TextToSpeech.Engine.EXTRA_AVAILABLE_VOICES, arrayListOf("bul-BGR"))
            .putStringArrayListExtra(TextToSpeech.Engine.EXTRA_UNAVAILABLE_VOICES, arrayListOf()))
        finish()
    }
}

/** The sentence Settings plays for "Listen to an example". */
class GetSampleTextActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setResult(TextToSpeech.LANG_AVAILABLE, Intent().putExtra("sampleText", getString(R.string.sample_short)))
        finish()
    }
}
