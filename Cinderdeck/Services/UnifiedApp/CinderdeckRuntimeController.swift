import AppKit
import Combine
import Darwin
import Foundation

/// Cinderdeck remains the application. Its runtime is one captured, supervised child.
@MainActor
final class CinderdeckRuntimeController: ObservableObject {
  static let shared = CinderdeckRuntimeController()
  static let capturePromptIcon = "sparkles"
  static let capturePromptTitle = String(localized: "Ask agent…")
  enum Phase: String { case absent, idle, starting, running, closing, exited, failed }

  @Published private(set) var phase = Phase.idle
  @Published private(set) var ready = false
  @Published private(set) var lastError: String?
  private var process: Process?
  private var input: FileHandle?
  private var output: FileHandle?
  private var installationID: String?
  private var uiToken: String?
  private var stopping = false
  private var quitRequested = false
  private var pendingRoute: CinderdeckRuntimeMessage?
  private var pendingCapture: CinderdeckRuntimeMessage?
  private var reproLogStreamingActive = false

  var running: Bool { process?.isRunning == true }
  var available: Bool { (try? executableURL()) != nil }
  var configured: Bool {
    ProcessInfo.processInfo.environment["CINDERDECK_RUNTIME_PATH"].map { !$0.isEmpty } == true ||
      Bundle.main.url(forResource: "Cinderdeck", withExtension: "app") != nil
  }

  private func executableURL() throws -> URL? {
    let environment = ProcessInfo.processInfo.environment
    let requested: URL?
    if let override = environment["CINDERDECK_RUNTIME_PATH"], !override.isEmpty {
      guard override.hasPrefix("/"), override.utf8.count <= 4096, !override.contains("\0") else {
        throw StackControlError.invalid("Cinderdeck runtime override must be an absolute executable path")
      }
      let source = URL(fileURLWithPath: override).resolvingSymlinksInPath()
      requested = source.pathExtension == "app" ? source.appendingPathComponent("Contents/MacOS/Cinderdeck") : source
    } else {
      requested = Bundle.main.url(forResource: "Cinderdeck", withExtension: "app")?.appendingPathComponent("Contents/MacOS/Cinderdeck")
    }
    guard let requested else { return nil }
    let url = requested.resolvingSymlinksInPath()
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    let owner = (attributes[.ownerAccountID] as? NSNumber)?.uint32Value
    let permissions = (attributes[.posixPermissions] as? NSNumber)?.intValue ?? 0
    guard attributes[.type] as? FileAttributeType == .typeRegular,
      FileManager.default.isExecutableFile(atPath: url.path), owner == getuid() || owner == 0,
      permissions & 0o022 == 0 else {
      throw StackControlError.invalid("Cinderdeck runtime must be a trusted local executable")
    }
    return url
  }

  @discardableResult
  func startIfAvailable() -> Bool {
    if running { return true }
    do {
      guard let executable = try executableURL() else { phase = .absent; return false }
      let child = Process(), stdin = Pipe(), stdout = Pipe()
      guard fcntl(stdin.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) != -1 else {
        throw StackControlError(code: "host_unavailable", message: "Could not establish the agent window control pipe")
      }
      child.executableURL = executable
      child.currentDirectoryURL = executable.deletingLastPathComponent()
      var environment = ProcessInfo.processInfo.environment
      environment["CINDERDECK_NATIVE_HOST"] = "1"
      let nativeServer = CinderdeckNativeControlServer.shared
      if nativeServer.isRunning {
        environment["CINDERDECK_NATIVE_SOCKET"] = nativeServer.socketURL.path
        environment["CINDERDECK_NATIVE_TOKEN"] = nativeServer.token
      }
      let runtimeDirectory = StackControlPaths.directory.appendingPathComponent("T3Runtime", isDirectory: true)
      let profileDirectory = runtimeDirectory.appendingPathComponent("Profile", isDirectory: true)
      try FileManager.default.createDirectory(at: profileDirectory, withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
      environment.removeValue(forKey: "VITE_DEV_SERVER_URL")
      environment.removeValue(forKey: "ELECTRON_RUN_AS_NODE")
      environment["T3CODE_DISABLE_AUTO_UPDATE"] = "true"
      environment["T3CODE_TELEMETRY_ENABLED"] = "false"
      environment["T3CODE_HOME"] = runtimeDirectory.path
      environment["CINDERDECK_PROFILE_ROOT"] = profileDirectory.path
      let excelHelper = executable.deletingLastPathComponent()
        .deletingLastPathComponent()
        .appendingPathComponent("Resources/native/cinderdeck-mac-external-debug")
      if FileManager.default.isExecutableFile(atPath: excelHelper.path) {
        environment["CINDERDECK_MAC_EXTERNAL_DEBUG_PATH"] = excelHelper.path
      }
      child.environment = environment
      child.standardInput = stdin
      child.standardOutput = stdout
      child.standardError = FileHandle.nullDevice
      let framer = CinderdeckRuntimeOutputFramer(limit: 131_072) { [weak self, weak child] line in
        let controller = self, owner = child
        Task { @MainActor in
          guard let controller, let owner, controller.process === owner else { return }
          controller.receive(line)
        }
      }
      stdout.fileHandleForReading.readabilityHandler = { handle in
        let data = handle.availableData
        if data.isEmpty { handle.readabilityHandler = nil }
        else { framer.consume(data) }
      }
      child.terminationHandler = { [weak self] child in
        let controller = self
        Task { @MainActor in controller?.didExit(child) }
      }
      process = child
      input = stdin.fileHandleForWriting
      output = stdout.fileHandleForReading
      ready = false; stopping = false; quitRequested = false; lastError = nil; phase = .starting
      do { try child.run() }
      catch { cleanup(); throw error }
      // Do not retain unused parent copies of the child's pipe endpoints.
      try? stdin.fileHandleForReading.close()
      try? stdout.fileHandleForWriting.close()
      DiagnosticLogger.shared.log(.info, .lifecycle, "Unified agent window started", context: ["pid": String(child.processIdentifier)])
      return true
    } catch {
      phase = .failed
      lastError = "The unified agent window could not start. \(error.localizedDescription)"
      DiagnosticLogger.shared.log(.warning, .lifecycle, "Unified agent window could not start")
      return false
    }
  }

  /// Returns true only when this is a unified build. A configured failure is not a fallback.
  @discardableResult
  func show(workspaceID: String? = nil, section: String? = nil) -> Bool {
    do {
      guard try executableURL() != nil else { return false }
      pendingRoute = section?.hasPrefix("settings:") == true ? CinderdeckRuntimeMessage(type: "settings-open") : nil
      guard startIfAvailable() else { throw StackControlError(code: "host_unavailable", message: lastError ?? "The agent window is unavailable") }
      if ready { try flushRoute() }
      return true
    } catch {
      let alert = NSAlert()
      alert.messageText = "The unified workspace window is unavailable"
      alert.informativeText = error.localizedDescription
      alert.runModal()
      return true
    }
  }

  /// Reveal the owned window without changing its saved route, including
  /// while its renderer is loading. The inherited pipe queues startup requests.
  func activateOwnedWindow() {
    guard running, !stopping else { return }
    do { try send(CinderdeckRuntimeMessage(type: "activate")) }
    catch {
      DiagnosticLogger.shared.log(.warning, .lifecycle, "Could not activate the unified window")
    }
  }

  /// Called by an explicit native UI action for a specific saved capture.
  @discardableResult
  func promptAboutCapture(at url: URL) -> Bool {
    do {
      guard url.isFileURL, !stopping, startIfAvailable() else {
        throw StackControlError(code: "host_unavailable", message: "Open the Cinderdeck window and try again.")
      }
      pendingCapture = CinderdeckRuntimeMessage(
        type: "capture-prompt",
        requestID: UUID().uuidString,
        capturePath: url.standardizedFileURL.path
      )
      if ready { try flushRoute() }
      return true
    } catch {
      pendingCapture = nil
      let alert = NSAlert(error: error)
      alert.messageText = "Could not open the capture prompt"
      alert.runModal()
      return false
    }
  }

  /// Give the runtime a distinct copy of the editor's output. Keep it available
  /// for the attachment reader and let the capture cache clean it up later.
  @discardableResult
  func promptAboutEditedCapture(
    sourceURL: URL?,
    fileExtension: String,
    export: (URL) async throws -> Void
  ) async throws -> Bool {
    let directory = TempCaptureManager.shared.tempCaptureDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700])
    let name = sourceURL?.deletingPathExtension().lastPathComponent ?? String(localized: "Screenshot")
    let output = directory.appendingPathComponent(String(name.prefix(55)) + "-edited")
      .appendingPathExtension(fileExtension)
    var handedOff = false
    defer {
      if !handedOff { try? FileManager.default.removeItem(at: directory) }
    }

    try await export(output)
    try Task.checkCancellation()
    handedOff = promptAboutCapture(at: output)
    return handedOff
  }

  /// Hide both processes as one macOS application. Dock/app-switcher activation
  /// later reveals the same owned window through the ordinary activation path.
  func hideOwnedWindow() {
    guard running, !stopping else { return }
    try? send(CinderdeckRuntimeMessage(type: "hide"))
  }

  private func send(_ message: CinderdeckRuntimeMessage) throws {
    guard let input, running else { throw StackControlError(code: "host_unavailable", message: "The agent window is not running") }
    var data = try JSONEncoder().encode(message)
    let limit = message.type == "app-context" ? 3_000_000 : message.type == "settings" ? 131_072 : 16_384
    guard data.count < limit else { throw StackControlError.invalid("Agent window request exceeds its limit") }
    data.append(10)
    try input.write(contentsOf: data)
  }

  func setReproLogStreaming(active: Bool) {
    reproLogStreamingActive = active
    guard ready, !stopping else { return }
    try? send(CinderdeckRuntimeMessage(type: "repro-log-control", active: active))
  }

  private func flushRoute() throws {
    if let pendingRoute {
      try send(pendingRoute); self.pendingRoute = nil
    }
    if let pendingCapture {
      try send(pendingCapture); self.pendingCapture = nil
    }
    if reproLogStreamingActive {
      try send(CinderdeckRuntimeMessage(type: "repro-log-control", active: true))
    }
    try send(CinderdeckRuntimeMessage(type: "activate"))
  }

  private func receive(_ line: Data) {
    if line == Data("CINDERDECK_RUNTIME_READY".utf8) {
      guard !stopping else { return }
      ready = true; phase = .running
      do { try flushRoute() }
      catch {
        lastError = "The agent window could not receive its route."
        let alert = NSAlert(); alert.messageText = "The workspace could not open"; alert.informativeText = error.localizedDescription; alert.runModal()
      }
      return
    }
    let captureSettingsPrefix = Data("CINDERDECK_CAPTURE_PROMPT_SETTINGS ".utf8)
    if !stopping, ready, line.starts(with: captureSettingsPrefix) {
      let data = Data(line.dropFirst(captureSettingsPrefix.count))
      guard data.count <= 16_384,
        let request = try? JSONDecoder().decode(CapturePromptPreferences.Request.self, from: data)
      else { return }
      do {
        let settings = try CapturePromptPreferences.handle(request)
        try send(CinderdeckRuntimeMessage(type: "capture-prompt-settings", requestID: request.requestID.uuidString,
          settings: settings.json))
      } catch {
        try? send(CinderdeckRuntimeMessage(type: "capture-prompt-settings", requestID: request.requestID.uuidString,
          error: error.localizedDescription))
      }
      return
    }
    let reproLogPrefix = Data("CINDERDECK_REPRO_LOG ".utf8)
    if !stopping, ready, line.starts(with: reproLogPrefix) {
      let data = Data(line.dropFirst(reproLogPrefix.count))
      if data.count <= 16_384,
        let payload = try? JSONDecoder().decode(CinderdeckRuntimeReproLogPayload.self, from: data) {
        ReproRecorder.shared.appendRuntimeLog(payload)
      }
      return
    }
    if line == Data("CINDERDECK_RUNTIME_QUIT_REQUEST".utf8) {
      guard !stopping, !quitRequested else { return }
      quitRequested = true
      // terminateLater enters AppKit's nested event loop. Calling it inside the
      // stdout MainActor task keeps that task active and blocks the asynchronous
      // shutdown task that must reply. A dispatch-main block also holds that
      // queue during the nested loop, so use a run-loop callback instead.
      RunLoop.main.perform(inModes: [.common]) { [weak self] in
        MainActor.assumeIsolated {
          NSApp.terminate(nil)
          // A cancelled native quit must allow a subsequent explicit Quit request.
          self?.quitRequested = false
        }
      }
      return
    }
  }

  private func didExit(_ child: Process) {
    guard process === child else { return }
    let expected = stopping
    let relaunch = !expected && child.terminationStatus == 75
    cleanup()
    phase = expected || child.terminationStatus == 0 ? .exited : .failed
    if relaunch { _ = startIfAvailable(); return }
    if !expected && child.terminationStatus != 0 { lastError = "The agent window exited. Reopen Cinderdeck to reconnect to your saved conversations." }
    DiagnosticLogger.shared.log(.info, .lifecycle, "Unified agent window exited", context: ["status": String(child.terminationStatus)])
  }

  private func cleanup() {
    output?.readabilityHandler = nil
    try? input?.close(); try? output?.close()
    input = nil; output = nil; process = nil; ready = false; uiToken = nil
  }

  /// No kill by name or PID discovery. The child settles its own backend pool before exit.
  func stopForTermination() async -> Bool {
    guard let child = process, child.isRunning else { return true }
    stopping = true; phase = .closing
    do { try send(CinderdeckRuntimeMessage(type: "quit")) }
    catch { try? input?.close(); input = nil }
    while child.isRunning {
      let deadline = ContinuousClock.now.advanced(by: .seconds(20))
      while child.isRunning && ContinuousClock.now < deadline {
        try? await Task.sleep(for: .milliseconds(100))
      }
      if !child.isRunning { break }
      let alert = NSAlert()
      alert.messageText = "Agent sessions are still closing"
      alert.informativeText = "Wait for the agent runtime to finish shutting down, or keep Cinderdeck open to inspect it."
      alert.addButton(withTitle: "Keep waiting"); alert.addButton(withTitle: "Keep Cinderdeck open")
      if alert.runModal() != .alertFirstButtonReturn { return false }
    }
    return true
  }

  func closeInputOnTermination() { try? input?.close(); input = nil }

  func authorizesUI(token: String) -> Bool { running && ready && !stopping && token == uiToken }

  func status() -> JSONValue {
    .object(["available": .bool(available), "running": .bool(running), "ready": .bool(ready), "phase": .string(phase.rawValue),
      "pid": process.map { .number(Double($0.processIdentifier)) } ?? .null,
      "installationID": installationID.map(JSONValue.string) ?? .null])
  }
}
