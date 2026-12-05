import AVFAudio
import AudioToolbox
import CoreAudioKit
import Foundation

/// Entry point of the extension (NSExtensionPrincipalClass / factoryFunction in Info.plist).
public class AudioUnitFactory: NSObject, AUAudioUnitFactory {
    var audioUnit: AUAudioUnit?

    public func beginRequest(with context: NSExtensionContext) {}

    @objc public func createAudioUnit(with componentDescription: AudioComponentDescription) throws -> AUAudioUnit {
        let au = try BgmttsAudioUnit(componentDescription: componentDescription, options: [])
        audioUnit = au
        return au
    }
}

/// The speech synthesizer the system loads for the BGMTTS voices (Voices.list).
///
/// synthesizeSpeechRequest() starts the engine on its own thread and returns at once; the render block hands
/// the sentences out as they come and waits for the next one when it is ahead of the engine.
public class BgmttsAudioUnit: AVSpeechSynthesisProviderAudioUnit {
    private let format: AVAudioFormat
    private let outputBus: AUAudioUnitBus
    private var busses: AUAudioUnitBusArray!
    private let pcm = PcmQueue()
    private var job: Speaker.Job?

    public override init(componentDescription: AudioComponentDescription,
                         options: AudioComponentInstantiationOptions = []) throws {
        format = AVAudioFormat(standardFormatWithSampleRate: Double(Engine.sampleRate), channels: 1)!
        outputBus = try AUAudioUnitBus(format: format)
        outputBus.maximumChannelCount = 1 // mono only: other formats are refused
        try super.init(componentDescription: componentDescription, options: options)
        busses = AUAudioUnitBusArray(audioUnit: self, busType: .output, busses: [outputBus])
        let speaker = Speaker.shared
        if speaker.modelDir == nil {
            speaker.modelDir = Bundle(for: BgmttsAudioUnit.self).resourceURL?.appendingPathComponent("model")
        }
        speaker.preload()
        Log.unit.info("audio unit created")
    }

    public override var outputBusses: AUAudioUnitBusArray { busses }

    /// No input, one output channel (auval needs this; without it the unit claims to take any channel count).
    public override var channelCapabilities: [NSNumber]? { [0, 1] }

    public override var speechVoices: [AVSpeechSynthesisProviderVoice] {
        get { Voices.all }
        set {}
    }

    public override func synthesizeSpeechRequest(_ speechRequest: AVSpeechSynthesisProviderRequest) {
        job?.cancel()
        let job = Speaker.Job()
        self.job = job
        let ssml = speechRequest.ssmlRepresentation
        let parsed = Ssml.parse(ssml)
        let voice = Voices.engineVoice(speechRequest.voice.identifier)
        let speed = min(4, max(0.3, parsed.speed))
        Log.unit.info("request: voice=\(speechRequest.voice.identifier, privacy: .public) speed=\(speed) \(parsed.text.count) chars; ssml: \(ssml.prefix(300), privacy: .public)")
        pcm.start(job)
        Speaker.shared.speak(parsed.text, voice: voice, speed: speed, job: job,
                             onChunk: { [pcm] _, samples in pcm.push(samples, job: job) },
                             onDone: { [pcm] _, error in
                                 if let error { Log.unit.error("request failed: \(String(describing: error), privacy: .public)") }
                                 pcm.finish(job)
                             })
    }

    public override func cancelSpeechRequest() {
        Log.unit.info("cancel")
        job?.cancel()
        pcm.cancel()
    }

    public override var internalRenderBlock: AUInternalRenderBlock {
        let pcm = self.pcm
        return { actionFlags, _, frameCount, _, outputData, _, _ in
            let abl = UnsafeMutableAudioBufferListPointer(outputData)
            guard abl.count > 0, let p = abl[0].mData?.assumingMemoryBound(to: Float.self) else { return kAudio_ParamError }
            let n = Int(frameCount)
            let (got, ended) = pcm.pull(into: p, count: n)
            if got < n { (p + got).update(repeating: 0, count: n - got) }
            abl[0].mDataByteSize = UInt32(n * MemoryLayout<Float>.size)
            if ended { actionFlags.pointee = .offlineUnitRenderAction_Complete }
            return noErr
        }
    }
}

/// PCM between the engine thread (push) and the render block (pull).
final class PcmQueue {
    private let cond = NSCondition()
    private var job: Speaker.Job?
    private var chunks: [[Float]] = []
    private var offset = 0 // into chunks[0]
    private var buffered = 0 // samples not pulled yet
    private var finished = true
    private var pulls = 0

    /// The engine waits when this much audio is waiting to be played (memory stays small on long texts).
    private let maxBuffered = Engine.sampleRate * 20
    /// The render block waits at most this long for the next sentence, then gives up on the request.
    private let maxWait: TimeInterval = 15

    func start(_ job: Speaker.Job) {
        cond.lock()
        self.job = job
        chunks = []; offset = 0; buffered = 0; finished = false; pulls = 0
        cond.broadcast()
        cond.unlock()
    }

    func push(_ samples: [Float], job: Speaker.Job) {
        cond.lock()
        defer { cond.unlock() }
        while self.job === job && !job.cancelled && buffered > maxBuffered { cond.wait(until: Date() + 0.25) }
        guard self.job === job, !job.cancelled else { return }
        chunks.append(samples)
        buffered += samples.count
        cond.broadcast()
    }

    func finish(_ job: Speaker.Job) {
        cond.lock()
        if self.job === job { finished = true }
        cond.broadcast()
        cond.unlock()
    }

    func cancel() {
        cond.lock()
        chunks = []; offset = 0; buffered = 0; finished = true
        cond.broadcast()
        cond.unlock()
    }

    /// Copies up to `count` samples; ended = the request has no more audio.
    func pull(into p: UnsafeMutablePointer<Float>, count: Int) -> (Int, Bool) {
        cond.lock()
        defer { cond.unlock() }
        guard let job else { return (0, true) }
        pulls += 1
        let t0 = Date()
        while buffered == 0 && !finished && !job.cancelled {
            if Date().timeIntervalSince(t0) > maxWait {
                Log.unit.error("render: no audio for \(Int(self.maxWait)) s, giving up")
                finished = true
                break
            }
            cond.wait(until: Date() + 0.05)
        }
        if pulls == 1 {
            Log.unit.info("first render: \(count) frames, \(Int(Date().timeIntervalSince(job.started) * 1000)) ms after the request (waited \(Int(Date().timeIntervalSince(t0) * 1000)) ms), main thread: \(Thread.isMainThread)")
        }
        var got = 0
        while got < count, let c = chunks.first {
            let n = min(count - got, c.count - offset)
            c.withUnsafeBufferPointer { src in (p + got).update(from: src.baseAddress! + offset, count: n) }
            got += n
            offset += n
            buffered -= n
            if offset >= c.count { chunks.removeFirst(); offset = 0 }
        }
        if got > 0 { cond.broadcast() } // the engine may be waiting for room
        let ended = job.cancelled || (finished && buffered == 0)
        if ended {
            Log.unit.info("render: end after \(self.pulls) pulls\(job.cancelled ? " (cancelled)" : "", privacy: .public)")
            self.job = nil
        }
        return (got, ended)
    }
}
