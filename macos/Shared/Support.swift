import AVFAudio
import Foundation
import os

/// Logs: `log stream --level debug --predicate 'subsystem == "io.github.bradara.bgmtts"'` (macos/logs.sh).
enum Log {
    static let subsystem = "io.github.bradara.bgmtts"
    static let engine = Logger(subsystem: subsystem, category: "engine")
    static let unit = Logger(subsystem: subsystem, category: "unit")
    static let app = Logger(subsystem: subsystem, category: "app")
}

/// The five voices (bgmtts2 0.4.0) as the system sees them.
enum Voices {
    static let simona = "io.github.bradara.bgmtts.simona"
    static let simeon = "io.github.bradara.bgmtts.simeon"
    static let simona2 = "io.github.bradara.bgmtts.simona2"
    static let simeon2 = "io.github.bradara.bgmtts.simeon2"
    static let simona3 = "io.github.bradara.bgmtts.simona3"
    static let language = "bg-BG"

    /// System voice identifier, display name, engine voice, gender.
    static let list: [(id: String, name: String, engine: String, gender: AVSpeechSynthesisVoiceGender)] = [
        (simona, "BGMTTS Симона", "woman", .female),
        (simeon, "BGMTTS Симеон", "man", .male),
        (simona2, "BGMTTS Симона 2", "woman2", .female),
        (simeon2, "BGMTTS Симеон 2", "man2", .male),
        (simona3, "BGMTTS Симона 3", "woman3", .female),
    ]

    /// System voice identifier -> engine voice ("woman" / "man" / "woman2" / "man2" / "woman3"); unknown -> "woman".
    static func engineVoice(_ identifier: String?) -> String {
        list.first { $0.id == identifier }?.engine ?? "woman"
    }

    static var all: [AVSpeechSynthesisProviderVoice] {
        list.map { e in
            let v = AVSpeechSynthesisProviderVoice(name: e.name, identifier: e.id,
                                                   primaryLanguages: [language], supportedLanguages: [language])
            v.gender = e.gender
            v.version = "0.4.0" // bgmtts2
            v.voiceSize = 32_000_000 // the models are shared by all voices
            return v
        }
    }
}

/// A thread with a large stack (JavaScriptCore recurses in regexes and JSON) that runs jobs in order.
final class Worker {
    private let cond = NSCondition()
    private var jobs: [() -> Void] = []
    private var thread: Thread!

    init(name: String, stackSize: Int = 16 << 20) {
        thread = Thread { [unowned self] in self.loop() }
        thread.name = name
        thread.stackSize = stackSize
        thread.qualityOfService = .userInitiated
        thread.start()
    }

    private func loop() {
        while true {
            cond.lock()
            while jobs.isEmpty { cond.wait() }
            let job = jobs.removeFirst()
            cond.unlock()
            autoreleasepool { job() }
        }
    }

    func async(_ job: @escaping () -> Void) {
        cond.lock()
        jobs.append(job)
        cond.signal()
        cond.unlock()
    }
}

/// SSML from AVSpeechSynthesisProviderRequest -> plain text and a speed factor.
enum Ssml {
    struct Parsed { var text: String; var speed: Float }

    static func parse(_ ssml: String) -> Parsed {
        let d = Delegate()
        let p = XMLParser(data: Data(ssml.utf8))
        p.delegate = d
        if p.parse() {
            return Parsed(text: d.text.trimmingCharacters(in: .whitespacesAndNewlines), speed: d.speed)
        }
        // not XML (or broken): drop anything that looks like a tag
        let plain = ssml.replacingOccurrences(of: "<[^>]*>", with: " ", options: .regularExpression)
        return Parsed(text: plain.trimmingCharacters(in: .whitespacesAndNewlines), speed: 1)
    }

    /// "150%", "+20%", "1.5", "fast" -> factor (1 = normal).
    static func rate(_ s: String) -> Float? {
        let v = s.trimmingCharacters(in: .whitespaces).lowercased()
        switch v {
        case "x-slow": return 0.5
        case "slow": return 0.75
        case "medium", "default": return 1
        case "fast": return 1.3
        case "x-fast": return 1.8
        default: break
        }
        if v.hasSuffix("%"), let n = Float(v.dropLast().replacingOccurrences(of: "+", with: "")) {
            return v.hasPrefix("+") || v.hasPrefix("-") ? 1 + n / 100 : n / 100
        }
        return Float(v)
    }

    private final class Delegate: NSObject, XMLParserDelegate {
        var text = ""
        var speed: Float = 1
        private var skip = 0
        private var aliases: [String?] = []

        func parser(_ parser: XMLParser, didStartElement name: String, namespaceURI: String?,
                    qualifiedName: String?, attributes: [String: String] = [:]) {
            switch name.lowercased() {
            case "prosody":
                if let r = attributes["rate"].flatMap(Ssml.rate), r.isFinite, r > 0 { speed = r }
            case "break", "p", "s":
                text += " "
            case "sub":
                // <sub alias="...">: read the alias instead of the content
                let a = attributes["alias"]
                aliases.append(a)
                if let a { text += a; skip += 1 }
            case "mark", "metadata", "desc":
                if name.lowercased() != "mark" { skip += 1 }
            default: break
            }
        }

        func parser(_ parser: XMLParser, didEndElement name: String, namespaceURI: String?, qualifiedName: String?) {
            switch name.lowercased() {
            case "sub": if aliases.popLast().flatMap({ $0 }) != nil { skip -= 1 }
            case "metadata", "desc": skip -= 1
            case "p", "s": text += " "
            default: break
            }
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            if skip == 0 { text += string }
        }
    }
}
