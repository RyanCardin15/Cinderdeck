import Foundation

/// Lightweight error type shared by Cinderdeck's native runtime bridge and Repro recording pipeline.
nonisolated struct CinderdeckRuntimeError: LocalizedError, Equatable, Sendable {
  let code: String
  let message: String

  var errorDescription: String? { message }

  static func invalid(_ message: String) -> Self { Self(code: "invalid_request", message: message) }
  static func notFound(_ message: String) -> Self { Self(code: "not_found", message: message) }
  static func unavailable(_ message: String) -> Self { Self(code: "host_unavailable", message: message) }
  static func failed(_ message: String) -> Self { Self(code: "failed", message: message) }
}

/// Compatibility alias so existing Repro/CDP helpers stay clean without legacy Stacks code.
typealias StackControlError = CinderdeckRuntimeError

nonisolated enum StackError: LocalizedError, Equatable, Sendable {
  case message(String)
  var errorDescription: String? {
    switch self { case .message(let text): return text }
  }
}

/// Identifies who initiated a recording or dropped a timeline marker.
nonisolated struct ReproActor: Codable, Equatable, Sendable {
  let label: String
  var isAgent: Bool = false
  var name: String { label }
  static let user = ReproActor(label: "User", isAgent: false)
  static let agent = ReproActor(label: "Agent", isAgent: true)
}

typealias StackActor = ReproActor

/// Standard Application Support directories for Cinderdeck's embedded T3 runtime and recordings.
nonisolated enum CinderdeckRuntimePaths {
  static var directory: URL {
    let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support", isDirectory: true)
    #if DEBUG
    let folderName = "Cinderdeck Debug"
    #else
    let folderName = "Cinderdeck"
    #endif
    return appSupport.appendingPathComponent(folderName, isDirectory: true)
  }

  /// Preserves the T3Runtime subdirectory name for existing runtime state compatibility.
  static var runtimeDirectory: URL {
    directory.appendingPathComponent("T3Runtime", isDirectory: true)
  }

  static var reprosDirectory: URL {
    directory.appendingPathComponent("Repros", isDirectory: true)
  }
}

typealias StackControlPaths = CinderdeckRuntimePaths

nonisolated enum StackControlCoding {
  static func encoder(pretty: Bool = false) -> JSONEncoder {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    if pretty { encoder.outputFormatting = [.prettyPrinted, .sortedKeys] }
    return encoder
  }

  static func decoder() -> JSONDecoder {
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    return decoder
  }
}

/// Minimal JSON value helper used by CDP browser repro capture.
nonisolated enum JSONValue: Codable, Equatable, Sendable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([JSONValue])
  case object([String: JSONValue])

  var stringValue: String? {
    if case .string(let v) = self { return v }
    return nil
  }

  var intValue: Int? {
    if case .number(let v) = self { return Int(v) }
    return nil
  }

  var doubleValue: Double? {
    if case .number(let v) = self { return v }
    return nil
  }

  var boolValue: Bool? {
    if case .bool(let v) = self { return v }
    return nil
  }

  var arrayValue: [JSONValue]? {
    if case .array(let v) = self { return v }
    return nil
  }

  var objectValue: [String: JSONValue]? {
    if case .object(let v) = self { return v }
    return nil
  }

  subscript(key: String) -> JSONValue? {
    if case .object(let dict) = self { return dict[key] }
    return nil
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if container.decodeNil() { self = .null }
    else if let b = try? container.decode(Bool.self) { self = .bool(b) }
    else if let n = try? container.decode(Double.self) { self = .number(n) }
    else if let s = try? container.decode(String.self) { self = .string(s) }
    else if let a = try? container.decode([JSONValue].self) { self = .array(a) }
    else if let o = try? container.decode([String: JSONValue].self) { self = .object(o) }
    else { throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value") }
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .null: try container.encodeNil()
    case .bool(let b): try container.encode(b)
    case .number(let n): try container.encode(n)
    case .string(let s): try container.encode(s)
    case .array(let a): try container.encode(a)
    case .object(let o): try container.encode(o)
    }
  }

  func compactString() -> String {
    if case .string(let s) = self { return s }
    guard let data = try? JSONEncoder().encode(self),
      let text = String(data: data, encoding: .utf8) else {
      return ""
    }
    return text
  }
}
