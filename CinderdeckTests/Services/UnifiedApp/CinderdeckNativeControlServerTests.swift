//
//  CinderdeckNativeControlServerTests.swift
//  CinderdeckTests
//
//  End-to-end POSIX AF_UNIX socket tests for CinderdeckNativeControlServer
//  (auth, persistent multi-request NDJSON framing, error codes, telemetry injection,
//  Metal PromoRenderEngine + VideoQAService contact sheets/frames) and CinderdeckCLI.
//

import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import XCTest
@testable import Cinderdeck

@MainActor
final class CinderdeckNativeControlServerTests: XCTestCase {

  private var shortTempDir: URL!
  private var socketURL: URL!
  private var discoveryURL: URL!
  private var server: CinderdeckNativeControlServer!
  private let testToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

  override func setUp() async throws {
    try await super.setUp()
    // Keep socket path well under macOS's 104-byte sun_path limit.
    let shortID = String(UUID().uuidString.prefix(8)).lowercased()
    shortTempDir = URL(fileURLWithPath: "/tmp/cd-nc-\(shortID)", isDirectory: true)
    try FileManager.default.createDirectory(
      at: shortTempDir,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    socketURL = shortTempDir.appendingPathComponent("ctrl.sock")
    discoveryURL = shortTempDir.appendingPathComponent("native-control.json")

    server = CinderdeckNativeControlServer(
      socketURL: socketURL,
      token: testToken,
      discoveryURL: discoveryURL
    )
    try server.start()
  }

  override func tearDown() async throws {
    server?.stop()
    server = nil
    if let shortTempDir {
      try? FileManager.default.removeItem(at: shortTempDir)
    }
    try await super.tearDown()
  }

  // MARK: - Raw POSIX Persistent AF_UNIX Test Client

  /// Minimal raw POSIX AF_UNIX NDJSON client for verifying persistent multi-request framing.
  private nonisolated final class PersistentPOSIXClient {
    let fd: Int32
    private var readBuffer = Data()

    init(socketPath: String) throws {
      let sock = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
      guard sock >= 0 else {
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
      }
      var one: Int32 = 1
      _ = Darwin.setsockopt(sock, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
      var tv = timeval(tv_sec: 30, tv_usec: 0)
      _ = Darwin.setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
      _ = Darwin.setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

      var addr = sockaddr_un()
      addr.sun_family = sa_family_t(AF_UNIX)
      addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
      let bytes = Array(socketPath.utf8)
      withUnsafeMutableBytes(of: &addr.sun_path) { buf in
        buf.initializeMemory(as: UInt8.self, repeating: 0)
        for (i, b) in bytes.enumerated() { buf[i] = b }
      }

      let res = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
          Darwin.connect(sock, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
      }
      guard res == 0 else {
        let err = errno
        Darwin.close(sock)
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(err))
      }
      self.fd = sock
    }

    deinit {
      Darwin.close(fd)
    }

    func sendRawLine(_ text: String) throws -> [String: Any] {
      let data = Data((text + "\n").utf8)
      try data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return }
        var sent = 0
        while sent < raw.count {
          let n = Darwin.write(fd, base.advanced(by: sent), raw.count - sent)
          if n > 0 { sent += n }
          else if n == -1, errno == EINTR { continue }
          else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        }
      }

      let lineData = try readNextLine()
      let obj = try JSONSerialization.jsonObject(with: lineData) as? [String: Any]
      return obj ?? [:]
    }

    func sendRPC(id: String, token: String?, method: String, params: [String: Any]? = nil) throws -> [String: Any] {
      var payload: [String: Any] = ["id": id, "method": method]
      if let token { payload["token"] = token }
      if let params { payload["params"] = params }
      let data = try JSONSerialization.data(withJSONObject: payload)
      let line = String(decoding: data, as: UTF8.self)
      return try sendRawLine(line)
    }

    private func readNextLine() throws -> Data {
      var chunk = [UInt8](repeating: 0, count: 65_536)
      while true {
        if let newlineIndex = readBuffer.firstIndex(of: 0x0A) {
          let line = Data(readBuffer[..<newlineIndex])
          readBuffer.removeSubrange(...newlineIndex)
          return line
        }
        let n = Darwin.read(fd, &chunk, chunk.count)
        if n > 0 {
          readBuffer.append(contentsOf: chunk[0..<n])
        } else if n == -1, errno == EINTR {
          continue
        } else {
          throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
      }
    }
  }

  /// Synthesize a fast 320×180 H.264 MP4 off-main for PromoRenderEngine + VideoQAService RPC tests.
  private func synthesizeTestMP4(
    filename: String = "sample.mp4",
    width: Int = 320,
    height: Int = 180,
    fps: Int = 24,
    durationSeconds: Double = 1.2
  ) async throws -> URL {
    let url = shortTempDir.appendingPathComponent(filename)
    try? FileManager.default.removeItem(at: url)

    let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    let settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: width,
      AVVideoHeightKey: height,
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: 1_200_000,
        AVVideoAllowFrameReorderingKey: false,
      ],
    ]
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: input,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
      ]
    )

    XCTAssertTrue(writer.canAdd(input))
    writer.add(input)
    XCTAssertTrue(writer.startWriting())
    writer.startSession(atSourceTime: .zero)

    let totalFrames = Int((durationSeconds * Double(fps)).rounded())
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

    for idx in 0..<totalFrames {
      while !input.isReadyForMoreMediaData {
        try await Task.sleep(nanoseconds: 2_000_000)
      }
      guard let pool = adaptor.pixelBufferPool else {
        XCTFail("Missing pixelBufferPool")
        break
      }
      var bufferRef: CVPixelBuffer?
      XCTAssertEqual(CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &bufferRef), kCVReturnSuccess)
      guard let buffer = bufferRef else { continue }

      CVPixelBufferLockBaseAddress(buffer, [])
      if let base = CVPixelBufferGetBaseAddress(buffer),
         let ctx = CGContext(
          data: base,
          width: width,
          height: height,
          bitsPerComponent: 8,
          bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
          space: colorSpace,
          bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
         ) {
        ctx.setFillColor(CGColor(red: 0.08, green: 0.14, blue: 0.24, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))

        let progress = CGFloat(idx) / CGFloat(max(totalFrames - 1, 1))
        ctx.setFillColor(CGColor(red: 0.94, green: 0.48, blue: 0.18, alpha: 1))
        ctx.fill(CGRect(x: 20 + progress * CGFloat(width - 90), y: 70, width: 50, height: 40))
      }
      CVPixelBufferUnlockBaseAddress(buffer, [])

      let pts = CMTime(value: CMTimeValue(idx), timescale: CMTimeScale(fps))
      XCTAssertTrue(adaptor.append(buffer, withPresentationTime: pts))
    }

    input.markAsFinished()
    await writer.finishWriting()
    XCTAssertEqual(writer.status, .completed)
    return url
  }

  // MARK: - 1. Socket Permissions, Discovery File, and sun_path Safety

  func testServerStart_enforcesPermissionsDiscoveryAndCleanupOnStop() throws {
    XCTAssertTrue(server.isRunning)
    XCTAssertTrue(FileManager.default.fileExists(atPath: socketURL.path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: discoveryURL.path))

    let sockAttrs = try FileManager.default.attributesOfItem(atPath: socketURL.path)
    XCTAssertEqual((sockAttrs[.posixPermissions] as? NSNumber)?.intValue, 0o600)

    let discAttrs = try FileManager.default.attributesOfItem(atPath: discoveryURL.path)
    XCTAssertEqual((discAttrs[.posixPermissions] as? NSNumber)?.intValue, 0o600)

    let data = try Data(contentsOf: discoveryURL)
    let discovery = try JSONDecoder().decode(NativeControlDiscoveryInfo.self, from: data)
    XCTAssertEqual(discovery.socketPath, socketURL.path)
    XCTAssertEqual(discovery.token, testToken)
    XCTAssertEqual(discovery.pid, ProcessInfo.processInfo.processIdentifier)

    server.stop()
    XCTAssertFalse(server.isRunning)
    XCTAssertFalse(FileManager.default.fileExists(atPath: socketURL.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: discoveryURL.path))
  }

  func testDefaultSocketURL_fallsBackToTmpWhenTempDirExceeds96Bytes() {
    let overlyLongTemp = "/var/folders/very/long/nested/directory/path/that/would/exceed/sun_path/limits/T/"
    let url = CinderdeckNativeControlServer.defaultSocketURL(temporaryDirectory: overlyLongTemp, uid: 501)
    XCTAssertTrue(url.path.hasPrefix("/tmp/cinderdeck-501/"))
    XCTAssertLessThanOrEqual(url.path.utf8.count, 96)
  }

  // MARK: - 2. Real AF_UNIX Persistent Connection: ping + status

  func testPersistentSocket_pingAndStatusSucceedOverSingleConnection() async throws {
    let sockPath = socketURL.path
    let token = testToken

    let (pingResp, statusResp) = try await Task.detached(priority: .userInitiated) {
      let client = try PersistentPOSIXClient(socketPath: sockPath)
      let ping = try client.sendRPC(id: "req-1", token: token, method: "ping")
      let status = try client.sendRPC(id: "req-2", token: token, method: "status")
      return (ping, status)
    }.value

    XCTAssertEqual(pingResp["id"] as? String, "req-1")
    XCTAssertEqual(pingResp["ok"] as? Bool, true)
    let pingResult = try XCTUnwrap(pingResp["result"] as? [String: Any])
    XCTAssertEqual(pingResult["ok"] as? Bool, true)
    XCTAssertEqual(pingResult["pid"] as? Int, Int(ProcessInfo.processInfo.processIdentifier))
    XCTAssertNotNil(pingResult["bundleId"] as? String)
    XCTAssertNotNil(pingResult["version"] as? String)

    XCTAssertEqual(statusResp["id"] as? String, "req-2")
    XCTAssertEqual(statusResp["ok"] as? Bool, true)
    let statusResult = try XCTUnwrap(statusResp["result"] as? [String: Any])
    XCTAssertNotNil(statusResult["state"] as? String)
    XCTAssertNotNil(statusResult["isRecording"] as? Bool)
    XCTAssertNotNil(statusResult["isActive"] as? Bool)
    XCTAssertNotNil(statusResult["hasScreenRecordingPermission"] as? Bool)
  }

  // MARK: - 3. Auth Rejection, Unknown Method, Malformed JSON, Not Recording

  func testSecurityAndErrorCodes_unauthorizedUnknownMalformedAndNotRecording() async throws {
    let sockPath = socketURL.path
    let token = testToken

    let responses = try await Task.detached(priority: .userInitiated) {
      let client = try PersistentPOSIXClient(socketPath: sockPath)
      let wrongToken = try client.sendRPC(id: "bad-tok", token: "wrong-token", method: "ping")
      let missingToken = try client.sendRPC(id: "no-tok", token: nil, method: "ping")
      let unknownMethod = try client.sendRPC(id: "unk", token: token, method: "does.not.exist")
      let malformed = try client.sendRawLine("{not valid json")
      let notRec = try client.sendRPC(id: "stop-idle", token: token, method: "recording.stop")
      return (wrongToken, missingToken, unknownMethod, malformed, notRec)
    }.value

    XCTAssertEqual(responses.0["id"] as? String, "bad-tok")
    XCTAssertEqual(responses.0["ok"] as? Bool, false)
    XCTAssertEqual((responses.0["error"] as? [String: Any])?["code"] as? String, "unauthorized")

    XCTAssertEqual(responses.1["id"] as? String, "no-tok")
    XCTAssertEqual(responses.1["ok"] as? Bool, false)
    XCTAssertEqual((responses.1["error"] as? [String: Any])?["code"] as? String, "unauthorized")

    XCTAssertEqual(responses.2["id"] as? String, "unk")
    XCTAssertEqual(responses.2["ok"] as? Bool, false)
    XCTAssertEqual((responses.2["error"] as? [String: Any])?["code"] as? String, "unknown_method")

    XCTAssertEqual(responses.3["ok"] as? Bool, false)
    XCTAssertEqual((responses.3["error"] as? [String: Any])?["code"] as? String, "invalid_request")

    XCTAssertEqual(responses.4["id"] as? String, "stop-idle")
    XCTAssertEqual(responses.4["ok"] as? Bool, false)
    XCTAssertEqual((responses.4["error"] as? [String: Any])?["code"] as? String, "not_recording")
  }

  // MARK: - 4. recording.injectEvent Over Real Socket

  func testRecordingInjectEvent_overRealSocket() async throws {
    let sockPath = socketURL.path
    let token = testToken

    let resp = try await Task.detached(priority: .userInitiated) {
      let client = try PersistentPOSIXClient(socketPath: sockPath)
      return try client.sendRPC(
        id: "inj-1",
        token: token,
        method: "recording.injectEvent",
        params: [
          "kind": "click",
          "normalizedPoint": ["x": 0.45, "y": 0.35],
          "button": "left",
          "clickCount": 1,
          "label": "Run Button",
        ]
      )
    }.value

    XCTAssertEqual(resp["id"] as? String, "inj-1")
    XCTAssertEqual(resp["ok"] as? Bool, true)
    let result = try XCTUnwrap(resp["result"] as? [String: Any])
    XCTAssertEqual(result["accepted"] as? Bool, true)
    XCTAssertEqual(result["active"] as? Bool, false)
  }

  // MARK: - 5. End-to-End promo.render + recording.contactSheet + recording.frames Over UDS

  func testPromoRenderAndContactSheetAndFrames_endToEndOverSocket() async throws {
    let inputMP4 = try await synthesizeTestMP4()
    let promoMP4 = shortTempDir.appendingPathComponent("promo-out.mp4")
    let sheetJPG = shortTempDir.appendingPathComponent("qa-sheet.jpg")
    let sockPath = socketURL.path
    let token = testToken

    let (promoResp, contactResp, framesResp) = try await Task.detached(priority: .userInitiated) {
      let client = try PersistentPOSIXClient(socketPath: sockPath)

      // 1. Render promo video with studio backdrop + inline in-memory contact sheet base64!
      let promo = try client.sendRPC(
        id: "promo-1",
        token: token,
        method: "promo.render",
        params: [
          "sourcePath": inputMP4.path,
          "outputPath": promoMP4.path,
          "codec": "h264",
          "quality": "medium",
          "fps": 24,
          "canvas": [
            "aspectRatio": "16:9",
            "maxWidth": 640,
            "background": ["kind": "gradient", "preset": "tahoe-dark"],
            "padding": 24,
            "cornerRadius": 10,
            "shadowIntensity": 0.5,
          ],
          "includeContactSheetBase64": true,
          "contactSheetColumns": 2,
          "contactSheetRows": 2,
          "contactSheetWidth": 640,
        ]
      )

      // 2. Generate explicit contact sheet JPEG + inline base64 from the rendered promo MP4.
      let sheet = try client.sendRPC(
        id: "sheet-1",
        token: token,
        method: "recording.contactSheet",
        params: [
          "videoPath": promoMP4.path,
          "outputPath": sheetJPG.path,
          "columns": 2,
          "rows": 2,
          "width": 640,
          "jpegQuality": 0.82,
          "includeBase64": true,
          "markers": [
            ["time": 0.4, "label": "Highlight"],
          ],
        ]
      )

      // 3. Extract discrete frames over UDS.
      let frames = try client.sendRPC(
        id: "frames-1",
        token: token,
        method: "recording.frames",
        params: [
          "videoPath": promoMP4.path,
          "timestamps": [0.1, 0.8],
          "maxWidth": 320,
          "jpegQuality": 0.8,
          "includeBase64": true,
        ]
      )

      return (promo, sheet, frames)
    }.value

    // Validate promo.render response
    XCTAssertEqual(promoResp["ok"] as? Bool, true, "promo.render failed: \(promoResp)")
    let promoResult = try XCTUnwrap(promoResp["result"] as? [String: Any])
    XCTAssertEqual(promoResult["outputPath"] as? String, promoMP4.path)
    XCTAssertTrue(FileManager.default.fileExists(atPath: promoMP4.path))
    XCTAssertGreaterThan(promoResult["frameCount"] as? Int ?? 0, 10)
    XCTAssertGreaterThan(promoResult["width"] as? Int ?? 0, 0)
    XCTAssertGreaterThan(promoResult["height"] as? Int ?? 0, 0)

    let promoSheetB64 = try XCTUnwrap(promoResult["contactSheetBase64"] as? String)
    let promoSheetBytes = try XCTUnwrap(Data(base64Encoded: promoSheetB64))
    XCTAssertGreaterThan(promoSheetBytes.count, 500)
    // JPEG magic bytes FF D8
    XCTAssertEqual(promoSheetBytes[0], 0xFF)
    XCTAssertEqual(promoSheetBytes[1], 0xD8)

    // Validate recording.contactSheet response
    XCTAssertEqual(contactResp["ok"] as? Bool, true, "recording.contactSheet failed: \(contactResp)")
    let sheetResult = try XCTUnwrap(contactResp["result"] as? [String: Any])
    XCTAssertEqual(sheetResult["outputPath"] as? String, sheetJPG.path)
    XCTAssertTrue(FileManager.default.fileExists(atPath: sheetJPG.path))
    XCTAssertEqual(sheetResult["columns"] as? Int, 2)
    XCTAssertEqual(sheetResult["rows"] as? Int, 2)
    XCTAssertEqual((sheetResult["cells"] as? [[String: Any]])?.count, 4)
    let sheetB64 = try XCTUnwrap(sheetResult["jpegBase64"] as? String)
    let sheetBytes = try XCTUnwrap(Data(base64Encoded: sheetB64))
    XCTAssertEqual(sheetBytes[0], 0xFF)
    XCTAssertEqual(sheetBytes[1], 0xD8)

    // Validate recording.frames response
    XCTAssertEqual(framesResp["ok"] as? Bool, true, "recording.frames failed: \(framesResp)")
    let framesResult = try XCTUnwrap(framesResp["result"] as? [String: Any])
    let frameItems = try XCTUnwrap(framesResult["frames"] as? [[String: Any]])
    XCTAssertEqual(frameItems.count, 2)
    let firstFrameB64 = try XCTUnwrap(frameItems[0]["jpegBase64"] as? String)
    let firstFrameBytes = try XCTUnwrap(Data(base64Encoded: firstFrameB64))
    XCTAssertEqual(firstFrameBytes[0], 0xFF)
    XCTAssertEqual(firstFrameBytes[1], 0xD8)
  }

  // MARK: - 6. CinderdeckCLI Non-Interception, Argument Parsing & Endpoint Discovery

  func testCLI_doesNotInterceptFinderOrGUILaunchArguments() {
    XCTAssertFalse(CinderdeckCLI.shouldIntercept(["/Applications/Cinderdeck.app/Contents/MacOS/Cinderdeck"]))
    XCTAssertFalse(CinderdeckCLI.shouldIntercept(["Cinderdeck", "-psn_0_12345"]))
    XCTAssertFalse(CinderdeckCLI.shouldIntercept(["Cinderdeck", "-NSDocumentRevisionsDebugMode", "YES"]))
    XCTAssertFalse(CinderdeckCLI.shouldIntercept(["Cinderdeck", "--check-screen-capture-granted"]))
    XCTAssertFalse(CinderdeckCLI.shouldIntercept(["Cinderdeck", "-AppleLanguages", "(en)"]))
    XCTAssertNil(CinderdeckCLI.runIfRequested(["Cinderdeck", "-psn_0_12345"]))

    for cmd in ["status", "windows", "capture", "repro", "promo", "help", "--help"] {
      XCTAssertTrue(CinderdeckCLI.shouldIntercept(["cinderdeck", cmd]), "Expected CLI to intercept \(cmd)")
    }
  }

  func testCLI_parsesCaptureReproAndPromoCommands() throws {
    let cap = try CinderdeckCLI.parse(
      [
        "cinderdeck", "capture",
        "--window-id", "42",
        "--rect", "10,20,800,600",
        "--format", "jpeg",
        "--quality", "0.85",
        "--max-dim", "1600",
        "--out", "shot.jpg",
      ],
      currentDirectory: "/tmp"
    )
    if case .rpc(let method, let params) = cap {
      XCTAssertEqual(method, "capture.screenshot")
      XCTAssertEqual(params?["windowID"]?.intValue, 42)
      XCTAssertEqual(params?["format"]?.stringValue, "jpeg")
      XCTAssertEqual(params?["maxDimension"]?.intValue, 1600)
      XCTAssertEqual(params?["outputPath"]?.stringValue, "/tmp/shot.jpg")
      XCTAssertEqual(params?["rect"]?["width"]?.doubleValue, 800)
    } else {
      XCTFail("Expected .rpc for capture")
    }

    let reproMark = try CinderdeckCLI.parse(
      ["cinderdeck", "repro", "mark", "Clicked", "Save", "--outcome", "pass", "--kind", "check"]
    )
    if case .rpc(let method, let params) = reproMark {
      XCTAssertEqual(method, "recording.mark")
      XCTAssertEqual(params?["label"]?.stringValue, "Clicked Save")
      XCTAssertEqual(params?["outcome"]?.stringValue, "pass")
      XCTAssertEqual(params?["kind"]?.stringValue, "check")
    } else {
      XCTFail("Expected .rpc for repro mark")
    }

    let promo = try CinderdeckCLI.parse(
      [
        "cinderdeck", "promo", "render",
        "--source", "/tmp/in.mp4",
        "--out", "/tmp/out.mp4",
        "--gif", "/tmp/out.gif",
        "--contact-sheet", "/tmp/sheet.jpg",
        "--aspect", "16:9",
        "--background", "tahoe-dark",
        "--padding", "64",
        "--corner-radius", "16",
        "--shadow", "0.65",
        "--auto-zoom",
        "--click-ripples",
        "--keystroke-hud",
        "--smooth-cursor",
        "--codec", "hevc",
      ]
    )
    if case .promoRender(let spec) = promo {
      XCTAssertEqual(spec.sourcePath, "/tmp/in.mp4")
      XCTAssertEqual(spec.outputPath, "/tmp/out.mp4")
      XCTAssertEqual(spec.gifOutputPath, "/tmp/out.gif")
      XCTAssertEqual(spec.contactSheetPath, "/tmp/sheet.jpg")
      XCTAssertEqual(spec.canvas?.aspectRatio, .ratio16x9)
      XCTAssertEqual(spec.canvas?.background.preset, "tahoe-dark")
      XCTAssertEqual(spec.canvas?.padding, 64)
      XCTAssertEqual(spec.canvas?.cornerRadius, 16)
      XCTAssertEqual(spec.canvas?.shadowIntensity, 0.65)
      XCTAssertEqual(spec.autoZoom?.enabled, true)
      XCTAssertEqual(spec.overlays?.clickRipples, true)
      XCTAssertEqual(spec.overlays?.keystrokeHud, true)
      XCTAssertEqual(spec.overlays?.smoothCursor, true)
      XCTAssertEqual(spec.codec, .hevc)
    } else {
      XCTFail("Expected .promoRender")
    }

    let qa = try CinderdeckCLI.parse(
      ["cinderdeck", "promo", "qa", "--video", "/tmp/in.mp4", "--out", "/tmp/qa.jpg", "--columns", "3", "--rows", "2", "--width", "1200"]
    )
    XCTAssertEqual(
      qa,
      .promoQA(
        videoPath: "/tmp/in.mp4",
        outputPath: "/tmp/qa.jpg",
        columns: 3,
        rows: 2,
        width: 1200,
        jpegQuality: 0.86,
        includeBase64: false
      )
    )
  }

  func testCLISocketClient_resolvesEnvAndDiscoveryAndCallsLiveServer() async throws {
    // 1. Discovery file resolution
    let fromDiscovery = try NativeControlSocketClient.resolveEndpoint(
      environment: [:],
      discoveryURL: discoveryURL
    )
    XCTAssertEqual(fromDiscovery.socketPath, socketURL.path)
    XCTAssertEqual(fromDiscovery.token, testToken)

    // 2. Env var override
    let fromEnv = try NativeControlSocketClient.resolveEndpoint(
      environment: [
        "CINDERDECK_NATIVE_SOCKET": "/tmp/custom.sock",
        "CINDERDECK_NATIVE_TOKEN": "custom-tok",
      ],
      discoveryURL: discoveryURL
    )
    XCTAssertEqual(fromEnv.socketPath, "/tmp/custom.sock")
    XCTAssertEqual(fromEnv.token, "custom-tok")

    // 3. Live call via NativeControlSocketClient
    let sock = fromDiscovery.socketPath
    let tok = fromDiscovery.token
    let result = try await Task.detached(priority: .userInitiated) {
      try NativeControlSocketClient.call(socketPath: sock, token: tok, method: "ping")
    }.value
    XCTAssertEqual(result["ok"]?.boolValue, true)
    XCTAssertEqual(result["pid"]?.intValue, Int(ProcessInfo.processInfo.processIdentifier))
  }

  func testPromoRender_mcpStyleSimplifiedZoomSegmentsAndDefaultOutputAndIncludeContactSheet() async throws {
    let inputMP4 = try await synthesizeTestMP4(filename: "mcp-input.mp4")
    let sockPath = socketURL.path
    let token = testToken

    let resp = try await Task.detached(priority: .userInitiated) {
      let client = try PersistentPOSIXClient(socketPath: sockPath)
      return try client.sendRPC(
        id: "mcp-promo-1",
        token: token,
        method: "promo.render",
        params: [
          "sourcePath": inputMP4.path,
          "includeContactSheet": true,
          "zoomSegments": [
            ["startTime": 0.1, "endTime": 0.9, "zoomLevel": 1.8, "x": 0.35, "y": 0.45],
          ],
          "canvas": [
            "aspectRatio": "16:9",
            "maxWidth": 480,
            "background": ["kind": "gradient", "preset": "tahoe-dark"],
            "padding": 16,
            "cornerRadius": 8,
            "shadowIntensity": 0.4,
          ],
          "codec": "h264",
          "quality": "low",
          "fps": 24,
        ]
      )
    }.value

    XCTAssertEqual(resp["ok"] as? Bool, true, "MCP-style promo.render failed: \(resp)")
    let result = try XCTUnwrap(resp["result"] as? [String: Any])
    let outputPath = try XCTUnwrap(result["outputPath"] as? String)
    XCTAssertTrue(outputPath.hasSuffix("mcp-input-promo.mp4"))
    XCTAssertTrue(FileManager.default.fileExists(atPath: outputPath))
    XCTAssertEqual(result["zoomSegmentCount"] as? Int, 1)

    let sheetB64 = try XCTUnwrap(result["contactSheetBase64"] as? String)
    let sheetBytes = try XCTUnwrap(Data(base64Encoded: sheetB64))
    XCTAssertEqual(sheetBytes[0], 0xFF)
    XCTAssertEqual(sheetBytes[1], 0xD8)
  }
}
