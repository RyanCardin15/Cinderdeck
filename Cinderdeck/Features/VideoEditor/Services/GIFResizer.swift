//
//  GIFResizer.swift
//  Cinderdeck
//
//  Resizes animated GIF files using ImageIO.
//  Preserves frame delays, loop count, alpha transparency, and animation metadata
//  while reusing a single CGContext buffer in O(1) RAM.
//

import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import os.log

private let logger = Logger(subsystem: "Cinderdeck", category: "GIFResizer")

/// Resizes an animated GIF to target dimensions using ImageIO.
nonisolated final class GIFResizer: Sendable {

  /// Async off-MainActor resize entrypoint. Acquires sandbox access on MainActor when needed
  /// and runs the frame-resizing loop on a detached worker task.
  static func resizeAsync(
    sourceURL: URL,
    targetSize: CGSize,
    outputURL: URL,
    onProgress: (@Sendable (Double) -> Void)? = nil
  ) async throws {
    let (sourceAccess, outputDirAccess) = await MainActor.run {
      (
        SandboxFileAccessManager.shared.beginAccessingURL(sourceURL),
        SandboxFileAccessManager.shared.beginAccessingURL(outputURL.deletingLastPathComponent())
      )
    }
    defer {
      sourceAccess.stop()
      outputDirAccess.stop()
    }

    try await Task.detached(priority: .userInitiated) {
      try Self.resizeCore(
        sourceURL: sourceURL,
        targetSize: targetSize,
        outputURL: outputURL,
        onProgress: onProgress
      )
    }.value
  }

  /// Synchronous resize entrypoint kept source-compatible with `VideoEditorWindowController`.
  /// Reuses a single CGContext buffer across all frames inside `autoreleasepool` and preserves
  /// source alpha transparency.
  static func resize(
    sourceURL: URL,
    targetSize: CGSize,
    outputURL: URL,
    onProgress: @escaping (Double) -> Void
  ) throws {
    let didAccessSource = sourceURL.startAccessingSecurityScopedResource()
    let outputDirURL = outputURL.deletingLastPathComponent()
    let didAccessOutputDir = outputDirURL.startAccessingSecurityScopedResource()
    defer {
      if didAccessSource {
        sourceURL.stopAccessingSecurityScopedResource()
      }
      if didAccessOutputDir {
        outputDirURL.stopAccessingSecurityScopedResource()
      }
    }

    try resizeCore(
      sourceURL: sourceURL,
      targetSize: targetSize,
      outputURL: outputURL,
      onProgress: onProgress
    )
  }

  private static func resizeCore(
    sourceURL: URL,
    targetSize: CGSize,
    outputURL: URL,
    onProgress: ((Double) -> Void)?
  ) throws {
    guard let source = CGImageSourceCreateWithURL(sourceURL as CFURL, nil) else {
      throw GIFResizeError.cannotReadSource
    }

    let frameCount = CGImageSourceGetCount(source)
    guard frameCount > 0 else {
      throw GIFResizeError.noFrames
    }

    let sourceProperties = CGImageSourceCopyProperties(source, nil) as? [String: Any]
    let gifProperties = sourceProperties?[kCGImagePropertyGIFDictionary as String] as? [String: Any]
    let loopCount = gifProperties?[kCGImagePropertyGIFLoopCount as String] as? Int ?? 0

    try? FileManager.default.removeItem(at: outputURL)
    try FileManager.default.createDirectory(
      at: outputURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )

    guard let destination = CGImageDestinationCreateWithURL(
      outputURL as CFURL,
      UTType.gif.identifier as CFString,
      frameCount,
      nil
    ) else {
      throw GIFResizeError.cannotCreateDestination
    }

    let destGIFProperties: [String: Any] = [
      kCGImagePropertyGIFDictionary as String: [
        kCGImagePropertyGIFLoopCount as String: loopCount,
        kCGImagePropertyGIFHasGlobalColorMap as String: true,
      ]
    ]
    CGImageDestinationSetProperties(destination, destGIFProperties as CFDictionary)

    let targetWidth = max(Int(targetSize.width.rounded()), 1)
    let targetHeight = max(Int(targetSize.height.rounded()), 1)
    let targetRect = CGRect(x: 0, y: 0, width: targetWidth, height: targetHeight)
    let targetCGSize = CGSize(width: targetWidth, height: targetHeight)

    // Allocate ONE reusable CGContext buffer for the entire GIF instead of per frame.
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let sharedContext = CGContext(
      data: nil,
      width: targetWidth,
      height: targetHeight,
      bitsPerComponent: 8,
      bytesPerRow: targetWidth * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      throw GIFResizeError.cannotCreateDestination
    }
    sharedContext.interpolationQuality = .high

    var writtenFrames = 0
    for i in 0..<frameCount {
      try Task.checkCancellation()

      autoreleasepool {
        guard let sourceImage = CGImageSourceCreateImageAtIndex(source, i, nil) else {
          return
        }

        let frameProperties = CGImageSourceCopyPropertiesAtIndex(source, i, nil) as? [String: Any]
        let frameGIFProps = frameProperties?[kCGImagePropertyGIFDictionary as String] as? [String: Any]
        let delayTime = frameGIFProps?[kCGImagePropertyGIFUnclampedDelayTime as String] as? Double
          ?? frameGIFProps?[kCGImagePropertyGIFDelayTime as String] as? Double
          ?? 0.1

        // Preserve source alpha transparency by clearing to transparent rather than filling black.
        sharedContext.clear(targetRect)

        let fittedRect = VideoEditorExportLayout.aspectFitRect(
          sourceSize: CGSize(width: sourceImage.width, height: sourceImage.height),
          in: targetCGSize
        )
        sharedContext.draw(sourceImage, in: fittedRect)

        guard let resizedImage = sharedContext.makeImage() else {
          return
        }

        let outputFrameProperties: [String: Any] = [
          kCGImagePropertyGIFDictionary as String: [
            kCGImagePropertyGIFDelayTime as String: delayTime,
            kCGImagePropertyGIFUnclampedDelayTime as String: delayTime,
          ]
        ]
        CGImageDestinationAddImage(destination, resizedImage, outputFrameProperties as CFDictionary)
        writtenFrames += 1
      }

      let progress = Double(i + 1) / Double(frameCount)
      onProgress?(progress * 0.95)
    }

    guard writtenFrames > 0 else {
      throw GIFResizeError.noFrames
    }

    guard CGImageDestinationFinalize(destination) else {
      throw GIFResizeError.finalizationFailed
    }

    onProgress?(1.0)

    let fileSize = (try? FileManager.default.attributesOfItem(atPath: outputURL.path)[.size] as? Int) ?? 0
    let fileSizeMB = String(format: "%.1f", Double(fileSize) / 1_048_576.0)
    logger.info(
      "GIF resized: \(outputURL.lastPathComponent) — \(writtenFrames) frames, \(targetWidth)×\(targetHeight), \(fileSizeMB)MB"
    )
  }

  /// Get metadata from a GIF file without decoding all frames into memory.
  static func metadata(for url: URL) -> GIFMetadata? {
    let didStart = url.startAccessingSecurityScopedResource()
    defer {
      if didStart {
        url.stopAccessingSecurityScopedResource()
      }
    }

    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else {
      return nil
    }

    let frameCount = CGImageSourceGetCount(source)
    guard frameCount > 0 else {
      return nil
    }

    let firstProps = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any]
    let pixelWidth: Int
    let pixelHeight: Int
    if let w = firstProps?[kCGImagePropertyPixelWidth as String] as? Int,
       let h = firstProps?[kCGImagePropertyPixelHeight as String] as? Int,
       w > 0, h > 0
    {
      pixelWidth = w
      pixelHeight = h
    } else if let firstFrame = CGImageSourceCreateImageAtIndex(source, 0, nil) {
      pixelWidth = firstFrame.width
      pixelHeight = firstFrame.height
    } else {
      return nil
    }

    var totalDuration: Double = 0
    for i in 0..<frameCount {
      let props = CGImageSourceCopyPropertiesAtIndex(source, i, nil) as? [String: Any]
      let gifProps = props?[kCGImagePropertyGIFDictionary as String] as? [String: Any]
      let delay = gifProps?[kCGImagePropertyGIFUnclampedDelayTime as String] as? Double
        ?? gifProps?[kCGImagePropertyGIFDelayTime as String] as? Double
        ?? 0.1
      totalDuration += delay
    }

    return GIFMetadata(
      width: pixelWidth,
      height: pixelHeight,
      frameCount: frameCount,
      duration: totalDuration
    )
  }
}

// MARK: - GIF Metadata

nonisolated struct GIFMetadata: Equatable, Sendable {
  let width: Int
  let height: Int
  let frameCount: Int
  let duration: Double

  var size: CGSize {
    CGSize(width: width, height: height)
  }

  var fps: Double {
    guard duration > 0 else { return 0 }
    return Double(frameCount) / duration
  }
}

// MARK: - Errors

nonisolated enum GIFResizeError: Error, LocalizedError, Sendable {
  case cannotReadSource
  case noFrames
  case cannotCreateDestination
  case finalizationFailed

  var errorDescription: String? {
    switch self {
    case .cannotReadSource: return L10n.GIF.cannotReadSource
    case .noFrames: return L10n.GIF.noFramesInGIF
    case .cannotCreateDestination: return L10n.GIF.cannotCreateOutputFile
    case .finalizationFailed: return L10n.GIF.finalizeResizedFailed
    }
  }
}
