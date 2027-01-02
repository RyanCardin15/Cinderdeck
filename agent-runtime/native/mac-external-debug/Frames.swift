import CoreGraphics
import CoreImage
import CoreMedia
import CoreText
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit
import VideoToolbox

// Capture pacing, frame retention, JPEG encoding and repaint timing for one window.
// A window is captured at its native resolution; how often, and how a read is
// encoded, follows what the viewer and the agent are doing with it right now.

func monotonicMilliseconds() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }
/// A number that prints with at most `digits` decimals. JSONSerialization writes a
/// Double with 17 significant digits, which triples the size of a page of repaints;
/// an exact decimal prints as short as it is.
func wire(_ value: Double, digits: Int16) -> NSNumber {
  guard value.isFinite else { return 0 }
  let scaled = (abs(value) * pow(10, Double(digits))).rounded()
  guard scaled < 9e15 else { return NSNumber(value: value) }
  return NSDecimalNumber(
    mantissa: UInt64(scaled), exponent: -digits, isNegative: value < 0 && scaled > 0)
}

// MARK: Waiting

/// Suspends callers until a monotonic counter passes a value, a timeout, or close.
/// A waiter that resumes early cancels its timeout, so no sleeper outlives it.
final class CounterGate: @unchecked Sendable {
  private struct Waiter {
    let after: Int
    let continuation: CheckedContinuation<Void, Never>
    var timeout: Task<Void, Never>?
  }
  private let lock = NSLock()
  private var value = 0
  private var closed = false
  private var nextID: UInt64 = 0
  private var waiters: [UInt64: Waiter] = [:]
  private var sleepers = 0

  /// Waiters still suspended and timeout tasks still alive.
  var pending: (waiters: Int, sleepers: Int) {
    lock.lock()
    defer { lock.unlock() }
    return (waiters.count, sleepers)
  }

  func wait(after: Int, timeout: Duration) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      lock.lock()
      if value > after || closed {
        lock.unlock()
        continuation.resume()
        return
      }
      nextID += 1
      let id = nextID
      sleepers += 1
      // Created under the lock: the task cannot expire this waiter before it is stored.
      let task = Task.detached { [self] in
        try? await Task.sleep(for: timeout)
        expire(id)
      }
      waiters[id] = Waiter(after: after, continuation: continuation, timeout: task)
      lock.unlock()
    }
  }
  private func expire(_ id: UInt64) {
    lock.lock()
    sleepers -= 1
    let waiter = waiters.removeValue(forKey: id)
    lock.unlock()
    waiter?.continuation.resume()
  }
  private func release(_ ready: [Waiter]) {
    for waiter in ready {
      waiter.timeout?.cancel()
      waiter.continuation.resume()
    }
  }
  func advance(to next: Int) {
    lock.lock()
    value = max(value, next)
    let ids = waiters.filter { $0.value.after < value }.map(\.key)
    let ready = ids.compactMap { waiters.removeValue(forKey: $0) }
    lock.unlock()
    release(ready)
  }
  /// Resumes every waiter without moving the counter.
  func wakeAll(closing: Bool = false) {
    lock.lock()
    if closing { closed = true }
    let ready = Array(waiters.values)
    waiters.removeAll()
    lock.unlock()
    release(ready)
  }
}

// MARK: Repaint timeline

/// One repaint: when it was presented and which normalized rectangles changed.
struct RepaintChange {
  var t: Double
  var area: Double
  /// x, y, width, height per rectangle, each normalized to the frame.
  var rects: [Double]

  var rectCount: Int { rects.count / 4 }
  /// Rectangles are rounded well below a pixel, which keeps a page of repaints small.
  var json: [String: Any] {
    [
      "t": wire(t, digits: 3), "area": wire(area, digits: 6),
      "rects": stride(from: 0, to: rects.count - 3, by: 4).map { start in
        rects[start..<start + 4].map { wire($0, digits: 5) }
      },
    ]
  }
  init(t: Double, area: Double, rects: [Double]) {
    self.t = t
    self.area = area
    self.rects = rects
  }
  /// Built on the capture queue, outside any lock.
  init(t: Double, dirty: [CGRect], width: Double, height: Double) {
    self.t = t
    guard !dirty.isEmpty, width > 0, height > 0 else {
      area = 1
      rects = [0, 0, 1, 1]
      return
    }
    area = min(1, dirty.reduce(0) { $0 + Double($1.width * $1.height) } / (width * height))
    var flat: [Double] = []
    flat.reserveCapacity(dirty.count * 4)
    for rect in dirty {
      flat.append(Double(rect.minX) / width)
      flat.append(Double(rect.minY) / height)
      flat.append(Double(rect.width) / width)
      flat.append(Double(rect.height) / height)
    }
    rects = flat
  }
}

/// Fixed-capacity ring of repaints addressed by a cursor that never goes backwards,
/// so a reader can resume exactly where it stopped, or filter by time as before.
struct ChangeRing {
  let capacity: Int
  private var slots: [RepaintChange?]
  /// Changes ever appended; also the cursor of the next one.
  private(set) var total = 0
  private var floor = 0

  init(capacity: Int = 4096) {
    self.capacity = capacity
    slots = Array(repeating: nil, count: capacity)
  }
  var oldest: Int { max(floor, total - capacity) }

  mutating func append(_ change: RepaintChange) {
    slots[total % capacity] = change
    total += 1
  }
  /// Forgets retained changes; cursors stay valid and simply find nothing older.
  mutating func clear() {
    floor = total
    for index in slots.indices { slots[index] = nil }
  }
  /// Changes at or after `cursor`. A cursor older than the ring starts at the oldest kept.
  func read(next cursor: Int, limit: Int = 1000, rectLimit: Int = 4000) -> (
    changes: [RepaintChange], next: Int
  ) {
    page(from: min(total, max(oldest, cursor)), since: -.infinity, limit: limit, rectLimit: rectLimit)
  }
  /// Changes presented after `since` (epoch ms), oldest first.
  func read(since: Double, limit: Int = 1000, rectLimit: Int = 4000) -> (
    changes: [RepaintChange], next: Int
  ) {
    page(from: oldest, since: since, limit: limit, rectLimit: rectLimit)
  }
  /// One page is bounded both in changes and in rectangles, so a reply always fits
  /// the transport; `next` is where the following page starts.
  private func page(from start: Int, since: Double, limit: Int, rectLimit: Int) -> (
    changes: [RepaintChange], next: Int
  ) {
    var found: [RepaintChange] = []
    var rects = 0
    var index = start
    while index < total, found.count < limit {
      if let change = slots[index % capacity], change.t > since {
        if !found.isEmpty, rects + change.rectCount > rectLimit { break }
        found.append(change)
        rects += change.rectCount
      }
      index += 1
    }
    return (found, index)
  }
}

// MARK: Pacing

enum EncodeProfile: Int, CaseIterable, Sendable {
  /// Half resolution while content is moving.
  case motion
  case full
  var scale: Double { self == .motion ? 0.5 : 1 }
  /// Target JPEG size the quality controller steers toward.
  var budget: Int { self == .motion ? 120_000 : 250_000 }
  var name: String { self == .motion ? "motion" : "full" }
}

enum CaptureTier: Int, Comparable, CaseIterable, Sendable {
  /// No stream at all; rebuilt on the next read or input.
  case parked
  /// Nobody is reading.
  case idle
  /// A viewer is reading; nothing is being driven.
  case watch
  /// Input stopped a moment ago.
  case follow
  /// Input or an interactive viewer right now.
  case burst
  /// Repaint timing: fastest capture, frames recorded rather than encoded.
  case benchmark

  static func < (left: CaptureTier, right: CaptureTier) -> Bool { left.rawValue < right.rawValue }
  var framesPerSecond: Int32 {
    switch self {
    case .parked: 0
    case .idle: 2
    case .watch: 10
    case .follow: 15
    case .burst: 30
    case .benchmark: 60
    }
  }
  var queueDepth: Int {
    switch self {
    case .burst, .benchmark: 5
    case .follow: 4
    default: 3
    }
  }
  var profile: EncodeProfile { self == .burst || self == .follow ? .motion : .full }
}

/// Chooses the capture tier from recent activity. Raising is immediate so the first
/// repaint after input is not missed; lowering waits out a gap so the stream is not
/// reconfigured back and forth around a threshold.
struct Pacer {
  static let burstHold = 600.0
  static let followHold = 2_000.0
  static let watchHold = 4_000.0
  static let parkAfter = 60_000.0
  static let downshiftGap = 400.0

  private(set) var tier = CaptureTier.watch
  private var benchmarking = false
  private var paused = false
  private var lastInput = -Double.infinity
  private var lastRead: Double
  private var lastDownshift = -Double.infinity

  /// Times are monotonic milliseconds.
  init(now: Double) { lastRead = now }

  var isPaused: Bool { paused }

  /// The tier current activity calls for, before debouncing.
  func target(at now: Double) -> CaptureTier {
    if benchmarking { return .benchmark }
    if paused { return .parked }
    let sinceInput = now - lastInput
    let sinceRead = now - lastRead
    if sinceInput < Self.burstHold { return .burst }
    if sinceInput < Self.followHold { return .follow }
    if sinceRead < Self.watchHold { return .watch }
    // Input without reads still counts as use: restarting a stream per action costs more.
    return min(sinceInput, sinceRead) < Self.parkAfter ? .idle : .parked
  }
  @discardableResult mutating func setPaused(_ value: Bool, at now: Double) -> CaptureTier {
    paused = value
    if !value { lastRead = now }
    tier = target(at: now)
    lastDownshift = now
    return tier
  }
  @discardableResult mutating func input(at now: Double) -> CaptureTier {
    lastInput = now
    return settle(at: now)
  }
  @discardableResult mutating func read(at now: Double, interactive: Bool) -> CaptureTier {
    lastRead = now
    if interactive { lastInput = now }
    return settle(at: now)
  }
  @discardableResult mutating func benchmark(_ enabled: Bool, at now: Double) -> CaptureTier {
    benchmarking = enabled
    // Leaving a benchmark is an explicit request, not drift to debounce.
    if !enabled, tier == .benchmark {
      tier = target(at: now)
      lastDownshift = now
    }
    return settle(at: now)
  }
  @discardableResult mutating func tick(at now: Double) -> CaptureTier { settle(at: now) }

  private mutating func settle(at now: Double) -> CaptureTier {
    let wanted = target(at: now)
    if wanted > tier {
      tier = wanted
    } else if wanted < tier, now - lastDownshift >= Self.downshiftGap {
      tier = wanted
      lastDownshift = now
    }
    return tier
  }
}

/// Learns the JPEG quality that lands a window's frames near its byte budget, so a
/// frame is normally encoded exactly once.
struct QualityController {
  static let initial = 0.6
  static let floor = 0.2
  static let ceiling = 0.8
  static let step = 0.04
  /// Largest frame the transport accepts; only a frame above it is encoded again.
  static let hardCap = 520_000

  let budget: Int
  private(set) var quality = QualityController.initial

  init(budget: Int) { self.budget = budget }

  mutating func observe(bytes: Int) {
    guard bytes > 0 else { return }
    if bytes > budget {
      quality = max(Self.floor, quality * (Double(budget) / Double(bytes)).squareRoot())
    } else if Double(bytes) < 0.6 * Double(budget) {
      quality = min(Self.ceiling, quality + Self.step)
    }
  }
}

// MARK: Encoding

/// Single-pass JPEG encoders. `--bench-encode` measures both; `shipped` is the one
/// that measured faster at both scales (about 3 ms against 8.5 ms for a full
/// 2048x1400 frame, and 1.4 ms against 8 ms at half scale, on Apple silicon). The
/// other is kept as the fallback if an encode fails.
enum JPEGEncoder: String, CaseIterable, Sendable {
  /// Core Image renders and scales on the GPU, then compresses.
  case coreImage
  /// VideoToolbox wraps the pixel buffer; Image I/O scales and compresses.
  case imageIO

  static let shipped = JPEGEncoder.coreImage

  private static let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
  // Capture is already sRGB, so no working-space conversion is wanted.
  private static let context = CIContext(options: [
    .cacheIntermediates: false, .workingColorSpace: NSNull(),
  ])

  func encode(_ buffer: CVPixelBuffer, scale: Double, quality: Double) -> Data? {
    switch self {
    case .coreImage:
      var image = CIImage(cvPixelBuffer: buffer)
      if scale < 1 { image = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale)) }
      return Self.context.jpegRepresentation(
        of: image, colorSpace: Self.colorSpace,
        options: [
          CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String):
            quality
        ])
    case .imageIO:
      var created: CGImage?
      guard VTCreateCGImageFromCVPixelBuffer(buffer, options: nil, imageOut: &created) == noErr,
        let image = created, let data = CFDataCreateMutable(nil, 0),
        let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil)
      else { return nil }
      var properties: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
      if scale < 1 {
        properties[kCGImageDestinationImageMaxPixelSize] = max(
          1, Int((Double(max(image.width, image.height)) * scale).rounded()))
      }
      CGImageDestinationAddImage(destination, image, properties as CFDictionary)
      return CGImageDestinationFinalize(destination) ? data as Data : nil
    }
  }

  /// Encodes with the shipped encoder, then the other one.
  static func encode(_ buffer: CVPixelBuffer, scale: Double, quality: Double) -> Data? {
    if let data = shipped.encode(buffer, scale: scale, quality: quality), !data.isEmpty { return data }
    for other in allCases where other != shipped {
      if let data = other.encode(buffer, scale: scale, quality: quality), !data.isEmpty {
        return data
      }
    }
    return nil
  }
  /// Pays the one-time GPU pipeline setup before the first real frame needs it.
  static func prewarm() {
    guard let buffer = EncodeBenchmark.syntheticBuffer(width: 256, height: 256) else { return }
    for profile in EncodeProfile.allCases {
      _ = shipped.encode(buffer, scale: profile.scale, quality: QualityController.initial)
    }
  }
}

// MARK: Frames

/// What a frame read returns: nothing new, nothing captured yet, or a JPEG.
enum FrameRead {
  case unchanged(sequence: Int, at: Double)
  case unavailable(sequence: Int, at: Double)
  case image(sequence: Int, at: Double, scale: Double, data: Data)
}

final class Frames: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
  static let settleDelay = Duration.milliseconds(150)
  /// How long after input a newer sequence has to mean a repaint: a little more than the
  /// wait a read uses to see what its input did.
  static let inputQuiet = 700.0

  let targetID: String
  /// Wakes frame reads waiting for a newer sequence.
  let gate = CounterGate()
  /// Wakes timeline reads waiting for the next repaint.
  let changeGate = CounterGate()
  /// Called outside the lock whenever the capture tier changes.
  var onTier: (@Sendable () -> Void)?
  /// Called when the stream in use ends without being asked to.
  var onLost: (@Sendable (ObjectIdentifier, NSError) -> Void)?

  private let lock = NSLock()
  // The latest complete frame stays a pixel buffer until someone reads it, so an
  // unwatched window costs no JPEG encoding and an unchanged one is encoded once.
  private var pixel: CVPixelBuffer?
  private var capturedAt = 0.0
  private var sequence = 0
  /// Sequence created by a settle bump: the same pixels, always encoded at full scale.
  private var settled = 0
  private var settleTask: Task<Void, Never>?
  /// The latest input, and the newest frame there was at that time.
  private var input = (at: -Double.infinity, sequence: 0)
  private var cache: [EncodeProfile: (sequence: Int, scale: Double, data: Data)] = [:]
  private var encodes = 0
  private var skippedUnchanged = 0
  private var lastEncodeMs = 0.0
  private var lastBytes = 0
  private var quality: [EncodeProfile: QualityController] = [
    .motion: QualityController(budget: EncodeProfile.motion.budget),
    .full: QualityController(budget: EncodeProfile.full.budget),
  ]
  private var pacer = Pacer(now: monotonicMilliseconds())
  private var stopped = false
  private var active: ObjectIdentifier?
  // Benchmark mode keeps when and where each repaint happened, without encoding pixels.
  private var recording = false
  private var ring = ChangeRing()

  init(targetID: String) {
    self.targetID = targetID
    super.init()
  }

  // MARK: Pacing

  var tier: CaptureTier {
    lock.lock()
    defer { lock.unlock() }
    return pacer.tier
  }
  private func pace(_ change: (inout Pacer, Double) -> CaptureTier) {
    let now = monotonicMilliseconds()
    lock.lock()
    let before = pacer.tier
    let changed = change(&pacer, now) != before
    lock.unlock()
    if changed { onTier?() }
  }
  /// Never blocks: input raises the tier and returns; the stream follows on its own.
  func noteInput() {
    lock.lock()
    input = (monotonicMilliseconds(), sequence)
    lock.unlock()
    pace { $0.input(at: $1) }
  }
  func noteRead(interactive: Bool) { pace { $0.read(at: $1, interactive: interactive) } }
  func setPaused(_ paused: Bool) { pace { $0.setPaused(paused, at: $1) } }
  func tick() { pace { $0.tick(at: $1) } }
  var statsJson: [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    return [
      "fps": Int(pacer.tier.framesPerSecond),
      "paused": pacer.isPaused || pacer.tier == .parked,
      "idle": pacer.tier == .idle || pacer.tier == .parked,
      "skippedUnchanged": skippedUnchanged,
      "lastEncodeMs": wire(lastEncodeMs, digits: 2),
      "lastBytes": lastBytes,
    ]
  }
  func benchmark(_ enabled: Bool) {
    lock.lock()
    recording = enabled
    ring.clear()
    lock.unlock()
    // A reader parked on the old recording must not wait out its timeout.
    changeGate.wakeAll()
    pace { $0.benchmark(enabled, at: $1) }
  }

  // MARK: Stream ownership

  var isStopped: Bool {
    lock.lock()
    defer { lock.unlock() }
    return stopped
  }
  var currentSequence: Int {
    lock.lock()
    defer { lock.unlock() }
    return sequence
  }
  /// JPEG encodes performed so far; one per served frame unless a frame exceeded the cap.
  var encodeCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return encodes
  }
  /// The stream whose frames and failure count from now on.
  func adopt(_ stream: ObjectIdentifier) {
    lock.lock()
    active = stream
    lock.unlock()
  }
  /// A deliberate stop (parking), not a disconnect. The window-sized surface is
  /// released, but the last picture is kept as a JPEG: a window that produces no
  /// frame after the stream is rebuilt, such as a minimized one, still has an image.
  func retire(_ stream: ObjectIdentifier?) {
    lock.lock()
    if stream == nil || active == stream { active = nil }
    let buffer = pixel
    let current = sequence
    let kept = cache[.full]?.sequence == current
    let learned = quality[.full]?.quality ?? QualityController.initial
    pixel = nil
    cache[.motion] = nil
    settleTask?.cancel()
    settleTask = nil
    lock.unlock()
    guard !kept, let buffer,
      let data = JPEGEncoder.encode(buffer, scale: 1, quality: learned),
      data.count <= QualityController.hardCap
    else { return }
    lock.lock()
    if !stopped, sequence == current { cache[.full] = (current, 1, data) }
    lock.unlock()
  }
  /// Ends this target for good and releases every waiter. Returns false if already ended.
  @discardableResult func stop() -> Bool {
    lock.lock()
    let first = !stopped
    stopped = true
    active = nil
    pixel = nil
    cache.removeAll()
    settleTask?.cancel()
    settleTask = nil
    lock.unlock()
    gate.wakeAll(closing: true)
    changeGate.wakeAll(closing: true)
    return first
  }
  /// The window or its stream went away on its own: stop and tell the server once.
  func fail(code: Int, domain: String) {
    guard stop() else { return }
    emit([
      "method": "Native.disconnected",
      "params": ["targetId": targetID, "code": code, "domain": domain],
    ])
  }
  func stream(_ stream: SCStream, didStopWithError error: Error) {
    lock.lock()
    let current = active == ObjectIdentifier(stream)
    lock.unlock()
    // A parked or replaced stream stopping is expected.
    guard current else { return }
    onLost?(ObjectIdentifier(stream), error as NSError)
  }

  // MARK: Capture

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
    // Presentation time is host (mach) time; convert its age to wall-clock epoch.
    let presented = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let age =
      presented.isValid
      ? max(0, CMTimeGetSeconds(CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), presented)))
      : 0
    let at = epochMilliseconds() - age * 1000
    lock.lock()
    let wanted = recording && active == ObjectIdentifier(stream)
    lock.unlock()
    var change: RepaintChange?
    if wanted {
      let dirty = (attachments.first?[.dirtyRects] as? [NSDictionary] ?? []).prefix(32).compactMap {
        CGRect(dictionaryRepresentation: $0 as CFDictionary)
      }
      change = RepaintChange(
        t: at, dirty: dirty, width: Double(CVPixelBufferGetWidth(buffer)),
        height: Double(CVPixelBufferGetHeight(buffer)))
    }
    ingest(buffer, at: at, change: change, from: ObjectIdentifier(stream))
  }

  /// Retains a captured frame and wakes readers. `source` nil accepts any origin.
  func ingest(
    _ buffer: CVPixelBuffer, at: Double, change: RepaintChange? = nil, from source: ObjectIdentifier? = nil
  ) {
    lock.lock()
    // A late frame from a parked stream must not resurrect its pixels.
    guard !stopped, source == nil || source == active else {
      lock.unlock()
      return
    }
    pixel = buffer
    capturedAt = at
    sequence += 1
    settleTask?.cancel()
    settleTask = nil
    var cursor: Int?
    if recording, let change {
      ring.append(change)
      cursor = ring.total
    }
    let current = sequence
    lock.unlock()
    gate.advance(to: current)
    if let cursor { changeGate.advance(to: cursor) }
  }

  func wait(after: Int, timeout: Duration) async { await gate.wait(after: after, timeout: timeout) }

  // MARK: Reading

  /// Encodes on the caller's thread: a large frame must not delay input or AX.
  /// Only a `binary` reader is told a frame's scale, so only it is given motion frames.
  func read(known: Int?, binary: Bool) -> FrameRead {
    lock.lock()
    let current = sequence
    let buffer = pixel
    let at = capturedAt
    let profile: EncodeProfile =
      binary && current != settled && pacer.tier.profile == .motion ? .motion : .full
    let cached = cache[profile]
    let kept = cache[.full]
    var learned = quality[profile]?.quality ?? QualityController.initial
    lock.unlock()
    if let known, known == current, current > 0 {
      lock.lock()
      skippedUnchanged += 1
      lock.unlock()
      return .unchanged(sequence: current, at: at)
    }
    if let cached, cached.sequence == current {
      return .image(sequence: current, at: at, scale: cached.scale, data: cached.data)
    }
    guard let buffer else {
      // Parked: the pixels are gone, but their full-scale encoding was kept.
      if let kept, kept.sequence == current {
        return .image(sequence: current, at: at, scale: kept.scale, data: kept.data)
      }
      return .unavailable(sequence: current, at: at)
    }
    var scale = profile.scale
    var encoded: Data?
    let encodeStart = monotonicMilliseconds()
    for _ in 0..<4 {
      guard
        let data = JPEGEncoder.encode(buffer, scale: scale, quality: learned)
      else { break }
      lock.lock()
      encodes += 1
      quality[profile]?.observe(bytes: data.count)
      let next = quality[profile]?.quality ?? learned
      lock.unlock()
      if data.count <= QualityController.hardCap {
        encoded = data
        break
      }
      // Already at the quality floor: give up resolution rather than the frame.
      if next >= learned { scale *= 0.5 }
      learned = next
    }
    guard let encoded else { return .unavailable(sequence: current, at: at) }
    let encodeElapsed = max(0, monotonicMilliseconds() - encodeStart)
    lock.lock()
    lastEncodeMs = encodeElapsed
    lastBytes = encoded.count
    if (cache[profile]?.sequence ?? -1) < current { cache[profile] = (current, scale, encoded) }
    if profile == .motion, !stopped, sequence == current { scheduleSettle(after: current) }
    lock.unlock()
    return .image(sequence: current, at: at, scale: scale, data: encoded)
  }

  /// After a motion frame is served and nothing newer arrives, offer the same pixels
  /// once more at full resolution. Call with the lock held.
  private func scheduleSettle(after served: Int, delay: Duration = Frames.settleDelay) {
    settleTask?.cancel()
    settleTask = Task.detached(priority: .utility) { [weak self] in
      try? await Task.sleep(for: delay)
      guard !Task.isCancelled else { return }
      self?.settle(served)
    }
  }
  private func settle(_ served: Int) {
    lock.lock()
    guard !stopped, sequence == served, pixel != nil else {
      lock.unlock()
      return
    }
    // Input has not led to a repaint yet. The same pixels under a newer sequence would be
    // taken for its result, so they wait until nobody is looking for one.
    let quiet = input.at + Self.inputQuiet - monotonicMilliseconds()
    if input.sequence == served, quiet > 0 {
      scheduleSettle(after: served, delay: .milliseconds(Int(quiet.rounded(.up))))
      lock.unlock()
      return
    }
    sequence += 1
    settled = sequence
    settleTask = nil
    // Not a repaint: the benchmark timeline is untouched.
    if let full = cache[.full], full.sequence == served { cache[.full] = (sequence, full.scale, full.data) }
    let current = sequence
    lock.unlock()
    gate.advance(to: current)
  }

  // MARK: Timeline

  /// Repaints after a cursor when one is given, otherwise after a timestamp.
  func changes(since: Double, next cursor: Int?) -> (changes: [RepaintChange], next: Int) {
    lock.lock()
    defer { lock.unlock() }
    if let cursor { return ring.read(next: cursor) }
    return ring.read(since: since)
  }
}

// MARK: Stream

/// Runs work that may never return and stops waiting for it at the limit. False if it was
/// still running by then; it is left to finish on its own.
@discardableResult
func finishes(within limit: Duration, _ work: @escaping @Sendable () async -> Void) async -> Bool {
  let done = Locked(false)
  let gate = CounterGate()
  Task.detached {
    await work()
    done.withLock { $0 = true }
    gate.advance(to: 1)
  }
  await gate.wait(after: 0, timeout: limit)
  return done.withLock { $0 }
}

/// Owns the ScreenCaptureKit stream for one window and keeps it matching the
/// pacer's tier and the window's size. Requests never queue behind each other:
/// one loop converges on whatever is wanted when it next looks.
actor Capture {
  struct Geometry: Equatable {
    var size: CGSize
    /// Pixels per point of the display under the window.
    var displayScale: Double?
  }
  private struct Shape: Equatable {
    var framesPerSecond: Int32
    var queueDepth: Int
    var geometry: Geometry
  }

  private let pid: pid_t
  private let windowID: CGWindowID
  private let frames: Frames
  private let sampleQueue = DispatchQueue(
    label: "deckhand.external.frames", qos: .userInitiated, autoreleaseFrequency: .workItem)
  private var filter: SCContentFilter?
  private var stream: SCStream?
  private var geometry: Geometry?
  private var applied: Shape?
  private var pump: Task<Void, Never>?
  private var failure: Failure?
  private var checkedAt = -Double.infinity
  private var lostAt = -Double.infinity
  private var closed = false

  init(pid: pid_t, windowID: CGWindowID, frames: Frames) {
    self.pid = pid
    self.windowID = windowID
    self.frames = frames
  }

  func start() async throws {
    try measure()
    try await converge()
  }
  /// Fire-and-forget: follow the pacer without making input or the timer wait.
  nonisolated func sync() { Task { await self.kick() } }
  /// Waits until the stream matches what is wanted, as a benchmark needs before timing.
  func converge() async throws {
    kick()
    guard await settled(within: .seconds(5)) else {
      throw Refusal(.timeout, "macOS did not start or stop capturing this window in time.")
    }
    if let failure { throw failure }
  }
  /// Waits for the loop, but not for ever: a ScreenCaptureKit call can fail to return.
  private func settled(within limit: Duration) async -> Bool {
    guard let pump else { return true }
    return await finishes(within: limit) { await pump.value }
  }
  /// Per frame read. Returns true when the read had to wait for a rebuilt stream.
  func ensure() async throws -> Bool {
    guard !closed else { throw Failure.target_missing }
    let now = monotonicMilliseconds()
    let running = stream != nil
    // The window's size is re-read a few times a second, not on every frame.
    if running, failure == nil, now - checkedAt < 250 { return false }
    checkedAt = now
    do {
      try measure()
    } catch {
      // It closed while parked, with no stream left to report that.
      if !running { frames.fail(code: 0, domain: "deckhand.external.window") }
      throw error
    }
    let waits = !running || applied?.geometry != geometry
    kick()
    if waits {
      await pump?.value
      if let failure { throw failure }
    }
    return !running
  }
  func shutdown() async {
    closed = true
    // A start that outlasts this is taken down by the loop once it returns.
    if await settled(within: .seconds(2)) { await halt() }
  }
  /// The stream ended by itself. Sleep, a display change or a restart of the capture service
  /// does that to windows that are still there, so start once more before giving up.
  func lost(_ id: ObjectIdentifier, _ error: NSError) async {
    await pump?.value
    guard !closed, let stream, ObjectIdentifier(stream) == id else { return }
    self.stream = nil
    applied = nil
    filter = nil
    frames.retire(id)
    let now = monotonicMilliseconds()
    let recent = now - lostAt < 10_000
    lostAt = now
    // The user's own "Stop sharing" is an answer, not an accident.
    if error.code != SCStreamError.Code.userStopped.rawValue, !recent {
      try? await Task.sleep(for: .seconds(1))
      if (try? measure()) != nil {
        kick()
        await pump?.value
        if failure == nil { return }
      }
    }
    if !closed { frames.fail(code: error.code, domain: error.domain) }
  }

  private func measure() throws {
    let info = try windowInfo(pid: pid, windowID: windowID)
    geometry = Geometry(size: info.frame.size, displayScale: displayScale(at: info.frame))
  }
  private func wanted() -> Shape? {
    let tier = frames.tier
    guard let geometry, tier != .parked else { return nil }
    return Shape(
      framesPerSecond: tier.framesPerSecond, queueDepth: tier.queueDepth, geometry: geometry)
  }
  private func kick() {
    guard pump == nil, !closed else { return }
    pump = Task { await self.run() }
  }
  private func run() async {
    while !closed, !frames.isStopped {
      let next = wanted()
      if next == applied { break }
      do {
        if let next { try await bring(to: next) } else { await halt() }
        failure = nil
      } catch {
        failure = (error as? Failure) ?? .unavailable
        break
      }
    }
    if closed { await halt() }
    pump = nil
  }
  private func bring(to shape: Shape) async throws {
    guard let stream else {
      try await launch(shape)
      applied = shape
      return
    }
    if let previous = applied, previous.geometry.displayScale != shape.geometry.displayScale {
      // The window moved to a display of another density; its filter's scale is stale.
      try await discover()
      if let filter { try await stream.updateContentFilter(filter) }
    }
    try await stream.updateConfiguration(configuration(shape))
    applied = shape
  }
  private func launch(_ shape: Shape) async throws {
    if filter == nil { try await discover() }
    do {
      try await begin(shape)
    } catch {
      // A filter kept across parking can outlive its window state; enumerate once more.
      try await discover()
      try await begin(shape)
    }
  }
  private func begin(_ shape: Shape) async throws {
    guard let filter else { throw Failure.target_missing }
    let stream = SCStream(filter: filter, configuration: configuration(shape), delegate: frames)
    try stream.addStreamOutput(frames, type: .screen, sampleHandlerQueue: sampleQueue)
    frames.adopt(ObjectIdentifier(stream))
    do {
      try await stream.startCapture()
    } catch {
      frames.retire(ObjectIdentifier(stream))
      throw error
    }
    self.stream = stream
  }
  private func halt() async {
    applied = nil
    guard let stream else { return }
    self.stream = nil
    frames.retire(ObjectIdentifier(stream))
    await finishes(within: .seconds(2)) { try? await stream.stopCapture() }
  }
  private func discover() async throws {
    guard
      let window = try await windows().first(where: {
        $0.windowID == windowID && $0.owningApplication?.processID == pid
      })
    else { throw Failure.target_missing }
    filter = SCContentFilter(desktopIndependentWindow: window)
  }
  private func configuration(_ shape: Shape) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    let size = shape.geometry.size
    // Capture at the window's own density: a 1x display is not upsampled to 2x.
    let reported = Double(filter?.pointPixelScale ?? 0)
    let native =
      reported.isFinite && reported >= 1 ? reported : shape.geometry.displayScale ?? 2
    let width = Double(size.width)
    let height = Double(size.height)
    let scale = min(native, 2048 / max(1, width), 1600 / max(1, height))
    config.width = max(1, Int(width * scale))
    config.height = max(1, Int(height * scale))
    config.minimumFrameInterval = CMTime(value: 1, timescale: shape.framesPerSecond)
    config.queueDepth = shape.queueDepth
    // Delivered as the encoder consumes it: no format or color conversion per frame.
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.colorSpaceName = CGColorSpace.sRGB
    config.showsCursor = false
    config.capturesAudio = false
    config.ignoreShadowsSingleWindow = true
    config.scalesToFit = true
    return config
  }
}

// MARK: Encoder benchmark

/// `--bench-encode`: times both encoders on a synthetic spreadsheet-like frame.
enum EncodeBenchmark {
  /// A BGRA buffer with gridlines, text and a photograph-like pane, IOSurface-backed
  /// like the frames ScreenCaptureKit delivers. Any size is valid; small ones simply
  /// hold less of the layout.
  static func syntheticBuffer(width: Int = 2048, height: Int = 1400, seed: UInt64 = 1) -> CVPixelBuffer? {
    var created: CVPixelBuffer?
    let attributes: [CFString: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any],
      kCVPixelBufferMetalCompatibilityKey: true,
      kCVPixelBufferCGImageCompatibilityKey: true,
      kCVPixelBufferCGBitmapContextCompatibilityKey: true,
    ]
    guard
      CVPixelBufferCreate(
        nil, width, height, kCVPixelFormatType_32BGRA, attributes as CFDictionary, &created)
        == kCVReturnSuccess, let buffer = created,
      let space = CGColorSpace(name: CGColorSpace.sRGB)
    else { return nil }
    CVBufferSetAttachment(buffer, kCVImageBufferCGColorSpaceKey, space, .shouldPropagate)
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let base = CVPixelBufferGetBaseAddress(buffer),
      let context = CGContext(
        data: base, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: space,
        bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    else { return nil }
    var state = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
    func random() -> UInt32 {
      state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
      return UInt32(truncatingIfNeeded: state >> 33)
    }
    let w = CGFloat(width)
    let h = CGFloat(height)
    context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: w, height: h))
    // Ribbon.
    context.setFillColor(CGColor(red: 0.09, green: 0.44, blue: 0.27, alpha: 1))
    context.fill(CGRect(x: 0, y: h - 90, width: w, height: 90))
    context.setFillColor(CGColor(red: 0.95, green: 0.95, blue: 0.95, alpha: 1))
    context.fill(CGRect(x: 0, y: h - 260, width: w, height: 170))
    for index in 0..<28 {
      let shade = CGFloat(random() % 100) / 100
      context.setFillColor(CGColor(red: 0.2 + shade * 0.5, green: 0.45, blue: 0.75 - shade * 0.4, alpha: 1))
      context.fill(CGRect(x: 24 + CGFloat(index) * 58, y: h - 230, width: 40, height: 40))
    }
    // Grid with numbers, the sharp-edged content that dominates a worksheet.
    let paneX = w - 640
    context.setStrokeColor(CGColor(red: 0.83, green: 0.83, blue: 0.83, alpha: 1))
    context.setLineWidth(2)
    var y: CGFloat = 0
    while y < h - 260 {
      context.move(to: CGPoint(x: 0, y: y))
      context.addLine(to: CGPoint(x: paneX, y: y))
      y += 40
    }
    var x: CGFloat = 0
    while x < paneX {
      context.move(to: CGPoint(x: x, y: 0))
      context.addLine(to: CGPoint(x: x, y: h - 260))
      x += 128
    }
    context.strokePath()
    let font = CTFontCreateWithName("Helvetica" as CFString, 24, nil)
    let ink = CGColor(red: 0.1, green: 0.1, blue: 0.1, alpha: 1)
    func draw(_ string: String, _ point: CGPoint) {
      let line = CTLineCreateWithAttributedString(
        CFAttributedStringCreate(
          nil, string as CFString,
          [kCTFontAttributeName: font, kCTForegroundColorAttributeName: ink] as CFDictionary))
      context.textPosition = point
      CTLineDraw(line, context)
    }
    y = 8
    while y < h - 270 {
      x = 8
      while x < paneX - 100 {
        draw(String(format: "%d.%02d", random() % 90_000, random() % 100), CGPoint(x: x, y: y))
        x += 128
      }
      y += 40
    }
    // Task pane: text over a soft gradient, plus a photograph-like block.
    for row in 0..<max(0, Int(h - 260)) {
      let shade = 0.93 + 0.05 * CGFloat(row) / (h - 260)
      context.setFillColor(CGColor(red: shade, green: shade, blue: shade + 0.01, alpha: 1))
      context.fill(CGRect(x: paneX, y: CGFloat(row), width: 640, height: 1))
    }
    for line in 0..<18 {
      draw("Validate range and update workbook \(line)", CGPoint(x: paneX + 24, y: h - 320 - CGFloat(line) * 36))
    }
    // Smooth color with fine grain, as a photo or chart has; pure noise would not compress.
    let pixels = base.assumingMemoryBound(to: UInt8.self)
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    for row in max(0, height - 420)..<max(0, height - 60) {
      for column in max(0, width - 600)..<max(0, width - 40) {
        let grain = Double(random() % 17) - 8
        let u = Double(column) / 97
        let v = Double(row) / 61
        let offset = row * stride + column * 4
        pixels[offset] = UInt8(max(0, min(255, 128 + 90 * sin(u) + grain)))
        pixels[offset + 1] = UInt8(max(0, min(255, 128 + 90 * cos(v) + grain)))
        pixels[offset + 2] = UInt8(max(0, min(255, 128 + 90 * sin(u + v) + grain)))
        pixels[offset + 3] = 255
      }
    }
    return buffer
  }

  static func run(iterations: Int = 40, quality: Double = QualityController.initial) -> [String: Any] {
    // Two different frames alternate so neither encoder can reuse its last result.
    let buffers = [1, 2].compactMap { syntheticBuffer(seed: UInt64($0)) }
    guard buffers.count == 2 else { return ["error": "unavailable"] }
    func milliseconds(_ work: () -> Void) -> Double {
      let start = DispatchTime.now().uptimeNanoseconds
      work()
      return Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
    }
    var results: [[String: Any]] = []
    var fastest: [String: String] = [:]
    for profile in EncodeProfile.allCases {
      var best: (name: String, median: Double)?
      for encoder in JPEGEncoder.allCases {
        // The first call builds the encoder's pipeline; it is reported, not averaged.
        let first = milliseconds { _ = encoder.encode(buffers[0], scale: profile.scale, quality: quality) }
        for index in 0..<6 { _ = encoder.encode(buffers[index % 2], scale: profile.scale, quality: quality) }
        var times: [Double] = []
        var bytes = 0
        for index in 0..<iterations {
          let start = DispatchTime.now().uptimeNanoseconds
          let data = encoder.encode(buffers[index % 2], scale: profile.scale, quality: quality)
          times.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
          bytes = data?.count ?? 0
        }
        times.sort()
        let median = times[times.count / 2]
        results.append([
          "encoder": encoder.rawValue, "profile": profile.name, "scale": profile.scale,
          "medianMs": wire(median, digits: 2),
          "p95Ms": wire(times[min(times.count - 1, times.count * 95 / 100)], digits: 2),
          "minMs": wire(times[0], digits: 2), "firstCallMs": wire(first, digits: 2), "bytes": bytes,
        ])
        if bytes > 0, median < (best?.median ?? .infinity) { best = (encoder.rawValue, median) }
      }
      fastest[profile.name] = best?.name ?? "none"
    }
    #if arch(arm64)
      let architecture = "arm64"
    #else
      let architecture = "x86_64"
    #endif
    return [
      "benchmark": "encode", "width": CVPixelBufferGetWidth(buffers[0]),
      "height": CVPixelBufferGetHeight(buffers[0]), "quality": wire(Double(quality), digits: 2),
      "iterations": iterations,
      "architecture": architecture, "results": results, "fastest": fastest,
      "shipped": JPEGEncoder.shipped.rawValue,
    ]
  }
}
