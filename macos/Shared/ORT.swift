import Foundation

// A small Swift layer over the onnxruntime C API (Shared/OnnxRuntime-Bridging.h), with the names and calls of the
// former Objective-C bindings (onnxruntime-swift-package-manager, removed from GitHub in Nov 2026) that Engine uses.

enum ORTError: Error, CustomStringConvertible {
    case status(String)
    var description: String { if case .status(let m) = self { return "onnxruntime: \(m)" }; return "onnxruntime" }
}

private let ortApi: UnsafePointer<OrtApi> = {
    guard let base = OrtGetApiBase(), let api = base.pointee.GetApi(UInt32(ORT_API_VERSION)) else {
        fatalError("onnxruntime: C API version \(ORT_API_VERSION) is not available")
    }
    return api
}()

private func check(_ status: OpaquePointer?) throws {
    guard let s = status else { return }
    let msg = ortApi.pointee.GetErrorMessage(s).map { String(cString: $0) } ?? "unknown error"
    ortApi.pointee.ReleaseStatus(s)
    throw ORTError.status(msg)
}

enum ORTLoggingLevel { case verbose, info, warning, error, fatal }

final class ORTEnv {
    let ptr: OpaquePointer

    init(loggingLevel: ORTLoggingLevel) throws {
        let level: OrtLoggingLevel
        switch loggingLevel {
        case .verbose: level = ORT_LOGGING_LEVEL_VERBOSE
        case .info: level = ORT_LOGGING_LEVEL_INFO
        case .warning: level = ORT_LOGGING_LEVEL_WARNING
        case .error: level = ORT_LOGGING_LEVEL_ERROR
        case .fatal: level = ORT_LOGGING_LEVEL_FATAL
        }
        var p: OpaquePointer?
        try check(ortApi.pointee.CreateEnv(level, "bgmtts", &p))
        ptr = p!
    }

    deinit { ortApi.pointee.ReleaseEnv(ptr) }
}

enum ORTGraphOptimizationLevel { case none, basic, extended, all }

final class ORTSessionOptions {
    let ptr: OpaquePointer

    init() throws {
        var p: OpaquePointer?
        try check(ortApi.pointee.CreateSessionOptions(&p))
        ptr = p!
    }

    deinit { ortApi.pointee.ReleaseSessionOptions(ptr) }

    func setIntraOpNumThreads(_ n: Int32) throws { try check(ortApi.pointee.SetIntraOpNumThreads(ptr, n)) }

    func setGraphOptimizationLevel(_ level: ORTGraphOptimizationLevel) throws {
        let l: GraphOptimizationLevel
        switch level {
        case .none: l = ORT_DISABLE_ALL
        case .basic: l = ORT_ENABLE_BASIC
        case .extended: l = ORT_ENABLE_EXTENDED
        case .all: l = ORT_ENABLE_ALL
        }
        try check(ortApi.pointee.SetSessionGraphOptimizationLevel(ptr, l))
    }
}

enum ORTTensorElementDataType {
    case float, int64, uInt8
    var onnx: ONNXTensorElementDataType {
        switch self {
        case .float: return ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT
        case .int64: return ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64
        case .uInt8: return ONNX_TENSOR_ELEMENT_DATA_TYPE_UINT8
        }
    }
}

/// A tensor. Made from data: the data is kept alive with it (onnxruntime does not copy it).
final class ORTValue {
    let ptr: OpaquePointer
    private let data: NSMutableData?

    init(tensorData: NSMutableData, elementType: ORTTensorElementDataType, shape: [NSNumber]) throws {
        var info: OpaquePointer?
        try check(ortApi.pointee.CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &info))
        defer { ortApi.pointee.ReleaseMemoryInfo(info) }
        let dims = shape.map { $0.int64Value }
        var v: OpaquePointer?
        try check(ortApi.pointee.CreateTensorWithDataAsOrtValue(info, tensorData.mutableBytes, tensorData.length, dims,
                                                                dims.count, elementType.onnx, &v))
        ptr = v!
        data = tensorData
    }

    fileprivate init(owning p: OpaquePointer) {
        ptr = p
        data = nil
    }

    deinit { ortApi.pointee.ReleaseValue(ptr) }

    /// A copy of the tensor's bytes.
    func tensorData() throws -> NSMutableData {
        var info: OpaquePointer?
        try check(ortApi.pointee.GetTensorTypeAndShape(ptr, &info))
        defer { ortApi.pointee.ReleaseTensorTypeAndShapeInfo(info) }
        var count = 0
        var type = ONNX_TENSOR_ELEMENT_DATA_TYPE_UNDEFINED
        try check(ortApi.pointee.GetTensorShapeElementCount(info, &count))
        try check(ortApi.pointee.GetTensorElementType(info, &type))
        let size: Int
        switch type {
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, ONNX_TENSOR_ELEMENT_DATA_TYPE_INT32: size = 4
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64, ONNX_TENSOR_ELEMENT_DATA_TYPE_DOUBLE: size = 8
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_UINT8, ONNX_TENSOR_ELEMENT_DATA_TYPE_INT8, ONNX_TENSOR_ELEMENT_DATA_TYPE_BOOL: size = 1
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT16: size = 2
        default: throw ORTError.status("unsupported output element type \(type.rawValue)")
        }
        var p: UnsafeMutableRawPointer?
        try check(ortApi.pointee.GetTensorMutableData(ptr, &p))
        guard let base = p, count > 0 else { return NSMutableData() }
        return NSMutableData(bytes: base, length: count * size)
    }
}

final class ORTSession {
    private let ptr: OpaquePointer
    private let env: ORTEnv // the environment must outlive the session

    init(env: ORTEnv, modelPath: String, sessionOptions: ORTSessionOptions) throws {
        var p: OpaquePointer?
        try check(ortApi.pointee.CreateSession(env.ptr, modelPath, sessionOptions.ptr, &p))
        ptr = p!
        self.env = env
    }

    deinit { ortApi.pointee.ReleaseSession(ptr) }

    func run(withInputs inputs: [String: ORTValue], outputNames: [String], runOptions: Void?) throws -> [String: ORTValue] {
        let names = Array(inputs.keys)
        let cIn = names.map { strdup($0) }
        let cOut = outputNames.map { strdup($0) }
        defer { (cIn + cOut).forEach { free($0) } }
        let inNames = cIn.map { UnsafePointer($0) }
        let outNames = cOut.map { UnsafePointer($0) }
        let inVals: [OpaquePointer?] = names.map { inputs[$0]!.ptr }
        var outVals = [OpaquePointer?](repeating: nil, count: outputNames.count)
        try withExtendedLifetime(inputs) {
            try check(ortApi.pointee.Run(ptr, nil, inNames, inVals, names.count, outNames, outputNames.count, &outVals))
        }
        var out = [String: ORTValue]()
        for (i, n) in outputNames.enumerated() { if let v = outVals[i] { out[n] = ORTValue(owning: v) } }
        return out
    }
}
