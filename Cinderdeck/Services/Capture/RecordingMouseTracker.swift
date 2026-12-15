//
//  RecordingMouseTracker.swift
//  Cinderdeck
//
//  Polls the global mouse location while recording so the editor can
//  reconstruct a smooth follow-camera path later.
//

import AppKit
import CoreMedia
import Foundation

@MainActor
final class RecordingMouseTracker {
  struct TrackingDiagnostics {
    let sampleCount: Int
    let duration: TimeInterval
    let effectiveSamplesPerSecond: Double
    let averageIntervalMs: Double
    let p95IntervalMs: Double
  }

  /// Minimum normalized displacement required before emitting a new sample during dwell.
  nonisolated static let stationaryMovementThreshold: CGFloat = 0.0005

  private var recordingRect: CGRect
  private let samplesPerSecondValue: Int
  private let sampleInterval: TimeInterval
  let inputSourceMode: RecordingInputSourceMode
  private let uptimeProvider: () -> TimeInterval
  private let mouseLocationProvider: () -> CGPoint
  private let mouseMonitorInstaller: (@escaping () -> Void) -> Any?
  private let mouseMonitorRemover: (Any) -> Void

  private var timer: Timer?
  private var globalMouseMonitor: Any?
  private var samples: [RecordedMouseSample] = []
  private var pendingStationarySample: RecordedMouseSample?
  private(set) var clickEvents: [RecordedClickEvent] = []
  private(set) var keystrokeEvents: [RecordedKeystrokeEvent] = []
  private(set) var focusEvents: [RecordedFocusEvent] = []
  private var startUptime: TimeInterval?
  private var pausedAtUptime: TimeInterval?
  private var accumulatedPausedDuration: TimeInterval = 0
  private(set) var diagnostics: TrackingDiagnostics?

  nonisolated static func resolvedSamplesPerSecond(for fps: Int) -> Int {
    min(max(fps * 2, 60), 120)
  }

  init(
    recordingRect: CGRect,
    fps: Int,
    inputSourceMode: RecordingInputSourceMode = .hardware,
    uptimeProvider: @escaping () -> TimeInterval = { CMClockGetTime(CMClockGetHostTimeClock()).seconds },
    mouseLocationProvider: @escaping () -> CGPoint = { NSEvent.mouseLocation },
    mouseMonitorInstaller: @escaping (@escaping () -> Void) -> Any? = { onMouseEvent in
      NSEvent.addGlobalMonitorForEvents(
        matching: [.mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged]
      ) { _ in
        onMouseEvent()
      }
    },
    mouseMonitorRemover: @escaping (Any) -> Void = { NSEvent.removeMonitor($0) }
  ) {
    self.recordingRect = recordingRect
    let samplesPerSecond = Self.resolvedSamplesPerSecond(for: fps)
    self.samplesPerSecondValue = samplesPerSecond
    self.sampleInterval = 1.0 / Double(samplesPerSecond)
    self.inputSourceMode = inputSourceMode
    self.uptimeProvider = uptimeProvider
    self.mouseLocationProvider = mouseLocationProvider
    self.mouseMonitorInstaller = mouseMonitorInstaller
    self.mouseMonitorRemover = mouseMonitorRemover
  }

  // No actor-bound cleanup: avoid the Swift 6.2 main-actor deinit back-deployment shim.
  nonisolated deinit {}

  /// The capture area moved, for example with a followed window. Later samples use the new area.
  func updateRecordingRect(_ rect: CGRect) {
    guard rect.width > 0, rect.height > 0 else { return }
    recordingRect = rect
  }

  var samplesPerSecond: Int {
    samplesPerSecondValue
  }

  var currentRecordingRect: CGRect {
    recordingRect
  }

  func start(anchorHostTime: TimeInterval? = nil) {
    reset()

    startUptime = anchorHostTime ?? uptimeProvider()

    guard inputSourceMode != .synthetic else {
      return
    }

    appendCurrentSample(force: true, location: nil)
    installGlobalMouseMonitor()

    let timer = Timer(timeInterval: sampleInterval, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.appendCurrentSample(force: false, location: nil)
      }
    }
    self.timer = timer
    RunLoop.main.add(timer, forMode: .common)
  }

  func pause() {
    guard startUptime != nil, pausedAtUptime == nil else { return }
    if inputSourceMode != .synthetic {
      appendCurrentSample(force: true, location: nil)
    } else {
      flushPendingStationarySample()
    }
    pausedAtUptime = uptimeProvider()
  }

  func resume() {
    guard let pausedAtUptime else { return }

    accumulatedPausedDuration += uptimeProvider() - pausedAtUptime
    self.pausedAtUptime = nil
    if inputSourceMode != .synthetic {
      appendCurrentSample(force: true, location: nil)
    }
  }

  func stop() -> [RecordedMouseSample] {
    if inputSourceMode != .synthetic {
      appendCurrentSample(force: true, location: nil)
    } else {
      flushPendingStationarySample()
    }
    timer?.invalidate()
    timer = nil
    if let globalMouseMonitor {
      mouseMonitorRemover(globalMouseMonitor)
      self.globalMouseMonitor = nil
    }
    pausedAtUptime = nil
    diagnostics = buildDiagnostics(from: samples)
    return samples
  }

  func reset() {
    timer?.invalidate()
    timer = nil
    if let globalMouseMonitor {
      mouseMonitorRemover(globalMouseMonitor)
      self.globalMouseMonitor = nil
    }
    samples.removeAll(keepingCapacity: true)
    pendingStationarySample = nil
    clickEvents.removeAll(keepingCapacity: true)
    keystrokeEvents.removeAll(keepingCapacity: true)
    focusEvents.removeAll(keepingCapacity: true)
    startUptime = nil
    pausedAtUptime = nil
    accumulatedPausedDuration = 0
    diagnostics = nil
  }

  // MARK: - Coordinate Conversion

  func normalizedPoint(fromScreenPoint point: CGPoint) -> (point: CGPoint, isInside: Bool) {
    guard recordingRect.width > 0, recordingRect.height > 0 else {
      return (CGPoint(x: 0.5, y: 0.5), false)
    }
    let rawX = (point.x - recordingRect.minX) / recordingRect.width
    let rawY = (point.y - recordingRect.minY) / recordingRect.height
    // Convert AppKit global coordinates (bottom-left origin) into top-left normalized space.
    let topLeftY = 1 - rawY
    return (
      CGPoint(x: rawX.clamped(to: 0...1), y: topLeftY.clamped(to: 0...1)),
      recordingRect.contains(point)
    )
  }

  func normalizedRect(fromScreenRect rect: CGRect) -> RecordedNormalizedRect {
    guard recordingRect.width > 0, recordingRect.height > 0 else {
      return RecordedNormalizedRect(x: 0, y: 0, width: 1, height: 1)
    }
    let left = ((rect.minX - recordingRect.minX) / recordingRect.width).clamped(to: 0...1)
    let right = ((rect.maxX - recordingRect.minX) / recordingRect.width).clamped(to: 0...1)
    // In AppKit global space, maxY is the top edge and minY is the bottom edge.
    let top = (1 - (rect.maxY - recordingRect.minY) / recordingRect.height).clamped(to: 0...1)
    let bottom = (1 - (rect.minY - recordingRect.minY) / recordingRect.height).clamped(to: 0...1)
    return RecordedNormalizedRect(
      x: Double(left),
      y: Double(top),
      width: Double(max(0, right - left)),
      height: Double(max(0, bottom - top))
    )
  }

  // MARK: - Telemetry Injection

  func injectSyntheticPointer(
    screenPoint: CGPoint? = nil,
    normalizedPoint: CGPoint? = nil,
    isInside: Bool = true
  ) {
    guard pausedAtUptime == nil, let elapsedTime = currentElapsedTime() else { return }

    let resolvedPoint: CGPoint
    let resolvedInside: Bool
    if let normalizedPoint {
      resolvedPoint = CGPoint(
        x: normalizedPoint.x.clamped(to: 0...1),
        y: normalizedPoint.y.clamped(to: 0...1)
      )
      resolvedInside = isInside
    } else if let screenPoint {
      let converted = self.normalizedPoint(fromScreenPoint: screenPoint)
      resolvedPoint = converted.point
      resolvedInside = converted.isInside
    } else {
      return
    }

    let sample = RecordedMouseSample(
      time: elapsedTime,
      normalizedX: resolvedPoint.x,
      normalizedY: resolvedPoint.y,
      isInsideCapture: resolvedInside
    )
    recordSample(sample, force: false)
  }

  func injectSyntheticClick(
    screenPoint: CGPoint? = nil,
    normalizedPoint: CGPoint? = nil,
    button: String = "left",
    clickCount: Int = 1,
    label: String? = nil,
    targetScreenRect: CGRect? = nil,
    targetNormalizedRect: RecordedNormalizedRect? = nil
  ) {
    guard pausedAtUptime == nil, let elapsedTime = currentElapsedTime() else { return }

    let resolvedTargetRect: RecordedNormalizedRect?
    if let targetNormalizedRect {
      resolvedTargetRect = clampNormalizedRect(targetNormalizedRect)
    } else if let targetScreenRect {
      resolvedTargetRect = normalizedRect(fromScreenRect: targetScreenRect)
    } else {
      resolvedTargetRect = nil
    }

    let resolvedPoint: CGPoint
    let resolvedInside: Bool
    if let normalizedPoint {
      resolvedPoint = CGPoint(
        x: normalizedPoint.x.clamped(to: 0...1),
        y: normalizedPoint.y.clamped(to: 0...1)
      )
      resolvedInside = true
    } else if let screenPoint {
      let converted = self.normalizedPoint(fromScreenPoint: screenPoint)
      resolvedPoint = converted.point
      resolvedInside = converted.isInside
    } else if let rect = resolvedTargetRect {
      resolvedPoint = CGPoint(
        x: CGFloat(rect.x + rect.width * 0.5).clamped(to: 0...1),
        y: CGFloat(rect.y + rect.height * 0.5).clamped(to: 0...1)
      )
      resolvedInside = true
    } else {
      return
    }

    recordSample(
      RecordedMouseSample(
        time: elapsedTime,
        normalizedX: resolvedPoint.x,
        normalizedY: resolvedPoint.y,
        isInsideCapture: resolvedInside
      ),
      force: true
    )

    clickEvents.append(
      RecordedClickEvent(
        time: elapsedTime,
        normalizedX: Double(resolvedPoint.x),
        normalizedY: Double(resolvedPoint.y),
        button: button,
        clickCount: max(1, clickCount),
        label: label,
        targetRect: resolvedTargetRect
      )
    )
  }

  func injectSyntheticKeystroke(
    display: String,
    key: String? = nil,
    modifiers: [String]? = nil
  ) {
    guard pausedAtUptime == nil, let elapsedTime = currentElapsedTime() else { return }
    let trimmed = display.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }

    keystrokeEvents.append(
      RecordedKeystrokeEvent(
        time: elapsedTime,
        display: trimmed,
        key: key,
        modifiers: modifiers?.isEmpty == false ? modifiers : nil
      )
    )
  }

  func injectSyntheticFocusTarget(
    screenRect: CGRect? = nil,
    normalizedRect: RecordedNormalizedRect? = nil,
    label: String? = nil,
    zoomLevel: Double? = nil
  ) {
    guard pausedAtUptime == nil, let elapsedTime = currentElapsedTime() else { return }

    let resolvedRect: RecordedNormalizedRect
    if let normalizedRect {
      resolvedRect = clampNormalizedRect(normalizedRect)
    } else if let screenRect {
      resolvedRect = self.normalizedRect(fromScreenRect: screenRect)
    } else {
      return
    }

    focusEvents.append(
      RecordedFocusEvent(
        time: elapsedTime,
        rect: resolvedRect,
        label: label,
        zoomLevel: zoomLevel
      )
    )
  }

  /// Records a hardware click event when running in `.hardware` or `.hybrid` mode.
  func recordHardwareClick(screenPoint: CGPoint, button: String = "left", clickCount: Int = 1) {
    guard inputSourceMode != .synthetic else { return }
    injectSyntheticClick(screenPoint: screenPoint, button: button, clickCount: clickCount)
  }

  /// Records a hardware keystroke event when running in `.hardware` or `.hybrid` mode.
  func recordHardwareKeystroke(display: String, key: String?, modifiers: [String]?) {
    guard inputSourceMode != .synthetic else { return }
    injectSyntheticKeystroke(display: display, key: key, modifiers: modifiers)
  }

  /// Exposed for deterministic unit tests to drive a hardware sample tick without waiting on `Timer`.
  func sampleNow(force: Bool = false, location: CGPoint? = nil) {
    guard inputSourceMode != .synthetic else { return }
    appendCurrentSample(force: force, location: location)
  }

  // MARK: - Private Sampling

  private func appendCurrentSample(force: Bool, location: CGPoint?) {
    if pausedAtUptime != nil && !force {
      return
    }

    guard let elapsedTime = currentElapsedTime(),
          recordingRect.width > 0,
          recordingRect.height > 0
    else {
      return
    }

    let cursorLocation = location ?? mouseLocationProvider()
    let converted = normalizedPoint(fromScreenPoint: cursorLocation)

    let sample = RecordedMouseSample(
      time: elapsedTime,
      normalizedX: converted.point.x,
      normalizedY: converted.point.y,
      isInsideCapture: converted.isInside
    )
    recordSample(sample, force: force)
  }

  private func recordSample(_ sample: RecordedMouseSample, force: Bool) {
    guard let lastSample = samples.last else {
      pendingStationarySample = nil
      samples.append(sample)
      return
    }

    let dx = abs(sample.normalizedX - lastSample.normalizedX)
    let dy = abs(sample.normalizedY - lastSample.normalizedY)
    let isStationary =
      dx < Self.stationaryMovementThreshold &&
      dy < Self.stationaryMovementThreshold &&
      sample.isInsideCapture == lastSample.isInsideCapture

    if isStationary {
      if force {
        if sample.time > lastSample.time {
          pendingStationarySample = nil
          samples.append(sample)
        } else {
          flushPendingStationarySample()
        }
      } else if sample.time >= lastSample.time {
        pendingStationarySample = sample
      }
      return
    }

    // Position changed: emit end-of-dwell anchor right before the movement sample
    // so camera interpolation remains flat during pauses and reacts immediately on motion.
    if let pending = pendingStationarySample,
       pending.time > lastSample.time,
       pending.time < sample.time
    {
      samples.append(pending)
    }
    pendingStationarySample = nil

    if !force {
      let minimumDelta = min(sampleInterval * 0.5, 1.0 / 240.0)
      if sample.time - (samples.last?.time ?? lastSample.time) < minimumDelta,
         let latest = samples.last,
         sample.normalizedX == latest.normalizedX,
         sample.normalizedY == latest.normalizedY,
         sample.isInsideCapture == latest.isInsideCapture
      {
        return
      }
    }

    samples.append(sample)
  }

  private func flushPendingStationarySample() {
    guard let pending = pendingStationarySample else { return }
    pendingStationarySample = nil
    if let last = samples.last, pending.time > last.time {
      samples.append(pending)
    }
  }

  private func clampNormalizedRect(_ rect: RecordedNormalizedRect) -> RecordedNormalizedRect {
    let x = min(max(rect.x, 0), 1)
    let y = min(max(rect.y, 0), 1)
    let width = min(max(rect.width, 0), 1 - x)
    let height = min(max(rect.height, 0), 1 - y)
    return RecordedNormalizedRect(x: x, y: y, width: width, height: height)
  }

  private func installGlobalMouseMonitor() {
    guard globalMouseMonitor == nil else { return }

    globalMouseMonitor = mouseMonitorInstaller { [weak self] in
      Task { @MainActor [weak self] in
        self?.appendCurrentSample(force: false, location: nil)
      }
    }
  }

  private func buildDiagnostics(from samples: [RecordedMouseSample]) -> TrackingDiagnostics? {
    guard samples.count >= 2,
          let first = samples.first,
          let last = samples.last
    else {
      return nil
    }

    let duration = max(last.time - first.time, 0)
    guard duration > 0 else {
      return TrackingDiagnostics(
        sampleCount: samples.count,
        duration: 0,
        effectiveSamplesPerSecond: 0,
        averageIntervalMs: 0,
        p95IntervalMs: 0
      )
    }

    var deltasMs: [Double] = []
    deltasMs.reserveCapacity(samples.count - 1)
    for idx in 1..<samples.count {
      deltasMs.append((samples[idx].time - samples[idx - 1].time) * 1000)
    }

    let averageIntervalMs = deltasMs.reduce(0, +) / Double(max(deltasMs.count, 1))
    let sorted = deltasMs.sorted()
    let p95Index = min(max(Int(Double(sorted.count - 1) * 0.95), 0), max(sorted.count - 1, 0))
    let p95IntervalMs = sorted.isEmpty ? 0 : sorted[p95Index]

    return TrackingDiagnostics(
      sampleCount: samples.count,
      duration: duration,
      effectiveSamplesPerSecond: Double(samples.count - 1) / duration,
      averageIntervalMs: averageIntervalMs,
      p95IntervalMs: p95IntervalMs
    )
  }

  private func currentElapsedTime() -> TimeInterval? {
    guard let startUptime else { return nil }

    let referenceUptime = pausedAtUptime ?? uptimeProvider()
    return max(0, referenceUptime - startUptime - accumulatedPausedDuration)
  }
}

private extension CGFloat {
  func clamped(to range: ClosedRange<CGFloat>) -> CGFloat {
    Swift.min(Swift.max(self, range.lowerBound), range.upperBound)
  }
}
