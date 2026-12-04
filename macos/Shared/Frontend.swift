import Foundation
import JavaScriptCore

/// The bundled text frontend (model/frontend.js, built from android/js/frontend.js) in a JavaScriptCore context.
/// `stressRun` is exposed to JavaScript as globalThis.__stressRun(featsJson) -> predsJson ("" on failure).
/// Call it from one thread only (Speaker's worker, which has a large stack for the regexes).
final class Frontend {
    private final class ErrorBox { var message: String? }

    private let ctx: JSContext
    private let bgm: JSValue
    private let error = ErrorBox()

    init(script: String, stressRun: @escaping (String) -> String) throws {
        guard let ctx = JSContext() else { throw EngineError.js("no JSContext") }
        self.ctx = ctx
        ctx.name = "bgmtts"
        let box = error
        ctx.exceptionHandler = { _, exc in
            box.message = exc.map { e in
                let line = e.objectForKeyedSubscript("line")?.toString() ?? "?"
                let stack = e.objectForKeyedSubscript("stack")?.toString() ?? ""
                return "\(e.toString() ?? "?") (line \(line)) \(stack)"
            } ?? "unknown"
        }
        // the bundle only uses console.warn; the rest is there for safety
        let log: @convention(block) (JSValue) -> Void = { v in
            Log.engine.warning("js: \(v.toString() ?? "", privacy: .public)")
        }
        let console = JSValue(newObjectIn: ctx)!
        for name in ["log", "info", "warn", "error", "debug"] { console.setObject(log, forKeyedSubscript: name as NSString) }
        ctx.setObject(console, forKeyedSubscript: "console" as NSString)
        let bridge: @convention(block) (String) -> String = { stressRun($0) }
        ctx.setObject(bridge, forKeyedSubscript: "__stressRun" as NSString)

        ctx.evaluateScript(script, withSourceURL: URL(string: "bgmtts://frontend.js"))
        if let m = box.message { throw EngineError.js("frontend.js: \(m)") }
        guard let bgm = ctx.objectForKeyedSubscript("bgm"), bgm.isObject else { throw EngineError.js("no globalThis.bgm") }
        self.bgm = bgm
    }

    /// bgm.init({...}) with the data files as strings.
    func initData(_ data: [String: String]) throws {
        _ = try call("init", data)
    }

    /// bgm.<name>(...args) -> its string result.
    @discardableResult
    func call(_ name: String, _ args: Any...) throws -> String {
        error.message = nil
        let r = bgm.invokeMethod(name, withArguments: args)
        if let m = error.message { throw EngineError.js("\(name): \(m)") }
        guard let r, r.isString, let s = r.toString() else { throw EngineError.js("\(name): not a string") }
        return s
    }
}
