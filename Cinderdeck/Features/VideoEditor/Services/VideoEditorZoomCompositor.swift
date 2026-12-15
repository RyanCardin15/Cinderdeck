//
//  VideoEditorZoomCompositor.swift
//  Cinderdeck
//
//  Applies zoom effects, studio backgrounds, rounded corners, and drop shadows
//  to video during export using a shared Metal-backed CoreImage pipeline.
//

import AppKit
import AVFoundation
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import Metal
import SwiftUI
import os

// MARK: - Shared Metal CoreImage Context & Pre-Bake Helpers

nonisolated enum VideoEditorMetalContext {
  static let colorSpace: CGColorSpace =
    CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

  /// Process-wide Metal-backed CIContext so Metal shader pipelines are compiled once
  /// and reused across video exports, promo renders, and GIF conversions.
  static let shared: CIContext = {
    let options: [CIContextOption: Any] = [
      .cacheIntermediates: false,
      .workingFormat: CIFormat.RGBA8,
      .outputPremultiplied: true,
    ]
    if let device = MTLCreateSystemDefaultDevice() {
      return CIContext(mtlDevice: device, options: options)
    }
    return CIContext(options: options)
  }()

  /// Create an IOSurface-backed, Metal-compatible 32BGRA CVPixelBuffer for GPU-resident textures.
  static func makeIOSurfacePixelBuffer(width: Int, height: Int) -> CVPixelBuffer? {
    guard width > 0, height > 0 else { return nil }
    let attributes: [String: Any] = [
      kCVPixelBufferCGImageCompatibilityKey as String: true,
      kCVPixelBufferCGBitmapContextCompatibilityKey as String: true,
      kCVPixelBufferMetalCompatibilityKey as String: true,
      kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ]
    var pixelBuffer: CVPixelBuffer?
    let status = CVPixelBufferCreate(
      kCFAllocatorDefault,
      width,
      height,
      kCVPixelFormatType_32BGRA,
      attributes as CFDictionary,
      &pixelBuffer
    )
    guard status == kCVReturnSuccess else { return nil }
    return pixelBuffer
  }

  /// Bake a CIImage into a GPU-resident IOSurface CVPixelBuffer once so subsequent frames
  /// sample a flat Metal texture with zero filter-graph evaluation or CPU uploads.
  static func bakeToGPUImage(
    _ image: CIImage,
    size: CGSize
  ) -> (ciImage: CIImage, backingBuffer: CVPixelBuffer?) {
    let width = max(Int(size.width.rounded()), 2)
    let height = max(Int(size.height.rounded()), 2)
    let bounds = CGRect(x: 0, y: 0, width: width, height: height)

    if let buffer = makeIOSurfacePixelBuffer(width: width, height: height) {
      shared.render(image, to: buffer, bounds: bounds, colorSpace: colorSpace)
      return (CIImage(cvPixelBuffer: buffer), buffer)
    }

    if let cgImage = shared.createCGImage(image, from: bounds, format: .RGBA8, colorSpace: colorSpace) {
      return (CIImage(cgImage: cgImage), nil)
    }

    return (image.cropped(to: bounds), nil)
  }

  /// Rasterize a multi-stop linear gradient into a CGImage in CoreGraphics coordinates
  /// (bottom-left origin, Y upward).
  static func makeLinearGradientCGImage(
    cgColors: [CGColor],
    size: CGSize,
    startPoint: CGPoint,
    endPoint: CGPoint
  ) -> CGImage? {
    let width = max(Int(size.width.rounded()), 2)
    let height = max(Int(size.height.rounded()), 2)
    let resolvedColors: [CGColor] = switch cgColors.count {
    case 0:
      [CGColor(red: 0.06, green: 0.08, blue: 0.14, alpha: 1), CGColor(red: 0.14, green: 0.20, blue: 0.34, alpha: 1)]
    case 1:
      [cgColors[0], cgColors[0]]
    default:
      cgColors
    }

    guard let context = CGContext(
      data: nil,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: width * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return nil
    }

    let count = resolvedColors.count
    let locations: [CGFloat] = (0..<count).map { index in
      CGFloat(index) / CGFloat(max(count - 1, 1))
    }

    guard let gradient = CGGradient(
      colorsSpace: colorSpace,
      colors: resolvedColors as CFArray,
      locations: locations
    ) else {
      return nil
    }

    context.drawLinearGradient(
      gradient,
      start: startPoint,
      end: endPoint,
      options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )
    return context.makeImage()
  }

  /// Render a realistic soft rounded-rectangle drop shadow onto a transparent canvas of `canvasSize`
  /// matching `AnnotateExporter.drawCanvasShadow` and the Video Editor preview aesthetics.
  /// Coordinates are in CoreGraphics / CoreImage space (origin at bottom-left, Y upward).
  static func makeDropShadowCIImage(
    videoRect: CGRect,
    canvasSize: CGSize,
    cornerRadius: CGFloat,
    intensity: Double
  ) -> CIImage? {
    let clampedIntensity = min(max(intensity, 0), 1)
    guard clampedIntensity > 0.001, videoRect.width > 1, videoRect.height > 1 else {
      return nil
    }

    let width = max(Int(canvasSize.width.rounded()), 2)
    let height = max(Int(canvasSize.height.rounded()), 2)
    let canvasRect = CGRect(x: 0, y: 0, width: width, height: height)

    guard let context = CGContext(
      data: nil,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: width * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return nil
    }

    let clampedRadius = min(max(cornerRadius, 0), min(videoRect.width, videoRect.height) / 2)
    let silhouette = CGPath(
      roundedRect: videoRect,
      cornerWidth: clampedRadius,
      cornerHeight: clampedRadius,
      transform: nil
    )

    // Keep only shadow pixels outside the rounded silhouette (same even-odd technique as AnnotateExporter).
    let outsideSilhouette = CGMutablePath()
    outsideSilhouette.addRect(canvasRect)
    outsideSilhouette.addPath(silhouette)

    let intensityCG = CGFloat(clampedIntensity)
    let resolutionScale = min(max(min(canvasSize.width, canvasSize.height) / 1080.0, 0.65), 2.5)

    // Pass 1: Wide soft ambient studio shadow (downward in bottom-left coordinates = negative Y).
    let ambientBlur = max(12.0, intensityCG * 42.0 * resolutionScale)
    let ambientOffsetY = max(4.0, intensityCG * 14.0 * resolutionScale)
    let ambientAlpha = min(0.55, intensityCG * 0.50)

    context.saveGState()
    context.addPath(outsideSilhouette)
    context.clip(using: .evenOdd)
    context.setShadow(
      offset: CGSize(width: 0, height: -ambientOffsetY),
      blur: ambientBlur,
      color: CGColor(gray: 0, alpha: ambientAlpha)
    )
    context.addPath(silhouette)
    context.setFillColor(CGColor(gray: 0, alpha: 1))
    context.fillPath()
    context.restoreGState()

    // Pass 2: Subtle tighter contact shadow to anchor the frame crisply.
    let contactBlur = max(5.0, intensityCG * 12.0 * resolutionScale)
    let contactOffsetY = max(2.0, intensityCG * 4.0 * resolutionScale)
    let contactAlpha = min(0.32, intensityCG * 0.28)

    context.saveGState()
    context.addPath(outsideSilhouette)
    context.clip(using: .evenOdd)
    context.setShadow(
      offset: CGSize(width: 0, height: -contactOffsetY),
      blur: contactBlur,
      color: CGColor(gray: 0, alpha: contactAlpha)
    )
    context.addPath(silhouette)
    context.setFillColor(CGColor(gray: 0, alpha: 1))
    context.fillPath()
    context.restoreGState()

    guard let shadowCG = context.makeImage() else { return nil }
    return CIImage(cgImage: shadowCG)
  }

  /// Pre-bake an antialiased white rounded-rectangle alpha mask ONCE at `rect.size`,
  /// positioned at `rect.origin` in canvas coordinates.
  static func makeRoundedRectMaskGPU(
    rect: CGRect,
    cornerRadius: CGFloat
  ) -> (ciImage: CIImage, backingBuffer: CVPixelBuffer?)? {
    let width = max(Int(rect.width.rounded()), 2)
    let height = max(Int(rect.height.rounded()), 2)
    guard let context = CGContext(
      data: nil,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: width * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return nil
    }

    context.clear(CGRect(x: 0, y: 0, width: width, height: height))
    let clampedRadius = min(max(cornerRadius, 0), min(CGFloat(width), CGFloat(height)) / 2)
    let localRect = CGRect(x: 0, y: 0, width: width, height: height)
    let path = CGPath(
      roundedRect: localRect,
      cornerWidth: clampedRadius,
      cornerHeight: clampedRadius,
      transform: nil
    )
    context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    context.addPath(path)
    context.fillPath()

    guard let maskCG = context.makeImage() else { return nil }
    let maskCI = CIImage(cgImage: maskCG)
    let baked = bakeToGPUImage(maskCI, size: CGSize(width: width, height: height))
    let positioned = baked.ciImage.transformed(
      by: CGAffineTransform(translationX: rect.origin.x.rounded(), y: rect.origin.y.rounded())
    )
    return (positioned, baked.backingBuffer)
  }

  /// Resolve a `SwiftUI.Color` to sRGB `CGColor` safely from any thread.
  static func cgColor(from swiftUIColor: Color) -> CGColor {
    let nsColor = NSColor(swiftUIColor)
    if let srgb = nsColor.usingColorSpace(.sRGB) {
      return srgb.cgColor
    }
    return nsColor.cgColor
  }

  /// Scale and center-crop `image` to completely fill `targetSize` at origin `(0, 0)`.
  static func scaleToFill(image: CIImage, targetSize: CGSize) -> CIImage {
    let srcWidth = max(image.extent.width, 1)
    let srcHeight = max(image.extent.height, 1)
    let normalized = image.transformed(
      by: CGAffineTransform(translationX: -image.extent.origin.x, y: -image.extent.origin.y)
    )
    let scale = max(targetSize.width / srcWidth, targetSize.height / srcHeight)
    let scaled = normalized.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    let offsetX = (scaled.extent.width - targetSize.width) / 2
    let offsetY = (scaled.extent.height - targetSize.height) / 2
    let cropRect = CGRect(x: offsetX, y: offsetY, width: targetSize.width, height: targetSize.height)
    return scaled
      .cropped(to: cropRect)
      .transformed(by: CGAffineTransform(translationX: -offsetX, y: -offsetY))
  }

  /// Apply an edge-clamped Gaussian blur that never introduces dark vignette borders.
  static func clampedGaussianBlur(image: CIImage, sigma: Double, outputRect: CGRect) -> CIImage {
    image
      .cropped(to: outputRect)
      .clampedToExtent()
      .applyingGaussianBlur(sigma: max(sigma, 0))
      .cropped(to: outputRect)
  }

  /// Apply an AVAssetTrack's `preferredTransform` to a `CIImage` (converting from top-left
  /// AVFoundation space to bottom-left CoreImage space) and normalize origin to `(0, 0)`.
  static func applyingPreferredTransform(_ transform: CGAffineTransform, to image: CIImage) -> CIImage {
    guard !transform.isIdentity else {
      if image.extent.origin == .zero { return image }
      return image.transformed(
        by: CGAffineTransform(translationX: -image.extent.origin.x, y: -image.extent.origin.y)
      )
    }

    let width = image.extent.width
    let height = image.extent.height
    let normalized = image.transformed(
      by: CGAffineTransform(translationX: -image.extent.origin.x, y: -image.extent.origin.y)
    )

    // Convert CI (bottom-left) -> AVFoundation (top-left), apply preferredTransform,
    // then convert back to CI (bottom-left) and re-normalize origin to (0, 0).
    let flipToTopLeft = CGAffineTransform(scaleX: 1, y: -1).translatedBy(x: 0, y: -height)
    let transformedRect = CGRect(x: 0, y: 0, width: width, height: height).applying(transform)
    let outputHeight = abs(transformedRect.height)
    let flipToBottomLeft = CGAffineTransform(scaleX: 1, y: -1).translatedBy(x: 0, y: -outputHeight)

    let combined = flipToTopLeft.concatenating(transform).concatenating(flipToBottomLeft)
    let rotated = normalized.transformed(by: combined)
    return rotated.transformed(
      by: CGAffineTransform(translationX: -rotated.extent.origin.x, y: -rotated.extent.origin.y)
    )
  }
}

// MARK: - ZoomCompositor

/// Compositor that applies zoom effects, studio backgrounds, rounded corners, and drop shadows during video export.
nonisolated class ZoomCompositor {
  // MARK: - Properties

  private let zooms: [ZoomSegment]
  private let autoFocusPaths: [UUID: [AutoFocusCameraSample]]
  private let renderSize: CGSize
  private let frameDuration: CMTime
  private let transitionDuration: TimeInterval

  // Background properties
  private let backgroundStyle: BackgroundStyle
  private let backgroundPadding: CGFloat
  private let cornerRadius: CGFloat
  private let backgroundShadowIntensity: Double
  let paddedRenderSize: CGSize

  // MARK: - Initialization

  init(
    zooms: [ZoomSegment],
    autoFocusPaths: [UUID: [AutoFocusCameraSample]] = [:],
    renderSize: CGSize,
    frameDuration: CMTime = CMTime(value: 1, timescale: 30),
    transitionDuration: TimeInterval = ZoomCalculator.defaultTransitionDuration,
    backgroundStyle: BackgroundStyle = .none,
    backgroundPadding: CGFloat = 0,
    cornerRadius: CGFloat = 0,
    backgroundShadowIntensity: Double = 0.0
  ) {
    self.zooms = zooms.filter(\.isEnabled)
    self.autoFocusPaths = autoFocusPaths
    self.renderSize = VideoEditorExportLayout.evenSize(renderSize)
    self.frameDuration = frameDuration
    self.transitionDuration = ZoomCalculator.clampTransitionDuration(transitionDuration)
    self.backgroundStyle = backgroundStyle
    self.backgroundPadding = backgroundPadding
    self.cornerRadius = cornerRadius
    self.backgroundShadowIntensity = min(max(backgroundShadowIntensity, 0.0), 1.0)

    // Ensure final render dimensions are always even for H.264/HEVC encoders.
    if backgroundStyle != .none, backgroundPadding > 0 {
      paddedRenderSize = VideoEditorExportLayout.evenSize(
        CGSize(
          width: self.renderSize.width + (backgroundPadding * 2),
          height: self.renderSize.height + (backgroundPadding * 2)
        )
      )
    } else {
      paddedRenderSize = self.renderSize
    }
  }

  // MARK: - Video Composition Creation

  /// Create a video composition that applies zoom and background effects.
  func createVideoComposition(
    for asset: AVAsset,
    timeRange: CMTimeRange
  ) async throws -> AVMutableVideoComposition {
    let videoComposition = AVMutableVideoComposition()
    videoComposition.renderSize = paddedRenderSize
    videoComposition.frameDuration = frameDuration

    guard let videoTrack = try await asset.loadTracks(withMediaType: .video).first else {
      DiagnosticLogger.shared.log(.error, .export, "Zoom compositor failed; source video track missing")
      throw ZoomCompositorError.noVideoTrack
    }

    let instruction = ZoomVideoCompositionInstruction(
      timeRange: timeRange,
      zooms: zooms,
      autoFocusPaths: autoFocusPaths,
      trackID: videoTrack.trackID,
      renderSize: renderSize,
      transitionDuration: transitionDuration,
      backgroundStyle: backgroundStyle,
      backgroundPadding: backgroundPadding,
      cornerRadius: cornerRadius,
      paddedRenderSize: paddedRenderSize,
      backgroundShadowIntensity: backgroundShadowIntensity
    )

    videoComposition.instructions = [instruction]
    videoComposition.customVideoCompositorClass = ZoomVideoCompositorClass.self
    return videoComposition
  }

  // MARK: - Errors

  enum ZoomCompositorError: Error, LocalizedError {
    case noVideoTrack
    case compositionFailed
    case trackMismatch(expected: CMPersistentTrackID, available: [CMPersistentTrackID])

    var errorDescription: String? {
      switch self {
      case .noVideoTrack:
        L10n.ZoomCompositor.noVideoTrack
      case .compositionFailed:
        L10n.ZoomCompositor.compositionFailed
      case .trackMismatch(let expected, let available):
        L10n.ZoomCompositor.trackMismatch(
          String(expected),
          available.map(String.init(describing:)).joined(separator: ", ")
        )
      }
    }
  }
}

// MARK: - Custom Video Composition Instruction

nonisolated class ZoomVideoCompositionInstruction: NSObject, AVVideoCompositionInstructionProtocol, @unchecked Sendable {
  let timeRange: CMTimeRange
  let zooms: [ZoomSegment]
  let autoFocusPaths: [UUID: [AutoFocusCameraSample]]
  let trackID: CMPersistentTrackID
  let renderSize: CGSize
  let transitionDuration: TimeInterval
  let backgroundStyle: BackgroundStyle
  let hasBackground: Bool
  let backgroundPadding: CGFloat
  let cornerRadius: CGFloat
  let backgroundShadowIntensity: Double
  let paddedRenderSize: CGSize

  var enablePostProcessing: Bool {
    true
  }

  var containsTweening: Bool {
    true
  }

  var requiredSourceTrackIDs: [NSValue]? {
    [NSNumber(value: trackID)]
  }

  var passthroughTrackID: CMPersistentTrackID {
    kCMPersistentTrackID_Invalid
  }

  init(
    timeRange: CMTimeRange,
    zooms: [ZoomSegment],
    autoFocusPaths: [UUID: [AutoFocusCameraSample]],
    trackID: CMPersistentTrackID,
    renderSize: CGSize,
    transitionDuration: TimeInterval,
    backgroundStyle: BackgroundStyle = .none,
    backgroundPadding: CGFloat = 0,
    cornerRadius: CGFloat = 0,
    paddedRenderSize: CGSize? = nil,
    backgroundShadowIntensity: Double = 0.0
  ) {
    self.timeRange = timeRange
    self.zooms = zooms
    self.autoFocusPaths = autoFocusPaths
    self.trackID = trackID
    self.renderSize = VideoEditorExportLayout.evenSize(renderSize)
    self.transitionDuration = transitionDuration
    self.backgroundStyle = backgroundStyle
    switch backgroundStyle {
    case .none:
      hasBackground = false
    default:
      hasBackground = backgroundPadding > 0
    }
    self.backgroundPadding = backgroundPadding
    self.cornerRadius = cornerRadius
    self.backgroundShadowIntensity = min(max(backgroundShadowIntensity, 0.0), 1.0)
    self.paddedRenderSize = VideoEditorExportLayout.evenSize(paddedRenderSize ?? self.renderSize)
    super.init()
  }
}

// MARK: - Custom Video Compositor

nonisolated class ZoomVideoCompositorClass: NSObject, AVVideoCompositing, @unchecked Sendable {
  private let minimumRenderableZoomLevel: CGFloat = 1.0001

  var sourcePixelBufferAttributes: [String: any Sendable]? {
    [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
  }

  var requiredPixelBufferAttributesForRenderContext: [String: any Sendable] {
    [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferMetalCompatibilityKey as String: true,
      kCVPixelBufferIOSurfacePropertiesKey as String: [String: String](),
    ]
  }

  var supportsWideColorSourceFrames: Bool {
    false
  }

  var supportsHDRSourceFrames: Bool {
    false
  }

  private var renderContext: AVVideoCompositionRenderContext?
  private let queue = DispatchQueue(
    label: "com.ryancardin.cinderdeck.zoomcompositor",
    qos: .userInitiated
  )

  /// Atomic generation counter incremented by `cancelAllPendingVideoCompositionRequests()`
  /// so queued requests bail immediately while keeping the compositor reusable after seeks.
  private let cancellationState = OSAllocatedUnfairLock(initialState: UInt64(0))

  // MARK: - Pre-baked GPU Caches (built ONCE per export)

  private struct StaticCanvasKey: Equatable {
    let backgroundStyle: BackgroundStyle
    let canvasSize: CGSize
    let videoRect: CGRect
    let cornerRadius: CGFloat
    let shadowIntensity: Double
  }

  private struct RoundedMaskKey: Equatable {
    let videoRect: CGRect
    let cornerRadius: CGFloat
  }

  private var cachedStaticCanvasKey: StaticCanvasKey?
  private var cachedStaticCanvasImage: CIImage?
  private var cachedStaticCanvasBuffer: CVPixelBuffer?

  private var cachedMaskKey: RoundedMaskKey?
  private var cachedMaskImage: CIImage?
  private var cachedMaskBuffer: CVPixelBuffer?

  private var frameCount = 0

  // MARK: - AVVideoCompositing Protocol

  func renderContextChanged(_ newRenderContext: AVVideoCompositionRenderContext) {
    queue.sync {
      let sizeChanged = renderContext?.size != newRenderContext.size
      renderContext = newRenderContext
      if sizeChanged {
        invalidateCaches()
      }
    }
  }

  func startRequest(_ request: AVAsynchronousVideoCompositionRequest) {
    let requestGeneration = cancellationState.withLock { $0 }
    queue.async { [weak self] in
      guard let self else {
        request.finishCancelledRequest()
        return
      }
      if self.cancellationState.withLock({ $0 }) != requestGeneration {
        request.finishCancelledRequest()
        return
      }
      autoreleasepool {
        self.processRequest(request, generation: requestGeneration)
      }
    }
  }

  func cancelAllPendingVideoCompositionRequests() {
    cancellationState.withLock { $0 &+= 1 }
  }

  // MARK: - Frame Processing

  private func invalidateCaches() {
    cachedStaticCanvasKey = nil
    cachedStaticCanvasImage = nil
    cachedStaticCanvasBuffer = nil
    cachedMaskKey = nil
    cachedMaskImage = nil
    cachedMaskBuffer = nil
  }

  private func processRequest(
    _ request: AVAsynchronousVideoCompositionRequest,
    generation: UInt64
  ) {
    if cancellationState.withLock({ $0 }) != generation {
      request.finishCancelledRequest()
      return
    }

    frameCount += 1
    let currentTime = CMTimeGetSeconds(request.compositionTime)

    guard let instruction = request.videoCompositionInstruction as? ZoomVideoCompositionInstruction else {
      DiagnosticLogger.shared.log(
        .error,
        .export,
        "Zoom compositor request failed; invalid instruction type",
        context: ["frame": "\(frameCount)"]
      )
      request.finish(with: ZoomCompositor.ZoomCompositorError.compositionFailed)
      return
    }

    guard let sourceBuffer = request.sourceFrame(byTrackID: instruction.trackID) else {
      let availableTrackIDs = request.sourceTrackIDs.map(\.int32Value)
      DiagnosticLogger.shared.log(
        .error,
        .export,
        "Zoom compositor source frame missing",
        context: [
          "frame": "\(frameCount)",
          "expectedTrackID": "\(instruction.trackID)",
          "availableTrackCount": "\(availableTrackIDs.count)",
        ]
      )

      if let firstTrackID = availableTrackIDs.first,
         let fallbackBuffer = request.sourceFrame(byTrackID: firstTrackID) {
        request.finish(withComposedVideoFrame: fallbackBuffer)
        return
      }

      request.finish(with: ZoomCompositor.ZoomCompositorError.trackMismatch(
        expected: instruction.trackID,
        available: availableTrackIDs
      ))
      return
    }

    let cameraState = VideoEditorAutoFocusEngine.resolvedCameraState(
      at: currentTime,
      segments: instruction.zooms,
      autoFocusPaths: instruction.autoFocusPaths,
      transitionDuration: instruction.transitionDuration
    )
    let zoomLevel = cameraState.zoomLevel
    let zoomCenter = cameraState.center
    let sourceSize = CGSize(
      width: CVPixelBufferGetWidth(sourceBuffer),
      height: CVPixelBufferGetHeight(sourceBuffer)
    )
    let outputSize = instruction.hasBackground ? instruction.paddedRenderSize : instruction.renderSize
    let needsCanvasFit = abs(sourceSize.width - outputSize.width) > 0.5
      || abs(sourceSize.height - outputSize.height) > 0.5

    // Fast passthrough when no zoom, no background, and source already matches output dimensions.
    if zoomLevel <= minimumRenderableZoomLevel, !instruction.hasBackground, !needsCanvasFit {
      request.finish(withComposedVideoFrame: sourceBuffer)
      return
    }

    if cancellationState.withLock({ $0 }) != generation {
      request.finishCancelledRequest()
      return
    }

    guard let outputBuffer = applyEffects(
      to: sourceBuffer,
      sourceSize: sourceSize,
      zoomLevel: zoomLevel,
      center: zoomCenter,
      instruction: instruction
    ) else {
      if frameCount == 1 || frameCount % 30 == 0 {
        DiagnosticLogger.shared.log(
          .warning,
          .export,
          "Zoom compositor effects failed; passed through source frame",
          context: ["frame": "\(frameCount)"]
        )
      }
      request.finish(withComposedVideoFrame: sourceBuffer)
      return
    }

    request.finish(withComposedVideoFrame: outputBuffer)
  }

  private func applyEffects(
    to sourceBuffer: CVPixelBuffer,
    sourceSize: CGSize,
    zoomLevel: CGFloat,
    center: CGPoint,
    instruction: ZoomVideoCompositionInstruction
  ) -> CVPixelBuffer? {
    guard let renderContext, let outputBuffer = renderContext.newPixelBuffer() else {
      return nil
    }

    let outputWidth = CGFloat(CVPixelBufferGetWidth(outputBuffer))
    let outputHeight = CGFloat(CVPixelBufferGetHeight(outputBuffer))
    let outputSize = CGSize(width: outputWidth, height: outputHeight)
    let outputBounds = CGRect(origin: .zero, size: outputSize)

    // Determine exact destination rectangle of the video inside the output buffer.
    let videoAreaSize = instruction.hasBackground ? instruction.renderSize : outputSize
    let fittedInVideoArea = VideoEditorExportLayout.aspectFitRect(
      sourceSize: sourceSize,
      in: videoAreaSize
    )

    let videoRectInCanvas: CGRect
    if instruction.hasBackground {
      let padX = (outputSize.width - videoAreaSize.width) / 2
      let padY = (outputSize.height - videoAreaSize.height) / 2
      videoRectInCanvas = CGRect(
        x: (padX + fittedInVideoArea.origin.x).rounded(),
        y: (padY + fittedInVideoArea.origin.y).rounded(),
        width: fittedInVideoArea.width.rounded(),
        height: fittedInVideoArea.height.rounded()
      )
    } else {
      videoRectInCanvas = CGRect(
        x: fittedInVideoArea.origin.x.rounded(),
        y: fittedInVideoArea.origin.y.rounded(),
        width: fittedInVideoArea.width.rounded(),
        height: fittedInVideoArea.height.rounded()
      )
    }

    // Build source CIImage, apply zoom crop (edge-clamped to avoid bilinear edge halo),
    // and map directly into videoRectInCanvas in a single affine transform.
    let sourceImage = CIImage(cvPixelBuffer: sourceBuffer)
    let positionedVideo: CIImage
    if zoomLevel > minimumRenderableZoomLevel {
      let cropRect = ZoomCalculator.calculateCropRect(
        center: center,
        zoomLevel: zoomLevel,
        frameSize: sourceSize
      )
      let scaleX = videoRectInCanvas.width / max(cropRect.width, 1)
      let scaleY = videoRectInCanvas.height / max(cropRect.height, 1)
      positionedVideo = sourceImage
        .cropped(to: cropRect)
        .clampedToExtent()
        .transformed(by: CGAffineTransform(translationX: -cropRect.origin.x, y: -cropRect.origin.y))
        .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
        .transformed(by: CGAffineTransform(translationX: videoRectInCanvas.origin.x, y: videoRectInCanvas.origin.y))
    } else {
      let scaleX = videoRectInCanvas.width / max(sourceSize.width, 1)
      let scaleY = videoRectInCanvas.height / max(sourceSize.height, 1)
      positionedVideo = sourceImage
        .clampedToExtent()
        .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
        .transformed(by: CGAffineTransform(translationX: videoRectInCanvas.origin.x, y: videoRectInCanvas.origin.y))
    }

    let finalImage: CIImage
    if instruction.hasBackground {
      // Scale corner radius proportionally to the displayed video frame (matching preview).
      let minVideoDim = max(min(videoAreaSize.width, videoAreaSize.height), 1)
      let cornerScaleFactor = min(videoRectInCanvas.width, videoRectInCanvas.height) / minVideoDim
      let maxCornerRadius = min(videoRectInCanvas.width, videoRectInCanvas.height) / 2
      let effectiveCornerRadius = min(max(instruction.cornerRadius * cornerScaleFactor, 0), maxCornerRadius)

      let staticCanvas = prebakedStaticCanvas(
        style: instruction.backgroundStyle,
        canvasSize: outputSize,
        videoRect: videoRectInCanvas,
        cornerRadius: effectiveCornerRadius,
        shadowIntensity: instruction.backgroundShadowIntensity
      )

      if effectiveCornerRadius > 0.5,
         let mask = prebakedRoundedMask(videoRect: videoRectInCanvas, cornerRadius: effectiveCornerRadius),
         let blendFilter = CIFilter(name: "CIBlendWithAlphaMask")
      {
        // Single-pass GPU composite: blend rounded video directly over pre-baked background + shadow!
        let videoBounded = positionedVideo.cropped(to: videoRectInCanvas.insetBy(dx: -2, dy: -2))
        blendFilter.setValue(videoBounded, forKey: kCIInputImageKey)
        blendFilter.setValue(staticCanvas, forKey: kCIInputBackgroundImageKey)
        blendFilter.setValue(mask, forKey: kCIInputMaskImageKey)
        finalImage = (blendFilter.outputImage ?? staticCanvas).cropped(to: outputBounds)
      } else {
        finalImage = positionedVideo
          .cropped(to: videoRectInCanvas)
          .composited(over: staticCanvas)
          .cropped(to: outputBounds)
      }
    } else {
      let fillsOutput = abs(videoRectInCanvas.origin.x) < 0.5
        && abs(videoRectInCanvas.origin.y) < 0.5
        && abs(videoRectInCanvas.width - outputSize.width) < 0.5
        && abs(videoRectInCanvas.height - outputSize.height) < 0.5
      if fillsOutput {
        finalImage = positionedVideo.cropped(to: outputBounds)
      } else {
        let blackBackdrop = CIImage(color: .black).cropped(to: outputBounds)
        finalImage = positionedVideo
          .cropped(to: videoRectInCanvas)
          .composited(over: blackBackdrop)
          .cropped(to: outputBounds)
      }
    }

    VideoEditorMetalContext.shared.render(
      finalImage,
      to: outputBuffer,
      bounds: outputBounds,
      colorSpace: VideoEditorMetalContext.colorSpace
    )
    return outputBuffer
  }

  // MARK: - Pre-Baked Static Canvas & Rounded Mask

  private func prebakedStaticCanvas(
    style: BackgroundStyle,
    canvasSize: CGSize,
    videoRect: CGRect,
    cornerRadius: CGFloat,
    shadowIntensity: Double
  ) -> CIImage {
    let key = StaticCanvasKey(
      backgroundStyle: style,
      canvasSize: canvasSize,
      videoRect: videoRect,
      cornerRadius: cornerRadius,
      shadowIntensity: shadowIntensity
    )
    if cachedStaticCanvasKey == key, let cached = cachedStaticCanvasImage {
      return cached
    }

    let canvasRect = CGRect(origin: .zero, size: canvasSize)
    var combined = buildBackgroundCIImage(style: style, size: canvasSize).cropped(to: canvasRect)

    if let shadowCI = VideoEditorMetalContext.makeDropShadowCIImage(
      videoRect: videoRect,
      canvasSize: canvasSize,
      cornerRadius: cornerRadius,
      intensity: shadowIntensity
    ) {
      combined = shadowCI.composited(over: combined).cropped(to: canvasRect)
    }

    let baked = VideoEditorMetalContext.bakeToGPUImage(combined, size: canvasSize)
    cachedStaticCanvasKey = key
    cachedStaticCanvasImage = baked.ciImage
    cachedStaticCanvasBuffer = baked.backingBuffer
    return baked.ciImage
  }

  private func prebakedRoundedMask(videoRect: CGRect, cornerRadius: CGFloat) -> CIImage? {
    let key = RoundedMaskKey(videoRect: videoRect, cornerRadius: cornerRadius)
    if cachedMaskKey == key, let cached = cachedMaskImage {
      return cached
    }

    guard let baked = VideoEditorMetalContext.makeRoundedRectMaskGPU(
      rect: videoRect,
      cornerRadius: cornerRadius
    ) else {
      return nil
    }
    cachedMaskKey = key
    cachedMaskImage = baked.ciImage
    cachedMaskBuffer = baked.backingBuffer
    return baked.ciImage
  }

  // MARK: - Background Image Builders

  private func buildBackgroundCIImage(style: BackgroundStyle, size: CGSize) -> CIImage {
    let rect = CGRect(origin: .zero, size: size)

    switch style {
    case .none:
      return CIImage(color: .clear).cropped(to: rect)

    case .gradient(let preset):
      let cgColors = preset.colors.map(VideoEditorMetalContext.cgColor(from:))
      // Match preview LinearGradient(startPoint: .topLeading, endPoint: .bottomTrailing)
      // in bottom-left CoreGraphics space: topLeading = (0, height), bottomTrailing = (width, 0).
      if let cgImage = VideoEditorMetalContext.makeLinearGradientCGImage(
        cgColors: cgColors,
        size: size,
        startPoint: CGPoint(x: 0, y: size.height),
        endPoint: CGPoint(x: size.width, y: 0)
      ) {
        return CIImage(cgImage: cgImage)
      }
      return CIImage(color: .black).cropped(to: rect)

    case .solidColor(let color):
      let cgColor = VideoEditorMetalContext.cgColor(from: color)
      return CIImage(color: CIColor(cgColor: cgColor)).cropped(to: rect)

    case .wallpaper(let url):
      guard let resolved = resolveWallpaperCIImage(from: url, size: size) else {
        return CIImage(color: .black).cropped(to: rect)
      }
      return resolved

    case .blurred(let url):
      guard let resolved = resolveWallpaperCIImage(from: url, size: size) else {
        return CIImage(color: .black).cropped(to: rect)
      }
      return VideoEditorMetalContext.clampedGaussianBlur(
        image: resolved,
        sigma: 20,
        outputRect: rect
      )
    }
  }

  /// Resolve either a built-in `preset://` `WallpaperPreset` or a file URL wallpaper scaled to fill `size`.
  private func resolveWallpaperCIImage(from url: URL, size: CGSize) -> CIImage? {
    if url.scheme == "preset",
       let presetName = url.host,
       let preset = WallpaperPreset(rawValue: presetName)
    {
      let cgColors = preset.colors.map(VideoEditorMetalContext.cgColor(from:))
      // Match WallpaperPreset.gradient (startPoint: .top, endPoint: .bottom) in bottom-left CG space.
      if let cgImage = VideoEditorMetalContext.makeLinearGradientCGImage(
        cgColors: cgColors,
        size: size,
        startPoint: CGPoint(x: size.width / 2, y: size.height),
        endPoint: CGPoint(x: size.width / 2, y: 0)
      ) {
        return CIImage(cgImage: cgImage)
      }
    }

    let didStartAccessing = url.startAccessingSecurityScopedResource()
    defer {
      if didStartAccessing {
        url.stopAccessingSecurityScopedResource()
      }
    }
    guard let raw = CIImage(contentsOf: url) else {
      return nil
    }
    return VideoEditorMetalContext.scaleToFill(image: raw, targetSize: size)
  }
}
