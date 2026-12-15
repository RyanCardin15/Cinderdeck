//
//  PromoRenderEngineTests.swift
//  CinderdeckTests
//
//  End-to-end tests for PromoCameraPlanner, PromoRenderEngine, VideoQAService,
//  GIFConverter streaming deduplication, GIFResizer alpha preservation,
//  ExportQuality bitrates, and ZoomCompositor GPU pre-bake / drop shadow parity.
//

import AVFoundation
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import Cinderdeck

final class PromoRenderEngineTests: XCTestCase {

  private var tempDir: URL!

  override func setUp() async throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("CinderdeckPromoTests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDown() async throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  // MARK: - Synthetic Video Generator (Zero User Data)

  /// Programmatically synthesize a real 640×360 H.264 MP4 using AVAssetWriter.
  /// - Motion phase (`0 ..< motionDuration`): moving orange bar + color-shifting accent so frames differ.
  /// - Static phase (`motionDuration ..< totalDuration`): identical frames to exercise GIF deduplication.
  private func synthesizeTestMP4(
    filename: String = "synthetic.mp4",
    width: Int = 640,
    height: Int = 360,
    fps: Int = 30,
    durationSeconds: Double = 2.5,
    motionDuration: Double = 1.5
  ) async throws -> URL {
    let url = tempDir.appendingPathComponent(filename)
    try? FileManager.default.removeItem(at: url)

    let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    let videoSettings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: width,
      AVVideoHeightKey: height,
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: 2_500_000,
        AVVideoAllowFrameReorderingKey: false,
      ],
    ]
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: input,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
      ]
    )

    XCTAssertTrue(writer.canAdd(input))
    writer.add(input)
    XCTAssertTrue(writer.startWriting())
    writer.startSession(atSourceTime: .zero)

    let totalFrames = Int((durationSeconds * Double(fps)).rounded())
    let motionFrames = Int((motionDuration * Double(fps)).rounded())
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

    for frameIdx in 0..<totalFrames {
      while !input.isReadyForMoreMediaData {
        try await Task.sleep(nanoseconds: 2_000_000)
      }

      guard let pool = adaptor.pixelBufferPool else {
        XCTFail("Missing pixelBufferPool")
        break
      }
      var bufferRef: CVPixelBuffer?
      let status = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &bufferRef)
      XCTAssertEqual(status, kCVReturnSuccess)
      guard let buffer = bufferRef else { continue }

      CVPixelBufferLockBaseAddress(buffer, [])
      if let baseAddress = CVPixelBufferGetBaseAddress(buffer) {
        let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
        if let ctx = CGContext(
          data: baseAddress,
          width: width,
          height: height,
          bitsPerComponent: 8,
          bytesPerRow: bytesPerRow,
          space: colorSpace,
          bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        ) {
          // Crisp dark slate UI canvas background inside the video.
          ctx.setFillColor(CGColor(red: 0.12, green: 0.18, blue: 0.28, alpha: 1))
          ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))

          // Distinct colored UI card in center-right.
          ctx.setFillColor(CGColor(red: 0.16, green: 0.62, blue: 0.72, alpha: 1))
          ctx.fill(CGRect(x: width / 3, y: height / 4, width: width / 2, height: height / 2))

          // Animated progress slider (freezes after motionFrames for static tail!).
          let effectiveFrame = min(frameIdx, max(motionFrames - 1, 0))
          let progress = CGFloat(effectiveFrame) / CGFloat(max(motionFrames - 1, 1))
          let barX = 40 + progress * CGFloat(width - 160)
          ctx.setFillColor(CGColor(red: 0.96, green: 0.56, blue: 0.18, alpha: 1))
          ctx.fill(CGRect(x: barX, y: CGFloat(height) * 0.45, width: 80, height: 36))

          // Bright top-left button badge.
          ctx.setFillColor(CGColor(red: 0.28, green: 0.84, blue: 0.52, alpha: 1))
          ctx.fill(CGRect(x: 36, y: height - 72, width: 96, height: 36))
        }
      }
      CVPixelBufferUnlockBaseAddress(buffer, [])

      let pts = CMTime(value: CMTimeValue(frameIdx), timescale: CMTimeScale(fps))
      XCTAssertTrue(adaptor.append(buffer, withPresentationTime: pts))
    }

    input.markAsFinished()
    await writer.finishWriting()
    XCTAssertEqual(writer.status, .completed, "Synthetic MP4 writer error: \(String(describing: writer.error))")
    return url
  }

  /// Read RGBA8 pixel at (x, y) in top-left coordinates from a CGImage.
  private func sampleRGBA(from image: CGImage, x: Int, y: Int) -> (r: UInt8, g: UInt8, b: UInt8, a: UInt8) {
    let clampedX = min(max(x, 0), max(image.width - 1, 0))
    let clampedY = min(max(y, 0), max(image.height - 1, 0))
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    var pixel = [UInt8](repeating: 0, count: 4)
    if let ctx = CGContext(
      data: &pixel,
      width: 1,
      height: 1,
      bitsPerComponent: 8,
      bytesPerRow: 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) {
      // Draw the full image shifted so (clampedX, clampedY) in top-left lands on pixel (0, 0).
      let cgY = image.height - 1 - clampedY
      ctx.draw(
        image,
        in: CGRect(x: -clampedX, y: -cgY, width: image.width, height: image.height)
      )
    }
    return (pixel[0], pixel[1], pixel[2], pixel[3])
  }

  // MARK: - 1. PromoCameraPlanner Tests

  func testPromoCameraPlanner_clustersRapidClicksAndPanLinksWithoutBounce() {
    let events: [PromoActionEvent] = [
      // Rapid double burst near (0.2, 0.25) -> should cluster into one anchor.
      PromoActionEvent(time: 1.0, kind: .click, x: 0.20, y: 0.25),
      PromoActionEvent(time: 1.18, kind: .click, x: 0.22, y: 0.26),
      // Second target within panLinkGapSeconds (2.2s) -> should pan-link while staying zoomed!
      PromoActionEvent(time: 2.5, kind: .click, x: 0.80, y: 0.72),
    ]

    let track = PromoCameraPlanner.plan(
      duration: 6.0,
      actionEvents: events,
      autoZoom: PromoAutoZoomOptions(
        enabled: true,
        zoomLevel: 2.0,
        leadInSeconds: 0.35,
        holdSeconds: 1.0,
        panLinkGapSeconds: 2.2,
        tailOutSeconds: 0.5,
        transitionSeconds: 0.4,
        followPointer: false
      )
    )

    // Both targets should form 1 connected phrase (no zoom-out bounce between them).
    XCTAssertEqual(track.segmentCount, 1)
    XCTAssertFalse(track.isIdentity)

    // At t = 0: neutral 1.0x.
    XCTAssertEqual(track.evaluate(at: 0.0).zoomLevel, 1.0, accuracy: 0.01)

    // Throughout the pan-linked interval [1.2s, 2.6s], zoom must stay high (no bounce to 1.0x!).
    for t in stride(from: 1.2, through: 2.6, by: 0.15) {
      let state = track.evaluate(at: t)
      XCTAssertGreaterThan(state.zoomLevel, 1.85, "Camera bounced out of zoom at t=\(t)")
    }

    // Center must glide from left side near A -> right side near B.
    let stateAtA = track.evaluate(at: 1.3)
    let stateAtB = track.evaluate(at: 2.9)
    XCTAssertLessThan(stateAtA.center.x, 0.35)
    XCTAssertGreaterThan(stateAtB.center.x, 0.65)

    // After hold + tailOut (after t = 4.5s), camera eases back to neutral 1.0x.
    let idleEnd = track.evaluate(at: 5.5)
    XCTAssertEqual(idleEnd.zoomLevel, 1.0, accuracy: 0.01)
    XCTAssertEqual(idleEnd.center.x, 0.5, accuracy: 0.01)
    XCTAssertEqual(idleEnd.center.y, 0.5, accuracy: 0.01)
  }

  func testPromoCameraPlanner_easesOutOnLongIdleAndClampsCornerBounds() {
    let events: [PromoActionEvent] = [
      // Extreme top-left corner click (0.02, 0.03) -> center must clamp to [0.25, 0.75] at 2x!
      PromoActionEvent(time: 0.8, kind: .click, x: 0.02, y: 0.03, zoomLevel: 2.0),
      // Distant click 5.5 seconds later -> must zoom back out to 1.0x in the middle idle gap.
      PromoActionEvent(time: 6.3, kind: .click, x: 0.98, y: 0.97, zoomLevel: 2.0),
    ]

    let track = PromoCameraPlanner.plan(
      duration: 9.0,
      actionEvents: events,
      autoZoom: PromoAutoZoomOptions(
        enabled: true,
        zoomLevel: 2.0,
        leadInSeconds: 0.3,
        holdSeconds: 1.0,
        panLinkGapSeconds: 2.0,
        tailOutSeconds: 0.5,
        transitionSeconds: 0.4,
        followPointer: false
      )
    )

    XCTAssertEqual(track.segmentCount, 2)

    // At target A: center is clamped so crop rect stays inside [0, 1].
    let nearA = track.evaluate(at: 1.1)
    XCTAssertEqual(nearA.zoomLevel, 2.0, accuracy: 0.05)
    XCTAssertGreaterThanOrEqual(nearA.center.x, 0.25 - 0.001)
    XCTAssertGreaterThanOrEqual(nearA.center.y, 0.25 - 0.001)

    // In the middle idle window (t = 4.0s): back to neutral 1.0x.
    let idle = track.evaluate(at: 4.0)
    XCTAssertEqual(idle.zoomLevel, 1.0, accuracy: 0.01)

    // At target B: clamped inside <= 0.75.
    let nearB = track.evaluate(at: 6.7)
    XCTAssertEqual(nearB.zoomLevel, 2.0, accuracy: 0.05)
    XCTAssertLessThanOrEqual(nearB.center.x, 0.75 + 0.001)
    XCTAssertLessThanOrEqual(nearB.center.y, 0.75 + 0.001)
  }

  // MARK: - 2. PromoRenderEngine End-to-End Studio Pipeline Test

  func testPromoRenderEngine_fullStudioRenderWithMP4GIFAndContactSheet() async throws {
    let sourceURL = try await synthesizeTestMP4(
      filename: "promo_source.mp4",
      width: 640,
      height: 360,
      fps: 30,
      durationSeconds: 2.5,
      motionDuration: 1.5
    )

    let mp4Out = tempDir.appendingPathComponent("promo_output.mp4")
    let gifOut = tempDir.appendingPathComponent("promo_output.gif")
    let sheetOut = tempDir.appendingPathComponent("promo_sheet.jpg")

    let spec = PromoRenderSpec(
      sourcePath: sourceURL.path,
      actionEvents: [
        PromoActionEvent(time: 0.2, kind: .pointer, x: 0.15, y: 0.20),
        PromoActionEvent(time: 0.5, kind: .click, x: 0.25, y: 0.30, label: "Open Menu"),
        PromoActionEvent(time: 0.9, kind: .keystroke, keys: "⌘K"),
        PromoActionEvent(time: 1.2, kind: .pointer, x: 0.72, y: 0.55),
        PromoActionEvent(time: 1.3, kind: .click, x: 0.72, y: 0.55, label: "Run Action"),
      ],
      speedSegments: [
        // Speed up the last 1.0s [1.5, 2.5] by 2x -> 2.5s becomes 2.0s!
        PromoSpeedSegment(startTime: 1.5, duration: 1.0, rate: 2.0),
      ],
      autoZoom: PromoAutoZoomOptions(
        enabled: true,
        zoomLevel: 1.75,
        leadInSeconds: 0.3,
        holdSeconds: 0.8,
        panLinkGapSeconds: 2.0,
        tailOutSeconds: 0.4,
        transitionSeconds: 0.35,
        followPointer: true
      ),
      canvas: PromoCanvasSpec(
        aspectRatio: .ratio16x9,
        maxWidth: 960,
        background: PromoBackgroundSpec(
          kind: .gradient,
          preset: "sunset",
          angle: 135
        ),
        padding: 48,
        cornerRadius: 16,
        shadowIntensity: 0.70,
        frameBorderOpacity: 0.16
      ),
      overlays: PromoOverlaySpec(
        clickRipples: true,
        keystrokeHud: true,
        smoothCursor: true,
        titleCard: PromoTitleOverlay(
          title: "Cinderdeck Studio",
          subtitle: "Headless Metal Promo Engine",
          startTime: 0.0,
          duration: 1.2,
          position: "top-left"
        )
      ),
      outputPath: mp4Out.path,
      codec: .h264,
      quality: .high,
      fps: 30,
      fastStart: true,
      audioMode: .mute,
      gifOutputPath: gifOut.path,
      gifFps: 12,
      gifMaxWidth: 480,
      gifDedupe: true,
      contactSheetPath: sheetOut.path,
      contactSheetColumns: 3,
      contactSheetRows: 2,
      contactSheetWidth: 960
    )

    let result = try await PromoRenderEngine.render(spec: spec)
    print("🚀 [PromoRenderEngineTests] Studio render completed in \(result.renderTimeMs)ms — \(result.width)x\(result.height) @ \(result.fps)fps, frames=\(result.frameCount), mp4=\(result.fileSizeBytes ?? 0)B, gif=\(result.gifSizeBytes ?? 0)B")

    // Verify result metadata & timing.
    XCTAssertEqual(result.outputPath, mp4Out.path)
    XCTAssertEqual(result.gifPath, gifOut.path)
    XCTAssertEqual(result.contactSheetPath, sheetOut.path)
    XCTAssertEqual(result.width % 2, 0, "Output width must be even")
    XCTAssertEqual(result.height % 2, 0, "Output height must be even")
    XCTAssertEqual(Double(result.width) / Double(result.height), 16.0 / 9.0, accuracy: 0.02, "Output canvas must preserve 16:9 with padding")
    XCTAssertEqual(result.durationSeconds, 2.0, accuracy: 0.08)
    XCTAssertGreaterThan(result.frameCount, 45)
    XCTAssertGreaterThan(result.zoomSegmentCount, 0)
    XCTAssertGreaterThan(result.fileSizeBytes ?? 0, 10_000)
    XCTAssertGreaterThan(result.gifSizeBytes ?? 0, 1_000)
    XCTAssertLessThan(result.renderTimeMs, 30_000)

    // Verify output MP4 is readable by AVURLAsset with exact expected dimensions & duration.
    let outAsset = AVURLAsset(url: mp4Out)
    let outDuration = try await outAsset.load(.duration).seconds
    XCTAssertEqual(outDuration, 2.0, accuracy: 0.15)
    let outTracks = try await outAsset.loadTracks(withMediaType: .video)
    let outTrack = try XCTUnwrap(outTracks.first)
    let outSize = try await outTrack.load(.naturalSize)
    XCTAssertEqual(Int(outSize.width), result.width)
    XCTAssertEqual(Int(outSize.height), result.height)

    // Verify rendered pixels are non-black and non-uniform (sunset gradient border vs video interior!).
    let generator = AVAssetImageGenerator(asset: outAsset)
    generator.appliesPreferredTrackTransform = true
    let midCG = try await generator.image(at: CMTime(seconds: 0.9, preferredTimescale: 600)).image

    let cornerPixel = sampleRGBA(from: midCG, x: 10, y: 10)
    let bottomRightPixel = sampleRGBA(from: midCG, x: midCG.width - 10, y: midCG.height - 10)
    let centerPixel = sampleRGBA(from: midCG, x: midCG.width / 2, y: midCG.height / 2)

    // Sunset gradient corners should be vibrant (not black!).
    let cornerLuma = Int(cornerPixel.r) + Int(cornerPixel.g) + Int(cornerPixel.b)
    let brLuma = Int(bottomRightPixel.r) + Int(bottomRightPixel.g) + Int(bottomRightPixel.b)
    XCTAssertGreaterThan(cornerLuma, 100, "Top-left background gradient must not be black: \(cornerPixel)")
    XCTAssertGreaterThan(brLuma, 80, "Bottom-right background gradient must not be black: \(bottomRightPixel)")
    // Corner and center should differ visibly (gradient backdrop vs video interior).
    let diff = abs(Int(cornerPixel.r) - Int(centerPixel.r))
      + abs(Int(cornerPixel.g) - Int(centerPixel.g))
      + abs(Int(cornerPixel.b) - Int(centerPixel.b))
    XCTAssertGreaterThan(diff, 30, "Rendered frame must show distinct backdrop and video interior")

    // Verify GIF is valid and decodable with frame count > 0.
    let gifMeta = try XCTUnwrap(GIFResizer.metadata(for: gifOut))
    XCTAssertGreaterThan(gifMeta.frameCount, 0)
    XCTAssertLessThanOrEqual(gifMeta.width, 480)

    // Verify contact sheet JPEG exists and decodes cleanly.
    let sheetSource = try XCTUnwrap(CGImageSourceCreateWithURL(sheetOut as CFURL, nil))
    let sheetCG = try XCTUnwrap(CGImageSourceCreateImageAtIndex(sheetSource, 0, nil))
    XCTAssertEqual(sheetCG.width, 960)
    XCTAssertGreaterThan(sheetCG.height, 200)
  }

  func testPromoRenderEngine_trimOnlyPassthroughFastPath() async throws {
    let sourceURL = try await synthesizeTestMP4(
      filename: "passthrough_src.mp4",
      durationSeconds: 2.0,
      motionDuration: 2.0
    )
    let outURL = tempDir.appendingPathComponent("passthrough_out.mp4")

    let spec = PromoRenderSpec(
      sourcePath: sourceURL.path,
      trimStart: 0.25,
      trimEnd: 1.5,
      autoZoom: .disabled,
      outputPath: outURL.path,
      codec: .auto,
      quality: .high,
      audioMode: .keep
    )

    let result = try await PromoRenderEngine.render(spec: spec)
    XCTAssertEqual(result.codec, "passthrough")
    XCTAssertEqual(result.durationSeconds, 1.25, accuracy: 0.05)
    XCTAssertTrue(FileManager.default.fileExists(atPath: outURL.path))
  }

  func testPromoRenderEngine_autoReadsRecordingMetadataEvents() async throws {
    let sourceURL = try await synthesizeTestMP4(
      filename: "meta_src.mp4",
      width: 480,
      height: 270,
      fps: 30,
      durationSeconds: 1.5,
      motionDuration: 1.5
    )

    let metadataURL = tempDir.appendingPathComponent("meta.json")
    let metadata = RecordingMetadata(
      coordinateSpace: .topLeftNormalized,
      captureSize: CGSize(width: 480, height: 270),
      samplesPerSecond: 30,
      mouseSamples: [
        RecordedMouseSample(time: 0.1, normalizedX: 0.2, normalizedY: 0.3, isInsideCapture: true),
        RecordedMouseSample(time: 0.8, normalizedX: 0.7, normalizedY: 0.6, isInsideCapture: true),
      ],
      clickEvents: [
        RecordedClickEvent(
          time: 0.45,
          normalizedX: 0.3,
          normalizedY: 0.35,
          button: "left",
          clickCount: 1,
          label: "Primary CTA",
          targetRect: nil
        )
      ],
      keystrokeEvents: [
        RecordedKeystrokeEvent(time: 0.75, display: "⌘Enter", key: "Return", modifiers: ["command"])
      ],
      focusEvents: [
        RecordedFocusEvent(
          time: 1.0,
          rect: RecordedNormalizedRect(x: 0.5, y: 0.4, width: 0.3, height: 0.25),
          label: "Inspector",
          zoomLevel: 1.8
        )
      ],
      inputSourceMode: .synthetic
    )
    let encodedMeta = try JSONEncoder().encode(metadata)
    try encodedMeta.write(to: metadataURL)

    let outURL = tempDir.appendingPathComponent("meta_promo.mp4")
    let spec = PromoRenderSpec(
      sourcePath: sourceURL.path,
      recordingMetadataPath: metadataURL.path,
      canvas: PromoCanvasSpec(
        aspectRatio: .ratio16x9,
        background: PromoBackgroundSpec(kind: .gradient, preset: "tahoe-dark"),
        padding: 32,
        cornerRadius: 12,
        shadowIntensity: 0.6
      ),
      overlays: PromoOverlaySpec(smoothCursor: true),
      outputPath: outURL.path,
      audioMode: .mute
    )

    let result = try await PromoRenderEngine.render(spec: spec)
    XCTAssertGreaterThan(result.zoomSegmentCount, 0, "Metadata click/focus events should automatically plan auto-zoom")
    XCTAssertFalse(result.keyFrames.isEmpty)
    XCTAssertGreaterThan(result.fileSizeBytes ?? 0, 5_000)
  }

  // MARK: - 3. GIFConverter Streaming Deduplication Test

  func testGIFConverter_streamingDeduplicationReducesStaticFrameCount() async throws {
    // 2.5s video where the final 1.2s is completely static!
    let sourceURL = try await synthesizeTestMP4(
      filename: "gif_dedupe_src.mp4",
      width: 320,
      height: 180,
      fps: 30,
      durationSeconds: 2.5,
      motionDuration: 1.3
    )

    let rawGifURL = tempDir.appendingPathComponent("raw.gif")
    let dedupedGifURL = tempDir.appendingPathComponent("deduped.gif")

    let rawResult = try await GIFConverter.convertVideo(
      at: sourceURL,
      to: rawGifURL,
      fps: 12,
      maxWidth: 320,
      dedupeStaticFrames: false
    )
    let dedupedResult = try await GIFConverter.convertVideo(
      at: sourceURL,
      to: dedupedGifURL,
      fps: 12,
      maxWidth: 320,
      dedupeStaticFrames: true
    )

    XCTAssertGreaterThan(rawResult.writtenFrameCount, 20)
    XCTAssertEqual(rawResult.deduplicatedFrameCount, 0)
    XCTAssertGreaterThan(dedupedResult.deduplicatedFrameCount, 5, "Static tail frames should be coalesced")
    XCTAssertLessThan(dedupedResult.writtenFrameCount, rawResult.writtenFrameCount)

    // Verify ImageIO reads exact written frame count and preserved duration!
    let dedupedMeta = try XCTUnwrap(GIFResizer.metadata(for: dedupedGifURL))
    XCTAssertEqual(dedupedMeta.frameCount, dedupedResult.writtenFrameCount)
    XCTAssertEqual(dedupedMeta.duration, rawResult.durationSeconds, accuracy: 0.25)
  }

  // MARK: - 4. GIFResizer Alpha Preservation & Async Resize Test

  func testGIFResizer_preservesAlphaTransparencyAndResizesOffMainActor() async throws {
    let sourceGifURL = tempDir.appendingPathComponent("alpha_source.gif")
    let resizedGifURL = tempDir.appendingPathComponent("alpha_resized.gif")

    // Synthesize a 2-frame 64×64 GIF with transparent corners and opaque center square.
    guard let dest = CGImageDestinationCreateWithURL(
      sourceGifURL as CFURL,
      UTType.gif.identifier as CFString,
      2,
      nil
    ) else {
      return XCTFail("Failed to create source GIF destination")
    }
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    for frame in 0..<2 {
      guard let ctx = CGContext(
        data: nil,
        width: 64,
        height: 64,
        bitsPerComponent: 8,
        bytesPerRow: 64 * 4,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
      ) else { continue }
      ctx.clear(CGRect(x: 0, y: 0, width: 64, height: 64))
      let color = frame == 0
        ? CGColor(red: 0.95, green: 0.2, blue: 0.2, alpha: 1)
        : CGColor(red: 0.2, green: 0.95, blue: 0.2, alpha: 1)
      ctx.setFillColor(color)
      ctx.fill(CGRect(x: 16, y: 16, width: 32, height: 32))
      if let cg = ctx.makeImage() {
        let props: [String: Any] = [
          kCGImagePropertyGIFDictionary as String: [
            kCGImagePropertyGIFDelayTime as String: 0.15,
            kCGImagePropertyGIFUnclampedDelayTime as String: 0.15,
          ]
        ]
        CGImageDestinationAddImage(dest, cg, props as CFDictionary)
      }
    }
    XCTAssertTrue(CGImageDestinationFinalize(dest))

    try await GIFResizer.resizeAsync(
      sourceURL: sourceGifURL,
      targetSize: CGSize(width: 32, height: 32),
      outputURL: resizedGifURL
    )

    let meta = try XCTUnwrap(GIFResizer.metadata(for: resizedGifURL))
    XCTAssertEqual(meta.frameCount, 2)
    XCTAssertEqual(meta.width, 32)
    XCTAssertEqual(meta.height, 32)

    let source = try XCTUnwrap(CGImageSourceCreateWithURL(resizedGifURL as CFURL, nil))
    let firstFrame = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
    let corner = sampleRGBA(from: firstFrame, x: 1, y: 1)
    let center = sampleRGBA(from: firstFrame, x: 16, y: 16)

    XCTAssertEqual(corner.a, 0, "Transparent corner must remain transparent (not filled opaque black)")
    XCTAssertGreaterThan(center.a, 200, "Opaque center must stay opaque")
    XCTAssertGreaterThan(center.r, 180, "Center should preserve red channel")
  }

  // MARK: - 5. VideoQAService Tests

  func testVideoQAService_extractFramesAndContactSheetWithMarkers() async throws {
    let sourceURL = try await synthesizeTestMP4(
      filename: "qa_source.mp4",
      width: 480,
      height: 270,
      fps: 30,
      durationSeconds: 2.0,
      motionDuration: 2.0
    )

    // Exercise sequential AVAssetReader path (> 4 timestamps).
    let sequentialFrames = try await VideoQAService.extractFrames(
      videoURL: sourceURL,
      timestamps: [0.1, 0.4, 0.8, 1.2, 1.6, 1.9],
      maxWidth: 320,
      jpegQuality: 0.82
    )
    XCTAssertEqual(sequentialFrames.count, 6)
    for frame in sequentialFrames {
      XCTAssertEqual(frame.width, 320)
      XCTAssertGreaterThan(frame.jpegData.count, 500)
    }

    // Exercise AVAssetImageGenerator path (<= 4 timestamps).
    let quickFrames = try await VideoQAService.extractFrames(
      videoURL: sourceURL,
      timestamps: [0.2, 1.5],
      maxWidth: 320
    )
    XCTAssertEqual(quickFrames.count, 2)

    // Exercise Contact Sheet generation with markers.
    let sheetURL = tempDir.appendingPathComponent("qa_contact_sheet.jpg")
    let sheet = try await VideoQAService.generateContactSheet(
      videoURL: sourceURL,
      outputURL: sheetURL,
      columns: 3,
      rows: 2,
      width: 900,
      markers: [
        ContactSheetMarker(time: 0.5, label: "Clicked Button"),
        ContactSheetMarker(time: 1.4, label: "Result Loaded"),
      ]
    )

    XCTAssertEqual(sheet.cells.count, 6)
    XCTAssertEqual(sheet.width, 900)
    XCTAssertTrue(sheet.cells.contains { $0.label == "Clicked Button" })
    XCTAssertTrue(sheet.cells.contains { $0.label == "Result Loaded" })
    XCTAssertTrue(FileManager.default.fileExists(atPath: sheetURL.path))
  }

  // MARK: - 6. ExportQuality, SpeedTimeMap & ZoomCompositor Parity Tests

  func testExportQuality_distinctPresetsAndExplicitBitrates() {
    XCTAssertNotEqual(ExportQuality.low.exportPreset, ExportQuality.medium.exportPreset)
    XCTAssertNotEqual(ExportQuality.medium.exportPreset, ExportQuality.high.exportPreset)
    XCTAssertEqual(ExportQuality.low.bitsPerPixelPerFrame, 0.08, accuracy: 0.0001)
    XCTAssertEqual(ExportQuality.medium.bitsPerPixelPerFrame, 0.13, accuracy: 0.0001)
    XCTAssertEqual(ExportQuality.high.bitsPerPixelPerFrame, 0.20, accuracy: 0.0001)

    let lowBps = ExportQuality.low.targetVideoBitrate(width: 1920, height: 1080, fps: 30)
    let medBps = ExportQuality.medium.targetVideoBitrate(width: 1920, height: 1080, fps: 30)
    let highBps = ExportQuality.high.targetVideoBitrate(width: 1920, height: 1080, fps: 30)
    XCTAssertLessThan(lowBps, medBps)
    XCTAssertLessThan(medBps, highBps)
  }

  func testAutoFocusScaledPath_runsNonisolated() async {
    let result = await Task.detached {
      let map = SpeedTimeMap(
        intervals: [SpeedTimeMap.RateInterval(startTime: 1, duration: 2, rate: 2.0)],
        trimStart: 0,
        trimEnd: 4
      )
      let path = [
        AutoFocusCameraSample(time: 0.0, center: CGPoint(x: 0.2, y: 0.2)),
        AutoFocusCameraSample(time: 1.0, center: CGPoint(x: 0.5, y: 0.5)),
        AutoFocusCameraSample(time: 3.0, center: CGPoint(x: 0.8, y: 0.8)),
      ]
      return VideoEditorAutoFocusEngine.scaledPath(path, map: map)
    }.value

    XCTAssertEqual(result.count, 3)
    XCTAssertEqual(result[1].time, 1.0, accuracy: 0.001)
    XCTAssertEqual(result[2].time, 2.0, accuracy: 0.001)
  }

  func testZoomCompositor_evenPaddedSizeAndDropShadowExport() async throws {
    let sourceURL = try await synthesizeTestMP4(
      filename: "zoom_comp_src.mp4",
      width: 320,
      height: 180,
      fps: 30,
      durationSeconds: 0.5,
      motionDuration: 0.5
    )

    // Odd padding (15.5 * 2 = 31) must still produce even paddedRenderSize!
    let presetURL = try XCTUnwrap(URL(string: "preset://oceanBreeze"))
    let compositor = ZoomCompositor(
      zooms: [],
      renderSize: CGSize(width: 321, height: 181),
      backgroundStyle: .blurred(presetURL),
      backgroundPadding: 15.5,
      cornerRadius: 12,
      backgroundShadowIntensity: 0.75
    )

    XCTAssertEqual(Int(compositor.paddedRenderSize.width) % 2, 0)
    XCTAssertEqual(Int(compositor.paddedRenderSize.height) % 2, 0)

    let asset = AVURLAsset(url: sourceURL)
    let duration = try await asset.load(.duration)
    let videoComp = try await compositor.createVideoComposition(
      for: asset,
      timeRange: CMTimeRange(start: .zero, duration: duration)
    )

    let outURL = tempDir.appendingPathComponent("zoom_comp_out.mp4")
    let exportSession = try XCTUnwrap(AVAssetExportSession(
      asset: asset,
      presetName: AVAssetExportPresetHighestQuality
    ))
    exportSession.outputURL = outURL
    exportSession.outputFileType = .mp4
    exportSession.videoComposition = videoComp
    await exportSession.export()

    XCTAssertEqual(exportSession.status, .completed, "ZoomCompositor export error: \(String(describing: exportSession.error))")

    // Verify preset://oceanBreeze blurred background rendered blue/teal (not black fallback!).
    let outAsset = AVURLAsset(url: outURL)
    let gen = AVAssetImageGenerator(asset: outAsset)
    let frame = try await gen.image(at: .zero).image
    let corner = sampleRGBA(from: frame, x: 3, y: 3)
    XCTAssertGreaterThan(Int(corner.b), 90, "preset://oceanBreeze blurred backdrop should be vivid teal/blue, not black: \(corner)")
  }
}
