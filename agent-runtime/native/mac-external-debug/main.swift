import AppKit
import ApplicationServices
import CoreImage
import CoreMedia
import Darwin
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// Uses only public APIs (plus an optional dynamic lookup for _AXUIElementGetWindow with
// full fallback to title/frame matching). WebKit's own Inspector remains in the host
// application; we capture and control explicitly selected native windows rather than
// connecting to Apple's private remote-inspector Mach service or injecting into Office.
enum Failure: String, Error {
  case screen_permission, accessibility_permission, target_missing, invalid_command, unavailable,
    app_missing
}

// Frame stream errors arrive on capture queues; keep each JSONL line intact.
private let outputLock = NSLock()
func emit(_ value: Any) {
  guard JSONSerialization.isValidJSONObject(value),
    let data = try? JSONSerialization.data(withJSONObject: value)
  else { return }
  outputLock.lock()
  defer { outputLock.unlock() }
  FileHandle.standardOutput.write(data + Data([10]))
}

func epochMilliseconds() -> Double { Date().timeIntervalSince1970 * 1000 }

func windows() async throws -> [SCWindow] {
  guard CGPreflightScreenCaptureAccess() else { throw Failure.screen_permission }
  return try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
    .windows
    .filter {
      $0.windowLayer == 0 && $0.frame.width > 80 && $0.frame.height > 60
        && $0.owningApplication?.processID != getpid()
    }
}

func row(_ window: SCWindow) -> [String: Any] {
  let app = window.owningApplication!
  return [
    "id": "mac:\(app.processID):\(window.windowID)",
    "pid": Int(app.processID),
    "title": window.title ?? app.applicationName,
    "app": app.applicationName,
    "bundle": app.bundleIdentifier,
    "bundleId": app.bundleIdentifier,
    "type": "mac-window",
    "width": window.frame.width,
    "height": window.frame.height,
  ]
}

struct WindowInfo: Sendable {
  let frame: CGRect
  let title: String
}

// Cheap WindowServer lookup. ScreenCaptureKit enumeration is reserved for
// discovery and stream creation, not every frame read or input command.
func windowInfo(pid: pid_t, windowID: CGWindowID) throws -> WindowInfo {
  guard
    let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]],
    let selected = info.first(where: {
      ($0[kCGWindowOwnerPID as String] as? Int32) == pid
        && ($0[kCGWindowNumber as String] as? UInt32) == windowID
    }),
    let bounds = selected[kCGWindowBounds as String] as? [String: Any],
    let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
  else { throw Failure.target_missing }
  return WindowInfo(frame: rect, title: selected[kCGWindowName as String] as? String ?? "")
}

func hasCapturableWindow(_ pid: pid_t) -> Bool {
  let info =
    CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]] ?? []
  return info.contains { window in
    guard (window[kCGWindowOwnerPID as String] as? Int32) == pid,
      (window[kCGWindowLayer as String] as? Int) == 0,
      let bounds = window[kCGWindowBounds as String] as? [String: Any],
      let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
    else { return false }
    return rect.width > 80 && rect.height > 60
  }
}

// MARK: Fast Pixel Hashing & Single-Pass ImageIO JPEG Encoding

private func hashPixelBuffer(_ buffer: CVPixelBuffer) -> UInt64 {
  CVPixelBufferLockBaseAddress(buffer, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
  let width = CVPixelBufferGetWidth(buffer)
  let height = CVPixelBufferGetHeight(buffer)
  var hash: UInt64 = 0xcbf2_9ce4_8422_2325
  let prime: UInt64 = 0x0000_0100_0000_01b3
  hash = (hash ^ UInt64(width)) &* prime
  hash = (hash ^ UInt64(height)) &* prime

  if CVPixelBufferIsPlanar(buffer) {
    let planeCount = CVPixelBufferGetPlaneCount(buffer)
    for plane in 0..<planeCount {
      guard let base = CVPixelBufferGetBaseAddressOfPlane(buffer, plane) else { continue }
      let pWidth = CVPixelBufferGetWidthOfPlane(buffer, plane)
      let pHeight = CVPixelBufferGetHeightOfPlane(buffer, plane)
      let bpr = CVPixelBufferGetBytesPerRowOfPlane(buffer, plane)
      let bytesPerPixel = max(1, bpr / max(1, pWidth))
      let raw = base.assumingMemoryBound(to: UInt8.self)
      var y = 0
      while y < pHeight {
        let row = raw.advanced(by: y * bpr)
        var x = 0
        while x < pWidth {
          let offset = x * bytesPerPixel
          if offset + 4 <= bpr {
            var word: UInt32 = 0
            memcpy(&word, row.advanced(by: offset), 4)
            hash = (hash ^ UInt64(word)) &* prime
          } else if offset < bpr {
            hash = (hash ^ UInt64(row[offset])) &* prime
          }
          x += 16
        }
        y += 8
      }
    }
  } else if let base = CVPixelBufferGetBaseAddress(buffer) {
    let bpr = CVPixelBufferGetBytesPerRow(buffer)
    let bytesPerPixel = max(1, bpr / max(1, width))
    let raw = base.assumingMemoryBound(to: UInt8.self)
    var y = 0
    while y < height {
      let row = raw.advanced(by: y * bpr)
      var x = 0
      while x < width {
        let offset = x * bytesPerPixel
        if offset + 4 <= bpr {
          var word: UInt32 = 0
          memcpy(&word, row.advanced(by: offset), 4)
          hash = (hash ^ UInt64(word)) &* prime
        } else if offset < bpr {
          hash = (hash ^ UInt64(row[offset])) &* prime
        }
        x += 16
      }
      y += 8
    }
  }
  return hash
}

private func encodeJPEG(_ cgImage: CGImage, quality: Double) -> Data? {
  let mutable = NSMutableData()
  guard
    let destination = CGImageDestinationCreateWithData(
      mutable as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil)
  else { return nil }
  let options: [CFString: Any] = [
    kCGImageDestinationLossyCompressionQuality: quality
  ]
  CGImageDestinationAddImage(destination, cgImage, options as CFDictionary)
  guard CGImageDestinationFinalize(destination) else { return nil }
  return mutable as Data
}

private func downscaleCGImage(_ image: CGImage, scale: Double) -> CGImage? {
  let width = max(1, Int(Double(image.width) * scale))
  let height = max(1, Int(Double(image.height) * scale))
  let colorSpace = image.colorSpace ?? CGColorSpaceCreateDeviceRGB()
  let bitmapInfo =
    CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  guard
    let ctx = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: colorSpace, bitmapInfo: bitmapInfo)
  else { return nil }
  ctx.interpolationQuality = .medium
  ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
  return ctx.makeImage()
}

private func durationMilliseconds(_ duration: Duration) -> Double {
  let components = duration.components
  return Double(components.seconds) * 1000.0 + Double(components.attoseconds) / 1e15
}

// MARK: Frame Capture & Adaptive Pacing State

enum CaptureTier: Equatable {
  case paused
  case idle
  case active
  case benchmark

  var fps: Int32 {
    switch self {
    case .paused: return 0
    case .idle: return 1
    case .active: return 12
    case .benchmark: return 60
    }
  }

  var queueDepth: Int {
    switch self {
    case .paused: return 2
    case .idle: return 2
    case .active: return 4
    case .benchmark: return 5
    }
  }
}

final class Frames: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
  let targetID: String
  var onWakeFromIdle: (@Sendable () -> Void)?

  init(targetID: String) {
    self.targetID = targetID
    super.init()
  }

  private let lock = NSLock()
  private let context = CIContext(options: [.cacheIntermediates: false])
  // The latest complete frame stays a pixel buffer until someone reads it, so an
  // unwatched window costs no JPEG encoding and an unchanged one is skipped via hash.
  private var pixel: CVPixelBuffer?
  private var sequence = 0
  private var encoded: (sequence: Int, data: String)?
  private var lastHash: UInt64?
  private var lastDimensions: (width: Int, height: Int) = (0, 0)
  private var forceNextFrame = true
  private var stopped = false
  private var intentionalStop = false
  private var waiters: [UUID: (after: Int, continuation: CheckedContinuation<Void, Never>)] = [:]

  // Adaptive pacing & telemetry
  private var currentFPS: Int = 12
  private var paused = false
  private var idle = false
  private var skippedUnchanged = 0
  private var lastEncodeMs: Double = 0
  private var lastBytes: Int = 0
  private var lastChangeAt: ContinuousClock.Instant = .now

  // Benchmark mode keeps when and where each repaint happened, without encoding pixels.
  private var recording = false
  private var changes: [[String: Any]] = []

  func setCaptureState(fps: Int, paused: Bool, idle: Bool) {
    lock.lock()
    self.currentFPS = fps
    self.paused = paused
    self.idle = idle
    lock.unlock()
  }

  func markForceNextFrame() {
    lock.lock()
    forceNextFrame = true
    lock.unlock()
  }

  func beginIntentionalStop() {
    lock.lock()
    intentionalStop = true
    lock.unlock()
  }

  func prepareForResume(fps: Int) {
    lock.lock()
    intentionalStop = false
    stopped = false
    paused = false
    idle = false
    currentFPS = fps
    pixel = nil
    encoded = nil
    lastHash = nil
    lastDimensions = (0, 0)
    sequence = 0
    forceNextFrame = true
    lastChangeAt = .now
    let ready = Array(waiters.values)
    waiters.removeAll()
    lock.unlock()
    for waiter in ready { waiter.continuation.resume() }
  }

  func currentSequence() -> Int {
    lock.lock()
    defer { lock.unlock() }
    return sequence
  }

  func lastChangeInstant() -> ContinuousClock.Instant {
    lock.lock()
    defer { lock.unlock() }
    return lastChangeAt
  }

  func statsSnapshot() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    return statsUnlocked()
  }

  private func statsUnlocked() -> [String: Any] {
    [
      "fps": currentFPS,
      "paused": paused,
      "idle": idle,
      "skippedUnchanged": skippedUnchanged,
      "lastEncodeMs": (lastEncodeMs * 100).rounded() / 100,
      "lastBytes": lastBytes,
    ]
  }

  func record(_ enabled: Bool) {
    lock.lock()
    recording = enabled
    changes.removeAll()
    lock.unlock()
  }

  func changes(since: Double) -> [[String: Any]] {
    lock.lock()
    defer { lock.unlock() }
    return Array(changes.lazy.filter { ($0["t"] as? Double ?? 0) > since }.prefix(1000))
  }

  func wait(after: Int, timeout: Duration) async {
    let id = UUID()
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      lock.lock()
      if sequence > after || stopped || paused {
        lock.unlock()
        continuation.resume()
        return
      }
      waiters[id] = (after, continuation)
      lock.unlock()
      Task.detached {
        try? await Task.sleep(for: timeout)
        self.resume(id)
      }
    }
  }

  private func resume(_ id: UUID) {
    lock.lock()
    let waiter = waiters.removeValue(forKey: id)
    lock.unlock()
    waiter?.continuation.resume()
  }

  func stop() {
    lock.lock()
    intentionalStop = true
    stopped = true
    pixel = nil
    let ready = Array(waiters.values)
    waiters.removeAll()
    lock.unlock()
    for waiter in ready { waiter.continuation.resume() }
  }

  // Called off the main actor: encoding a large frame must not delay input or AX.
  func latest(known: Int?) -> [String: Any] {
    lock.lock()
    let current = sequence
    let buffer = pixel
    let cached = encoded
    let snapshotStats = statsUnlocked()
    lock.unlock()

    if let known, known == current, current > 0 {
      return ["sequence": current, "unchanged": true, "stats": snapshotStats]
    }
    if let cached, cached.sequence == current {
      return ["sequence": current, "data": cached.data, "stats": snapshotStats]
    }
    guard let buffer else {
      return ["sequence": current, "data": "", "stats": snapshotStats]
    }

    let encodeStart = ContinuousClock.now
    let input = CIImage(cvPixelBuffer: buffer)
    guard let cg = context.createCGImage(input, from: input.extent) else {
      return ["sequence": current, "data": "", "stats": snapshotStats]
    }

    // Single-pass ImageIO JPEG encode at 0.68 quality; fallback to 0.42 only if > 520 KB.
    var jpeg = encodeJPEG(cg, quality: 0.68)
    if let data = jpeg, data.count > 520_000 {
      jpeg = encodeJPEG(cg, quality: 0.42)
    }
    if let data = jpeg, data.count > 520_000, let scaled = downscaleCGImage(cg, scale: 0.72) {
      jpeg = encodeJPEG(scaled, quality: 0.42)
    }
    guard let data = jpeg else {
      return ["sequence": current, "data": "", "stats": snapshotStats]
    }

    let encodeMs = durationMilliseconds(ContinuousClock.now - encodeStart)
    let encodedString = data.base64EncodedString()

    lock.lock()
    lastEncodeMs = encodeMs
    lastBytes = data.count
    if (encoded?.sequence ?? -1) < current { encoded = (current, encodedString) }
    let updatedStats = statsUnlocked()
    lock.unlock()

    return ["sequence": current, "data": encodedString, "stats": updatedStats]
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    lock.lock()
    let expected = intentionalStop
    lock.unlock()
    if expected { return }
    stop()
    emit([
      "method": "Native.disconnected",
      "params": [
        "targetId": targetID,
        "code": (error as NSError).code,
        "domain": (error as NSError).domain,
      ],
    ])
  }

  func stream(
    _ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
    of type: SCStreamOutputType
  ) {
    guard type == .screen, sampleBuffer.isValid,
      let attachments = CMSampleBufferGetSampleAttachmentsArray(
        sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
      let status = attachments.first?[.status] as? Int,
      status == SCFrameStatus.complete.rawValue,
      let buffer = CMSampleBufferGetImageBuffer(sampleBuffer)
    else { return }

    let width = CVPixelBufferGetWidth(buffer)
    let height = CVPixelBufferGetHeight(buffer)
    let rawDirtyRects = attachments.first?[.dirtyRects] as? [NSDictionary]
    let rects: [CGRect] = (rawDirtyRects ?? []).prefix(32).compactMap {
      guard let r = CGRect(dictionaryRepresentation: $0 as CFDictionary),
        r.width > 0, r.height > 0
      else { return nil }
      return r
    }

    // Fast path: ScreenCaptureKit explicitly provided an empty dirtyRects list on an
    // unchanged-size frame while not forced — skip pixel hashing altogether.
    lock.lock()
    let forced = forceNextFrame
    let sameDims = lastDimensions.width == width && lastDimensions.height == height
    let hasPrevious = sequence > 0
    let isRecording = recording
    let isPaused = paused
    lock.unlock()

    if isPaused { return }

    if !forced && hasPrevious && sameDims && rawDirtyRects != nil && rects.isEmpty {
      lock.lock()
      skippedUnchanged += 1
      lock.unlock()
      return
    }

    // Compute strided FNV-1a 64-bit pixel hash (every 8th row, every 16th pixel).
    let hash = hashPixelBuffer(buffer)

    var shouldWakeFromIdle = false
    var readyWaiters: [(after: Int, continuation: CheckedContinuation<Void, Never>)] = []

    lock.lock()
    if !forceNextFrame && sequence > 0 && lastHash == hash && lastDimensions == (width, height) {
      skippedUnchanged += 1
      lock.unlock()
      return
    }

    if isRecording {
      // Presentation time is host (mach) time; convert its age to wall-clock epoch.
      let presented = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
      let age =
        presented.isValid
        ? max(0, CMTimeGetSeconds(CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), presented)))
        : 0
      let w = max(1.0, Double(width))
      let h = max(1.0, Double(height))
      let normalized = rects.map {
        [$0.minX / w, $0.minY / h, $0.width / w, $0.height / h]
      }
      changes.append([
        "t": epochMilliseconds() - age * 1000,
        "area": rects.isEmpty ? 1 : min(1, rects.reduce(0) { $0 + $1.width * $1.height } / (w * h)),
        "rects": rects.isEmpty ? [[0.0, 0.0, 1.0, 1.0]] : normalized,
      ])
      if changes.count > 4000 { changes.removeFirst(changes.count - 4000) }
    }

    lastHash = hash
    lastDimensions = (width, height)
    forceNextFrame = false
    lastChangeAt = .now
    pixel = buffer
    sequence += 1
    let current = sequence
    if idle {
      shouldWakeFromIdle = true
    }
    let ready = waiters.filter { $0.value.after < current }
    for id in ready.keys { waiters.removeValue(forKey: id) }
    readyWaiters = Array(ready.values)
    lock.unlock()

    for waiter in readyWaiters { waiter.continuation.resume() }
    if shouldWakeFromIdle {
      onWakeFromIdle?()
    }
  }
}

// MARK: Resilient Window Resolution (_AXUIElementGetWindow dynamic lookup + fallback)

private typealias AXUIElementGetWindowFn =
  @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

private let axUIElementGetWindowFn: AXUIElementGetWindowFn? = {
  // RTLD_DEFAULT on macOS is ((void *) -2).
  if let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") {
    return unsafeBitCast(sym, to: AXUIElementGetWindowFn.self)
  }
  if let handle = dlopen(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY),
    let sym = dlsym(handle, "_AXUIElementGetWindow")
  {
    return unsafeBitCast(sym, to: AXUIElementGetWindowFn.self)
  }
  return nil
}()

private func axWindowID(_ element: AXUIElement) -> CGWindowID? {
  guard let fn = axUIElementGetWindowFn else { return nil }
  var wid: CGWindowID = 0
  return fn(element, &wid) == .success && wid != 0 ? wid : nil
}

// MARK: Accessibility Snapshot & Incremental Diff

private let snapshotAttributes =
  [
    kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
    kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute,
    kAXFocusedAttribute, kAXSelectedAttribute, "AXPlaceholderValue", kAXHelpAttribute,
  ] as CFArray

// Unlabeled containers add depth and tokens but no information; their children
// are listed in place.
private let structuralRoles: Set<String> = [
  "", "AXGroup", "AXGenericElement", "AXUnknown", "AXSplitGroup", "AXScrollArea", "AXLayoutArea",
  "AXLayoutItem", "AXSplitter", "AXMatte",
]

private func present(_ value: AnyObject?) -> AnyObject? {
  guard let value else { return nil }
  if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError {
    return nil
  }
  return value
}

private func text(_ value: AnyObject?) -> String {
  switch present(value) {
  case let string as String: return string
  case let attributed as NSAttributedString: return attributed.string
  case let number as NSNumber: return number.stringValue
  default: return ""
  }
}

private func flag(_ value: AnyObject?) -> Bool {
  (present(value) as? NSNumber)?.boolValue ?? false
}

func axFrame(_ element: AXUIElement) -> CGRect? {
  var rawPoint: CFTypeRef?
  var rawSize: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &rawPoint) == .success,
    AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &rawSize) == .success
  else { return nil }
  return axRect(rawPoint, rawSize)
}

private func axRect(_ rawPoint: AnyObject?, _ rawSize: AnyObject?) -> CGRect? {
  guard let rawPoint = present(rawPoint), let rawSize = present(rawSize),
    CFGetTypeID(rawPoint) == AXValueGetTypeID(), CFGetTypeID(rawSize) == AXValueGetTypeID()
  else { return nil }
  var point = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(rawPoint as! AXValue, .cgPoint, &point),
    AXValueGetValue(rawSize as! AXValue, .cgSize, &size)
  else { return nil }
  return CGRect(origin: point, size: size)
}

private func quoted(_ raw: String, _ limit: Int) -> String {
  var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  if value.count > limit { value = String(value.prefix(limit)) + "…" }
  return "\""
    + value.replacingOccurrences(of: "\\", with: "\\\\")
    .replacingOccurrences(of: "\"", with: "\\\"")
    .replacingOccurrences(of: "\n", with: "\\n")
    .replacingOccurrences(of: "\r", with: "") + "\""
}

private func children(_ element: AXUIElement) -> (list: [AXUIElement], total: Int) {
  var count: CFIndex = 0
  guard
    AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count) == .success,
    count > 0
  else { return ([], 0) }
  if count > 300 {
    // Large grids and lists often expose only their visible portion here.
    var visible: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, "AXVisibleChildren" as CFString, &visible) == .success,
      let list = visible as? [AXUIElement], !list.isEmpty
    {
      return (Array(list.prefix(300)), count)
    }
  }
  var raw: CFArray?
  guard
    AXUIElementCopyAttributeValues(
      element, kAXChildrenAttribute as CFString, 0, min(count, 300), &raw) == .success,
    let list = raw as? [AXUIElement]
  else { return ([], count) }
  return (list, count)
}

struct SnapshotLine: Sendable {
  let raw: String
  let body: String
  let identity: String
}

struct SnapshotData: @unchecked Sendable {
  let header: String
  let lines: [SnapshotLine]
  let text: String
  let refs: [AXUIElement]
  let truncated: Bool
}

// Compact, indented outline that an agent can read and target. Coordinates are
// normalized element centers in the window, directly usable as click x/y.
func accessibilitySnapshot(root: AXUIElement, window: WindowInfo) -> SnapshotData {
  let deadline = ContinuousClock.now.advanced(by: .seconds(3))
  let frame = window.frame
  var refs: [AXUIElement] = []
  var lines: [SnapshotLine] = []
  var identityCounts: [String: Int] = [:]
  var budget = 120_000
  var truncated = false

  func appendLine(raw: String, body: String, baseIdentity: String) {
    let occurrence = identityCounts[baseIdentity, default: 0]
    identityCounts[baseIdentity] = occurrence + 1
    lines.append(
      SnapshotLine(raw: raw, body: body, identity: "\(baseIdentity)#\(occurrence)"))
  }

  func visit(_ element: AXUIElement, indent: Int, level: Int) {
    if truncated { return }
    if refs.count >= 1500 || budget <= 0 || ContinuousClock.now > deadline {
      truncated = true
      return
    }
    var raw: CFArray?
    guard
      AXUIElementCopyMultipleAttributeValues(
        element, snapshotAttributes, AXCopyMultipleAttributeOptions(rawValue: 0), &raw) == .success,
      let values = raw as? [AnyObject], values.count == 12
    else { return }
    let rect = axRect(values[5], values[6])
    // Off-window subtrees (scrolled-out cells, collapsed panes) are skipped.
    if let rect, rect.width > 0, rect.height > 0, !rect.intersects(frame) { return }
    let role = text(values[0])
    let subrole = text(values[1])
    let title = text(values[2])
    let description = text(values[3])
    let placeholder = text(values[10])
    let name =
      [title, description, placeholder].first { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
      ?? (text(values[11]))
    var value = subrole == "AXSecureTextField" ? "" : text(values[4])
    if value == name { value = "" }
    let structural =
      structuralRoles.contains(role) && name.trimmingCharacters(in: .whitespaces).isEmpty
      && value.isEmpty
    var childIndent = indent
    if !structural {
      let pad = String(repeating: "  ", count: min(indent, 24))
      var descriptor = role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
      if !subrole.isEmpty, subrole != "AXUnknown" {
        descriptor += ":" + (subrole.hasPrefix("AX") ? String(subrole.dropFirst(2)) : subrole)
      }
      if !name.isEmpty { descriptor += " " + quoted(name, 160) }
      let baseIdentity = pad + descriptor

      var body = pad + descriptor
      if subrole == "AXSecureTextField" {
        body += " = [secure]"
      } else if !value.isEmpty {
        body += " = " + quoted(value, 300)
      }
      var states: [String] = []
      if flag(values[8]) { states.append("focused") }
      if flag(values[9]) { states.append("selected") }
      if present(values[7]) != nil && !flag(values[7]) { states.append("disabled") }
      if !states.isEmpty { body += " (" + states.joined(separator: ", ") + ")" }
      if let rect, rect.width > 0, rect.height > 0, frame.width > 0, frame.height > 0 {
        let x = min(1, max(0, (rect.midX - frame.minX) / frame.width))
        let y = min(1, max(0, (rect.midY - frame.minY) / frame.height))
        body += String(
          format: " @%.3f,%.3f %.3fx%.3f", x, y, rect.width / frame.width, rect.height / frame.height)
      }
      let rawLine = "\(pad)[e\(refs.count)] " + String(body.dropFirst(pad.count))
      refs.append(element)
      appendLine(raw: rawLine, body: body, baseIdentity: baseIdentity)
      budget -= rawLine.utf8.count + 1
      childIndent += 1
    }
    guard level < 80 else { return }
    let (list, total) = children(element)
    for child in list { visit(child, indent: childIndent, level: level + 1) }
    if total > list.count, !truncated {
      let pad = String(repeating: "  ", count: min(childIndent, 24))
      let summary = "\(pad)… \(total - list.count) more children not listed"
      appendLine(raw: summary, body: summary, baseIdentity: "\(pad)…more")
    }
  }

  visit(root, indent: 0, level: 0)
  var header =
    "Accessibility snapshot of \(quoted(window.title, 200)) (\(Int(frame.width))×\(Int(frame.height)) pt), \(refs.count) elements. "
    + "@x,y is the normalized element center for click/move/drag; [eN] refs work with press and click/move {ref} until the next snapshot."
  if truncated {
    header +=
      "\nTruncated at the 1500-element, 3-second, or 120 KB limit. Snapshot a subtree with ref to see more."
  }
  let fullText = ([header] + lines.map(\.raw)).joined(separator: "\n")
  return SnapshotData(header: header, lines: lines, text: fullText, refs: refs, truncated: truncated)
}

private func computeSnapshotDiff(
  previous: [SnapshotLine], current: SnapshotData, window: WindowInfo
) -> String {
  var oldByIdentity: [String: SnapshotLine] = [:]
  oldByIdentity.reserveCapacity(previous.count)
  for line in previous { oldByIdentity[line.identity] = line }

  var newIdentities = Set<String>()
  newIdentities.reserveCapacity(current.lines.count)
  for line in current.lines { newIdentities.insert(line.identity) }

  var diffLines: [String] = []
  var added = 0
  var changed = 0
  var removed = 0

  for line in current.lines {
    if let old = oldByIdentity[line.identity] {
      if old.body != line.body {
        diffLines.append("~ " + line.raw)
        changed += 1
      }
    } else {
      diffLines.append("+ " + line.raw)
      added += 1
    }
  }
  for old in previous where !newIdentities.contains(old.identity) {
    diffLines.append("- " + old.raw)
    removed += 1
  }

  let frame = window.frame
  var header =
    "Accessibility snapshot diff of \(quoted(window.title, 200)) (\(Int(frame.width))×\(Int(frame.height)) pt), \(current.refs.count) elements (+\(added) ~\(changed) -\(removed)). "
    + "[eN] refs reflect the latest snapshot."
  if current.truncated {
    header += "\nTruncated at the 1500-element, 3-second, or 120 KB limit."
  }
  if diffLines.isEmpty {
    return header + "\n(no changes)"
  }
  return ([header] + diffLines).joined(separator: "\n")
}

// MARK: Process Metrics (Coalition + proc_pid_rusage v4)

// libproc's resource-coalition flavor groups an app with the XPC services launched for
// it (WebKit WebContent, GPU, Networking), as Activity Monitor's Energy view does.
private struct CoalitionInfo {
  var resource: UInt64 = 0
  var jetsam: UInt64 = 0
  var reserved1: UInt64 = 0
  var reserved2: UInt64 = 0
  var reserved3: UInt64 = 0
}

private func coalition(_ pid: pid_t) -> UInt64? {
  var info = CoalitionInfo()
  let size = Int32(MemoryLayout<CoalitionInfo>.size)
  return proc_pidinfo(pid, 20, 0, &info, size) == size && info.resource != 0 ? info.resource : nil
}

struct ProcessSample: Sendable {
  let timestampMs: Double
  let cpuPercent: Double
  let memoryBytes: UInt64
  let processCount: Int
}

struct ProcessMeter {
  let pid: pid_t
  var members: [pid_t] = []
  var grouped = false
  private var refreshed = 0.0
  private var cpu: [pid_t: Double] = [:]
  private var sampledAt = 0.0
  private let timebase: Double = {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    return Double(info.numer) / Double(info.denom)
  }()

  init(pid: pid_t) {
    self.pid = pid
    refresh()
  }

  mutating func refresh() {
    refreshed = epochMilliseconds()
    guard let group = coalition(pid) else {
      members = [pid]
      grouped = false
      return
    }
    var pids = [pid_t](repeating: 0, count: 8192)
    let count = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    members = pids.prefix(Int(max(0, count))).filter { $0 > 0 && ($0 == pid || coalition($0) == group) }
    if !members.contains(pid) { members.append(pid) }
    grouped = members.count > 1
  }

  // CPU is percent of one core across the group since the previous sample (may exceed 100).
  mutating func sampleStruct() -> ProcessSample {
    let now = epochMilliseconds()
    if now - refreshed > 2000 { refresh() }
    var memory: UInt64 = 0
    var busy = 0.0
    var next: [pid_t: Double] = [:]
    for member in members {
      var usage = rusage_info_v4()
      let result = withUnsafeMutablePointer(to: &usage) {
        $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) {
          proc_pid_rusage(member, RUSAGE_INFO_V4, $0)
        }
      }
      guard result == 0 else { continue }
      let total = Double(usage.ri_user_time + usage.ri_system_time) * timebase / 1_000_000
      if let previous = cpu[member] { busy += max(0, total - previous) }
      next[member] = total
      memory += usage.ri_phys_footprint
    }
    let elapsed = sampledAt > 0 ? now - sampledAt : 0
    cpu = next
    sampledAt = now
    let cpuPct = elapsed > 0 ? (busy / elapsed) * 100.0 : 0.0
    return ProcessSample(
      timestampMs: now, cpuPercent: cpuPct, memoryBytes: memory, processCount: next.count)
  }

  mutating func sample() -> [String: Any] {
    let s = sampleStruct()
    return [
      "t": s.timestampMs,
      "cpu": s.cpuPercent,
      "memory": Double(s.memoryBytes),
      "processes": s.processCount,
    ]
  }
}

// Thread-safe wrapper so Native.metrics can sample off the MainActor in parallel.
final class ProcessMeterBox: @unchecked Sendable {
  private let lock = NSLock()
  private var meter: ProcessMeter
  private var cachedSample: ProcessSample?

  init(pid: pid_t) {
    var m = ProcessMeter(pid: pid)
    // Prime baseline CPU counters immediately so the first Native.metrics call reports real CPU.
    _ = m.sampleStruct()
    self.meter = m
  }

  func sampleMetrics() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    let now = epochMilliseconds()
    let sample: ProcessSample
    if let cached = cachedSample, now - cached.timestampMs < 150 {
      sample = cached
    } else {
      sample = meter.sampleStruct()
      cachedSample = sample
    }
    let cpuRounded = (sample.cpuPercent * 10).rounded() / 10
    let memMb = (Double(sample.memoryBytes) / (1024.0 * 1024.0) * 100).rounded() / 100
    return [
      "cpuPercent": cpuRounded,
      "memoryMb": memMb,
      "processCount": sample.processCount,
      "sampledAt": sample.timestampMs,
    ]
  }
}

// MARK: Window Session

@MainActor final class Session {
  let targetID: String
  let windowID: CGWindowID
  let pid: pid_t
  let frames: Frames
  let metricsBox: ProcessMeterBox

  var stream: SCStream?
  var configuredSize = CGSize.zero
  var tier: CaptureTier = .active
  var benchmarkEnabled = false
  var lastInputAt: ContinuousClock.Instant = .now
  var idleMonitorTask: Task<Void, Never>?

  var axWindow: AXUIElement?
  var refs: [AXUIElement] = []

  // Snapshot cache (400ms TTL) + previous lines for incremental diff
  private struct SnapshotCacheEntry {
    let rootKey: String
    let data: SnapshotData
    let capturedAt: ContinuousClock.Instant
  }
  private var snapshotCache: SnapshotCacheEntry?
  private var previousSnapshotByRoot: [String: [SnapshotLine]] = [:]

  var sampler: Task<Void, Never>?
  var samples: [[String: Any]] = []

  init(id: String) throws {
    let parts = id.split(separator: ":")
    guard parts.count == 3, parts[0] == "mac", let pid = Int32(parts[1]),
      let window = UInt32(parts[2]), pid > 0
    else { throw Failure.invalid_command }
    self.targetID = id
    self.pid = pid
    self.windowID = window
    self.frames = Frames(targetID: id)
    self.metricsBox = ProcessMeterBox(pid: pid)
    self.frames.onWakeFromIdle = { [weak self] in
      Task { @MainActor [weak self] in
        guard let self, self.tier == .idle else { return }
        await self.setTier(.active)
      }
    }
  }

  func info() throws -> WindowInfo { try windowInfo(pid: pid, windowID: windowID) }

  func configuration(for size: CGSize, tier: CaptureTier) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    let scale = min(2.0, 2048.0 / max(1, size.width), 1600.0 / max(1, size.height))
    config.width = max(1, Int(size.width * scale))
    config.height = max(1, Int(size.height * scale))
    let fps = max(Int32(1), tier.fps)
    config.minimumFrameInterval = CMTime(value: 1, timescale: fps)
    config.queueDepth = tier.queueDepth
    config.showsCursor = false
    config.capturesAudio = false
    config.ignoreShadowsSingleWindow = true
    config.scalesToFit = true
    configuredSize = size
    return config
  }

  private func startStream(for targetTier: CaptureTier, initialWait: Duration) async throws {
    guard
      let window = try await windows().first(where: {
        $0.windowID == windowID && $0.owningApplication?.processID == pid
      })
    else { throw Failure.target_missing }
    tier = targetTier
    frames.setCaptureState(
      fps: Int(targetTier.fps), paused: targetTier == .paused, idle: targetTier == .idle)
    let config = configuration(for: window.frame.size, tier: targetTier)
    let stream = SCStream(
      filter: SCContentFilter(desktopIndependentWindow: window), configuration: config,
      delegate: frames)
    try stream.addStreamOutput(
      frames, type: .screen,
      sampleHandlerQueue: DispatchQueue(
        label: "cinderdeck.external.frames", qos: .userInitiated, autoreleaseFrequency: .workItem))
    try await stream.startCapture()
    self.stream = stream
    startIdleMonitor()
    // A minimized window produces no frames; attach anyway rather than stalling
    // the helper, and report the image as unavailable until one arrives.
    await frames.wait(after: 0, timeout: initialWait)
  }

  func start() async throws {
    lastInputAt = .now
    try await startStream(for: .active, initialWait: .seconds(3))
  }

  func stop() async {
    idleMonitorTask?.cancel()
    idleMonitorTask = nil
    sampler?.cancel()
    sampler = nil
    frames.beginIntentionalStop()
    try? await stream?.stopCapture()
    stream = nil
    frames.stop()
  }

  private func startIdleMonitor() {
    idleMonitorTask?.cancel()
    idleMonitorTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(300))
        guard let self, !Task.isCancelled else { return }
        guard self.tier == .active, !self.benchmarkEnabled else { continue }
        let lastActivity = max(self.lastInputAt, self.frames.lastChangeInstant())
        if ContinuousClock.now - lastActivity >= .milliseconds(1500) {
          await self.setTier(.idle)
        }
      }
    }
  }

  func setTier(_ next: CaptureTier) async {
    guard next != tier else { return }
    tier = next
    frames.setCaptureState(fps: Int(next.fps), paused: next == .paused, idle: next == .idle)
    guard next != .paused, let stream else { return }
    if let size = try? info().frame.size {
      try? await stream.updateConfiguration(configuration(for: size, tier: next))
    }
  }

  func noteInputActivity() async {
    lastInputAt = .now
    invalidateSnapshotCache()
    if tier == .idle {
      await setTier(.active)
    }
  }

  func invalidateSnapshotCache() {
    snapshotCache = nil
  }

  func pauseCapture() async -> [String: Any] {
    if tier == .paused {
      return ["paused": true, "stats": frames.statsSnapshot()]
    }
    idleMonitorTask?.cancel()
    idleMonitorTask = nil
    tier = .paused
    frames.beginIntentionalStop()
    frames.setCaptureState(fps: 0, paused: true, idle: false)
    if let stream {
      try? await stream.stopCapture()
      self.stream = nil
    }
    return ["paused": true, "stats": frames.statsSnapshot()]
  }

  func resumeCapture() async throws -> [String: Any] {
    let targetTier: CaptureTier = benchmarkEnabled ? .benchmark : .active
    lastInputAt = .now
    if tier != .paused && stream != nil {
      if tier == .idle { await setTier(targetTier) }
      return [
        "paused": false,
        "sequence": frames.currentSequence(),
        "stats": frames.statsSnapshot(),
      ]
    }
    frames.prepareForResume(fps: Int(targetTier.fps))
    try await startStream(for: targetTier, initialWait: .milliseconds(1500))
    return [
      "paused": false,
      "sequence": frames.currentSequence(),
      "stats": frames.statsSnapshot(),
    ]
  }

  func frame(_ params: [String: Any]) async throws -> [String: Any] {
    if tier != .paused {
      let size = try info().frame.size
      if size != configuredSize, let stream {
        frames.markForceNextFrame()
        try await stream.updateConfiguration(configuration(for: size, tier: tier))
      }
      // After input, wait briefly for the window to repaint so the caller sees its result.
      if let after = params["after"] as? Int {
        let wait = max(0, min(1500, params["waitMs"] as? Int ?? 600))
        await frames.wait(after: after, timeout: .milliseconds(wait))
      }
    }
    let known = params["known"] as? Int
    let frames = self.frames
    return await Task.detached(priority: .userInitiated) { frames.latest(known: known) }.value
  }

  func metrics() async -> [String: Any] {
    let box = self.metricsBox
    return await Task.detached(priority: .utility) { box.sampleMetrics() }.value
  }

  // MARK: Window Resolution

  private func frameMatches(_ element: AXUIElement, _ window: WindowInfo, tolerance: CGFloat = 5)
    -> Bool
  {
    guard let frame = axFrame(element) else { return false }
    return abs(frame.minX - window.frame.minX) < tolerance
      && abs(frame.minY - window.frame.minY) < tolerance
      && abs(frame.width - window.frame.width) < tolerance
      && abs(frame.height - window.frame.height) < tolerance
  }

  private func matchesExact(_ element: AXUIElement, _ window: WindowInfo) -> Bool {
    guard frameMatches(element, window, tolerance: 5) else { return false }
    var rawTitle: CFTypeRef?
    AXUIElementCopyAttributeValue(element, kAXTitleAttribute as CFString, &rawTitle)
    return (rawTitle as? String ?? "") == window.title
  }

  func resolveWindow(_ window: WindowInfo) throws -> AXUIElement {
    guard AXIsProcessTrusted() else { throw Failure.accessibility_permission }

    // 1. Reuse cached AXUIElement when verified by exact CGWindowID or frame proximity
    //    so Excel workbook title edits never break resolution.
    if let cached = axWindow {
      if let wid = axWindowID(cached) {
        if wid == windowID { return cached }
      } else if matchesExact(cached, window) || frameMatches(cached, window, tolerance: 8) {
        return cached
      }
    }

    let app = AXUIElementCreateApplication(pid)
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &raw) == .success,
      let candidates = raw as? [AXUIElement]
    else { throw Failure.target_missing }

    // 2. Prefer exact CGWindowID match via dynamically resolved _AXUIElementGetWindow.
    if axUIElementGetWindowFn != nil,
      let direct = candidates.first(where: { axWindowID($0) == windowID })
    {
      axWindow = direct
      return direct
    }

    // 3. Fallback: exact title + frame match (must be unambiguous).
    let exact = candidates.filter { matchesExact($0, window) }
    if exact.count == 1, let selected = exact.first {
      axWindow = selected
      return selected
    }

    // 4. Fallback: unique frame proximity match (resilient to title mutations).
    let byFrame = candidates.filter { frameMatches($0, window, tolerance: 10) }
    if byFrame.count == 1, let selected = byFrame.first {
      axWindow = selected
      return selected
    }

    throw Failure.target_missing
  }

  func isFocused(_ selected: AXUIElement) -> Bool {
    var focused: CFTypeRef?
    return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
      && AXUIElementCopyAttributeValue(
        AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute as CFString, &focused)
        == .success
      && focused.map { CFEqual($0, selected) } == true
  }

  func focus(_ window: WindowInfo) async throws {
    let selected = try resolveWindow(window)
    // Re-raising an already focused WKWebView can clear its text selection
    // between an editing shortcut and the following text command.
    if isFocused(selected) { return }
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
      throw Failure.unavailable
    }
    NSRunningApplication(processIdentifier: pid)?.activate()
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(800))
    while !isFocused(selected) && ContinuousClock.now < deadline {
      try await Task.sleep(for: .milliseconds(10))
    }
    guard isFocused(selected) else { throw Failure.unavailable }
  }

  func element(_ ref: Any?) throws -> AXUIElement {
    guard let ref = ref as? String, ref.hasPrefix("e"), let index = Int(ref.dropFirst()),
      refs.indices.contains(index)
    else { throw Failure.invalid_command }
    return refs[index]
  }

  // MARK: Snapshot with 400ms Cache & Incremental Diff

  func snapshot(_ params: [String: Any]) async throws -> [String: Any] {
    // Reading never activates the window or moves the pointer.
    let window = try info()
    let force = params["force"] as? Bool == true
    let wantDiff = params["diff"] as? Bool == true
    let rootKey = (params["ref"] as? String) ?? ""

    if !force, let cached = snapshotCache, cached.rootKey == rootKey,
      ContinuousClock.now - cached.capturedAt < .milliseconds(400)
    {
      refs = cached.data.refs
      if wantDiff, let previous = previousSnapshotByRoot[rootKey] {
        let diffText = computeSnapshotDiff(previous: previous, current: cached.data, window: window)
        previousSnapshotByRoot[rootKey] = cached.data.lines
        return [
          "text": diffText,
          "elements": cached.data.refs.count,
          "truncated": cached.data.truncated,
          "cached": true,
          "diffed": true,
        ]
      }
      return [
        "text": cached.data.text,
        "elements": cached.data.refs.count,
        "truncated": cached.data.truncated,
        "cached": true,
        "diffed": false,
      ]
    }

    let root = params["ref"] == nil ? try resolveWindow(window) : try element(params["ref"])
    let result = await Task.detached(priority: .userInitiated) {
      accessibilitySnapshot(root: root, window: window)
    }.value

    refs = result.refs
    snapshotCache = SnapshotCacheEntry(rootKey: rootKey, data: result, capturedAt: .now)

    let previousLines = previousSnapshotByRoot[rootKey]
    previousSnapshotByRoot[rootKey] = result.lines

    if wantDiff, let previousLines {
      let diffText = computeSnapshotDiff(previous: previousLines, current: result, window: window)
      return [
        "text": diffText,
        "elements": result.refs.count,
        "truncated": result.truncated,
        "cached": false,
        "diffed": true,
      ]
    }

    return [
      "text": result.text,
      "elements": result.refs.count,
      "truncated": result.truncated,
      "cached": false,
      "diffed": false,
    ]
  }

  // MARK: Command Dispatch

  func command(_ method: String, _ params: [String: Any]) async throws -> [String: Any] {
    switch method {
    case "Native.frame": return try await frame(params)
    case "Native.pauseCapture": return await pauseCapture()
    case "Native.resumeCapture": return try await resumeCapture()
    case "Native.snapshot": return try await snapshot(params)
    case "Native.benchmark": return try await benchmark(params["enabled"] as? Bool == true)
    case "Native.metrics": return await metrics()
    case "Native.timeline":
      let since = params["since"] as? Double ?? 0
      return [
        "now": epochMilliseconds(),
        "changes": frames.changes(since: since),
        "samples": Array(samples.lazy.filter { ($0["t"] as? Double ?? 0) > since }.prefix(1000)),
      ]
    default: break
    }

    guard method.hasPrefix("Native.") else { throw Failure.invalid_command }

    // Input invalidates the 400ms AX cache and wakes capture from idle to 12 fps.
    await noteInputActivity()

    // AppKit WebKit views require the selected window to be key before
    // native mouse/keyboard dispatch. Make that activation explicit in UI.
    try await focus(try info())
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
      guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, let event else {
        throw Failure.unavailable
      }
      if at == nil { at = epochMilliseconds() }
      event.flags = flags.union(extra)
      event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowID))
      event.setIntegerValueField(
        .mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowID))
      event.post(tap: .cghidEventTap)
    }

    func point(_ xKey: String, _ yKey: String) throws -> CGPoint {
      guard let x = params[xKey] as? Double, let y = params[yKey] as? Double, x.isFinite,
        y.isFinite, (0...1).contains(x), (0...1).contains(y)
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
      let dx = max(-2400, min(2400, params["deltaX"] as? Int ?? 0))
      let dy = max(-2400, min(2400, params["deltaY"] as? Int ?? 0))
      let event = CGEvent(
        scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(-dy),
        wheel2: Int32(-dx), wheel3: 0)
      event?.location = at
      try post(event)
    case "Native.click":
      let at = try target()
      let right = params["button"] as? String == "right"
      let count = params["clickCount"] as? Int == 2 ? 2 : 1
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
          try await Task.sleep(for: .milliseconds(16))
        }
        try post(mouse(.leftMouseUp, to))
      } catch {
        // Never leave the system mouse button held down.
        mouse(.leftMouseUp, to)?.post(tap: .cghidEventTap)
        throw error
      }
    case "Native.type":
      guard let text = params["text"] as? String, text.utf16.count <= 4000 else {
        throw Failure.invalid_command
      }
      // Chunk Unicode text into up to 16 UTF-16 code units per CGEvent on Character
      // boundaries with 4ms inter-chunk pacing — fast and avoids dropped formula chars.
      var chunks: [[UniChar]] = []
      var current: [UniChar] = []
      for character in text {
        let units = Array(String(character).utf16)
        if !current.isEmpty && current.count + units.count > 16 {
          chunks.append(current)
          current = []
        }
        if units.count > 16 {
          var scalarChunk: [UniChar] = []
          for scalar in character.unicodeScalars {
            let sUnits = Array(String(scalar).utf16)
            if !scalarChunk.isEmpty && scalarChunk.count + sUnits.count > 16 {
              chunks.append(scalarChunk)
              scalarChunk = []
            }
            scalarChunk.append(contentsOf: sUnits)
          }
          if !scalarChunk.isEmpty { chunks.append(scalarChunk) }
        } else {
          current.append(contentsOf: units)
        }
      }
      if !current.isEmpty { chunks.append(current) }

      for (index, chunk) in chunks.enumerated() {
        let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
        let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
        chunk.withUnsafeBufferPointer { buffer in
          if let base = buffer.baseAddress {
            down?.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: base)
            up?.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: base)
          }
        }
        try post(down)
        try post(up)
        if index + 1 < chunks.count {
          try await Task.sleep(for: .milliseconds(4))
        }
      }
    case "Native.key":
      guard let key = params["key"] as? String, let code = keyCodes[key] else {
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

    // Invalidate cache again after input completes in case an async UI mutation happened.
    invalidateSnapshotCache()
    return ["accepted": true, "at": at ?? epochMilliseconds()]
  }

  // High-rate repaint timing (60 fps) plus CPU/memory sampling of the app and WebKit helper
  // processes macOS groups with it (task pane WebContent, GPU and networking).
  func benchmark(_ enabled: Bool) async throws -> [String: Any] {
    benchmarkEnabled = enabled
    if enabled && tier == .paused {
      _ = try await resumeCapture()
    } else if tier != .paused {
      lastInputAt = .now
      await setTier(enabled ? .benchmark : .active)
    }
    frames.record(enabled)
    sampler?.cancel()
    sampler = nil
    samples.removeAll()
    var meter = ProcessMeter(pid: pid)
    if enabled {
      sampler = Task { @MainActor [weak self] in
        while !Task.isCancelled {
          let sample = meter.sample()
          guard let self else { return }
          self.samples.append(sample)
          if self.samples.count > 3000 { self.samples.removeFirst(self.samples.count - 3000) }
          try? await Task.sleep(for: .milliseconds(200))
        }
      }
    }
    return ["enabled": enabled, "processes": meter.members.count, "grouped": meter.grouped]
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

// MARK: Coalesced Command Dispatcher

@MainActor final class Helper {
  var sessions: [String: Session] = [:]

  private struct QueuedCommand {
    var ids: [Int]
    let method: String
    let targetID: String
    let modifiers: [String]
    var params: [String: Any]
  }

  private var queue: [QueuedCommand] = []
  private var drainTask: Task<Void, Never>?

  // Read-only / non-mutating commands run concurrently so slow launches, frame reads,
  // or metric polls never stall input or UI panels.
  private static let concurrentMethods: Set<String> = [
    "Native.frame", "Native.timeline", "Native.metrics", "Native.list", "Native.open",
    "Native.permissions",
  ]

  func dispatch(_ id: Int, _ method: String, _ params: [String: Any]) {
    if Self.concurrentMethods.contains(method) {
      Task { await self.handle([id], method, params) }
      return
    }

    let targetID = params["targetId"] as? String ?? ""
    let modifiers = (params["modifiers"] as? [String] ?? []).sorted()

    // Coalesce consecutive pending scroll or move bursts for the same window & modifiers
    // so rapid trackpad/hover streams never build input backlogs.
    if (method == "Native.scroll" || method == "Native.move"),
      var last = queue.last,
      last.method == method,
      last.targetID == targetID,
      last.modifiers == modifiers
    {
      last.ids.append(id)
      if method == "Native.scroll" {
        let prevDx = last.params["deltaX"] as? Int ?? 0
        let prevDy = last.params["deltaY"] as? Int ?? 0
        let addDx = params["deltaX"] as? Int ?? 0
        let addDy = params["deltaY"] as? Int ?? 0
        var merged = params
        merged["deltaX"] = max(-2400, min(2400, prevDx + addDx))
        merged["deltaY"] = max(-2400, min(2400, prevDy + addDy))
        last.params = merged
      } else {
        last.params = params
      }
      queue[queue.count - 1] = last
      return
    }

    queue.append(
      QueuedCommand(
        ids: [id], method: method, targetID: targetID, modifiers: modifiers, params: params))

    if drainTask == nil {
      drainTask = Task { @MainActor in
        await self.drainQueue()
      }
    }
  }

  private func drainQueue() async {
    while !queue.isEmpty {
      let item = queue.removeFirst()
      await handle(item.ids, item.method, item.params)
    }
    drainTask = nil
  }

  func waitUntilIdle() async {
    await drainTask?.value
  }

  func handle(_ ids: [Int], _ method: String, _ params: [String: Any]) async {
    do {
      let result = try await run(method, params)
      for id in ids { emit(["id": id, "result": result]) }
    } catch {
      let reason = (error as? Failure)?.rawValue ?? "unavailable"
      for id in ids { emit(["id": id, "error": reason]) }
    }
  }

  func run(_ method: String, _ params: [String: Any]) async throws -> [String: Any] {
    let targetID = params["targetId"] as? String ?? ""
    switch method {
    case "Native.open":
      // Resolve installed apps by identity, never arbitrary executable paths or URLs.
      guard let bundleID = params["bundleId"] as? String, bundleID.utf8.count <= 240,
        bundleID.range(of: "^[a-zA-Z0-9-]+(\\.[a-zA-Z0-9-]+)+$", options: .regularExpression) != nil
      else { throw Failure.invalid_command }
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
      return ["opened": true, "windows": hasCapturableWindow(app.processIdentifier)]
    case "Native.list":
      return [
        "targets": try await windows().prefix(200).map(row),
        "accessibility": AXIsProcessTrusted(),
      ]
    case "Native.permissions":
      return [
        "screenRecording": CGPreflightScreenCaptureAccess(),
        "accessibility": AXIsProcessTrusted(),
      ]
    case "Native.attach":
      guard sessions[targetID] == nil, sessions.count < 16 else { throw Failure.invalid_command }
      let session = try Session(id: targetID)
      try await session.start()
      sessions[targetID] = session
      return ["attached": true]
    case "Native.detach":
      await sessions.removeValue(forKey: targetID)?.stop()
      return ["detached": true]
    default:
      guard let session = sessions[targetID] else { throw Failure.target_missing }
      return try await session.command(method, params)
    }
  }
}

@main struct Main {
  @MainActor static func main() async {
    guard CommandLine.arguments.dropFirst().first == "--serve" else {
      emit(["error": "invalid_command"])
      return
    }
    // A hung host app must not hang snapshots or input indefinitely.
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.0)
    let helper = Helper()
    emit(["ready": true])
    // Keep AppKit's main run loop free for ScreenCaptureKit and AX while
    // stdin blocks on its own thread. The server bounds outstanding requests.
    let input = AsyncStream<String>(bufferingPolicy: .unbounded) { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine() { continuation.yield(line) }
        continuation.finish()
      }
    }
    for await line in input {
      guard line.utf8.count < 32_000, let bytes = line.data(using: .utf8),
        let command = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
        let id = command["id"] as? Int, let method = command["method"] as? String
      else { continue }
      helper.dispatch(id, method, command["params"] as? [String: Any] ?? [:])
    }
    await helper.waitUntilIdle()
    for session in helper.sessions.values { await session.stop() }
  }
}
