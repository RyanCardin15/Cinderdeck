import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Foundation
import ImageIO

// Unit tests for the external-debug helper, built with -D EXTERNAL_DEBUG_TESTS.
// No window is opened, nothing on screen is captured and no permission is needed:
// frames, Accessibility trees and window lists are values built here.

struct Failed: Error, CustomStringConvertible {
  let description: String
}
func check(
  _ condition: @autoclosure () -> Bool, _ message: @autoclosure () -> String, line: UInt = #line
) throws {
  if !condition() { throw Failed(description: "line \(line): \(message())") }
}
/// Polls until `condition` holds; false if it never does within `timeout` seconds.
func eventually(_ timeout: Double = 2, _ condition: () -> Bool) async -> Bool {
  let deadline = Date().addingTimeInterval(timeout)
  while !condition() {
    if Date() > deadline { return false }
    try? await Task.sleep(for: .milliseconds(5))
  }
  return true
}
func jpegSize(_ data: Data) -> (width: Int, height: Int)? {
  guard let source = CGImageSourceCreateWithData(data as CFData, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
  else { return nil }
  return (image.width, image.height)
}
/// Mean red, green and blue (0...255) of a region given in fractions of the image.
func meanColor(_ data: Data, x: Double, y: Double) -> [Double]? {
  guard let source = CGImageSourceCreateWithData(data as CFData, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
    let space = CGColorSpace(name: CGColorSpace.sRGB),
    let context = CGContext(
      data: nil, width: 8, height: 8, bitsPerComponent: 8, bytesPerRow: 32, space: space,
      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
    let crop = image.cropping(
      to: CGRect(
        x: Double(image.width) * x - 4, y: Double(image.height) * y - 4, width: 8, height: 8))
  else { return nil }
  context.draw(crop, in: CGRect(x: 0, y: 0, width: 8, height: 8))
  guard let bytes = context.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
  var sums = [0.0, 0.0, 0.0]
  for pixel in 0..<64 {
    for channel in 0..<3 { sums[channel] += Double(bytes[pixel * 4 + channel]) }
  }
  return sums.map { $0 / 64 }
}

/// Red, green and blue (0...255) of one pixel of a BGRA buffer, by fractional position.
func sourceColor(_ buffer: CVPixelBuffer, x: Double, y: Double) -> [Double]? {
  CVPixelBufferLockBaseAddress(buffer, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
  guard let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
  let column = Int(Double(CVPixelBufferGetWidth(buffer)) * x)
  let row = Int(Double(CVPixelBufferGetHeight(buffer)) * y)
  let pixel = base.assumingMemoryBound(to: UInt8.self)
    + row * CVPixelBufferGetBytesPerRow(buffer) + column * 4
  return [Double(pixel[2]), Double(pixel[1]), Double(pixel[0])]
}

/// A scripted Accessibility tree. Element identity is its index.
struct FakeTree: SnapshotSource {
  final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var nodes = 0
    private var visible = 0
    func count(visible isVisible: Bool) {
      lock.lock()
      if isVisible { visible += 1 } else { nodes += 1 }
      lock.unlock()
    }
    var total: Int {
      lock.lock()
      defer { lock.unlock() }
      return nodes + visible
    }
  }
  struct Item: @unchecked Sendable {
    var node: SnapshotNode<Int>
    /// Microseconds this element takes to answer, as a busy web process would.
    var delay: UInt32 = 0
    var visible: [Int] = []
    var gone = false
  }
  var items: [Item] = []
  let counter = Counter()

  @discardableResult mutating func add(
    _ role: String, _ title: String = "", subrole: String = "", value: String = "",
    rect: CGRect? = CGRect(x: 10, y: 10, width: 100, height: 20), id: String = "",
    classes: [String] = [], focused: Bool = false, delay: UInt32 = 0, children: [Int] = []
  ) -> Int {
    var node = SnapshotNode<Int>()
    node.role = role
    node.subrole = subrole
    node.title = title
    node.value = value
    node.rect = rect
    node.domID = id
    node.domClasses = classes
    node.focused = focused
    node.children = children
    items.append(Item(node: node, delay: delay))
    return items.count - 1
  }
  func node(_ element: Int) -> SnapshotNode<Int>? {
    counter.count(visible: false)
    let item = items[element]
    if item.delay > 0 { usleep(item.delay) }
    return item.gone ? nil : item.node
  }
  func visibleChildren(_ element: Int) -> [Int] {
    counter.count(visible: true)
    return items[element].visible
  }
}

@main enum ExternalDebugTests {
  static let frame = CGRect(x: 0, y: 0, width: 1000, height: 800)

  static func candidate(
    id: CGWindowID?, frame: CGRect?, title: String, reads: FakeTree.Counter? = nil
  ) -> WindowCandidate {
    WindowCandidate(
      windowID: { id },
      frame: {
        reads?.count(visible: false)
        return frame
      },
      title: {
        reads?.count(visible: true)
        return title
      })
  }

  // MARK: Window resolution

  static func resolverWithPrivateAccessor() throws {
    let target = WindowInfo(frame: CGRect(x: 0, y: 25, width: 900, height: 700), title: "Book1")
    let reads = FakeTree.Counter()
    // Identity wins even when frame and title point at a different candidate.
    let candidates = [
      candidate(id: 41, frame: target.frame, title: "Book1", reads: reads),
      candidate(id: 42, frame: CGRect(x: 300, y: 300, width: 10, height: 10), title: "Other", reads: reads),
    ]
    let match = WindowResolver.match(
      windowID: 42, target: target, candidates: candidates, peers: { [] })
    try check(match == .found(1), "exact window id must select its candidate, got \(match)")
    try check(reads.total == 0, "an identity match must not read frames or titles")
    // Every candidate is identified as another window: a same-frame twin is not accepted.
    let twin = WindowResolver.match(
      windowID: 99, target: target, candidates: candidates, peers: { [] })
    try check(twin == .missing, "a look-alike with a different id must be refused, got \(twin)")
  }

  static func resolverPublicFallback() throws {
    let target = WindowInfo(frame: CGRect(x: 100, y: 100, width: 800, height: 600), title: "Book1 - Excel")
    let reads = FakeTree.Counter()
    // Tier 1: the frame is unique, within tolerance, and the titles disagree.
    var candidates = [
      candidate(id: nil, frame: CGRect(x: 0, y: 0, width: 400, height: 300), title: "Palette"),
      candidate(id: nil, frame: CGRect(x: 103, y: 98, width: 804, height: 596), title: "Book1", reads: reads),
    ]
    var match = WindowResolver.match(
      windowID: 7, target: target, candidates: candidates, peers: { [] })
    try check(match == .found(1), "unique frame must match without its title, got \(match)")
    // Tier 2: two windows share the frame; the title decides.
    candidates = [
      candidate(id: nil, frame: target.frame, title: "Book2 - Excel"),
      candidate(id: nil, frame: target.frame, title: "Book1 - Excel"),
    ]
    match = WindowResolver.match(windowID: 7, target: target, candidates: candidates, peers: { [] })
    try check(match == .found(1), "title must separate same-frame windows, got \(match)")
    // Nothing has the frame, as during a resize animation.
    candidates = [candidate(id: nil, frame: CGRect(x: 100, y: 100, width: 640, height: 600), title: "Book1 - Excel")]
    match = WindowResolver.match(windowID: 7, target: target, candidates: candidates, peers: { [] })
    try check(match == .unsettled, "no frame match must ask for a retry, got \(match)")
    // A candidate known to be another window is excluded before the public tiers.
    candidates = [
      candidate(id: 8, frame: target.frame, title: "Book1 - Excel"),
      candidate(id: nil, frame: target.frame, title: "Book1 - Excel"),
    ]
    match = WindowResolver.match(windowID: 7, target: target, candidates: candidates, peers: { [] })
    try check(match == .found(1), "a candidate identified as another window must be skipped, got \(match)")
  }

  static func resolverSameFrameAmbiguity() throws {
    let target = WindowInfo(frame: CGRect(x: 0, y: 25, width: 1440, height: 875), title: "Untitled")
    let candidates = [
      candidate(id: nil, frame: target.frame, title: "Untitled"),
      candidate(id: nil, frame: target.frame, title: "Untitled"),
      candidate(id: nil, frame: CGRect(x: 0, y: 0, width: 300, height: 200), title: "Untitled"),
    ]
    // Front to back: 71 is in front of 64, and 12 is elsewhere.
    let peers = [
      WindowPeer(windowID: 71, frame: target.frame, title: "Untitled"),
      WindowPeer(windowID: 12, frame: CGRect(x: 0, y: 0, width: 300, height: 200), title: "Untitled"),
      WindowPeer(windowID: 64, frame: target.frame, title: "Untitled"),
    ]
    var match = WindowResolver.match(windowID: 71, target: target, candidates: candidates, peers: { peers })
    try check(match == .found(0), "front twin must map to the first candidate, got \(match)")
    match = WindowResolver.match(windowID: 64, target: target, candidates: candidates, peers: { peers })
    try check(match == .found(1), "back twin must map to the second candidate, got \(match)")
    // Accessibility and WindowServer disagree on how many twins exist: refuse.
    match = WindowResolver.match(
      windowID: 64, target: target, candidates: candidates, peers: { Array(peers.dropFirst()) })
    try check(match == .missing, "an unprovable twin must be refused, got \(match)")
    // The window is not on screen, so it has no rank among its twins.
    match = WindowResolver.match(windowID: 5, target: target, candidates: candidates, peers: { peers })
    try check(match == .missing, "an off-screen twin must be refused, got \(match)")
  }

  static func privateAccessorSwitch() throws {
    let disabled = ProcessInfo.processInfo.environment["CINDERDECK_EXTERNAL_DEBUG_PUBLIC_AX"] == "1"
    try check(PrivateAX.disabled == disabled, "the environment switch must be honored")
    if disabled {
      try check(!PrivateAX.available, "the private lookup must be off when disabled")
    }
    // With or without the symbol, an element that is not a window has no window id.
    let own = AXUIElementCreateApplication(getpid())
    try check(PrivateAX.windowID(of: own) == nil, "a non-window element must not report a window id")
    print("   _AXUIElementGetWindow available: \(PrivateAX.available)")
  }

  // MARK: Pacing and quality

  static func pacerTransitions() throws {
    var pacer = Pacer(now: 0)
    try check(pacer.tier == .watch, "a new session starts watching")
    try check(pacer.input(at: 1_000) == .burst, "input must raise to burst at once")
    try check(pacer.tick(at: 1_599) == .burst, "burst holds while input is recent")
    try check(pacer.read(at: 1_600, interactive: false) == .follow, "burst decays to follow")
    try check(pacer.tick(at: 2_999) == .follow, "follow holds after input")
    try check(pacer.tick(at: 3_000) == .watch, "follow decays to watch while read")
    try check(pacer.tick(at: 5_600) == .idle, "watch decays to idle with no reads")
    // The last read was at 1600, so the minute ends at 61600.
    try check(pacer.tick(at: 61_599) == .idle, "idle holds below the park time")
    try check(pacer.tick(at: 61_600) == .parked, "a minute without use parks the stream")
    try check(pacer.read(at: 61_601, interactive: false) == .watch, "a read unparks at once")
    try check(pacer.read(at: 61_602, interactive: true) == .burst, "an interactive read bursts")
    // Input alone, with nobody reading, also keeps the stream from parking.
    var blind = Pacer(now: 0)
    blind.input(at: 50_000)
    try check(blind.tick(at: 100_000) == .idle, "recent input holds idle rather than parking")
    try check(blind.tick(at: 110_000) == .parked, "and then it parks")
    try check(CaptureTier.burst.framesPerSecond == 30 && CaptureTier.burst.queueDepth == 5, "burst shape")
    try check(CaptureTier.follow.framesPerSecond == 15 && CaptureTier.follow.profile == .motion, "follow shape")
    try check(CaptureTier.watch.framesPerSecond == 10 && CaptureTier.watch.profile == .full, "watch shape")
    try check(CaptureTier.idle.framesPerSecond == 2 && CaptureTier.benchmark.framesPerSecond == 60, "idle and benchmark shape")
    try check(EncodeProfile.motion.scale == 0.5 && EncodeProfile.motion.budget == 120_000, "motion profile")
    try check(EncodeProfile.full.scale == 1 && EncodeProfile.full.budget == 250_000, "full profile")
  }

  static func pacerDebounceAndBenchmark() throws {
    // Read at -1900 and input at 0: follow→watch falls due at 2000 and watch→idle at 2100.
    var pacer = Pacer(now: -1_900)
    pacer.input(at: 0)
    try check(pacer.tick(at: 600) == .follow, "first downshift")
    try check(pacer.tick(at: 2_000) == .watch, "second downshift after the gap")
    try check(pacer.tick(at: 2_100) == .watch, "a downshift 100 ms after another must wait")
    try check(pacer.tick(at: 2_399) == .watch, "still inside the 400 ms gap")
    try check(pacer.tick(at: 2_400) == .idle, "the downshift lands once the gap has passed")
    // Raising is never debounced.
    try check(pacer.input(at: 2_401) == .burst, "upshift right after a downshift")
    // A benchmark pins the fastest tier and is never parked.
    try check(pacer.benchmark(true, at: 3_000) == .benchmark, "benchmark tier")
    try check(pacer.tick(at: 500_000) == .benchmark, "a benchmark is not parked by silence")
    pacer.input(at: 500_000)
    try check(pacer.benchmark(false, at: 500_100) == .burst, "leaving a benchmark returns to activity")
  }

  static func qualityController() throws {
    var controller = QualityController(budget: 250_000)
    try check(controller.quality == 0.6, "starts at 0.6")
    controller.observe(bytes: 200_000)
    try check(controller.quality == 0.6, "inside the budget band nothing changes")
    controller.observe(bytes: 1_000_000)
    try check(abs(controller.quality - 0.3) < 1e-9, "q scales by sqrt(budget/bytes), got \(controller.quality)")
    for _ in 0..<10 { controller.observe(bytes: 5_000_000) }
    try check(controller.quality == 0.2, "floor is 0.2, got \(controller.quality)")
    controller.observe(bytes: 149_999)
    try check(abs(controller.quality - 0.24) < 1e-9, "under 60% of budget grows by 0.04")
    for _ in 0..<40 { controller.observe(bytes: 1_000) }
    try check(abs(controller.quality - 0.8) < 1e-9, "ceiling is 0.8, got \(controller.quality)")
  }

  // MARK: Frames

  static func changeRingCursor() throws {
    var ring = ChangeRing(capacity: 4096)
    for index in 0..<5_000 { ring.append(RepaintChange(t: Double(index), area: 1, rects: [0, 0, 1, 1])) }
    try check(ring.total == 5_000 && ring.oldest == 904, "ring keeps the newest 4096")
    // A cursor older than the ring starts at the oldest kept change.
    var page = ring.read(next: 0)
    try check(page.changes.first?.t == 904 && page.changes.count == 1_000 && page.next == 1_904, "first page")
    var seen = page.changes.count
    while page.next < ring.total {
      let before = page.next
      page = ring.read(next: page.next)
      try check(page.changes.first?.t == Double(before), "pages are contiguous")
      seen += page.changes.count
    }
    try check(seen == 4_096 && page.next == 5_000, "cursor walks every kept change exactly once")
    try check(ring.read(next: 5_000).changes.isEmpty, "nothing after the end")
    try check(ring.read(next: 9_999).next == 5_000, "a cursor from the future is clamped")
    let recent = ring.read(since: 4_997)
    try check(recent.changes.map(\.t) == [4_998, 4_999] && recent.next == 5_000, "since filters by time")
    ring.clear()
    try check(ring.read(next: 0).changes.isEmpty && ring.read(next: 0).next == 5_000, "clear keeps the cursor monotonic")
    ring.append(RepaintChange(t: 9, area: 0.5, rects: [0, 0, 0.5, 1]))
    try check(ring.read(next: 5_000).changes.count == 1 && ring.total == 5_001, "appends continue after clear")
    let dirty = RepaintChange(
      t: 1, dirty: [CGRect(x: 0, y: 0, width: 50, height: 100)], width: 200, height: 100)
    try check(dirty.area == 0.25 && dirty.rects == [0, 0, 0.25, 1], "dirty rects are normalized")
    try check((dirty.json["rects"] as? [[Double]]) == [[0, 0, 0.25, 1]], "rects serialize as rows of four")
    let third = RepaintChange(t: 1_765_432_100_123.456_7, area: 1.0 / 3, rects: [1.0 / 3, 0, 2.0 / 3, 1])
    try check(
      jsonLine(third.json).map { String(decoding: $0, as: UTF8.self) }?.contains("[0.33333,0,0.66667,1]") == true,
      "numbers print short on the wire")
    // A page is also bounded in rectangles, and the cursor resumes at the change left out.
    var busy = ChangeRing(capacity: 64)
    let many = [Double](repeating: 1.0 / 3, count: 32 * 4)
    for index in 0..<40 { busy.append(RepaintChange(t: Double(index), area: 1, rects: many)) }
    let bounded = busy.read(next: 0, rectLimit: 100)
    try check(bounded.changes.count == 3 && bounded.next == 3, "a page stops at its rectangle budget")
    try check(busy.read(since: 9.5, rectLimit: 100).changes.map(\.t) == [10, 11, 12], "also when read by time")
    try check(busy.read(next: 3, rectLimit: 1).changes.count == 1, "one change is always returned")
    // The worst page the helper can send stays well inside the server's line limit.
    var worst = ChangeRing()
    for index in 0..<4_096 {
      worst.append(RepaintChange(t: 1_765_432_100_123.456_7 + Double(index), area: 1.0 / 3, rects: many))
    }
    let reply: [String: Any] = [
      "now": epochMilliseconds(), "next": 4_096, "changes": worst.read(next: 0).changes.map(\.json),
      "samples": (0..<1_000).map { _ in
        ProcessSample(
          t: 1_765_432_100_123.456_7, cpuHost: 123.456_789, cpuWeb: 98.765_432_1,
          memory: 12_345_678_901, processes: 24
        ).json
      },
    ]
    let size = jsonLine(["id": 123_456, "result": reply])?.count ?? .max
    try check(size < 400_000, "a full timeline page must fit the transport, is \(size) bytes")
  }

  static func changeWakeup() async throws {
    guard let buffer = EncodeBenchmark.syntheticBuffer(width: 640, height: 480) else {
      throw Failed(description: "no synthetic buffer")
    }
    let frames = Frames(targetID: "mac:1:1")
    frames.benchmark(true)
    let cursor = frames.changes(since: 0, next: nil).next
    let started = Date()
    let waiter = Task { await frames.changeGate.wait(after: cursor, timeout: .milliseconds(5_000)) }
    try await Task.sleep(for: .milliseconds(60))
    frames.ingest(buffer, at: 1_000, change: RepaintChange(t: 1_000, area: 0.1, rects: [0, 0, 0.1, 1]))
    await waiter.value
    let waited = Date().timeIntervalSince(started)
    try check(waited < 1.5, "a waiting reader must wake on the next change, waited \(waited) s")
    let page = frames.changes(since: 0, next: cursor)
    try check(page.changes.count == 1 && page.next == cursor + 1, "the change is at the cursor")
    try check(frames.changes(since: 999, next: nil).changes.count == 1, "and after its timestamp")
    // Its five-second timeout was cancelled rather than left sleeping.
    let drained = await eventually { frames.changeGate.pending == (0, 0) }
    try check(drained, "no sleeper may outlive its waiter: \(frames.changeGate.pending)")
    // A reader with nothing to wait for comes back at its timeout.
    let gate = CounterGate()
    let before = Date()
    await gate.wait(after: 0, timeout: .milliseconds(80))
    try check(Date().timeIntervalSince(before) >= 0.07, "an idle wait lasts its timeout")
    let quiet = await eventually { gate.pending == (0, 0) }
    try check(quiet, "the timeout cleans up after itself")
    // Turning recording off releases a reader instead of leaving it to time out.
    let parked = Task { await frames.changeGate.wait(after: cursor + 1, timeout: .milliseconds(5_000)) }
    try await Task.sleep(for: .milliseconds(30))
    frames.benchmark(false)
    await parked.value
    try check(frames.changes(since: 0, next: nil).changes.isEmpty, "a new recording starts empty")
    frames.stop()
  }

  static func frameProfilesAndSettle() async throws {
    guard let buffer = EncodeBenchmark.syntheticBuffer(width: 640, height: 480) else {
      throw Failed(description: "no synthetic buffer")
    }
    let frames = Frames(targetID: "mac:1:2")
    guard case .unavailable = frames.read(known: nil, binary: true) else {
      throw Failed(description: "a read before any frame must report none")
    }
    frames.noteInput()
    try check(frames.tier == .burst, "input bursts")
    frames.ingest(buffer, at: 5_000)
    // A binary reader in a motion tier gets a half-scale frame.
    guard case .image(let first, let at, let scale, let motion) = frames.read(known: nil, binary: true)
    else { throw Failed(description: "no motion frame") }
    try check(first == 1 && at == 5_000 && scale == 0.5, "motion frame header: \(first) \(at) \(scale)")
    let small = jpegSize(motion)
    try check(small?.width == 320 && small?.height == 240, "motion frame is half size: \(String(describing: small))")
    // A legacy reader cannot be told the scale, so it always gets the full frame.
    guard case .image(_, _, let legacyScale, let legacy) = frames.read(known: nil, binary: false)
    else { throw Failed(description: "no legacy frame") }
    let large = jpegSize(legacy)
    try check(legacyScale == 1 && large?.width == 640 && large?.height == 480, "legacy frame is full size")
    guard case .unchanged(let same, _) = frames.read(known: first, binary: true) else {
      throw Failed(description: "a known sequence must read as unchanged")
    }
    try check(same == first, "unchanged keeps the sequence")
    // Nothing newer arrives: the sequence is bumped once and served at full scale.
    await frames.wait(after: first, timeout: .milliseconds(1_000))
    try check(frames.currentSequence == first + 1, "settle bumps the sequence, got \(frames.currentSequence)")
    guard case .image(let settled, let settledAt, let settledScale, let full) = frames.read(known: first, binary: true)
    else { throw Failed(description: "no settle frame") }
    let fullSize = jpegSize(full)
    try check(settled == first + 1 && settledScale == 1 && fullSize?.width == 640, "settle frame is full scale")
    try check(settledAt == 5_000, "settle keeps the capture time of its pixels")
    try await Task.sleep(for: .milliseconds(350))
    try check(frames.currentSequence == first + 1, "settle happens once")
    // A new frame while still bursting is a motion frame again, and settles again.
    frames.noteInput()
    frames.ingest(buffer, at: 6_000)
    guard case .image(let third, _, let thirdScale, _) = frames.read(known: settled, binary: true)
    else { throw Failed(description: "no second motion frame") }
    try check(third == first + 2 && thirdScale == 0.5, "new content returns to the motion profile")
    // A newer frame inside the settle window cancels that settle.
    frames.ingest(buffer, at: 6_050)
    try await Task.sleep(for: .milliseconds(300))
    try check(frames.currentSequence == first + 3, "an arriving frame replaces the settle bump")
    // Parking releases the pixels but keeps the picture, at full scale, for any reader.
    guard case .image(let last, _, _, _) = frames.read(known: nil, binary: true) else {
      throw Failed(description: "no frame before parking")
    }
    frames.retire(nil)
    guard case .image(let parked, _, let parkedScale, let kept) = frames.read(known: nil, binary: true)
    else { throw Failed(description: "a parked window must keep its last picture") }
    try check(parked == last && parkedScale == 1 && jpegSize(kept)?.width == 640, "the kept picture is full scale")
    guard case .image(_, _, _, let again) = frames.read(known: nil, binary: false) else {
      throw Failed(description: "a legacy reader gets the kept picture too")
    }
    try check(again == kept, "both readers share the kept encoding")
    guard case .unchanged = frames.read(known: parked, binary: false) else {
      throw Failed(description: "a parked frame is unchanged for a reader that has it")
    }
    // A frame from the stream that was parked must not bring its pixels back.
    frames.adopt(ObjectIdentifier(frames))
    frames.ingest(buffer, at: 7_000, from: ObjectIdentifier(buffer))
    try check(frames.currentSequence == last, "a late frame from a retired stream is dropped")
    frames.ingest(buffer, at: 7_000, from: ObjectIdentifier(frames))
    try check(frames.currentSequence == last + 1, "the adopted stream's frames count")
    frames.stop()
    guard case .unavailable = frames.read(known: nil, binary: false) else {
      throw Failed(description: "a stopped target has no frame")
    }
  }

  static func settleIsNotARepaint() async throws {
    guard let buffer = EncodeBenchmark.syntheticBuffer(width: 640, height: 480) else {
      throw Failed(description: "no synthetic buffer")
    }
    let frames = Frames(targetID: "mac:1:3")
    frames.noteInput()
    frames.ingest(buffer, at: 100)
    guard case .image(let sequence, _, let scale, _) = frames.read(known: nil, binary: true) else {
      throw Failed(description: "no frame")
    }
    try check(scale == 0.5, "motion frame before the benchmark")
    // A benchmark starts while that frame's settle is still pending.
    frames.benchmark(true)
    try check(frames.tier == .benchmark, "benchmark tier while recording")
    await frames.wait(after: sequence, timeout: .milliseconds(1_000))
    try check(frames.currentSequence == sequence + 1, "the pending settle still lands")
    try check(frames.changes(since: 0, next: nil).changes.isEmpty, "a settle bump is not a repaint")
    guard case .image(_, _, let recorded, _) = frames.read(known: nil, binary: true) else {
      throw Failed(description: "no benchmark frame")
    }
    try check(recorded == 1, "benchmark reads are full scale")
    frames.ingest(buffer, at: 200, change: RepaintChange(t: 200, area: 1, rects: [0, 0, 1, 1]))
    try check(frames.changes(since: 0, next: nil).changes.count == 1, "a real frame is a repaint")
    frames.stop()
  }

  static func settleWaitsForInput() async throws {
    guard let buffer = EncodeBenchmark.syntheticBuffer(width: 640, height: 480) else {
      throw Failed(description: "no synthetic buffer")
    }
    let frames = Frames(targetID: "mac:1:4")
    frames.noteInput()
    frames.ingest(buffer, at: 100)
    guard case .image(let seen, _, _, _) = frames.read(known: nil, binary: true) else {
      throw Failed(description: "no frame")
    }
    // A click that changes nothing, while the sharp copy of that frame is still due.
    frames.noteInput()
    await frames.wait(after: seen, timeout: .milliseconds(600))
    try check(frames.currentSequence == seen, "the old picture must not pass for the result of a click")
    await frames.wait(after: seen, timeout: .milliseconds(1_000))
    try check(frames.currentSequence == seen + 1, "a viewer still gets the sharp copy afterwards")
    frames.stop()
  }

  static func hardCapAndEncoders() throws {
    guard let buffer = EncodeBenchmark.syntheticBuffer() else {
      throw Failed(description: "no synthetic buffer")
    }
    // The helper warms the encoder at startup with a small frame; any size must be safe.
    JPEGEncoder.prewarm()
    for (width, height) in [(1, 1), (64, 64), (256, 256), (700, 300)] {
      guard let tiny = EncodeBenchmark.syntheticBuffer(width: width, height: height),
        let data = JPEGEncoder.encode(tiny, scale: 1, quality: 0.6), let size = jpegSize(data)
      else { throw Failed(description: "no \(width)x\(height) frame") }
      try check(size.width == width && size.height == height, "\(width)x\(height) encodes as \(size)")
    }
    var sizes: [String: Int] = [:]
    // The ribbon is one flat color; an encoder that converted color spaces would shift it.
    guard let expected = sourceColor(buffer, x: 0.5, y: 0.03) else {
      throw Failed(description: "could not read the fixture")
    }
    for encoder in JPEGEncoder.allCases {
      for profile in EncodeProfile.allCases {
        guard let data = encoder.encode(buffer, scale: profile.scale, quality: 0.6),
          let size = jpegSize(data)
        else { throw Failed(description: "\(encoder) failed at \(profile.name)") }
        try check(
          size.width == Int(2048 * profile.scale) && size.height == Int(1400 * profile.scale),
          "\(encoder) \(profile.name) size \(size)")
        sizes["\(encoder.rawValue).\(profile.name)"] = data.count
        guard let color = meanColor(data, x: 0.5, y: 0.03) else {
          throw Failed(description: "could not decode \(encoder)")
        }
        for channel in 0..<3 {
          try check(
            abs(color[channel] - expected[channel]) <= 4,
            "\(encoder) \(profile.name) color \(color) differs from \(expected)")
        }
      }
    }
    // This frame is over the transport cap at the starting quality, so a read must
    // re-encode it under the cap and remember the lower quality.
    try check((sizes["coreImage.full"] ?? 0) > QualityController.hardCap, "fixture must exceed the cap: \(sizes)")
    let frames = Frames(targetID: "mac:1:5")
    frames.ingest(buffer, at: 1)
    guard case .image(_, _, let scale, let data) = frames.read(known: nil, binary: false) else {
      throw Failed(description: "no capped frame")
    }
    try check(data.count <= QualityController.hardCap, "frame must fit the cap, got \(data.count)")
    try check(scale == 1, "quality, not resolution, absorbs the excess")
    let first = frames.encodeCount
    try check(first >= 2, "only an over-cap frame is encoded again, encoded \(first) times")
    _ = frames.read(known: nil, binary: false)
    try check(frames.encodeCount == first, "an unchanged frame is served from its encoding")
    frames.ingest(buffer, at: 2)
    guard case .image(_, _, _, let next) = frames.read(known: nil, binary: false) else {
      throw Failed(description: "no second frame")
    }
    try check(frames.encodeCount == first + 1, "the learned quality encodes the next frame once")
    try check(next.count <= QualityController.hardCap && next.count < (sizes["coreImage.full"] ?? 0), "and it fits: \(next.count)")
    print("   2048x1400 frame: \(sizes["coreImage.full"] ?? 0) B at q0.6, \(data.count) B after the cap, \(next.count) B learned")
    frames.stop()
  }

  static func replyFraming() throws {
    let payload = Data([0xff, 0xd8, 0xff, 0xe0, 0x0a, 0x00, 0x0a])
    let reply = Reply.binary(["sequence": 4, "binary": payload.count, "at": 12.5, "scale": 0.5], payload)
    guard let message = reply.message(id: 9), let body = message.payload else {
      throw Failed(description: "no binary message")
    }
    try check(message.line.last == 10 && message.line.dropLast().firstIndex(of: 10) == nil, "one line, one newline")
    let parsed = try JSONSerialization.jsonObject(with: message.line) as? [String: Any]
    let result = parsed?["result"] as? [String: Any]
    try check(parsed?["id"] as? Int == 9, "id is echoed")
    try check(result?["binary"] as? Int == body.count && body == payload, "header counts the exact bytes")
    try check(result?["sequence"] as? Int == 4 && result?["scale"] as? Double == 0.5, "header fields")
    guard let plain = Reply.json(["sequence": 4, "unchanged": true]).message(id: 3) else {
      throw Failed(description: "no json message")
    }
    try check(plain.payload == nil, "a JSON reply carries no bytes")
    try check(Reply.json(["bad": Double.nan]).message(id: 1) == nil, "an unencodable result is reported, not dropped")
    let params = Params(["after": NSNull(), "known": 3, "binary": true])
    try check(params.int("after") == nil && params["after"] == nil, "a JSON null is an absent parameter")
    try check(params.int("known") == 3 && params.bool("binary") == true, "typed access")
  }

  // MARK: Focus

  static func focusCache() throws {
    final class Clock: @unchecked Sendable { var now: UInt64 = 1_000_000_000 }
    let clock = Clock()
    let cache = FocusCache(clock: { clock.now })
    var probes = 0
    // The session's input path in miniature: probe Accessibility only when unverified.
    func ensureFocused() {
      if cache.isVerified { return }
      let stamp = cache.stamp
      probes += 1
      cache.verify(stamp)
    }
    // No observer: verification is trusted for 250 ms.
    ensureFocused()
    clock.now += 249_000_000
    ensureFocused()
    try check(probes == 1, "inside the polled lifetime no probe is repeated")
    clock.now += 2_000_000
    ensureFocused()
    try check(probes == 2, "the polled lifetime expires after 250 ms")
    // Observed: a run of input costs nothing until something changes.
    cache.setObserved(true)
    probes = 0
    for _ in 0..<500 {
      ensureFocused()
      clock.now += 5_000_000
    }
    try check(probes == 1, "observed steady state makes one probe, made \(probes)")
    cache.invalidate()
    try check(!cache.isVerified, "a notification invalidates at once")
    ensureFocused()
    try check(probes == 2, "and the next input probes again")
    clock.now += 5_100_000_000
    try check(!cache.isVerified, "the backstop lifetime bounds a missed notification")
    // A change between the probe and its result must not be cached as verified.
    let stamp = cache.stamp
    cache.invalidate()
    try check(!cache.verify(stamp) && !cache.isVerified, "a stale probe result is discarded")
    cache.setObserved(false)
    cache.verify(cache.stamp)
    cache.setObserved(true)
    try check(!cache.isVerified, "changing how the cache is fed resets it")
    // A waiter is woken by an invalidation rather than polling.
    let waiting = cache.stamp
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.02) { cache.invalidate() }
    let started = Date()
    try check(cache.awaitChange(from: waiting, timeout: 2), "invalidate wakes a waiter")
    try check(Date().timeIntervalSince(started) < 1, "without waiting out the timeout")
    try check(!cache.awaitChange(from: cache.stamp, timeout: 0.02), "no change times out")
  }

  static func focusObserver() async throws {
    let cache = FocusCache()
    // The run loop hands the cache back as an opaque context.
    cache.verify(cache.stamp)
    let app = AXUIElementCreateApplication(getpid())
    var created: AXObserver?
    try check(
      AXObserverCreate(getpid(), FocusObserver.callback, &created) == .success, "observer creation")
    if let created {
      FocusObserver.callback(
        created, app, kAXFocusedWindowChangedNotification as CFString,
        Unmanaged.passUnretained(cache).toOpaque())
    }
    try check(!cache.isVerified, "an Accessibility notification invalidates the cache")

    // This process has no Accessibility server, so the real registration is refused
    // and the cache must fall back to its short polled lifetime.
    let observer = FocusObserver(pid: getpid(), cache: cache)
    try check(cache.isObserved == observer.installed, "the cache knows whether it is observed")
    try check(!observer.installed, "an app without Accessibility cannot be observed")
    // Workspace activation still reaches it.
    cache.verify(cache.stamp)
    try check(cache.isVerified, "verified before activation changes")
    NSWorkspace.shared.notificationCenter.post(
      name: NSWorkspace.didActivateApplicationNotification, object: NSWorkspace.shared)
    try check(!cache.isVerified, "an app activation invalidates the cache")
    observer.stop()
    cache.verify(cache.stamp)
    NSWorkspace.shared.notificationCenter.post(
      name: NSWorkspace.didActivateApplicationNotification, object: NSWorkspace.shared)
    try check(cache.isVerified, "a stopped observer no longer listens")

    // Accessibility notifications arrive on the main run loop, which must be serviced
    // while the helper's async entry point is suspended.
    let serviced = Locked(false)
    CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue) {
      serviced.withLock { $0 = true }
    }
    CFRunLoopWakeUp(CFRunLoopGetMain())
    let ran = await eventually { serviced.withLock { $0 } }
    try check(ran, "the main run loop must deliver observer callbacks")
  }

  // MARK: Lanes

  static func lanes() async throws {
    let lanes = Lanes()
    let order = Locked<[String]>([])
    let slowStarted = Date()
    // A slow snapshot of window A.
    lanes.run("target:A") {
      try? await Task.sleep(for: .milliseconds(300))
      order.withLock { $0.append("A1") }
    }
    lanes.run("target:A") { order.withLock { $0.append("A2") } }
    // Input to window B does not wait for it.
    let fast = Locked<Double?>(nil)
    lanes.run("target:B") {
      fast.withLock { $0 = Date().timeIntervalSince(slowStarted) }
      order.withLock { $0.append("B1") }
    }
    // A window that is slow to start holds up its own input, and no other window's start.
    lanes.run("target:C") {
      try? await Task.sleep(for: .milliseconds(100))
      order.withLock { $0.append("C-attach") }
    }
    lanes.run("target:C") { order.withLock { $0.append("C1") } }
    lanes.run("target:D") { order.withLock { $0.append("D-attach") } }
    await lanes.drain()
    let result = order.withLock { $0 }
    func index(_ name: String) -> Int { result.firstIndex(of: name) ?? -1 }
    try check(result.count == 6, "every operation ran: \(result)")
    try check(index("A1") < index("A2"), "one window's work stays in order: \(result)")
    try check(index("B1") < index("A1"), "another window is not held up: \(result)")
    try check((fast.withLock { $0 } ?? 9) < 0.25, "window B ran while A was busy")
    try check(index("D-attach") < index("C-attach"), "windows start side by side: \(result)")
    try check(index("C-attach") < index("C1"), "a window's input follows its attach: \(result)")
  }

  /// A caller that was told its request timed out may already have asked again.
  static func lateRequests() async throws {
    let ran = Locked<[String]>([])
    func helper(holding gate: CounterGate) -> Helper {
      Helper(excel: { method, _ in
        ran.withLock { $0.append(method) }
        if method == "Excel.slow" { await gate.wait(after: 0, timeout: .seconds(5)) }
        return .json([:])
      })
    }
    let first = CounterGate()
    let busy = helper(holding: first)
    let soon = epochMilliseconds() + 50
    busy.dispatch(1, "Excel.slow", Params())
    busy.dispatch(2, "Excel.expired", Params(["deadline": soon]))
    busy.dispatch(3, "Excel.wanted", Params(["deadline": soon + 60_000]))
    try await Task.sleep(for: .milliseconds(80))
    first.advance(to: 1)
    let done = await eventually { ran.withLock { $0.contains("Excel.wanted") } }
    try check(done, "a request still wanted runs after the slow one")
    let order = ran.withLock { $0 }
    try check(order == ["Excel.slow", "Excel.wanted"], "an expired edit must never start: \(order)")

    // The server went away with an edit still waiting.
    ran.withLock { $0 = [] }
    let second = CounterGate()
    let abandoned = helper(holding: second)
    abandoned.dispatch(4, "Excel.slow", Params())
    abandoned.dispatch(5, "Excel.queued", Params())
    _ = await eventually { ran.withLock { !$0.isEmpty } }
    let ending = Task { await abandoned.shutdown() }
    try await Task.sleep(for: .milliseconds(50))
    second.advance(to: 1)
    await ending.value
    let left = ran.withLock { $0 }
    try check(left == ["Excel.slow"], "nothing starts once nobody is listening: \(left)")
  }

  // MARK: Keys

  @MainActor static func keyboardLayouts() throws {
    func layout(_ name: String) throws -> Data {
      let filter = [kTISPropertyInputSourceID as String: "com.apple.keylayout." + name] as CFDictionary
      guard
        let list = TISCreateInputSourceList(filter, true)?.takeRetainedValue() as? [TISInputSource],
        let source = list.first,
        let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
      else { throw Failed(description: "no \(name) layout") }
      return Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
    }
    let us = try layout("US")
    for (key, code) in keyCodes where key.count == 1 {
      let found = keyCode(for: key, layout: us, command: false)
      try check(found == code, "US \(key) is \(code), got \(String(describing: found))")
    }
    // On a French keyboard the US position of A is Q, so ⌘A would quit the app.
    let french = try layout("French")
    for (key, us) in [("a", "q"), ("q", "a"), ("z", "w"), ("w", "z")] {
      let found = keyCode(for: key, layout: french, command: true)
      try check(found == keyCodes[us], "French ⌘\(key) is on US \(us), got \(String(describing: found))")
    }
    try check(keyCode(for: "1", layout: french, command: false) == nil, "a digit needs Shift there")
    // These two read differently while Command is held.
    let mixed = try layout("DVORAK-QWERTYCMD")
    try check(keyCode(for: "c", layout: mixed, command: true) == keyCodes["c"], "⌘C stays on QWERTY")
    try check(keyCode(for: "c", layout: mixed, command: false) == keyCodes["i"], "c itself is Dvorak")
    let russian = try layout("Russian")
    try check(keyCode(for: "c", layout: russian, command: true) == keyCodes["c"], "⌘C is Latin")
  }

  // MARK: Snapshot

  /// Window > [Save, task pane web view > [group > [Note], Update], Status > [Ready], page web view > [Heading, dialog > [OK]]]
  static func makeTree(webDelay: UInt32 = 0) -> (tree: FakeTree, ids: [String: Int]) {
    var tree = FakeTree()
    var ids: [String: Int] = [:]
    ids["note"] = tree.add(
      "AXTextField", "Note", value: "draft", rect: CGRect(x: 720, y: 200, width: 200, height: 30),
      id: "note", classes: ["input"], focused: true, delay: webDelay)
    ids["wrapper"] = tree.add(
      "AXGroup", rect: CGRect(x: 700, y: 100, width: 300, height: 300), id: "root",
      classes: ["app", "ms-Fabric"], delay: webDelay, children: [ids["note"]!])
    ids["update"] = tree.add(
      "AXButton", "Update test workbook", rect: CGRect(x: 720, y: 300, width: 200, height: 40),
      id: "update", classes: ["btn", "primary", "wide", "rounded", "shadow", "x y"], delay: webDelay)
    ids["pane"] = tree.add(
      "AXWebArea", "Task pane", rect: CGRect(x: 700, y: 0, width: 300, height: 800), delay: webDelay,
      children: [ids["wrapper"]!, ids["update"]!])
    ids["save"] = tree.add("AXButton", "Save", rect: CGRect(x: 10, y: 10, width: 60, height: 24))
    ids["ready"] = tree.add("AXStaticText", "Ready", rect: CGRect(x: 10, y: 770, width: 60, height: 20))
    ids["status"] = tree.add(
      "AXGroup", "Status", rect: CGRect(x: 0, y: 760, width: 700, height: 40), children: [ids["ready"]!])
    ids["ok"] = tree.add("AXButton", "OK", rect: CGRect(x: 300, y: 400, width: 80, height: 30), delay: webDelay)
    ids["dialog"] = tree.add(
      "AXGroup", "Confirm", subrole: "AXApplicationDialog",
      rect: CGRect(x: 200, y: 300, width: 300, height: 200), delay: webDelay, children: [ids["ok"]!])
    ids["heading"] = tree.add(
      "AXHeading", "Report", rect: CGRect(x: 20, y: 60, width: 300, height: 30), delay: webDelay)
    ids["page"] = tree.add(
      "AXWebArea", "Page", rect: CGRect(x: 0, y: 40, width: 700, height: 700), delay: webDelay,
      children: [ids["heading"]!, ids["dialog"]!])
    ids["offscreen"] = tree.add("AXButton", "Hidden", rect: CGRect(x: 5_000, y: 5_000, width: 10, height: 10))
    ids["window"] = tree.add(
      "AXWindow", "Book1", subrole: "AXStandardWindow", rect: frame,
      children: [ids["save"]!, ids["pane"]!, ids["status"]!, ids["page"]!, ids["offscreen"]!])
    return (tree, ids)
  }
  static func outline(
    _ tree: FakeTree, _ root: Int, _ configure: (inout SnapshotOptions) -> Void = { _ in },
    rooted: Bool? = nil
  ) -> SnapshotOutline<Int> {
    var options = SnapshotOptions()
    configure(&options)
    return snapshotOutline(
      source: tree, root: root, title: "Book1", frame: frame, options: options,
      rooted: rooted ?? (options.scope == .window || options.scope == .focused))
  }

  static func snapshotDocumentOrder() throws {
    // Web views answer slowly, so the host tree is finished long before them.
    let (tree, ids) = makeTree(webDelay: 30_000)
    let started = Date()
    let result = outline(tree, ids["window"]!)
    let elapsed = Date().timeIntervalSince(started)
    let expected = ["window", "save", "pane", "note", "update", "status", "ready", "page", "heading", "dialog", "ok"]
    try check(result.refs == expected.map { ids[$0]! }, "refs must follow document order: \(result.refs)")
    try check(!result.truncated && result.refs.count == 11, "eleven elements")
    // 13 elements are read once each (the off-window one included); nothing is read twice.
    try check(result.axCalls == 13 && tree.counter.total == 13, "one call per element, got \(result.axCalls)")
    // Each web view has 90 ms of children. Side by side the walk takes about 150 ms;
    // one after the other it would take 240 ms.
    try check(elapsed < 0.2, "web views must be walked concurrently, took \(elapsed) s")
    let lines = result.text.split(separator: "\n").map(String.init)
    try check(lines[0].contains("11 elements in ") && lines[0].contains("(13 AX calls)"), "header reports cost: \(lines[0])")
    try check(lines[1] == "[e0] Window:StandardWindow \"Book1\" @0.500,0.500 1.000x1.000", "window line: \(lines[1])")
    try check(lines[3] == "  [e2] WebArea \"Task pane\" @0.850,0.500 0.300x1.000", "web view line: \(lines[3])")
    // The unnamed wrapper is not listed, and its child takes its place.
    try check(
      lines[4] == "    [e3] TextField#note.input \"Note\" = \"draft\" (focused) @0.820,0.269 0.200x0.037",
      "id and class print as a selector: \(lines[4])")
    try check(
      lines[5].hasPrefix("    [e4] Button#update.btn.primary.wide.rounded.+1 \"Update test workbook\""),
      "extra classes are counted and unprintable ones dropped: \(lines[5])")
    try check(!result.text.contains("Hidden"), "off-window elements are skipped")
  }

  static func snapshotScopes() throws {
    let (tree, ids) = makeTree()
    let web = outline(tree, ids["window"]!) { $0.scope = .web }
    try check(
      web.refs == ["pane", "note", "update", "page", "heading", "dialog", "ok"].map { ids[$0]! },
      "web scope lists every web view: \(web.refs)")
    try check(web.text.contains("\n[e0] WebArea \"Task pane\""), "a scope root starts at the margin")
    try check(web.text.contains("Showing scope web."), "header names the scope")
    let pane = outline(tree, ids["window"]!) { $0.scope = .taskpane }
    try check(pane.refs == ["pane", "note", "update"].map { ids[$0]! }, "task pane is the docked web view: \(pane.refs)")
    // From the page alone nothing is docked, so the page itself is shown.
    let fallback = outline(tree, ids["page"]!) { $0.scope = .taskpane }
    try check(fallback.refs.first == ids["page"]! && fallback.text.contains("No docked pane"), "task pane falls back to all web views")
    let dialog = outline(tree, ids["window"]!) { $0.scope = .dialog }
    try check(dialog.refs == [ids["dialog"]!, ids["ok"]!], "dialog scope finds a web dialog: \(dialog.refs)")
    // A subtree given by ref is printed whole.
    let subtree = outline(tree, ids["status"]!)
    try check(subtree.refs == [ids["status"]!, ids["ready"]!], "ref subtree")
    // No root at all, as when focus is in another window.
    let none: SnapshotOutline<Int> = snapshotOutline(
      source: tree, root: nil, title: "Book1", frame: frame, options: SnapshotOptions(), rooted: true,
      note: "The keyboard focus is not inside this window.", calls: 2)
    try check(none.refs.isEmpty && none.axCalls == 2 && none.text.contains("keyboard focus"), "empty focus scope")
  }

  static func snapshotFilters() throws {
    let (tree, ids) = makeTree()
    let interactive = outline(tree, ids["window"]!) { $0.interactive = true }
    try check(
      interactive.refs == ["save", "note", "update", "ok"].map { ids[$0]! },
      "interactive keeps controls only: \(interactive.refs)")
    try check(interactive.text.contains("\n[e0] Button \"Save\""), "filtered elements nest only under listed ones")
    var query = outline(tree, ids["window"]!) { $0.terms = ["#update"] }
    try check(query.refs == [ids["update"]!], "query matches a DOM id: \(query.refs)")
    query = outline(tree, ids["window"]!) { $0.terms = [".ms-fabric"] }
    try check(query.refs == [ids["wrapper"]!], "query surfaces an unnamed container by class: \(query.refs)")
    try check(query.text.contains("[e0] Group#root.app.ms-Fabric @"), "container line: \(query.text)")
    query = outline(tree, ids["window"]!) { $0.terms = ["button", "update"] }
    try check(query.refs == [ids["update"]!], "every query word must match: \(query.refs)")
    query = outline(tree, ids["window"]!) { $0.terms = ["nothing-here"] }
    try check(query.refs.isEmpty && query.text.contains("Nothing in this window matches"), "an empty result says so")

    var depth = outline(tree, ids["window"]!) { $0.depth = 1 }
    try check(depth.refs == [ids["window"]!], "depth 1 is the top line: \(depth.refs)")
    try check(depth.text.contains("[+5 children]") && depth.axCalls == 1, "collapsed children are counted, not read")
    depth = outline(tree, ids["window"]!) { $0.depth = 2 }
    try check(depth.refs == ["window", "save", "pane", "status", "page"].map { ids[$0]! }, "depth 2: \(depth.refs)")

    // A limit cuts in document order and says so.
    var wide = FakeTree()
    let cells = (0..<400).map { wide.add("AXCell", "R\($0)") }
    let table = wide.add("AXTable", "Sheet", rect: frame, children: cells)
    var limited = outline(wide, table) { $0.limit = 50 }
    try check(limited.refs.count == 50 && limited.truncated, "limit truncates: \(limited.refs.count)")
    try check(limited.refs == [table] + Array(cells.prefix(49)), "the first elements in order are kept")
    try check(limited.text.contains("Truncated at the 50-element"), "truncation is explained")
    // Over 300 children: the visible ones are asked for, and the rest are counted.
    wide.items[table].visible = Array(cells[100..<120])
    limited = outline(wide, table)
    try check(limited.refs == [table] + Array(cells[100..<120]), "visible children replace a huge list")
    try check(limited.text.contains("… 380 more children not listed"), "unlisted children are counted")
    try check(limited.axCalls == 22, "one extra call for the visible children, got \(limited.axCalls)")

    // An element that vanished mid-walk is skipped without ending the walk.
    var broken = tree
    broken.items[ids["pane"]!].gone = true
    let partial = outline(broken, ids["window"]!)
    try check(
      partial.refs == ["window", "save", "status", "ready", "page", "heading", "dialog", "ok"].map { ids[$0]! },
      "a vanished element is skipped: \(partial.refs)")
  }

  static func snapshotOptions() throws {
    var options = try SnapshotOptions(Params(["scope": "taskpane", "depth": 500, "limit": 1, "query": "Save  BTN", "interactive": true]))
    try check(options.scope == .taskpane && options.depth == 80 && options.limit == 50, "ranges are clamped")
    try check(options.terms == ["save", "btn"] && options.interactive, "query is split and lowercased")
    options = try SnapshotOptions(Params(["depth": 0, "limit": 99_999, "scope": NSNull()]))
    try check(options.depth == 1 && options.limit == 1500 && options.scope == .window, "defaults and bounds")
    for bad: [String: Any] in [
      ["scope": "everything"], ["query": String(repeating: "x", count: 101)], ["depth": "deep"],
      ["limit": 1.5], ["interactive": "yes"],
    ] {
      do {
        _ = try SnapshotOptions(Params(bad))
        throw Failed(description: "accepted \(bad)")
      } catch let failure as Failure {
        try check(failure == .invalid_command, "wrong failure for \(bad)")
      }
    }
    try check(SnapshotLine.token("a b") == nil && SnapshotLine.token("") == nil, "unprintable tokens are dropped")
    try check(SnapshotLine.token("md:w-1/2") == "md:w-1/2", "utility classes print as they are")
    var secure = SnapshotNode<Int>()
    secure.role = "AXTextField"
    secure.subrole = "AXSecureTextField"
    secure.title = "Password"
    secure.value = "hunter2"
    try check(SnapshotLine.text(secure) == "TextField:SecureTextField \"Password\" = [secure]", "secure values are never printed")
    try check(!SnapshotLine.haystack(secure).contains("hunter2"), "nor searchable")
  }

  // MARK: Meter and app info

  static func snapshotChanges() throws {
    let (tree, ids) = makeTree()
    let before = outline(tree, ids["window"]!).entries
    // Everything in the page moves, as when a ribbon opens; nothing else is different.
    var moved = tree
    moved.items[ids["heading"]!].node.rect = CGRect(x: 20, y: 160, width: 300, height: 30)
    let same = snapshotDiff(from: before, to: outline(moved, ids["window"]!).entries)
    try check(same == "(no accessibility changes)", "moving is not a change: \(same)")
    // A button appears near the top, which renumbers everything after it.
    var grown = tree
    let added = grown.add("AXButton", "Undo", rect: CGRect(x: 80, y: 10, width: 60, height: 24))
    grown.items[ids["window"]!].node.children.insert(added, at: 0)
    grown.items[ids["ready"]!].node.title = "Calculating"
    let text = snapshotDiff(from: before, to: outline(grown, ids["window"]!).entries)
    let lines = text.split(separator: "\n").map(String.init)
    try check(lines.count == 4, "one button and one changed label: \(text)")
    try check(lines[0].contains("renumbered"), "says that refs moved: \(lines[0])")
    try check(lines[1].hasPrefix("+   [e1] Button \"Undo\" @"), "new elements carry a usable ref: \(lines[1])")
    try check(lines[2].contains("StaticText \"Calculating\""), "a new label is an addition: \(lines[2])")
    try check(lines[3] == "-     StaticText \"Ready\"", "what is gone has no ref to use: \(lines[3])")
    // One of two identical buttons going away is still reported.
    let twins = outline(grown, ids["window"]!).entries
    let fewer = snapshotDiff(from: twins + [twins[1]], to: twins)
    try check(fewer.hasSuffix("-   Button \"Undo\""), "duplicates are counted: \(fewer)")
  }

  static func meter() throws {
    try check(ProcessKind.classify("com.apple.WebKit.WebContent") == .web, "WebContent is web")
    try check(ProcessKind.classify("com.apple.WebKit.GPU") == .web, "WebKit GPU is web")
    try check(ProcessKind.classify("Microsoft Excel") == .host, "the app is host")
    try check(ProcessKind.classify("Code Helper (Renderer)") == .web, "a renderer helper is web")
    try check(!processName(getpid()).isEmpty, "process names are readable")
    let meter = ProcessMeter(pid: getpid())
    try check(meter.memberCount >= 1, "the app itself is always measured")
    let started = epochMilliseconds()
    // Burn CPU so the interval is not empty.
    var sink = 0.0
    let until = Date().addingTimeInterval(0.06)
    while Date() < until { sink += sin(sink + 1) }
    let sample = meter.sample()
    try check(sample.processes >= 1 && sample.memory > 1_000_000, "memory is measured: \(sample)")
    try check(sample.cpuHost > 5, "host CPU reflects the busy interval: \(sample.cpuHost) \(sink.isFinite)")
    try check(sample.cpuWeb >= 0, "web CPU is never negative")
    let json = sample.json
    try check(
      Set(json.keys) == ["t", "cpu", "cpuHost", "cpuWeb", "memory", "processes"]
        && abs(((json["cpu"] as? NSNumber)?.doubleValue ?? -1) - sample.cpuHost - sample.cpuWeb) < 0.01,
      "sample fields: \(json)")
    for _ in 0..<(ProcessMeter.capacity + 20) { meter.sample() }
    let kept = meter.samples(since: 0, limit: 10_000)
    try check(kept.count == ProcessMeter.capacity, "the ring holds 3000 samples, has \(kept.count)")
    try check(zip(kept, kept.dropFirst()).allSatisfy { $0.t <= $1.t }, "samples are oldest first")
    try check(meter.samples(since: started).count == 1000, "a read returns at most 1000")
    try check(meter.samples(since: epochMilliseconds() + 1).isEmpty, "since filters by time")
    // Sampling on its own queue must not need the main thread.
    let live = ProcessMeter(pid: getpid())
    live.start()
    usleep(450_000)
    live.stop()
    try check(live.samples(since: 0).count >= 1, "the timer samples off the main thread")
  }

  static func appInfoLookup() throws {
    let finder = appInfo(bundleID: "com.apple.finder")
    try check(finder["installed"] as? Bool == true, "Finder is installed")
    try check((finder["path"] as? String)?.hasSuffix("Finder.app") == true, "path: \(String(describing: finder["path"]))")
    try check(finder["version"] is String && finder["build"] is String, "version and build are read")
    try check(finder["isAppStore"] as? Bool == false, "Finder is not from the App Store")
    try check(finder["runningPids"] is [Int32], "running pids are listed")
    let missing = appInfo(bundleID: "invalid.cinderdeck.no-such-app")
    try check(missing["installed"] as? Bool == false && missing["path"] is NSNull, "a missing app is reported")
    try check((missing["runningPids"] as? [Int32]) == [] && missing["isAppStore"] as? Bool == false, "with empty facts")
    try check(jsonLine(missing) != nil && jsonLine(finder) != nil, "both encode as JSON")
    try check(validBundleIdentifier("com.microsoft.Excel") == "com.microsoft.Excel", "a bundle id is accepted")
    let rejected: [Any?] = ["/Applications/Safari.app", "nodots", "a..b", "com.x;rm", 5, nil]
    for bad in rejected {
      try check(validBundleIdentifier(bad) == nil, "rejected: \(String(describing: bad))")
    }
  }

  static func workbookPlaces() throws {
    let odd = ExcelPlace(external: "'[a b.xlsx]It''s odd'!$A$1:$B$2")
    try check(odd?.book == "a b.xlsx" && odd?.sheet == "It's odd", "quoted names are unescaped")
    try check(odd?.address == "A1:B2", "the address is relative, got \(odd?.address ?? "nil")")
    try check(ExcelPlace(external: "[Book1]Sheet1!$C$3")?.sheet == "Sheet1", "an unsaved book")
    try check(ExcelPlace(external: "A1") == nil, "an address without an owner is refused")
    // Excel answers for the active sheet when the one asked for does not exist.
    try check(odd?.isIn(book: "A B.xlsx", sheet: "it's ODD") == true, "names ignore case")
    try check(odd?.isIn(book: "a b.xlsx", sheet: "Nope") == false, "another sheet is not a match")
    let expression = excelGuardedExpression(book: "a.xlsx", sheet: "It's", address: "A1:B2")
    try check(
      expression
        == "IF(ISERROR('[a.xlsx]It''s'!A1:B2),\"\(excelErrorMark)\",+'[a.xlsx]It''s'!A1:B2)", "got \(expression ?? "nil")")
    try check(
      excelGuardedExpression(
        book: String(repeating: "b", count: 120), sheet: "S", address: "A1") == nil,
      "an expression Excel would refuse is not built")
  }

  static func workbookCells() throws {
    func list(_ items: [Descriptor]) -> Descriptor {
      let list = Descriptor.list()
      for (index, item) in items.enumerated() { list.insert(item, at: index + 1) }
      return list
    }
    let one = Descriptor(double: 1)
    let two = Descriptor(double: 2)
    try check(excelRows(one, rows: 1, columns: 1).count == 1, "a scalar is one cell")
    try check(excelRows(list([one, two]), rows: 1, columns: 2).first?.count == 2, "a flat row")
    try check(excelRows(list([list([one]), list([two])]), rows: 2, columns: 1).count == 2, "a column")
    try check(excelScalar(Descriptor(boolean: true)) as? Bool == true, "booleans stay boolean")
    try check(excelScalar(nil) is NSNull, "nothing is null")
    let merged = excelMergeCells(
      values: [[excelErrorMark, 0.0, 7.0, "=text"], [excelErrorMark, "007", 1.5, 3.0]],
      formulas: [["=1/0", "", "=3+4", "=text"], ["=A1", "007", "1.5", ""]],
      text: [["#DIV/0!", "", "7", "=text"], ["####", "007", "1.50", "3"]])
    try check(merged.values[0][0] as? String == "#DIV/0!", "an error is named")
    try check(merged.values[0][1] is NSNull, "an empty cell is not zero")
    try check(merged.values[0][2] as? Double == 7, "a number keeps its value")
    try check(merged.formulas[0][3] == "'=text", "text that looks like a formula stays text")
    try check(merged.values[1][0] as? String == "#ERROR!", "a hidden error is still an error")
    try check(merged.values[1][3] as? Double == 3, "a spilled value without a formula is kept")
    let bare = excelMergeCells(
      values: [[excelBlankMark, 0.0, "'#N/A"]], formulas: [["", "", "'#N/A"]], text: nil)
    try check(bare.values[0][0] is NSNull, "a marked blank is empty")
    try check(bare.values[0][1] as? Double == 0, "a spilled zero is not a blank")
  }

  static func main() async {
    let tests: [(String, () async throws -> Void)] = [
      ("resolver: exact window id through the optional accessor", resolverWithPrivateAccessor),
      ("resolver: public frame, title and retry tiers", resolverPublicFallback),
      ("resolver: same-frame ambiguity", resolverSameFrameAmbiguity),
      ("resolver: private accessor switch", privateAccessorSwitch),
      ("pacer: tier transitions", pacerTransitions),
      ("pacer: downshift debounce and benchmark", pacerDebounceAndBenchmark),
      ("quality controller", qualityController),
      ("change ring: cursor and since", changeRingCursor),
      ("change ring: wake on next change, no leaked sleeper", changeWakeup),
      ("frames: motion, legacy, unchanged and settle", frameProfilesAndSettle),
      ("frames: settle is not a repaint", settleIsNotARepaint),
      ("frames: input without a repaint", settleWaitsForInput),
      ("frames: hard cap and encoder agreement", hardCapAndEncoders),
      ("wire: binary reply framing and params", replyFraming),
      ("focus cache: steady state, invalidation and lifetimes", focusCache),
      ("focus observer: callback, fallback and workspace", focusObserver),
      ("lanes: per-window order and independence", lanes),
      ("requests: expired and abandoned ones never start", lateRequests),
      ("keys: positions on other keyboard layouts", keyboardLayouts),
      ("snapshot: document order across concurrent web views", snapshotDocumentOrder),
      ("snapshot: scopes", snapshotScopes),
      ("snapshot: query, interactive, depth and limit", snapshotFilters),
      ("snapshot: options and line format", snapshotOptions),
      ("snapshot: what changed", snapshotChanges),
      ("meter: classification, sampling and ring", meter),
      ("app info", appInfoLookup),
      ("workbook: places, names and guarded expressions", workbookPlaces),
      ("workbook: cell shapes, errors and blanks", workbookCells),
    ]
    var failed = 0
    for (name, test) in tests {
      do {
        try await test()
        print("ok   \(name)")
      } catch {
        failed += 1
        print("FAIL \(name): \(error)")
      }
    }
    print(failed == 0 ? "\(tests.count) tests passed" : "\(failed) of \(tests.count) tests failed")
    exit(failed == 0 ? 0 : 1)
  }
}
