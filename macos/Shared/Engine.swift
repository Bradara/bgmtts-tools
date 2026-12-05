import Foundation

enum EngineError: Error, CustomStringConvertible {
    case missing(String)
    case js(String)
    case model(String)

    var description: String {
        switch self {
        case .missing(let f): return "липсва файл: \(f)"
        case .js(let m): return "JavaScript: \(m)"
        case .model(let m): return "модел: \(m)"
        }
    }
}

/// bgmtts on macOS: the text frontend (normalization, stress, G2P) runs as JavaScript in JavaScriptCore
/// ([Frontend], the same bundle Android runs in QuickJS), the three ONNX models run in onnxruntime.
/// The signal code is ported from core/engine.js (frames, deEss, applyGain, pauseFit, wsola), as Engine.kt on Android.
///
/// Not thread-safe: every call must come from the same thread (Speaker's worker).
final class Engine {
    static let sampleRate = 24000
    static let stretchAbove: Float = 1.2

    struct Block { let voice: String; let text: String }
    struct Sentence { let text: String; let ids: [Int64] }

    private let env: ORTEnv
    private let textSess: ORTSession
    private let decSess: ORTSession
    private let stressSess: ORTSession
    private let voices: [String]
    private var frontend: Frontend!
    private var spaceId: Int64 = -1
    private var punctIds = Set<Int64>()
    private(set) var loadMillis = 0

    private init(env: ORTEnv, textSess: ORTSession, decSess: ORTSession, stressSess: ORTSession, voices: [String]) {
        self.env = env
        self.textSess = textSess
        self.decSess = decSess
        self.stressSess = stressSess
        self.voices = voices
    }

    /// Loads the models and the frontend from `dir` (macos/Resources/model, made by scripts/build_mac.mjs).
    static func load(from dir: URL) throws -> Engine {
        let t0 = Date()
        Log.engine.info("loading from \(dir.path, privacy: .public)")
        func url(_ name: String) throws -> URL {
            let u = dir.appendingPathComponent(name)
            guard FileManager.default.fileExists(atPath: u.path) else { throw EngineError.missing(u.path) }
            return u
        }
        func text(_ name: String) throws -> String { try String(contentsOf: url(name), encoding: .utf8) }

        let env = try ORTEnv(loggingLevel: .warning)
        let opts = try ORTSessionOptions()
        try opts.setIntraOpNumThreads(Int32(min(4, ProcessInfo.processInfo.activeProcessorCount)))
        try opts.setGraphOptimizationLevel(.all)
        func session(_ name: String) throws -> ORTSession {
            try ORTSession(env: env, modelPath: url(name).path, sessionOptions: opts)
        }
        let voicesData = try Data(contentsOf: url("voices.json"))
        let voices = (try JSONSerialization.jsonObject(with: voicesData) as? [String]) ?? ["woman", "man"]
        let engine = Engine(env: env, textSess: try session("text.fp16.onnx"), decSess: try session("decoder.mix.onnx"),
                            stressSess: try session("stress_small.u8.onnx"), voices: voices)
        let tModels = Int(Date().timeIntervalSince(t0) * 1000)

        engine.frontend = try Frontend(script: try text("frontend.js")) { [unowned engine] json in
            do { return try engine.stressRun(json) } catch {
                Log.engine.error("stress model failed: \(String(describing: error), privacy: .public)")
                return ""
            }
        }
        try engine.frontend.initData([
            "numStress": try text("num_stress.json"), "vocab": try text("vocab.txt"),
            "acronyms": try text("acronyms.json"), "en": try text("en_bg.tsv"), "symbols": try text("symbols.json"),
        ])
        let si = try JSONSerialization.jsonObject(with: Data(try engine.frontend.call("symInfo").utf8)) as? [String: Any]
        engine.spaceId = (si?["space"] as? NSNumber)?.int64Value ?? -1
        engine.punctIds = Set(((si?["punct"] as? [NSNumber]) ?? []).map { $0.int64Value })
        engine.loadMillis = Int(Date().timeIntervalSince(t0) * 1000)
        Log.engine.info("ready in \(engine.loadMillis) ms (models \(tModels) ms, frontend \(engine.loadMillis - tModels) ms)")
        return engine
    }

    // MARK: text

    /// Text -> blocks of ~300 characters with their voice (sanitized, abbreviations written out).
    func blocks(_ text: String, voice: String) throws -> [Block] {
        let a = try json(frontend.call("blocks", text, voice, false)) as? [[String: Any]] ?? []
        return a.map { Block(voice: $0["voice"] as? String ?? voice, text: $0["text"] as? String ?? "") }
    }

    /// One block -> stressed sentences with their symbol ids; firstMax > 0 cuts the first one at a comma.
    func sentences(_ block: String, stress: Bool = true, firstMax: Int = 0) throws -> [Sentence] {
        let a = try json(frontend.call("sentences", block, stress, firstMax)) as? [[String: Any]] ?? []
        return a.map { o in
            Sentence(text: o["text"] as? String ?? "", ids: ((o["ids"] as? [NSNumber]) ?? []).map { $0.int64Value })
        }
    }

    private func json(_ s: String) throws -> Any { try JSONSerialization.jsonObject(with: Data(s.utf8)) }

    // MARK: audio

    /// One sentence -> float PCM at 24 kHz, trimmed, with the pause for its end mark.
    func synth(_ s: Sentence, voice: String, speed: Float) throws -> [Float] {
        let sp: Float = speed.isFinite && speed > 0 ? speed : 1
        return sp > Engine.stretchAbove
            ? Engine.wsola(try synthAt(s, voice: voice, speed: 1), rate: sp)
            : try synthAt(s, voice: voice, speed: sp)
    }

    private func synthAt(_ s: Sentence, voice: String, speed: Float) throws -> [Float] {
        let ids = s.ids
        let n = ids.count
        let vi = Int64(voices.firstIndex(of: voice) ?? 0)
        let v = try tensor([vi], .int64, [1])
        let r1 = try textSess.run(withInputs: ["tokens": try tensor(ids, .int64, [1, n]), "voice": v],
                                  outputNames: ["dur", "h", "t_en"], runOptions: nil)
        guard let durV = r1["dur"], let h = r1["h"], let tEn = r1["t_en"] else { throw EngineError.model("text: no output") }
        let dur = try floats(durV)
        let d = frames(ids, dur, speed)
        let t = d.reduce(0, +)
        var aln = [Float](repeating: 0, count: n * t)
        var f = 0
        for i in 0..<n {
            for _ in 0..<d[i] { aln[i * t + f] = 1; f += 1 }
        }
        let r2 = try decSess.run(withInputs: ["h": h, "t_en": tEn, "aln": try tensor(aln, .float, [1, n, t]), "voice": v],
                                 outputNames: ["wav"], runOptions: nil)
        guard let wav = r2["wav"] else { throw EngineError.model("decoder: no output") }
        // bgmtts2 0.3.0+: the model is silent in pauses itself, so no gatePauses (upstream gate: false)
        let w = Engine.applyGain(Engine.deEss(try floats(wav)), voice: Int(vi))
        return Engine.pauseFit(Array(w.prefix(max(0, w.count - 50))), sentence: s.text, speed: speed)
    }

    /// Stress model, called from JavaScript with the features of one sentence; returns [[vowel, conf], ...].
    private func stressRun(_ json: String) throws -> String {
        guard let f = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any] else {
            throw EngineError.model("stress: bad features")
        }
        func int(_ k: String) -> Int { (f[k] as? NSNumber)?.intValue ?? 0 }
        let ids = Engine.flat(f["ids"])
        let nw = int("Nw"), l = int("L"), vn = int("V")
        let t = ids.count
        let cap = ((f["cap"] as? [NSNumber]) ?? []).map { $0.floatValue }
        let mask = Engine.flat(f["vmask"]).map { UInt8($0 != 0 ? 1 : 0) }
        let r = try stressSess.run(withInputs: [
            "ids": try tensor(ids, .int64, [1, t]),
            "att": try tensor([Int64](repeating: 1, count: t), .int64, [1, t]),
            "tok_word": try tensor(Engine.flat(f["tok_word"]), .int64, [1, t]),
            "chars": try tensor(Engine.flat(f["chars"]), .int64, [nw, l]),
            "vpos": try tensor(Engine.flat(f["vpos"]), .int64, [nw, vn]),
            "vmask": try tensor(mask, .uInt8, [nw, vn]), // the u8 model casts it to bool (build_mac.mjs)
            "cap": try tensor(cap, .float, [nw]),
        ], outputNames: ["logits"], runOptions: nil)
        guard let lv = r["logits"] else { throw EngineError.model("stress: no output") }
        let lg = try floats(lv)
        var out = [String]()
        for w in 0..<nw {
            var m = -Float.infinity
            var k = 0
            for v in 0..<vn where lg[w * vn + v] > m { m = lg[w * vn + v]; k = v }
            var z = 0.0
            for v in 0..<vn { z += exp(Double(lg[w * vn + v] - m)) }
            out.append("[\(k),\(1.0 / z)]")
        }
        return "[" + out.joined(separator: ",") + "]"
    }

    /// Frames (25 ms) per token, as frames() in core/engine.js.
    private func frames(_ ids: [Int64], _ dur: [Float], _ speed: Float) -> [Int] {
        let n = ids.count
        var d = [Int](repeating: 0, count: n)
        var cum = 0.0
        var prev: Int64 = 0
        for i in 0..<n {
            cum += Double(i < dur.count ? dur[i] : 0) / Double(speed)
            let fl = Int64(floor(cum))
            let fr = cum - Double(fl)
            // round half to even, as Math.round over the cumulative sum in engine.js / Engine.kt
            let r = fr > 0.5 ? fl + 1 : fr < 0.5 ? fl : (fl % 2 == 0 ? fl : fl + 1)
            d[i] = Int(max(1, r - prev))
            prev = r
        }
        if n > 0 { d[0] = min(d[0], 4) }
        if n > 1 {
            for i in 1..<n where ids[i] == spaceId && !punctIds.contains(ids[i - 1])
                && (i + 1 >= n || !punctIds.contains(ids[i + 1])) {
                d[i] = min(d[i], 1)
            }
        }
        return d
    }

    // MARK: onnxruntime helpers

    private func tensor<T>(_ a: [T], _ type: ORTTensorElementDataType, _ shape: [Int]) throws -> ORTValue {
        let data = a.withUnsafeBytes { raw -> NSMutableData in
            guard let base = raw.baseAddress, raw.count > 0 else { return NSMutableData() }
            return NSMutableData(bytes: base, length: raw.count)
        }
        return try ORTValue(tensorData: data, elementType: type, shape: shape.map { NSNumber(value: $0) })
    }

    private func floats(_ v: ORTValue) throws -> [Float] {
        let d = try v.tensorData()
        let n = d.length / MemoryLayout<Float>.size
        return Array(UnsafeBufferPointer(start: d.bytes.assumingMemoryBound(to: Float.self), count: n))
    }

    /// A JSON number array, flattened row by row ([[1,2],[3]] -> [1,2,3]); booleans as 0/1.
    private static func flat(_ any: Any?) -> [Int64] {
        guard let a = any as? [Any] else { return [] }
        var out = [Int64]()
        for x in a {
            if let n = x as? NSNumber { out.append(n.int64Value) } else { out.append(contentsOf: flat(x)) }
        }
        return out
    }

    // MARK: signal (ported from core/engine.js)

    private static let endPause: [Character: Double] = [".": 0.65, "?": 0.8, "!": 0.8, "…": 1.05, ",": 0.25, ";": 0.35, ":": 0.35]
    private static let closers: Set<Character> = ["\"", "»", "“", "”", "'"]

    /// The voices speak at different levels: a gain per voice (dB) brings each to about -19 LUFS (bgmtts2 GAIN).
    private static let gain: [Float] = [5.1, 2.5, -0.1, 2.0, -0.2].map { Float(pow(10.0, $0 / 20)) }

    /// Volume of the voice, with the peak kept at most 0.97, as applyGain() in core/engine.js.
    static func applyGain(_ w: [Float], voice: Int) -> [Float] {
        let g = voice >= 0 && voice < gain.count ? gain[voice] : 1
        var pk: Float = 0
        for x in w { pk = max(pk, abs(x * g)) }
        let sc = pk > 0.97 ? g * 0.97 / pk : g
        return w.map { $0 * sc }
    }

    /// De-esser, as deEss() in core/engine.js (bgmtts2 0.3.0): where the share of energy above `hz` (zero-phase
    /// 2nd-order high-pass) is high, that band goes down by up to `db`. With no reduction the sound is untouched.
    static func deEss(_ x: [Float], db: Double = 6, hz: Double = 4500, ratio: Double = 0.35) -> [Float] {
        let n = x.count
        if !(db > 0) || n < 64 { return x }
        let w = tan(Double.pi * hz / Double(sampleRate)), q = 0.5.squareRoot(), nn = 1 / (1 + w / q + w * w)
        let b0 = nn, b1 = -2 * nn, b2 = nn, a1 = 2 * (w * w - 1) * nn, a2 = (1 - w / q + w * w) * nn
        var hb = [Float](repeating: 0, count: n)
        func biquad(_ src: [Float], _ dst: inout [Float], reverse: Bool) {
            var x1 = 0.0, x2 = 0.0, y1 = 0.0, y2 = 0.0
            for k in 0..<n {
                let i = reverse ? n - 1 - k : k
                let v = Double(src[i])
                let y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
                x2 = x1; x1 = v; y2 = y1; y1 = y
                dst[i] = Float(y)
            }
        }
        biquad(x, &hb, reverse: false)
        let fwd = hb
        biquad(fwd, &hb, reverse: true)
        func smooth(_ e: inout [Double], ms: Double) {
            let a = exp(-1 / (ms / 1000 * Double(sampleRate)))
            var v = 0.0
            for i in 0..<e.count { v = a * v + (1 - a) * e[i]; e[i] = v }
            v = 0
            for i in stride(from: e.count - 1, through: 0, by: -1) { v = a * v + (1 - a) * e[i]; e[i] = v }
        }
        var eb = hb.map { Double($0 * $0) }
        var ex = x.map { Double($0) * Double($0) }
        smooth(&eb, ms: 4)
        smooth(&ex, ms: 4)
        let lo = ratio, hi = min(0.95, lo + 0.3)
        var out = [Float](repeating: 0, count: n)
        for i in 0..<n {
            let r = eb[i] / (ex[i] + 1e-9), t = min(1, max(0, (r - lo) / (hi - lo)))
            out[i] = Float(Double(x[i]) - (1 - pow(10, -db * t * t * (3 - 2 * t) / 20)) * Double(hb[i]))
        }
        return out
    }

    /// Silence inside a sentence, as gatePauses() in core/engine.js (not applied since bgmtts2 0.3.0): runs of 10 ms frames quieter than thrDb below the
    /// loudest frame that last at least minMs (the model's faint hum in pauses) become silence, with fadeMs edges.
    static func gatePauses(_ w: [Float], thrDb: Double = -42, minMs: Int = 80, fadeMs: Double = 15) -> [Float] {
        let b = 240
        let nb = w.count / b
        if nb < 3 { return w }
        var r = [Float](repeating: 0, count: nb)
        var pk: Float = 0
        for k in 0..<nb {
            var e: Float = 0
            for i in k * b..<k * b + b { e += w[i] * w[i] }
            r[k] = (e / Float(b)).squareRoot()
            pk = max(pk, r[k])
        }
        if pk <= 0 { return w }
        let thr = pk * Float(pow(10.0, thrDb / 20))
        let m = max(1, minMs / 10)
        var g = [Float](repeating: 1, count: nb)
        var any = false
        var i = 0
        while i < nb {
            if r[i] < thr {
                var j = i
                while j < nb && r[j] < thr { j += 1 }
                if j - i >= m { for q in i..<j { g[q] = 0 }; any = true }
                i = j
            } else { i += 1 }
        }
        if !any { return w }
        var env = [Float](repeating: 1, count: w.count)
        for k in 0..<nb { for q in k * b..<k * b + b { env[q] = g[k] } }
        let kk = Int((fadeMs / 1000 * Double(sampleRate)).rounded())
        var h = [Float](repeating: 0, count: 2 * kk + 1)
        var hs: Float = 0
        for q in 0...(2 * kk) {
            h[q] = Float(0.5 - 0.5 * cos(2 * Double.pi * Double(q + 1) / Double(2 * kk + 2)))
            hs += h[q]
        }
        var out = [Float](repeating: 0, count: w.count)
        for q in 0..<w.count {
            let a = max(0, q - kk), z = min(w.count - 1, q + kk)
            if env[a] == 1 && env[z] == 1 { out[q] = w[q]; continue }
            var s: Float = 0
            for j in a...z { s += env[j] * h[j - q + kk] }
            out[q] = w[q] * s / hs
        }
        return out
    }

    /// Trim the model's silence (keep 60 ms) and add a pause by the end mark, as pauseFit() in core/engine.js.
    static func pauseFit(_ w: [Float], sentence: String, speed: Float) -> [Float] {
        let b = 240
        let nb = w.count / b
        if nb < 3 { return w }
        var peak: Float = 0
        for x in w { peak = max(peak, abs(x)) }
        var rms = [Float](repeating: 0, count: nb)
        for k in 0..<nb {
            var e = 0.0
            for i in k * b..<k * b + b { e += Double(w[i]) * Double(w[i]) }
            rms[k] = Float(sqrt(e / Double(b)))
        }
        func sq(_ x: Float) -> Double { Double(x) * Double(x) }
        func loud(_ k: Int) -> Bool {
            let s = (k > 0 ? sq(rms[k - 1]) : 0) / 2 + sq(rms[k]) + (k < nb - 1 ? sq(rms[k + 1]) : 0) / 2
            return sqrt(s / 2) > 0.01 * Double(peak)
        }
        var first = 0
        while first < nb && !loud(first) { first += 1 }
        if first >= nb { return w }
        var last = nb - 1
        while last > first && !loud(last) { last -= 1 }
        let a = max(0, first * b - 1440)
        let z = min(w.count, (last + 1) * b + 1440)
        let mark = sentence.reversed().first { !closers.contains($0) && !$0.isWhitespace }
        let pad = Int((Double(sampleRate) * (mark.flatMap { endPause[$0] } ?? 0.65) / Double(speed)).rounded())
        var out = Array(w[a..<z])
        out.append(contentsOf: repeatElement(0, count: pad))
        return out
    }

    /// Time-stretch with the pitch kept (WSOLA), as wsola() in core/engine.js.
    static func wsola(_ x: [Float], rate: Float, win: Int = 720, tol: Int = 240) -> [Float] {
        let nOut = Int(Float(x.count) / rate)
        if rate == 1 { return x }
        if nOut == 0 { return [] }
        let hop = win >> 1
        var w = [Float](repeating: 0, count: win)
        for i in 0..<win { w[i] = Float(0.5 - 0.5 * cos(2 * Double.pi * Double(i) / Double(win))) }
        var xp = [Float](repeating: 0, count: tol + x.count + win + tol + Int(Float(hop) * rate) + 1)
        for i in 0..<x.count { xp[tol + i] = x[i] }
        var out = [Float](repeating: 0, count: nOut + win)
        var prev = tol
        var k = 0
        xp.withUnsafeBufferPointer { xpp in
            while k * hop < nOut {
                let target = tol + Int(floor(Double(k * hop) * Double(rate) + 0.5))
                var best = target
                if k > 0 {
                    let lo = max(0, target - tol)
                    let hi = target + tol
                    var bc = -Double.infinity
                    for s in lo...hi {
                        var c = 0.0
                        for j in 0..<win { c += Double(xpp[s + j]) * Double(xpp[prev + hop + j]) }
                        if c > bc { bc = c; best = s }
                    }
                }
                for j in 0..<win { out[k * hop + j] += xpp[best + j] * w[j] }
                prev = best
                k += 1
            }
        }
        return Array(out.prefix(nOut))
    }
}
