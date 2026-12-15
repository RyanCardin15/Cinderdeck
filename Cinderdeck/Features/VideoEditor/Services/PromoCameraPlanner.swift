//
//  PromoCameraPlanner.swift
//  Cinderdeck
//
//  Cinematic auto-zoom and smooth camera-track planner for headless Studio Promo renders.
//  Clusters rapid clicks, zooms in smoothly before action, pan-links consecutive targets
//  without jarring zoom-out/zoom-in bounce, eases out on idle, and clamps crop bounds.
//

import CoreGraphics
import Foundation

// MARK: - Action Events

nonisolated enum PromoActionEventKind: String, Codable, CaseIterable, Equatable, Hashable, Sendable {
  case click
  case doubleClick
  case rightClick
  case drag
  case keystroke
  case focus
  case marker
  case pointer
}

/// An interaction or timeline event in normalized top-left coordinates (`0...1`).
nonisolated struct PromoActionEvent: Codable, Equatable, Sendable {
  var time: Double
  var kind: PromoActionEventKind
  var x: Double?
  var y: Double?
  var endX: Double?
  var endY: Double?
  var width: Double?
  var height: Double?
  var label: String?
  var keys: String?
  var zoomLevel: Double?

  init(
    time: Double,
    kind: PromoActionEventKind,
    x: Double? = nil,
    y: Double? = nil,
    endX: Double? = nil,
    endY: Double? = nil,
    width: Double? = nil,
    height: Double? = nil,
    label: String? = nil,
    keys: String? = nil,
    zoomLevel: Double? = nil
  ) {
    self.time = time
    self.kind = kind
    self.x = x
    self.y = y
    self.endX = endX
    self.endY = endY
    self.width = width
    self.height = height
    self.label = label
    self.keys = keys
    self.zoomLevel = zoomLevel
  }

  var hasCoordinates: Bool {
    x != nil && y != nil
  }

  var normalizedPoint: CGPoint? {
    guard let x, let y, x.isFinite, y.isFinite else { return nil }
    return CGPoint(
      x: min(max(x, 0), 1),
      y: min(max(y, 0), 1)
    )
  }

  var normalizedEndPoint: CGPoint? {
    guard let endX, let endY, endX.isFinite, endY.isFinite else { return nil }
    return CGPoint(
      x: min(max(endX, 0), 1),
      y: min(max(endY, 0), 1)
    )
  }

  var isClickLike: Bool {
    switch kind {
    case .click, .doubleClick, .rightClick:
      true
    default:
      false
    }
  }
}

// MARK: - Auto-Zoom Options

nonisolated struct PromoAutoZoomOptions: Codable, Equatable, Sendable {
  var enabled: Bool
  var zoomLevel: Double
  var leadInSeconds: Double
  var holdSeconds: Double
  var panLinkGapSeconds: Double
  var tailOutSeconds: Double
  var transitionSeconds: Double
  var followPointer: Bool

  static let `default` = PromoAutoZoomOptions()
  static let disabled = PromoAutoZoomOptions(enabled: false)

  init(
    enabled: Bool = true,
    zoomLevel: Double = 1.75,
    leadInSeconds: Double = 0.35,
    holdSeconds: Double = 1.4,
    panLinkGapSeconds: Double = 2.2,
    tailOutSeconds: Double = 0.5,
    transitionSeconds: Double = 0.45,
    followPointer: Bool = true
  ) {
    self.enabled = enabled
    self.zoomLevel = min(max(zoomLevel, 1.0), 4.0)
    self.leadInSeconds = max(leadInSeconds, 0.05)
    self.holdSeconds = max(holdSeconds, 0.1)
    self.panLinkGapSeconds = max(panLinkGapSeconds, 0)
    self.tailOutSeconds = max(tailOutSeconds, 0.1)
    self.transitionSeconds = max(transitionSeconds, 0.1)
    self.followPointer = followPointer
  }

  private enum CodingKeys: String, CodingKey {
    case enabled
    case zoomLevel
    case leadInSeconds
    case holdSeconds
    case panLinkGapSeconds
    case tailOutSeconds
    case transitionSeconds
    case followPointer
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.init(
      enabled: try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true,
      zoomLevel: try c.decodeIfPresent(Double.self, forKey: .zoomLevel) ?? 1.75,
      leadInSeconds: try c.decodeIfPresent(Double.self, forKey: .leadInSeconds) ?? 0.35,
      holdSeconds: try c.decodeIfPresent(Double.self, forKey: .holdSeconds) ?? 1.4,
      panLinkGapSeconds: try c.decodeIfPresent(Double.self, forKey: .panLinkGapSeconds) ?? 2.2,
      tailOutSeconds: try c.decodeIfPresent(Double.self, forKey: .tailOutSeconds) ?? 0.5,
      transitionSeconds: try c.decodeIfPresent(Double.self, forKey: .transitionSeconds) ?? 0.45,
      followPointer: try c.decodeIfPresent(Bool.self, forKey: .followPointer) ?? true
    )
  }
}

// MARK: - Camera Keyframe & Track

nonisolated struct PromoCameraKeyframe: Codable, Equatable, Sendable {
  var time: Double
  var zoom: Double
  var centerX: Double
  var centerY: Double

  var center: CGPoint {
    CGPoint(x: centerX, y: centerY)
  }

  static func neutral(at time: Double) -> PromoCameraKeyframe {
    PromoCameraKeyframe(time: time, zoom: 1.0, centerX: 0.5, centerY: 0.5)
  }
}

/// Time-indexed camera track evaluated in O(log N) via smoothstep cubic Hermite interpolation.
nonisolated struct PromoCameraTrack: Codable, Equatable, Sendable {
  let keyframes: [PromoCameraKeyframe]
  let segmentCount: Int

  static let identity = PromoCameraTrack(keyframes: [], segmentCount: 0)

  var isIdentity: Bool {
    keyframes.isEmpty || keyframes.allSatisfy { $0.zoom <= 1.0005 }
  }

  init(keyframes: [PromoCameraKeyframe], segmentCount: Int = 0) {
    self.keyframes = keyframes
    self.segmentCount = segmentCount
  }

  /// Evaluate camera state at timestamp `time` in O(log N) with smoothstep easing and
  /// guaranteed in-bounds crop center clamping.
  func evaluate(at time: Double) -> VideoEditorCameraState {
    guard let first = keyframes.first else {
      return .identity
    }
    guard let last = keyframes.last else {
      return clampedState(zoom: first.zoom, x: first.centerX, y: first.centerY)
    }

    if time <= first.time {
      return clampedState(zoom: first.zoom, x: first.centerX, y: first.centerY)
    }
    if time >= last.time {
      return clampedState(zoom: last.zoom, x: last.centerX, y: last.centerY)
    }

    // Binary search for bracketing interval [low, high] where keyframes[low].time <= time < keyframes[high].time.
    var low = 0
    var high = keyframes.count - 1
    while low + 1 < high {
      let mid = (low + high) >> 1
      if keyframes[mid].time <= time {
        low = mid
      } else {
        high = mid
      }
    }

    let k0 = keyframes[low]
    let k1 = keyframes[high]
    let span = k1.time - k0.time
    guard span > 0.00001 else {
      return clampedState(zoom: k1.zoom, x: k1.centerX, y: k1.centerY)
    }

    let u = min(max((time - k0.time) / span, 0), 1)
    // Cubic Hermite smoothstep: zero velocity at endpoints, zero overshoot.
    let eased = u * u * (3.0 - 2.0 * u)

    let zoom = k0.zoom + (k1.zoom - k0.zoom) * eased
    let cx = k0.centerX + (k1.centerX - k0.centerX) * eased
    let cy = k0.centerY + (k1.centerY - k0.centerY) * eased
    return clampedState(zoom: zoom, x: cx, y: cy)
  }

  private func clampedState(zoom: Double, x: Double, y: Double) -> VideoEditorCameraState {
    let clampedZoom = min(max(zoom, 1.0), 4.0)
    if clampedZoom <= 1.0001 {
      return .identity
    }
    let clampedCenter = PromoCameraPlanner.clampCenter(CGPoint(x: x, y: y), zoom: clampedZoom)
    return VideoEditorCameraState(zoomLevel: CGFloat(clampedZoom), center: clampedCenter)
  }
}

// MARK: - Planner

nonisolated enum PromoCameraPlanner {

  private static let clusterTimeWindow: Double = 0.35
  private static let clusterSpatialDistance: Double = 0.14

  /// Clamp a normalized center `(0...1)` so the zoomed crop rect never leaves `[0, 1] × [0, 1]`.
  static func clampCenter(_ center: CGPoint, zoom: Double) -> CGPoint {
    let z = max(1.0, zoom)
    let half = 0.5 / z
    return CGPoint(
      x: min(max(Double(center.x), half), 1.0 - half),
      y: min(max(Double(center.y), half), 1.0 - half)
    )
  }

  /// Build a smooth camera track from explicit `ZoomSegment`s, action events, and/or recorded mouse samples.
  static func plan(
    duration: Double,
    actionEvents: [PromoActionEvent] = [],
    explicitZoomSegments: [ZoomSegment] = [],
    mouseSamples: [RecordedMouseSample] = [],
    coordinateSpace: RecordingCoordinateSpace = .topLeftNormalized,
    autoZoom: PromoAutoZoomOptions = .default,
    transitionDuration: Double = ZoomCalculator.defaultTransitionDuration
  ) -> PromoCameraTrack {
    guard duration > 0.01, duration.isFinite else {
      return .identity
    }

    let enabledExplicit = explicitZoomSegments
      .filter { $0.isEnabled && $0.zoomLevel > 1.001 && $0.endTime > 0 && $0.startTime < duration }
      .sorted { $0.startTime < $1.startTime }

    let pointerPath = buildPointerPath(
      actionEvents: actionEvents,
      mouseSamples: mouseSamples,
      coordinateSpace: coordinateSpace
    )

    // If explicit segments are provided and auto-zoom is disabled, evaluate explicit segments directly.
    if !enabledExplicit.isEmpty && !autoZoom.enabled {
      return buildTrackFromExplicitSegments(
        enabledExplicit,
        duration: duration,
        mouseSamples: mouseSamples,
        coordinateSpace: coordinateSpace,
        transitionDuration: transitionDuration
      )
    }

    // Plan auto-zoom phrases from action events (excluding ranges covered by explicit segments).
    var autoKeyframes: [PromoCameraKeyframe] = []
    var autoPhraseCount = 0

    if autoZoom.enabled && autoZoom.zoomLevel > 1.001 {
      let filteredActions = actionEvents.filter { event in
        guard event.time >= -0.05 && event.time <= duration + 0.05 else { return false }
        return !enabledExplicit.contains { seg in
          event.time >= seg.startTime - 0.15 && event.time <= seg.endTime + 0.15
        }
      }

      let autoTrack = planAutoZoomFromActions(
        duration: duration,
        actionEvents: filteredActions,
        pointerPath: pointerPath,
        options: autoZoom
      )
      autoKeyframes = autoTrack.keyframes
      autoPhraseCount = autoTrack.segmentCount
    }

    if enabledExplicit.isEmpty {
      return PromoCameraTrack(keyframes: autoKeyframes, segmentCount: autoPhraseCount)
    }

    // Merge explicit segments with non-overlapping auto-zoom keyframes.
    let explicitTrack = buildTrackFromExplicitSegments(
      enabledExplicit,
      duration: duration,
      mouseSamples: mouseSamples,
      coordinateSpace: coordinateSpace,
      transitionDuration: transitionDuration
    )

    if autoKeyframes.isEmpty {
      return explicitTrack
    }

    // Prefer explicit segments wherever they are active, keeping auto keyframes in open gaps.
    var merged: [PromoCameraKeyframe] = explicitTrack.keyframes
    for kf in autoKeyframes {
      let overlapsExplicit = enabledExplicit.contains { seg in
        kf.time >= seg.startTime - 0.05 && kf.time <= seg.endTime + 0.05
      }
      if !overlapsExplicit {
        merged.append(kf)
      }
    }

    let cleaned = sanitizeKeyframes(merged, duration: duration)
    return PromoCameraTrack(
      keyframes: cleaned,
      segmentCount: explicitTrack.segmentCount + autoPhraseCount
    )
  }

  /// Build a unified normalized top-left pointer path from `.pointer` / interaction events
  /// and optional `RecordedMouseSample`s (used by both auto-zoom follow and `smoothCursor`).
  static func buildPointerPath(
    actionEvents: [PromoActionEvent],
    mouseSamples: [RecordedMouseSample],
    coordinateSpace: RecordingCoordinateSpace = .topLeftNormalized
  ) -> [AutoFocusCameraSample] {
    var combined: [AutoFocusCameraSample] = []
    combined.reserveCapacity(mouseSamples.count + actionEvents.count)

    for sample in mouseSamples where sample.isInsideCapture {
      let y = coordinateSpace == .bottomLeftNormalized ? (1.0 - sample.normalizedY) : sample.normalizedY
      let pt = CGPoint(
        x: min(max(sample.normalizedX, 0), 1),
        y: min(max(y, 0), 1)
      )
      combined.append(AutoFocusCameraSample(time: sample.time, center: pt))
    }

    for event in actionEvents {
      switch event.kind {
      case .pointer, .click, .doubleClick, .rightClick, .focus:
        if let pt = event.normalizedPoint {
          combined.append(AutoFocusCameraSample(time: event.time, center: pt))
        }
      case .drag:
        if let start = event.normalizedPoint {
          combined.append(AutoFocusCameraSample(time: event.time, center: start))
        }
        if let end = event.normalizedEndPoint {
          combined.append(AutoFocusCameraSample(time: event.time + 0.35, center: end))
        }
      case .keystroke, .marker:
        break
      }
    }

    guard !combined.isEmpty else { return [] }
    combined.sort { $0.time < $1.time }

    var deduped: [AutoFocusCameraSample] = []
    deduped.reserveCapacity(combined.count)
    for sample in combined {
      if let last = deduped.last, abs(last.time - sample.time) < 0.002 {
        deduped[deduped.count - 1] = sample
      } else {
        deduped.append(sample)
      }
    }
    return deduped
  }

  /// Evaluate interpolated pointer position at timestamp `time` in O(log N).
  static func evaluatePointer(at time: Double, in path: [AutoFocusCameraSample]) -> CGPoint? {
    guard let first = path.first, let last = path.last else { return nil }
    if time <= first.time { return first.center }
    if time >= last.time { return last.center }

    var low = 0
    var high = path.count - 1
    while low + 1 < high {
      let mid = (low + high) >> 1
      if path[mid].time <= time {
        low = mid
      } else {
        high = mid
      }
    }

    let p0 = path[low]
    let p1 = path[high]
    let span = p1.time - p0.time
    guard span > 0.00001 else { return p1.center }
    let u = min(max((time - p0.time) / span, 0), 1)
    let eased = u * u * (3.0 - 2.0 * u)
    return CGPoint(
      x: p0.center.x + (p1.center.x - p0.center.x) * CGFloat(eased),
      y: p0.center.y + (p1.center.y - p0.center.y) * CGFloat(eased)
    )
  }

  // MARK: - Internal Action-Driven Auto-Zoom

  private struct FocusAnchor {
    var startTime: Double
    var endTime: Double
    var center: CGPoint
    var zoom: Double
  }

  private static func planAutoZoomFromActions(
    duration: Double,
    actionEvents: [PromoActionEvent],
    pointerPath: [AutoFocusCameraSample],
    options: PromoAutoZoomOptions
  ) -> PromoCameraTrack {
    // 1. Extract zoomable anchors from click/drag/focus/located-marker events.
    var rawAnchors: [FocusAnchor] = []
    rawAnchors.reserveCapacity(actionEvents.count)

    for event in actionEvents {
      guard let pt = event.normalizedPoint else { continue }
      let isZoomWorthy: Bool
      switch event.kind {
      case .click, .doubleClick, .rightClick, .drag, .focus:
        isZoomWorthy = true
      case .marker:
        isZoomWorthy = event.zoomLevel != nil || event.hasCoordinates
      case .keystroke, .pointer:
        isZoomWorthy = false
      }
      guard isZoomWorthy else { continue }

      let clampedTime = min(max(event.time, 0), duration)
      var requestedZoom = min(max(event.zoomLevel ?? options.zoomLevel, 1.05), 4.0)

      // If an element bounding box was provided, ensure the full box fits comfortably inside the crop.
      if let w = event.width, let h = event.height, w > 0.01, h > 0.01 {
        let maxBoxZoom = min(0.76 / w, 0.76 / h)
        requestedZoom = min(requestedZoom, max(1.15, maxBoxZoom))
      }

      rawAnchors.append(FocusAnchor(
        startTime: clampedTime,
        endTime: clampedTime,
        center: pt,
        zoom: requestedZoom
      ))

      // If dragging across a noticeable distance, add a pan target at drag end.
      if event.kind == .drag, let endPt = event.normalizedEndPoint {
        let dist = hypot(endPt.x - pt.x, endPt.y - pt.y)
        if dist > 0.06 {
          rawAnchors.append(FocusAnchor(
            startTime: min(clampedTime + 0.35, duration),
            endTime: min(clampedTime + 0.35, duration),
            center: endPt,
            zoom: requestedZoom
          ))
        }
      }
    }

    guard !rawAnchors.isEmpty else {
      return .identity
    }

    rawAnchors.sort { $0.startTime < $1.startTime }

    // 2. Cluster rapid spatially-nearby clicks/actions so double-clicks or burst clicks
    //    produce one rock-steady lock instead of micro-jitter.
    var clustered: [FocusAnchor] = []
    clustered.reserveCapacity(rawAnchors.count)
    for anchor in rawAnchors {
      if var last = clustered.last {
        let dt = anchor.startTime - last.endTime
        let dist = hypot(anchor.center.x - last.center.x, anchor.center.y - last.center.y)
        if dt <= clusterTimeWindow && dist <= clusterSpatialDistance {
          last.endTime = max(last.endTime, anchor.endTime)
          last.center = CGPoint(
            x: (last.center.x + anchor.center.x) * 0.5,
            y: (last.center.y + anchor.center.y) * 0.5
          )
          last.zoom = max(last.zoom, anchor.zoom)
          clustered[clustered.count - 1] = last
          continue
        }
      }
      clustered.append(anchor)
    }

    // 3. Group clustered anchors into connected pan-linked phrases.
    //    Whenever target B follows target A within `panLinkGapSeconds`, glide directly A -> B
    //    while staying zoomed instead of bouncing back to 1.0x!
    var phrases: [[FocusAnchor]] = []
    for anchor in clustered {
      if var currentPhrase = phrases.last, let previous = currentPhrase.last {
        let gap = anchor.startTime - previous.endTime
        let minimumRoundTripTime = options.tailOutSeconds + options.leadInSeconds
        if gap <= options.panLinkGapSeconds || gap <= minimumRoundTripTime {
          currentPhrase.append(anchor)
          phrases[phrases.count - 1] = currentPhrase
          continue
        }
      }
      phrases.append([anchor])
    }

    // 4. Emit smooth camera keyframes for each phrase.
    var keyframes: [PromoCameraKeyframe] = [.neutral(at: 0)]
    keyframes.reserveCapacity(clustered.count * 4 + 4)

    for (phraseIndex, phrase) in phrases.enumerated() {
      guard let first = phrase.first, let last = phrase.last else { continue }
      let nextPhraseStart: Double? = (phraseIndex + 1 < phrases.count)
        ? phrases[phraseIndex + 1].first?.startTime
        : nil

      // Zoom-in lead-in before first action in the phrase.
      let earliestAllowedStart = keyframes.last?.time ?? 0
      let desiredZoomInStart = max(0, first.startTime - options.leadInSeconds)
      let zoomInStart = max(earliestAllowedStart, desiredZoomInStart)
      let desiredZoomInEnd = min(duration, zoomInStart + options.transitionSeconds)
      let zoomInEnd = max(zoomInStart + 0.04, desiredZoomInEnd)

      if zoomInStart > (keyframes.last?.time ?? 0) + 0.005 {
        keyframes.append(.neutral(at: zoomInStart))
      }

      var currentCenter = clampCenter(first.center, zoom: first.zoom)
      var currentZoom = first.zoom
      var currentTime = min(zoomInEnd, duration)

      keyframes.append(PromoCameraKeyframe(
        time: currentTime,
        zoom: currentZoom,
        centerX: Double(currentCenter.x),
        centerY: Double(currentCenter.y)
      ))

      // Pan-link across all subsequent targets in the same phrase without dropping zoom to 1.0x.
      for i in 1..<phrase.count {
        let target = phrase[i]
        let targetZoom = target.zoom
        let targetCenter = clampCenter(target.center, zoom: targetZoom)

        let desiredPanStart = max(currentTime, target.startTime - options.leadInSeconds)
        let panStart = min(desiredPanStart, duration)

        // Optional subtle pointer follow during long holds inside a zoomed phrase.
        if options.followPointer && !pointerPath.isEmpty && (panStart - currentTime) > 0.55 {
          appendPointerFollowWaypoints(
            from: currentTime,
            to: panStart,
            zoom: currentZoom,
            initialCenter: currentCenter,
            pointerPath: pointerPath,
            into: &keyframes
          )
          if let latest = keyframes.last {
            currentCenter = latest.center
            currentTime = latest.time
          }
        }

        // Hold steady before beginning the glide to the next target.
        if panStart > currentTime + 0.02 {
          keyframes.append(PromoCameraKeyframe(
            time: panStart,
            zoom: currentZoom,
            centerX: Double(currentCenter.x),
            centerY: Double(currentCenter.y)
          ))
          currentTime = panStart
        }

        // Glide smoothly from previous center -> next target center while staying zoomed.
        let panEnd = min(duration, max(currentTime + 0.06, currentTime + options.transitionSeconds))
        keyframes.append(PromoCameraKeyframe(
          time: panEnd,
          zoom: targetZoom,
          centerX: Double(targetCenter.x),
          centerY: Double(targetCenter.y)
        ))

        currentCenter = targetCenter
        currentZoom = targetZoom
        currentTime = panEnd
      }

      // Hold after final target in phrase, respecting any upcoming phrase's lead-in window.
      let maxAllowedZoomOutEnd: Double
      if let nextStart = nextPhraseStart {
        maxAllowedZoomOutEnd = max(currentTime, nextStart - options.leadInSeconds)
      } else {
        maxAllowedZoomOutEnd = duration
      }

      let desiredHoldEnd = max(currentTime, last.endTime + options.holdSeconds)
      let holdEnd = min(desiredHoldEnd, max(currentTime, maxAllowedZoomOutEnd - options.tailOutSeconds))

      if options.followPointer && !pointerPath.isEmpty && (holdEnd - currentTime) > 0.55 {
        appendPointerFollowWaypoints(
          from: currentTime,
          to: holdEnd,
          zoom: currentZoom,
          initialCenter: currentCenter,
          pointerPath: pointerPath,
          into: &keyframes
        )
        if let latest = keyframes.last {
          currentCenter = latest.center
          currentTime = latest.time
        }
      }

      if holdEnd > currentTime + 0.02 {
        keyframes.append(PromoCameraKeyframe(
          time: holdEnd,
          zoom: currentZoom,
          centerX: Double(currentCenter.x),
          centerY: Double(currentCenter.y)
        ))
        currentTime = holdEnd
      }

      // Smoothly ease back to 1.0x neutral framing on idle (only if time remains before end/next phrase).
      let zoomOutEnd = min(maxAllowedZoomOutEnd, currentTime + options.tailOutSeconds)
      if zoomOutEnd > currentTime + 0.04 && (nextPhraseStart != nil || currentTime < duration - 0.05) {
        keyframes.append(.neutral(at: zoomOutEnd))
      }
    }

    if let lastKF = keyframes.last, lastKF.time < duration - 0.005 {
      keyframes.append(PromoCameraKeyframe(
        time: duration,
        zoom: lastKF.zoom,
        centerX: lastKF.centerX,
        centerY: lastKF.centerY
      ))
    }

    let cleaned = sanitizeKeyframes(keyframes, duration: duration)
    return PromoCameraTrack(keyframes: cleaned, segmentCount: phrases.count)
  }

  /// Gently drift camera center during long zoomed holds if the pointer moves outside a safe dead-zone.
  private static func appendPointerFollowWaypoints(
    from startTime: Double,
    to endTime: Double,
    zoom: Double,
    initialCenter: CGPoint,
    pointerPath: [AutoFocusCameraSample],
    into keyframes: inout [PromoCameraKeyframe]
  ) {
    let cropHalf = 0.5 / max(zoom, 1.0)
    let deadZoneHalf = max(cropHalf * 0.45, 0.04)
    let sampleStep: Double = 0.25
    var center = initialCenter
    var t = startTime + sampleStep

    while t < endTime - 0.12 {
      if let pointer = evaluatePointer(at: t, in: pointerPath) {
        var desired = center
        if Double(pointer.x) < Double(center.x) - deadZoneHalf {
          desired.x = CGFloat(Double(pointer.x) + deadZoneHalf)
        } else if Double(pointer.x) > Double(center.x) + deadZoneHalf {
          desired.x = CGFloat(Double(pointer.x) - deadZoneHalf)
        }
        if Double(pointer.y) < Double(center.y) - deadZoneHalf {
          desired.y = CGFloat(Double(pointer.y) + deadZoneHalf)
        } else if Double(pointer.y) > Double(center.y) + deadZoneHalf {
          desired.y = CGFloat(Double(pointer.y) - deadZoneHalf)
        }
        desired = clampCenter(desired, zoom: zoom)
        let moved = hypot(desired.x - center.x, desired.y - center.y)
        if moved > 0.015 {
          center = CGPoint(
            x: center.x + (desired.x - center.x) * 0.65,
            y: center.y + (desired.y - center.y) * 0.65
          )
          center = clampCenter(center, zoom: zoom)
          keyframes.append(PromoCameraKeyframe(
            time: t,
            zoom: zoom,
            centerX: Double(center.x),
            centerY: Double(center.y)
          ))
        }
      }
      t += sampleStep
    }
  }

  // MARK: - Explicit ZoomSegment Track Conversion

  private static func buildTrackFromExplicitSegments(
    _ segments: [ZoomSegment],
    duration: Double,
    mouseSamples: [RecordedMouseSample],
    coordinateSpace: RecordingCoordinateSpace,
    transitionDuration: Double
  ) -> PromoCameraTrack {
    guard !segments.isEmpty else { return .identity }

    var autoFocusPaths: [UUID: [AutoFocusCameraSample]] = [:]
    if !mouseSamples.isEmpty {
      let metadata = RecordingMetadata(
        coordinateSpace: coordinateSpace,
        captureSize: CGSize(width: 1920, height: 1080),
        samplesPerSecond: 60,
        mouseSamples: mouseSamples
      )
      for segment in segments where segment.isAutoMode {
        autoFocusPaths[segment.id] = VideoEditorAutoFocusEngine.buildPath(
          from: metadata,
          segment: segment
        )
      }
    }

    var keyframes: [PromoCameraKeyframe] = []
    let clampedTransition = ZoomCalculator.clampTransitionDuration(transitionDuration)
    let sampleStep: Double = 1.0 / 30.0

    for segment in segments {
      let segStart = max(0, segment.startTime)
      let segEnd = min(duration, segment.endTime)
      guard segEnd > segStart + 0.01 else { continue }

      if segment.isAutoMode, let path = autoFocusPaths[segment.id], !path.isEmpty {
        // Sample auto-focus segment densely for faithful cursor tracking.
        var t = segStart
        while t <= segEnd {
          let state = VideoEditorAutoFocusEngine.cameraState(
            at: t,
            segment: segment,
            path: path,
            transitionDuration: clampedTransition
          )
          keyframes.append(PromoCameraKeyframe(
            time: t,
            zoom: Double(state.zoomLevel),
            centerX: Double(state.center.x),
            centerY: Double(state.center.y)
          ))
          t += sampleStep
        }
        keyframes.append(.neutral(at: segEnd))
      } else {
        // Manual zoom segment: exact zoom-in, hold, zoom-out keyframes.
        let effectiveTransition = min(clampedTransition, segment.duration * 0.45)
        let inEnd = min(segEnd, segStart + max(effectiveTransition, 0.04))
        let outStart = max(inEnd, segEnd - effectiveTransition)
        let clampedCenter = clampCenter(segment.zoomCenter, zoom: Double(segment.zoomLevel))

        keyframes.append(.neutral(at: segStart))
        keyframes.append(PromoCameraKeyframe(
          time: inEnd,
          zoom: Double(segment.zoomLevel),
          centerX: Double(clampedCenter.x),
          centerY: Double(clampedCenter.y)
        ))
        if outStart > inEnd + 0.01 {
          keyframes.append(PromoCameraKeyframe(
            time: outStart,
            zoom: Double(segment.zoomLevel),
            centerX: Double(clampedCenter.x),
            centerY: Double(clampedCenter.y)
          ))
        }
        keyframes.append(.neutral(at: segEnd))
      }
    }

    let cleaned = sanitizeKeyframes(keyframes, duration: duration)
    return PromoCameraTrack(keyframes: cleaned, segmentCount: segments.count)
  }

  private static func sanitizeKeyframes(
    _ raw: [PromoCameraKeyframe],
    duration: Double
  ) -> [PromoCameraKeyframe] {
    guard !raw.isEmpty else { return [] }
    let sorted = raw
      .map { kf -> PromoCameraKeyframe in
        let clampedTime = min(max(kf.time, 0), duration)
        let clampedZoom = min(max(kf.zoom, 1.0), 4.0)
        let center = clampCenter(CGPoint(x: kf.centerX, y: kf.centerY), zoom: clampedZoom)
        return PromoCameraKeyframe(
          time: clampedTime,
          zoom: clampedZoom,
          centerX: Double(center.x),
          centerY: Double(center.y)
        )
      }
      .sorted { $0.time < $1.time }

    var cleaned: [PromoCameraKeyframe] = []
    cleaned.reserveCapacity(sorted.count)
    for kf in sorted {
      if let last = cleaned.last, abs(last.time - kf.time) < 0.001 {
        cleaned[cleaned.count - 1] = kf
      } else {
        cleaned.append(kf)
      }
    }
    return cleaned
  }
}
