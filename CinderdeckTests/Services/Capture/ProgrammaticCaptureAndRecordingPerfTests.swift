//
//  ProgrammaticCaptureAndRecordingPerfTests.swift
//  CinderdeckTests
//
//  Unit tests covering Wave 1 capture/recording performance optimizations,
//  RecordingMetadata v6, synthetic telemetry, ReproRecorder throttling/late-window,
//  and ProgrammaticCaptureService models.
//

import AVFoundation
import Combine
import CoreGraphics
import XCTest
@testable import Cinderdeck

@MainActor
final class ProgrammaticCaptureAndRecordingPerfTests: XCTestCase {

  private var tempDirectory: URL!
  private var savedMetadataVideoURLs: [URL] = []

  override func setUp() async throws {
    try await super.setUp()
    tempDirectory = FileManager.default.temporaryDirectory
      .appendingPathComponent("CinderdeckTests_PerfAndProgrammatic_\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDirectory, withIntermediateDirectories: true)
  }

  override func tearDown() async throws {
    for url in savedMetadataVideoURLs {
      try? RecordingMetadataStore.delete(for: url)
    }
    savedMetadataVideoURLs.removeAll()
    if let tempDirectory {
      try? FileManager.default.removeItem(at: tempDirectory)
    }
    try await super.tearDown()
  }

  // MARK: - 1. AppIdentityManager Cached Refresh

  func testAppIdentityManager_cachesRefreshAndSkipsRedundantEvaluations() {
    let manager = AppIdentityManager.shared
    manager.resetEvaluationCacheForTesting()

    manager.refresh()
    XCTAssertEqual(manager.evaluationCount, 1)

    let startedAt = CFAbsoluteTimeGetCurrent()
    for _ in 0..<500 {
      manager.refresh()
    }
    let elapsedMs = (CFAbsoluteTimeGetCurrent() - startedAt) * 1000.0

    XCTAssertEqual(manager.evaluationCount, 1, "Cached refresh() must not re-evaluate without force: true")
    XCTAssertLessThan(elapsedMs, 50.0, "500 cached refresh() calls should be near-instant")

    manager.refresh(force: true)
    XCTAssertEqual(manager.evaluationCount, 2, "refresh(force: true) must force a fresh evaluation")
  }

  // MARK: - 2. RecordingMetadata v6 + v5 Backward Compatibility + Async Compact Store

  func testRecordingMetadata_v6RoundTripsWithRichTelemetry() throws {
    XCTAssertEqual(RecordingMetadata.currentVersion, 6)
    XCTAssertEqual(RecordingMetadata.currentSchemaVersion, 6)

    let targetRect = RecordedNormalizedRect(x: 0.2, y: 0.3, width: 0.4, height: 0.1)
    let metadata = RecordingMetadata(
      coordinateSpace: .topLeftNormalized,
      captureSize: CGSize(width: 1920, height: 1080),
      samplesPerSecond: 120,
      mouseSamples: [
        RecordedMouseSample(time: 0.0, normalizedX: 0.1, normalizedY: 0.2, isInsideCapture: true),
        RecordedMouseSample(time: 1.5, normalizedX: 0.5, normalizedY: 0.5, isInsideCapture: true),
      ],
      clickEvents: [
        RecordedClickEvent(
          time: 0.5,
          normalizedX: 0.4,
          normalizedY: 0.35,
          button: "left",
          clickCount: 2,
          label: "Run Build",
          targetRect: targetRect
        )
      ],
      keystrokeEvents: [
        RecordedKeystrokeEvent(
          time: 0.9,
          display: "⌘ ⇧ P",
          key: "P",
          modifiers: ["shift", "command"]
        )
      ],
      focusEvents: [
        RecordedFocusEvent(
          time: 1.1,
          rect: targetRect,
          label: "Inspector Panel",
          zoomLevel: 1.8
        )
      ],
      inputSourceMode: .synthetic
    )

    let encoded = try JSONEncoder().encode(metadata)
    let decoded = try JSONDecoder().decode(RecordingMetadata.self, from: encoded)

    XCTAssertEqual(decoded, metadata)
    XCTAssertEqual(decoded.version, 6)
    XCTAssertEqual(decoded.clickEvents?.count, 1)
    XCTAssertEqual(decoded.clickEvents?.first?.label, "Run Build")
    XCTAssertEqual(decoded.keystrokeEvents?.first?.display, "⌘ ⇧ P")
    XCTAssertEqual(decoded.focusEvents?.first?.zoomLevel, 1.8)
    XCTAssertEqual(decoded.inputSourceMode, .synthetic)
  }

  func testRecordingMetadata_v5JSONDecodesCleanlyWithNilV6Fields() throws {
    let v5JSON = """
    {
      "version": 5,
      "coordinateSpace": "topLeftNormalized",
      "captureSize": [1280, 720],
      "samplesPerSecond": 60,
      "mouseSamples": [
        {"time": 0.0, "normalizedX": 0.25, "normalizedY": 0.75, "isInsideCapture": true}
      ]
    }
    """

    let decoded = try JSONDecoder().decode(RecordingMetadata.self, from: Data(v5JSON.utf8))
    XCTAssertEqual(decoded.version, 5)
    XCTAssertEqual(decoded.coordinateSpace, .topLeftNormalized)
    XCTAssertEqual(decoded.mouseSamples.count, 1)
    XCTAssertNil(decoded.clickEvents)
    XCTAssertNil(decoded.keystrokeEvents)
    XCTAssertNil(decoded.focusEvents)
    XCTAssertNil(decoded.inputSourceMode)
  }

  func testRecordingMetadataStore_saveAsyncRoundTripsOffMainActor() async throws {
    let videoURL = tempDirectory.appendingPathComponent("async-v6-test.mp4")
    try Data("stub-video".utf8).write(to: videoURL)
    savedMetadataVideoURLs.append(videoURL)

    let metadata = RecordingMetadata(
      captureSize: CGSize(width: 1440, height: 900),
      samplesPerSecond: 60,
      mouseSamples: [
        RecordedMouseSample(time: 0.0, normalizedX: 0.5, normalizedY: 0.5, isInsideCapture: true),
        RecordedMouseSample(time: 1.0, normalizedX: 0.7, normalizedY: 0.4, isInsideCapture: true),
      ],
      clickEvents: [
        RecordedClickEvent(
          time: 0.5,
          normalizedX: 0.5,
          normalizedY: 0.5,
          button: "left",
          clickCount: 1,
          label: "Submit",
          targetRect: nil
        )
      ],
      inputSourceMode: .hybrid
    )

    try await RecordingMetadataStore.saveAsync(metadata, for: videoURL)
    let loaded = try XCTUnwrap(RecordingMetadataStore.load(for: videoURL))
    XCTAssertEqual(loaded, metadata)
  }

  // MARK: - 3. RecordingMouseTracker Deduplication, Synthetic Mode, & Coordinate Conversion

  func testMouseTracker_deduplicatesStationarySamplesAndEmitsDwellAnchor() {
    let clock = TestHostClock(seconds: 500.0)
    var cursor = CGPoint(x: 500, y: 250)
    let tracker = RecordingMouseTracker(
      recordingRect: CGRect(x: 0, y: 0, width: 1000, height: 500),
      fps: 30,
      inputSourceMode: .hardware,
      uptimeProvider: { clock.seconds },
      mouseLocationProvider: { cursor },
      mouseMonitorInstaller: { _ in DummyMonitor() },
      mouseMonitorRemover: { _ in }
    )

    tracker.start(anchorHostTime: 500.0)

    // Simulate 60 stationary ticks over 1 full second.
    for tick in 1...60 {
      clock.seconds = 500.0 + Double(tick) / 60.0
      tracker.sampleNow(force: false)
    }

    // Move cursor sharply at t = 1.05s.
    clock.seconds = 501.05
    cursor = CGPoint(x: 800, y: 400)
    tracker.sampleNow(force: false)

    // Hold again until stop at t = 2.0s.
    for tick in 1...50 {
      clock.seconds = 501.05 + Double(tick) * 0.018
      tracker.sampleNow(force: false)
    }
    clock.seconds = 502.0
    let samples = tracker.stop()

    // Expect: t=0 (start), t=1.0 (end of first dwell), t=1.05 (moved), t=2.0 (stop) => 4 samples instead of >110!
    XCTAssertEqual(samples.count, 4, "Stationary dwells should collapse to start/end anchor pairs (got \(samples.count))")
    XCTAssertEqual(samples[0].time, 0.0, accuracy: 0.001)
    XCTAssertEqual(samples[1].time, 1.0, accuracy: 0.001)
    XCTAssertEqual(samples[1].normalizedX, 0.5, accuracy: 0.001)
    XCTAssertEqual(samples[2].time, 1.05, accuracy: 0.001)
    XCTAssertEqual(samples[2].normalizedX, 0.8, accuracy: 0.001)
    XCTAssertEqual(samples[2].normalizedY, 0.2, accuracy: 0.001) // AppKit y=400 of 500 => top-left 0.2
    XCTAssertEqual(samples[3].time, 2.0, accuracy: 0.001)
  }

  func testMouseTracker_syntheticModeIgnoresHardwareAndConvertsCoordinates() {
    let clock = TestHostClock(seconds: 1000.0)
    var monitorInstalled = false
    let captureRect = CGRect(x: 100, y: 200, width: 1000, height: 500)

    let tracker = RecordingMouseTracker(
      recordingRect: captureRect,
      fps: 60,
      inputSourceMode: .synthetic,
      uptimeProvider: { clock.seconds },
      mouseLocationProvider: { CGPoint(x: 999, y: 999) },
      mouseMonitorInstaller: { _ in
        monitorInstalled = true
        return DummyMonitor()
      },
      mouseMonitorRemover: { _ in }
    )

    tracker.start(anchorHostTime: 1000.0)
    XCTAssertFalse(monitorInstalled, "Synthetic mode must never install global hardware mouse monitors")

    // Hardware polls and hardware clicks/keystrokes must be ignored.
    clock.seconds = 1000.2
    tracker.sampleNow(force: true)
    tracker.recordHardwareClick(screenPoint: CGPoint(x: 300, y: 300), button: "left", clickCount: 1)
    tracker.recordHardwareKeystroke(display: "⌘ K", key: "K", modifiers: ["command"])
    XCTAssertTrue(tracker.clickEvents.isEmpty)
    XCTAssertTrue(tracker.keystrokeEvents.isEmpty)

    // Inject synthetic pointer, click (with AppKit screen rect), keystroke, and focus target.
    clock.seconds = 1000.5
    tracker.injectSyntheticPointer(screenPoint: CGPoint(x: 350, y: 575)) // x=250/1000=0.25, rawY=375/500=0.75 => topLeftY=0.25

    clock.seconds = 1001.0
    // Screen rect in AppKit bottom-left coordinates: x=[200..400], y=[600..650] inside captureRect (100,200,1000,500)
    // => left=(200-100)/1000=0.1, right=0.3 (w=0.2)
    // => top=1-(650-200)/500=0.1, bottom=1-(600-200)/500=0.2 (h=0.1)
    let buttonScreenRect = CGRect(x: 200, y: 600, width: 200, height: 50)
    tracker.injectSyntheticClick(
      screenPoint: CGPoint(x: 300, y: 625),
      button: "left",
      clickCount: 1,
      label: "Primary CTA",
      targetScreenRect: buttonScreenRect
    )

    clock.seconds = 1001.25
    tracker.injectSyntheticKeystroke(display: "⌘ S", key: "S", modifiers: ["command"])

    clock.seconds = 1001.5
    tracker.injectSyntheticFocusTarget(screenRect: buttonScreenRect, label: "CTA Area", zoomLevel: 2.0)

    let samples = tracker.stop()
    XCTAssertEqual(samples.count, 2)
    XCTAssertEqual(samples[0].time, 0.5, accuracy: 0.001)
    XCTAssertEqual(samples[0].normalizedX, 0.25, accuracy: 0.001)
    XCTAssertEqual(samples[0].normalizedY, 0.25, accuracy: 0.001)

    XCTAssertEqual(tracker.clickEvents.count, 1)
    let click = try! XCTUnwrap(tracker.clickEvents.first)
    XCTAssertEqual(click.time, 1.0, accuracy: 0.001)
    XCTAssertEqual(click.normalizedX, 0.2, accuracy: 0.001)
    XCTAssertEqual(click.normalizedY, 0.15, accuracy: 0.001)
    XCTAssertEqual(click.label, "Primary CTA")
    XCTAssertEqual(try! XCTUnwrap(click.targetRect).x, 0.1, accuracy: 0.001)
    XCTAssertEqual(try! XCTUnwrap(click.targetRect).y, 0.1, accuracy: 0.001)
    XCTAssertEqual(try! XCTUnwrap(click.targetRect).width, 0.2, accuracy: 0.001)
    XCTAssertEqual(try! XCTUnwrap(click.targetRect).height, 0.1, accuracy: 0.001)

    XCTAssertEqual(tracker.keystrokeEvents.count, 1)
    XCTAssertEqual(tracker.keystrokeEvents.first?.display, "⌘ S")

    XCTAssertEqual(tracker.focusEvents.count, 1)
    XCTAssertEqual(tracker.focusEvents.first?.rect.x ?? -1, 0.1, accuracy: 0.001)
    XCTAssertEqual(tracker.focusEvents.first?.rect.y ?? -1, 0.1, accuracy: 0.001)
    XCTAssertEqual(tracker.focusEvents.first?.zoomLevel, 2.0)
  }

  // MARK: - 4. RecordingVideoEncodingSettings

  func testVideoEncodingSettings_disablesBFramesAndSetsKeyframeDuration() throws {
    let settings = RecordingVideoEncodingSettings.makeVideoSettings(
      width: 1920,
      height: 1080,
      fps: 60,
      quality: .high,
      codec: .h264,
      bitrate: 15_000_000
    )

    let compression = try XCTUnwrap(settings[AVVideoCompressionPropertiesKey] as? [String: Any])
    XCTAssertEqual(compression[AVVideoAllowFrameReorderingKey] as? Bool, false)
    XCTAssertEqual(compression[AVVideoMaxKeyFrameIntervalDurationKey] as? Double, 2.0)
    XCTAssertEqual(compression[AVVideoMaxKeyFrameIntervalKey] as? Int, 60)
  }

  func testVideoEncodingSettings_hevcMP4OnArm64AndExplicitH264Override() {
    let mp4HEVC = RecordingVideoEncodingSettings.preferredCodec(
      format: .mp4,
      quality: .high,
      codec: .hevc
    )
    #if arch(arm64)
    XCTAssertEqual(mp4HEVC, .hevc, "Explicit .hevc must enable HEVC in .mp4 on Apple Silicon")
    #else
    XCTAssertEqual(mp4HEVC, .h264)
    #endif

    let movExplicitH264 = RecordingVideoEncodingSettings.preferredCodec(
      format: .mov,
      quality: .high,
      codec: .h264
    )
    XCTAssertEqual(movExplicitH264, .h264, "Explicit .h264 must override .mov/.high HEVC default")

    let mp4Auto = RecordingVideoEncodingSettings.preferredCodec(
      format: .mp4,
      quality: .high,
      codec: .auto
    )
    XCTAssertEqual(mp4Auto, .h264)
  }

  // MARK: - 5. ScreenCaptureManager Direct Crop Detection & In-Memory Silent Encoding

  func testScreenCaptureManager_directCropDetectionAndInMemoryEncoding() throws {
    XCTAssertTrue(
      ScreenCaptureManager.isAlreadyCroppedAreaImage(
        pixelWidth: 600,
        pixelHeight: 400,
        requestedCropPixelSize: CGSize(width: 600, height: 400),
        assumedFullPixelSize: CGSize(width: 2880, height: 1800),
        logicalCropSize: CGSize(width: 300, height: 200),
        screenFrame: CGRect(x: 0, y: 0, width: 1440, height: 900),
        hasSourceRect: true
      )
    )

    XCTAssertFalse(
      ScreenCaptureManager.isAlreadyCroppedAreaImage(
        pixelWidth: 2880,
        pixelHeight: 1800,
        requestedCropPixelSize: CGSize(width: 600, height: 400),
        assumedFullPixelSize: CGSize(width: 2880, height: 1800),
        logicalCropSize: CGSize(width: 300, height: 200),
        screenFrame: CGRect(x: 0, y: 0, width: 1440, height: 900),
        hasSourceRect: true
      )
    )

    let image = try XCTUnwrap(makeTestCGImage(width: 400, height: 200))

    // Never upscales when maxDimension >= longest side
    let unchanged = ScreenCaptureManager.downscaleImageIfNeeded(image, maxDimension: 800, sourceScaleFactor: 2.0)
    XCTAssertEqual(unchanged.image.width, 400)
    XCTAssertEqual(unchanged.image.height, 200)

    // Downscales preserving aspect ratio when maxDimension < longest side
    let scaled = ScreenCaptureManager.downscaleImageIfNeeded(image, maxDimension: 100, sourceScaleFactor: 2.0)
    XCTAssertEqual(scaled.image.width, 100)
    XCTAssertEqual(scaled.image.height, 50)

    let pngData = try ScreenCaptureManager.encodeImageInMemory(scaled.image, format: .png, scaleFactor: 1.0)
    let jpegData = try ScreenCaptureManager.encodeImageInMemory(scaled.image, format: .jpeg(quality: 0.8), scaleFactor: 1.0)
    let webpData = try ScreenCaptureManager.encodeImageInMemory(scaled.image, format: .webp, webpQuality: 0.8, scaleFactor: 1.0)

    XCTAssertGreaterThan(pngData.count, 32)
    XCTAssertGreaterThan(jpegData.count, 32)
    XCTAssertGreaterThan(webpData.count, 32)
  }

  // MARK: - 6. RecordingAudioLevelMeter Active Gate

  func testAudioLevelMeter_inactiveGateSkipsIngestion() {
    let meter = RecordingAudioLevelMeter(isActive: false)
    let loud = makeSineBuffer(amplitude: 0.9)

    for _ in 0..<10 {
      meter.ingest(loud, source: .system)
    }
    meter.flushQueueForTesting()
    RunLoop.current.run(until: Date().addingTimeInterval(0.05))

    XCTAssertFalse(meter.isActive)
    XCTAssertEqual(meter.level, 0, accuracy: 0.0001, "Inactive meter must skip RMS ingestion completely")

    meter.setActive(true)
    XCTAssertTrue(meter.isActive)
    for _ in 0..<10 {
      meter.ingest(loud, source: .system)
      meter.flushQueueForTesting()
      RunLoop.current.run(until: Date().addingTimeInterval(0.02))
    }
    XCTAssertGreaterThan(meter.level, 0.2, "Re-enabled meter must resume level reporting")
  }

  // MARK: - 7. ReproRecorder Throttling + Late-Window Append & Mark

  func testReproRecorder_throttlesLiveUpdatesAndSupportsLateWindowAppendAndMark() async throws {
    let store = ReproStore(directory: tempDirectory.appendingPathComponent("Repros", isDirectory: true))
    let subject = PassthroughSubject<RecordingLifecycleEvent, Never>()
    let recorder = ReproRecorder(
      store: store,
      events: subject.eraseToAnyPublisher(),
      isTemporary: { _ in true },
      livePublishInterval: 0.1
    )

    let requestID = UUID()
    let startDate = Date()
    recorder.expect(ReproRequest(id: requestID, title: "Perf Repro", origin: .agent, actor: .agent))
    subject.send(.started(startDate))
    try await Task.sleep(nanoseconds: 30_000_000)

    let publishesAfterStart = recorder.livePublishCount
    XCTAssertTrue(recorder.isCapturing)

    // Burst 100 log lines rapidly in a tight loop — live UI publishes must be throttled!
    let burst = (0..<100).map { i in
      ReproRecorder.ExternalLine(text: "Log line \(i)", at: startDate.addingTimeInterval(Double(i) * 0.001), level: .info)
    }
    let addedDuringLive = try recorder.appendExternal(burst, source: "console")
    XCTAssertEqual(addedDuringLive, 100)

    let publishesDuringBurst = recorder.livePublishCount - publishesAfterStart
    XCTAssertLessThan(publishesDuringBurst, 10, "High-volume log ingestion must coalesce @Published live updates")

    recorder.flushLiveUpdates()
    XCTAssertEqual(recorder.live?.lines, 100)

    // Stop and finish recording.
    let stopDate = startDate.addingTimeInterval(1.0)
    subject.send(.stopping(stopDate))
    subject.send(.noVideo)
    let saved = await recorder.waitUntilSaved(requestID)
    XCTAssertNotNil(saved)
    XCTAssertFalse(recorder.isCapturing)

    // Late-window append (within 120s) should succeed and persist!
    let lateAppend = try await recorder.append(
      [ReproRecorder.ExternalLine(text: "Late crash trace", at: stopDate.addingTimeInterval(2.0), level: .error)],
      source: "stderr",
      to: requestID.uuidString
    )
    XCTAssertEqual(lateAppend.sessionID, requestID)
    XCTAssertEqual(lateAppend.linesAdded, 1)

    // Late-window mark (within 120s) should succeed and persist!
    let lateMark = try await recorder.mark(
      label: "Post-stop failure confirmed",
      detail: "Exit code 1",
      outcome: .fail,
      kind: .check,
      by: "Agent",
      to: String(requestID.uuidString.prefix(8))
    )
    XCTAssertEqual(lateMark.sessionID, requestID)
    XCTAssertEqual(lateMark.marker.label, "Post-stop failure confirmed")

    let reloaded = try XCTUnwrap(store.loadSession(requestID))
    XCTAssertEqual(reloaded.lineCount, 101)
    XCTAssertEqual(reloaded.errorCount, 1)
    XCTAssertEqual(reloaded.markers.last?.label, "Post-stop failure confirmed")

    let reloadedLines = store.loadLines(requestID)
    XCTAssertEqual(reloadedLines.count, 101)
    XCTAssertTrue(reloadedLines.contains { $0.text == "Late crash trace" && $0.isOffscreen })

    // Expired session (> lateWindow = 120s ago) must reject late append/mark.
    let expiredID = UUID()
    var expiredSession = ReproSession(
      id: expiredID,
      title: "Old Repro",
      status: .ready,
      origin: .agent,
      createdAt: Date().addingTimeInterval(-300),
      endedAt: Date().addingTimeInterval(-200),
      duration: 10,
      actor: .agent
    )
    expiredSession.clock = ReproClock(start: expiredSession.createdAt)
    try store.save(expiredSession)
    recorder.start()

    do {
      _ = try await recorder.append(
        [ReproRecorder.ExternalLine(text: "Too late", at: Date(), level: .info)],
        source: "console",
        to: expiredID.uuidString
      )
      XCTFail("Expected late append beyond lateWindow to throw")
    } catch {
      // Expected
    }

    do {
      _ = try recorder.addMarker(label: "Too late mark", to: expiredID.uuidString)
      XCTFail("Expected late mark beyond lateWindow to throw")
    } catch {
      // Expected
    }
  }

  // MARK: - 8. BrowserReproOptions & Programmatic Models

  func testBrowserReproOptions_parsesScaleAndJpegQuality() throws {
    let params = JSONValue.object([
      "headless": .string("http://localhost:3000"),
      "browser_width": .number(1440),
      "browser_height": .number(900),
      "device_scale_factor": .number(2),
      "jpeg_quality": .number(92),
    ])

    let options = try XCTUnwrap(try BrowserReproOptions.parse(params))
    XCTAssertEqual(options.width, 1440)
    XCTAssertEqual(options.height, 900)
    XCTAssertEqual(options.deviceScaleFactor, 2.0)
    XCTAssertEqual(options.jpegQuality, 92)
  }

  func testProgrammaticCaptureService_statusAndCodableModelsRoundTrip() throws {
    let status = ProgrammaticCaptureService.shared.status()
    let encodedStatus = try JSONEncoder().encode(status)
    let decodedStatus = try JSONDecoder().decode(ProgrammaticRecordingStatus.self, from: encodedStatus)
    XCTAssertEqual(decodedStatus, status)

    let event = ProgrammaticTelemetryEvent(
      kind: .click,
      screenPoint: ProgrammaticPoint(x: 420, y: 310),
      button: "left",
      clickCount: 1,
      label: "Export",
      targetNormalizedRect: RecordedNormalizedRect(x: 0.2, y: 0.3, width: 0.1, height: 0.05)
    )
    let eventData = try JSONEncoder().encode(event)
    let decodedEvent = try JSONDecoder().decode(ProgrammaticTelemetryEvent.self, from: eventData)
    XCTAssertEqual(decodedEvent, event)
  }

  // MARK: - Helpers

  private func makeTestCGImage(width: Int, height: Int) -> CGImage? {
    let context = CGContext(
      data: nil,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: width * 4,
      space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )
    context?.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1.0))
    context?.fill(CGRect(x: 0, y: 0, width: width, height: height))
    return context?.makeImage()
  }

  private func makeSineBuffer(amplitude: Float, frames: Int = 1024) -> CMSampleBuffer {
    let sampleRate = 48_000.0
    let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1)!
    let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames))!
    pcm.frameLength = AVAudioFrameCount(frames)

    let channel = pcm.floatChannelData![0]
    let twoPiF = 2.0 * Float.pi * 440.0 / Float(sampleRate)
    for i in 0..<frames {
      channel[i] = amplitude * sin(twoPiF * Float(i))
    }

    let formatDesc = pcm.format.formatDescription
    var sampleBuffer: CMSampleBuffer?
    var timing = CMSampleTimingInfo(
      duration: CMTime(value: 1, timescale: CMTimeScale(sampleRate)),
      presentationTimeStamp: .zero,
      decodeTimeStamp: .invalid
    )
    CMSampleBufferCreate(
      allocator: kCFAllocatorDefault,
      dataBuffer: nil,
      dataReady: false,
      makeDataReadyCallback: nil,
      refcon: nil,
      formatDescription: formatDesc,
      sampleCount: CMItemCount(pcm.frameLength),
      sampleTimingEntryCount: 1,
      sampleTimingArray: &timing,
      sampleSizeEntryCount: 0,
      sampleSizeArray: nil,
      sampleBufferOut: &sampleBuffer
    )
    CMSampleBufferSetDataBufferFromAudioBufferList(
      sampleBuffer!,
      blockBufferAllocator: kCFAllocatorDefault,
      blockBufferMemoryAllocator: kCFAllocatorDefault,
      flags: 0,
      bufferList: pcm.mutableAudioBufferList
    )
    return sampleBuffer!
  }
}

private nonisolated final class TestHostClock {
  var seconds: TimeInterval
  init(seconds: TimeInterval) { self.seconds = seconds }
}

private nonisolated final class DummyMonitor {}
