import Foundation

/// Messages sent from the native Cinderdeck host over stdin to the embedded Electron runtime.
nonisolated struct CinderdeckRuntimeMessage: Encodable, Sendable {
  let type: String
  var requestID: String?
  var capturePath: String?
  var active: Bool?
  var settings: JSONValue?
  var error: String?
}

/// Incoming live log entry streamed from the embedded T3 runtime (terminals & preview browser)
/// while a Cinderdeck screen recording is active.
nonisolated struct CinderdeckRuntimeReproLogPayload: Decodable, Sendable {
  let source: String
  let sourceKind: String
  let level: String
  let text: String
  let timestampMs: Double
  let project: String?
}

nonisolated struct CinderdeckRuntimeUIRequest: Decodable, Equatable, Sendable {
  let surface: String
  let mode: String?

  static let surfaces: Set<String> = ["history", "preferences", "capture", "recording", "annotate", "updates"]
  static let captureModes: Set<String> = ["region", "window", "fullscreen", "scrolling", "ocr"]

  static func decode(_ data: Data) throws -> CinderdeckRuntimeUIRequest {
    guard data.count <= 16_384,
      let value = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      Set(value.keys).isSubset(of: ["surface", "mode"]) else {
      throw CinderdeckRuntimeError.invalid("Invalid native UI request")
    }
    let request = try JSONDecoder().decode(Self.self, from: data)
    guard surfaces.contains(request.surface),
      request.mode.map({ !$0.isEmpty && $0.utf8.count <= 80 && !$0.contains(where: { $0.isNewline || ($0.isASCII && $0.asciiValue! < 32) }) }) ?? true else {
      throw CinderdeckRuntimeError.invalid("Unsupported native UI request")
    }
    return request
  }
}

/// FileHandle callbacks may arrive off MainActor. Keep framing bounded before hopping to UI.
nonisolated final class CinderdeckRuntimeOutputFramer: @unchecked Sendable {
  private let lock = NSLock()
  private var buffer = Data()
  private var discarding = false
  private let onLine: @Sendable (Data) -> Void
  private let limit: Int

  init(limit: Int = 16_384, onLine: @escaping @Sendable (Data) -> Void) {
    self.limit = limit
    self.onLine = onLine
  }

  func consume(_ data: Data) {
    lock.lock()
    var lines: [Data] = []
    for byte in data {
      if byte == 10 {
        if !discarding { lines.append(buffer) }
        buffer.removeAll(keepingCapacity: true)
        discarding = false
      } else if !discarding {
        if buffer.count < limit { buffer.append(byte) }
        else { buffer.removeAll(keepingCapacity: true); discarding = true }
      }
    }
    lock.unlock()
    for line in lines { onLine(line) }
  }
}
