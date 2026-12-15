//
//  CinderdeckCLI.swift
//  Cinderdeck
//
//  Headless CLI front-end embedded into the Cinderdeck binary.
//  - `status`, `windows`, `capture`, `repro *` dispatch over AF_UNIX NDJSON to the running app.
//  - `promo render` and `promo qa` execute directly in-process via Metal/VideoToolbox
//    (`PromoRenderEngine` and `VideoQAService`) with zero GUI or running-app requirement.
//

import Darwin
import Foundation

// MARK: - POSIX AF_UNIX NDJSON Client

nonisolated struct NativeControlClientResponse: Decodable, Sendable {
  let id: String
  let ok: Bool
  let result: JSONValue?
  let error: NativeControlErrorPayload?
}

nonisolated enum NativeControlSocketClient {
  static func resolveEndpoint(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    discoveryURL: URL = CinderdeckNativeControlServer.defaultDiscoveryURL
  ) throws -> (socketPath: String, token: String) {
    if let envSocket = environment["CINDERDECK_NATIVE_SOCKET"]?.trimmingCharacters(in: .whitespacesAndNewlines),
       !envSocket.isEmpty,
       let envToken = environment["CINDERDECK_NATIVE_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
       !envToken.isEmpty {
      return (envSocket, envToken)
    }

    guard FileManager.default.fileExists(atPath: discoveryURL.path) else {
      throw CinderdeckRuntimeError.unavailable(
        "Cinderdeck native control server is not running (missing \(discoveryURL.path)). Launch Cinderdeck or set CINDERDECK_NATIVE_SOCKET and CINDERDECK_NATIVE_TOKEN."
      )
    }

    let data = try Data(contentsOf: discoveryURL)
    let discovery = try JSONDecoder().decode(NativeControlDiscoveryInfo.self, from: data)
    guard !discovery.socketPath.isEmpty, !discovery.token.isEmpty else {
      throw CinderdeckRuntimeError.unavailable("Invalid native control discovery file at \(discoveryURL.path)")
    }
    return (discovery.socketPath, discovery.token)
  }

  static func call(
    socketPath: String,
    token: String,
    method: String,
    params: JSONValue? = nil,
    timeoutSeconds: Double = 120.0
  ) throws -> JSONValue {
    var payload: [String: JSONValue] = [
      "id": .string(UUID().uuidString),
      "token": .string(token),
      "method": .string(method),
    ]
    if let params {
      payload["params"] = params
    }
    let requestData = try JSONEncoder().encode(JSONValue.object(payload))
    let responseLine = try sendRawLine(
      socketPath: socketPath,
      lineData: requestData,
      timeoutSeconds: timeoutSeconds
    )

    let response = try JSONDecoder().decode(NativeControlClientResponse.self, from: responseLine)
    if response.ok {
      return response.result ?? .null
    }
    let code = response.error?.code ?? "failed"
    let message = response.error?.message ?? "Native control request failed"
    throw CinderdeckRuntimeError(code: code, message: message)
  }

  static func sendRawLine(
    socketPath: String,
    lineData: Data,
    timeoutSeconds: Double = 120.0
  ) throws -> Data {
    var addr = sockaddr_un()
    let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
    let pathBytes = Array(socketPath.utf8)
    guard pathBytes.count < maxLen else {
      throw CinderdeckRuntimeError.invalid("Socket path exceeds \(maxLen - 1) UTF-8 bytes: \(socketPath)")
    }

    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
      throw CinderdeckRuntimeError.unavailable("socket(AF_UNIX) failed: errno \(errno)")
    }
    defer { Darwin.close(fd) }

    var one: Int32 = 1
    _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    let wholeSec = Int(max(1, floor(timeoutSeconds)))
    let microSec = Int32((timeoutSeconds - floor(timeoutSeconds)) * 1_000_000)
    var tv = timeval(tv_sec: wholeSec, tv_usec: microSec)
    _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

    addr.sun_family = sa_family_t(AF_UNIX)
    addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &addr.sun_path) { buf in
      buf.initializeMemory(as: UInt8.self, repeating: 0)
      for (i, b) in pathBytes.enumerated() {
        buf[i] = b
      }
    }

    let connected = withUnsafePointer(to: &addr) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
        Darwin.connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard connected == 0 else {
      throw CinderdeckRuntimeError.unavailable(
        "Could not connect to Cinderdeck at \(socketPath) (errno \(errno)). Ensure Cinderdeck is running."
      )
    }

    var framed = lineData
    framed.append(0x0A)
    try writeAll(fd: fd, data: framed)
    return try readLine(fd: fd, maxBytes: 64 * 1024 * 1024)
  }

  private static func writeAll(fd: Int32, data: Data) throws {
    try data.withUnsafeBytes { rawBuffer in
      guard let base = rawBuffer.baseAddress else { return }
      var written = 0
      while written < rawBuffer.count {
        let n = Darwin.write(fd, base.advanced(by: written), rawBuffer.count - written)
        if n > 0 {
          written += n
        } else if n == -1, errno == EINTR {
          continue
        } else {
          throw CinderdeckRuntimeError.unavailable("Socket write failed (errno \(errno))")
        }
      }
    }
  }

  private static func readLine(fd: Int32, maxBytes: Int) throws -> Data {
    var result = Data()
    var chunk = [UInt8](repeating: 0, count: 65_536)
    while true {
      let n = Darwin.read(fd, &chunk, chunk.count)
      if n > 0 {
        for i in 0..<n {
          if chunk[i] == 0x0A {
            if i > 0 {
              result.append(contentsOf: chunk[0..<i])
            }
            if result.last == 0x0D {
              result.removeLast()
            }
            return result
          }
        }
        result.append(contentsOf: chunk[0..<n])
        if result.count > maxBytes {
          throw CinderdeckRuntimeError.failed("Response exceeded maximum allowed size")
        }
      } else if n == 0 {
        if !result.isEmpty {
          return result
        }
        throw CinderdeckRuntimeError.unavailable("Connection closed before receiving response")
      } else {
        let err = errno
        if err == EINTR { continue }
        throw CinderdeckRuntimeError.unavailable("Socket read failed (errno \(err))")
      }
    }
  }
}

// MARK: - Parsed CLI Commands

nonisolated enum CinderdeckCLICommand: Equatable, Sendable {
  case help
  case rpc(method: String, params: JSONValue?)
  case promoRender(PromoRenderSpec)
  case promoQA(videoPath: String, outputPath: String?, columns: Int, rows: Int, width: Int, jpegQuality: Double, includeBase64: Bool)
}

nonisolated enum CinderdeckCLIError: LocalizedError, Equatable, Sendable {
  case usage(String)

  var errorDescription: String? {
    switch self {
    case .usage(let msg): return msg
    }
  }
}

// MARK: - CinderdeckCLI

nonisolated enum CinderdeckCLI {
  static let subcommands: Set<String> = [
    "status",
    "windows",
    "capture",
    "repro",
    "promo",
    "help",
    "--help",
  ]

  /// Returns `true` ONLY when `arguments[1]` is one of the exact CLI subcommands.
  /// Never intercepts Finder `-psn_*` arguments, Cocoa `-NS*` flags, `--check-screen-capture-granted`,
  /// or GUI launches with no subcommand.
  static func shouldIntercept(_ arguments: [String]) -> Bool {
    guard arguments.count >= 2 else { return false }
    return subcommands.contains(arguments[1])
  }

  /// Entry point called from `CinderdeckMain.main()` before starting SwiftUI/AppKit.
  /// Returns `nil` to continue normal GUI app startup, or a process exit code when CLI ran.
  static func runIfRequested(_ arguments: [String]) -> Int32? {
    guard shouldIntercept(arguments) else { return nil }

    do {
      let command = try parse(arguments)
      switch command {
      case .help:
        print(usageText)
        return 0

      case .rpc(let method, let params):
        let endpoint = try NativeControlSocketClient.resolveEndpoint()
        let result = try NativeControlSocketClient.call(
          socketPath: endpoint.socketPath,
          token: endpoint.token,
          method: method,
          params: params
        )
        try printJSONValue(result)
        return 0

      case .promoRender(let spec):
        let result = try runAsyncSynchronously {
          try await PromoRenderEngine.render(spec: spec)
        }
        try printEncodable(result)
        return 0

      case .promoQA(let videoPath, let outputPath, let columns, let rows, let width, let jpegQuality, let includeBase64):
        let videoURL = URL(fileURLWithPath: videoPath)
        guard FileManager.default.fileExists(atPath: videoURL.path) else {
          throw CinderdeckRuntimeError.notFound("Video file not found at \(videoPath)")
        }
        let outURL = outputPath.map { URL(fileURLWithPath: $0) }
        let sheet = try runAsyncSynchronously {
          try await VideoQAService.generateContactSheet(
            videoURL: videoURL,
            outputURL: outURL,
            columns: columns,
            rows: rows,
            width: width,
            jpegQuality: jpegQuality
          )
        }
        let payload = ContactSheetRPCResult(
          outputPath: sheet.outputURL?.path,
          width: sheet.width,
          height: sheet.height,
          columns: sheet.columns,
          rows: sheet.rows,
          videoDuration: sheet.videoDuration,
          cells: sheet.cells,
          jpegBase64: includeBase64 ? sheet.jpegData.base64EncodedString() : nil
        )
        try printEncodable(payload)
        return 0
      }
    } catch let usageError as CinderdeckCLIError {
      writeErrorJSON(code: "invalid_request", message: usageError.localizedDescription)
      return 2
    } catch let runtimeError as CinderdeckRuntimeError {
      writeErrorJSON(code: runtimeError.code, message: runtimeError.message)
      return 1
    } catch {
      writeErrorJSON(code: "failed", message: error.localizedDescription)
      return 1
    }
  }

  // MARK: - Argument Parsing

  static func parse(
    _ arguments: [String],
    currentDirectory: String = FileManager.default.currentDirectoryPath,
    stdinDataProvider: () -> Data = { FileHandle.standardInput.readDataToEndOfFile() }
  ) throws -> CinderdeckCLICommand {
    guard arguments.count >= 2 else {
      throw CinderdeckCLIError.usage("Missing command. Run `cinderdeck --help`.")
    }

    let command = arguments[1]
    let rest = Array(arguments.dropFirst(2))

    switch command {
    case "help", "--help":
      return .help

    case "status":
      return .rpc(method: "status", params: nil)

    case "windows":
      return try parseWindows(rest)

    case "capture":
      return try parseCapture(rest, currentDirectory: currentDirectory)

    case "repro":
      return try parseRepro(rest, currentDirectory: currentDirectory, stdinDataProvider: stdinDataProvider)

    case "promo":
      return try parsePromo(rest, currentDirectory: currentDirectory, stdinDataProvider: stdinDataProvider)

    default:
      throw CinderdeckCLIError.usage("Unknown command \"\(command)\". Run `cinderdeck --help`.")
    }
  }

  private static func parseWindows(_ args: [String]) throws -> CinderdeckCLICommand {
    var params: [String: JSONValue] = [:]
    var idx = 0
    while idx < args.count {
      let arg = args[idx]
      switch arg {
      case "--include-offscreen":
        params["includeOffscreen"] = .bool(true)
      case "--include-own":
        params["excludeOwnApplication"] = .bool(false)
      case "--query":
        idx += 1
        params["query"] = .string(try requireValue(args, idx, flag: "--query"))
      default:
        if arg.hasPrefix("-") {
          throw CinderdeckCLIError.usage("Unknown flag for windows: \(arg)")
        }
        if params["query"] == nil {
          params["query"] = .string(arg)
        } else {
          throw CinderdeckCLIError.usage("Unexpected argument for windows: \(arg)")
        }
      }
      idx += 1
    }
    return .rpc(method: "windows.list", params: params.isEmpty ? nil : .object(params))
  }

  private static func parseCapture(_ args: [String], currentDirectory: String) throws -> CinderdeckCLICommand {
    var params: [String: JSONValue] = [:]
    var idx = 0
    while idx < args.count {
      let arg = args[idx]
      switch arg {
      case "--window-id":
        idx += 1
        let val = try requireInt(args, idx, flag: "--window-id")
        params["windowID"] = .number(Double(val))
      case "--window":
        idx += 1
        params["window"] = .string(try requireValue(args, idx, flag: "--window"))
      case "--display":
        idx += 1
        params["display"] = .string(try requireValue(args, idx, flag: "--display"))
      case "--rect":
        idx += 1
        let rect = try parseRect(try requireValue(args, idx, flag: "--rect"))
        params["rect"] = rect
      case "--format":
        idx += 1
        params["format"] = .string(try requireValue(args, idx, flag: "--format"))
      case "--quality":
        idx += 1
        params["quality"] = .number(try requireDouble(args, idx, flag: "--quality"))
      case "--max-dim":
        idx += 1
        params["maxDimension"] = .number(Double(try requireInt(args, idx, flag: "--max-dim")))
      case "--out":
        idx += 1
        let path = resolvePath(try requireValue(args, idx, flag: "--out"), currentDirectory: currentDirectory)
        params["outputPath"] = .string(path)
      case "--base64":
        params["includeBase64"] = .bool(true)
      case "--no-base64":
        params["includeBase64"] = .bool(false)
      case "--cursor":
        params["showCursor"] = .bool(true)
      case "--exclude-desktop-icons":
        params["excludeDesktopIcons"] = .bool(true)
      case "--exclude-desktop-widgets":
        params["excludeDesktopWidgets"] = .bool(true)
      case "--include-own":
        params["excludeOwnApplication"] = .bool(false)
      default:
        throw CinderdeckCLIError.usage("Unknown flag for capture: \(arg)")
      }
      idx += 1
    }
    return .rpc(method: "capture.screenshot", params: params.isEmpty ? nil : .object(params))
  }

  private static func parseRepro(
    _ args: [String],
    currentDirectory: String,
    stdinDataProvider: () -> Data
  ) throws -> CinderdeckCLICommand {
    guard let sub = args.first else {
      throw CinderdeckCLIError.usage(
        "Missing repro subcommand. Use status|windows|start|stop|cancel|pause|resume|mark|append|list|show|logs|frame|contact-sheet|export|open."
      )
    }
    let rest = Array(args.dropFirst())

    switch sub {
    case "status":
      return .rpc(method: "status", params: nil)

    case "windows":
      return try parseWindows(rest)

    case "start":
      var params: [String: JSONValue] = [:]
      var idx = 0
      while idx < rest.count {
        let arg = rest[idx]
        switch arg {
        case "--title":
          idx += 1; params["title"] = .string(try requireValue(rest, idx, flag: arg))
        case "--display":
          idx += 1; params["display"] = .string(try requireValue(rest, idx, flag: arg))
        case "--window":
          idx += 1; params["window"] = .string(try requireValue(rest, idx, flag: arg))
        case "--window-id":
          idx += 1; params["windowID"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        case "--rect":
          idx += 1; params["rect"] = try parseRect(try requireValue(rest, idx, flag: arg))
        case "--fps":
          idx += 1; params["fps"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        case "--quality":
          idx += 1; params["quality"] = .string(try requireValue(rest, idx, flag: arg))
        case "--codec":
          idx += 1; params["codec"] = .string(try requireValue(rest, idx, flag: arg))
        case "--system-audio":
          params["systemAudio"] = .bool(true)
        case "--no-cursor":
          params["showCursor"] = .bool(false)
        case "--show-panel":
          params["showControlsPanel"] = .bool(true)
        case "--max-seconds":
          idx += 1; params["maxSeconds"] = .number(try requireDouble(rest, idx, flag: arg))
        case "--note":
          idx += 1; params["note"] = .string(try requireValue(rest, idx, flag: arg))
        case "--actor":
          idx += 1; params["actorLabel"] = .string(try requireValue(rest, idx, flag: arg))
        case "--input-source":
          idx += 1; params["inputSourceMode"] = .string(try requireValue(rest, idx, flag: arg))
        case "--headless-url":
          idx += 1; params["headlessURL"] = .string(try requireValue(rest, idx, flag: arg))
        case "--cdp-endpoint":
          idx += 1; params["cdpEndpoint"] = .string(try requireValue(rest, idx, flag: arg))
        case "--page-id":
          idx += 1; params["pageID"] = .string(try requireValue(rest, idx, flag: arg))
        case "--browser-width":
          idx += 1; params["browserWidth"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        case "--browser-height":
          idx += 1; params["browserHeight"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        default:
          throw CinderdeckCLIError.usage("Unknown flag for repro start: \(arg)")
        }
        idx += 1
      }
      return .rpc(method: "recording.start", params: params.isEmpty ? nil : .object(params))

    case "stop":
      return .rpc(method: "recording.stop", params: nil)

    case "cancel":
      return .rpc(method: "recording.cancel", params: nil)

    case "pause":
      return .rpc(method: "recording.pause", params: nil)

    case "resume":
      return .rpc(method: "recording.resume", params: nil)

    case "mark":
      var params: [String: JSONValue] = [:]
      var labelParts: [String] = []
      var idx = 0
      while idx < rest.count {
        let arg = rest[idx]
        switch arg {
        case "--detail":
          idx += 1; params["detail"] = .string(try requireValue(rest, idx, flag: arg))
        case "--outcome":
          idx += 1; params["outcome"] = .string(try requireValue(rest, idx, flag: arg))
        case "--kind":
          idx += 1; params["kind"] = .string(try requireValue(rest, idx, flag: arg))
        case "--by":
          idx += 1; params["by"] = .string(try requireValue(rest, idx, flag: arg))
        case "--id":
          idx += 1; params["sessionQuery"] = .string(try requireValue(rest, idx, flag: arg))
        default:
          if arg.hasPrefix("-") {
            throw CinderdeckCLIError.usage("Unknown flag for repro mark: \(arg)")
          }
          labelParts.append(arg)
        }
        idx += 1
      }
      let label = labelParts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !label.isEmpty else {
        throw CinderdeckCLIError.usage("repro mark requires a label")
      }
      params["label"] = .string(label)
      return .rpc(method: "recording.mark", params: .object(params))

    case "append":
      var source = "cli"
      var sessionQuery: String?
      var level: String?
      var textLines: [String] = []
      var idx = 0
      while idx < rest.count {
        let arg = rest[idx]
        switch arg {
        case "--source":
          idx += 1; source = try requireValue(rest, idx, flag: arg)
        case "--id":
          idx += 1; sessionQuery = try requireValue(rest, idx, flag: arg)
        case "--level":
          idx += 1; level = try requireValue(rest, idx, flag: arg)
        default:
          if arg.hasPrefix("-") {
            throw CinderdeckCLIError.usage("Unknown flag for repro append: \(arg)")
          }
          textLines.append(arg)
        }
        idx += 1
      }
      if textLines.isEmpty {
        let stdinData = stdinDataProvider()
        if let text = String(data: stdinData, encoding: .utf8) {
          textLines = text.split(separator: "\n", omittingEmptySubsequences: true).map(String.init)
        }
      }
      guard !textLines.isEmpty else {
        throw CinderdeckCLIError.usage("repro append requires log text arguments or stdin lines")
      }
      let encodedLines: [JSONValue] = textLines.map { line in
        var obj: [String: JSONValue] = ["text": .string(line)]
        if let level { obj["level"] = .string(level) }
        return .object(obj)
      }
      var params: [String: JSONValue] = [
        "source": .string(source),
        "lines": .array(encodedLines),
      ]
      if let sessionQuery { params["sessionQuery"] = .string(sessionQuery) }
      return .rpc(method: "recording.appendLogs", params: .object(params))

    case "list":
      var params: [String: JSONValue] = [:]
      var idx = 0
      while idx < rest.count {
        let arg = rest[idx]
        if arg == "--limit" {
          idx += 1; params["limit"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        } else {
          throw CinderdeckCLIError.usage("Unknown flag for repro list: \(arg)")
        }
        idx += 1
      }
      return .rpc(method: "recording.list", params: params.isEmpty ? nil : .object(params))

    case "show":
      var params: [String: JSONValue] = [:]
      if let first = rest.first {
        if first == "--id", rest.count >= 2 {
          params["id"] = .string(rest[1])
        } else if !first.hasPrefix("-") {
          params["id"] = .string(first)
        } else {
          throw CinderdeckCLIError.usage("Unknown flag for repro show: \(first)")
        }
      }
      return .rpc(method: "recording.summary", params: params.isEmpty ? nil : .object(params))

    case "logs":
      var params: [String: JSONValue] = [:]
      var idx = 0
      while idx < rest.count {
        let arg = rest[idx]
        switch arg {
        case "--id":
          idx += 1; params["id"] = .string(try requireValue(rest, idx, flag: arg))
        case "--around":
          idx += 1; params["around"] = .string(try requireValue(rest, idx, flag: arg))
        case "--span":
          idx += 1; params["span"] = .number(try requireDouble(rest, idx, flag: arg))
        case "--from":
          idx += 1; params["from"] = .string(try requireValue(rest, idx, flag: arg))
        case "--to":
          idx += 1; params["to"] = .string(try requireValue(rest, idx, flag: arg))
        case "--level":
          idx += 1; params["level"] = .string(try requireValue(rest, idx, flag: arg))
        case "--source":
          idx += 1; params["source"] = .string(try requireValue(rest, idx, flag: arg))
        case "--grep":
          idx += 1; params["grep"] = .string(try requireValue(rest, idx, flag: arg))
        case "--limit":
          idx += 1; params["limit"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        default:
          if arg.hasPrefix("-") {
            throw CinderdeckCLIError.usage("Unknown flag for repro logs: \(arg)")
          }
          if params["id"] == nil {
            params["id"] = .string(arg)
          } else {
            throw CinderdeckCLIError.usage("Unexpected argument for repro logs: \(arg)")
          }
        }
        idx += 1
      }
      return .rpc(method: "recording.logs", params: params.isEmpty ? nil : .object(params))

    case "frame":
      var params: [String: JSONValue] = [:]
      var timestamps: [JSONValue] = []
      var moments: [JSONValue] = []
      var idx = 0
      while idx < rest.count {
        let arg = rest[idx]
        switch arg {
        case "--id":
          idx += 1; params["id"] = .string(try requireValue(rest, idx, flag: arg))
        case "--video":
          idx += 1; params["videoPath"] = .string(resolvePath(try requireValue(rest, idx, flag: arg), currentDirectory: currentDirectory))
        case "--at":
          idx += 1; timestamps.append(.number(try requireDouble(rest, idx, flag: arg)))
        case "--moment":
          idx += 1; moments.append(.string(try requireValue(rest, idx, flag: arg)))
        case "--max-width":
          idx += 1; params["maxWidth"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        case "--quality":
          idx += 1; params["jpegQuality"] = .number(try requireDouble(rest, idx, flag: arg))
        case "--out-dir":
          idx += 1; params["outputDir"] = .string(resolvePath(try requireValue(rest, idx, flag: arg), currentDirectory: currentDirectory))
        case "--no-base64":
          params["includeBase64"] = .bool(false)
        case "--base64":
          params["includeBase64"] = .bool(true)
        default:
          if arg.hasPrefix("-") {
            throw CinderdeckCLIError.usage("Unknown flag for repro frame: \(arg)")
          }
          if params["id"] == nil && params["videoPath"] == nil {
            params["id"] = .string(arg)
          } else {
            moments.append(.string(arg))
          }
        }
        idx += 1
      }
      if !timestamps.isEmpty { params["timestamps"] = .array(timestamps) }
      if !moments.isEmpty { params["moments"] = .array(moments) }
      return .rpc(method: "recording.frames", params: params.isEmpty ? nil : .object(params))

    case "contact-sheet":
      var params: [String: JSONValue] = [:]
      var idx = 0
      while idx < rest.count {
        let arg = rest[idx]
        switch arg {
        case "--id":
          idx += 1; params["id"] = .string(try requireValue(rest, idx, flag: arg))
        case "--video":
          idx += 1; params["videoPath"] = .string(resolvePath(try requireValue(rest, idx, flag: arg), currentDirectory: currentDirectory))
        case "--out":
          idx += 1; params["outputPath"] = .string(resolvePath(try requireValue(rest, idx, flag: arg), currentDirectory: currentDirectory))
        case "--columns":
          idx += 1; params["columns"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        case "--rows":
          idx += 1; params["rows"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        case "--width":
          idx += 1; params["width"] = .number(Double(try requireInt(rest, idx, flag: arg)))
        case "--quality":
          idx += 1; params["jpegQuality"] = .number(try requireDouble(rest, idx, flag: arg))
        case "--no-base64":
          params["includeBase64"] = .bool(false)
        case "--base64":
          params["includeBase64"] = .bool(true)
        default:
          if arg.hasPrefix("-") {
            throw CinderdeckCLIError.usage("Unknown flag for repro contact-sheet: \(arg)")
          }
          if params["id"] == nil {
            params["id"] = .string(arg)
          } else {
            throw CinderdeckCLIError.usage("Unexpected argument for repro contact-sheet: \(arg)")
          }
        }
        idx += 1
      }
      return .rpc(method: "recording.contactSheet", params: params.isEmpty ? nil : .object(params))

    case "export":
      var params: [String: JSONValue] = [:]
      var idx = 0
      while idx < rest.count {
        let arg = rest[idx]
        switch arg {
        case "--id":
          idx += 1; params["id"] = .string(try requireValue(rest, idx, flag: arg))
        case "--zip":
          params["zip"] = .bool(true)
        case "--out":
          idx += 1; params["destination"] = .string(resolvePath(try requireValue(rest, idx, flag: arg), currentDirectory: currentDirectory))
        case "--no-video":
          params["includeVideo"] = .bool(false)
        default:
          if arg.hasPrefix("-") {
            throw CinderdeckCLIError.usage("Unknown flag for repro export: \(arg)")
          }
          if params["id"] == nil {
            params["id"] = .string(arg)
          } else {
            throw CinderdeckCLIError.usage("Unexpected argument for repro export: \(arg)")
          }
        }
        idx += 1
      }
      return .rpc(method: "recording.export", params: params.isEmpty ? nil : .object(params))

    case "open":
      var params: [String: JSONValue] = [:]
      var idx = 0
      while idx < rest.count {
        let arg = rest[idx]
        switch arg {
        case "--id":
          idx += 1; params["id"] = .string(try requireValue(rest, idx, flag: arg))
        case "--video":
          idx += 1; params["videoPath"] = .string(resolvePath(try requireValue(rest, idx, flag: arg), currentDirectory: currentDirectory))
        default:
          if arg.hasPrefix("-") {
            throw CinderdeckCLIError.usage("Unknown flag for repro open: \(arg)")
          }
          if params["id"] == nil && params["videoPath"] == nil {
            params["id"] = .string(arg)
          } else {
            throw CinderdeckCLIError.usage("Unexpected argument for repro open: \(arg)")
          }
        }
        idx += 1
      }
      return .rpc(method: "recording.open", params: params.isEmpty ? nil : .object(params))

    default:
      throw CinderdeckCLIError.usage("Unknown repro subcommand \"\(sub)\"")
    }
  }

  private static func parsePromo(
    _ args: [String],
    currentDirectory: String,
    stdinDataProvider: () -> Data
  ) throws -> CinderdeckCLICommand {
    guard let sub = args.first else {
      throw CinderdeckCLIError.usage("Missing promo subcommand. Use `promo render` or `promo qa`.")
    }
    let rest = Array(args.dropFirst())

    switch sub {
    case "render":
      return try parsePromoRender(rest, currentDirectory: currentDirectory, stdinDataProvider: stdinDataProvider)
    case "qa":
      return try parsePromoQA(rest, currentDirectory: currentDirectory)
    default:
      throw CinderdeckCLIError.usage("Unknown promo subcommand \"\(sub)\". Use `render` or `qa`.")
    }
  }

  private static func parsePromoRender(
    _ args: [String],
    currentDirectory: String,
    stdinDataProvider: () -> Data
  ) throws -> CinderdeckCLICommand {
    var specPath: String?
    var sourcePath: String?
    var metadataPath: String?
    var outputPath: String?
    var gifOutputPath: String?
    var gifFps: Int?
    var gifMaxWidth: Int?
    var contactSheetPath: String?
    var aspectRatio: PromoAspectRatio?
    var backgroundFlag: String?
    var padding: Double?
    var cornerRadius: Double?
    var shadowIntensity: Double?
    var autoZoomEnabled: Bool?
    var clickRipples: Bool?
    var keystrokeHud: Bool?
    var smoothCursor: Bool?
    var codec: PromoCodec?
    var quality: PromoQuality?
    var fps: Int?
    var trimStart: Double?
    var trimEnd: Double?
    var mute = false

    var idx = 0
    while idx < args.count {
      let arg = args[idx]
      switch arg {
      case "--spec":
        idx += 1; specPath = try requireValue(args, idx, flag: arg)
      case "--source":
        idx += 1; sourcePath = resolvePath(try requireValue(args, idx, flag: arg), currentDirectory: currentDirectory)
      case "--metadata":
        idx += 1; metadataPath = resolvePath(try requireValue(args, idx, flag: arg), currentDirectory: currentDirectory)
      case "--out":
        idx += 1; outputPath = resolvePath(try requireValue(args, idx, flag: arg), currentDirectory: currentDirectory)
      case "--gif":
        idx += 1; gifOutputPath = resolvePath(try requireValue(args, idx, flag: arg), currentDirectory: currentDirectory)
      case "--gif-fps":
        idx += 1; gifFps = try requireInt(args, idx, flag: arg)
      case "--gif-max-width":
        idx += 1; gifMaxWidth = try requireInt(args, idx, flag: arg)
      case "--contact-sheet":
        idx += 1; contactSheetPath = resolvePath(try requireValue(args, idx, flag: arg), currentDirectory: currentDirectory)
      case "--aspect":
        idx += 1
        let raw = try requireValue(args, idx, flag: arg)
        guard let parsed = PromoAspectRatio(rawValue: raw) else {
          throw CinderdeckCLIError.usage("Invalid --aspect \"\(raw)\". Use original, 16:9, 9:16, 1:1, 4:3, or 3:2.")
        }
        aspectRatio = parsed
      case "--background":
        idx += 1; backgroundFlag = try requireValue(args, idx, flag: arg)
      case "--padding":
        idx += 1; padding = try requireDouble(args, idx, flag: arg)
      case "--corner-radius":
        idx += 1; cornerRadius = try requireDouble(args, idx, flag: arg)
      case "--shadow":
        idx += 1; shadowIntensity = try requireDouble(args, idx, flag: arg)
      case "--auto-zoom":
        autoZoomEnabled = true
      case "--no-auto-zoom":
        autoZoomEnabled = false
      case "--click-ripples":
        clickRipples = true
      case "--no-click-ripples":
        clickRipples = false
      case "--keystroke-hud":
        keystrokeHud = true
      case "--no-keystroke-hud":
        keystrokeHud = false
      case "--smooth-cursor":
        smoothCursor = true
      case "--codec":
        idx += 1
        let raw = try requireValue(args, idx, flag: arg).lowercased()
        guard let parsed = PromoCodec(rawValue: raw) else {
          throw CinderdeckCLIError.usage("Invalid --codec \"\(raw)\". Use auto, h264, or hevc.")
        }
        codec = parsed
      case "--quality":
        idx += 1
        let raw = try requireValue(args, idx, flag: arg).lowercased()
        guard let parsed = PromoQuality(rawValue: raw) else {
          throw CinderdeckCLIError.usage("Invalid --quality \"\(raw)\". Use low, medium, or high.")
        }
        quality = parsed
      case "--fps":
        idx += 1; fps = try requireInt(args, idx, flag: arg)
      case "--trim-start":
        idx += 1; trimStart = try requireDouble(args, idx, flag: arg)
      case "--trim-end":
        idx += 1; trimEnd = try requireDouble(args, idx, flag: arg)
      case "--mute":
        mute = true
      default:
        throw CinderdeckCLIError.usage("Unknown flag for promo render: \(arg)")
      }
      idx += 1
    }

    var spec: PromoRenderSpec
    if let specPath {
      let jsonData: Data
      if specPath == "-" {
        jsonData = stdinDataProvider()
      } else {
        let resolved = resolvePath(specPath, currentDirectory: currentDirectory)
        jsonData = try Data(contentsOf: URL(fileURLWithPath: resolved))
      }
      spec = try NativeControlJSON.decoder().decode(PromoRenderSpec.self, from: jsonData)
    } else {
      guard let sourcePath else {
        throw CinderdeckCLIError.usage("promo render requires --spec <json-file|-> or --source <mp4>")
      }
      spec = PromoRenderSpec(sourcePath: sourcePath)
    }

    if let sourcePath { spec.sourcePath = sourcePath }
    if let metadataPath {
      spec.recordingMetadataPath = metadataPath
    } else if spec.recordingMetadataPath == nil {
      spec.recordingMetadataPath = CinderdeckNativeControlServer.resolveRecordingMetadataPath(for: spec.sourcePath)
    }
    if let outputPath { spec.outputPath = outputPath }
    if let gifOutputPath { spec.gifOutputPath = gifOutputPath }
    if let gifFps { spec.gifFps = gifFps }
    if let gifMaxWidth { spec.gifMaxWidth = gifMaxWidth }
    if let contactSheetPath { spec.contactSheetPath = contactSheetPath }
    if let codec { spec.codec = codec }
    if let quality { spec.quality = quality }
    if let fps { spec.fps = fps }
    if let trimStart { spec.trimStart = trimStart }
    if let trimEnd { spec.trimEnd = trimEnd }
    if mute { spec.audioMode = .mute }

    let hasCanvasFlag = aspectRatio != nil || backgroundFlag != nil || padding != nil || cornerRadius != nil || shadowIntensity != nil
    if hasCanvasFlag {
      var canvas = spec.canvas ?? PromoCanvasSpec.default
      if let aspectRatio { canvas.aspectRatio = aspectRatio }
      if let backgroundFlag {
        canvas.background = parseBackgroundSpec(backgroundFlag)
      }
      if let padding { canvas.padding = max(0, padding) }
      if let cornerRadius { canvas.cornerRadius = max(0, cornerRadius) }
      if let shadowIntensity { canvas.shadowIntensity = min(max(shadowIntensity, 0), 1) }
      spec.canvas = canvas
    }

    if let autoZoomEnabled {
      var auto = spec.autoZoom ?? PromoAutoZoomOptions.default
      auto.enabled = autoZoomEnabled
      spec.autoZoom = auto
    }

    let hasOverlayFlag = clickRipples != nil || keystrokeHud != nil || smoothCursor != nil
    if hasOverlayFlag {
      var overlays = spec.overlays ?? PromoOverlaySpec.default
      if let clickRipples { overlays.clickRipples = clickRipples }
      if let keystrokeHud { overlays.keystrokeHud = keystrokeHud }
      if let smoothCursor { overlays.smoothCursor = smoothCursor }
      spec.overlays = overlays
    }

    return .promoRender(spec)
  }

  private static func parsePromoQA(_ args: [String], currentDirectory: String) throws -> CinderdeckCLICommand {
    var videoPath: String?
    var outputPath: String?
    var columns = 4
    var rows = 3
    var width = 1440
    var jpegQuality = 0.86
    var explicitBase64: Bool?

    var idx = 0
    while idx < args.count {
      let arg = args[idx]
      switch arg {
      case "--video":
        idx += 1; videoPath = resolvePath(try requireValue(args, idx, flag: arg), currentDirectory: currentDirectory)
      case "--out":
        idx += 1; outputPath = resolvePath(try requireValue(args, idx, flag: arg), currentDirectory: currentDirectory)
      case "--columns":
        idx += 1; columns = try requireInt(args, idx, flag: arg)
      case "--rows":
        idx += 1; rows = try requireInt(args, idx, flag: arg)
      case "--width":
        idx += 1; width = try requireInt(args, idx, flag: arg)
      case "--quality":
        idx += 1; jpegQuality = try requireDouble(args, idx, flag: arg)
      case "--include-base64", "--base64":
        explicitBase64 = true
      case "--no-base64":
        explicitBase64 = false
      default:
        if !arg.hasPrefix("-"), videoPath == nil {
          videoPath = resolvePath(arg, currentDirectory: currentDirectory)
        } else {
          throw CinderdeckCLIError.usage("Unknown flag for promo qa: \(arg)")
        }
      }
      idx += 1
    }

    guard let videoPath else {
      throw CinderdeckCLIError.usage("promo qa requires --video <path>")
    }
    let includeBase64 = explicitBase64 ?? (outputPath == nil)
    return .promoQA(
      videoPath: videoPath,
      outputPath: outputPath,
      columns: columns,
      rows: rows,
      width: width,
      jpegQuality: jpegQuality,
      includeBase64: includeBase64
    )
  }

  // MARK: - Parsing Helpers

  private static func parseBackgroundSpec(_ raw: String) -> PromoBackgroundSpec {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = trimmed.lowercased()
    if lower == "none" {
      return .none
    }
    if lower == "blur" {
      return PromoBackgroundSpec(kind: .blur, preset: nil, blurRadius: 36)
    }
    if lower.hasPrefix("solid:") {
      let color = String(trimmed.dropFirst("solid:".count))
      return PromoBackgroundSpec(kind: .solid, preset: nil, colors: [color])
    }
    if trimmed.hasPrefix("#") {
      return PromoBackgroundSpec(kind: .solid, preset: nil, colors: [trimmed])
    }
    return PromoBackgroundSpec(kind: .gradient, preset: trimmed, angle: 135)
  }

  private static func parseRect(_ raw: String) throws -> JSONValue {
    let parts = raw.split(separator: ",").map { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 4,
          let x = parts[0], let y = parts[1], let w = parts[2], let h = parts[3],
          x.isFinite, y.isFinite, w.isFinite, h.isFinite, w > 0, h > 0 else {
      throw CinderdeckCLIError.usage("--rect must be x,y,width,height with positive width and height")
    }
    return .object([
      "x": .number(x),
      "y": .number(y),
      "width": .number(w),
      "height": .number(h),
    ])
  }

  private static func resolvePath(_ path: String, currentDirectory: String) -> String {
    if path.hasPrefix("/") { return path }
    if path.hasPrefix("~/") {
      return NSString(string: path).expandingTildeInPath
    }
    return URL(fileURLWithPath: currentDirectory, isDirectory: true)
      .appendingPathComponent(path)
      .standardizedFileURL
      .path
  }

  private static func requireValue(_ args: [String], _ index: Int, flag: String) throws -> String {
    guard index < args.count else {
      throw CinderdeckCLIError.usage("\(flag) requires a value")
    }
    return args[index]
  }

  private static func requireInt(_ args: [String], _ index: Int, flag: String) throws -> Int {
    let text = try requireValue(args, index, flag: flag)
    guard let value = Int(text) else {
      throw CinderdeckCLIError.usage("\(flag) requires an integer value, got \"\(text)\"")
    }
    return value
  }

  private static func requireDouble(_ args: [String], _ index: Int, flag: String) throws -> Double {
    let text = try requireValue(args, index, flag: flag)
    guard let value = Double(text), value.isFinite else {
      throw CinderdeckCLIError.usage("\(flag) requires a numeric value, got \"\(text)\"")
    }
    return value
  }

  // MARK: - Synchronous Async Runner & Output

  private final class ResultBox<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<T, Error>?

    func finish(_ value: Result<T, Error>) {
      lock.lock()
      result = value
      lock.unlock()
    }

    func take() -> Result<T, Error>? {
      lock.lock()
      defer { lock.unlock() }
      return result
    }
  }

  private static func runAsyncSynchronously<T: Sendable>(
    _ operation: @escaping @Sendable () async throws -> T
  ) throws -> T {
    let box = ResultBox<T>()
    let semaphore = DispatchSemaphore(value: 0)
    Task.detached(priority: .userInitiated) {
      do {
        let value = try await operation()
        box.finish(.success(value))
      } catch {
        box.finish(.failure(error))
      }
      semaphore.signal()
    }

    if Thread.isMainThread {
      while box.take() == nil {
        _ = RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.015))
      }
    } else {
      semaphore.wait()
    }

    guard let outcome = box.take() else {
      throw CinderdeckRuntimeError.failed("Async CLI operation terminated without a result")
    }
    return try outcome.get()
  }

  private static func printEncodable<T: Encodable>(_ value: T) throws {
    let encoder = NativeControlJSON.encoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let data = try encoder.encode(value)
    if let text = String(data: data, encoding: .utf8) {
      print(text)
    }
  }

  private static func printJSONValue(_ value: JSONValue) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let data = try encoder.encode(value)
    if let text = String(data: data, encoding: .utf8) {
      print(text)
    }
  }

  private static func writeErrorJSON(code: String, message: String) {
    let payload: [String: JSONValue] = [
      "ok": .bool(false),
      "error": .object([
        "code": .string(code),
        "message": .string(message),
      ]),
    ]
    if let data = try? JSONEncoder().encode(JSONValue.object(payload)),
       let text = String(data: data, encoding: .utf8) {
      FileHandle.standardError.write(Data((text + "\n").utf8))
    } else {
      FileHandle.standardError.write(Data("error [\(code)]: \(message)\n".utf8))
    }
  }

  static let usageText = """
  Cinderdeck CLI

  Usage:
    cinderdeck status
    cinderdeck windows [query] [--include-offscreen] [--include-own]
    cinderdeck capture [--window-id N | --window TEXT | --display main|N | --rect x,y,w,h]
                       [--format jpeg|png|webp] [--quality 0.85] [--max-dim 1600] [--out PATH]
    cinderdeck repro <status|windows|start|stop|cancel|pause|resume|mark|append|list|show|logs|frame|contact-sheet|export|open> [options]
    cinderdeck promo render --spec <json-file|->
    cinderdeck promo render --source <mp4> --out <mp4> [--gif <gif>] [--contact-sheet <jpg>]
                            [--aspect 16:9] [--background tahoe-dark] [--padding 64]
                            [--corner-radius 16] [--shadow 0.65] [--auto-zoom]
                            [--click-ripples] [--keystroke-hud] [--smooth-cursor]
                            [--codec auto|h264|hevc]
    cinderdeck promo qa --video <path> [--out <jpg>] [--columns 4] [--rows 3] [--width 1440]
  """
}
