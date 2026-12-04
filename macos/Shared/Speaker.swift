import Foundation

/// One engine per process, on its own thread; text is read sentence by sentence and handed out as PCM.
/// Used by the audio unit (BgmttsVoice.appex) and by the test screen of the app.
final class Speaker {
    static let shared = Speaker()

    /// The first sentence of a request longer than this is cut at a comma (earlier first sound), as on Android.
    static let firstMax = 60

    /// Where the model files are; set before the first call.
    var modelDir: URL?

    private let worker = Worker(name: "bgmtts-engine")
    private var engine: Engine?

    /// A request that can be cancelled from any thread.
    final class Job {
        private let lock = NSLock()
        private var _cancelled = false
        let started = Date()

        var cancelled: Bool { lock.lock(); defer { lock.unlock() }; return _cancelled }
        func cancel() { lock.lock(); _cancelled = true; lock.unlock() }
    }

    struct Stats {
        var firstSoundMs = -1
        var audioSeconds = 0.0
        var totalSeconds = 0.0
        var failed = 0
        var text: String {
            String(format: "първи звук след %d ms; %.1f s звук за %.1f s (%.1f× реално време)%@",
                   firstSoundMs, audioSeconds, totalSeconds, totalSeconds > 0 ? audioSeconds / totalSeconds : 0,
                   failed > 0 ? "; пропуснати изречения: \(failed)" : "")
        }
    }

    /// Loads the engine in the background (the first request then starts sooner).
    func preload() {
        worker.async { _ = try? self.loaded() }
    }

    /// Load time of the engine, or the load error (for the test screen).
    func status(_ done: @escaping (Result<Int, Error>) -> Void) {
        worker.async { done(Result { try self.loaded().loadMillis }) }
    }

    private func loaded() throws -> Engine {
        if let engine { return engine }
        guard let dir = modelDir else { throw EngineError.missing("modelDir") }
        do {
            let e = try Engine.load(from: dir)
            engine = e
            return e
        } catch {
            Log.engine.error("load failed: \(String(describing: error), privacy: .public)")
            throw error
        }
    }

    /// Reads `text`; `onChunk` gets each sentence's PCM (24 kHz mono float) on the engine thread and may block
    /// (back-pressure). `onDone` comes last, with the error that stopped the request, if any.
    func speak(_ text: String, voice: String, speed: Float, job: Job,
               onChunk: @escaping (Engine.Sentence, [Float]) -> Void,
               onDone: @escaping (Stats, Error?) -> Void) {
        worker.async {
            var stats = Stats()
            var samples = 0
            func finish(_ error: Error?) {
                stats.audioSeconds = Double(samples) / Double(Engine.sampleRate)
                stats.totalSeconds = Date().timeIntervalSince(job.started)
                Log.engine.info("\(job.cancelled ? "stopped" : "done", privacy: .public): \(stats.text, privacy: .public)")
                onDone(stats, error)
            }
            if job.cancelled { return finish(nil) }
            do {
                let e = try self.loaded()
                var first = true
                outer: for b in try e.blocks(text, voice: voice) {
                    for s in try e.sentences(b.text, firstMax: first ? Speaker.firstMax : 0) {
                        if job.cancelled { break outer }
                        let pcm: [Float]
                        do {
                            pcm = try e.synth(s, voice: b.voice, speed: speed)
                        } catch {
                            // a sentence the model fails on is skipped, as in core/engine.js; the rest is still read
                            stats.failed += 1
                            Log.engine.error("skipped \"\(s.text.prefix(60), privacy: .public)\": \(String(describing: error), privacy: .public)")
                            continue
                        }
                        if stats.firstSoundMs < 0 { stats.firstSoundMs = Int(Date().timeIntervalSince(job.started) * 1000) }
                        samples += pcm.count
                        onChunk(s, pcm)
                    }
                    first = false
                }
                finish(nil)
            } catch {
                finish(error)
            }
        }
    }
}
