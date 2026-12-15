//
//  GIFConverter.swift
//  Cinderdeck
//
//  Converts video files to animated GIF using sequential AVAssetReader + Metal CIContext + ImageIO
//  in O(1) RAM with duplicate-frame coalescing. Pure Apple frameworks, completely off MainActor.
//

import AVFoundation
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers

// MARK: - Result Model

nonisolated struct GIFConversionResult: Codable, Equatable, Sendable {
  let outputURL: URL
  let width: Int
  let height: Int
  let totalSampledFrames: Int
  let writtenFrameCount: Int
  let deduplicatedFrameCount: Int
  let durationSeconds: Double
  let fileSizeBytes: Int64
}

// MARK: - Streaming O(1) RAM GIF Writer with Duplicate Coalescing

/// Streams CGImages directly into a GIF `CGImageDestination` using a single-frame lookbehind
/// buffer (O(1) RAM) and 32×18 luma grid SAD duplicate-frame coalescing.
nonisolated final class StreamingGIFWriter {
  private static let fingerprintWidth = 32
  private static let fingerprintHeight = 18
  private static let fingerprintPixelCount = fingerprintWidth * fingerprintHeight

  private let outputURL: URL
  private let destination: CGImageDestination
  private let dedupeStaticFrames: Bool
  private let dedupeThreshold: Double
  private let maxCoalescedDelay: Double

  private let fingerprintContext: CGContext?
  private var fingerprintBuffer: [UInt8]
  private var pendingFingerprint: [UInt8]?
  private var pendingImage: CGImage?
  private var pendingDuration: Double = 0

  private(set) var totalSampledFrames: Int = 0
  private(set) var writtenFrameCount: Int = 0
  private(set) var deduplicatedFrameCount: Int = 0
  private(set) var totalDuration: Double = 0
  private var isFinalized = false

  init(
    outputURL: URL,
    expectedMaxFrames: Int,
    loopCount: Int = 0,
    dedupeStaticFrames: Bool = true,
    dedupeThreshold: Double = 2.0,
    maxCoalescedDelay: Double = 10.0
  ) throws {
    self.outputURL = outputURL
    self.dedupeStaticFrames = dedupeStaticFrames
    self.dedupeThreshold = max(dedupeThreshold, 0)
    self.maxCoalescedDelay = max(maxCoalescedDelay, 0.2)

    try FileManager.default.createDirectory(
      at: outputURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    try? FileManager.default.removeItem(at: outputURL)

    let capacity = max(expectedMaxFrames, 1)
    guard let destination = CGImageDestinationCreateWithURL(
      outputURL as CFURL,
      UTType.gif.identifier as CFString,
      capacity,
      nil
    ) else {
      throw GIFConversionError.destinationCreationFailed
    }
    self.destination = destination

    let gifProperties: [String: Any] = [
      kCGImagePropertyGIFDictionary as String: [
        kCGImagePropertyGIFLoopCount as String: loopCount,
        kCGImagePropertyGIFHasGlobalColorMap as String: true,
      ]
    ]
    CGImageDestinationSetProperties(destination, gifProperties as CFDictionary)

    self.fingerprintBuffer = [UInt8](repeating: 0, count: Self.fingerprintPixelCount)
    if dedupeStaticFrames {
      let graySpace = CGColorSpaceCreateDeviceGray()
      self.fingerprintContext = CGContext(
        data: nil,
        width: Self.fingerprintWidth,
        height: Self.fingerprintHeight,
        bitsPerComponent: 8,
        bytesPerRow: Self.fingerprintWidth,
        space: graySpace,
        bitmapInfo: CGImageAlphaInfo.none.rawValue
      )
      self.fingerprintContext?.interpolationQuality = .low
    } else {
      self.fingerprintContext = nil
    }
  }

  /// Append a frame with its display duration in seconds.
  /// If `dedupeStaticFrames` is enabled and the frame matches the previous pending frame
  /// within `dedupeThreshold`, the duplicate is dropped and its duration is coalesced.
  func append(image: CGImage, duration: Double) {
    guard !isFinalized else { return }
    let safeDuration = max(duration, 0.01)
    totalSampledFrames += 1
    totalDuration += safeDuration

    if dedupeStaticFrames {
      let fingerprint = computeLumaFingerprint(for: image)
      if let previousFingerprint = pendingFingerprint,
         pendingImage != nil,
         pendingDuration + safeDuration <= maxCoalescedDelay,
         meanAbsoluteDifference(previousFingerprint, fingerprint) <= dedupeThreshold
      {
        pendingDuration += safeDuration
        deduplicatedFrameCount += 1
        return
      }

      flushPendingFrame()
      pendingImage = image
      pendingFingerprint = fingerprint
      pendingDuration = safeDuration
    } else {
      flushPendingFrame()
      pendingImage = image
      pendingDuration = safeDuration
    }
  }

  /// Flush the final pending frame and finalize the GIF file on disk.
  func finalize() throws -> (
    totalSampledFrames: Int,
    writtenFrameCount: Int,
    deduplicatedFrameCount: Int,
    totalDuration: Double
  ) {
    guard !isFinalized else {
      return (totalSampledFrames, writtenFrameCount, deduplicatedFrameCount, totalDuration)
    }
    isFinalized = true

    flushPendingFrame()

    guard writtenFrameCount > 0 else {
      try? FileManager.default.removeItem(at: outputURL)
      throw GIFConversionError.noFrames
    }

    guard CGImageDestinationFinalize(destination) else {
      throw GIFConversionError.finalizationFailed
    }

    return (totalSampledFrames, writtenFrameCount, deduplicatedFrameCount, totalDuration)
  }

  private func flushPendingFrame() {
    guard let image = pendingImage else { return }
    let delay = max((pendingDuration * 100.0).rounded() / 100.0, 0.02)
    let frameProperties: [String: Any] = [
      kCGImagePropertyGIFDictionary as String: [
        kCGImagePropertyGIFDelayTime as String: delay,
        kCGImagePropertyGIFUnclampedDelayTime as String: pendingDuration,
      ]
    ]
    CGImageDestinationAddImage(destination, image, frameProperties as CFDictionary)
    writtenFrameCount += 1
    pendingImage = nil
    pendingFingerprint = nil
    pendingDuration = 0
  }

  private func computeLumaFingerprint(for image: CGImage) -> [UInt8] {
    guard let context = fingerprintContext, let rawData = context.data else {
      return []
    }
    let rect = CGRect(x: 0, y: 0, width: Self.fingerprintWidth, height: Self.fingerprintHeight)
    context.draw(image, in: rect)
    let bytes = rawData.assumingMemoryBound(to: UInt8.self)
    for i in 0..<Self.fingerprintPixelCount {
      fingerprintBuffer[i] = bytes[i]
    }
    return fingerprintBuffer
  }

  private func meanAbsoluteDifference(_ lhs: [UInt8], _ rhs: [UInt8]) -> Double {
    guard lhs.count == Self.fingerprintPixelCount, rhs.count == Self.fingerprintPixelCount else {
      return .greatestFiniteMagnitude
    }
    var sum = 0
    for i in 0..<Self.fingerprintPixelCount {
      let diff = Int(lhs[i]) - Int(rhs[i])
      sum += diff < 0 ? -diff : diff
    }
    return Double(sum) / Double(Self.fingerprintPixelCount)
  }
}

// MARK: - GIFConverter

/// Converts a video file to an animated GIF completely off MainActor using sequential
/// `AVAssetReader` streaming in O(1) RAM with duplicate-frame coalescing.
nonisolated final class GIFConverter: Sendable {

  /// GIF generation parameters.
  struct Options: Equatable, Sendable {
    /// Frame rate for the GIF (higher = smoother but larger).
    var fps: Int = 15

    /// Max output width in pixels (source width used if smaller).
    var maxWidth: CGFloat = 960

    /// Infinite loop by default (0 = infinite).
    var loopCount: Int = 0

    /// Coalesce consecutive visually-identical frames by extending the prior frame's delay.
    var dedupeStaticFrames: Bool = true

    /// Mean absolute luma difference threshold (0...255 on a 32×18 grid) for duplicate detection.
    var dedupeThreshold: Double = 2.0

    /// Optional source time range (seconds) to convert.
    var trimRange: ClosedRange<TimeInterval>? = nil

    /// Balanced defaults: 15fps @ up to 960px wide with static-frame deduplication.
    static let `default` = Options()
  }

  /// Backward-compatible entrypoint used by `RecordingCoordinator.handleGIFConversion`.
  /// Writes `<videoBaseName>.gif` next to `videoURL` and dispatches progress updates to MainActor.
  static func convert(
    videoURL: URL,
    options: Options = .default,
    onProgress: @MainActor @Sendable @escaping (Double) -> Void
  ) async throws -> URL {
    let (sourceAccess, outputDirectoryAccess) = await MainActor.run {
      (
        SandboxFileAccessManager.shared.beginAccessingURL(videoURL),
        SandboxFileAccessManager.shared.beginAccessingURL(videoURL.deletingLastPathComponent())
      )
    }
    defer {
      sourceAccess.stop()
      outputDirectoryAccess.stop()
    }

    let gifURL = videoURL.deletingPathExtension().appendingPathExtension("gif")
    let result = try await convertVideo(
      at: videoURL,
      to: gifURL,
      fps: options.fps,
      maxWidth: Int(options.maxWidth.rounded()),
      loopCount: options.loopCount,
      dedupeStaticFrames: options.dedupeStaticFrames,
      dedupeThreshold: options.dedupeThreshold,
      trimRange: options.trimRange,
      onProgress: { value in
        Task { @MainActor in
          onProgress(value)
        }
      }
    )
    return result.outputURL
  }

  /// Stream-convert any video asset to an animated GIF completely off MainActor in O(1) RAM.
  static func convertVideo(
    at videoURL: URL,
    to outputURL: URL? = nil,
    fps: Int = 15,
    maxWidth: Int = 960,
    loopCount: Int = 0,
    dedupeStaticFrames: Bool = true,
    dedupeThreshold: Double = 2.0,
    trimRange: ClosedRange<TimeInterval>? = nil,
    onProgress: (@Sendable (Double) -> Void)? = nil
  ) async throws -> GIFConversionResult {
    let clampedFPS = max(1, min(fps, 60))
    let clampedMaxWidth = max(64, maxWidth)
    let resolvedOutputURL = outputURL ?? videoURL.deletingPathExtension().appendingPathExtension("gif")

    DiagnosticLogger.shared.log(.info, .recording, "GIF conversion pipeline started", context: [
      "file": videoURL.lastPathComponent,
      "fps": "\(clampedFPS)",
      "maxWidth": "\(clampedMaxWidth)",
      "dedupe": dedupeStaticFrames ? "true" : "false",
    ])

    let asset = AVURLAsset(url: videoURL)
    let duration = try await asset.load(.duration)
    let totalDurationSeconds = CMTimeGetSeconds(duration)
    guard totalDurationSeconds > 0, totalDurationSeconds.isFinite else {
      DiagnosticLogger.shared.log(.error, .recording, "GIF conversion invalid video duration", context: [
        "file": videoURL.lastPathComponent,
        "durationSeconds": "\(totalDurationSeconds)",
      ])
      throw GIFConversionError.invalidVideo
    }

    guard let videoTrack = try await asset.loadTracks(withMediaType: .video).first else {
      DiagnosticLogger.shared.log(.error, .recording, "GIF conversion found no video track", context: [
        "file": videoURL.lastPathComponent
      ])
      throw GIFConversionError.invalidVideo
    }

    let naturalSize = try await videoTrack.load(.naturalSize)
    let preferredTransform = try await videoTrack.load(.preferredTransform)
    let transformedBounds = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
    let displaySize = CGSize(
      width: max(abs(transformedBounds.width), 2),
      height: max(abs(transformedBounds.height), 2)
    )

    // Never upscale beyond source dimensions.
    let scale = min(1.0, CGFloat(clampedMaxWidth) / displaySize.width)
    let outputWidth = max(Int((displaySize.width * scale).rounded()), 2)
    let outputHeight = max(Int((displaySize.height * scale).rounded()), 2)

    let effectiveStart: TimeInterval
    let effectiveEnd: TimeInterval
    if let range = trimRange {
      effectiveStart = max(0, min(range.lowerBound, totalDurationSeconds))
      effectiveEnd = max(effectiveStart, min(range.upperBound, totalDurationSeconds))
    } else {
      effectiveStart = 0
      effectiveEnd = totalDurationSeconds
    }

    let clipDuration = effectiveEnd - effectiveStart
    guard clipDuration > 0.01 else {
      throw GIFConversionError.noFrames
    }

    let step = 1.0 / Double(clampedFPS)
    let expectedMaxFrames = max(Int(ceil(clipDuration * Double(clampedFPS))) + 16, 2)

    DiagnosticLogger.shared.log(.debug, .recording, "GIF streaming conversion plan", context: [
      "durationSeconds": String(format: "%.3f", clipDuration),
      "sourceSize": "\(Int(displaySize.width))x\(Int(displaySize.height))",
      "outputSize": "\(outputWidth)x\(outputHeight)",
      "expectedMaxFrames": "\(expectedMaxFrames)",
    ])

    let result: GIFConversionResult = try await Task.detached(priority: .userInitiated) {
      try Self.streamDecodeAndWriteGIF(
        asset: asset,
        videoTrack: videoTrack,
        preferredTransform: preferredTransform,
        outputURL: resolvedOutputURL,
        outputWidth: outputWidth,
        outputHeight: outputHeight,
        startSeconds: effectiveStart,
        endSeconds: effectiveEnd,
        stepSeconds: step,
        expectedMaxFrames: expectedMaxFrames,
        loopCount: loopCount,
        dedupeStaticFrames: dedupeStaticFrames,
        dedupeThreshold: dedupeThreshold,
        onProgress: onProgress
      )
    }.value

    let fileSizeMB = String(format: "%.2f", Double(result.fileSizeBytes) / 1_048_576.0)
    DiagnosticLogger.shared.log(.info, .recording, "GIF conversion completed", context: [
      "file": result.outputURL.lastPathComponent,
      "sampledFrames": "\(result.totalSampledFrames)",
      "writtenFrames": "\(result.writtenFrameCount)",
      "deduplicatedFrames": "\(result.deduplicatedFrameCount)",
      "fileSizeMB": fileSizeMB,
    ])

    return result
  }

  private static func streamDecodeAndWriteGIF(
    asset: AVAsset,
    videoTrack: AVAssetTrack,
    preferredTransform: CGAffineTransform,
    outputURL: URL,
    outputWidth: Int,
    outputHeight: Int,
    startSeconds: TimeInterval,
    endSeconds: TimeInterval,
    stepSeconds: TimeInterval,
    expectedMaxFrames: Int,
    loopCount: Int,
    dedupeStaticFrames: Bool,
    dedupeThreshold: Double,
    onProgress: (@Sendable (Double) -> Void)?
  ) throws -> GIFConversionResult {
    let reader: AVAssetReader
    do {
      reader = try AVAssetReader(asset: asset)
    } catch {
      throw GIFConversionError.invalidVideo
    }

    let clipDuration = endSeconds - startSeconds
    reader.timeRange = CMTimeRange(
      start: CMTime(seconds: startSeconds, preferredTimescale: 600),
      duration: CMTime(seconds: clipDuration, preferredTimescale: 600)
    )

    let outputSettings: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    let trackOutput = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: outputSettings)
    trackOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(trackOutput) else {
      throw GIFConversionError.invalidVideo
    }
    reader.add(trackOutput)

    guard reader.startReading() else {
      throw reader.error ?? GIFConversionError.invalidVideo
    }
    defer {
      if reader.status == .reading {
        reader.cancelReading()
      }
    }

    let writer = try StreamingGIFWriter(
      outputURL: outputURL,
      expectedMaxFrames: expectedMaxFrames,
      loopCount: loopCount,
      dedupeStaticFrames: dedupeStaticFrames,
      dedupeThreshold: dedupeThreshold
    )

    let outputBounds = CGRect(x: 0, y: 0, width: outputWidth, height: outputHeight)
    let ciContext = VideoEditorMetalContext.shared
    let colorSpace = VideoEditorMetalContext.colorSpace

    var nextSampleTime = startSeconds
    var lastAcceptedImage: CGImage?
    var lastAcceptedPTS: TimeInterval = startSeconds
    var lastReportedProgress: Double = -1

    while reader.status == .reading {
      try Task.checkCancellation()

      var shouldBreak = false
      autoreleasepool {
        guard let sampleBuffer = trackOutput.copyNextSampleBuffer() else {
          shouldBreak = true
          return
        }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer).seconds
        guard pts.isFinite else { return }

        // Skip intermediate frames between target GIF timestamps without resizing or encoding.
        if lastAcceptedImage != nil, pts + 0.0005 < nextSampleTime {
          return
        }

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
          return
        }

        guard let cgImage = renderResizedFrame(
          pixelBuffer: pixelBuffer,
          preferredTransform: preferredTransform,
          outputWidth: outputWidth,
          outputHeight: outputHeight,
          outputBounds: outputBounds,
          ciContext: ciContext,
          colorSpace: colorSpace
        ) else {
          return
        }

        if let prevImage = lastAcceptedImage {
          let frameDuration = max(stepSeconds, pts - lastAcceptedPTS)
          writer.append(image: prevImage, duration: frameDuration)
        }

        lastAcceptedImage = cgImage
        lastAcceptedPTS = max(pts, startSeconds)

        // Advance next sample threshold without drifting ahead of VFR gaps.
        if pts >= nextSampleTime {
          let stepsAdvanced = floor((pts - nextSampleTime) / stepSeconds) + 1
          nextSampleTime += stepsAdvanced * stepSeconds
        } else {
          nextSampleTime = lastAcceptedPTS + stepSeconds
        }

        if let onProgress {
          let fraction = min(max((pts - startSeconds) / max(clipDuration, 0.001), 0), 1) * 0.92
          if fraction - lastReportedProgress >= 0.02 {
            lastReportedProgress = fraction
            onProgress(fraction)
          }
        }
      }

      if shouldBreak {
        break
      }
    }

    if let finalImage = lastAcceptedImage {
      let remaining = max(stepSeconds, endSeconds - lastAcceptedPTS)
      writer.append(image: finalImage, duration: remaining)
      lastAcceptedImage = nil
    }

    let stats = try writer.finalize()
    onProgress?(1.0)

    let fileSizeBytes = (try? FileManager.default.attributesOfItem(atPath: outputURL.path)[.size] as? NSNumber)?.int64Value ?? 0

    return GIFConversionResult(
      outputURL: outputURL,
      width: outputWidth,
      height: outputHeight,
      totalSampledFrames: stats.totalSampledFrames,
      writtenFrameCount: stats.writtenFrameCount,
      deduplicatedFrameCount: stats.deduplicatedFrameCount,
      durationSeconds: stats.totalDuration,
      fileSizeBytes: fileSizeBytes
    )
  }

  private static func renderResizedFrame(
    pixelBuffer: CVPixelBuffer,
    preferredTransform: CGAffineTransform,
    outputWidth: Int,
    outputHeight: Int,
    outputBounds: CGRect,
    ciContext: CIContext,
    colorSpace: CGColorSpace
  ) -> CGImage? {
    var image = CIImage(cvPixelBuffer: pixelBuffer)
    if !preferredTransform.isIdentity {
      image = VideoEditorMetalContext.applyingPreferredTransform(preferredTransform, to: image)
    }

    let srcWidth = max(image.extent.width, 1)
    let srcHeight = max(image.extent.height, 1)
    let scaleX = CGFloat(outputWidth) / srcWidth
    let scaleY = CGFloat(outputHeight) / srcHeight

    if abs(scaleX - 1.0) > 0.001 || abs(scaleY - 1.0) > 0.001 {
      image = image
        .clampedToExtent()
        .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
        .cropped(to: outputBounds)
    } else {
      image = image.cropped(to: outputBounds)
    }

    return ciContext.createCGImage(image, from: outputBounds, format: .RGBA8, colorSpace: colorSpace)
  }
}

// MARK: - Errors

nonisolated enum GIFConversionError: Error, LocalizedError, Sendable {
  case invalidVideo
  case noFrames
  case destinationCreationFailed
  case finalizationFailed

  var errorDescription: String? {
    switch self {
    case .invalidVideo: return L10n.GIF.invalidVideo
    case .noFrames: return L10n.GIF.noFramesFromVideo
    case .destinationCreationFailed: return L10n.GIF.cannotCreateOutputFile
    case .finalizationFailed: return L10n.GIF.finalizeFailed
    }
  }
}
