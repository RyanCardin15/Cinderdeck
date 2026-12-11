import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit

// Captures and controls explicitly selected native windows. WebKit's own Inspector
// remains in the host application; this helper never connects to Apple's private
// remote-inspector Mach service and never injects into Office.
//
// It links only public frameworks. One undocumented symbol is used when present:
// a read-only `_AXUIElementGetWindow` lookup that tells which window an
// Accessibility element describes. It is resolved at run time, never required,
// and replaced by a public matcher when absent; Windows.swift has the details.
//
// Protocol: JSON lines on stdin and stdout, answered by request id. A frame asked
// for with `binary: true` is answered by one JSON line whose `binary` field counts
// the raw JPEG bytes that follow it.
enum Failure: String, Error {
  case screen_permission, accessibility_permission, target_missing, invalid_command, unavailable, app_missing
}

// MARK: Output

private let output = NSLock()
private func writeAll(_ data: Data) {
  data.withUnsafeBytes { bytes in
    guard let base = bytes.baseAddress else { return }
    var offset = 0
    while offset < bytes.count {
      let written = write(STDOUT_FILENO, base + offset, bytes.count - offset)
      if written > 0 {
        offset += written
      } else if written < 0, errno == EINTR {
        continue
      } else if written < 0, errno == EAGAIN {
        usleep(500)
      } else {
        // The server closed the pipe; there is no one left to answer.
        exit(0)
      }
    }
  }
}
func jsonLine(_ value: Any) -> Data? {
  guard JSONSerialization.isValidJSONObject(value),
    var data = try? JSONSerialization.data(withJSONObject: value)
  else { return nil }
  data.append(10)
  return data
}
/// Writes one message. Replies and stream events come from many threads, so a
/// line and any bytes it announces go out together under one lock.
func emitMessage(_ line: Data, _ payload: Data? = nil) {
  output.lock()
  defer { output.unlock() }
  writeAll(line)
  if let payload { writeAll(payload) }
}
func emit(_ value: Any) {
  if let line = jsonLine(value) { emitMessage(line) }
}
func epochMilliseconds() -> Double { Date().timeIntervalSince1970 * 1000 }

// MARK: Requests

struct Params: @unchecked Sendable {
  private let raw: [String: Any]
  init(_ raw: [String: Any] = [:]) { self.raw = raw }
  /// A JSON null is the same as an absent parameter.
  subscript(key: String) -> Any? {
    guard let value = raw[key], !(value is NSNull) else { return nil }
    return value
  }
  func string(_ key: String) -> String? { self[key] as? String }
  func int(_ key: String) -> Int? { self[key] as? Int }
  func double(_ key: String) -> Double? { self[key] as? Double }
  func bool(_ key: String) -> Bool? { self[key] as? Bool }
}

/// A reply is one JSON object, optionally followed by raw bytes it announces.
enum Reply: @unchecked Sendable {
  case json([String: Any])
  case binary([String: Any], Data)

  /// The JSON line and the bytes after it, or nil if the result cannot be encoded.
  func message(id: Int) -> (line: Data, payload: Data?)? {
    switch self {
    case .json(let result):
      return jsonLine(["id": id, "result": result]).map { ($0, nil) }
    case .binary(let result, let payload):
      return jsonLine(["id": id, "result": result]).map { ($0, payload) }
    }
  }
}

final class Locked<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Value
  init(_ value: Value) { self.value = value }
  func withLock<Result>(_ body: (inout Value) throws -> Result) rethrows -> Result {
    lock.lock()
    defer { lock.unlock() }
    return try body(&value)
  }
}

/// Runs work in order within each key while different keys run side by side. Work
/// given several keys waits for, and is waited on by, each of them.
final class Lanes: @unchecked Sendable {
  private let lock = NSLock()
  private var tails: [String: (id: UInt64, task: Task<Void, Never>)] = [:]
  private var issued: UInt64 = 0

  func run(_ keys: [String], _ operation: @escaping @Sendable () async -> Void) {
    lock.lock()
    let previous = keys.compactMap { tails[$0]?.task }
    issued += 1
    let id = issued
    let task = Task.detached(priority: .userInitiated) {
      for task in previous { await task.value }
      await operation()
      self.finished(keys, id)
    }
    for key in keys { tails[key] = (id, task) }
    lock.unlock()
  }
  private func finished(_ keys: [String], _ id: UInt64) {
    lock.lock()
    for key in keys where tails[key]?.id == id { tails.removeValue(forKey: key) }
    lock.unlock()
  }
  /// Waits until every lane is empty.
  func drain() async {
    while true {
      let tasks = lock.withLock { tails.values.map(\.task) }
      if tasks.isEmpty { return }
      for task in tasks { await task.value }
    }
  }
}

// US-layout virtual key codes.
let keyCodes: [String: CGKeyCode] = [
  "Enter": 36, "Tab": 48, "Space": 49, "Escape": 53, "Backspace": 51, "Delete": 117,
  "ArrowLeft": 123, "ArrowRight": 124, "ArrowDown": 125, "ArrowUp": 126, "Home": 115, "End": 119,
  "PageUp": 116, "PageDown": 121, "F1": 122, "F2": 120, "F3": 99, "F4": 118, "F5": 96, "F6": 97,
  "F7": 98, "F8": 100, "F9": 101, "F10": 109, "F11": 103, "F12": 111, "a": 0, "s": 1, "d": 2,
  "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14,
  "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24,
  "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34,
  "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
  "m": 46, ".": 47, "`": 50,
]

// MARK: Session

/// One attached window. Frame and timeline reads run freely; everything that
/// touches Accessibility or posts input runs in order on this session's own queue,
/// so a slow or hung app delays only its own window.
final class Session: @unchecked Sendable {
  static let inputMethods: Set<String> = [
    "Native.focus", "Native.press", "Native.move", "Native.scroll", "Native.click", "Native.drag",
    "Native.type", "Native.key",
  ]
  private static let paceQueue = DispatchQueue(label: "deckhand.external.pace", qos: .utility)

  let pid: pid_t
  let windowID: CGWindowID
  let frames: Frames
  let focus = FocusCache()
  private let capture: Capture
  private let queue: DispatchQueue
  private let pace: DispatchSourceTimer
  private let meter = Locked<ProcessMeter?>(nil)
  private let metricsMeter = Locked<ProcessMeter?>(nil)
  // Confined to `queue`.
  private var axWindow: AXUIElement?
  private var refs: [AXUIElement] = []
  private var previousSnapshotByRoot: [String: [String]] = [:]
  private var observer: FocusObserver?
  private var observerTriedAt = -Double.infinity

  init(id: String) throws {
    let parts = id.split(separator: ":")
    guard parts.count == 3, parts[0] == "mac", let pid = Int32(parts[1]),
      let window = UInt32(parts[2]), pid > 0
    else { throw Failure.invalid_command }
    self.pid = pid
    windowID = window
    let frames = Frames(targetID: id)
    self.frames = frames
    capture = Capture(pid: pid, windowID: window, frames: frames)
    queue = DispatchQueue(label: "deckhand.external.session.\(window)", qos: .userInitiated)
    // Lowers the capture tier as activity fades; silent while the stream is parked.
    pace = DispatchSource.makeTimerSource(queue: Self.paceQueue)
    pace.setEventHandler { [frames] in frames.tick() }
    pace.schedule(deadline: .distantFuture)
    pace.activate()
    frames.onTier = { [weak self] in self?.tierChanged() }
  }
  deinit { pace.cancel() }

  private func tierChanged() {
    capture.sync()
    Self.paceQueue.async { [weak self] in self?.repace() }
  }
  /// Runs on the pace queue, so the timer always reflects the latest tier.
  private func repace() {
    if frames.tier == .parked || frames.isStopped {
      pace.schedule(deadline: .distantFuture)
    } else {
      pace.schedule(
        deadline: .now() + .milliseconds(250), repeating: .milliseconds(250),
        leeway: .milliseconds(50))
    }
  }
  private func onQueue<Value>(_ work: @escaping () throws -> Value) async throws -> Value {
    try await withCheckedThrowingContinuation { continuation in
      queue.async { continuation.resume(with: Result { try work() }) }
    }
  }
  func info() throws -> WindowInfo { try windowInfo(pid: pid, windowID: windowID) }

  func start() async throws {
    try await capture.start()
    Self.paceQueue.async { [weak self] in self?.repace() }
    // A minimized window produces no frames; attach anyway rather than stalling
    // the helper, and report the image as unavailable until one arrives.
    await frames.wait(after: 0, timeout: .seconds(3))
  }
  func stop() async {
    pace.cancel()
    meter.withLock {
      $0?.stop()
      $0 = nil
    }
    metricsMeter.withLock {
      $0?.stop()
      $0 = nil
    }
    await capture.shutdown()
    frames.stop()
    try? await onQueue {
      self.observer?.stop()
      self.observer = nil
      self.refs = []
      self.axWindow = nil
    }
  }

  func command(_ method: String, _ params: Params) async throws -> Reply {
    switch method {
    case "Native.frame": return try await frame(params)
    case "Native.pauseCapture": return await pauseCapture()
    case "Native.resumeCapture": return try await resumeCapture()
    case "Native.metrics": return .json(metrics())
    case "Native.timeline": return await timeline(params)
    case "Native.benchmark": return .json(try await benchmark(params.bool("enabled") == true))
    case "Native.snapshot": return .json(try await onQueue { try self.snapshot(params) })
    default:
      guard Self.inputMethods.contains(method) else { throw Failure.invalid_command }
      frames.noteInput()
      return .json(try await onQueue { try self.input(method, params) })
    }
  }

  private func pauseCapture() async -> Reply {
    frames.setPaused(true)
    try? await capture.converge()
    return .json(["paused": true, "stats": frames.statsJson])
  }

  private func resumeCapture() async throws -> Reply {
    frames.setPaused(false)
    try await capture.converge()
    return .json(["paused": false, "stats": frames.statsJson])
  }

  private func metrics() -> [String: Any] {
    if let active = meter.withLock({ $0 }) { return active.sampleMetrics() }
    let box = metricsMeter.withLock { existing -> ProcessMeter in
      if let existing { return existing }
      let created = ProcessMeter(pid: pid)
      existing = created
      return created
    }
    return box.sampleMetrics()
  }

  // MARK: Frames

  private func frame(_ params: Params) async throws -> Reply {
    let binary = params.bool("binary") == true
    frames.noteRead(interactive: params.bool("interactive") == true)
    let before = frames.currentSequence
    if try await capture.ensure() {
      // The stream was parked: wait for its first frame rather than answer with none.
      await frames.wait(after: before, timeout: .milliseconds(1500))
    }
    // After input, wait briefly for the window to repaint so the caller sees its result.
    if let after = params.int("after") {
      let wait = max(0, min(1500, params.int("waitMs") ?? 600))
      await frames.wait(after: after, timeout: .milliseconds(wait))
    }
    let stats = frames.statsJson
    switch frames.read(known: params.int("known"), binary: binary) {
    case .unchanged(let sequence, let at):
      return .json(["sequence": sequence, "unchanged": true, "at": at, "stats": stats])
    case .unavailable(let sequence, let at):
      return .json([
        "sequence": sequence, "data": "", "at": at > 0 ? at : epochMilliseconds(), "stats": stats,
      ])
    case .image(let sequence, let at, let scale, let data):
      guard binary else {
        return .json([
          "sequence": sequence, "data": data.base64EncodedString(), "at": at, "stats": stats,
        ])
      }
      return .binary(
        ["sequence": sequence, "binary": data.count, "at": at, "scale": scale, "stats": stats],
        data)
    }
  }
  private func timeline(_ params: Params) async -> Reply {
    let since = params.double("since") ?? 0
    let cursor = params.int("next")
    var page = frames.changes(since: since, next: cursor)
    if page.changes.isEmpty, let wait = params.int("waitMs"), wait > 0 {
      await frames.changeGate.wait(after: page.next, timeout: .milliseconds(min(5000, wait)))
      page = frames.changes(since: since, next: cursor)
    }
    let samples = meter.withLock { $0 }?.samples(since: since) ?? []
    return .json([
      "now": epochMilliseconds(), "changes": page.changes.map(\.json), "next": page.next,
      "samples": samples.map(\.json),
    ])
  }
  // High-rate repaint timing plus CPU/memory sampling of the app and the WebKit helper
  // processes macOS groups with it (task pane WebContent, GPU and networking).
  private func benchmark(_ enabled: Bool) async throws -> [String: Any] {
    frames.benchmark(enabled)
    do {
      // Timing starts when this returns, so the capture rate must already apply.
      try await capture.converge()
    } catch {
      if enabled { frames.benchmark(false) }
      throw error
    }
    let next = ProcessMeter(pid: pid)
    meter.withLock {
      $0?.stop()
      $0 = enabled ? next : nil
    }
    if enabled { next.start() }
    return ["enabled": enabled, "processes": next.memberCount, "grouped": next.grouped]
  }

  // MARK: Accessibility

  private func resolveWindow() throws -> AXUIElement {
    if let axWindow { return axWindow }
    let found = try WindowResolver.resolve(pid: pid, windowID: windowID)
    axWindow = found
    return found
  }
  private func element(_ ref: Any?) throws -> AXUIElement {
    guard let ref = ref as? String, ref.hasPrefix("e"), let index = Int(ref.dropFirst()),
      refs.indices.contains(index)
    else { throw Failure.invalid_command }
    return refs[index]
  }
  private func snapshot(_ params: Params) throws -> [String: Any] {
    let options = try SnapshotOptions(params)
    // Reading never activates the window or moves the pointer.
    let window = try info()
    guard AXIsProcessTrusted() else { throw Failure.accessibility_permission }
    var root: AXUIElement?
    var note = ""
    var calls = 0
    var cached = false
    if options.scope == .focused {
      (root, calls) = focusedContainer(pid: pid, window: try resolveWindow())
      if root == nil { note = "The keyboard focus is not inside this window." }
    } else if params["ref"] != nil {
      root = try element(params["ref"])
    } else {
      cached = axWindow != nil
      root = try resolveWindow()
    }
    // A scope other than these two prints only the subtrees it selects.
    let rooted = options.scope == .window || options.scope == .focused
    func outline(_ root: AXUIElement?) -> SnapshotOutline<AXUIElement> {
      snapshotOutline(
        source: AXSource(), root: root, title: window.title, frame: window.frame, options: options,
        rooted: rooted, note: note, calls: calls)
    }
    var result = outline(root)
    if cached, result.refs.isEmpty, let stale = root, AXSource().node(stale) == nil {
      // The remembered element no longer answers; find the window again.
      axWindow = nil
      result = outline(try resolveWindow())
    }
    refs = result.refs
    let wantDiff = params.bool("diff") == true
    let rootKey = "\(options.scope.rawValue):\(params.string("ref") ?? "")"
    let currentLines = result.text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    let previousLines = previousSnapshotByRoot[rootKey]
    previousSnapshotByRoot[rootKey] = currentLines
    var text = result.text
    var diffed = false
    if wantDiff, let previousLines {
      let prevSet = Set(previousLines)
      let currSet = Set(currentLines)
      let added = currentLines.filter { !prevSet.contains($0) }.map { "+ \($0)" }
      let removed = previousLines.filter { !currSet.contains($0) }.map { "- \($0)" }
      text =
        added.isEmpty && removed.isEmpty
        ? "(no accessibility changes)"
        : (added + removed).joined(separator: "\n")
      diffed = true
    }
    return [
      "text": text, "elements": result.refs.count, "truncated": result.truncated,
      "cached": false, "diffed": diffed, "durationMs": wire(result.durationMs, digits: 1),
      "axCalls": result.axCalls,
    ]
  }

  // MARK: Input

  private var isFrontmost: Bool {
    NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
  }
  private func isFocused(_ selected: AXUIElement) -> Bool {
    var focused: CFTypeRef?
    return isFrontmost
      && AXUIElementCopyAttributeValue(
        AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute as CFString, &focused)
        == .success
      && focused.map { CFEqual($0, selected) } == true
  }
  /// Subscribes to the app's focus changes; retried occasionally while it fails.
  private func observe() {
    if observer?.installed == true { return }
    let now = monotonicMilliseconds()
    guard now - observerTriedAt >= 5_000 else { return }
    observerTriedAt = now
    observer?.stop()
    observer = FocusObserver(pid: pid, cache: focus)
  }
  private func focusWindow() throws {
    guard AXIsProcessTrusted() else { throw Failure.accessibility_permission }
    observe()
    let selected = try resolveWindow()
    var stamp = focus.stamp
    // Re-raising an already focused WKWebView can clear its text selection
    // between an editing shortcut and the following text command.
    if isFocused(selected) {
      focus.verify(stamp)
      return
    }
    let app = AXUIElementCreateApplication(pid)
    var minimized: CFTypeRef?
    if AXUIElementCopyAttributeValue(selected, kAXMinimizedAttribute as CFString, &minimized)
      == .success, (minimized as? Bool) == true
    {
      AXUIElementSetAttributeValue(selected, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    }
    AXUIElementSetAttributeValue(app, kAXFocusedWindowAttribute as CFString, selected)
    AXUIElementSetAttributeValue(selected, kAXMainAttribute as CFString, kCFBooleanTrue)
    guard AXUIElementPerformAction(selected, kAXRaiseAction as CFString) == .success else {
      // The remembered element may have outlived its window; resolve it afresh next time.
      axWindow = nil
      throw Failure.unavailable
    }
    NSRunningApplication(processIdentifier: pid)?.activate()
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(800))
    while true {
      stamp = focus.stamp
      if isFocused(selected) { break }
      guard ContinuousClock.now < deadline else { throw Failure.unavailable }
      // The app's own focus notification ends this wait early; otherwise poll.
      focus.awaitChange(from: stamp, timeout: 0.01)
    }
    focus.verify(stamp)
  }
  private func input(_ method: String, _ params: Params) throws -> [String: Any] {
    // AppKit WebKit views require the selected window to be key before native
    // mouse/keyboard dispatch. Make that activation explicit in UI. While the
    // window stays verified as key, this costs no Accessibility call at all.
    if !(focus.isVerified && isFrontmost) {
      _ = try info()
      try focusWindow()
    }
    let frame = try info().frame
    var flags: CGEventFlags = []
    for modifier in params["modifiers"] as? [String] ?? [] {
      switch modifier {
      case "meta": flags.insert(.maskCommand)
      case "alt": flags.insert(.maskAlternate)
      case "shift": flags.insert(.maskShift)
      case "control": flags.insert(.maskControl)
      default: throw Failure.invalid_command
      }
    }
    // Wall-clock time of the first dispatched event, for latency measurement.
    var at: Double?
    func post(_ event: CGEvent?, extra: CGEventFlags = []) throws {
      guard isFrontmost, let event else { throw Failure.unavailable }
      if at == nil { at = epochMilliseconds() }
      event.flags = flags.union(extra)
      event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowID))
      event.setIntegerValueField(
        .mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowID))
      event.post(tap: .cghidEventTap)
    }
    func point(_ xKey: String, _ yKey: String) throws -> CGPoint {
      guard let x = params.double(xKey), let y = params.double(yKey), x.isFinite, y.isFinite,
        (0...1).contains(x), (0...1).contains(y)
      else { throw Failure.invalid_command }
      return CGPoint(x: frame.minX + x * frame.width, y: frame.minY + y * frame.height)
    }
    func target() throws -> CGPoint {
      guard params["ref"] != nil else { return try point("x", "y") }
      // Resolve the element's current position so scrolling since the snapshot is harmless.
      guard let rect = axFrame(try element(params["ref"])), rect.width > 0, rect.height > 0,
        frame.contains(CGPoint(x: rect.midX, y: rect.midY))
      else { throw Failure.invalid_command }
      return CGPoint(x: rect.midX, y: rect.midY)
    }
    func mouse(_ type: CGEventType, _ at: CGPoint, _ button: CGMouseButton = .left) -> CGEvent? {
      CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: button)
    }
    switch method {
    case "Native.focus": break
    case "Native.press":
      at = epochMilliseconds()
      let result = AXUIElementPerformAction(try element(params["ref"]), kAXPressAction as CFString)
      guard result == .success else {
        throw result == .actionUnsupported ? Failure.invalid_command : Failure.unavailable
      }
    case "Native.move":
      try post(mouse(.mouseMoved, try target()))
    case "Native.scroll":
      let at = try point("x", "y")
      let dx = max(-1200, min(1200, params.int("deltaX") ?? 0))
      let dy = max(-1200, min(1200, params.int("deltaY") ?? 0))
      let event = CGEvent(
        scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(-dy),
        wheel2: Int32(-dx), wheel3: 0)
      event?.location = at
      try post(event)
    case "Native.click":
      let at = try target()
      let right = params.string("button") == "right"
      let count = params.int("clickCount") == 2 ? 2 : 1
      // Hover first: some web controls only arm on pointer enter.
      try post(mouse(.mouseMoved, at))
      for click in 1...count {
        let down = mouse(right ? .rightMouseDown : .leftMouseDown, at, right ? .right : .left)
        let up = mouse(right ? .rightMouseUp : .leftMouseUp, at, right ? .right : .left)
        down?.setIntegerValueField(.mouseEventClickState, value: Int64(click))
        up?.setIntegerValueField(.mouseEventClickState, value: Int64(click))
        try post(down)
        try post(up)
      }
    case "Native.drag":
      let from = try point("x", "y")
      let to = try point("toX", "toY")
      try post(mouse(.mouseMoved, from))
      try post(mouse(.leftMouseDown, from))
      do {
        for step in 1...12 {
          let t = Double(step) / 12
          try post(
            mouse(
              .leftMouseDragged,
              CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)))
          usleep(16_000)
        }
        try post(mouse(.leftMouseUp, to))
      } catch {
        // Never leave the system mouse button held down.
        mouse(.leftMouseUp, to)?.post(tap: .cghidEventTap)
        throw error
      }
    case "Native.type":
      guard let text = params.string("text"), text.utf16.count <= 4000 else {
        throw Failure.invalid_command
      }
      // Chunk UTF-16 only at Swift Character boundaries; never alter the user's clipboard.
      for character in text {
        let units = Array(String(character).utf16)
        let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
        let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
        units.withUnsafeBufferPointer { buffer in
          down?.keyboardSetUnicodeString(
            stringLength: buffer.count, unicodeString: buffer.baseAddress!)
          up?.keyboardSetUnicodeString(
            stringLength: buffer.count, unicodeString: buffer.baseAddress!)
        }
        try post(down)
        try post(up)
      }
    case "Native.key":
      guard let key = params.string("key"), let code = keyCodes[key] else {
        throw Failure.invalid_command
      }
      // AppKit marks arrows and other function keys with these flags; Excel's
      // selection-extending shortcuts depend on them.
      let extra: CGEventFlags =
        ["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp"].contains(key)
        ? [.maskNumericPad, .maskSecondaryFn]
        : (key.count > 1 && key.hasPrefix("F"))
          || ["Home", "End", "PageUp", "PageDown", "Delete"].contains(key)
          ? .maskSecondaryFn : []
      try post(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true), extra: extra)
      try post(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false), extra: extra)
    default: throw Failure.invalid_command
    }
    return ["accepted": true, "at": at ?? epochMilliseconds()]
  }
}

// MARK: Helper

final class Helper: @unchecked Sendable {
  /// Reads and lookups that never wait behind a window's input.
  static let unordered: Set<String> = [
    "Native.frame", "Native.timeline", "Native.metrics", "Native.list", "Native.open",
    "Native.permissions", "Native.appInfo",
  ]
  private let sessions = Locked<[String: Session]>([:])
  private let lanes = Lanes()

  private func session(_ targetID: String) -> Session? { sessions.withLock { $0[targetID] } }

  func receive(_ line: String) {
    guard line.utf8.count < 32_000, let bytes = line.data(using: .utf8),
      let command = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
      let id = command["id"] as? Int, let method = command["method"] as? String
    else { return }
    dispatch(id, method, Params(command["params"] as? [String: Any] ?? [:]))
  }
  /// Each window has its own lane, so a slow snapshot of one never holds up input
  /// to another. Attaching and detaching also take the shared lane, which keeps
  /// the session table consistent without slowing any attached window.
  func dispatch(_ id: Int, _ method: String, _ params: Params) {
    let target = "target:" + (params.string("targetId") ?? "")
    if Self.unordered.contains(method) {
      Task.detached(priority: .userInitiated) { await self.handle(id, method, params) }
    } else if method == "Native.attach" || method == "Native.detach" {
      lanes.run([target, "sessions"]) { await self.handle(id, method, params) }
    } else {
      // Raise the capture rate now, without waiting for this input's turn.
      if Session.inputMethods.contains(method) {
        session(params.string("targetId") ?? "")?.frames.noteInput()
      }
      lanes.run([target]) { await self.handle(id, method, params) }
    }
  }
  func handle(_ id: Int, _ method: String, _ params: Params) async {
    do {
      guard let message = try await run(method, params).message(id: id) else {
        throw Failure.unavailable
      }
      emitMessage(message.line, message.payload)
    } catch { emit(["id": id, "error": (error as? Failure)?.rawValue ?? "unavailable"]) }
  }
  func run(_ method: String, _ params: Params) async throws -> Reply {
    let targetID = params.string("targetId") ?? ""
    switch method {
    case "Native.open":
      // Resolve installed apps by identity, never arbitrary executable paths or URLs.
      guard let bundleID = validBundleIdentifier(params["bundleId"]) else {
        throw Failure.invalid_command
      }
      guard CGPreflightScreenCaptureAccess() else { throw Failure.screen_permission }
      guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else {
        throw Failure.app_missing
      }
      let configuration = NSWorkspace.OpenConfiguration()
      configuration.createsNewApplicationInstance = false
      configuration.activates = true
      let app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
      // Office cold launches can take many seconds before the first window.
      let deadline = ContinuousClock.now.advanced(by: .seconds(app.isFinishedLaunching ? 4 : 25))
      while !hasCapturableWindow(app.processIdentifier) && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(250))
      }
      return .json(["opened": true, "windows": hasCapturableWindow(app.processIdentifier)])
    case "Native.list":
      return .json([
        "targets": try await windows().prefix(200).compactMap(row),
        "accessibility": AXIsProcessTrusted(),
      ])
    case "Native.permissions":
      return .json([
        "screenRecording": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted(),
      ])
    case "Native.appInfo":
      guard let bundleID = validBundleIdentifier(params["bundleId"]) else {
        throw Failure.invalid_command
      }
      return .json(appInfo(bundleID: bundleID))
    case "Native.attach":
      guard sessions.withLock({ $0[targetID] == nil && $0.count < 16 }) else {
        throw Failure.invalid_command
      }
      let session = try Session(id: targetID)
      do {
        try await session.start()
      } catch {
        await session.stop()
        throw error
      }
      sessions.withLock { $0[targetID] = session }
      return .json(["attached": true])
    case "Native.detach":
      await sessions.withLock { $0.removeValue(forKey: targetID) }?.stop()
      return .json(["detached": true])
    default:
      guard let session = session(targetID) else { throw Failure.target_missing }
      return try await session.command(method, params)
    }
  }
  /// Stdin closed: let queued work finish, then release every stream.
  func shutdown() async {
    await lanes.drain()
    for session in sessions.withLock({ Array($0.values) }) { await session.stop() }
  }
}

#if !EXTERNAL_DEBUG_TESTS
  @main enum Main {
    static func main() async {
      // A closed pipe is reported by write, not by killing the helper mid-frame.
      signal(SIGPIPE, SIG_IGN)
      switch CommandLine.arguments.dropFirst().first {
      case "--serve": await serve()
      case "--bench-encode": emit(EncodeBenchmark.run())
      default: emit(["error": "invalid_command"])
      }
    }
    static func serve() async {
      // A hung host app must not hang snapshots or input indefinitely.
      AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.0)
      let helper = Helper()
      emit(["ready": true])
      DispatchQueue.global(qos: .utility).async { JPEGEncoder.prewarm() }
      // The main run loop stays free for ScreenCaptureKit, workspace and
      // Accessibility notifications. Stdin blocks on its own thread and hands each
      // request straight to its lane. The server bounds outstanding requests.
      await withCheckedContinuation { (finished: CheckedContinuation<Void, Never>) in
        let reader = Thread {
          while let line = readLine() { helper.receive(line) }
          finished.resume()
        }
        reader.name = "deckhand.external.stdin"
        reader.qualityOfService = .userInteractive
        reader.start()
      }
      await helper.shutdown()
    }
  }
#endif
