//
//  VideoQAService.swift
//  Cinderdeck
//
//  Fast single-pass AVAssetReader frame extraction and visual QA contact-sheet
//  generation with burned-in timestamp pills and marker badges. Completely nonisolated.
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

// MARK: - Models

nonisolated struct ExtractedVideoFrame: Codable, Equatable, Sendable {
  let timestamp: Double
  let width: Int
  let height: Int
  let jpegData: Data
}

nonisolated struct ContactSheetMarker: Codable, Equatable, Sendable {
  var time: Double
  var label: String

  init(time: Double, label: String) {
    self.time = time
    self.label = label
  }
}

nonisolated struct ContactSheetCell: Codable, Equatable, Sendable {
  let index: Int
  let row: Int
  let column: Int
  let timestamp: Double
  let label: String?
}

nonisolated struct ContactSheetResult: Codable, Equatable, Sendable {
  let outputURL: URL?
  let jpegData: Data
  let width: Int
  let height: Int
  let columns: Int
  let rows: Int
  let videoDuration: Double
  let cells: [ContactSheetCell]
}

nonisolated enum VideoQAError: Error, LocalizedError, Sendable {
  case invalidVideo
  case noVideoTrack
  case noFramesExtracted
  case encodingFailed

  var errorDescription: String? {
    switch self {
    case .invalidVideo:
      return "Unable to read video asset for QA sampling."
    case .noVideoTrack:
      return "Video asset contains no video track."
    case .noFramesExtracted:
      return "No frames could be extracted from the video."
    case .encodingFailed:
      return "Failed to encode JPEG image data."
    }
  }
}

// MARK: - VideoQAService

nonisolated enum VideoQAService {

  private struct SampleTarget {
    let timestamp: Double
    let label: String?
  }

  /// Extract frames at the requested timestamps (seconds) as JPEG data.
  /// Uses sequential `AVAssetReader` when `timestamps.count > 4` to avoid repeated keyframe seek penalties.
  static func extractFrames(
    videoURL: URL,
    timestamps: [Double],
    maxWidth: Int = 960,
    jpegQuality: Double = 0.85
  ) async throws -> [ExtractedVideoFrame] {
    guard !timestamps.isEmpty else { return [] }

    let clampedMaxWidth = max(64, maxWidth)
    let clampedQuality = min(max(jpegQuality, 0.1), 1.0)

    let asset = AVURLAsset(url: videoURL)
    let duration = try await asset.load(.duration)
    let durationSeconds = CMTimeGetSeconds(duration)
    guard durationSeconds > 0, durationSeconds.isFinite else {
      throw VideoQAError.invalidVideo
    }

    guard let videoTrack = try await asset.loadTracks(withMediaType: .video).first else {
      throw VideoQAError.noVideoTrack
    }

    let naturalSize = try await videoTrack.load(.naturalSize)
    let preferredTransform = try await videoTrack.load(.preferredTransform)
    let displaySize = resolvedDisplaySize(naturalSize: naturalSize, transform: preferredTransform)

    let clampedTimestamps = timestamps
      .filter(\.isFinite)
      .map { min(max($0, 0), max(durationSeconds - 0.001, 0)) }
      .sorted()

    guard !clampedTimestamps.isEmpty else { return [] }

    let sampledImages: [(timestamp: Double, image: CGImage)]
    if clampedTimestamps.count > 4 {
      sampledImages = try await Task.detached(priority: .userInitiated) {
        try Self.sampleSequentially(
          asset: asset,
          videoTrack: videoTrack,
          preferredTransform: preferredTransform,
          displaySize: displaySize,
          timestamps: clampedTimestamps,
          maxWidth: clampedMaxWidth
        )
      }.value
    } else {
      sampledImages = try await sampleWithImageGenerator(
        asset: asset,
        displaySize: displaySize,
        timestamps: clampedTimestamps,
        maxWidth: clampedMaxWidth
      )
    }

    guard !sampledImages.isEmpty else {
      throw VideoQAError.noFramesExtracted
    }

    return try sampledImages.map { item in
      let data = try encodeJPEG(item.image, quality: clampedQuality)
      return ExtractedVideoFrame(
        timestamp: item.timestamp,
        width: item.image.width,
        height: item.image.height,
        jpegData: data
      )
    }
  }

  /// Generate a visual QA contact-sheet JPEG in a single sequential pass over the video.
  /// Prioritizes `markers` when provided and fills remaining slots with evenly-spaced timestamps.
  static func generateContactSheet(
    videoURL: URL,
    outputURL: URL? = nil,
    columns: Int = 4,
    rows: Int = 3,
    width: Int = 1440,
    jpegQuality: Double = 0.86,
    markers: [ContactSheetMarker] = []
  ) async throws -> ContactSheetResult {
    let clampedCols = max(1, min(columns, 10))
    let clampedRows = max(1, min(rows, 10))
    let clampedWidth = max(320, min(width, 4096))
    let clampedQuality = min(max(jpegQuality, 0.1), 1.0)
    let totalSlots = clampedCols * clampedRows

    let asset = AVURLAsset(url: videoURL)
    let duration = try await asset.load(.duration)
    let durationSeconds = CMTimeGetSeconds(duration)
    guard durationSeconds > 0, durationSeconds.isFinite else {
      throw VideoQAError.invalidVideo
    }

    guard let videoTrack = try await asset.loadTracks(withMediaType: .video).first else {
      throw VideoQAError.noVideoTrack
    }

    let naturalSize = try await videoTrack.load(.naturalSize)
    let preferredTransform = try await videoTrack.load(.preferredTransform)
    let displaySize = resolvedDisplaySize(naturalSize: naturalSize, transform: preferredTransform)

    let targets = planContactSheetTargets(
      duration: durationSeconds,
      count: totalSlots,
      markers: markers
    )

    let outerMargin: CGFloat = 16
    let gutter: CGFloat = 10
    let cellPixelWidth = max(
      64,
      Int(ceil((CGFloat(clampedWidth) - outerMargin * 2 - gutter * CGFloat(clampedCols - 1)) / CGFloat(clampedCols)))
    )

    let sampled = try await Task.detached(priority: .userInitiated) {
      try Self.sampleSequentially(
        asset: asset,
        videoTrack: videoTrack,
        preferredTransform: preferredTransform,
        displaySize: displaySize,
        timestamps: targets.map(\.timestamp),
        maxWidth: cellPixelWidth
      )
    }.value

    guard !sampled.isEmpty else {
      throw VideoQAError.noFramesExtracted
    }

    let framesWithLabels: [(timestamp: Double, image: CGImage, label: String?)] = sampled.enumerated().map { idx, item in
      let label = idx < targets.count ? targets[idx].label : nil
      return (timestamp: item.timestamp, image: item.image, label: label)
    }

    let headerTitle = "\(videoURL.lastPathComponent)  •  \(Int(displaySize.width))×\(Int(displaySize.height))  •  \(formatTimestamp(durationSeconds))"

    return try composeContactSheet(
      frames: framesWithLabels,
      videoDuration: durationSeconds,
      headerTitle: headerTitle,
      columns: clampedCols,
      rows: clampedRows,
      width: clampedWidth,
      jpegQuality: clampedQuality,
      outputURL: outputURL
    )
  }

  /// Compose already-decoded frames into a dark contact-sheet JPEG with burned-in timestamp pills
  /// and optional marker labels.
  static func composeContactSheet(
    frames: [(timestamp: Double, image: CGImage, label: String?)],
    videoDuration: Double,
    headerTitle: String? = nil,
    columns: Int = 4,
    rows: Int = 3,
    width: Int = 1440,
    jpegQuality: Double = 0.86,
    outputURL: URL? = nil
  ) throws -> ContactSheetResult {
    guard let firstImage = frames.first?.image else {
      throw VideoQAError.noFramesExtracted
    }

    let clampedCols = max(1, columns)
    let clampedRows = max(1, rows)
    let clampedWidth = max(320, width)
    let outerMargin: CGFloat = 16
    let gutter: CGFloat = 10
    let headerHeight: CGFloat = headerTitle != nil ? 30 : 0

    let cellWidth = (CGFloat(clampedWidth) - outerMargin * 2 - gutter * CGFloat(clampedCols - 1)) / CGFloat(clampedCols)
    let frameAspect = max(CGFloat(firstImage.width) / max(CGFloat(firstImage.height), 1), 0.35)
    let cellHeight = max((cellWidth / frameAspect).rounded(), 48)

    let totalHeight = Int(
      (outerMargin * 2 + headerHeight + cellHeight * CGFloat(clampedRows) + gutter * CGFloat(clampedRows - 1)).rounded()
    )
    let canvasSize = CGSize(width: clampedWidth, height: max(totalHeight, 64))

    let colorSpace = VideoEditorMetalContext.colorSpace
    guard let ctx = CGContext(
      data: nil,
      width: Int(canvasSize.width),
      height: Int(canvasSize.height),
      bitsPerComponent: 8,
      bytesPerRow: Int(canvasSize.width) * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      throw VideoQAError.encodingFailed
    }

    ctx.interpolationQuality = .high
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    // Deep charcoal studio backdrop.
    ctx.setFillColor(CGColor(red: 0.055, green: 0.067, blue: 0.090, alpha: 1))
    ctx.fill(CGRect(origin: .zero, size: canvasSize))

    // Optional crisp header bar (top of canvas in bottom-left CG coordinates).
    if let headerTitle, !headerTitle.isEmpty {
      let headerY = canvasSize.height - outerMargin - headerHeight + 8
      drawText(
        headerTitle,
        at: CGPoint(x: outerMargin + 2, y: headerY),
        fontSize: 12.5,
        weight: .medium,
        color: CGColor(red: 0.78, green: 0.82, blue: 0.88, alpha: 0.92),
        monospaced: false,
        in: ctx
      )
    }

    var cells: [ContactSheetCell] = []
    cells.reserveCapacity(frames.count)

    let gridTopY = canvasSize.height - outerMargin - headerHeight

    for (index, item) in frames.prefix(clampedCols * clampedRows).enumerated() {
      let row = index / clampedCols
      let col = index % clampedCols

      let cellX = outerMargin + CGFloat(col) * (cellWidth + gutter)
      let cellY = gridTopY - CGFloat(row + 1) * cellHeight - CGFloat(row) * gutter
      let cellRect = CGRect(x: cellX, y: cellY, width: cellWidth, height: cellHeight)
      let cellPath = CGPath(roundedRect: cellRect, cornerWidth: 6, cornerHeight: 6, transform: nil)

      // Dark cell card background + clipped frame draw.
      ctx.saveGState()
      ctx.addPath(cellPath)
      ctx.clip()

      ctx.setFillColor(CGColor(red: 0.086, green: 0.106, blue: 0.133, alpha: 1))
      ctx.fill(cellRect)

      let fitted = VideoEditorExportLayout.aspectFitRect(
        sourceSize: CGSize(width: item.image.width, height: item.image.height),
        in: cellRect.size
      )
      let drawRect = CGRect(
        x: cellRect.minX + fitted.origin.x,
        y: cellRect.minY + fitted.origin.y,
        width: fitted.width,
        height: fitted.height
      )
      ctx.draw(item.image, in: drawRect)

      // Burned-in timestamp pill (top-left of cell).
      let tsText = formatTimestamp(item.timestamp)
      let pillFontSize: CGFloat = max(10, min(12, cellWidth * 0.036))
      drawPillBadge(
        text: tsText,
        originTopLeft: CGPoint(x: cellRect.minX + 7, y: cellRect.maxY - 7),
        maxWidth: cellRect.width - 14,
        fontSize: pillFontSize,
        monospaced: true,
        backgroundColor: CGColor(red: 0.04, green: 0.05, blue: 0.07, alpha: 0.80),
        borderColor: CGColor(red: 1, green: 1, blue: 1, alpha: 0.16),
        textColor: CGColor(red: 0.96, green: 0.97, blue: 0.99, alpha: 1),
        in: ctx
      )

      // Optional marker label badge (bottom-left of cell).
      if let label = item.label, !label.isEmpty {
        drawPillBadge(
          text: label,
          originBottomLeft: CGPoint(x: cellRect.minX + 7, y: cellRect.minY + 7),
          maxWidth: cellRect.width - 14,
          fontSize: pillFontSize,
          monospaced: false,
          backgroundColor: CGColor(red: 0.145, green: 0.388, blue: 0.922, alpha: 0.88),
          borderColor: CGColor(red: 1, green: 1, blue: 1, alpha: 0.22),
          textColor: CGColor(red: 1, green: 1, blue: 1, alpha: 1),
          in: ctx
        )
      }

      ctx.restoreGState()

      // Subtle 1px card border.
      ctx.saveGState()
      ctx.addPath(cellPath)
      ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.10))
      ctx.setLineWidth(1)
      ctx.strokePath()
      ctx.restoreGState()

      cells.append(ContactSheetCell(
        index: index,
        row: row,
        column: col,
        timestamp: item.timestamp,
        label: item.label
      ))
    }

    guard let sheetImage = ctx.makeImage() else {
      throw VideoQAError.encodingFailed
    }

    let jpegData = try encodeJPEG(sheetImage, quality: min(max(jpegQuality, 0.1), 1.0))

    if let outputURL {
      try FileManager.default.createDirectory(
        at: outputURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      try jpegData.write(to: outputURL, options: .atomic)
    }

    return ContactSheetResult(
      outputURL: outputURL,
      jpegData: jpegData,
      width: sheetImage.width,
      height: sheetImage.height,
      columns: clampedCols,
      rows: clampedRows,
      videoDuration: videoDuration,
      cells: cells
    )
  }

  // MARK: - Sequential Single-Pass Reader

  private static func sampleSequentially(
    asset: AVAsset,
    videoTrack: AVAssetTrack,
    preferredTransform: CGAffineTransform,
    displaySize: CGSize,
    timestamps: [Double],
    maxWidth: Int
  ) throws -> [(timestamp: Double, image: CGImage)] {
    guard !timestamps.isEmpty else { return [] }

    let reader = try AVAssetReader(asset: asset)
    let outputSettings: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    let trackOutput = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: outputSettings)
    trackOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(trackOutput) else {
      throw VideoQAError.invalidVideo
    }
    reader.add(trackOutput)

    guard reader.startReading() else {
      throw reader.error ?? VideoQAError.invalidVideo
    }
    defer {
      if reader.status == .reading {
        reader.cancelReading()
      }
    }

    let scale = min(1.0, CGFloat(maxWidth) / max(displaySize.width, 1))
    let outW = max(Int((displaySize.width * scale).rounded()), 2)
    let outH = max(Int((displaySize.height * scale).rounded()), 2)
    let outBounds = CGRect(x: 0, y: 0, width: outW, height: outH)

    var results: [(timestamp: Double, image: CGImage)] = []
    results.reserveCapacity(timestamps.count)

    var targetIndex = 0
    var lastSampleBuffer: CMSampleBuffer?

    while reader.status == .reading && targetIndex < timestamps.count {
      try Task.checkCancellation()

      var shouldBreak = false
      autoreleasepool {
        guard let sampleBuffer = trackOutput.copyNextSampleBuffer() else {
          shouldBreak = true
          return
        }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer).seconds
        guard pts.isFinite else { return }

        lastSampleBuffer = sampleBuffer

        // Only run GPU resize/CGImage materialization when we actually reach a target timestamp!
        if pts + 0.002 >= timestamps[targetIndex] {
          if let cgImage = renderSampleBuffer(
            sampleBuffer,
            preferredTransform: preferredTransform,
            outputBounds: outBounds
          ) {
            while targetIndex < timestamps.count && pts + 0.002 >= timestamps[targetIndex] {
              results.append((timestamp: timestamps[targetIndex], image: cgImage))
              targetIndex += 1
            }
          }
        }
      }

      if shouldBreak {
        break
      }
    }

    // Fill any trailing timestamps slightly past the final decoded frame's PTS with the last frame.
    if targetIndex < timestamps.count, let trailingBuffer = lastSampleBuffer {
      if let trailingImage = renderSampleBuffer(
        trailingBuffer,
        preferredTransform: preferredTransform,
        outputBounds: outBounds
      ) {
        while targetIndex < timestamps.count {
          results.append((timestamp: timestamps[targetIndex], image: trailingImage))
          targetIndex += 1
        }
      }
    }

    return results
  }

  private static func sampleWithImageGenerator(
    asset: AVAsset,
    displaySize: CGSize,
    timestamps: [Double],
    maxWidth: Int
  ) async throws -> [(timestamp: Double, image: CGImage)] {
    let scale = min(1.0, CGFloat(maxWidth) / max(displaySize.width, 1))
    let maxSize = CGSize(
      width: max((displaySize.width * scale).rounded(), 2),
      height: max((displaySize.height * scale).rounded(), 2)
    )

    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = maxSize
    generator.requestedTimeToleranceBefore = CMTime(seconds: 0.04, preferredTimescale: 600)
    generator.requestedTimeToleranceAfter = CMTime(seconds: 0.04, preferredTimescale: 600)

    var results: [(timestamp: Double, image: CGImage)] = []
    results.reserveCapacity(timestamps.count)

    for ts in timestamps {
      try Task.checkCancellation()
      let cmTime = CMTime(seconds: ts, preferredTimescale: 600)
      let image: CGImage
      if #available(macOS 13.0, *) {
        image = try await generator.image(at: cmTime).image
      } else {
        image = try generator.copyCGImage(at: cmTime, actualTime: nil)
      }
      results.append((timestamp: ts, image: image))
    }

    return results
  }

  private static func renderSampleBuffer(
    _ sampleBuffer: CMSampleBuffer,
    preferredTransform: CGAffineTransform,
    outputBounds: CGRect
  ) -> CGImage? {
    guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return nil }
    var image = CIImage(cvPixelBuffer: pixelBuffer)
    if !preferredTransform.isIdentity {
      image = VideoEditorMetalContext.applyingPreferredTransform(preferredTransform, to: image)
    }

    let srcWidth = max(image.extent.width, 1)
    let srcHeight = max(image.extent.height, 1)
    let scaleX = outputBounds.width / srcWidth
    let scaleY = outputBounds.height / srcHeight
    if abs(scaleX - 1.0) > 0.001 || abs(scaleY - 1.0) > 0.001 {
      image = image
        .clampedToExtent()
        .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
        .cropped(to: outputBounds)
    } else {
      image = image.cropped(to: outputBounds)
    }

    return VideoEditorMetalContext.shared.createCGImage(
      image,
      from: outputBounds,
      format: .RGBA8,
      colorSpace: VideoEditorMetalContext.colorSpace
    )
  }

  // MARK: - Target Timestamp Planning

  private static func planContactSheetTargets(
    duration: Double,
    count: Int,
    markers: [ContactSheetMarker]
  ) -> [SampleTarget] {
    guard count > 0 else { return [] }
    let maxValidTime = max(duration - 0.02, 0)

    // Deduplicate markers within 0.15s of each other and cap at `count`.
    var selected: [SampleTarget] = []
    selected.reserveCapacity(count)

    let sortedMarkers = markers
      .filter { $0.time.isFinite }
      .map { ContactSheetMarker(time: min(max($0.time, 0), maxValidTime), label: $0.label) }
      .sorted { $0.time < $1.time }

    for marker in sortedMarkers {
      guard selected.count < count else { break }
      if let prev = selected.last, abs(prev.timestamp - marker.time) < 0.15 {
        continue
      }
      selected.append(SampleTarget(timestamp: marker.time, label: marker.label))
    }

    // Fill remaining slots with evenly-spaced timestamps across the video.
    let remaining = count - selected.count
    if remaining > 0 {
      let startMargin = duration > 0.5 ? duration * 0.03 : 0
      let endMargin = duration > 0.5 ? duration * 0.97 : maxValidTime
      let span = max(endMargin - startMargin, 0)

      let candidates: [Double]
      if count == 1 {
        candidates = [duration * 0.5]
      } else {
        candidates = (0..<count).map { i in
          startMargin + span * (Double(i) / Double(max(count - 1, 1)))
        }
      }

      // Pick evenly-spaced timestamps furthest from already-selected markers first.
      let minSpacing = max(duration / Double(count * 3), 0.05)
      for ts in candidates {
        guard selected.count < count else { break }
        let tooClose = selected.contains { abs($0.timestamp - ts) < minSpacing }
        if !tooClose {
          selected.append(SampleTarget(timestamp: min(max(ts, 0), maxValidTime), label: nil))
        }
      }

      // If markers clustered heavily, top up remaining slots sequentially from candidates.
      for ts in candidates where selected.count < count {
        selected.append(SampleTarget(timestamp: min(max(ts, 0), maxValidTime), label: nil))
      }
    }

    return selected.sorted { $0.timestamp < $1.timestamp }
  }

  // MARK: - Formatting & CoreText Drawing Helpers

  static func formatTimestamp(_ seconds: Double) -> String {
    let clamped = max(0, seconds)
    let totalTenths = Int((clamped * 10.0).rounded())
    let tenths = totalTenths % 10
    let totalSeconds = totalTenths / 10
    let secs = totalSeconds % 60
    let mins = totalSeconds / 60
    return String(format: "%d:%02d.%d", mins, secs, tenths)
  }

  private static func resolvedDisplaySize(naturalSize: CGSize, transform: CGAffineTransform) -> CGSize {
    let rect = CGRect(origin: .zero, size: naturalSize).applying(transform)
    return CGSize(width: max(abs(rect.width), 2), height: max(abs(rect.height), 2))
  }

  private static func encodeJPEG(_ image: CGImage, quality: Double) throws -> Data {
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(
      data as CFMutableData,
      UTType.jpeg.identifier as CFString,
      1,
      nil
    ) else {
      throw VideoQAError.encodingFailed
    }

    let options: [CFString: Any] = [
      kCGImageDestinationLossyCompressionQuality: quality,
    ]
    CGImageDestinationAddImage(destination, image, options as CFDictionary)
    guard CGImageDestinationFinalize(destination) else {
      throw VideoQAError.encodingFailed
    }
    return data as Data
  }

  private enum TextWeight {
    case regular
    case medium
    case semibold
  }

  private static func makeCTFont(size: CGFloat, weight: TextWeight, monospaced: Bool) -> CTFont {
    let name: CFString
    if monospaced {
      name = "Menlo-Bold" as CFString
    } else {
      switch weight {
      case .regular: name = "HelveticaNeue" as CFString
      case .medium: name = "HelveticaNeue-Medium" as CFString
      case .semibold: name = "HelveticaNeue-Bold" as CFString
      }
    }
    return CTFontCreateWithName(name, size, nil)
  }

  private static func drawText(
    _ text: String,
    at origin: CGPoint,
    fontSize: CGFloat,
    weight: TextWeight,
    color: CGColor,
    monospaced: Bool,
    in context: CGContext
  ) {
    let font = makeCTFont(size: fontSize, weight: weight, monospaced: monospaced)
    let attrs: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): color,
    ]
    let attrString = NSAttributedString(string: text, attributes: attrs)
    let line = CTLineCreateWithAttributedString(attrString)
    context.saveGState()
    context.textMatrix = .identity
    context.textPosition = origin
    CTLineDraw(line, context)
    context.restoreGState()
  }

  private static func drawPillBadge(
    text: String,
    originTopLeft: CGPoint? = nil,
    originBottomLeft: CGPoint? = nil,
    maxWidth: CGFloat,
    fontSize: CGFloat,
    monospaced: Bool,
    backgroundColor: CGColor,
    borderColor: CGColor,
    textColor: CGColor,
    in context: CGContext
  ) {
    let font = makeCTFont(size: fontSize, weight: .semibold, monospaced: monospaced)
    let padH: CGFloat = 7
    let padV: CGFloat = 3.5

    var displayText = text
    let attrs: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): textColor,
    ]
    var line = CTLineCreateWithAttributedString(NSAttributedString(string: displayText, attributes: attrs))
    var ascent: CGFloat = 0
    var descent: CGFloat = 0
    var leading: CGFloat = 0
    var textWidth = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))

    // Truncate long marker labels cleanly so badges stay inside their cell.
    let availableTextWidth = max(maxWidth - padH * 2, 24)
    if textWidth > availableTextWidth, displayText.count > 4 {
      while textWidth > availableTextWidth && displayText.count > 3 {
        displayText = String(displayText.dropLast())
        let truncated = displayText + "…"
        line = CTLineCreateWithAttributedString(NSAttributedString(string: truncated, attributes: attrs))
        textWidth = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
      }
    }

    let pillW = min(maxWidth, textWidth + padH * 2)
    let pillH = ascent + descent + padV * 2
    let pillOrigin: CGPoint
    if let topLeft = originTopLeft {
      pillOrigin = CGPoint(x: topLeft.x, y: topLeft.y - pillH)
    } else if let bottomLeft = originBottomLeft {
      pillOrigin = bottomLeft
    } else {
      pillOrigin = .zero
    }

    let pillRect = CGRect(origin: pillOrigin, size: CGSize(width: pillW, height: pillH))
    let radius = min(pillH / 2, 5)
    let path = CGPath(roundedRect: pillRect, cornerWidth: radius, cornerHeight: radius, transform: nil)

    context.saveGState()
    context.addPath(path)
    context.setFillColor(backgroundColor)
    context.fillPath()

    context.addPath(path)
    context.setStrokeColor(borderColor)
    context.setLineWidth(0.75)
    context.strokePath()

    context.textMatrix = .identity
    context.textPosition = CGPoint(
      x: pillRect.minX + padH,
      y: pillRect.minY + padV + descent
    )
    CTLineDraw(line, context)
    context.restoreGState()
  }
}
