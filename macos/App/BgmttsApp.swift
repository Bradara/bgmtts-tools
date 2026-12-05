import AVFoundation
import SwiftUI

@main
struct BgmttsApp: App {
    var body: some Scene {
        WindowGroup("BGMTTS") {
            ContentView()
        }
        .windowResizability(.contentSize)
    }
}

/// The test screen: reads with the engine in this process ("Директно") or through the system voice that the
/// extension provides ("Чрез системата"), and shows whether the system has registered the extension.
final class TestModel: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    @Published var text = "Здравейте! Това е BGMTTS — български глас за macOS. " +
        "Днес е 4 декември 2026 г., а температурата навън е 12 °C. Д-р Иванов пристига в 14:30 ч."
    @Published var voice = Voices.simona
    @Published var speed = 1.0
    @Published var log: [String] = []
    @Published var systemVoices: [String] = []
    @Published var component = "?"

    private let audio = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let format = AVAudioFormat(standardFormatWithSampleRate: Double(Engine.sampleRate), channels: 1)!
    private var job: Speaker.Job?
    private let synth = AVSpeechSynthesizer()
    private var systemStart = Date()

    override init() {
        super.init()
        synth.delegate = self
        audio.attach(player)
        audio.connect(player, to: audio.mainMixerNode, format: format)
        // the models are in the extension's bundle, not copied into the app
        let dir = Bundle.main.builtInPlugInsURL?.appendingPathComponent("BgmttsVoice.appex/Contents/Resources/model")
        Speaker.shared.modelDir = dir
        add("модели: \(dir?.path ?? "?")")
        Speaker.shared.status { r in
            DispatchQueue.main.async {
                switch r {
                case .success(let ms): self.add("двигателят се зареди за \(ms) ms")
                case .failure(let e): self.add("ГРЕШКА при зареждане: \(e)")
                }
            }
        }
        refresh()
    }

    func add(_ s: String) {
        let t = DateFormatter.localizedString(from: Date(), dateStyle: .none, timeStyle: .medium)
        log.append("\(t)  \(s)")
        Log.app.info("\(s, privacy: .public)")
    }

    // MARK: in-process engine

    func speakDirect() {
        stop()
        do {
            if !audio.isRunning { try audio.start() }
        } catch {
            add("ГРЕШКА: AVAudioEngine: \(error)")
            return
        }
        player.play()
        let job = Speaker.Job()
        self.job = job
        let format = self.format, player = self.player
        Speaker.shared.speak(text, voice: Voices.engineVoice(voice), speed: Float(speed), job: job, onChunk: { _, pcm in
            guard !pcm.isEmpty, !job.cancelled,
                  let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count)) else { return }
            buf.frameLength = AVAudioFrameCount(pcm.count)
            pcm.withUnsafeBufferPointer { buf.floatChannelData![0].update(from: $0.baseAddress!, count: pcm.count) }
            player.scheduleBuffer(buf)
        }, onDone: { stats, error in
            DispatchQueue.main.async {
                if let error { self.add("ГРЕШКА: \(error)") } else { self.add("директно: \(stats.text)") }
            }
        })
    }

    // MARK: through the system (AVSpeechSynthesizer -> BgmttsVoice.appex)

    func speakSystem() {
        stop()
        guard let v = AVSpeechSynthesisVoice(identifier: voice) else {
            add("Системата не познава гласа \(voice). Провери „Регистрация“ по-долу; виж macos/README.md.")
            return
        }
        let u = AVSpeechUtterance(string: text)
        u.voice = v
        // 0.5 is the normal rate of AVSpeechUtterance; the extension gets the rate as <prosody rate> in SSML
        u.rate = Float(min(Double(AVSpeechUtteranceMaximumSpeechRate), Double(AVSpeechUtteranceDefaultSpeechRate) * speed))
        systemStart = Date()
        synth.speak(u)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        add("системата: започна след \(Int(Date().timeIntervalSince(systemStart) * 1000)) ms")
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        add(String(format: "системата: край след %.1f s", Date().timeIntervalSince(systemStart)))
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        add("системата: спряно")
    }

    func stop() {
        job?.cancel()
        job = nil
        player.stop()
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
    }

    // MARK: registration

    /// Asks the system to re-read the voices of the extension and shows what it knows now.
    func refresh() {
        AVSpeechSynthesisProviderVoice.updateSpeechVoices()
        let desc = AudioComponentDescription(componentType: fourCC("ausp"), componentSubType: fourCC("bgmt"),
                                             componentManufacturer: fourCC("Brdr"), componentFlags: 0, componentFlagsMask: 0)
        let found = AVAudioUnitComponentManager.shared().components(matching: desc)
        component = found.isEmpty ? "не е намерен" : found.map { "\($0.name) \($0.versionString)" }.joined(separator: ", ")
        systemVoices = AVSpeechSynthesisVoice.speechVoices()
            .filter { $0.language.hasPrefix("bg") }
            .map { "\($0.name) — \($0.identifier)" }
        add("AU компонент: \(component); български гласове: \(systemVoices.count)")
    }

    private func fourCC(_ s: String) -> FourCharCode { s.utf8.reduce(0) { ($0 << 8) | FourCharCode($1) } }
}

struct ContentView: View {
    @StateObject private var m = TestModel()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            TextEditor(text: $m.text)
                .font(.body)
                .frame(minHeight: 120)
                .border(Color.secondary.opacity(0.4))
            HStack {
                Picker("Глас", selection: $m.voice) {
                    ForEach(Voices.list, id: \.id) { v in
                        Text(v.name.replacingOccurrences(of: "BGMTTS ", with: "")).tag(v.id)
                    }
                }
                .pickerStyle(.segmented)
                .frame(width: 400)
                Text("Скорост \(m.speed, specifier: "%.2f")")
                    .monospacedDigit()
                Slider(value: $m.speed, in: 0.5...2.5, step: 0.05)
            }
            HStack {
                Button("Директно") { m.speakDirect() }
                    .keyboardShortcut(.return, modifiers: .command)
                Button("Чрез системата") { m.speakSystem() }
                Button("Стоп") { m.stop() }
                    .keyboardShortcut(".", modifiers: .command)
                Spacer()
                Button("Обнови гласовете") { m.refresh() }
            }
            GroupBox("Регистрация") {
                VStack(alignment: .leading, spacing: 4) {
                    Text("AU компонент (ausp/bgmt/Brdr): \(m.component)")
                    if m.systemVoices.isEmpty {
                        Text("Системата не показва български гласове от BGMTTS.").foregroundStyle(.secondary)
                    }
                    ForEach(m.systemVoices, id: \.self) { Text($0) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            }
            GroupBox("Дневник") {
                ScrollView {
                    Text(m.log.joined(separator: "\n"))
                        .font(.system(.caption, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .frame(height: 160)
            }
        }
        .padding()
        .frame(width: 640)
    }
}
