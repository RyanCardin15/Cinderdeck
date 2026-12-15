//
//  PromoRenderEngine.swift
//  Cinderdeck
//
//  Headless, nonisolated Metal + VideoToolbox Studio Promo Renderer.
//  Decoupled from MainActor, VideoEditorState, AVPlayer, and SwiftUI.
//  Renders styled studio backgrounds, drop shadows, glass bezels, auto-zoom cameras,
//  click ripples, keystroke HUDs, smooth cursors, title cards, speed ramps,
//  streaming deduplicated GIFs, and QA contact sheets in a single hardware pipeline.
//

import AVFoundation
import CoreGraphics
import CoreImage
import CoreMedia
import CoreText
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers
import os

// MARK: - Speed Segment (Nonisolated, Codable, Sendable)

/// Nonisolated, JSON-friendly speed segment descriptor compatible with `SpeedSegment`.
nonisolated struct PromoSpeedSegment: Codable, Equatable, Hashable, Sendable {
  var id: UUID
  var startTime: TimeInterval
  var duration: TimeInterval
  var rate: Double
  var isEnabled: Bool

  var endTime: TimeInterval {
    startTime + duration
  }

  init(
    id: UUID = UUID(),
    startTime: TimeInterval,
    duration: TimeInterval,
    rate: Double = 2.0,
    isEnabled: Bool = true
  ) {
    self.id = id
    self.startTime = max(0, startTime)
    self.duration = max(0.05, duration)
    self.rate = min(max(rate, 0.25), 8.0)
    self.isEnabled = isEnabled
  }

  @MainActor
  init(_ segment: SpeedSegment) {
    self.init(
      id: segment.id,
      startTime: segment.startTime,
      duration: segment.duration,
      rate: segment.rate,
      isEnabled: segment.isEnabled
    )
  }

  private enum CodingKeys: String, CodingKey {
    case id
    case startTime
    case duration
    case endTime
    case rate
    case isEnabled
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let id = try c.decodeIfPresent(UUID.self, forKey: .id) ?? UUID()
    let startTime = try c.decode(TimeInterval.self, forKey: .startTime)
    let decodedDuration: TimeInterval
    if let d = try c.decodeIfPresent(TimeInterval.self, forKey: .duration) {
      decodedDuration = d
    } else if let end = try c.decodeIfPresent(TimeInterval.self, forKey: .endTime) {
      decodedDuration = max(0.05, end - startTime)
    } else {
      decodedDuration = 2.0
    }
    let rate = try c.decodeIfPresent(Double.self, forKey: .rate) ?? 2.0
    let isEnabled = try c.decodeIfPresent(Bool.self, forKey: .isEnabled) ?? true
    self.init(id: id, startTime: startTime, duration: decodedDuration, rate: rate, isEnabled: isEnabled)
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(id, forKey: .id)
    try c.encode(startTime, forKey: .startTime)
    try c.encode(duration, forKey: .duration)
    try c.encode(rate, forKey: .rate)
    try c.encode(isEnabled, forKey: .isEnabled)
  }
}

// MARK: - Canvas, Background, Overlay & Output Specs

nonisolated enum PromoAspectRatio: String, Codable, CaseIterable, Equatable, Sendable {
  case original = "original"
  case ratio16x9 = "16:9"
  case ratio9x16 = "9:16"
  case ratio1x1 = "1:1"
  case ratio4x3 = "4:3"
  case ratio3x2 = "3:2"

  var ratio: CGSize? {
    switch self {
    case .original: nil
    case .ratio16x9: CGSize(width: 16, height: 9)
    case .ratio9x16: CGSize(width: 9, height: 16)
    case .ratio1x1: CGSize(width: 1, height: 1)
    case .ratio4x3: CGSize(width: 4, height: 3)
    case .ratio3x2: CGSize(width: 3, height: 2)
    }
  }
}

nonisolated enum PromoBackgroundKind: String, Codable, CaseIterable, Equatable, Sendable {
  case none
  case solid
  case gradient
  case wallpaper
  case blur
  case image
}

nonisolated struct PromoBackgroundSpec: Codable, Equatable, Sendable {
  var kind: PromoBackgroundKind
  var preset: String?
  var colors: [String]?
  var angle: Double?
  var imagePath: String?
  var blurRadius: Double?

  static let none = PromoBackgroundSpec(kind: .none)
  static let `default` = PromoBackgroundSpec(kind: .gradient, preset: "tahoe-dark", angle: 135)

  init(
    kind: PromoBackgroundKind = .gradient,
    preset: String? = "tahoe-dark",
    colors: [String]? = nil,
    angle: Double? = nil,
    imagePath: String? = nil,
    blurRadius: Double? = nil
  ) {
    self.kind = kind
    self.preset = preset
    self.colors = colors
    self.angle = angle
    self.imagePath = imagePath
    self.blurRadius = blurRadius
  }

  private enum CodingKeys: String, CodingKey {
    case kind, preset, colors, angle, imagePath, blurRadius
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let kind = try c.decodeIfPresent(PromoBackgroundKind.self, forKey: .kind) ?? .gradient
    self.init(
      kind: kind,
      preset: try c.decodeIfPresent(String.self, forKey: .preset),
      colors: try c.decodeIfPresent([String].self, forKey: .colors),
      angle: try c.decodeIfPresent(Double.self, forKey: .angle),
      imagePath: try c.decodeIfPresent(String.self, forKey: .imagePath),
      blurRadius: try c.decodeIfPresent(Double.self, forKey: .blurRadius)
    )
  }
}

nonisolated struct PromoCanvasSpec: Codable, Equatable, Sendable {
  var aspectRatio: PromoAspectRatio
  var maxWidth: Int?
  var maxHeight: Int?
  var background: PromoBackgroundSpec
  var padding: Double
  var cornerRadius: Double
  var shadowIntensity: Double
  var frameBorderOpacity: Double

  static let `default` = PromoCanvasSpec()

  init(
    aspectRatio: PromoAspectRatio = .original,
    maxWidth: Int? = nil,
    maxHeight: Int? = nil,
    background: PromoBackgroundSpec = .default,
    padding: Double = 64,
    cornerRadius: Double = 16,
    shadowIntensity: Double = 0.65,
    frameBorderOpacity: Double = 0.14
  ) {
    self.aspectRatio = aspectRatio
    self.maxWidth = maxWidth
    self.maxHeight = maxHeight
    self.background = background
    self.padding = max(0, padding)
    self.cornerRadius = max(0, cornerRadius)
    self.shadowIntensity = min(max(shadowIntensity, 0), 1)
    self.frameBorderOpacity = min(max(frameBorderOpacity, 0), 1)
  }

  private enum CodingKeys: String, CodingKey {
    case aspectRatio, maxWidth, maxHeight, background, padding, cornerRadius, shadowIntensity, frameBorderOpacity
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.init(
      aspectRatio: try c.decodeIfPresent(PromoAspectRatio.self, forKey: .aspectRatio) ?? .original,
      maxWidth: try c.decodeIfPresent(Int.self, forKey: .maxWidth),
      maxHeight: try c.decodeIfPresent(Int.self, forKey: .maxHeight),
      background: try c.decodeIfPresent(PromoBackgroundSpec.self, forKey: .background) ?? .default,
      padding: try c.decodeIfPresent(Double.self, forKey: .padding) ?? 64,
      cornerRadius: try c.decodeIfPresent(Double.self, forKey: .cornerRadius) ?? 16,
      shadowIntensity: try c.decodeIfPresent(Double.self, forKey: .shadowIntensity) ?? 0.65,
      frameBorderOpacity: try c.decodeIfPresent(Double.self, forKey: .frameBorderOpacity) ?? 0.14
    )
  }
}

nonisolated struct PromoTitleOverlay: Codable, Equatable, Sendable {
  var title: String
  var subtitle: String?
  var startTime: Double
  var duration: Double
  var position: String?

  init(
    title: String,
    subtitle: String? = nil,
    startTime: Double = 0.0,
    duration: Double = 2.5,
    position: String? = "top-left"
  ) {
    self.title = title
    self.subtitle = subtitle
    self.startTime = max(0, startTime)
    self.duration = max(0.3, duration)
    self.position = position
  }

  private enum CodingKeys: String, CodingKey {
    case title, subtitle, startTime, duration, position
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.init(
      title: try c.decode(String.self, forKey: .title),
      subtitle: try c.decodeIfPresent(String.self, forKey: .subtitle),
      startTime: try c.decodeIfPresent(Double.self, forKey: .startTime) ?? 0.0,
      duration: try c.decodeIfPresent(Double.self, forKey: .duration) ?? 2.5,
      position: try c.decodeIfPresent(String.self, forKey: .position) ?? "top-left"
    )
  }
}

nonisolated struct PromoOverlaySpec: Codable, Equatable, Sendable {
  /// Defaults to `true` when click events exist.
  var clickRipples: Bool?
  /// Defaults to `true` when keystroke events exist.
  var keystrokeHud: Bool?
  /// Opt-in crisp macOS arrow cursor rendered for headless/background recordings.
  var smoothCursor: Bool
  /// Optional subtle intro/chapter title badge.
  var titleCard: PromoTitleOverlay?

  static let `default` = PromoOverlaySpec()

  init(
    clickRipples: Bool? = nil,
    keystrokeHud: Bool? = nil,
    smoothCursor: Bool = false,
    titleCard: PromoTitleOverlay? = nil
  ) {
    self.clickRipples = clickRipples
    self.keystrokeHud = keystrokeHud
    self.smoothCursor = smoothCursor
    self.titleCard = titleCard
  }

  private enum CodingKeys: String, CodingKey {
    case clickRipples, keystrokeHud, smoothCursor, titleCard
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.init(
      clickRipples: try c.decodeIfPresent(Bool.self, forKey: .clickRipples),
      keystrokeHud: try c.decodeIfPresent(Bool.self, forKey: .keystrokeHud),
      smoothCursor: try c.decodeIfPresent(Bool.self, forKey: .smoothCursor) ?? false,
      titleCard: try c.decodeIfPresent(PromoTitleOverlay.self, forKey: .titleCard)
    )
  }
}

nonisolated enum PromoCodec: String, Codable, CaseIterable, Equatable, Sendable {
  case auto
  case h264
  case hevc

  func resolvedAVCodec(for outputURL: URL) -> AVVideoCodecType {
    switch self {
    case .h264:
      return .h264
    case .hevc:
      return .hevc
    case .auto:
      return .h264
    }
  }

  func canonicalName(for outputURL: URL) -> String {
    switch resolvedAVCodec(for: outputURL) {
    case .hevc: return "hevc"
    default: return "h264"
    }
  }
}

nonisolated enum PromoQuality: String, Codable, CaseIterable, Equatable, Sendable {
  case low
  case medium
  case high

  var exportQuality: ExportQuality {
    switch self {
    case .low: .low
    case .medium: .medium
    case .high: .high
    }
  }
}

nonisolated enum PromoAudioMode: String, Codable, CaseIterable, Equatable, Sendable {
  case keep
  case mute
}

// MARK: - PromoRenderSpec & PromoRenderResult

nonisolated struct PromoRenderSpec: Codable, Equatable, Sendable {
  var sourcePath: String
  var recordingMetadataPath: String?
  var actionEvents: [PromoActionEvent]?
  var trimStart: Double?
  var trimEnd: Double?
  var speedSegments: [PromoSpeedSegment]?
  var zoomSegments: [ZoomSegment]?
  var autoZoom: PromoAutoZoomOptions?
  var canvas: PromoCanvasSpec?
  var overlays: PromoOverlaySpec?

  var outputPath: String?
  var codec: PromoCodec
  var quality: PromoQuality
  var fps: Int?
  var fastStart: Bool
  var audioMode: PromoAudioMode

  var gifOutputPath: String?
  var gifFps: Int?
  var gifMaxWidth: Int?
  var gifDedupe: Bool?

  var contactSheetPath: String?
  var contactSheetColumns: Int?
  var contactSheetRows: Int?
  var contactSheetWidth: Int?

  init(
    sourcePath: String,
    recordingMetadataPath: String? = nil,
    actionEvents: [PromoActionEvent]? = nil,
    trimStart: Double? = nil,
    trimEnd: Double? = nil,
    speedSegments: [PromoSpeedSegment]? = nil,
    zoomSegments: [ZoomSegment]? = nil,
    autoZoom: PromoAutoZoomOptions? = nil,
    canvas: PromoCanvasSpec? = nil,
    overlays: PromoOverlaySpec? = nil,
    outputPath: String? = nil,
    codec: PromoCodec = .auto,
    quality: PromoQuality = .high,
    fps: Int? = nil,
    fastStart: Bool = true,
    audioMode: PromoAudioMode = .keep,
    gifOutputPath: String? = nil,
    gifFps: Int? = 15,
    gifMaxWidth: Int? = 960,
    gifDedupe: Bool? = true,
    contactSheetPath: String? = nil,
    contactSheetColumns: Int? = 4,
    contactSheetRows: Int? = 3,
    contactSheetWidth: Int? = 1440
  ) {
    self.sourcePath = sourcePath
    self.recordingMetadataPath = recordingMetadataPath
    self.actionEvents = actionEvents
    self.trimStart = trimStart
    self.trimEnd = trimEnd
    self.speedSegments = speedSegments
    self.zoomSegments = zoomSegments
    self.autoZoom = autoZoom
    self.canvas = canvas
    self.overlays = overlays
    self.outputPath = outputPath
    self.codec = codec
    self.quality = quality
    self.fps = fps
    self.fastStart = fastStart
    self.audioMode = audioMode
    self.gifOutputPath = gifOutputPath
    self.gifFps = gifFps
    self.gifMaxWidth = gifMaxWidth
    self.gifDedupe = gifDedupe
    self.contactSheetPath = contactSheetPath
    self.contactSheetColumns = contactSheetColumns
    self.contactSheetRows = contactSheetRows
    self.contactSheetWidth = contactSheetWidth
  }

  private enum CodingKeys: String, CodingKey {
    case sourcePath, recordingMetadataPath, actionEvents
    case trimStart, trimEnd, speedSegments, zoomSegments, autoZoom
    case canvas, overlays
    case outputPath, codec, quality, fps, fastStart, audioMode
    case gifOutputPath, gifFps, gifMaxWidth, gifDedupe
    case contactSheetPath, contactSheetColumns, contactSheetRows, contactSheetWidth
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.init(
      sourcePath: try c.decode(String.self, forKey: .sourcePath),
      recordingMetadataPath: try c.decodeIfPresent(String.self, forKey: .recordingMetadataPath),
      actionEvents: try c.decodeIfPresent([PromoActionEvent].self, forKey: .actionEvents),
      trimStart: try c.decodeIfPresent(Double.self, forKey: .trimStart),
      trimEnd: try c.decodeIfPresent(Double.self, forKey: .trimEnd),
      speedSegments: try c.decodeIfPresent([PromoSpeedSegment].self, forKey: .speedSegments),
      zoomSegments: try c.decodeIfPresent([ZoomSegment].self, forKey: .zoomSegments),
      autoZoom: try c.decodeIfPresent(PromoAutoZoomOptions.self, forKey: .autoZoom),
      canvas: try c.decodeIfPresent(PromoCanvasSpec.self, forKey: .canvas),
      overlays: try c.decodeIfPresent(PromoOverlaySpec.self, forKey: .overlays),
      outputPath: try c.decodeIfPresent(String.self, forKey: .outputPath),
      codec: try c.decodeIfPresent(PromoCodec.self, forKey: .codec) ?? .auto,
      quality: try c.decodeIfPresent(PromoQuality.self, forKey: .quality) ?? .high,
      fps: try c.decodeIfPresent(Int.self, forKey: .fps),
      fastStart: try c.decodeIfPresent(Bool.self, forKey: .fastStart) ?? true,
      audioMode: try c.decodeIfPresent(PromoAudioMode.self, forKey: .audioMode) ?? .keep,
      gifOutputPath: try c.decodeIfPresent(String.self, forKey: .gifOutputPath),
      gifFps: try c.decodeIfPresent(Int.self, forKey: .gifFps),
      gifMaxWidth: try c.decodeIfPresent(Int.self, forKey: .gifMaxWidth),
      gifDedupe: try c.decodeIfPresent(Bool.self, forKey: .gifDedupe),
      contactSheetPath: try c.decodeIfPresent(String.self, forKey: .contactSheetPath),
      contactSheetColumns: try c.decodeIfPresent(Int.self, forKey: .contactSheetColumns),
      contactSheetRows: try c.decodeIfPresent(Int.self, forKey: .contactSheetRows),
      contactSheetWidth: try c.decodeIfPresent(Int.self, forKey: .contactSheetWidth)
    )
  }
}

nonisolated struct PromoRenderResult: Codable, Equatable, Sendable {
  let outputPath: String?
  let gifPath: String?
  let contactSheetPath: String?
  let durationSeconds: Double
  let width: Int
  let height: Int
  let fps: Double
  let codec: String
  let fileSizeBytes: Int64?
  let gifSizeBytes: Int64?
  let frameCount: Int
  let zoomSegmentCount: Int
  let renderTimeMs: Int
  let keyFrames: [PromoCameraKeyframe]
}

nonisolated enum PromoRenderError: Error, LocalizedError, Sendable {
  case missingOutputs
  case sourceNotFound(String)
  case invalidVideo(String)
  case invalidTrimRange
  case readerFailed(String)
  case writerFailed(String)

  var errorDescription: String? {
    switch self {
    case .missingOutputs:
      return "At least one output (outputPath, gifOutputPath, or contactSheetPath) must be specified."
    case .sourceNotFound(let path):
      return "Source video not found at \(path)."
    case .invalidVideo(let detail):
      return "Invalid source video: \(detail)"
    case .invalidTrimRange:
      return "Trim range has zero or negative duration."
    case .readerFailed(let detail):
      return "AVAssetReader failed: \(detail)"
    case .writerFailed(let detail):
      return "AVAssetWriter failed: \(detail)"
    }
  }
}

// MARK: - PromoRenderEngine

nonisolated enum PromoRenderEngine {

  private struct ResolvedCanvasLayout {
    let canvasSize: CGSize
    let videoRect: CGRect
    let cornerRadius: CGFloat
    let hasStyledBackdrop: Bool
    let shadowIntensity: Double
    let frameBorderOpacity: Double
  }

  /// Render a studio promo MP4/MOV, optional deduplicated GIF, and optional visual QA contact sheet.
  /// Runs completely off MainActor on Metal + VideoToolbox hardware.
  static func render(
    spec: PromoRenderSpec,
    onProgress: (@Sendable (Double) -> Void)? = nil
  ) async throws -> PromoRenderResult {
    let wallStart = CFAbsoluteTimeGetCurrent()

    guard spec.outputPath != nil || spec.gifOutputPath != nil || spec.contactSheetPath != nil else {
      throw PromoRenderError.missingOutputs
    }

    let sourceURL = URL(fileURLWithPath: spec.sourcePath)
    guard FileManager.default.fileExists(atPath: sourceURL.path) else {
      throw PromoRenderError.sourceNotFound(spec.sourcePath)
    }

    let asset = AVURLAsset(url: sourceURL)
    let rawDuration = try await asset.load(.duration)
    let sourceDuration = CMTimeGetSeconds(rawDuration)
    guard sourceDuration > 0.01, sourceDuration.isFinite else {
      throw PromoRenderError.invalidVideo("Duration is zero or invalid.")
    }

    guard let sourceVideoTrack = try await asset.loadTracks(withMediaType: .video).first else {
      throw PromoRenderError.invalidVideo("Missing video track.")
    }

    let naturalSize = try await sourceVideoTrack.load(.naturalSize)
    let preferredTransform = try await sourceVideoTrack.load(.preferredTransform)
    let nominalFPS = try await sourceVideoTrack.load(.nominalFrameRate)
    let transformedRect = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
    let displaySize = CGSize(
      width: max(abs(transformedRect.width), 2),
      height: max(abs(transformedRect.height), 2)
    )

    let trimStart = max(0, min(spec.trimStart ?? 0, sourceDuration))
    let trimEnd = max(trimStart, min(spec.trimEnd ?? sourceDuration, sourceDuration))
    let trimmedDuration = trimEnd - trimStart
    guard trimmedDuration > 0.02 else {
      throw PromoRenderError.invalidTrimRange
    }

    // Build SpeedTimeMap (completely nonisolated).
    let speedIntervals: [SpeedTimeMap.RateInterval] = (spec.speedSegments ?? []).map {
      SpeedTimeMap.RateInterval(
        startTime: $0.startTime,
        duration: $0.duration,
        rate: $0.rate,
        isEnabled: $0.isEnabled
      )
    }
    let speedMap = SpeedTimeMap(intervals: speedIntervals, trimStart: trimStart, trimEnd: trimEnd)
    let outputDuration = max(speedMap.scaledDuration, 0.02)

    // Load optional RecordingMetadata JSON (tolerates extra fields via standard Codable)
    // and automatically merge recorded click/keystroke/focus events with explicit actionEvents.
    let metadata: RecordingMetadata? = loadMetadata(path: spec.recordingMetadataPath)
    let combinedSourceActions = mergeActionEvents(
      explicit: spec.actionEvents ?? [],
      from: metadata
    )

    // Remap action events, mouse samples, and explicit zoom segments onto the output timeline.
    let mappedActions = remapActionEvents(
      combinedSourceActions,
      trimStart: trimStart,
      trimEnd: trimEnd,
      speedMap: speedMap
    )
    let mappedMouseSamples = remapMouseSamples(
      metadata?.mouseSamples ?? [],
      trimStart: trimStart,
      trimEnd: trimEnd,
      speedMap: speedMap
    )
    let mappedZoomSegments = remapZoomSegments(
      spec.zoomSegments ?? [],
      trimStart: trimStart,
      trimEnd: trimEnd,
      speedMap: speedMap
    )

    // Resolve auto-zoom behavior: default enabled when actionEvents exist and autoZoom wasn't disabled.
    let resolvedAutoZoom: PromoAutoZoomOptions
    if let explicitAuto = spec.autoZoom {
      resolvedAutoZoom = explicitAuto
    } else if !mappedActions.isEmpty {
      resolvedAutoZoom = .default
    } else {
      resolvedAutoZoom = .disabled
    }

    let cameraTrack = PromoCameraPlanner.plan(
      duration: outputDuration,
      actionEvents: mappedActions,
      explicitZoomSegments: mappedZoomSegments,
      mouseSamples: mappedMouseSamples,
      coordinateSpace: metadata?.coordinateSpace ?? .topLeftNormalized,
      autoZoom: resolvedAutoZoom
    )

    let pointerPath = PromoCameraPlanner.buildPointerPath(
      actionEvents: mappedActions,
      mouseSamples: mappedMouseSamples,
      coordinateSpace: metadata?.coordinateSpace ?? .topLeftNormalized
    )

    // Resolve overlays.
    let overlaySpec = spec.overlays ?? .default
    let clickEvents = mappedActions.filter { $0.isClickLike && $0.hasCoordinates }
    let keystrokeEvents = mappedActions.filter {
      $0.kind == .keystroke && !(($0.keys ?? $0.label ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    let enableClickRipples = overlaySpec.clickRipples ?? !clickEvents.isEmpty
    let enableKeystrokeHud = overlaySpec.keystrokeHud ?? !keystrokeEvents.isEmpty
    let enableSmoothCursor = overlaySpec.smoothCursor && !pointerPath.isEmpty
    let activeTitleCard = overlaySpec.titleCard
    let hasActiveOverlays = (enableClickRipples && !clickEvents.isEmpty)
      || (enableKeystrokeHud && !keystrokeEvents.isEmpty)
      || enableSmoothCursor
      || (activeTitleCard != nil)

    // Resolve canvas layout (guaranteed even dimensions, preserving exact aspect ratio WITH padding).
    let canvasSpec = spec.canvas ?? PromoCanvasSpec(
      aspectRatio: .original,
      background: .none,
      padding: 0,
      cornerRadius: 0,
      shadowIntensity: 0,
      frameBorderOpacity: 0
    )
    let layout = computeCanvasLayout(sourceSize: displaySize, canvas: canvasSpec)

    // Resolve target FPS (default source FPS capped at 60).
    let detectedFPS = nominalFPS > 0.5 ? Double(nominalFPS) : 30.0
    let targetFPS = Double(max(1, min(spec.fps ?? Int(detectedFPS.rounded()), 60)))

    // Fast path: trim-only passthrough when no visual, speed, camera, audio, codec, or FPS edits apply.
    let canPassthrough = spec.outputPath != nil
      && !layout.hasStyledBackdrop
      && abs(layout.canvasSize.width - displaySize.width) < 1.5
      && abs(layout.canvasSize.height - displaySize.height) < 1.5
      && speedMap.isIdentity
      && cameraTrack.isIdentity
      && !hasActiveOverlays
      && spec.codec == .auto
      && spec.fps == nil
      && spec.audioMode == .keep

    if canPassthrough, let outputPath = spec.outputPath {
      let outputURL = URL(fileURLWithPath: outputPath)
      if let passthroughResult = try await tryPassthroughFastPath(
        asset: asset,
        spec: spec,
        outputURL: outputURL,
        trimStart: trimStart,
        trimEnd: trimEnd,
        displaySize: displaySize,
        fps: targetFPS,
        actionEvents: mappedActions,
        wallStart: wallStart,
        onProgress: onProgress
      ) {
        return passthroughResult
      }
    }

    // Full Metal + VideoToolbox hardware render pipeline.
    let renderOutput = try await Task.detached(priority: .userInitiated) {
      try await Self.executeHardwarePipeline(
        asset: asset,
        sourceVideoTrack: sourceVideoTrack,
        preferredTransform: preferredTransform,
        displaySize: displaySize,
        trimStart: trimStart,
        trimEnd: trimEnd,
        speedMap: speedMap,
        outputDuration: outputDuration,
        targetFPS: targetFPS,
        canvasSpec: canvasSpec,
        layout: layout,
        cameraTrack: cameraTrack,
        pointerPath: pointerPath,
        clickEvents: enableClickRipples ? clickEvents : [],
        keystrokeEvents: enableKeystrokeHud ? keystrokeEvents : [],
        enableSmoothCursor: enableSmoothCursor,
        titleCard: activeTitleCard,
        mappedActions: mappedActions,
        spec: spec,
        wallStart: wallStart,
        onProgress: onProgress
      )
    }.value

    return renderOutput
  }

  // MARK: - Passthrough Fast Path

  private static func tryPassthroughFastPath(
    asset: AVAsset,
    spec: PromoRenderSpec,
    outputURL: URL,
    trimStart: Double,
    trimEnd: Double,
    displaySize: CGSize,
    fps: Double,
    actionEvents: [PromoActionEvent],
    wallStart: CFAbsoluteTime,
    onProgress: (@Sendable (Double) -> Void)?
  ) async throws -> PromoRenderResult? {
    let fileType = avFileType(for: outputURL)
    guard let session = AVAssetExportSession(
      asset: asset,
      presetName: AVAssetExportPresetPassthrough
    ), session.supportedFileTypes.contains(fileType) else {
      return nil
    }

    try FileManager.default.createDirectory(
      at: outputURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    try? FileManager.default.removeItem(at: outputURL)

    session.outputURL = outputURL
    session.outputFileType = fileType
    session.shouldOptimizeForNetworkUse = spec.fastStart
    session.timeRange = CMTimeRange(
      start: CMTime(seconds: trimStart, preferredTimescale: 600),
      end: CMTime(seconds: trimEnd, preferredTimescale: 600)
    )

    await session.export()
    guard session.status == .completed else {
      return nil
    }

    onProgress?(0.75)

    var gifPath: String?
    var gifSizeBytes: Int64?
    if let requestedGifPath = spec.gifOutputPath {
      let gifURL = URL(fileURLWithPath: requestedGifPath)
      let gifResult = try await GIFConverter.convertVideo(
        at: outputURL,
        to: gifURL,
        fps: spec.gifFps ?? 15,
        maxWidth: spec.gifMaxWidth ?? 960,
        loopCount: 0,
        dedupeStaticFrames: spec.gifDedupe ?? true
      )
      gifPath = gifResult.outputURL.path
      gifSizeBytes = gifResult.fileSizeBytes
    }

    var contactSheetPath: String?
    if let requestedSheetPath = spec.contactSheetPath {
      let sheetURL = URL(fileURLWithPath: requestedSheetPath)
      let markers = contactSheetMarkers(from: actionEvents)
      let sheet = try await VideoQAService.generateContactSheet(
        videoURL: outputURL,
        outputURL: sheetURL,
        columns: spec.contactSheetColumns ?? 4,
        rows: spec.contactSheetRows ?? 3,
        width: spec.contactSheetWidth ?? 1440,
        markers: markers
      )
      contactSheetPath = sheet.outputURL?.path
    }

    onProgress?(1.0)

    let duration = trimEnd - trimStart
    let fileSizeBytes = fileSize(at: outputURL)
    let elapsedMs = Int(((CFAbsoluteTimeGetCurrent() - wallStart) * 1000).rounded())

    return PromoRenderResult(
      outputPath: outputURL.path,
      gifPath: gifPath,
      contactSheetPath: contactSheetPath,
      durationSeconds: duration,
      width: Int(displaySize.width.rounded()),
      height: Int(displaySize.height.rounded()),
      fps: fps,
      codec: "passthrough",
      fileSizeBytes: fileSizeBytes,
      gifSizeBytes: gifSizeBytes,
      frameCount: max(Int((duration * fps).rounded()), 1),
      zoomSegmentCount: 0,
      renderTimeMs: elapsedMs,
      keyFrames: []
    )
  }

  // MARK: - Hardware Metal + VideoToolbox Pipeline

  private static func executeHardwarePipeline(
    asset: AVAsset,
    sourceVideoTrack: AVAssetTrack,
    preferredTransform: CGAffineTransform,
    displaySize: CGSize,
    trimStart: Double,
    trimEnd: Double,
    speedMap: SpeedTimeMap,
    outputDuration: Double,
    targetFPS: Double,
    canvasSpec: PromoCanvasSpec,
    layout: ResolvedCanvasLayout,
    cameraTrack: PromoCameraTrack,
    pointerPath: [AutoFocusCameraSample],
    clickEvents: [PromoActionEvent],
    keystrokeEvents: [PromoActionEvent],
    enableSmoothCursor: Bool,
    titleCard: PromoTitleOverlay?,
    mappedActions: [PromoActionEvent],
    spec: PromoRenderSpec,
    wallStart: CFAbsoluteTime,
    onProgress: (@Sendable (Double) -> Void)?
  ) async throws -> PromoRenderResult {
    // 1. Build trimmed + speed-scaled AVMutableComposition for reading video & mixed pitch-preserved audio.
    let composition = AVMutableComposition()
    let trimTimeRange = CMTimeRange(
      start: CMTime(seconds: trimStart, preferredTimescale: 600),
      end: CMTime(seconds: trimEnd, preferredTimescale: 600)
    )

    guard let compVideoTrack = composition.addMutableTrack(
      withMediaType: .video,
      preferredTrackID: kCMPersistentTrackID_Invalid
    ) else {
      throw PromoRenderError.readerFailed("Unable to create composition video track.")
    }
    try compVideoTrack.insertTimeRange(trimTimeRange, of: sourceVideoTrack, at: .zero)
    compVideoTrack.preferredTransform = preferredTransform

    if !speedMap.isIdentity {
      applySpeedScaling(to: compVideoTrack, map: speedMap)
    }

    // Prepare single-pass audio mixdown with .spectral pitch preservation when keeping audio.
    var compAudioTracks: [AVMutableCompositionTrack] = []
    var audioMix: AVMutableAudioMix?
    if spec.outputPath != nil && spec.audioMode == .keep {
      let sourceAudioTracks = try await asset.loadTracks(withMediaType: .audio)
      for srcAudio in sourceAudioTracks {
        guard let compAudio = composition.addMutableTrack(
          withMediaType: .audio,
          preferredTrackID: kCMPersistentTrackID_Invalid
        ) else { continue }
        try compAudio.insertTimeRange(trimTimeRange, of: srcAudio, at: .zero)
        if !speedMap.isIdentity {
          applySpeedScaling(to: compAudio, map: speedMap)
        }
        compAudioTracks.append(compAudio)
      }

      if !compAudioTracks.isEmpty && !speedMap.isIdentity {
        let mix = AVMutableAudioMix()
        mix.inputParameters = compAudioTracks.map { track in
          let params = AVMutableAudioMixInputParameters(track: track)
          params.audioTimePitchAlgorithm = .spectral
          return params
        }
        audioMix = mix
      }
    }

    // 2. Setup AVAssetReader for sequential hardware decoding.
    let reader = try AVAssetReader(asset: composition)
    let readerVideoSettings: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    let videoReaderOutput = AVAssetReaderTrackOutput(
      track: compVideoTrack,
      outputSettings: readerVideoSettings
    )
    videoReaderOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(videoReaderOutput) else {
      throw PromoRenderError.readerFailed("Cannot attach video track output.")
    }
    reader.add(videoReaderOutput)

    var audioReaderOutput: AVAssetReaderAudioMixOutput?
    if !compAudioTracks.isEmpty {
      let pcmSettings: [String: Any] = [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVSampleRateKey: 48_000,
        AVNumberOfChannelsKey: 2,
        AVLinearPCMBitDepthKey: 16,
        AVLinearPCMIsFloatKey: false,
        AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsNonInterleaved: false,
      ]
      let mixOutput = AVAssetReaderAudioMixOutput(
        audioTracks: compAudioTracks,
        audioSettings: pcmSettings
      )
      mixOutput.audioMix = audioMix
      mixOutput.alwaysCopiesSampleData = false
      if reader.canAdd(mixOutput) {
        reader.add(mixOutput)
        audioReaderOutput = mixOutput
      }
    }

    // 3. Pre-bake static GPU textures ONCE (background + drop shadow, rounded mask, glass bezel, cursor, title card).
    let prebaked = prebakeStudioAssets(
      canvasSpec: canvasSpec,
      layout: layout,
      enableSmoothCursor: enableSmoothCursor,
      titleCard: titleCard
    )

    // 4. Configure optional streaming GIF writer (O(1) RAM, runs in-flight with zero second decode!).
    let gifFPS = max(1, min(spec.gifFps ?? 15, 60))
    let gifStep = 1.0 / Double(gifFPS)
    let gifMaxWidth = max(64, spec.gifMaxWidth ?? 960)
    let gifScale = min(1.0, CGFloat(gifMaxWidth) / max(layout.canvasSize.width, 1))
    let gifWidth = max(Int((layout.canvasSize.width * gifScale).rounded()), 2)
    let gifHeight = max(Int((layout.canvasSize.height * gifScale).rounded()), 2)
    let gifBounds = CGRect(x: 0, y: 0, width: gifWidth, height: gifHeight)

    var gifWriter: StreamingGIFWriter?
    let gifURL: URL? = spec.gifOutputPath.map { URL(fileURLWithPath: $0) }
    if let gifURL {
      let expectedGifFrames = max(Int(ceil(outputDuration * Double(gifFPS))) + 16, 2)
      gifWriter = try StreamingGIFWriter(
        outputURL: gifURL,
        expectedMaxFrames: expectedGifFrames,
        loopCount: 0,
        dedupeStaticFrames: spec.gifDedupe ?? true
      )
    }

    // 5. Configure optional AVAssetWriter for hardware H.264/HEVC encoding.
    let outputURL: URL? = spec.outputPath.map { URL(fileURLWithPath: $0) }
    var assetWriter: AVAssetWriter?
    var videoWriterInput: AVAssetWriterInput?
    var pixelBufferAdaptor: AVAssetWriterInputPixelBufferAdaptor?
    var audioWriterInput: AVAssetWriterInput?
    var resolvedCodecName = "none"

    let outW = Int(layout.canvasSize.width.rounded())
    let outH = Int(layout.canvasSize.height.rounded())

    if let outputURL {
      try FileManager.default.createDirectory(
        at: outputURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      try? FileManager.default.removeItem(at: outputURL)

      let fileType = avFileType(for: outputURL)
      let writer = try AVAssetWriter(outputURL: outputURL, fileType: fileType)
      writer.shouldOptimizeForNetworkUse = spec.fastStart

      let avCodec = spec.codec.resolvedAVCodec(for: outputURL)
      resolvedCodecName = spec.codec.canonicalName(for: outputURL)
      let compressionProps = spec.quality.exportQuality.videoCompressionProperties(
        width: outW,
        height: outH,
        fps: targetFPS,
        codec: avCodec
      )
      let videoSettings: [String: Any] = [
        AVVideoCodecKey: avCodec,
        AVVideoWidthKey: outW,
        AVVideoHeightKey: outH,
        AVVideoCompressionPropertiesKey: compressionProps,
      ]

      let vInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
      vInput.expectsMediaDataInRealTime = false
      guard writer.canAdd(vInput) else {
        throw PromoRenderError.writerFailed("Cannot add video input to AVAssetWriter.")
      }
      writer.add(vInput)

      let sourcePixelBufferAttributes: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: outW,
        kCVPixelBufferHeightKey as String: outH,
        kCVPixelBufferMetalCompatibilityKey as String: true,
        kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
      ]
      let adaptor = AVAssetWriterInputPixelBufferAdaptor(
        assetWriterInput: vInput,
        sourcePixelBufferAttributes: sourcePixelBufferAttributes
      )

      if audioReaderOutput != nil {
        let aacSettings: [String: Any] = [
          AVFormatIDKey: kAudioFormatMPEG4AAC,
          AVSampleRateKey: 48_000,
          AVNumberOfChannelsKey: 2,
          AVEncoderBitRateKey: 192_000,
        ]
        let aInput = AVAssetWriterInput(mediaType: .audio, outputSettings: aacSettings)
        aInput.expectsMediaDataInRealTime = false
        if writer.canAdd(aInput) {
          writer.add(aInput)
          audioWriterInput = aInput
        }
      }

      assetWriter = writer
      videoWriterInput = vInput
      pixelBufferAdaptor = adaptor
    }

    // If contact sheet is requested WITHOUT an MP4 output, sample frames in-flight during render!
    let captureContactSheetInFlight = (spec.contactSheetPath != nil && outputURL == nil)
    let sheetCols = max(1, spec.contactSheetColumns ?? 4)
    let sheetRows = max(1, spec.contactSheetRows ?? 3)
    let sheetSlotCount = sheetCols * sheetRows
    let inFlightSheetTargets: [Double] = captureContactSheetInFlight
      ? (0..<sheetSlotCount).map { idx in
          let frac = sheetSlotCount == 1 ? 0.5 : (0.03 + 0.94 * Double(idx) / Double(sheetSlotCount - 1))
          return outputDuration * frac
        }
      : []

    // 6. Start reading and writing!
    guard reader.startReading() else {
      throw PromoRenderError.readerFailed(reader.error?.localizedDescription ?? "Unknown startReading failure.")
    }
    defer {
      if reader.status == .reading {
        reader.cancelReading()
      }
    }

    let totalOutputFrames = max(Int(ceil(outputDuration * targetFPS)), 1)
    let timescale = Int32(max(Int(targetFPS.rounded()), 1)) * 1000
    let canvasBounds = CGRect(x: 0, y: 0, width: outW, height: outH)

    let renderState = FramePumpState(
      videoReaderOutput: videoReaderOutput,
      preferredTransform: preferredTransform,
      layout: layout,
      canvasBounds: canvasBounds,
      prebaked: prebaked,
      cameraTrack: cameraTrack,
      pointerPath: pointerPath,
      clickEvents: clickEvents,
      keystrokeEvents: keystrokeEvents,
      enableSmoothCursor: enableSmoothCursor,
      titleCard: titleCard,
      targetFPS: targetFPS,
      timescale: timescale,
      totalOutputFrames: totalOutputFrames,
      outputDuration: outputDuration,
      gifWriter: gifWriter,
      gifStep: gifStep,
      gifBounds: gifBounds,
      inFlightSheetTargets: inFlightSheetTargets,
      onProgress: onProgress
    )

    let renderedFrameCount: Int
    if let writer = assetWriter, let vInput = videoWriterInput, let adaptor = pixelBufferAdaptor {
      guard writer.startWriting() else {
        throw PromoRenderError.writerFailed(writer.error?.localizedDescription ?? "startWriting failed.")
      }
      writer.startSession(atSourceTime: .zero)

      try await pumpReaderToWriter(
        writer: writer,
        videoInput: vInput,
        pixelBufferAdaptor: adaptor,
        audioOutput: audioReaderOutput,
        audioInput: audioWriterInput,
        state: renderState
      )

      await writer.finishWriting()
      if writer.status != .completed {
        throw PromoRenderError.writerFailed(writer.error?.localizedDescription ?? "Writer status \(writer.status.rawValue)")
      }
      renderedFrameCount = renderState.framesWritten
    } else {
      // GIF-only / Contact-sheet-only headless Metal render pass (no AVAssetWriter overhead!).
      renderedFrameCount = try renderHeadlessWithoutVideoFile(state: renderState)
    }

    // 7. Finalize optional streaming GIF.
    var finalGifPath: String?
    var gifSizeBytes: Int64?
    if let gifWriter, let gifURL {
      _ = try gifWriter.finalize()
      finalGifPath = gifURL.path
      gifSizeBytes = fileSize(at: gifURL)
    }

    // 8. Generate optional visual QA contact sheet.
    var finalContactSheetPath: String?
    if let requestedSheetPath = spec.contactSheetPath {
      let sheetURL = URL(fileURLWithPath: requestedSheetPath)
      let markers = contactSheetMarkers(from: mappedActions)
      if let outputURL {
        let sheet = try await VideoQAService.generateContactSheet(
          videoURL: outputURL,
          outputURL: sheetURL,
          columns: spec.contactSheetColumns ?? 4,
          rows: spec.contactSheetRows ?? 3,
          width: spec.contactSheetWidth ?? 1440,
          markers: markers
        )
        finalContactSheetPath = sheet.outputURL?.path
      } else if !renderState.capturedSheetFrames.isEmpty {
        let sheet = try VideoQAService.composeContactSheet(
          frames: renderState.capturedSheetFrames,
          videoDuration: outputDuration,
          headerTitle: "\(URL(fileURLWithPath: spec.sourcePath).lastPathComponent)  •  \(outW)×\(outH)  •  \(VideoQAService.formatTimestamp(outputDuration))",
          columns: sheetCols,
          rows: sheetRows,
          width: spec.contactSheetWidth ?? 1440,
          outputURL: sheetURL
        )
        finalContactSheetPath = sheet.outputURL?.path
      }
    }

    onProgress?(1.0)

    let fileSizeBytes = outputURL.flatMap(fileSize(at:))
    let elapsedMs = Int(((CFAbsoluteTimeGetCurrent() - wallStart) * 1000).rounded())

    return PromoRenderResult(
      outputPath: outputURL?.path,
      gifPath: finalGifPath,
      contactSheetPath: finalContactSheetPath,
      durationSeconds: outputDuration,
      width: outW,
      height: outH,
      fps: targetFPS,
      codec: resolvedCodecName,
      fileSizeBytes: fileSizeBytes,
      gifSizeBytes: gifSizeBytes,
      frameCount: renderedFrameCount,
      zoomSegmentCount: cameraTrack.segmentCount,
      renderTimeMs: elapsedMs,
      keyFrames: cameraTrack.keyframes
    )
  }

  // MARK: - Concurrent Video + Audio Interleaved Pump (Zero Deadlocks)

  private final class ErrorBox: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock<Error?>(initialState: nil)
    var error: Error? { lock.withLock { $0 } }
    func setIfNil(_ err: Error) {
      lock.withLock { current in
        if current == nil { current = err }
      }
    }
  }

  private final class FramePumpState: @unchecked Sendable {
    let videoReaderOutput: AVAssetReaderTrackOutput
    let preferredTransform: CGAffineTransform
    let layout: ResolvedCanvasLayout
    let canvasBounds: CGRect
    let prebaked: PrebakedStudioAssets
    let cameraTrack: PromoCameraTrack
    let pointerPath: [AutoFocusCameraSample]
    let clickEvents: [PromoActionEvent]
    let keystrokeEvents: [PromoActionEvent]
    let enableSmoothCursor: Bool
    let titleCard: PromoTitleOverlay?
    let targetFPS: Double
    let timescale: Int32
    let totalOutputFrames: Int
    let outputDuration: Double
    let gifWriter: StreamingGIFWriter?
    let gifStep: Double
    let gifBounds: CGRect
    let inFlightSheetTargets: [Double]
    let onProgress: (@Sendable (Double) -> Void)?

    // Mutable state confined strictly to the single serial videoQueue!
    var frameIndex: Int = 0
    var framesWritten: Int = 0
    var currentSourceBuffer: CVPixelBuffer?
    var pendingNextSample: CMSampleBuffer?
    var pendingNextPTS: Double = -.greatestFiniteMagnitude
    var readerExhausted: Bool = false
    var nextGifTime: Double = 0
    var lastGifEmitTime: Double = 0
    var hasEmittedGifFrame: Bool = false
    var nextSheetTargetIdx: Int = 0
    var capturedSheetFrames: [(timestamp: Double, image: CGImage, label: String?)] = []
    var keystrokePillCache: [String: CIImage] = [:]
    var lastReportedProgress: Double = -1

    init(
      videoReaderOutput: AVAssetReaderTrackOutput,
      preferredTransform: CGAffineTransform,
      layout: ResolvedCanvasLayout,
      canvasBounds: CGRect,
      prebaked: PrebakedStudioAssets,
      cameraTrack: PromoCameraTrack,
      pointerPath: [AutoFocusCameraSample],
      clickEvents: [PromoActionEvent],
      keystrokeEvents: [PromoActionEvent],
      enableSmoothCursor: Bool,
      titleCard: PromoTitleOverlay?,
      targetFPS: Double,
      timescale: Int32,
      totalOutputFrames: Int,
      outputDuration: Double,
      gifWriter: StreamingGIFWriter?,
      gifStep: Double,
      gifBounds: CGRect,
      inFlightSheetTargets: [Double],
      onProgress: (@Sendable (Double) -> Void)?
    ) {
      self.videoReaderOutput = videoReaderOutput
      self.preferredTransform = preferredTransform
      self.layout = layout
      self.canvasBounds = canvasBounds
      self.prebaked = prebaked
      self.cameraTrack = cameraTrack
      self.pointerPath = pointerPath
      self.clickEvents = clickEvents
      self.keystrokeEvents = keystrokeEvents
      self.enableSmoothCursor = enableSmoothCursor
      self.titleCard = titleCard
      self.targetFPS = targetFPS
      self.timescale = timescale
      self.totalOutputFrames = totalOutputFrames
      self.outputDuration = outputDuration
      self.gifWriter = gifWriter
      self.gifStep = gifStep
      self.gifBounds = gifBounds
      self.inFlightSheetTargets = inFlightSheetTargets
      self.onProgress = onProgress
    }

    /// Pull sequential decoded source frames until we have the latest frame at or before `targetTime`.
    func sourcePixelBuffer(at targetTime: Double) -> CVPixelBuffer? {
      if pendingNextSample == nil && !readerExhausted {
        fetchNextSample()
      }

      while let nextSample = pendingNextSample, pendingNextPTS <= targetTime + 0.0005 {
        if let pixelBuffer = CMSampleBufferGetImageBuffer(nextSample) {
          currentSourceBuffer = pixelBuffer
        }
        pendingNextSample = nil
        fetchNextSample()
      }

      if let current = currentSourceBuffer {
        return current
      }

      // First frame may have a slightly positive presentation timestamp (e.g. 0.016s).
      if let nextSample = pendingNextSample, let pixelBuffer = CMSampleBufferGetImageBuffer(nextSample) {
        currentSourceBuffer = pixelBuffer
        return pixelBuffer
      }
      return nil
    }

    private func fetchNextSample() {
      guard !readerExhausted else { return }
      while true {
        guard let sample = videoReaderOutput.copyNextSampleBuffer() else {
          readerExhausted = true
          pendingNextSample = nil
          return
        }
        let pts = CMSampleBufferGetPresentationTimeStamp(sample).seconds
        if pts.isFinite && CMSampleBufferGetImageBuffer(sample) != nil {
          pendingNextSample = sample
          pendingNextPTS = pts
          return
        }
      }
    }

    func composeFrame(sourceBuffer: CVPixelBuffer, at time: Double) -> CIImage {
      var sourceCI = CIImage(cvPixelBuffer: sourceBuffer)
      if !preferredTransform.isIdentity {
        sourceCI = VideoEditorMetalContext.applyingPreferredTransform(preferredTransform, to: sourceCI)
      }

      let sourceSize = sourceCI.extent.size
      let cameraState = cameraTrack.evaluate(at: time)
      let videoRect = layout.videoRect

      // 1. Zoom + map video cleanly onto videoRect (clamped to extent to eliminate edge haloing).
      let positionedVideo: CIImage
      if cameraState.zoomLevel > 1.0001 {
        let cropRect = ZoomCalculator.calculateCropRect(
          center: cameraState.center,
          zoomLevel: cameraState.zoomLevel,
          frameSize: sourceSize
        )
        let scaleX = videoRect.width / max(cropRect.width, 1)
        let scaleY = videoRect.height / max(cropRect.height, 1)
        positionedVideo = sourceCI
          .cropped(to: cropRect)
          .clampedToExtent()
          .transformed(by: CGAffineTransform(translationX: -cropRect.origin.x, y: -cropRect.origin.y))
          .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
          .transformed(by: CGAffineTransform(translationX: videoRect.origin.x, y: videoRect.origin.y))
      } else {
        let scaleX = videoRect.width / max(sourceSize.width, 1)
        let scaleY = videoRect.height / max(sourceSize.height, 1)
        positionedVideo = sourceCI
          .clampedToExtent()
          .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
          .transformed(by: CGAffineTransform(translationX: videoRect.origin.x, y: videoRect.origin.y))
      }

      // 2. Apply dynamic in-video overlays (click ripples + smooth cursor) clipped inside the rounded frame.
      var videoWithInnerOverlays = positionedVideo

      if !clickEvents.isEmpty {
        for click in clickEvents {
          let age = time - click.time
          guard age >= 0 && age <= 0.60, let normPt = click.normalizedPoint else { continue }
          if let canvasPt = mapNormalizedPointToCanvas(
            normPt,
            camera: cameraState,
            videoRect: videoRect
          ) {
            if let rippleCI = makeClickRippleCI(
              kind: click.kind,
              age: age,
              center: canvasPt,
              videoRect: videoRect
            ) {
              videoWithInnerOverlays = rippleCI.composited(over: videoWithInnerOverlays)
            }
          }
        }
      }

      if enableSmoothCursor,
         let cursorBase = prebaked.cursorCI,
         let pointerNorm = PromoCameraPlanner.evaluatePointer(at: time, in: pointerPath),
         let cursorPt = mapNormalizedPointToCanvas(pointerNorm, camera: cameraState, videoRect: videoRect)
      {
        var clickScale: CGFloat = 1.0
        for click in clickEvents {
          let age = time - click.time
          if age >= 0 && age <= 0.18 {
            let pulse = sin(.pi * (age / 0.18))
            clickScale = min(clickScale, CGFloat(1.0 - 0.16 * pulse))
          }
        }
        // Hotspot of prebaked cursor is near its top-left (x=6, y=height-6 in bottom-left CI space).
        let hotspotX = prebaked.cursorHotspot.x
        let hotspotY = prebaked.cursorHotspot.y
        let placedCursor = cursorBase
          .transformed(by: CGAffineTransform(translationX: -hotspotX, y: -hotspotY))
          .transformed(by: CGAffineTransform(scaleX: clickScale, y: clickScale))
          .transformed(by: CGAffineTransform(translationX: cursorPt.x, y: cursorPt.y))
        videoWithInnerOverlays = placedCursor.composited(over: videoWithInnerOverlays)
      }

      // 3. Composite video over pre-baked static canvas (background + drop shadow) using pre-baked rounded mask.
      var composed: CIImage
      if layout.hasStyledBackdrop, let staticCanvas = prebaked.staticCanvasCI {
        if layout.cornerRadius > 0.5,
           let mask = prebaked.roundedMaskCI,
           let blend = CIFilter(name: "CIBlendWithAlphaMask")
        {
          let bounded = videoWithInnerOverlays.cropped(to: videoRect.insetBy(dx: -2, dy: -2))
          blend.setValue(bounded, forKey: kCIInputImageKey)
          blend.setValue(staticCanvas, forKey: kCIInputBackgroundImageKey)
          blend.setValue(mask, forKey: kCIInputMaskImageKey)
          composed = (blend.outputImage ?? staticCanvas).cropped(to: canvasBounds)
        } else {
          composed = videoWithInnerOverlays
            .cropped(to: videoRect)
            .composited(over: staticCanvas)
            .cropped(to: canvasBounds)
        }

        // Crisp 1px glass bezel around rounded video frame.
        if let bezel = prebaked.bezelCI {
          composed = bezel.composited(over: composed).cropped(to: canvasBounds)
        }
      } else {
        composed = videoWithInnerOverlays.cropped(to: canvasBounds)
      }

      // 4. Composite Keystroke HUD pill (bottom-center of videoRect) if active.
      if !keystrokeEvents.isEmpty {
        if let activeKey = latestActiveKeystroke(at: time) {
          let age = time - activeKey.time
          let opacity = keystrokeHudOpacity(age: age)
          if opacity > 0.01 {
            let text = (activeKey.keys ?? activeKey.label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty, let pillCI = cachedKeystrokePillCI(for: text) {
              let pillW = pillCI.extent.width
              let pillX = videoRect.midX - pillW / 2
              let pillY = videoRect.minY + max(20, videoRect.height * 0.055)
              let faded = applyOpacity(opacity, to: pillCI)
                .transformed(by: CGAffineTransform(translationX: pillX.rounded(), y: pillY.rounded()))
              composed = faded.composited(over: composed).cropped(to: canvasBounds)
            }
          }
        }
      }

      // 5. Composite optional Title Card badge.
      if let titleCard, let titleCI = prebaked.titleCardCI {
        let age = time - titleCard.startTime
        if age >= 0 && age <= titleCard.duration {
          let fadeIn = min(max(age / 0.28, 0), 1)
          let fadeOut = min(max((titleCard.duration - age) / 0.32, 0), 1)
          let alpha = min(fadeIn, fadeOut)
          let easedRise = (1.0 - pow(1.0 - fadeIn, 3))
          let slideOffsetY = CGFloat((1.0 - easedRise) * -8.0)

          let badgeOrigin = titleCardOrigin(
            position: titleCard.position ?? "top-left",
            badgeSize: titleCI.extent.size,
            videoRect: videoRect
          )
          let placed = applyOpacity(alpha, to: titleCI).transformed(
            by: CGAffineTransform(
              translationX: badgeOrigin.x.rounded(),
              y: (badgeOrigin.y + slideOffsetY).rounded()
            )
          )
          composed = placed.composited(over: composed).cropped(to: canvasBounds)
        }
      }

      return composed.cropped(to: canvasBounds)
    }

    func feedAuxiliaryOutputs(composedCI: CIImage, time: Double) {
      let ciContext = VideoEditorMetalContext.shared
      let colorSpace = VideoEditorMetalContext.colorSpace

      // Stream into GIF writer in-flight at gifStep intervals (O(1) RAM).
      if let gifWriter, (!hasEmittedGifFrame || time + 0.0005 >= nextGifTime) {
        let scaleX = gifBounds.width / max(canvasBounds.width, 1)
        let scaleY = gifBounds.height / max(canvasBounds.height, 1)
        let scaled: CIImage
        if abs(scaleX - 1.0) > 0.001 || abs(scaleY - 1.0) > 0.001 {
          scaled = composedCI
            .clampedToExtent()
            .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
            .cropped(to: gifBounds)
        } else {
          scaled = composedCI.cropped(to: gifBounds)
        }
        if let cgImage = ciContext.createCGImage(scaled, from: gifBounds, format: .RGBA8, colorSpace: colorSpace) {
          let frameDur = hasEmittedGifFrame ? max(gifStep, time - lastGifEmitTime) : gifStep
          gifWriter.append(image: cgImage, duration: frameDur)
          hasEmittedGifFrame = true
          lastGifEmitTime = time
          while nextGifTime <= time + 0.0005 {
            nextGifTime += gifStep
          }
        }
      }

      // Capture in-flight contact sheet frames when no MP4 output was requested.
      if nextSheetTargetIdx < inFlightSheetTargets.count && time + 0.002 >= inFlightSheetTargets[nextSheetTargetIdx] {
        let thumbW = min(canvasBounds.width, 480)
        let scale = thumbW / max(canvasBounds.width, 1)
        let thumbBounds = CGRect(
          x: 0,
          y: 0,
          width: max((canvasBounds.width * scale).rounded(), 2),
          height: max((canvasBounds.height * scale).rounded(), 2)
        )
        let thumbCI = composedCI
          .clampedToExtent()
          .transformed(by: CGAffineTransform(scaleX: scale, y: scale))
          .cropped(to: thumbBounds)
        if let cgImage = ciContext.createCGImage(thumbCI, from: thumbBounds, format: .RGBA8, colorSpace: colorSpace) {
          while nextSheetTargetIdx < inFlightSheetTargets.count && time + 0.002 >= inFlightSheetTargets[nextSheetTargetIdx] {
            capturedSheetFrames.append((timestamp: inFlightSheetTargets[nextSheetTargetIdx], image: cgImage, label: nil))
            nextSheetTargetIdx += 1
          }
        }
      }
    }

    func reportProgressIfNeeded() {
      guard let onProgress else { return }
      let fraction = min(Double(frameIndex) / Double(max(totalOutputFrames, 1)), 1.0) * 0.90
      if fraction - lastReportedProgress >= 0.02 {
        lastReportedProgress = fraction
        onProgress(fraction)
      }
    }

    private func latestActiveKeystroke(at time: Double) -> PromoActionEvent? {
      var latest: PromoActionEvent?
      for ev in keystrokeEvents {
        let age = time - ev.time
        if age >= 0 && age <= 1.25 {
          latest = ev
        }
      }
      return latest
    }

    private func keystrokeHudOpacity(age: Double) -> Double {
      if age < 0 || age > 1.25 { return 0 }
      if age < 0.12 { return age / 0.12 }
      if age > 0.97 { return max(0, (1.25 - age) / 0.28) }
      return 1.0
    }

    private func cachedKeystrokePillCI(for text: String) -> CIImage? {
      if let cached = keystrokePillCache[text] {
        return cached
      }
      let pillScale = min(max(layout.videoRect.height / 720.0, 0.75), 1.8)
      guard let cgImage = PromoRenderEngine.makeKeystrokePillCGImage(text: text, scale: pillScale) else {
        return nil
      }
      let ci = CIImage(cgImage: cgImage)
      keystrokePillCache[text] = ci
      return ci
    }
  }

  private static func pumpReaderToWriter(
    writer: AVAssetWriter,
    videoInput: AVAssetWriterInput,
    pixelBufferAdaptor: AVAssetWriterInputPixelBufferAdaptor,
    audioOutput: AVAssetReaderAudioMixOutput?,
    audioInput: AVAssetWriterInput?,
    state: FramePumpState
  ) async throws {
    let errorBox = ErrorBox()
    let videoQueue = DispatchQueue(label: "com.ryancardin.cinderdeck.promo.video", qos: .userInitiated)
    let audioQueue = DispatchQueue(label: "com.ryancardin.cinderdeck.promo.audio", qos: .userInitiated)

    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      let group = DispatchGroup()

      // Pump video frames on videoQueue.
      group.enter()
      let videoFinished = OSAllocatedUnfairLock(initialState: false)
      let finishVideo: () -> Void = {
        let shouldLeave = videoFinished.withLock { done -> Bool in
          if done { return false }
          done = true
          return true
        }
        if shouldLeave {
          videoInput.markAsFinished()
          group.leave()
        }
      }

      videoInput.requestMediaDataWhenReady(on: videoQueue) {
        while videoInput.isReadyForMoreMediaData {
          if errorBox.error != nil {
            finishVideo()
            return
          }

          if state.frameIndex >= state.totalOutputFrames {
            finishVideo()
            return
          }

          let currentIndex = state.frameIndex
          let frameTime = Double(currentIndex) / state.targetFPS
          let pts = CMTime(value: Int64(currentIndex) * 1000, timescale: state.timescale)

          var appendFailed = false
          autoreleasepool {
            guard let srcBuffer = state.sourcePixelBuffer(at: frameTime) else {
              appendFailed = true
              return
            }

            guard let pool = pixelBufferAdaptor.pixelBufferPool else {
              errorBox.setIfNil(PromoRenderError.writerFailed("Missing CVPixelBufferPool."))
              appendFailed = true
              return
            }

            var outBufferRef: CVPixelBuffer?
            let status = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &outBufferRef)
            guard status == kCVReturnSuccess, let outBuffer = outBufferRef else {
              errorBox.setIfNil(PromoRenderError.writerFailed("CVPixelBufferPoolCreatePixelBuffer failed (\(status))."))
              appendFailed = true
              return
            }

            let composedCI = state.composeFrame(sourceBuffer: srcBuffer, at: frameTime)
            VideoEditorMetalContext.shared.render(
              composedCI,
              to: outBuffer,
              bounds: state.canvasBounds,
              colorSpace: VideoEditorMetalContext.colorSpace
            )

            if !pixelBufferAdaptor.append(outBuffer, withPresentationTime: pts) {
              errorBox.setIfNil(writer.error ?? PromoRenderError.writerFailed("Video frame append failed at frame \(currentIndex)."))
              appendFailed = true
              return
            }

            state.feedAuxiliaryOutputs(composedCI: composedCI, time: frameTime)
            state.framesWritten += 1
            state.frameIndex += 1
            state.reportProgressIfNeeded()
          }

          if appendFailed {
            finishVideo()
            return
          }
        }
      }

      // Pump mixed audio samples concurrently on audioQueue so AVAssetWriter never deadlocks.
      if let audioOutput, let audioInput {
        group.enter()
        let audioFinished = OSAllocatedUnfairLock(initialState: false)
        let finishAudio: () -> Void = {
          let shouldLeave = audioFinished.withLock { done -> Bool in
            if done { return false }
            done = true
            return true
          }
          if shouldLeave {
            audioInput.markAsFinished()
            group.leave()
          }
        }

        audioInput.requestMediaDataWhenReady(on: audioQueue) {
          while audioInput.isReadyForMoreMediaData {
            if errorBox.error != nil {
              finishAudio()
              return
            }
            if let sampleBuffer = audioOutput.copyNextSampleBuffer() {
              if !audioInput.append(sampleBuffer) {
                errorBox.setIfNil(writer.error ?? PromoRenderError.writerFailed("Audio sample append failed."))
                finishAudio()
                return
              }
            } else {
              finishAudio()
              return
            }
          }
        }
      }

      group.notify(queue: videoQueue) {
        if let error = errorBox.error {
          continuation.resume(throwing: error)
        } else {
          continuation.resume(returning: ())
        }
      }
    }
  }

  private static func renderHeadlessWithoutVideoFile(state: FramePumpState) throws -> Int {
    while state.frameIndex < state.totalOutputFrames {
      try Task.checkCancellation()
      let currentIndex = state.frameIndex
      let frameTime = Double(currentIndex) / state.targetFPS
      var stop = false
      autoreleasepool {
        guard let srcBuffer = state.sourcePixelBuffer(at: frameTime) else {
          stop = true
          return
        }
        let composedCI = state.composeFrame(sourceBuffer: srcBuffer, at: frameTime)
        state.feedAuxiliaryOutputs(composedCI: composedCI, time: frameTime)
        state.framesWritten += 1
        state.frameIndex += 1
        state.reportProgressIfNeeded()
      }
      if stop { break }
    }
    return state.framesWritten
  }

  // MARK: - Canvas Layout Math

  private static func computeCanvasLayout(
    sourceSize: CGSize,
    canvas: PromoCanvasSpec
  ) -> ResolvedCanvasLayout {
    let hasBackdrop = canvas.background.kind != .none || canvas.padding > 0 || canvas.aspectRatio != .original
    let rawPadding = hasBackdrop ? CGFloat(max(canvas.padding, 0)) : 0

    let rawCanvasWidth: CGFloat
    let rawCanvasHeight: CGFloat
    if let ratio = canvas.aspectRatio.ratio, ratio.width > 0, ratio.height > 0 {
      let targetAspect = ratio.width / ratio.height
      let minW = sourceSize.width + rawPadding * 2
      let minH = sourceSize.height + rawPadding * 2
      if (minW / max(minH, 1)) < targetAspect {
        rawCanvasHeight = minH
        rawCanvasWidth = minH * targetAspect
      } else {
        rawCanvasWidth = minW
        rawCanvasHeight = minW / targetAspect
      }
    } else {
      rawCanvasWidth = sourceSize.width + rawPadding * 2
      rawCanvasHeight = sourceSize.height + rawPadding * 2
    }

    var downscale: CGFloat = 1.0
    if let maxW = canvas.maxWidth, maxW > 0, rawCanvasWidth > CGFloat(maxW) {
      downscale = min(downscale, CGFloat(maxW) / rawCanvasWidth)
    }
    if let maxH = canvas.maxHeight, maxH > 0, rawCanvasHeight > CGFloat(maxH) {
      downscale = min(downscale, CGFloat(maxH) / rawCanvasHeight)
    }

    var finalCanvasSize = VideoEditorExportLayout.evenSize(
      CGSize(width: rawCanvasWidth * downscale, height: rawCanvasHeight * downscale)
    )

    // When an explicit aspect ratio was requested, lock the second even dimension to preserve exact ratio.
    if let ratio = canvas.aspectRatio.ratio, ratio.width > 0, ratio.height > 0 {
      let targetAspect = ratio.width / ratio.height
      let adjustedHeight = VideoEditorExportLayout.evenSize(
        CGSize(width: finalCanvasSize.width, height: finalCanvasSize.width / targetAspect)
      ).height
      if let maxH = canvas.maxHeight, maxH > 0, adjustedHeight > CGFloat(maxH) {
        let clampedH = VideoEditorExportLayout.evenSize(CGSize(width: 2, height: CGFloat(maxH))).height
        let clampedW = VideoEditorExportLayout.evenSize(CGSize(width: clampedH * targetAspect, height: 2)).width
        finalCanvasSize = CGSize(width: clampedW, height: clampedH)
      } else {
        finalCanvasSize = CGSize(width: finalCanvasSize.width, height: adjustedHeight)
      }
    }

    let scaledPadding = rawPadding * downscale
    let innerW = max(finalCanvasSize.width - scaledPadding * 2, 2)
    let innerH = max(finalCanvasSize.height - scaledPadding * 2, 2)
    let fittedInInner = VideoEditorExportLayout.aspectFitRect(
      sourceSize: sourceSize,
      in: CGSize(width: innerW, height: innerH)
    )
    let videoRect = CGRect(
      x: (scaledPadding + fittedInInner.origin.x).rounded(),
      y: (scaledPadding + fittedInInner.origin.y).rounded(),
      width: max(fittedInInner.width.rounded(), 2),
      height: max(fittedInInner.height.rounded(), 2)
    )

    let maxRadius = min(videoRect.width, videoRect.height) / 2
    let cornerRadius = hasBackdrop
      ? min(max(CGFloat(canvas.cornerRadius) * downscale, 0), maxRadius)
      : 0

    return ResolvedCanvasLayout(
      canvasSize: finalCanvasSize,
      videoRect: videoRect,
      cornerRadius: cornerRadius,
      hasStyledBackdrop: hasBackdrop,
      shadowIntensity: hasBackdrop ? canvas.shadowIntensity : 0,
      frameBorderOpacity: hasBackdrop ? canvas.frameBorderOpacity : 0
    )
  }

  // MARK: - Pre-Baked Studio GPU Assets

  private struct PrebakedStudioAssets {
    let staticCanvasCI: CIImage?
    let staticCanvasBuffer: CVPixelBuffer?
    let roundedMaskCI: CIImage?
    let roundedMaskBuffer: CVPixelBuffer?
    let bezelCI: CIImage?
    let bezelBuffer: CVPixelBuffer?
    let cursorCI: CIImage?
    let cursorHotspot: CGPoint
    let titleCardCI: CIImage?
  }

  private static func prebakeStudioAssets(
    canvasSpec: PromoCanvasSpec,
    layout: ResolvedCanvasLayout,
    enableSmoothCursor: Bool,
    titleCard: PromoTitleOverlay?
  ) -> PrebakedStudioAssets {
    var staticCanvasCI: CIImage?
    var staticCanvasBuffer: CVPixelBuffer?
    var roundedMaskCI: CIImage?
    var roundedMaskBuffer: CVPixelBuffer?
    var bezelCI: CIImage?
    var bezelBuffer: CVPixelBuffer?

    if layout.hasStyledBackdrop {
      let canvasRect = CGRect(origin: .zero, size: layout.canvasSize)
      var bg = buildPromoBackgroundCI(spec: canvasSpec.background, size: layout.canvasSize)
        .cropped(to: canvasRect)

      if layout.shadowIntensity > 0.001,
         let shadow = VideoEditorMetalContext.makeDropShadowCIImage(
           videoRect: layout.videoRect,
           canvasSize: layout.canvasSize,
           cornerRadius: layout.cornerRadius,
           intensity: layout.shadowIntensity
         )
      {
        bg = shadow.composited(over: bg).cropped(to: canvasRect)
      }

      let bakedBG = VideoEditorMetalContext.bakeToGPUImage(bg, size: layout.canvasSize)
      staticCanvasCI = bakedBG.ciImage
      staticCanvasBuffer = bakedBG.backingBuffer

      if layout.cornerRadius > 0.5,
         let bakedMask = VideoEditorMetalContext.makeRoundedRectMaskGPU(
           rect: layout.videoRect,
           cornerRadius: layout.cornerRadius
         )
      {
        roundedMaskCI = bakedMask.ciImage
        roundedMaskBuffer = bakedMask.backingBuffer
      }

      if layout.frameBorderOpacity > 0.005,
         let bakedBezel = makeGlassBezelGPU(
           videoRect: layout.videoRect,
           canvasSize: layout.canvasSize,
           cornerRadius: layout.cornerRadius,
           opacity: layout.frameBorderOpacity
         )
      {
        bezelCI = bakedBezel.ciImage
        bezelBuffer = bakedBezel.backingBuffer
      }
    }

    var cursorCI: CIImage?
    var cursorHotspot = CGPoint(x: 6, y: 34)
    if enableSmoothCursor {
      let cursorScale = min(max(layout.videoRect.height / 720.0, 0.75), 1.8)
      if let cursor = makeSmoothCursorCGImage(scale: cursorScale) {
        cursorCI = CIImage(cgImage: cursor.image)
        cursorHotspot = cursor.hotspot
      }
    }

    var titleCardCI: CIImage?
    if let titleCard {
      let scale = min(max(layout.videoRect.height / 720.0, 0.75), 1.6)
      if let cg = makeTitleCardCGImage(
        title: titleCard.title,
        subtitle: titleCard.subtitle,
        maxWidth: layout.videoRect.width * 0.72,
        scale: scale
      ) {
        titleCardCI = CIImage(cgImage: cg)
      }
    }

    return PrebakedStudioAssets(
      staticCanvasCI: staticCanvasCI,
      staticCanvasBuffer: staticCanvasBuffer,
      roundedMaskCI: roundedMaskCI,
      roundedMaskBuffer: roundedMaskBuffer,
      bezelCI: bezelCI,
      bezelBuffer: bezelBuffer,
      cursorCI: cursorCI,
      cursorHotspot: cursorHotspot,
      titleCardCI: titleCardCI
    )
  }

  // MARK: - Studio Background Builder

  private static func buildPromoBackgroundCI(spec: PromoBackgroundSpec, size: CGSize) -> CIImage {
    let rect = CGRect(origin: .zero, size: size)

    switch spec.kind {
    case .none:
      return CIImage(color: .black).cropped(to: rect)

    case .solid:
      let color = (spec.colors?.first).flatMap(parseHexColor)
        ?? presetColors(for: spec.preset).first
        ?? CGColor(red: 0.07, green: 0.08, blue: 0.12, alpha: 1)
      return CIImage(color: CIColor(cgColor: color)).cropped(to: rect)

    case .gradient:
      let colors = resolvedPaletteColors(spec: spec)
      let (start, end) = gradientEndpoints(angleDegrees: spec.angle ?? 135, size: size)
      if let cg = VideoEditorMetalContext.makeLinearGradientCGImage(
        cgColors: colors,
        size: size,
        startPoint: start,
        endPoint: end
      ) {
        return CIImage(cgImage: cg)
      }
      return CIImage(color: .black).cropped(to: rect)

    case .wallpaper:
      if let path = spec.imagePath, !path.isEmpty {
        let url = URL(fileURLWithPath: path)
        if let raw = CIImage(contentsOf: url) {
          return VideoEditorMetalContext.scaleToFill(image: raw, targetSize: size)
        }
      }
      // Fall back to rich studio multi-stop gradient preset for wallpaper names.
      let colors = resolvedPaletteColors(spec: spec)
      let (start, end) = gradientEndpoints(angleDegrees: spec.angle ?? 150, size: size)
      if let cg = VideoEditorMetalContext.makeLinearGradientCGImage(
        cgColors: colors,
        size: size,
        startPoint: start,
        endPoint: end
      ) {
        return CIImage(cgImage: cg)
      }
      return CIImage(color: .black).cropped(to: rect)

    case .image:
      if let path = spec.imagePath, !path.isEmpty,
         let raw = CIImage(contentsOf: URL(fileURLWithPath: path))
      {
        return VideoEditorMetalContext.scaleToFill(image: raw, targetSize: size)
      }
      return buildPromoBackgroundCI(
        spec: PromoBackgroundSpec(kind: .gradient, preset: spec.preset ?? "tahoe-dark"),
        size: size
      )

    case .blur:
      let base: CIImage
      if let path = spec.imagePath, !path.isEmpty,
         let raw = CIImage(contentsOf: URL(fileURLWithPath: path))
      {
        base = VideoEditorMetalContext.scaleToFill(image: raw, targetSize: size)
      } else {
        base = buildPromoBackgroundCI(
          spec: PromoBackgroundSpec(
            kind: .gradient,
            preset: spec.preset ?? "tahoe-dark",
            colors: spec.colors,
            angle: spec.angle
          ),
          size: size
        )
      }
      return VideoEditorMetalContext.clampedGaussianBlur(
        image: base,
        sigma: spec.blurRadius ?? 24,
        outputRect: rect
      )
    }
  }

  private static func resolvedPaletteColors(spec: PromoBackgroundSpec) -> [CGColor] {
    if let hexStrings = spec.colors, !hexStrings.isEmpty {
      let parsed = hexStrings.compactMap(parseHexColor)
      if !parsed.isEmpty {
        return parsed
      }
    }
    return presetColors(for: spec.preset)
  }

  private static func presetColors(for name: String?) -> [CGColor] {
    let key = (name ?? "tahoe-dark").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    let hexList: [String]
    switch key {
    case "sunset", "sunsetglow", "sunset-glow":
      hexList = ["#FF5F6D", "#F97316", "#A855F7"]
    case "ocean", "oceanbreeze", "ocean-breeze":
      hexList = ["#0F2027", "#1D4E68", "#2C7DA0"]
    case "midnight":
      hexList = ["#090A14", "#1B1F3B", "#312E6B"]
    case "aurora":
      hexList = ["#0D1B2A", "#1B4965", "#2EC4B6"]
    case "slate":
      hexList = ["#18181B", "#27272A", "#3F3F46"]
    case "forest", "forestmist", "forest-mist":
      hexList = ["#0F2419", "#1E4D35", "#3B7A57"]
    case "bluepurple", "blue-purple":
      hexList = ["#2563EB", "#7C3AED"]
    case "pinkorange", "pink-orange":
      hexList = ["#EC4899", "#F97316"]
    case "tahoe-dark", "tahoe", "":
      hexList = ["#0B1020", "#162238", "#283E5E"]
    default:
      hexList = ["#0B1020", "#162238", "#283E5E"]
    }
    return hexList.compactMap(parseHexColor)
  }

  private static func parseHexColor(_ raw: String) -> CGColor? {
    var hex = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if hex.hasPrefix("#") {
      hex.removeFirst()
    }
    if hex.count == 3 {
      hex = hex.map { "\($0)\($0)" }.joined()
    }
    guard hex.count == 6 || hex.count == 8, let value = UInt64(hex, radix: 16) else {
      return nil
    }
    let r, g, b, a: CGFloat
    if hex.count == 6 {
      r = CGFloat((value >> 16) & 0xFF) / 255.0
      g = CGFloat((value >> 8) & 0xFF) / 255.0
      b = CGFloat(value & 0xFF) / 255.0
      a = 1.0
    } else {
      r = CGFloat((value >> 24) & 0xFF) / 255.0
      g = CGFloat((value >> 16) & 0xFF) / 255.0
      b = CGFloat((value >> 8) & 0xFF) / 255.0
      a = CGFloat(value & 0xFF) / 255.0
    }
    return CGColor(colorSpace: VideoEditorMetalContext.colorSpace, components: [r, g, b, a])
  }

  private static func gradientEndpoints(angleDegrees: Double, size: CGSize) -> (CGPoint, CGPoint) {
    // 0° = bottom-to-top, 90° = left-to-right, 135° = top-left to bottom-right (CSS convention).
    let radians = (90.0 - angleDegrees) * .pi / 180.0
    let dx = cos(radians)
    let dy = sin(radians)
    let cx = Double(size.width) * 0.5
    let cy = Double(size.height) * 0.5
    let halfSpan = hypot(cx, cy)
    let start = CGPoint(x: cx - dx * halfSpan, y: cy - dy * halfSpan)
    let end = CGPoint(x: cx + dx * halfSpan, y: cy + dy * halfSpan)
    return (start, end)
  }

  // MARK: - Studio Overlays (Bezel, Click Ripples, Keystroke HUD, Smooth Cursor, Title Card)

  private static func makeGlassBezelGPU(
    videoRect: CGRect,
    canvasSize: CGSize,
    cornerRadius: CGFloat,
    opacity: Double
  ) -> (ciImage: CIImage, backingBuffer: CVPixelBuffer?)? {
    let width = max(Int(canvasSize.width.rounded()), 2)
    let height = max(Int(canvasSize.height.rounded()), 2)
    guard let ctx = CGContext(
      data: nil,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: width * 4,
      space: VideoEditorMetalContext.colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return nil
    }

    let strokeRect = videoRect.insetBy(dx: 0.5, dy: 0.5)
    let radius = min(max(cornerRadius - 0.5, 0), min(strokeRect.width, strokeRect.height) / 2)
    let path = CGPath(roundedRect: strokeRect, cornerWidth: radius, cornerHeight: radius, transform: nil)
    ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: CGFloat(opacity)))
    ctx.setLineWidth(1.0)
    ctx.addPath(path)
    ctx.strokePath()

    guard let cg = ctx.makeImage() else { return nil }
    return VideoEditorMetalContext.bakeToGPUImage(CIImage(cgImage: cg), size: canvasSize)
  }

  /// Map a normalized top-left source point `(0...1)` through the active zoom crop into CoreImage
  /// bottom-left canvas coordinates inside `videoRect`.
  private static func mapNormalizedPointToCanvas(
    _ point: CGPoint,
    camera: VideoEditorCameraState,
    videoRect: CGRect
  ) -> CGPoint? {
    let zoom = max(Double(camera.zoomLevel), 1.0)
    let cropW = 1.0 / zoom
    let cropH = 1.0 / zoom
    let cropMinX = min(max(Double(camera.center.x) - cropW * 0.5, 0), 1.0 - cropW)
    let cropMinY = min(max(Double(camera.center.y) - cropH * 0.5, 0), 1.0 - cropH)

    let viewX = (Double(point.x) - cropMinX) / cropW
    let viewY = (Double(point.y) - cropMinY) / cropH

    // Skip points completely outside the active viewport (with generous margin for ripple radii).
    guard viewX >= -0.15 && viewX <= 1.15 && viewY >= -0.15 && viewY <= 1.15 else {
      return nil
    }

    let canvasX = videoRect.minX + CGFloat(viewX) * videoRect.width
    let canvasY = videoRect.minY + CGFloat(1.0 - viewY) * videoRect.height
    return CGPoint(x: canvasX, y: canvasY)
  }

  /// Render a compact local 128×128 staggered dual-ring click ripple with radial glow.
  private static func makeClickRippleCI(
    kind: PromoActionEventKind,
    age: Double,
    center: CGPoint,
    videoRect: CGRect
  ) -> CIImage? {
    let scale = min(max(videoRect.height / 720.0, 0.7), 1.8)
    let size = Int((120.0 * scale).rounded())
    let half = CGFloat(size) * 0.5

    guard let ctx = CGContext(
      data: nil,
      width: size,
      height: size,
      bitsPerComponent: 8,
      bytesPerRow: size * 4,
      space: VideoEditorMetalContext.colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return nil
    }

    let (r, g, b): (CGFloat, CGFloat, CGFloat) = switch kind {
    case .rightClick: (0.659, 0.333, 0.969) // Vivid violet
    case .doubleClick: (0.204, 0.827, 0.600) // Crisp emerald
    default: (0.220, 0.741, 0.973) // Studio sky cyan
    }

    let duration = 0.60
    let u = min(max(age / duration, 0), 1)
    let easeOut = 1.0 - pow(1.0 - u, 3)

    // Subtle soft radial center flash during initial impact (0..0.24s).
    if age < 0.24 {
      let flashAlpha = CGFloat((1.0 - age / 0.24) * 0.36)
      let flashRadius = CGFloat((8.0 + 18.0 * (age / 0.24)) * scale)
      ctx.setFillColor(CGColor(red: r, green: g, blue: b, alpha: flashAlpha))
      ctx.fillEllipse(in: CGRect(
        x: half - flashRadius,
        y: half - flashRadius,
        width: flashRadius * 2,
        height: flashRadius * 2
      ))
    }

    // Ring 1 (outer expanding ring).
    let outerRadius = CGFloat((8.0 + 38.0 * easeOut) * scale)
    let outerAlpha = CGFloat((1.0 - u) * (1.0 - u) * 0.88)
    if outerAlpha > 0.01 {
      ctx.setStrokeColor(CGColor(red: r, green: g, blue: b, alpha: outerAlpha))
      ctx.setLineWidth(CGFloat((3.0 - 1.4 * u) * scale))
      ctx.strokeEllipse(in: CGRect(
        x: half - outerRadius,
        y: half - outerRadius,
        width: outerRadius * 2,
        height: outerRadius * 2
      ))
    }

    // Ring 2 (staggered inner ring lagging by 0.08s).
    let innerAge = age - 0.08
    if innerAge >= 0 && innerAge <= 0.48 {
      let u2 = innerAge / 0.48
      let ease2 = 1.0 - pow(1.0 - u2, 3)
      let innerRadius = CGFloat((5.0 + 25.0 * ease2) * scale)
      let innerAlpha = CGFloat((1.0 - u2) * (1.0 - u2) * 0.68)
      ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: innerAlpha))
      ctx.setLineWidth(CGFloat(2.0 * scale))
      ctx.strokeEllipse(in: CGRect(
        x: half - innerRadius,
        y: half - innerRadius,
        width: innerRadius * 2,
        height: innerRadius * 2
      ))
    }

    guard let cg = ctx.makeImage() else { return nil }
    return CIImage(cgImage: cg)
      .transformed(by: CGAffineTransform(translationX: center.x - half, y: center.y - half))
      .cropped(to: videoRect)
  }

  private static func makeKeystrokePillCGImage(text: String, scale: CGFloat) -> CGImage? {
    let fontSize = 18.0 * scale
    let font = CTFontCreateWithName("HelveticaNeue-Bold" as CFString, fontSize, nil)
    let attrs: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(red: 0.97, green: 0.98, blue: 1.0, alpha: 1.0),
    ]
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attrs))
    var ascent: CGFloat = 0
    var descent: CGFloat = 0
    var leading: CGFloat = 0
    let textWidth = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))

    let padH = 18.0 * scale
    let padV = 10.0 * scale
    let shadowMargin = 14.0 * scale
    let pillW = textWidth + padH * 2
    let pillH = ascent + descent + padV * 2
    let imgW = max(Int(ceil(pillW + shadowMargin * 2)), 4)
    let imgH = max(Int(ceil(pillH + shadowMargin * 2)), 4)

    guard let ctx = CGContext(
      data: nil,
      width: imgW,
      height: imgH,
      bitsPerComponent: 8,
      bytesPerRow: imgW * 4,
      space: VideoEditorMetalContext.colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return nil
    }

    let pillRect = CGRect(x: shadowMargin, y: shadowMargin, width: pillW, height: pillH)
    let radius = min(11.0 * scale, pillH * 0.45)
    let path = CGPath(roundedRect: pillRect, cornerWidth: radius, cornerHeight: radius, transform: nil)

    // Frosted dark keycap pill with crisp shadow and glass highlight border.
    ctx.saveGState()
    ctx.setShadow(
      offset: CGSize(width: 0, height: -4.0 * scale),
      blur: 10.0 * scale,
      color: CGColor(gray: 0, alpha: 0.45)
    )
    ctx.addPath(path)
    ctx.setFillColor(CGColor(red: 0.075, green: 0.086, blue: 0.118, alpha: 0.88))
    ctx.fillPath()
    ctx.restoreGState()

    ctx.addPath(path)
    ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.22))
    ctx.setLineWidth(max(1.0, 1.0 * scale))
    ctx.strokePath()

    ctx.textMatrix = .identity
    ctx.textPosition = CGPoint(
      x: pillRect.minX + padH,
      y: pillRect.minY + padV + descent
    )
    CTLineDraw(line, ctx)
    return ctx.makeImage()
  }

  /// Pre-bake a crisp antialiased macOS arrow pointer (black fill, crisp white outline, subtle shadow).
  private static func makeSmoothCursorCGImage(scale: CGFloat) -> (image: CGImage, hotspot: CGPoint)? {
    let dim = max(Int(ceil(44.0 * scale)), 16)
    guard let ctx = CGContext(
      data: nil,
      width: dim,
      height: dim,
      bitsPerComponent: 8,
      bytesPerRow: dim * 4,
      space: VideoEditorMetalContext.colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return nil
    }

    // Classic macOS pointer arrow polygon in top-left local coords, mapped to CG bottom-left coords.
    let tipX: CGFloat = 8.0 * scale
    let tipY: CGFloat = CGFloat(dim) - 8.0 * scale
    let s = scale * 1.15

    let path = CGMutablePath()
    path.move(to: CGPoint(x: tipX, y: tipY))
    path.addLine(to: CGPoint(x: tipX, y: tipY - 21.0 * s))
    path.addLine(to: CGPoint(x: tipX + 5.2 * s, y: tipY - 16.0 * s))
    path.addLine(to: CGPoint(x: tipX + 8.6 * s, y: tipY - 23.2 * s))
    path.addLine(to: CGPoint(x: tipX + 11.8 * s, y: tipY - 21.7 * s))
    path.addLine(to: CGPoint(x: tipX + 8.5 * s, y: tipY - 14.5 * s))
    path.addLine(to: CGPoint(x: tipX + 15.2 * s, y: tipY - 14.5 * s))
    path.closeSubpath()

    ctx.saveGState()
    ctx.setShadow(
      offset: CGSize(width: 0.5 * scale, height: -2.0 * scale),
      blur: 3.5 * scale,
      color: CGColor(gray: 0, alpha: 0.42)
    )
    ctx.addPath(path)
    ctx.setLineJoin(.round)
    ctx.setLineWidth(2.4 * scale)
    ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.98))
    ctx.strokePath()
    ctx.restoreGState()

    ctx.addPath(path)
    ctx.setFillColor(CGColor(red: 0.05, green: 0.05, blue: 0.07, alpha: 1.0))
    ctx.fillPath()

    guard let cg = ctx.makeImage() else { return nil }
    return (cg, CGPoint(x: tipX, y: tipY))
  }

  private static func makeTitleCardCGImage(
    title: String,
    subtitle: String?,
    maxWidth: CGFloat,
    scale: CGFloat
  ) -> CGImage? {
    let titleFont = CTFontCreateWithName("HelveticaNeue-Bold" as CFString, 17.0 * scale, nil)
    let subFont = CTFontCreateWithName("HelveticaNeue-Medium" as CFString, 12.5 * scale, nil)

    let titleLine = CTLineCreateWithAttributedString(NSAttributedString(
      string: title,
      attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): titleFont,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(red: 0.98, green: 0.99, blue: 1.0, alpha: 1),
      ]
    ))
    var tAsc: CGFloat = 0, tDesc: CGFloat = 0, tLead: CGFloat = 0
    let titleW = CGFloat(CTLineGetTypographicBounds(titleLine, &tAsc, &tDesc, &tLead))

    var subLine: CTLine?
    var sAsc: CGFloat = 0, sDesc: CGFloat = 0, sLead: CGFloat = 0
    var subW: CGFloat = 0
    if let subtitle, !subtitle.isEmpty {
      let line = CTLineCreateWithAttributedString(NSAttributedString(
        string: subtitle,
        attributes: [
          NSAttributedString.Key(kCTFontAttributeName as String): subFont,
          NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(red: 0.78, green: 0.84, blue: 0.92, alpha: 0.92),
        ]
      ))
      subW = CGFloat(CTLineGetTypographicBounds(line, &sAsc, &sDesc, &sLead))
      subLine = line
    }

    let padH = 16.0 * scale
    let padV = 11.0 * scale
    let lineGap = subLine != nil ? 4.0 * scale : 0
    let shadowMargin = 12.0 * scale
    let contentW = min(max(titleW, subW), max(maxWidth - padH * 2, 120))
    let cardW = contentW + padH * 2
    let cardH = (tAsc + tDesc) + (subLine != nil ? (sAsc + sDesc + lineGap) : 0) + padV * 2

    let imgW = max(Int(ceil(cardW + shadowMargin * 2)), 4)
    let imgH = max(Int(ceil(cardH + shadowMargin * 2)), 4)

    guard let ctx = CGContext(
      data: nil,
      width: imgW,
      height: imgH,
      bitsPerComponent: 8,
      bytesPerRow: imgW * 4,
      space: VideoEditorMetalContext.colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return nil
    }

    let cardRect = CGRect(x: shadowMargin, y: shadowMargin, width: cardW, height: cardH)
    let radius = 10.0 * scale
    let path = CGPath(roundedRect: cardRect, cornerWidth: radius, cornerHeight: radius, transform: nil)

    ctx.saveGState()
    ctx.setShadow(
      offset: CGSize(width: 0, height: -4.0 * scale),
      blur: 10.0 * scale,
      color: CGColor(gray: 0, alpha: 0.42)
    )
    ctx.addPath(path)
    ctx.setFillColor(CGColor(red: 0.067, green: 0.078, blue: 0.110, alpha: 0.84))
    ctx.fillPath()
    ctx.restoreGState()

    ctx.addPath(path)
    ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.18))
    ctx.setLineWidth(1.0)
    ctx.strokePath()

    ctx.textMatrix = .identity
    if let subLine {
      ctx.textPosition = CGPoint(x: cardRect.minX + padH, y: cardRect.minY + padV + sDesc)
      CTLineDraw(subLine, ctx)
      ctx.textPosition = CGPoint(
        x: cardRect.minX + padH,
        y: cardRect.minY + padV + sAsc + sDesc + lineGap + tDesc
      )
      CTLineDraw(titleLine, ctx)
    } else {
      ctx.textPosition = CGPoint(x: cardRect.minX + padH, y: cardRect.minY + padV + tDesc)
      CTLineDraw(titleLine, ctx)
    }

    return ctx.makeImage()
  }

  private static func titleCardOrigin(
    position: String,
    badgeSize: CGSize,
    videoRect: CGRect
  ) -> CGPoint {
    let inset: CGFloat = 14
    switch position.lowercased() {
    case "top-center":
      return CGPoint(
        x: videoRect.midX - badgeSize.width * 0.5,
        y: videoRect.maxY - badgeSize.height - inset
      )
    case "bottom-left":
      return CGPoint(
        x: videoRect.minX + inset,
        y: videoRect.minY + inset
      )
    case "bottom-center":
      return CGPoint(
        x: videoRect.midX - badgeSize.width * 0.5,
        y: videoRect.minY + inset
      )
    default: // top-left
      return CGPoint(
        x: videoRect.minX + inset,
        y: videoRect.maxY - badgeSize.height - inset
      )
    }
  }

  private static func applyOpacity(_ opacity: Double, to image: CIImage) -> CIImage {
    guard opacity < 0.999 else { return image }
    guard let filter = CIFilter(name: "CIColorMatrix") else { return image }
    filter.setValue(image, forKey: kCIInputImageKey)
    filter.setValue(CIVector(x: 0, y: 0, z: 0, w: CGFloat(min(max(opacity, 0), 1))), forKey: "inputAVector")
    return filter.outputImage ?? image
  }

  // MARK: - Timeline Remapping & Utility Helpers

  private static func loadMetadata(path: String?) -> RecordingMetadata? {
    guard let path, !path.isEmpty else { return nil }
    let url = URL(fileURLWithPath: path)
    guard let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(RecordingMetadata.self, from: data)
  }

  /// Convert v6 `RecordingMetadata` click/keystroke/focus events into normalized top-left
  /// `PromoActionEvent`s and merge with any explicitly supplied `spec.actionEvents`.
  private static func mergeActionEvents(
    explicit: [PromoActionEvent],
    from metadata: RecordingMetadata?
  ) -> [PromoActionEvent] {
    guard let metadata else { return explicit }
    let flipY = metadata.coordinateSpace == .bottomLeftNormalized

    var merged = explicit
    if let clicks = metadata.clickEvents {
      merged.reserveCapacity(merged.count + clicks.count)
      for click in clicks {
        let kind: PromoActionEventKind
        if click.button.lowercased() == "right" {
          kind = .rightClick
        } else if click.clickCount >= 2 {
          kind = .doubleClick
        } else {
          kind = .click
        }
        let normY = flipY ? (1.0 - click.normalizedY) : click.normalizedY
        merged.append(PromoActionEvent(
          time: click.time,
          kind: kind,
          x: click.normalizedX,
          y: normY,
          width: click.targetRect?.width,
          height: click.targetRect?.height,
          label: click.label
        ))
      }
    }

    if let keystrokes = metadata.keystrokeEvents {
      merged.reserveCapacity(merged.count + keystrokes.count)
      for ks in keystrokes where !ks.display.isEmpty {
        merged.append(PromoActionEvent(
          time: ks.time,
          kind: .keystroke,
          keys: ks.display
        ))
      }
    }

    if let focuses = metadata.focusEvents {
      merged.reserveCapacity(merged.count + focuses.count)
      for focus in focuses {
        let centerX = focus.rect.x + focus.rect.width * 0.5
        let rawCenterY = focus.rect.y + focus.rect.height * 0.5
        let centerY = flipY ? (1.0 - rawCenterY) : rawCenterY
        merged.append(PromoActionEvent(
          time: focus.time,
          kind: .focus,
          x: centerX,
          y: centerY,
          width: focus.rect.width,
          height: focus.rect.height,
          label: focus.label,
          zoomLevel: focus.zoomLevel
        ))
      }
    }

    return merged
  }

  private static func remapActionEvents(
    _ events: [PromoActionEvent],
    trimStart: Double,
    trimEnd: Double,
    speedMap: SpeedTimeMap
  ) -> [PromoActionEvent] {
    var mapped: [PromoActionEvent] = []
    mapped.reserveCapacity(events.count)
    for event in events {
      guard event.time >= trimStart - 0.5 && event.time <= trimEnd + 0.5 else { continue }
      var copy = event
      let trimRel = min(max(event.time - trimStart, 0), speedMap.originalDuration)
      copy.time = speedMap.toScaled(trimRel)
      mapped.append(copy)
    }
    mapped.sort { $0.time < $1.time }
    return mapped
  }

  private static func remapMouseSamples(
    _ samples: [RecordedMouseSample],
    trimStart: Double,
    trimEnd: Double,
    speedMap: SpeedTimeMap
  ) -> [RecordedMouseSample] {
    guard !samples.isEmpty else { return [] }
    var mapped: [RecordedMouseSample] = []
    mapped.reserveCapacity(samples.count)
    for sample in samples {
      guard sample.time >= trimStart - 0.1 && sample.time <= trimEnd + 0.1 else { continue }
      var copy = sample
      let trimRel = min(max(sample.time - trimStart, 0), speedMap.originalDuration)
      copy.time = speedMap.toScaled(trimRel)
      mapped.append(copy)
    }
    return mapped
  }

  private static func remapZoomSegments(
    _ segments: [ZoomSegment],
    trimStart: Double,
    trimEnd: Double,
    speedMap: SpeedTimeMap
  ) -> [ZoomSegment] {
    guard !segments.isEmpty else { return [] }
    return segments.compactMap { segment -> ZoomSegment? in
      guard segment.isEnabled else { return nil }
      let clippedStart = max(segment.startTime, trimStart)
      let clippedEnd = min(segment.endTime, trimEnd)
      guard clippedEnd > clippedStart + 0.05 else { return nil }
      var copy = segment
      let scaledStart = speedMap.toScaled(clippedStart - trimStart)
      let scaledEnd = speedMap.toScaled(clippedEnd - trimStart)
      copy.startTime = scaledStart
      copy.duration = max(0.05, scaledEnd - scaledStart)
      return copy
    }
  }

  private static func applySpeedScaling(
    to track: AVMutableCompositionTrack,
    map: SpeedTimeMap
  ) {
    for span in map.spans.reversed() where span.rate != 1.0 {
      let range = CMTimeRange(
        start: CMTime(seconds: span.origStart, preferredTimescale: 600),
        duration: CMTime(seconds: span.origDuration, preferredTimescale: 600)
      )
      let newDuration = CMTime(seconds: span.scaledDuration, preferredTimescale: 600)
      track.scaleTimeRange(range, toDuration: newDuration)
    }
  }

  private static func contactSheetMarkers(from events: [PromoActionEvent]) -> [ContactSheetMarker] {
    var markers: [ContactSheetMarker] = []
    for event in events {
      if event.kind == .marker, let label = event.label, !label.isEmpty {
        markers.append(ContactSheetMarker(time: event.time, label: label))
      } else if event.isClickLike, let label = event.label, !label.isEmpty {
        markers.append(ContactSheetMarker(time: event.time, label: label))
      }
    }
    return markers
  }

  private static func avFileType(for url: URL) -> AVFileType {
    switch url.pathExtension.lowercased() {
    case "mov": return .mov
    default: return .mp4
    }
  }

  private static func fileSize(at url: URL) -> Int64? {
    (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value
  }
}
