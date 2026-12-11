import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit

// Window discovery, the mapping from a captured CGWindowID to its Accessibility
// window, and the cache that lets steady input skip Accessibility entirely.
//
// Private API, stated plainly: Accessibility has no public CGWindowID property, so
// this file looks up one undocumented symbol, `_AXUIElementGetWindow`, with dlsym.
// It is read-only (it reports which window an AX element already describes), it
// is never linked, and nothing else private is used here. When the symbol is
// absent, or `CINDERDECK_EXTERNAL_DEBUG_PUBLIC_AX=1` disables it, the public
// matcher below (frame, then title, then z-order) decides instead, and refuses
// rather than guesses when those cannot single out one window.

// MARK: Discovery

func windows() async throws -> [SCWindow] {
  guard CGPreflightScreenCaptureAccess() else { throw Failure.screen_permission }
  return try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
    .windows
    .filter {
      $0.windowLayer == 0 && $0.frame.width > 80 && $0.frame.height > 60
        && $0.owningApplication?.processID != getpid()
    }
}
func row(_ window: SCWindow) -> [String: Any]? {
  guard let app = window.owningApplication else { return nil }
  return [
    "id": "mac:\(app.processID):\(window.windowID)", "pid": Int(app.processID),
    "title": window.title ?? app.applicationName, "app": app.applicationName,
    "bundle": app.bundleIdentifier, "bundleId": app.bundleIdentifier, "type": "mac-window",
    "width": window.frame.width, "height": window.frame.height,
  ]
}
struct WindowInfo: Equatable {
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
func hasCapturableWindow(_ pid: pid_t) -> Bool { !windowPeers(pid).isEmpty }
/// Pixels per point of the display under a window, from the current display mode.
func displayScale(at frame: CGRect) -> Double? {
  var display: CGDirectDisplayID = 0
  var count: UInt32 = 0
  guard
    CGGetDisplaysWithPoint(CGPoint(x: frame.midX, y: frame.midY), 1, &display, &count) == .success,
    count > 0, let mode = CGDisplayCopyDisplayMode(display), mode.width > 0
  else { return nil }
  return Double(mode.pixelWidth) / Double(mode.width)
}

// MARK: Accessibility values

func present(_ value: AnyObject?) -> AnyObject? {
  guard let value else { return nil }
  if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError {
    return nil
  }
  return value
}
func axRect(_ rawPoint: AnyObject?, _ rawSize: AnyObject?) -> CGRect? {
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
func axFrame(_ element: AXUIElement) -> CGRect? {
  var rawPoint: CFTypeRef?
  var rawSize: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &rawPoint) == .success,
    AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &rawSize) == .success
  else { return nil }
  return axRect(rawPoint, rawSize)
}
func axTitle(_ element: AXUIElement) -> String {
  var raw: CFTypeRef?
  AXUIElementCopyAttributeValue(element, kAXTitleAttribute as CFString, &raw)
  return raw as? String ?? ""
}

// MARK: Window resolution

enum PrivateAX {
  private typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

  static let disabled =
    ProcessInfo.processInfo.environment["CINDERDECK_EXTERNAL_DEBUG_PUBLIC_AX"] == "1"
  // Resolved lazily and never linked, so a macOS release that drops the symbol
  // falls back to the public matcher instead of failing to launch.
  private static let getWindow: GetWindow? = {
    guard !disabled, let handle = dlopen(nil, RTLD_LAZY),
      let pointer = dlsym(handle, "_AXUIElementGetWindow")
    else { return nil }
    return unsafeBitCast(pointer, to: GetWindow.self)
  }()
  static var available: Bool { getWindow != nil }

  /// The CGWindowID behind an AX window, when the accessor exists and answers.
  static func windowID(of element: AXUIElement) -> CGWindowID? {
    guard let getWindow else { return nil }
    var id: CGWindowID = 0
    return getWindow(element, &id) == .success && id != 0 ? id : nil
  }
}

/// One Accessibility window of the target app. Reads are lazy: each is an IPC round
/// trip, and an exact identity match needs none of the others.
struct WindowCandidate {
  var windowID: () -> CGWindowID?
  var frame: () -> CGRect?
  var title: () -> String
}
/// One of the app's on-screen WindowServer windows, listed front to back.
struct WindowPeer: Equatable {
  var windowID: CGWindowID
  var frame: CGRect
  var title: String
}
func windowPeers(_ pid: pid_t) -> [WindowPeer] {
  let info =
    CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]] ?? []
  return info.compactMap { window in
    guard (window[kCGWindowOwnerPID as String] as? Int32) == pid,
      (window[kCGWindowLayer as String] as? Int) == 0,
      let id = window[kCGWindowNumber as String] as? UInt32,
      let bounds = window[kCGWindowBounds as String] as? [String: Any],
      let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
      rect.width > 80, rect.height > 60
    else { return nil }
    return WindowPeer(windowID: id, frame: rect, title: window[kCGWindowName as String] as? String ?? "")
  }
}

enum WindowResolver {
  enum Match: Equatable {
    /// Index into the candidates.
    case found(Int)
    /// No candidate can be shown to be the window; input must not be sent.
    case missing
    /// Nothing has the window's frame yet, as happens mid-resize; worth one retry.
    case unsettled
  }

  static func near(_ left: CGRect?, _ right: CGRect) -> Bool {
    guard let left else { return false }
    return abs(left.minX - right.minX) < 5 && abs(left.minY - right.minY) < 5
      && abs(left.width - right.width) < 5 && abs(left.height - right.height) < 5
  }

  /// Picks the candidate that is the WindowServer window `windowID`.
  /// `candidates` are in Accessibility order and `peers` front to back.
  static func match(
    windowID: CGWindowID, target: WindowInfo, candidates: [WindowCandidate],
    peers: () -> [WindowPeer]
  ) -> Match {
    // Exact identity, when the optional accessor is present.
    var unidentified: [Int] = []
    for (index, candidate) in candidates.enumerated() {
      guard let id = candidate.windowID() else {
        unidentified.append(index)
        continue
      }
      if id == windowID { return .found(index) }
    }
    // Every candidate is known to be some other window: a look-alike is not a match.
    guard !unidentified.isEmpty else { return .missing }
    // Public tier 1: the only candidate with this frame. Titles are ignored because
    // an app's AX title and WindowServer name often differ.
    let framed = unidentified.filter { near(candidates[$0].frame(), target.frame) }
    if framed.count == 1 { return .found(framed[0]) }
    if framed.isEmpty { return .unsettled }
    // Tier 2: several windows share the frame; the title singles one out.
    let titled = framed.filter { candidates[$0].title() == target.title }
    if titled.count == 1 { return .found(titled[0]) }
    // Tier 3: same frame and title. Accessibility lists an app's windows front to
    // back, as WindowServer does, so the window's rank among its look-alikes is the
    // same in both. Any disagreement in how many there are means refusing.
    let pool = titled.isEmpty ? framed : titled
    let twins = peers().filter {
      near($0.frame, target.frame) && (titled.isEmpty || $0.title == target.title)
    }
    guard twins.count == pool.count, let rank = twins.firstIndex(where: { $0.windowID == windowID })
    else { return .missing }
    return .found(pool[rank])
  }

  /// Reads the app's Accessibility windows and resolves one, retrying once after a
  /// short pause when a resize animation has the two APIs briefly disagreeing.
  static func resolve(pid: pid_t, windowID: CGWindowID) throws -> AXUIElement {
    guard AXIsProcessTrusted() else { throw Failure.accessibility_permission }
    for attempt in 0..<2 {
      let target = try windowInfo(pid: pid, windowID: windowID)
      var raw: CFTypeRef?
      guard
        AXUIElementCopyAttributeValue(
          AXUIElementCreateApplication(pid), kAXWindowsAttribute as CFString, &raw) == .success,
        let elements = raw as? [AXUIElement]
      else { throw Failure.target_missing }
      let candidates = elements.map { element in
        WindowCandidate(
          windowID: { PrivateAX.windowID(of: element) }, frame: { axFrame(element) },
          title: { axTitle(element) })
      }
      switch match(
        windowID: windowID, target: target, candidates: candidates, peers: { windowPeers(pid) })
      {
      case .found(let index): return elements[index]
      case .missing: throw Failure.target_missing
      case .unsettled: if attempt == 0 { usleep(80_000) }
      }
    }
    throw Failure.target_missing
  }
}

// MARK: Focus cache

/// Remembers that the target window was verified as key in the frontmost app, so a
/// run of input costs no Accessibility calls. Notifications invalidate it at once;
/// the lifetime is only a backstop for a notification that never arrives.
final class FocusCache: @unchecked Sendable {
  /// Lifetime when no Accessibility observer could be installed.
  static let polledLifetime: UInt64 = 250_000_000
  /// Backstop while observed, covering a missed notification or revoked permission.
  static let observedLifetime: UInt64 = 5_000_000_000

  private let condition = NSCondition()
  private let clock: () -> UInt64
  private var generation: UInt64 = 0
  private var verifiedAt: UInt64?
  private var observed = false

  /// `clock` is monotonic nanoseconds.
  init(clock: @escaping () -> UInt64 = { DispatchTime.now().uptimeNanoseconds }) {
    self.clock = clock
  }

  var isObserved: Bool {
    condition.lock()
    defer { condition.unlock() }
    return observed
  }
  func setObserved(_ value: Bool) {
    condition.lock()
    observed = value
    // What was verified under the old regime is not trusted under the new one.
    verifiedAt = nil
    condition.unlock()
  }
  var isVerified: Bool {
    condition.lock()
    defer { condition.unlock() }
    guard let verifiedAt else { return false }
    return clock() &- verifiedAt < (observed ? Self.observedLifetime : Self.polledLifetime)
  }
  /// Take before probing focus; `verify` only succeeds if nothing changed since.
  var stamp: UInt64 {
    condition.lock()
    defer { condition.unlock() }
    return generation
  }
  @discardableResult func verify(_ stamp: UInt64) -> Bool {
    condition.lock()
    defer { condition.unlock() }
    guard stamp == generation else { return false }
    verifiedAt = clock()
    return true
  }
  func invalidate() {
    condition.lock()
    generation &+= 1
    verifiedAt = nil
    condition.broadcast()
    condition.unlock()
  }
  /// Blocks until something invalidates the cache or the timeout passes.
  @discardableResult func awaitChange(from stamp: UInt64, timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    condition.lock()
    defer { condition.unlock() }
    while generation == stamp {
      if !condition.wait(until: deadline) { break }
    }
    return generation != stamp
  }
}

/// Feeds a `FocusCache` from the target app's Accessibility notifications and from
/// workspace activation changes.
final class FocusObserver {
  /// Without these the cache cannot be trusted beyond its polled lifetime.
  static let required = [
    kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification,
    kAXApplicationActivatedNotification, kAXApplicationDeactivatedNotification,
  ]
  static let optional = [
    kAXWindowMiniaturizedNotification, kAXWindowDeminiaturizedNotification,
    kAXWindowCreatedNotification, kAXApplicationHiddenNotification,
  ]
  static let workspace: [Notification.Name] = [
    NSWorkspace.didActivateApplicationNotification, NSWorkspace.didDeactivateApplicationNotification,
    NSWorkspace.didTerminateApplicationNotification, NSWorkspace.didHideApplicationNotification,
    NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.sessionDidResignActiveNotification,
  ]
  /// The run loop calls this with the cache as its context.
  static let callback: AXObserverCallback = { _, _, _, context in
    guard let context else { return }
    Unmanaged<FocusCache>.fromOpaque(context).takeUnretainedValue().invalidate()
  }

  let cache: FocusCache
  /// Whether the Accessibility observer is delivering window focus changes.
  private(set) var installed = false
  private var observer: AXObserver?
  private var context: Unmanaged<FocusCache>?
  private var tokens: [NSObjectProtocol] = []
  private let runLoop: CFRunLoop

  init(pid: pid_t, cache: FocusCache, runLoop: CFRunLoop = CFRunLoopGetMain()) {
    self.cache = cache
    self.runLoop = runLoop
    let center = NSWorkspace.shared.notificationCenter
    tokens = Self.workspace.map { name in
      center.addObserver(forName: name, object: nil, queue: nil) { [cache] _ in cache.invalidate() }
    }
    var created: AXObserver?
    guard AXObserverCreate(pid, Self.callback, &created) == .success, let created else { return }
    let retained = Unmanaged.passRetained(cache)
    let app = AXUIElementCreateApplication(pid)
    let failed = Self.required.contains {
      AXObserverAddNotification(created, app, $0 as CFString, retained.toOpaque()) != .success
    }
    guard !failed else {
      for name in Self.required { AXObserverRemoveNotification(created, app, name as CFString) }
      retained.release()
      return
    }
    for name in Self.optional {
      AXObserverAddNotification(created, app, name as CFString, retained.toOpaque())
    }
    CFRunLoopAddSource(runLoop, AXObserverGetRunLoopSource(created), .commonModes)
    CFRunLoopWakeUp(runLoop)
    observer = created
    context = retained
    installed = true
    cache.setObserved(true)
  }

  func stop() {
    let center = NSWorkspace.shared.notificationCenter
    for token in tokens { center.removeObserver(token) }
    tokens = []
    guard let observer, let context else { return }
    self.observer = nil
    self.context = nil
    installed = false
    cache.setObserved(false)
    CFRunLoopRemoveSource(runLoop, AXObserverGetRunLoopSource(observer), .commonModes)
    // A callback already running on the run loop still holds the context; release
    // it from that run loop, after any such callback has returned.
    CFRunLoopPerformBlock(runLoop, CFRunLoopMode.commonModes.rawValue) { context.release() }
    CFRunLoopWakeUp(runLoop)
  }
  deinit { stop() }
}
