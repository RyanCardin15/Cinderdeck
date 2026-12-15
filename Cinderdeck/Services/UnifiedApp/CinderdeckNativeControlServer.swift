//
//  CinderdeckNativeControlServer.swift
//  Cinderdeck
//
//  Hardened AF_UNIX NDJSON native control server for agent-runtime MCP tools
//  and the `cinderdeck` CLI. Runs socket accept/read/write entirely off MainActor
//  and enforces peer-UID + per-launch cryptographic token authentication.
//

import AVFoundation
import Darwin
import Foundation
import Security

// MARK: - Discovery & Wire Models

nonisolated struct NativeControlDiscoveryInfo: Codable, Equatable, Sendable {
  let socketPath: String
  let token: String
  let pid: Int32
  let bundleId: String
}

nonisolated struct NativeControlRequestEnvelope: Decodable, Sendable {
  let id: String
  let token: String?
  let method: String
  let params: JSONValue?

  private enum CodingKeys: String, CodingKey {
    case id, token, method, params
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    if let stringID = try? container.decode(String.self, forKey: .id) {
      self.id = stringID
    } else if let intID = try? container.decode(Int.self, forKey: .id) {
      self.id = String(intID)
    } else {
      self.id = ""
    }
    self.token = try container.decodeIfPresent(String.self, forKey: .token)
    self.method = try container.decode(String.self, forKey: .method)
    self.params = try container.decodeIfPresent(JSONValue.self, forKey: .params)
  }
}

nonisolated struct NativeControlErrorPayload: Codable, Equatable, Sendable {
  let code: String
  let message: String
}

nonisolated struct NativeControlSuccessResponse<Result: Encodable & Sendable>: Encodable, Sendable {
  let id: String
  let ok: Bool = true
  let result: Result
}

nonisolated struct NativeControlErrorResponse: Codable, Equatable, Sendable {
  let id: String
  let ok: Bool
  let error: NativeControlErrorPayload

  init(id: String, code: String, message: String) {
    self.id = id
    self.ok = false
    self.error = NativeControlErrorPayload(code: code, message: message)
  }
}

// MARK: - JSON Coding Helpers

nonisolated enum NativeControlJSON {
  static func encoder() -> JSONEncoder {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    return encoder
  }

  static func decoder() -> JSONDecoder {
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .custom { decoder in
      let container = try decoder.singleValueContainer()
      if let text = try? container.decode(String.self) {
        if let date = parseISO8601(text) {
          return date
        }
        throw DecodingError.dataCorruptedError(
          in: container,
          debugDescription: "Invalid ISO-8601 date string: \(text)"
        )
      }
      if let seconds = try? container.decode(Double.self), seconds.isFinite {
        return Date(timeIntervalSince1970: seconds)
      }
      throw DecodingError.dataCorruptedError(
        in: container,
        debugDescription: "Expected ISO-8601 date string or epoch seconds"
      )
    }
    return decoder
  }

  private static func parseISO8601(_ value: String) -> Date? {
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: value) {
      return date
    }
    let whole = ISO8601DateFormatter()
    whole.formatOptions = [.withInternetDateTime]
    return whole.date(from: value)
  }

  static func decodeParams<T: Decodable>(_ type: T.Type, from params: JSONValue?) throws -> T {
    let data: Data
    if let params, params != .null {
      data = try JSONEncoder().encode(params)
    } else {
      data = Data("{}".utf8)
    }
    return try decoder().decode(T.self, from: data)
  }

  static func encodeSuccess<T: Encodable & Sendable>(id: String, result: T) -> Data {
    do {
      return try encoder().encode(NativeControlSuccessResponse(id: id, result: result))
    } catch {
      return encodeError(id: id, code: "failed", message: "Failed to encode response: \(error.localizedDescription)")
    }
  }

  static func encodeError(id: String, code: String, message: String) -> Data {
    let payload = NativeControlErrorResponse(id: id, code: code, message: message)
    return (try? encoder().encode(payload))
      ?? Data("{\"id\":\"\",\"ok\":false,\"error\":{\"code\":\"failed\",\"message\":\"Encoding failure\"}}".utf8)
  }
}

// MARK: - RPC Parameter & Result DTOs

private nonisolated struct PingRPCResult: Codable, Sendable {
  let ok: Bool
  let pid: Int
  let bundleId: String
  let version: String
}

private nonisolated struct WindowsListRPCParams: Decodable, Sendable {
  var query: String?
  var includeOffscreen: Bool?
  var excludeOwnApplication: Bool?
}

private nonisolated struct WindowsListRPCResult: Encodable, Sendable {
  let windows: [ProgrammaticWindowInfo]
}

private nonisolated struct RecordingStopRPCResult: Encodable, Sendable {
  let sessionID: String?
  let title: String?
  let status: String
  let duration: Double
  let videoPath: String?
  let logFile: String?
  let lineCount: Int
  let errorCount: Int
  let warningCount: Int
  let markerCount: Int
  let recordingMetadataPath: String?
}

private nonisolated struct RecordingInjectEventRPCResult: Encodable, Sendable {
  let accepted: Bool
  let active: Bool
}

private nonisolated struct RecordingListRPCParams: Decodable, Sendable {
  var limit: Int?
}

private nonisolated struct RecordingListItem: Encodable, Sendable {
  let id: String
  let title: String
  let status: String
  let verdict: String
  let headline: String
  let recordedAt: Date
  let duration: Double
  let videoPath: String?
  let logFile: String?
  let errorCount: Int
  let warningCount: Int
  let markerCount: Int
  let capture: String?
}

private nonisolated struct RecordingListRPCResult: Encodable, Sendable {
  let sessions: [RecordingListItem]
}

private nonisolated struct RecordingSummaryRPCParams: Decodable, Sendable {
  var id: String?
}

private nonisolated struct RecordingSummaryRPCResult: Encodable, Sendable {
  let id: String
  let title: String
  let status: String
  let origin: String
  let actor: String
  let recordedAt: Date
  let endedAt: Date?
  let duration: Double
  let videoPath: String?
  let logFile: String?
  let recordingMetadataPath: String?
  let verdict: String
  let headline: String
  let capture: String?
  let note: String?
  let lineCount: Int
  let errorCount: Int
  let warningCount: Int
  let checksPassed: Int
  let checksFailed: Int
  let crashes: [String]
  let failedRuns: [String]
  let firstError: ReproSummary.Highlight?
  let topErrors: [ReproSummary.Highlight]
  let markers: [ReproMarker]
  let runs: [ReproRunLink]
  let sources: [ReproSource]
}

private nonisolated struct RecordingLogsRPCResult: Encodable, Sendable {
  let sessionID: String
  let lines: [ReproLogLine]
  let text: String
  let totalLines: Int
}

private nonisolated struct RecordingFramesRPCParams: Decodable, Sendable {
  var id: String?
  var videoPath: String?
  var timestamps: [Double]?
  var moments: [String]?
  var maxWidth: Int?
  var maxDimension: Int?
  var jpegQuality: Double?
  var includeBase64: Bool?
  var outputDir: String?
}

private nonisolated struct ExtractedFrameRPCItem: Encodable, Sendable {
  let timestamp: Double
  let time: String
  let label: String?
  let width: Int
  let height: Int
  let mimeType: String
  let byteCount: Int
  let path: String?
  let jpegBase64: String?
}

private nonisolated struct RecordingFramesRPCResult: Encodable, Sendable {
  let sessionID: String?
  let videoPath: String
  let frames: [ExtractedFrameRPCItem]
}

private nonisolated struct RecordingContactSheetRPCParams: Decodable, Sendable {
  var id: String?
  var videoPath: String?
  var outputPath: String?
  var columns: Int?
  var rows: Int?
  var width: Int?
  var jpegQuality: Double?
  var includeBase64: Bool?
  var markers: [ContactSheetMarker]?
}

nonisolated struct ContactSheetRPCResult: Codable, Sendable {
  let outputPath: String?
  let width: Int
  let height: Int
  let columns: Int
  let rows: Int
  let videoDuration: Double
  let cells: [ContactSheetCell]
  let jpegBase64: String?
}

private nonisolated struct RecordingExportRPCParams: Decodable, Sendable {
  var id: String?
  var zip: Bool?
  var destination: String?
  var includeVideo: Bool?
}

private nonisolated struct RecordingExportRPCResult: Encodable, Sendable {
  let path: String
  let isZip: Bool
}

private nonisolated struct RecordingOpenRPCParams: Decodable, Sendable {
  var id: String?
  var videoPath: String?
}

private nonisolated struct RecordingOpenRPCResult: Encodable, Sendable {
  let opened: Bool
  let videoPath: String
}

private nonisolated struct PromoZoomSegmentInput: Decodable, Sendable {
  let segment: ZoomSegment

  private enum CodingKeys: String, CodingKey {
    case startTime, duration, endTime, zoomLevel, x, y, isEnabled
  }

  init(from decoder: Decoder) throws {
    if let full = try? ZoomSegment(from: decoder) {
      self.segment = full
      return
    }
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let startTime = try c.decode(TimeInterval.self, forKey: .startTime)
    let duration: TimeInterval
    if let d = try c.decodeIfPresent(TimeInterval.self, forKey: .duration) {
      duration = d
    } else if let end = try c.decodeIfPresent(TimeInterval.self, forKey: .endTime) {
      duration = max(ZoomSegment.minDuration, end - startTime)
    } else {
      duration = ZoomSegment.defaultDuration
    }
    let zoomLevel = CGFloat(try c.decodeIfPresent(Double.self, forKey: .zoomLevel) ?? Double(ZoomSegment.defaultZoomLevel))
    let x = CGFloat(try c.decodeIfPresent(Double.self, forKey: .x) ?? 0.5)
    let y = CGFloat(try c.decodeIfPresent(Double.self, forKey: .y) ?? 0.5)
    let isEnabled = try c.decodeIfPresent(Bool.self, forKey: .isEnabled) ?? true
    self.segment = ZoomSegment(
      startTime: startTime,
      duration: duration,
      zoomLevel: zoomLevel,
      zoomCenter: CGPoint(x: x, y: y),
      zoomType: .manual,
      isEnabled: isEnabled
    )
  }
}

private nonisolated struct PromoRenderRPCParams: Decodable, Sendable {
  var recordingId: String?
  var id: String?
  var includeContactSheetBase64: Bool?
  var includeContactSheet: Bool?

  var sourcePath: String?
  var recordingMetadataPath: String?
  var actionEvents: [PromoActionEvent]?
  var trimStart: Double?
  var trimEnd: Double?
  var speedSegments: [PromoSpeedSegment]?
  var zoomSegments: [PromoZoomSegmentInput]?
  var autoZoom: PromoAutoZoomOptions?
  var canvas: PromoCanvasSpec?
  var overlays: PromoOverlaySpec?

  var outputPath: String?
  var codec: PromoCodec?
  var quality: PromoQuality?
  var fps: Int?
  var fastStart: Bool?
  var audioMode: PromoAudioMode?

  var gifOutputPath: String?
  var gifFps: Int?
  var gifMaxWidth: Int?
  var gifDedupe: Bool?

  var contactSheetPath: String?
  var contactSheetColumns: Int?
  var contactSheetRows: Int?
  var contactSheetWidth: Int?
}

private nonisolated struct PromoRenderRPCResult: Encodable, Sendable {
  let outputPath: String?
  let gifPath: String?
  let contactSheetPath: String?
  let durationSeconds: Double
  let width: Int
  let height: Int
  let fps: Double
  let codec: String
  let fileSizeBytes: Int64?
  let gifSizeBytes: Int64?
  let frameCount: Int
  let zoomSegmentCount: Int
  let renderTimeMs: Int
  let keyFrames: [PromoCameraKeyframe]
  let contactSheetBase64: String?
}

private nonisolated struct UIOpenRPCParams: Decodable, Sendable {
  let surface: String
  var action: String?
  var mode: String?
}

private nonisolated struct UIOpenRPCResult: Encodable, Sendable {
  let opened: Bool
}

// MARK: - Hardened POSIX AF_UNIX Socket Engine (Off MainActor)

/// Nonisolated POSIX AF_UNIX NDJSON server engine.
/// Owns all socket descriptors, framing buffers, peer UID validation, and write queues
/// completely off `@MainActor`.
private nonisolated final class NativeControlSocketEngine: @unchecked Sendable {
  static let maxLineBytes = 16 * 1024 * 1024

  private final class ClientConnection: @unchecked Sendable {
    let fd: Int32
    let id: UInt64
    private let readQueue: DispatchQueue
    private let writeQueue: DispatchQueue
    private var readSource: DispatchSourceRead?
    private let stateLock = NSLock()
    private var closed = false
    private var didCloseFD = false
    private var buffer = Data()
    private var discardingLine = false
    private let onLine: @Sendable (Data, @escaping @Sendable (Data) -> Void) -> Void
    private let onClose: @Sendable (UInt64) -> Void

    init(
      fd: Int32,
      id: UInt64,
      onLine: @escaping @Sendable (Data, @escaping @Sendable (Data) -> Void) -> Void,
      onClose: @escaping @Sendable (UInt64) -> Void
    ) {
      self.fd = fd
      self.id = id
      self.readQueue = DispatchQueue(label: "Cinderdeck.NativeControl.read.\(id)", qos: .userInitiated)
      self.writeQueue = DispatchQueue(label: "Cinderdeck.NativeControl.write.\(id)", qos: .userInitiated)
      self.onLine = onLine
      self.onClose = onClose
    }

    func start() {
      let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: readQueue)
      source.setEventHandler { [weak self] in
        self?.handleReadable()
      }
      source.setCancelHandler { [weak self] in
        guard let self else { return }
        let fdToClose = self.fd
        let id = self.id
        let onClose = self.onClose
        self.writeQueue.async {
          self.stateLock.lock()
          let shouldClose = !self.didCloseFD
          self.didCloseFD = true
          self.closed = true
          self.stateLock.unlock()
          if shouldClose {
            Darwin.close(fdToClose)
          }
          onClose(id)
        }
      }
      stateLock.lock()
      readSource = source
      stateLock.unlock()
      source.resume()
    }

    func close() {
      stateLock.lock()
      if closed {
        stateLock.unlock()
        return
      }
      closed = true
      let source = readSource
      readSource = nil
      stateLock.unlock()
      source?.cancel()
    }

    func sendLine(_ jsonPayload: Data) {
      var frame = jsonPayload
      frame.append(0x0A)
      writeQueue.async { [weak self] in
        guard let self else { return }
        self.stateLock.lock()
        let isClosed = self.closed || self.didCloseFD
        self.stateLock.unlock()
        guard !isClosed else { return }
        if !Self.writeAll(fd: self.fd, data: frame) {
          self.close()
        }
      }
    }

    private func handleReadable() {
      var chunk = [UInt8](repeating: 0, count: 65_536)
      while true {
        let bytesRead = Darwin.read(fd, &chunk, chunk.count)
        if bytesRead > 0 {
          consume(bytes: chunk, count: bytesRead)
        } else if bytesRead == 0 {
          // Process any complete trailing line on clean half-close EOF.
          if !discardingLine, !buffer.isEmpty {
            let trimmed = stripTrailingCR(buffer)
            buffer.removeAll(keepingCapacity: false)
            if !trimmed.isEmpty {
              dispatchLine(trimmed)
            }
          }
          close()
          return
        } else {
          let err = errno
          if err == EINTR { continue }
          if err == EAGAIN || err == EWOULDBLOCK { return }
          close()
          return
        }
      }
    }

    private func consume(bytes: [UInt8], count: Int) {
      var sliceStart = 0
      for i in 0..<count {
        if bytes[i] == 0x0A { // '\n'
          if !discardingLine {
            let pieceLength = i - sliceStart
            if buffer.count + pieceLength > NativeControlSocketEngine.maxLineBytes {
              buffer.removeAll(keepingCapacity: true)
              sendOversizedError()
            } else {
              if pieceLength > 0 {
                buffer.append(contentsOf: bytes[sliceStart..<i])
              }
              let line = stripTrailingCR(buffer)
              buffer.removeAll(keepingCapacity: true)
              if !line.isEmpty {
                dispatchLine(line)
              }
            }
          } else {
            discardingLine = false
            buffer.removeAll(keepingCapacity: true)
            sendOversizedError()
          }
          sliceStart = i + 1
        }
      }

      if sliceStart < count && !discardingLine {
        let remaining = count - sliceStart
        if buffer.count + remaining > NativeControlSocketEngine.maxLineBytes {
          buffer.removeAll(keepingCapacity: true)
          discardingLine = true
        } else {
          buffer.append(contentsOf: bytes[sliceStart..<count])
        }
      }
    }

    private func stripTrailingCR(_ data: Data) -> Data {
      if data.last == 0x0D {
        return data.dropLast()
      }
      return data
    }

    private func sendOversizedError() {
      let errData = NativeControlJSON.encodeError(
        id: "",
        code: "invalid_request",
        message: "Request exceeds maximum frame size (16 MiB)"
      )
      sendLine(errData)
    }

    private func dispatchLine(_ line: Data) {
      onLine(line) { [weak self] responseData in
        self?.sendLine(responseData)
      }
    }

    private static func writeAll(fd: Int32, data: Data) -> Bool {
      return data.withUnsafeBytes { rawBuffer -> Bool in
        guard let base = rawBuffer.baseAddress else { return true }
        var totalWritten = 0
        let totalCount = rawBuffer.count
        while totalWritten < totalCount {
          let written = Darwin.write(fd, base.advanced(by: totalWritten), totalCount - totalWritten)
          if written > 0 {
            totalWritten += written
          } else if written == -1 {
            let err = errno
            if err == EINTR { continue }
            if err == EAGAIN || err == EWOULDBLOCK {
              var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
              let pollResult = Darwin.poll(&pfd, 1, 10_000)
              if pollResult > 0 && (pfd.revents & Int16(POLLOUT)) != 0 {
                continue
              }
              return false
            }
            return false
          } else {
            return false
          }
        }
        return true
      }
    }
  }

  private let socketPath: String
  private let acceptQueue = DispatchQueue(label: "Cinderdeck.NativeControl.accept", qos: .userInitiated)
  private let lock = NSLock()
  private var listenFD: Int32 = -1
  private var acceptSource: DispatchSourceRead?
  private var clients: [UInt64: ClientConnection] = [:]
  private var nextClientID: UInt64 = 1
  private var running = false
  private let onRequest: @Sendable (Data) async -> Data

  init(socketPath: String, onRequest: @escaping @Sendable (Data) async -> Data) {
    self.socketPath = socketPath
    self.onRequest = onRequest
  }

  deinit {
    stop()
  }

  var isRunning: Bool {
    lock.lock()
    defer { lock.unlock() }
    return running
  }

  func start() throws {
    lock.lock()
    if running {
      lock.unlock()
      return
    }
    lock.unlock()

    let socketURL = URL(fileURLWithPath: socketPath)
    let parentDir = socketURL.deletingLastPathComponent()
    try Self.prepareSecureParentDirectory(parentDir)

    var addr = sockaddr_un()
    let maxSunPath = MemoryLayout.size(ofValue: addr.sun_path)
    let pathBytes = Array(socketPath.utf8)
    guard pathBytes.count < maxSunPath else {
      throw CinderdeckRuntimeError.invalid(
        "AF_UNIX socket path exceeds \(maxSunPath - 1) UTF-8 bytes (\(pathBytes.count)): \(socketPath)"
      )
    }

    // Remove any stale socket file before bind.
    Darwin.unlink(socketPath)

    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
      throw CinderdeckRuntimeError.failed("socket(AF_UNIX) failed: errno \(errno)")
    }

    var closeOnFailure = true
    defer {
      if closeOnFailure {
        Darwin.close(fd)
      }
    }

    Self.configureSocketFlags(fd: fd, nonBlocking: true)

    addr.sun_family = sa_family_t(AF_UNIX)
    addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &addr.sun_path) { sunPathBuf in
      sunPathBuf.initializeMemory(as: UInt8.self, repeating: 0)
      for (idx, byte) in pathBytes.enumerated() {
        sunPathBuf[idx] = byte
      }
    }

    let bindResult = withUnsafePointer(to: &addr) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
        Darwin.bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard bindResult == 0 else {
      throw CinderdeckRuntimeError.failed("bind(\(socketPath)) failed: errno \(errno)")
    }

    guard Darwin.chmod(socketPath, 0o600) == 0 else {
      Darwin.unlink(socketPath)
      throw CinderdeckRuntimeError.failed("chmod(0600, \(socketPath)) failed: errno \(errno)")
    }

    guard Darwin.listen(fd, 32) == 0 else {
      Darwin.unlink(socketPath)
      throw CinderdeckRuntimeError.failed("listen(\(socketPath)) failed: errno \(errno)")
    }

    let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: acceptQueue)
    source.setEventHandler { [weak self] in
      self?.acceptPendingConnections()
    }
    source.setCancelHandler {
      Darwin.close(fd)
    }

    lock.lock()
    listenFD = fd
    acceptSource = source
    running = true
    lock.unlock()

    closeOnFailure = false
    source.resume()
  }

  func stop() {
    lock.lock()
    let source = acceptSource
    acceptSource = nil
    listenFD = -1
    let activeClients = Array(clients.values)
    clients.removeAll()
    let wasRunning = running
    running = false
    lock.unlock()

    source?.cancel()
    for client in activeClients {
      client.close()
    }
    if wasRunning {
      Darwin.unlink(socketPath)
    }
  }

  private func acceptPendingConnections() {
    lock.lock()
    let fd = listenFD
    let isActive = running
    lock.unlock()
    guard isActive, fd >= 0 else { return }

    let expectedUID = Darwin.getuid()

    while true {
      let clientFD = Darwin.accept(fd, nil, nil)
      if clientFD < 0 {
        let err = errno
        if err == EINTR { continue }
        if err == EAGAIN || err == EWOULDBLOCK { break }
        break
      }

      Self.configureSocketFlags(fd: clientFD, nonBlocking: true)

      var peerUID: uid_t = 0
      var peerGID: gid_t = 0
      guard Darwin.getpeereid(clientFD, &peerUID, &peerGID) == 0, peerUID == expectedUID else {
        Darwin.close(clientFD)
        continue
      }

      lock.lock()
      guard running else {
        lock.unlock()
        Darwin.close(clientFD)
        return
      }
      let clientID = nextClientID
      nextClientID += 1
      let handler = onRequest
      let connection = ClientConnection(
        fd: clientFD,
        id: clientID,
        onLine: { lineData, reply in
          Task.detached(priority: .userInitiated) {
            let response = await handler(lineData)
            reply(response)
          }
        },
        onClose: { [weak self] closedID in
          guard let self else { return }
          self.lock.lock()
          self.clients.removeValue(forKey: closedID)
          self.lock.unlock()
        }
      )
      clients[clientID] = connection
      lock.unlock()

      connection.start()
    }
  }

  private static func configureSocketFlags(fd: Int32, nonBlocking: Bool) {
    _ = Darwin.fcntl(fd, F_SETFD, FD_CLOEXEC)
    var one: Int32 = 1
    _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    if nonBlocking {
      let flags = Darwin.fcntl(fd, F_GETFL, 0)
      if flags >= 0 {
        _ = Darwin.fcntl(fd, F_SETFL, flags | O_NONBLOCK)
      }
    }
  }

  private static func prepareSecureParentDirectory(_ directoryURL: URL) throws {
    let fm = FileManager.default
    let path = directoryURL.path
    if !fm.fileExists(atPath: path) {
      try fm.createDirectory(
        at: directoryURL,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
      )
    }

    var st = stat()
    guard Darwin.lstat(path, &st) == 0 else {
      throw CinderdeckRuntimeError.failed("Could not stat socket directory \(path): errno \(errno)")
    }
    guard (st.st_mode & S_IFMT) == S_IFDIR else {
      throw CinderdeckRuntimeError.invalid("Socket parent path is not a regular directory: \(path)")
    }
    guard st.st_uid == Darwin.getuid() else {
      throw CinderdeckRuntimeError.invalid("Socket directory is not owned by current user: \(path)")
    }
    _ = Darwin.chmod(path, 0o700)
  }
}

// MARK: - CinderdeckNativeControlServer

@MainActor
final class CinderdeckNativeControlServer {
  nonisolated static let maxSafeSocketPathBytes = 96

  nonisolated static var defaultSocketFilename: String {
    #if DEBUG
    return "native-debug.sock"
    #else
    return "native.sock"
    #endif
  }

  nonisolated static var defaultDiscoveryURL: URL {
    StackControlPaths.directory.appendingPathComponent("native-control.json")
  }

  nonisolated static func defaultSocketURL(
    temporaryDirectory: String = NSTemporaryDirectory(),
    uid: uid_t = Darwin.getuid()
  ) -> URL {
    let filename = defaultSocketFilename
    let folderName = "cinderdeck-\(uid)"
    let preferred = URL(fileURLWithPath: temporaryDirectory, isDirectory: true)
      .appendingPathComponent(folderName, isDirectory: true)
      .appendingPathComponent(filename)
    if preferred.path.utf8.count <= maxSafeSocketPathBytes {
      return preferred
    }
    return URL(fileURLWithPath: "/tmp", isDirectory: true)
      .appendingPathComponent(folderName, isDirectory: true)
      .appendingPathComponent(filename)
  }

  nonisolated static func generateRandomTokenHex(byteCount: Int = 32) -> String {
    var bytes = [UInt8](repeating: 0, count: byteCount)
    let status = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
    if status != errSecSuccess {
      var rng = SystemRandomNumberGenerator()
      for i in 0..<byteCount {
        bytes[i] = UInt8.random(in: 0...255, using: &rng)
      }
    }
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  static let shared = CinderdeckNativeControlServer(
    socketURL: defaultSocketURL(),
    token: nil,
    discoveryURL: defaultDiscoveryURL
  )

  let socketURL: URL
  let token: String
  private let discoveryURL: URL?
  private var engine: NativeControlSocketEngine?

  var isRunning: Bool {
    engine?.isRunning == true
  }

  init(
    socketURL: URL = CinderdeckNativeControlServer.defaultSocketURL(),
    token: String? = nil,
    discoveryURL: URL? = nil
  ) {
    self.socketURL = socketURL
    self.token = token ?? Self.generateRandomTokenHex(byteCount: 32)
    self.discoveryURL = discoveryURL
  }

  // No actor-bound cleanup: avoid Swift 6.2 main-actor deinit back-deployment shim.
  nonisolated deinit {}

  func start() throws {
    guard !isRunning else { return }

    let expectedToken = self.token
    let engine = NativeControlSocketEngine(socketPath: socketURL.path) { [weak self] lineData in
      guard let self else {
        return NativeControlJSON.encodeError(id: "", code: "failed", message: "Native control server stopped")
      }
      return await self.handleRawLine(lineData, expectedToken: expectedToken)
    }

    try engine.start()
    self.engine = engine

    if let discoveryURL {
      do {
        try writeDiscoveryFile(to: discoveryURL)
      } catch {
        DiagnosticLogger.shared.logError(
          .lifecycle,
          error,
          "Failed to write native control discovery file",
          context: ["path": discoveryURL.path]
        )
      }
    }

    DiagnosticLogger.shared.log(
      .info,
      .lifecycle,
      "Native control server listening",
      context: ["socket": socketURL.path]
    )
  }

  func stop() {
    engine?.stop()
    engine = nil
    removeDiscoveryFileIfOwned()
  }

  // MARK: - Discovery File Management

  private func writeDiscoveryFile(to url: URL) throws {
    let parent = url.deletingLastPathComponent()
    try FileManager.default.createDirectory(
      at: parent,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    let info = NativeControlDiscoveryInfo(
      socketPath: socketURL.path,
      token: token,
      pid: ProcessInfo.processInfo.processIdentifier,
      bundleId: Bundle.main.bundleIdentifier ?? "com.cinderdeck.app"
    )
    let data = try NativeControlJSON.encoder().encode(info)
    try data.write(to: url, options: .atomic)
    _ = Darwin.chmod(url.path, 0o600)
  }

  private func removeDiscoveryFileIfOwned() {
    guard let discoveryURL else { return }
    let fm = FileManager.default
    guard fm.fileExists(atPath: discoveryURL.path) else { return }
    // Only remove if this instance wrote it (matching socketPath & pid) so a newer instance isn't clobbered.
    if let data = try? Data(contentsOf: discoveryURL),
       let existing = try? JSONDecoder().decode(NativeControlDiscoveryInfo.self, from: data) {
      let myPID = ProcessInfo.processInfo.processIdentifier
      guard existing.pid == myPID && existing.socketPath == socketURL.path else { return }
    }
    try? fm.removeItem(at: discoveryURL)
  }

  // MARK: - Request Parsing & Auth (Off MainActor)

  private nonisolated func handleRawLine(_ lineData: Data, expectedToken: String) async -> Data {
    let request: NativeControlRequestEnvelope
    do {
      request = try NativeControlJSON.decoder().decode(NativeControlRequestEnvelope.self, from: lineData)
    } catch {
      return NativeControlJSON.encodeError(
        id: "",
        code: "invalid_request",
        message: "Malformed JSON request: \(error.localizedDescription)"
      )
    }

    guard let providedToken = request.token,
          Self.constantTimeEquals(providedToken, expectedToken) else {
      return NativeControlJSON.encodeError(
        id: request.id,
        code: "unauthorized",
        message: "Invalid native control token"
      )
    }

    let method = request.method.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !method.isEmpty else {
      return NativeControlJSON.encodeError(
        id: request.id,
        code: "invalid_request",
        message: "Request method must not be empty"
      )
    }

    do {
      return try await dispatch(id: request.id, method: method, params: request.params)
    } catch {
      let mapped = Self.mapError(error, method: method)
      return NativeControlJSON.encodeError(id: request.id, code: mapped.code, message: mapped.message)
    }
  }

  nonisolated static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
    let a = Array(lhs.utf8)
    let b = Array(rhs.utf8)
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<a.count {
      diff |= a[i] ^ b[i]
    }
    return diff == 0
  }

  // MARK: - 21-Method RPC Dispatch

  private nonisolated func dispatch(id: String, method: String, params: JSONValue?) async throws -> Data {
    switch method {
    case "ping":
      let result = PingRPCResult(
        ok: true,
        pid: Int(ProcessInfo.processInfo.processIdentifier),
        bundleId: Bundle.main.bundleIdentifier ?? "com.cinderdeck.app",
        version: (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.0.0"
      )
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "status":
      let status = await MainActor.run {
        ProgrammaticCaptureService.shared.status()
      }
      return NativeControlJSON.encodeSuccess(id: id, result: status)

    case "windows.list":
      let req = try NativeControlJSON.decodeParams(WindowsListRPCParams.self, from: params)
      let windows = try await ProgrammaticCaptureService.shared.listWindows(
        query: req.query,
        includeOffscreen: req.includeOffscreen ?? false,
        excludeOwnApplication: req.excludeOwnApplication ?? true
      )
      return NativeControlJSON.encodeSuccess(id: id, result: WindowsListRPCResult(windows: windows))

    case "capture.screenshot":
      let normalized = try await Self.normalizeScreenshotParams(params)
      let req = try NativeControlJSON.decodeParams(ProgrammaticScreenshotRequest.self, from: normalized)
      let result = try await ProgrammaticCaptureService.shared.captureScreenshot(req)
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.start":
      let normalized = Self.normalizeKeyAliases(
        params,
        aliases: [
          "windowId": "windowID",
          "displayId": "displayID",
          "headlessUrl": "headlessURL",
          "pageId": "pageID",
          "exceptedWindowIds": "exceptedWindowIDs",
        ]
      )
      let req = try NativeControlJSON.decodeParams(ProgrammaticRecordingStartRequest.self, from: normalized)
      let result = try await ProgrammaticCaptureService.shared.startRecording(req)
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.stop":
      let stop = try await ProgrammaticCaptureService.shared.stopRecording()
      let metadataPath = stop.videoPath.flatMap { Self.resolveRecordingMetadataPath(for: $0) }
      let result = RecordingStopRPCResult(
        sessionID: stop.sessionID,
        title: stop.title,
        status: stop.status,
        duration: stop.duration,
        videoPath: stop.videoPath,
        logFile: stop.logFile,
        lineCount: stop.lineCount,
        errorCount: stop.errorCount,
        warningCount: stop.warningCount,
        markerCount: stop.markerCount,
        recordingMetadataPath: metadataPath
      )
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.cancel":
      let result = try await ProgrammaticCaptureService.shared.cancelRecording()
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.pause":
      let result = try await ProgrammaticCaptureService.shared.pauseRecording()
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.resume":
      let result = try await ProgrammaticCaptureService.shared.resumeRecording()
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.mark":
      var req = try NativeControlJSON.decodeParams(ProgrammaticMarkRequest.self, from: params)
      if req.sessionQuery == nil {
        req.sessionQuery = params?["id"]?.stringValue ?? params?["session"]?.stringValue
      }
      let result = try await ProgrammaticCaptureService.shared.mark(req)
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.appendLogs":
      let req = try Self.decodeAppendLogsParams(params)
      let result = try await ProgrammaticCaptureService.shared.appendLogs(req)
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.injectEvent":
      let event = try NativeControlJSON.decodeParams(ProgrammaticTelemetryEvent.self, from: params)
      let active = await MainActor.run { () -> Bool in
        ProgrammaticCaptureService.shared.injectTelemetry(event)
        return ScreenRecordingManager.shared.isRecording || ReproRecordingController.shared.ownsRecording
      }
      return NativeControlJSON.encodeSuccess(
        id: id,
        result: RecordingInjectEventRPCResult(accepted: true, active: active)
      )

    case "recording.list":
      let req = try NativeControlJSON.decodeParams(RecordingListRPCParams.self, from: params)
      let limit = min(max(req.limit ?? 30, 1), 500)
      let items = await MainActor.run { () -> [RecordingListItem] in
        let recorder = ReproRecorder.shared
        recorder.start()
        return recorder.sessions.prefix(limit).map { session in
          let summary = ReproSummary(session: session, lines: [])
          return RecordingListItem(
            id: session.id.uuidString,
            title: session.title,
            status: session.status.rawValue,
            verdict: summary.verdict.rawValue,
            headline: summary.headline,
            recordedAt: session.createdAt,
            duration: session.duration,
            videoPath: session.videoPath,
            logFile: session.logFile,
            errorCount: session.errorCount,
            warningCount: session.warningCount,
            markerCount: session.markers.count,
            capture: session.capture
          )
        }
      }
      return NativeControlJSON.encodeSuccess(id: id, result: RecordingListRPCResult(sessions: items))

    case "recording.summary":
      let req = try NativeControlJSON.decodeParams(RecordingSummaryRPCParams.self, from: params)
      let session = try await Self.resolveSession(id: req.id)
      let lines = await ReproRecorder.shared.lines(for: session.id)
      let logFile = await ReproRecorder.shared.logFileURL(for: session)?.path ?? session.logFile
      let summary = ReproSummary(session: session, lines: lines)
      let metadataPath = session.videoPath.flatMap { Self.resolveRecordingMetadataPath(for: $0) }
      let result = RecordingSummaryRPCResult(
        id: session.id.uuidString,
        title: session.title,
        status: session.status.rawValue,
        origin: session.origin.rawValue,
        actor: session.actor.label,
        recordedAt: session.createdAt,
        endedAt: session.endedAt,
        duration: session.duration,
        videoPath: session.videoPath,
        logFile: logFile,
        recordingMetadataPath: metadataPath,
        verdict: summary.verdict.rawValue,
        headline: summary.headline,
        capture: session.capture,
        note: session.detail,
        lineCount: session.lineCount,
        errorCount: session.errorCount,
        warningCount: session.warningCount,
        checksPassed: summary.checksPassed,
        checksFailed: summary.checksFailed,
        crashes: summary.crashes,
        failedRuns: summary.failedRuns,
        firstError: summary.firstError,
        topErrors: summary.topErrors,
        markers: session.markers,
        runs: session.runs,
        sources: session.sources
      )
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.logs":
      let result = try await Self.handleRecordingLogs(params: params)
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.frames":
      let req = try NativeControlJSON.decodeParams(RecordingFramesRPCParams.self, from: params)
      let result = try await Self.handleRecordingFrames(req)
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.contactSheet":
      let req = try NativeControlJSON.decodeParams(RecordingContactSheetRPCParams.self, from: params)
      let result = try await Self.handleRecordingContactSheet(req)
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "recording.export":
      let req = try NativeControlJSON.decodeParams(RecordingExportRPCParams.self, from: params)
      let session = try await Self.resolveSession(id: req.id)
      let destinationURL: URL?
      if let rawDest = req.destination?.trimmingCharacters(in: .whitespacesAndNewlines), !rawDest.isEmpty {
        guard rawDest.hasPrefix("/") else {
          throw CinderdeckRuntimeError.invalid("destination must be an absolute path")
        }
        destinationURL = URL(fileURLWithPath: rawDest, isDirectory: true)
      } else {
        destinationURL = nil
      }
      let zip = req.zip ?? false
      let exportedURL = try await ReproExport.export(
        session,
        to: destinationURL,
        zip: zip,
        includeVideo: req.includeVideo ?? true
      )
      return NativeControlJSON.encodeSuccess(
        id: id,
        result: RecordingExportRPCResult(path: exportedURL.path, isZip: zip)
      )

    case "recording.open":
      let req = try NativeControlJSON.decodeParams(RecordingOpenRPCParams.self, from: params)
      let resolvedPath: String
      if let explicitPath = req.videoPath?.trimmingCharacters(in: .whitespacesAndNewlines), !explicitPath.isEmpty {
        resolvedPath = explicitPath
      } else {
        let session = try await Self.resolveSession(id: req.id)
        guard let sessionVideo = session.videoPath, !sessionVideo.isEmpty else {
          throw CinderdeckRuntimeError.notFound("Recording \(session.id.uuidString) has no video file")
        }
        resolvedPath = sessionVideo
      }
      guard FileManager.default.fileExists(atPath: resolvedPath) else {
        throw CinderdeckRuntimeError.notFound("Video file not found at \(resolvedPath)")
      }
      let url = URL(fileURLWithPath: resolvedPath)
      await MainActor.run {
        VideoEditorManager.shared.openEditor(for: url)
      }
      return NativeControlJSON.encodeSuccess(
        id: id,
        result: RecordingOpenRPCResult(opened: true, videoPath: resolvedPath)
      )

    case "promo.render":
      let req = try NativeControlJSON.decodeParams(PromoRenderRPCParams.self, from: params)
      let result = try await Self.handlePromoRender(req)
      return NativeControlJSON.encodeSuccess(id: id, result: result)

    case "ui.open":
      let req = try NativeControlJSON.decodeParams(UIOpenRPCParams.self, from: params)
      let normalizedPayload: [String: Any]
      if let resolvedMode = req.mode ?? req.action {
        normalizedPayload = ["surface": req.surface, "mode": resolvedMode]
      } else {
        normalizedPayload = ["surface": req.surface]
      }
      let encoded = try JSONSerialization.data(withJSONObject: normalizedPayload)
      let uiRequest = try CinderdeckRuntimeUIRequest.decode(encoded)
      try await MainActor.run {
        try CinderdeckRuntimeNativeUI.open(uiRequest)
      }
      return NativeControlJSON.encodeSuccess(id: id, result: UIOpenRPCResult(opened: true))

    default:
      return NativeControlJSON.encodeError(
        id: id,
        code: "unknown_method",
        message: "Unknown native control method \"\(method)\""
      )
    }
  }

  // MARK: - Method Implementations

  private nonisolated static func resolveSession(id rawID: String?) async throws -> ReproSession {
    let normalized = rawID?.trimmingCharacters(in: .whitespacesAndNewlines)
    let query: String? = (normalized == nil || normalized!.isEmpty || normalized!.lowercased() == "latest")
      ? nil
      : normalized
    return try await MainActor.run {
      let recorder = ReproRecorder.shared
      recorder.start()
      return try recorder.resolve(query)
    }
  }

  private nonisolated static func normalizeKeyAliases(
    _ params: JSONValue?,
    aliases: [String: String]
  ) -> JSONValue? {
    guard case .object(var dict) = params else { return params }
    for (alias, canonical) in aliases {
      if dict[canonical] == nil, let value = dict.removeValue(forKey: alias) {
        dict[canonical] = value
      }
    }
    return .object(dict)
  }

  private nonisolated static func normalizeScreenshotParams(_ params: JSONValue?) async throws -> JSONValue? {
    var normalized = normalizeKeyAliases(
      params,
      aliases: [
        "windowId": "windowID",
        "displayId": "displayID",
      ]
    )
    if case .object(var dict) = normalized, dict["target"]?.stringValue == "active_window" {
      if dict["windowID"] == nil && dict["window"] == nil {
        let excludeOwn = dict["excludeOwnApplication"]?.boolValue ?? true
        let windows = try await ProgrammaticCaptureService.shared.listWindows(
          query: nil,
          includeOffscreen: false,
          excludeOwnApplication: excludeOwn
        )
        guard let activeWindow = windows.first else {
          throw CinderdeckRuntimeError.notFound("No visible active window found to capture")
        }
        dict["windowID"] = .number(Double(activeWindow.windowID))
      }
      dict["target"] = .string("window")
      normalized = .object(dict)
    }
    return normalized
  }

  private nonisolated static func decodeAppendLogsParams(_ params: JSONValue?) throws -> ProgrammaticAppendLogsRequest {
    guard let obj = params?.objectValue else {
      throw CinderdeckRuntimeError.invalid("recording.appendLogs requires an object with lines")
    }
    let rawSource = obj["source"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
    let source = (rawSource?.isEmpty == false) ? rawSource! : "agent"
    guard let rawLines = obj["lines"]?.arrayValue else {
      throw CinderdeckRuntimeError.invalid("recording.appendLogs requires a lines array")
    }

    var parsedLines: [ProgrammaticAppendLogsRequest.Line] = []
    parsedLines.reserveCapacity(rawLines.count)
    for item in rawLines {
      if let text = item.stringValue {
        parsedLines.append(ProgrammaticAppendLogsRequest.Line(text: text))
      } else {
        let parsed = try NativeControlJSON.decodeParams(ProgrammaticAppendLogsRequest.Line.self, from: item)
        parsedLines.append(parsed)
      }
    }

    let sessionQuery = obj["sessionQuery"]?.stringValue
      ?? obj["id"]?.stringValue
      ?? obj["session"]?.stringValue
    return ProgrammaticAppendLogsRequest(source: source, lines: parsedLines, sessionQuery: sessionQuery)
  }

  private nonisolated static func handleRecordingLogs(params: JSONValue?) async throws -> RecordingLogsRPCResult {
    let obj = params?.objectValue ?? [:]
    let session = try await resolveSession(id: obj["id"]?.stringValue)
    let allLines = await ReproRecorder.shared.lines(for: session.id)

    func parseTimeParam(_ key: String) throws -> Double? {
      guard let value = obj[key], value != .null else { return nil }
      if let number = value.doubleValue, number.isFinite {
        return max(0, number)
      }
      if let text = value.stringValue {
        guard let parsed = ReproFormat.parseTime(text) else {
          throw CinderdeckRuntimeError.invalid("Invalid time value for \(key): \(text)")
        }
        return parsed
      }
      throw CinderdeckRuntimeError.invalid("\(key) must be a number of seconds or timestamp string")
    }

    let around = try parseTimeParam("around")
    let span = obj["span"]?.doubleValue ?? 5.0
    let explicitFrom = try parseTimeParam("from")
    let explicitTo = try parseTimeParam("to")

    var query: ReproLogQuery
    if let around {
      query = ReproLogQuery.around(around, window: max(0, span))
      if let explicitFrom { query.from = explicitFrom }
      if let explicitTo { query.to = explicitTo }
    } else {
      query = ReproLogQuery(from: explicitFrom, to: explicitTo)
    }

    if let rawLevel = obj["level"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       !rawLevel.isEmpty {
      guard let level = ReproLogLevel(rawValue: rawLevel) else {
        throw CinderdeckRuntimeError.invalid("Invalid log level \"\(rawLevel)\". Use debug, info, warning, or error.")
      }
      query.minimumLevel = level
    }

    if let source = obj["source"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !source.isEmpty {
      query.sources.insert(source)
    }
    if let sourcesArray = obj["sources"]?.arrayValue {
      for entry in sourcesArray {
        if let s = entry.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
          query.sources.insert(s)
        }
      }
    }

    if let grep = obj["grep"]?.stringValue, !grep.isEmpty {
      query.text = grep
    }
    if let includeOffscreen = obj["includeOffscreen"]?.boolValue {
      query.includeOffscreen = includeOffscreen
    }
    query.limit = min(max(obj["limit"]?.intValue ?? 200, 1), 5000)

    let matched = query.filter(allLines, session: session)
    let text = matched.map { ReproReport.logLine($0, session: session) }.joined(separator: "\n")
    return RecordingLogsRPCResult(
      sessionID: session.id.uuidString,
      lines: matched,
      text: text,
      totalLines: allLines.count
    )
  }

  private nonisolated static func handleRecordingFrames(_ req: RecordingFramesRPCParams) async throws -> RecordingFramesRPCResult {
    let session: ReproSession?
    let videoPath: String
    if let explicitVideo = req.videoPath?.trimmingCharacters(in: .whitespacesAndNewlines), !explicitVideo.isEmpty {
      videoPath = explicitVideo
      session = await MainActor.run {
        let recorder = ReproRecorder.shared
        recorder.start()
        return recorder.session(forVideo: URL(fileURLWithPath: explicitVideo))
      }
    } else {
      let resolved = try await resolveSession(id: req.id)
      guard let path = resolved.videoPath, !path.isEmpty else {
        throw CinderdeckRuntimeError.notFound("Recording \(resolved.id.uuidString) has no video file")
      }
      session = resolved
      videoPath = path
    }

    let videoURL = URL(fileURLWithPath: videoPath)
    guard FileManager.default.fileExists(atPath: videoURL.path) else {
      throw CinderdeckRuntimeError.notFound("Video file not found at \(videoPath)")
    }

    let asset = AVURLAsset(url: videoURL)
    let loadedDuration = try await asset.load(.duration).seconds
    let duration = (loadedDuration.isFinite && loadedDuration > 0) ? loadedDuration : (session?.duration ?? 0)

    let lines: [ReproLogLine]
    if let session, req.moments != nil || (req.timestamps == nil && req.moments == nil) {
      lines = await ReproRecorder.shared.lines(for: session.id)
    } else {
      lines = []
    }

    struct RequestedTarget: Sendable {
      let order: Int
      let timestamp: Double
      let label: String?
    }

    var targets: [RequestedTarget] = []
    if let timestamps = req.timestamps {
      for t in timestamps where t.isFinite {
        targets.append(RequestedTarget(order: targets.count, timestamp: max(0, t), label: nil))
      }
    }

    if let moments = req.moments {
      for rawMoment in moments {
        let resolved = try resolveMoment(rawMoment, session: session, lines: lines, duration: duration)
        targets.append(RequestedTarget(order: targets.count, timestamp: resolved.t, label: resolved.label))
      }
    }

    if targets.isEmpty {
      if let session {
        let autoMoments = ReproBundleExporter.frameMoments(session, lines: lines)
        if !autoMoments.isEmpty {
          for moment in autoMoments {
            targets.append(RequestedTarget(order: targets.count, timestamp: moment.t, label: moment.label))
          }
        } else {
          targets.append(RequestedTarget(order: 0, timestamp: 0, label: "start"))
          if duration > 0.2 {
            targets.append(RequestedTarget(order: 1, timestamp: max(duration - 0.05, 0), label: "end"))
          }
        }
      } else {
        targets.append(RequestedTarget(order: 0, timestamp: 0, label: "start"))
      }
    }

    let maxWidth = max(64, req.maxWidth ?? req.maxDimension ?? 960)
    let jpegQuality = min(max(req.jpegQuality ?? 0.85, 0.1), 1.0)
    let includeBase64 = req.includeBase64 ?? true

    // Sort targets by timestamp to match VideoQAService.extractFrames output order cleanly.
    let sortedTargets = targets.sorted {
      $0.timestamp == $1.timestamp ? $0.order < $1.order : $0.timestamp < $1.timestamp
    }
    let extracted = try await VideoQAService.extractFrames(
      videoURL: videoURL,
      timestamps: sortedTargets.map(\.timestamp),
      maxWidth: maxWidth,
      jpegQuality: jpegQuality
    )

    let outputDirectory: URL?
    if let rawDir = req.outputDir?.trimmingCharacters(in: .whitespacesAndNewlines), !rawDir.isEmpty {
      guard rawDir.hasPrefix("/") else {
        throw CinderdeckRuntimeError.invalid("outputDir must be an absolute path")
      }
      outputDirectory = URL(fileURLWithPath: rawDir, isDirectory: true)
    } else if let session {
      outputDirectory = ReproStore.shared.framesFolder(session.id)
    } else if !includeBase64 {
      outputDirectory = FileManager.default.temporaryDirectory
        .appendingPathComponent("cinderdeck-frames-\(UUID().uuidString)", isDirectory: true)
    } else {
      outputDirectory = nil
    }

    if let outputDirectory {
      try FileManager.default.createDirectory(
        at: outputDirectory,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
      )
    }

    var paired: [(order: Int, item: ExtractedFrameRPCItem)] = []
    paired.reserveCapacity(extracted.count)

    for (idx, frame) in extracted.enumerated() {
      let target = idx < sortedTargets.count
        ? sortedTargets[idx]
        : RequestedTarget(order: idx, timestamp: frame.timestamp, label: nil)

      var writtenPath: String?
      if let outputDirectory {
        let slug = target.label.map { "-" + ReproReport.slug($0, fallback: "moment") } ?? ""
        let fileName = String(format: "frame-%02d-%dms%@.jpg", target.order + 1, Int((frame.timestamp * 1000).rounded()), slug)
        let destURL = outputDirectory.appendingPathComponent(fileName)
        try frame.jpegData.write(to: destURL, options: .atomic)
        writtenPath = destURL.path
      }

      let item = ExtractedFrameRPCItem(
        timestamp: frame.timestamp,
        time: ReproFormat.timestamp(frame.timestamp),
        label: target.label,
        width: frame.width,
        height: frame.height,
        mimeType: "image/jpeg",
        byteCount: frame.jpegData.count,
        path: writtenPath,
        jpegBase64: includeBase64 ? frame.jpegData.base64EncodedString() : nil
      )
      paired.append((order: target.order, item: item))
    }

    let orderedFrames = paired.sorted { $0.order < $1.order }.map(\.item)
    return RecordingFramesRPCResult(
      sessionID: session?.id.uuidString,
      videoPath: videoPath,
      frames: orderedFrames
    )
  }

  private nonisolated static func resolveMoment(
    _ raw: String,
    session: ReproSession?,
    lines: [ReproLogLine],
    duration: Double
  ) throws -> (t: Double, label: String?) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = trimmed.lowercased()
    switch lower {
    case "start":
      return (0.0, "start")
    case "end":
      return (max(duration - 0.05, 0.0), "end")
    case "mid", "middle":
      return (max(duration * 0.5, 0.0), "middle")
    case "first_error", "first-error":
      if let firstID = session?.firstErrorLine, let line = lines.first(where: { $0.id == firstID }) {
        return (line.t, "first_error")
      }
      if let line = lines.first(where: { $0.level == .error && !$0.isPreRoll }) {
        return (line.t, "first_error")
      }
      throw CinderdeckRuntimeError.notFound("No error line found in recording for moment \"\(trimmed)\"")
    case "last_error", "last-error":
      if let line = lines.last(where: { $0.level == .error && !$0.isPreRoll }) {
        return (line.t, "last_error")
      }
      throw CinderdeckRuntimeError.notFound("No error line found in recording for moment \"\(trimmed)\"")
    default:
      if lower.hasPrefix("marker:") {
        let prefix = String(trimmed.dropFirst("marker:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prefix.isEmpty else {
          throw CinderdeckRuntimeError.invalid("marker: moment requires a label prefix")
        }
        guard let markers = session?.markers, !markers.isEmpty else {
          throw CinderdeckRuntimeError.notFound("Recording has no markers to match \"\(prefix)\"")
        }
        let lowerPrefix = prefix.lowercased()
        let match = markers.first(where: { $0.label.lowercased().hasPrefix(lowerPrefix) })
          ?? markers.first(where: { $0.label.lowercased().contains(lowerPrefix) })
        guard let match else {
          throw CinderdeckRuntimeError.notFound("No marker matching \"\(prefix)\"")
        }
        return (match.t, match.label)
      }
      if let seconds = ReproFormat.parseTime(trimmed) {
        return (seconds, nil)
      }
      throw CinderdeckRuntimeError.invalid(
        "Unrecognized frame moment \"\(trimmed)\". Use start, end, middle, first_error, last_error, marker:<prefix>, or seconds."
      )
    }
  }

  private nonisolated static func handleRecordingContactSheet(
    _ req: RecordingContactSheetRPCParams
  ) async throws -> ContactSheetRPCResult {
    let session: ReproSession?
    let videoPath: String
    if let explicitVideo = req.videoPath?.trimmingCharacters(in: .whitespacesAndNewlines), !explicitVideo.isEmpty {
      videoPath = explicitVideo
      session = await MainActor.run {
        let recorder = ReproRecorder.shared
        recorder.start()
        return recorder.session(forVideo: URL(fileURLWithPath: explicitVideo))
      }
    } else {
      let resolved = try await resolveSession(id: req.id)
      guard let path = resolved.videoPath, !path.isEmpty else {
        throw CinderdeckRuntimeError.notFound("Recording \(resolved.id.uuidString) has no video file")
      }
      session = resolved
      videoPath = path
    }

    let videoURL = URL(fileURLWithPath: videoPath)
    guard FileManager.default.fileExists(atPath: videoURL.path) else {
      throw CinderdeckRuntimeError.notFound("Video file not found at \(videoPath)")
    }

    let outputURL: URL?
    if let rawOut = req.outputPath?.trimmingCharacters(in: .whitespacesAndNewlines), !rawOut.isEmpty {
      guard rawOut.hasPrefix("/") else {
        throw CinderdeckRuntimeError.invalid("outputPath must be an absolute path")
      }
      outputURL = URL(fileURLWithPath: rawOut)
    } else {
      outputURL = nil
    }

    let markers: [ContactSheetMarker]
    if let explicitMarkers = req.markers {
      markers = explicitMarkers
    } else if let session {
      markers = session.markers.map { ContactSheetMarker(time: $0.t, label: $0.label) }
    } else {
      markers = []
    }

    let sheet = try await Task.detached(priority: .userInitiated) {
      try await VideoQAService.generateContactSheet(
        videoURL: videoURL,
        outputURL: outputURL,
        columns: req.columns ?? 4,
        rows: req.rows ?? 3,
        width: req.width ?? 1440,
        jpegQuality: req.jpegQuality ?? 0.86,
        markers: markers
      )
    }.value

    let includeBase64 = req.includeBase64 ?? true
    return ContactSheetRPCResult(
      outputPath: sheet.outputURL?.path,
      width: sheet.width,
      height: sheet.height,
      columns: sheet.columns,
      rows: sheet.rows,
      videoDuration: sheet.videoDuration,
      cells: sheet.cells,
      jpegBase64: includeBase64 ? sheet.jpegData.base64EncodedString() : nil
    )
  }

  private nonisolated static func handlePromoRender(_ req: PromoRenderRPCParams) async throws -> PromoRenderRPCResult {
    let resolvedSourcePath: String
    if let explicitSource = req.sourcePath?.trimmingCharacters(in: .whitespacesAndNewlines), !explicitSource.isEmpty {
      resolvedSourcePath = explicitSource
    } else if req.recordingId != nil || req.id != nil {
      let session = try await resolveSession(id: req.recordingId ?? req.id)
      guard let videoPath = session.videoPath, !videoPath.isEmpty else {
        throw CinderdeckRuntimeError.notFound("Recording \(session.id.uuidString) has no video file")
      }
      resolvedSourcePath = videoPath
    } else {
      throw CinderdeckRuntimeError.invalid("promo.render requires sourcePath or recordingId")
    }

    let resolvedMetadataPath: String?
    if let explicitMeta = req.recordingMetadataPath?.trimmingCharacters(in: .whitespacesAndNewlines), !explicitMeta.isEmpty {
      resolvedMetadataPath = explicitMeta
    } else {
      resolvedMetadataPath = resolveRecordingMetadataPath(for: resolvedSourcePath)
    }

    let resolvedOutputPath: String?
    if req.outputPath == nil && req.gifOutputPath == nil && req.contactSheetPath == nil {
      let sourceURL = URL(fileURLWithPath: resolvedSourcePath)
      let stem = sourceURL.deletingPathExtension().lastPathComponent
      let dir = sourceURL.deletingLastPathComponent()
      var candidate = dir.appendingPathComponent("\(stem)-promo.mp4")
      if FileManager.default.fileExists(atPath: candidate.path) {
        let stamp = Int(Date().timeIntervalSince1970)
        candidate = dir.appendingPathComponent("\(stem)-promo-\(stamp).mp4")
      }
      resolvedOutputPath = candidate.path
    } else {
      resolvedOutputPath = req.outputPath
    }

    let spec = PromoRenderSpec(
      sourcePath: resolvedSourcePath,
      recordingMetadataPath: resolvedMetadataPath,
      actionEvents: req.actionEvents,
      trimStart: req.trimStart,
      trimEnd: req.trimEnd,
      speedSegments: req.speedSegments,
      zoomSegments: req.zoomSegments?.map(\.segment),
      autoZoom: req.autoZoom,
      canvas: req.canvas,
      overlays: req.overlays,
      outputPath: resolvedOutputPath,
      codec: req.codec ?? .auto,
      quality: req.quality ?? .high,
      fps: req.fps,
      fastStart: req.fastStart ?? true,
      audioMode: req.audioMode ?? .keep,
      gifOutputPath: req.gifOutputPath,
      gifFps: req.gifFps,
      gifMaxWidth: req.gifMaxWidth,
      gifDedupe: req.gifDedupe,
      contactSheetPath: req.contactSheetPath,
      contactSheetColumns: req.contactSheetColumns,
      contactSheetRows: req.contactSheetRows,
      contactSheetWidth: req.contactSheetWidth
    )

    let renderResult = try await Task.detached(priority: .userInitiated) {
      try await PromoRenderEngine.render(spec: spec)
    }.value

    let wantsContactSheetBase64 = (req.includeContactSheetBase64 ?? req.includeContactSheet) == true
    var contactSheetBase64: String?
    if wantsContactSheetBase64 {
      if let sheetPath = renderResult.contactSheetPath,
         let jpegData = try? Data(contentsOf: URL(fileURLWithPath: sheetPath)) {
        contactSheetBase64 = jpegData.base64EncodedString()
      } else if let outputPath = renderResult.outputPath,
                FileManager.default.fileExists(atPath: outputPath) {
        let inMemorySheet = try await Task.detached(priority: .userInitiated) {
          try await VideoQAService.generateContactSheet(
            videoURL: URL(fileURLWithPath: outputPath),
            outputURL: nil,
            columns: spec.contactSheetColumns ?? 4,
            rows: spec.contactSheetRows ?? 3,
            width: spec.contactSheetWidth ?? 1440
          )
        }.value
        contactSheetBase64 = inMemorySheet.jpegData.base64EncodedString()
      }
    }

    return PromoRenderRPCResult(
      outputPath: renderResult.outputPath,
      gifPath: renderResult.gifPath,
      contactSheetPath: renderResult.contactSheetPath,
      durationSeconds: renderResult.durationSeconds,
      width: renderResult.width,
      height: renderResult.height,
      fps: renderResult.fps,
      codec: renderResult.codec,
      fileSizeBytes: renderResult.fileSizeBytes,
      gifSizeBytes: renderResult.gifSizeBytes,
      frameCount: renderResult.frameCount,
      zoomSegmentCount: renderResult.zoomSegmentCount,
      renderTimeMs: renderResult.renderTimeMs,
      keyFrames: renderResult.keyFrames,
      contactSheetBase64: contactSheetBase64
    )
  }

  // MARK: - RecordingMetadata Entry Path Lookup (Read-Only)

  private nonisolated struct MetadataIndexSnapshot: Decodable, Sendable {
    struct Entry: Decodable, Sendable {
      let id: UUID
      let lastKnownPath: String
      let bookmarkData: Data
    }
    let entries: [Entry]
  }

  /// Resolves the persisted `RecordingMetadata` JSON file path for a recorded video, if one exists
  /// in `RecordingMetadataStore`'s unified/legacy index or as a legacy sidecar file.
  nonisolated static func resolveRecordingMetadataPath(for videoPath: String) -> String? {
    let videoURL = URL(fileURLWithPath: videoPath)
    let normalizedTarget = videoURL.standardizedFileURL.resolvingSymlinksInPath().path
    let fm = FileManager.default

    let baseURL: URL?
    #if DEBUG
    if let previewRoot = ProcessInfo.processInfo.environment["CINDERDECK_STACKS_PREVIEW_ROOT"],
       previewRoot.hasPrefix("/") {
      baseURL = URL(fileURLWithPath: previewRoot, isDirectory: true)
    } else {
      baseURL = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
        .appendingPathComponent("Cinderdeck", isDirectory: true)
    }
    #else
    baseURL = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
      .appendingPathComponent("Cinderdeck", isDirectory: true)
    #endif

    if let baseURL {
      let storeRoots = [
        baseURL.appendingPathComponent("Captures", isDirectory: true)
          .appendingPathComponent("RecordingMetadata", isDirectory: true),
        baseURL.appendingPathComponent("RecordingMetadata", isDirectory: true),
      ]

      for root in storeRoots {
        let indexURL = root.appendingPathComponent("index.json")
        guard let data = try? Data(contentsOf: indexURL),
              let index = try? JSONDecoder().decode(MetadataIndexSnapshot.self, from: data) else {
          continue
        }

        let entriesDir = root.appendingPathComponent("Entries", isDirectory: true)
        if let exact = index.entries.first(where: { $0.lastKnownPath == normalizedTarget }) {
          let metaURL = entriesDir.appendingPathComponent(exact.id.uuidString).appendingPathExtension("json")
          if fm.fileExists(atPath: metaURL.path) {
            return metaURL.path
          }
        }

        for entry in index.entries {
          var isStale = false
          guard let bookmarkedURL = try? URL(
            resolvingBookmarkData: entry.bookmarkData,
            options: [.withoutUI, .withoutMounting],
            relativeTo: nil,
            bookmarkDataIsStale: &isStale
          ) else { continue }
          if bookmarkedURL.standardizedFileURL.resolvingSymlinksInPath().path == normalizedTarget {
            let metaURL = entriesDir.appendingPathComponent(entry.id.uuidString).appendingPathExtension("json")
            if fm.fileExists(atPath: metaURL.path) {
              return metaURL.path
            }
          }
        }
      }
    }

    let legacySidecar = videoURL.deletingPathExtension().appendingPathExtension("cinderdeck-recording.json")
    if fm.fileExists(atPath: legacySidecar.path) {
      return legacySidecar.path
    }
    return nil
  }

  // MARK: - Standard Error Mapping

  private nonisolated static func mapError(_ error: Error, method: String) -> (code: String, message: String) {
    let standardCodes: Set<String> = [
      "unauthorized",
      "invalid_request",
      "unknown_method",
      "permission_denied",
      "busy",
      "not_recording",
      "not_found",
      "failed",
    ]

    if let runtimeErr = error as? CinderdeckRuntimeError {
      let isRecordingControlMethod = method == "recording.stop"
        || method == "recording.pause"
        || method == "recording.resume"
      if isRecordingControlMethod && runtimeErr.code == "not_found" {
        return ("not_recording", runtimeErr.message)
      }
      if runtimeErr.code == "recording_failed" {
        let lower = runtimeErr.message.lowercased()
        if lower.contains("permission") || lower.contains("screen recording") {
          return ("permission_denied", runtimeErr.message)
        }
        return ("failed", runtimeErr.message)
      }
      if runtimeErr.code == "unsupported_capability" {
        return ("invalid_request", runtimeErr.message)
      }
      if standardCodes.contains(runtimeErr.code) {
        return (runtimeErr.code, runtimeErr.message)
      }
      return ("failed", runtimeErr.message)
    }

    if let captureErr = error as? CaptureError {
      switch captureErr {
      case .permissionDenied:
        return ("permission_denied", captureErr.localizedDescription)
      case .noDisplayFound:
        return ("not_found", captureErr.localizedDescription)
      case .unavailable, .captureFailed, .saveFailed, .cancelled:
        return ("failed", captureErr.localizedDescription)
      }
    }

    if let recordingErr = error as? RecordingError {
      switch recordingErr {
      case .permissionDenied, .microphonePermissionDenied, .cameraPermissionDenied:
        return ("permission_denied", recordingErr.localizedDescription)
      case .alreadyActive:
        return ("busy", recordingErr.localizedDescription)
      case .noDisplayFound:
        return ("not_found", recordingErr.localizedDescription)
      case .setupFailed, .writeFailed, .cancelled:
        return ("failed", recordingErr.localizedDescription)
      }
    }

    if let promoErr = error as? PromoRenderError {
      switch promoErr {
      case .sourceNotFound:
        return ("not_found", promoErr.localizedDescription)
      case .missingOutputs, .invalidVideo, .invalidTrimRange:
        return ("invalid_request", promoErr.localizedDescription)
      case .readerFailed, .writerFailed:
        return ("failed", promoErr.localizedDescription)
      }
    }

    if let qaErr = error as? VideoQAError {
      switch qaErr {
      case .invalidVideo, .noVideoTrack:
        return ("invalid_request", qaErr.localizedDescription)
      case .noFramesExtracted, .encodingFailed:
        return ("failed", qaErr.localizedDescription)
      }
    }

    if error is DecodingError {
      return ("invalid_request", "Invalid parameters: \(error.localizedDescription)")
    }

    return ("failed", error.localizedDescription)
  }
}
