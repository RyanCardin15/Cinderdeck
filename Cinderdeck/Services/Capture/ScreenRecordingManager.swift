//
//  ScreenRecordingManager.swift
//  Cinderdeck
//
//  Core manager for screen recording functionality using ScreenCaptureKit
//

import AVFoundation
import AppKit
import Combine
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

// MARK: - Video Codec

nonisolated enum RecordingVideoCodec: String, CaseIterable, Codable, Sendable {
  case auto
  case h264
  case hevc
}

// MARK: - Video Format

nonisolated enum VideoFormat: String, CaseIterable, Codable, Sendable {
  case mov
  case mp4

  var fileType: AVFileType {
    switch self {
    case .mov: return .mov
    case .mp4: return .mp4
    }
  }

  var fileExtension: String { rawValue }

  var displayName: String {
    switch self {
    case .mov: return "MOV"
    case .mp4: return "MP4"
    }
  }
}

// MARK: - Video Quality

nonisolated enum VideoQuality: String, CaseIterable, Codable, Sendable {
  case high
  case medium
  case low

  /// Bits-per-pixel-per-frame target for screen content.
  /// Effective bitrate = width * height * fps * bitsPerPixelPerFrame, then clamped.
  var bitsPerPixelPerFrame: Double {
    switch self {
    case .high: return 0.20
    case .medium: return 0.13
    case .low: return 0.08
    }
  }

  /// Floor bitrate (bps) to keep UI/text legible for each preset.
  var minBitrate: Int {
    switch self {
    case .high: return 2_500_000
    case .medium: return 1_600_000
    case .low: return 1_000_000
    }
  }

  /// Cap bitrate (bps) to avoid encoder pressure and editor lag spikes.
  var maxBitrate: Int {
    switch self {
    case .high: return 60_000_000
    case .medium: return 35_000_000
    case .low: return 20_000_000
    }
  }

  /// H.264 profile per preset.
  var h264ProfileLevel: String {
    switch self {
    case .high: return AVVideoProfileLevelH264HighAutoLevel
    case .medium: return AVVideoProfileLevelH264MainAutoLevel
    case .low: return AVVideoProfileLevelH264BaselineAutoLevel
    }
  }

  var displayName: String {
    switch self {
    case .high: return L10n.RecordingToolbar.qualityHigh
    case .medium: return L10n.RecordingToolbar.qualityMedium
    case .low: return L10n.RecordingToolbar.qualityLow
    }
  }
}

nonisolated enum RecordingVideoEncodingSettings {
  static func preferredCodec(
    format: VideoFormat,
    quality: VideoQuality,
    codec: RecordingVideoCodec = .auto
  ) -> AVVideoCodecType {
    switch codec {
    case .h264:
      return .h264
    case .hevc:
      #if arch(arm64)
        return .hevc
      #else
        return .h264
      #endif
    case .auto:
      guard format == .mov else { return .h264 }
      guard quality == .high else { return .h264 }
      #if arch(arm64)
        return .hevc
      #else
        return .h264
      #endif
    }
  }

  static func calculatedBitrate(
    width: Int,
    height: Int,
    fps: Int,
    quality: VideoQuality,
    codec: AVVideoCodecType
  ) -> Int {
    let base = Double(width) * Double(height) * Double(fps) * quality.bitsPerPixelPerFrame
    let codecAdjusted = codec == .hevc ? base * 0.90 : base
    let clamped = min(max(codecAdjusted, Double(quality.minBitrate)), Double(quality.maxBitrate))
    return Int(clamped.rounded())
  }

  static func makeVideoSettings(
    width: Int,
    height: Int,
    fps: Int,
    quality: VideoQuality,
    codec: AVVideoCodecType,
    bitrate: Int
  ) -> [String: Any] {
    var compression: [String: Any] = [
      AVVideoAverageBitRateKey: bitrate,
      AVVideoExpectedSourceFrameRateKey: fps,
      AVVideoMaxKeyFrameIntervalKey: fps,
      AVVideoMaxKeyFrameIntervalDurationKey: 2.0,
      AVVideoAllowFrameReorderingKey: false,
    ]

    if codec == .h264 {
      compression[AVVideoProfileLevelKey] = quality.h264ProfileLevel
    }

    let colorProperties: [String: Any] = [
      AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
      AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
      AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
    ]

    return [
      AVVideoCodecKey: codec,
      AVVideoWidthKey: width,
      AVVideoHeightKey: height,
      AVVideoCompressionPropertiesKey: compression,
      AVVideoColorPropertiesKey: colorProperties,
    ]
  }
}

enum RecordingAudioEncodingSettings {
  static let sampleRate = 48_000
  static let channelCount = 2
  static let systemAudioBitrate = 128_000
  static let microphoneAudioBitrate = 128_000
  static let mixedAudioBitrate = 192_000

  static func makeSystemAudioSettings() -> [String: Any] {
    makeStereoAACSettings(bitrate: systemAudioBitrate)
  }

  static func makeMicrophoneAudioSettings() -> [String: Any] {
    makeStereoAACSettings(bitrate: microphoneAudioBitrate)
  }

  static func makeMixedAudioSettings() -> [String: Any] {
    makeStereoAACSettings(bitrate: mixedAudioBitrate)
  }

  /// LPCM settings for the microphone `AVCaptureAudioDataOutput`.
  ///
  /// Forces AVFoundation to resample the mic to `sampleRate` (48 kHz) at the capture
  /// source, mirroring system audio's `SCStreamConfiguration.sampleRate = 48000`. Without
  /// this, `AVCaptureAudioDataOutput` emits the device-native rate (Bluetooth/HFP mics
  /// negotiate ~16 kHz); appending those buffers unmodified to the 48 kHz AAC writer input
  /// produces spectral imaging above 8 kHz — the piercing artifact.
  ///
  /// `AVNumberOfChannelsKey` is intentionally omitted: the mic stays native mono and the
  /// writer's AAC encoder upmixes mono→stereo exactly as before, so output layout is unchanged.
  static func makeMicrophoneCaptureLPCMSettings() -> [String: Any] {
    [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVSampleRateKey: sampleRate,
      AVLinearPCMBitDepthKey: 32,
      AVLinearPCMIsFloatKey: true,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
    ]
  }

  private static func makeStereoAACSettings(bitrate: Int) -> [String: Any] {
    [
      AVFormatIDKey: kAudioFormatMPEG4AAC,
      AVSampleRateKey: sampleRate,
      AVNumberOfChannelsKey: channelCount,
      AVEncoderBitRateKey: bitrate,
      AVChannelLayoutKey: stereoChannelLayoutData(),
    ]
  }

  private static func stereoChannelLayoutData() -> Data {
    var layout = AudioChannelLayout()
    layout.mChannelLayoutTag = kAudioChannelLayoutTag_Stereo
    return Data(bytes: &layout, count: MemoryLayout<AudioChannelLayout>.size)
  }
}

enum RecordingAudioCompatibilityExporter {
  struct Result {
    let outputURL: URL
    let audioTrackCount: Int
    let didNormalize: Bool
    let audioSourceURL: URL?
  }

  enum ExportError: LocalizedError {
    case missingVideoTrack
    case cannotAddReaderOutput(String)
    case cannotAddWriterInput(String)
    case readerStartFailed(String)
    case writerStartFailed(String)
    case appendFailed(String)
    case readerFailed(String)
    case writerFailed(String)

    var errorDescription: String? {
      switch self {
      case .missingVideoTrack:
        return "Recording audio normalization requires a video track."
      case .cannotAddReaderOutput(let mediaType):
        return "Cannot add \(mediaType) reader output."
      case .cannotAddWriterInput(let mediaType):
        return "Cannot add \(mediaType) writer input."
      case .readerStartFailed(let message):
        return "Audio normalization reader failed to start: \(message)"
      case .writerStartFailed(let message):
        return "Audio normalization writer failed to start: \(message)"
      case .appendFailed(let mediaType):
        return "Audio normalization failed while appending \(mediaType) samples."
      case .readerFailed(let message):
        return "Audio normalization reader failed: \(message)"
      case .writerFailed(let message):
        return "Audio normalization writer failed: \(message)"
      }
    }
  }

  static func requiresMixDown(audioTrackCount: Int) -> Bool {
    audioTrackCount > 1
  }

  static func mixdownInputVolume(audioTrackCount: Int) -> Float {
    guard audioTrackCount > 1 else { return 1.0 }
    return 1.0 / Float(audioTrackCount)
  }

  static func normalizeIfNeeded(
    at sourceURL: URL,
    fileType: AVFileType,
    preservesAudioSource: Bool = true,
    appliesMixdownHeadroom: Bool = false,
    fastStart: Bool = true
  ) async throws -> Result {
    let asset = AVURLAsset(url: sourceURL)
    let audioTracks = try await asset.loadTracks(withMediaType: .audio)
    guard requiresMixDown(audioTrackCount: audioTracks.count) else {
      return Result(
        outputURL: sourceURL,
        audioTrackCount: audioTracks.count,
        didNormalize: false,
        audioSourceURL: nil
      )
    }

    guard let videoTrack = try await asset.loadTracks(withMediaType: .video).first else {
      throw ExportError.missingVideoTrack
    }

    let duration = try await asset.load(.duration)
    let preferredTransform = try await videoTrack.load(.preferredTransform)
    let sourceFormatHint = try await videoTrack.load(.formatDescriptions).first
    let normalizedURL = normalizedTemporaryURL(for: sourceURL)
    let preservedSourceURL = preservesAudioSource ? preservedAudioSourceTemporaryURL(for: sourceURL) : nil
    let inputVolume = appliesMixdownHeadroom ? mixdownInputVolume(audioTrackCount: audioTracks.count) : 1.0

    do {
      try await writeNormalizedFile(
        asset: asset,
        videoTrack: videoTrack,
        audioTracks: audioTracks,
        duration: duration,
        preferredTransform: preferredTransform,
        sourceFormatHint: sourceFormatHint,
        outputURL: normalizedURL,
        fileType: fileType,
        audioInputVolume: inputVolume,
        fastStart: fastStart
      )
      if let preservedSourceURL {
        try? FileManager.default.removeItem(at: preservedSourceURL)
        try FileManager.default.copyItem(at: sourceURL, to: preservedSourceURL)
      }
      _ = try FileManager.default.replaceItemAt(
        sourceURL,
        withItemAt: normalizedURL,
        backupItemName: nil,
        options: []
      )
      return Result(
        outputURL: sourceURL,
        audioTrackCount: audioTracks.count,
        didNormalize: true,
        audioSourceURL: preservedSourceURL
      )
    } catch {
      try? FileManager.default.removeItem(at: normalizedURL)
      if let preservedSourceURL {
        try? FileManager.default.removeItem(at: preservedSourceURL)
      }
      throw error
    }
  }

  private static func normalizedTemporaryURL(for sourceURL: URL) -> URL {
    let directory = sourceURL.deletingLastPathComponent()
    let baseName = sourceURL.deletingPathExtension().lastPathComponent
    let fileExtension = sourceURL.pathExtension
    return directory
      .appendingPathComponent(".\(baseName)-audio-compatible-\(UUID().uuidString)")
      .appendingPathExtension(fileExtension)
  }

  private static func preservedAudioSourceTemporaryURL(for sourceURL: URL) -> URL {
    let directory = sourceURL.deletingLastPathComponent()
    let baseName = sourceURL.deletingPathExtension().lastPathComponent
    let fileExtension = sourceURL.pathExtension
    return directory
      .appendingPathComponent(".\(baseName)-audio-sources-\(UUID().uuidString)")
      .appendingPathExtension(fileExtension)
  }

  private static func makeReaderAudioSettings() -> [String: Any] {
    [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVSampleRateKey: RecordingAudioEncodingSettings.sampleRate,
      AVNumberOfChannelsKey: RecordingAudioEncodingSettings.channelCount,
      AVLinearPCMBitDepthKey: 32,
      AVLinearPCMIsFloatKey: true,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
    ]
  }

  private static func writeNormalizedFile(
    asset: AVAsset,
    videoTrack: AVAssetTrack,
    audioTracks: [AVAssetTrack],
    duration: CMTime,
    preferredTransform: CGAffineTransform,
    sourceFormatHint: CMFormatDescription?,
    outputURL: URL,
    fileType: AVFileType,
    audioInputVolume: Float,
    fastStart: Bool
  ) async throws {
    try? FileManager.default.removeItem(at: outputURL)

    try await withCheckedThrowingContinuation { continuation in
      let workerQueue = DispatchQueue(label: "com.ryancardin.cinderdeck.recording.audio-compatibility", qos: .utility)
      workerQueue.async {
        do {
          try writeNormalizedFileSynchronously(
            asset: asset,
            videoTrack: videoTrack,
            audioTracks: audioTracks,
            duration: duration,
            preferredTransform: preferredTransform,
            sourceFormatHint: sourceFormatHint,
            outputURL: outputURL,
            fileType: fileType,
            audioInputVolume: audioInputVolume,
            fastStart: fastStart
          )
          continuation.resume()
        } catch {
          continuation.resume(throwing: error)
        }
      }
    }
  }

  private static func writeNormalizedFileSynchronously(
    asset: AVAsset,
    videoTrack: AVAssetTrack,
    audioTracks: [AVAssetTrack],
    duration: CMTime,
    preferredTransform: CGAffineTransform,
    sourceFormatHint: CMFormatDescription?,
    outputURL: URL,
    fileType: AVFileType,
    audioInputVolume: Float,
    fastStart: Bool
  ) throws {
    let reader = try AVAssetReader(asset: asset)
    reader.timeRange = CMTimeRange(start: .zero, duration: duration)

    let writer = try AVAssetWriter(outputURL: outputURL, fileType: fileType)
    writer.shouldOptimizeForNetworkUse = (fileType == .mp4) && fastStart

    let videoOutput = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: nil)
    videoOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(videoOutput) else {
      throw ExportError.cannotAddReaderOutput("video")
    }
    reader.add(videoOutput)

    let videoInput = AVAssetWriterInput(
      mediaType: .video,
      outputSettings: nil,
      sourceFormatHint: sourceFormatHint
    )
    videoInput.expectsMediaDataInRealTime = false
    videoInput.transform = preferredTransform
    guard writer.canAdd(videoInput) else {
      throw ExportError.cannotAddWriterInput("video")
    }
    writer.add(videoInput)

    let audioOutput = AVAssetReaderAudioMixOutput(
      audioTracks: audioTracks,
      audioSettings: makeReaderAudioSettings()
    )
    audioOutput.audioMix = makeAudioMix(for: audioTracks, inputVolume: audioInputVolume)
    guard reader.canAdd(audioOutput) else {
      throw ExportError.cannotAddReaderOutput("audio")
    }
    reader.add(audioOutput)

    let audioInput = AVAssetWriterInput(
      mediaType: .audio,
      outputSettings: RecordingAudioEncodingSettings.makeMixedAudioSettings()
    )
    audioInput.expectsMediaDataInRealTime = false
    guard writer.canAdd(audioInput) else {
      throw ExportError.cannotAddWriterInput("audio")
    }
    writer.add(audioInput)

    guard writer.startWriting() else {
      throw ExportError.writerStartFailed(writer.error?.localizedDescription ?? "unknown")
    }
    guard reader.startReading() else {
      writer.cancelWriting()
      throw ExportError.readerStartFailed(reader.error?.localizedDescription ?? "unknown")
    }

    writer.startSession(atSourceTime: .zero)
    try copySamples(
      reader: reader,
      writer: writer,
      outputsAndInputs: [
        ("video", videoOutput, videoInput),
        ("audio", audioOutput, audioInput),
      ]
    )

    if reader.status == .failed {
      throw ExportError.readerFailed(reader.error?.localizedDescription ?? "unknown")
    }
    if reader.status == .cancelled {
      throw ExportError.readerFailed("cancelled")
    }

    let finishSemaphore = DispatchSemaphore(value: 0)
    writer.finishWriting {
      finishSemaphore.signal()
    }
    finishSemaphore.wait()

    guard writer.status == .completed else {
      throw ExportError.writerFailed(writer.error?.localizedDescription ?? "unknown")
    }
  }

  private static func makeAudioMix(for audioTracks: [AVAssetTrack], inputVolume: Float) -> AVAudioMix {
    let mix = AVMutableAudioMix()
    mix.inputParameters = audioTracks.map { track in
      let parameters = AVMutableAudioMixInputParameters(track: track)
      parameters.setVolume(inputVolume, at: .zero)
      return parameters
    }
    return mix
  }

  private static func copySamples(
    reader: AVAssetReader,
    writer: AVAssetWriter,
    outputsAndInputs: [(String, AVAssetReaderOutput, AVAssetWriterInput)]
  ) throws {
    let group = DispatchGroup()
    let errorLock = NSLock()
    var firstError: Error?

    func recordError(_ error: Error) {
      errorLock.withLock {
        if firstError == nil {
          firstError = error
          reader.cancelReading()
          writer.cancelWriting()
        }
      }
    }

    for (label, output, input) in outputsAndInputs {
      group.enter()
      let queue = DispatchQueue(label: "com.ryancardin.cinderdeck.recording.audio-compatibility.\(label)")
      var didFinish = false

      func finishInput() {
        if !didFinish {
          didFinish = true
          input.markAsFinished()
          group.leave()
        }
      }

      input.requestMediaDataWhenReady(on: queue) {
        while input.isReadyForMoreMediaData {
          if let sampleBuffer = output.copyNextSampleBuffer() {
            if !input.append(sampleBuffer) {
              recordError(ExportError.appendFailed(label))
              finishInput()
              return
            }
          } else {
            finishInput()
            return
          }
        }
      }
    }

    group.wait()

    if let firstError {
      throw firstError
    }
  }
}

// MARK: - Recording State

enum RecordingState: Equatable {
  case idle
  case preparing
  case recording
  case paused
  case stopping

  /// True when the recorder is mid-session and can be paused, resumed, or stopped.
  /// Used by the global pause/resume shortcut to decide whether to dispatch `togglePause()`.
  var isPauseResumeEligible: Bool {
    self == .recording || self == .paused
  }
}

// MARK: - Recording Lifecycle

/// Timing events for observers that align other data with the video, such as
/// repro log capture. Dates are wall-clock times of each transition.
enum RecordingLifecycleEvent {
  case started(Date)
  /// The first video frame arrived. The video timeline starts here.
  case firstFrame(Date)
  case paused(Date)
  case resumed(Date)
  /// Capture stopped on its own, for example because the recorded window closed. The
  /// recording continues until it is stopped; the video holds its last frame.
  case interrupted(Date, String)
  case stopping(Date)
  case finished(URL)
  /// Stopping produced no video file, for example when no frame arrived.
  case noVideo
  case cancelled
}

// MARK: - Recording Error

enum RecordingError: Error, LocalizedError {
  case permissionDenied
  case microphonePermissionDenied
  case cameraPermissionDenied
  case noDisplayFound
  case setupFailed(String)
  case writeFailed(String)
  case cancelled
  case alreadyActive

  var errorDescription: String? {
    switch self {
    case .permissionDenied: return L10n.Recording.screenPermissionDenied
    case .microphonePermissionDenied: return L10n.Recording.microphonePermissionDenied
    case .cameraPermissionDenied: return L10n.Camera.recordingMessage
    case .noDisplayFound: return L10n.Recording.noDisplayFound
    case .setupFailed(let msg): return L10n.Recording.setupFailed(msg)
    case .writeFailed(let msg): return L10n.Recording.writeFailed(msg)
    case .cancelled: return L10n.Recording.cancelled
    case .alreadyActive: return L10n.RecordingToolbar.recordingInProgress
    }
  }
}

// MARK: - Screen Recording Manager

@MainActor
final class ScreenRecordingManager: NSObject, ObservableObject {

  static let shared = ScreenRecordingManager()

  // MARK: - Published State

  @Published private(set) var state: RecordingState = .idle
  @Published private(set) var elapsedSeconds: Int = 0
  @Published private(set) var error: RecordingError?
  let lifecycle = PassthroughSubject<RecordingLifecycleEvent, Never>()

  var formattedDuration: String {
    let mins = elapsedSeconds / 60
    let secs = elapsedSeconds % 60
    return String(format: "%02d:%02d", mins, secs)
  }

  var isRecording: Bool { state == .recording }
  var isPaused: Bool { state == .paused }
  var isActive: Bool { state != .idle }

  #if DEBUG
  /// Test-only hook: drive `state` without a real capture session so tests can
  /// exercise the real `$state` observation path (KeyboardShortcutManager session
  /// gating re-registers session shortcuts from this publisher).
  func setStateForTesting(_ newState: RecordingState) {
    state = newState
  }
  #endif

  // MARK: - Recording Components

  private var stream: SCStream?
  private let session = RecordingSession()  // Thread-safe session for frame writing
  private var microphoneCapturer: MicrophoneAudioCapturer?

  /// Live 0...1 audio level derived read-only from capture buffers; drives the
  /// recording status-bar waveform. Observed directly by the status bar UI.
  let audioLevelMeter = RecordingAudioLevelMeter()

  // MARK: - Timing

  private var timer: Timer?
  private var startTime: Date?
  private var pausedDuration: TimeInterval = 0
  private var pauseStartTime: Date?
  /// Host time the current pause began, for ending the video there if recording stops while paused.
  private var pauseStartHostTime: CMTime?

  // MARK: - Configuration

  private var recordingRect: CGRect = .zero
  private var videoFormat: VideoFormat = .mov
  private var videoQuality: VideoQuality = .high
  private var videoCodec: RecordingVideoCodec = .auto
  private var fastStart: Bool = true
  private var inputSourceMode: RecordingInputSourceMode = .hardware
  private var fps: Int = 30
  private var captureSystemAudio: Bool = true
  private var captureMicrophone: Bool = false
  private var microphoneDeviceID: String?
  private var showCursorInRecording: Bool = true
  private var excludeOwnApplicationFromCapture: Bool = true
  private var excludeDesktopIconsFromCapture: Bool = false
  private var excludeDesktopWidgetsFromCapture: Bool = false
  private var captureWindowTarget: WindowCaptureTarget?
  /// Agent recordings keep the capture on the window when it moves or resizes.
  private var followsCaptureWindow = false
  /// Agent recordings include the window's app, so its menus, dropdowns, and sheets show up.
  private var includesCaptureWindowApplication = false
  private var windowFollowTimer: Timer?
  private var windowFollowFrame: CGRect?
  private var windowFollowUpdating = false
  private var activeStreamConfiguration: SCStreamConfiguration?
  private var activeCaptureDisplay: SCDisplay?
  private var activeCaptureScale: CGFloat = 2
  private var excludedWindowIDs = Set<CGWindowID>()
  private var exceptedWindowIDs = Set<CGWindowID>()
  private var outputURL: URL?
  private var finalOutputURL: URL?
  private var recordingProcessingDirectory: URL?
  private var shouldPreserveProcessingOutputOnCleanup = false
  private var mouseTracker: RecordingMouseTracker?
  private var exportDirectoryAccess: SandboxFileAccessManager.ScopedAccess?
  private var registeredOutputTypes: Set<SCStreamOutputType> = []
  private var hasReceivedFirstFrame = false
  private var firstFrameWaiters: [UUID: CheckedContinuation<Bool, Never>] = [:]

  /// Current active recording capture bounds in AppKit global screen coordinates.
  var activeRecordingRect: CGRect { recordingRect }

  /// Current active recording input source mode.
  var currentInputSourceMode: RecordingInputSourceMode { inputSourceMode }

  private struct CaptureGeometry {
    let sourceRect: CGRect
    let globalCaptureRect: CGRect
    let outputWidth: Int
    let outputHeight: Int
  }

  // Dedicated queues to avoid audio starvation behind video processing work.
  private let videoProcessingQueue = DispatchQueue(
    label: "com.ryancardin.cinderdeck.recording.video",
    qos: .userInitiated
  )
  private let audioProcessingQueue = DispatchQueue(
    label: "com.ryancardin.cinderdeck.recording.audio",
    qos: .userInteractive
  )

  private struct RecordingAudioNormalizationResult {
    let outputURL: URL?
    let audioSourceURL: URL?
  }

  private override init() {
    super.init()
  }

  // MARK: - Public API

  /// Prepare recording with specified parameters
  func prepareRecording(
    rect: CGRect,
    windowTarget: WindowCaptureTarget? = nil,
    format: VideoFormat = .mov,
    quality: VideoQuality = .high,
    codec: RecordingVideoCodec = .auto,
    fps: Int = 30,
    captureSystemAudio: Bool = true,
    captureMicrophone: Bool = false,
    microphoneDeviceID: String? = nil,
    showCursor: Bool = true,
    saveDirectory: URL,
    processingDirectory: URL? = nil,
    fileName: String? = nil,
    excludeDesktopIcons: Bool = false,
    excludeDesktopWidgets: Bool = false,
    excludeOwnApplication: Bool = true,
    excludedWindowIDs: [CGWindowID] = [],
    initialExceptedWindowIDs: Set<CGWindowID> = [],
    context: CaptureContext = .empty,
    followsWindowTarget: Bool = false,
    includesWindowTargetApplication: Bool = false,
    fastStart: Bool = true,
    allowPermissionPrompt: Bool = true,
    prefetchedContent: SCShareableContent? = nil,
    inputSourceMode: RecordingInputSourceMode = .hardware,
    enableAudioMetering: Bool? = nil
  ) async throws {
    guard state == .idle, ReproRecordingController.shared.browserInfo == nil else {
      DiagnosticLogger.shared.log(.debug, .recording, "prepareRecording blocked: recorder busy", context: [
        "state": "\(state)"
      ])
      throw RecordingError.alreadyActive
    }
    state = .preparing
    error = nil
    session.sessionStarted = false
    hasReceivedFirstFrame = false
    resolveFirstFrameWaiters(with: false)

    DiagnosticLogger.shared.log(.info, .recording, "Recording prepare started", context: [
      "rect": "\(Int(rect.width))x\(Int(rect.height))",
      "origin": "\(Int(rect.origin.x)),\(Int(rect.origin.y))",
      "windowTarget": windowTarget.map { "\($0.windowID)" } ?? "none",
      "format": format.rawValue,
      "quality": quality.rawValue,
      "codec": codec.rawValue,
      "fps": "\(fps)",
      "fastStart": "\(fastStart)",
      "inputSourceMode": inputSourceMode.rawValue,
      "systemAudio": "\(captureSystemAudio)",
      "microphone": "\(captureMicrophone)",
      "microphoneDevice": microphoneDeviceID ?? RecordingMicrophoneDevice.systemDefaultID,
      "showCursor": "\(showCursor)",
      "excludeOwnApp": "\(excludeOwnApplication)",
      "excludeDesktopIcons": "\(excludeDesktopIcons)",
      "excludeDesktopWidgets": "\(excludeDesktopWidgets)",
      "excludedWindows": "\(excludedWindowIDs.count)",
      "initialExceptedWindows": "\(initialExceptedWindowIDs.count)",
      "saveDirectory": saveDirectory.lastPathComponent,
      "processingDirectory": processingDirectory?.lastPathComponent ?? "same-as-final",
    ])

    self.videoFormat = format
    self.videoQuality = quality
    self.videoCodec = codec
    self.fastStart = fastStart
    self.inputSourceMode = inputSourceMode
    self.fps = fps
    self.captureSystemAudio = captureSystemAudio
    self.captureMicrophone = captureMicrophone
    self.microphoneDeviceID = microphoneDeviceID
    self.showCursorInRecording = showCursor
    self.excludeOwnApplicationFromCapture = excludeOwnApplication
    self.excludeDesktopIconsFromCapture = excludeDesktopIcons
    self.excludeDesktopWidgetsFromCapture = excludeDesktopWidgets
    self.captureWindowTarget = windowTarget
    self.followsCaptureWindow = followsWindowTarget && windowTarget != nil
    self.includesCaptureWindowApplication = includesWindowTargetApplication && windowTarget != nil
    self.excludedWindowIDs = Set(excludedWindowIDs)
    self.exceptedWindowIDs = initialExceptedWindowIDs

    audioLevelMeter.setActive(enableAudioMetering ?? captureMicrophone)

    let captureManager = ScreenCaptureManager.shared
    await captureManager.checkPermission(allowPrompt: allowPermissionPrompt)

    if allowPermissionPrompt, case .notGranted = captureManager.permissionStatus {
      _ = await captureManager.requestPermission()
    }

    switch captureManager.permissionStatus {
    case .notGranted:
      DiagnosticLogger.shared.log(.warning, .recording, "Recording permission denied")
      state = .idle
      self.error = .permissionDenied
      throw RecordingError.permissionDenied
    case .grantedButUnavailableDueToAppIdentity(let reason):
      DiagnosticLogger.shared.log(.warning, .recording, "Recording permission unavailable for app identity", context: [
        "reason": reason
      ])
      state = .idle
      self.error = .setupFailed(reason)
      throw RecordingError.setupFailed(reason)
    case .granted:
      break
    }

    // Permission is available; reuse prefetched shareable content when provided.
    let content: SCShareableContent
    do {
      if let prefetchedContent {
        content = prefetchedContent
      } else {
        content = try await loadShareableContentForCurrentFilters()
      }
    } catch {
      DiagnosticLogger.shared.logError(.recording, error, "Failed to load shareable content for recording")
      state = .idle
      let message = L10n.Recording.shareableContentLoadFailed(error.localizedDescription)
      self.error = .setupFailed(message)
      throw RecordingError.setupFailed(message)
    }

    let requestedRect = windowTarget?.frame ?? rect

    // Find the display containing the rect using NSScreen (same coordinate system as input rect)
    // Then get the matching SCDisplay by displayID.
    // When the rect spans multiple displays (e.g. at display boundaries), pick the screen with
    // the largest intersection area so the most-overlapping display wins.
    var targetScreen: NSScreen?
    var bestOverlap: CGFloat = 0
    for screen in NSScreen.screens {
      let intersection = screen.frame.intersection(requestedRect)
      if !intersection.isNull {
        let overlap = intersection.width * intersection.height
        if overlap > bestOverlap {
          bestOverlap = overlap
          targetScreen = screen
        }
      }
    }

    // Get the display ID from NSScreen
    let targetDisplayID: CGDirectDisplayID
    if let screen = targetScreen,
       let displayID = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID {
      targetDisplayID = displayID
    } else {
      targetDisplayID = CGMainDisplayID()
    }

    DiagnosticLogger.shared.log(.debug, .recording, "Recording display resolved", context: [
      "targetDisplayID": "\(targetDisplayID)",
      "bestOverlap": String(format: "%.0f", bestOverlap),
      "screenCount": "\(NSScreen.screens.count)",
      "requestedRect": "\(Int(requestedRect.origin.x)),\(Int(requestedRect.origin.y)) \(Int(requestedRect.width))x\(Int(requestedRect.height))",
      "usedFallback": "\(targetScreen == nil)",
    ])

    // Find matching SCDisplay
    guard let display = content.displays.first(where: { $0.displayID == Int(targetDisplayID) })
            ?? content.displays.first
    else {
      DiagnosticLogger.shared.log(.error, .recording, "Recording display resolution failed", context: [
        "targetDisplayID": "\(targetDisplayID)",
        "availableDisplays": "\(content.displays.count)",
        "screens": "\(NSScreen.screens.count)",
      ])
      state = .idle
      self.error = .noDisplayFound
      throw RecordingError.noDisplayFound
    }

    // Get scale factor for Retina from the matching NSScreen
    let scaleFactor: CGFloat
    if let screen = targetScreen {
      scaleFactor = screen.backingScaleFactor
    } else if let screen = NSScreen.screens.first(where: {
      Int($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID ?? 0)
        == display.displayID
    }) {
      scaleFactor = screen.backingScaleFactor
    } else {
      scaleFactor = 2.0
    }

    let captureGeometry: CaptureGeometry
    do {
      captureGeometry = try resolveCaptureGeometry(
        display: display,
        rect: requestedRect,
        scaleFactor: scaleFactor
      )
    } catch {
      DiagnosticLogger.shared.logError(.recording, error, "Recording geometry resolution failed", context: [
        "displayID": "\(display.displayID)",
        "scaleFactor": String(format: "%.2f", scaleFactor),
        "requestedRect": "\(Int(requestedRect.width))x\(Int(requestedRect.height))",
      ])
      cleanup()
      throw error
    }
    self.recordingRect = captureGeometry.globalCaptureRect
    self.activeCaptureDisplay = display
    self.activeCaptureScale = scaleFactor
    DiagnosticLogger.shared.log(.debug, .recording, "Recording geometry resolved", context: [
      "displayID": "\(display.displayID)",
      "sourceRect": String(
        format: "%.2f,%.2f %.2fx%.2f",
        captureGeometry.sourceRect.origin.x,
        captureGeometry.sourceRect.origin.y,
        captureGeometry.sourceRect.size.width,
        captureGeometry.sourceRect.size.height
      ),
      "outputSize": "\(captureGeometry.outputWidth)x\(captureGeometry.outputHeight)",
    ])

    // Generate output URL using user-configurable template (with legacy fallback).
    let resolvedFileName = CaptureOutputNaming.resolveBaseName(
      customName: fileName,
      kind: .recording,
      context: context
    )
    exportDirectoryAccess?.stop()
    let directoryAccess = SandboxFileAccessManager.shared.beginAccessingURL(saveDirectory)
    exportDirectoryAccess = directoryAccess

    let scopedSaveDirectory = directoryAccess.url
    let writerDirectory = processingDirectory ?? scopedSaveDirectory
    recordingProcessingDirectory = processingDirectory

    do {
      try FileManager.default.createDirectory(at: scopedSaveDirectory, withIntermediateDirectories: true)
      try FileManager.default.createDirectory(at: writerDirectory, withIntermediateDirectories: true)
    } catch {
      DiagnosticLogger.shared.logError(.recording, error, "Failed to create recording save directory")
      cleanupRecordingProcessingDirectoryIfNeeded()
      exportDirectoryAccess?.stop()
      exportDirectoryAccess = nil
      state = .idle
      self.error = .writeFailed(error.localizedDescription)
      throw RecordingError.writeFailed(error.localizedDescription)
    }

    finalOutputURL = CaptureOutputNaming.makeUniqueFileURL(
      in: scopedSaveDirectory,
      baseName: resolvedFileName,
      fileExtension: format.fileExtension
    )
    if let finalOutputURL {
      do {
        try FileManager.default.createDirectory(
          at: finalOutputURL.deletingLastPathComponent(),
          withIntermediateDirectories: true
        )
      } catch {
        DiagnosticLogger.shared.logError(.recording, error, "Failed to create recording output subdirectory")
        cleanupRecordingProcessingDirectoryIfNeeded()
        exportDirectoryAccess?.stop()
        exportDirectoryAccess = nil
        state = .idle
        self.error = .writeFailed(error.localizedDescription)
        throw RecordingError.writeFailed(error.localizedDescription)
      }
    }
    let writerBaseName = finalOutputURL?.deletingPathExtension().lastPathComponent ?? resolvedFileName
    outputURL = CaptureOutputNaming.makeUniqueFileURL(
      in: writerDirectory,
      baseName: writerBaseName,
      fileExtension: format.fileExtension
    )
    DiagnosticLogger.shared.log(.debug, .recording, "Recording output file prepared", context: [
      "file": finalOutputURL?.lastPathComponent ?? "nil",
      "writerFile": outputURL?.lastPathComponent ?? "nil",
      "processingDirectory": writerDirectory.lastPathComponent,
    ])

    do {
      // Setup AVAssetWriter
      try setupAssetWriter(
        width: captureGeometry.outputWidth,
        height: captureGeometry.outputHeight,
        captureSystemAudio: captureSystemAudio,
        captureMicrophone: captureMicrophone
      )

      try await setupStream(
        display: display,
        captureGeometry: captureGeometry,
        captureSystemAudio: captureSystemAudio,
        captureMicrophone: captureMicrophone,
        content: content
      )

      // Setup independent microphone capture if requested
      if captureMicrophone {
        let capturer = MicrophoneAudioCapturer(preferredDeviceID: microphoneDeviceID)
        capturer.delegate = self
        microphoneCapturer = capturer
      }

      mouseTracker = RecordingMouseTracker(
        recordingRect: captureGeometry.globalCaptureRect,
        fps: fps,
        inputSourceMode: inputSourceMode
      )
      DiagnosticLogger.shared.log(.info, .recording, "Recording prepare completed", context: [
        "file": outputURL?.lastPathComponent ?? "nil",
        "outputSize": "\(captureGeometry.outputWidth)x\(captureGeometry.outputHeight)",
      ])
    } catch {
      DiagnosticLogger.shared.logError(.recording, error, "Recording preparation failed", context: [
        "stage": "writer-or-stream"
      ])
      cleanup()
      throw error
    }
  }

  /// Start the recording
  func startRecording() async throws {
    guard state == .preparing else {
      DiagnosticLogger.shared.log(.debug, .recording, "startRecording blocked: recorder not prepared", context: [
        "state": "\(state)"
      ])
      throw RecordingError.alreadyActive
    }

    DiagnosticLogger.shared.log(.debug, .recording, "Recording writer start requested")
    session.assetWriter?.startWriting()

    // Validate writer status
    guard session.assetWriter?.status == .writing else {
      let errorMsg = session.assetWriter?.error?.localizedDescription ?? L10n.Recording.failedToStartWriting
      if let writerError = session.assetWriter?.error {
        DiagnosticLogger.shared.logError(.recording, writerError, "Recording writer failed to start")
      } else {
        DiagnosticLogger.shared.log(.error, .recording, "Recording writer failed to start", context: [
          "writerStatus": "\(session.assetWriter?.status.rawValue ?? -1)"
        ])
      }
      state = .idle
      self.error = .setupFailed(errorMsg)
      throw RecordingError.setupFailed(errorMsg)
    }

    // Session will start lazily when first sample buffer arrives
    // This ensures timestamp synchronization with SCStream

    session.isCapturing = true
    session.setOnFirstVideoFrame { [weak self, session] in
      // The video starts at the frame's capture time, slightly before this callback runs.
      let now = CMClockGetTime(CMClockGetHostTimeClock())
      let lag = session.firstVideoTimestamp.map { CMTimeSubtract(now, $0).seconds } ?? 0
      let firstFrameAt = Date().addingTimeInterval(-(lag.isFinite ? min(max(lag, 0), 1) : 0))
      let anchorHostTime = session.firstVideoHostTime ?? now.seconds
      Task { @MainActor [weak self] in
        guard let self, self.state == .recording || self.state == .paused else { return }
        self.mouseTracker?.start(anchorHostTime: anchorHostTime)
        self.hasReceivedFirstFrame = true
        self.resolveFirstFrameWaiters(with: true)
        self.lifecycle.send(.firstFrame(firstFrameAt))
      }
    }

    do {
      try await stream?.startCapture()
    } catch {
      DiagnosticLogger.shared.logError(.recording, error, "Failed to start stream capture")
      session.isCapturing = false
      session.setOnFirstVideoFrame(nil)
      self.error = .setupFailed(error.localizedDescription)
      if let activeStream = stream {
        await teardownStream(activeStream)
      }
      session.cancelWriting()
      cleanup()
      throw RecordingError.setupFailed(error.localizedDescription)
    }

    // Start independent microphone capture
    microphoneCapturer?.start()

    state = .recording
    startFollowingCaptureWindow()
    DiagnosticLogger.shared.log(.info, .recording, "Recording started", context: [
      "rect": "\(Int(recordingRect.width))x\(Int(recordingRect.height))",
      "fps": "\(fps)",
      "format": videoFormat.rawValue,
      "systemAudio": "\(captureSystemAudio)",
      "microphone": "\(captureMicrophone)",
      "microphoneDevice": microphoneDeviceID ?? RecordingMicrophoneDevice.systemDefaultID,
    ])
    self.startTime = Date()
    elapsedSeconds = 0
    pausedDuration = 0
    startTimer()
    lifecycle.send(.started(startTime ?? Date()))
  }

  /// Waits until video frame 0 has been received by `RecordingSession`, returning `true`
  /// immediately if already received, or `false` on stop, cancel, error, or timeout.
  func waitForFirstFrame(timeout: TimeInterval = 5.0) async -> Bool {
    if hasReceivedFirstFrame {
      return true
    }
    guard state == .recording || state == .paused || state == .preparing, timeout > 0 else {
      return false
    }

    let token = UUID()
    return await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        if hasReceivedFirstFrame {
          continuation.resume(returning: true)
          return
        }
        guard state == .recording || state == .paused || state == .preparing else {
          continuation.resume(returning: false)
          return
        }
        firstFrameWaiters[token] = continuation
        let clampedTimeout = min(max(timeout, 0.01), 60.0)
        Task { @MainActor [weak self] in
          try? await Task.sleep(nanoseconds: UInt64(clampedTimeout * 1_000_000_000))
          guard let self, let pending = self.firstFrameWaiters.removeValue(forKey: token) else { return }
          pending.resume(returning: self.hasReceivedFirstFrame)
        }
      }
    } onCancel: {
      Task { @MainActor [weak self] in
        guard let self, let pending = self.firstFrameWaiters.removeValue(forKey: token) else { return }
        pending.resume(returning: false)
      }
    }
  }

  private func resolveFirstFrameWaiters(with value: Bool) {
    guard !firstFrameWaiters.isEmpty else { return }
    let waiters = firstFrameWaiters
    firstFrameWaiters.removeAll()
    for continuation in waiters.values {
      continuation.resume(returning: value)
    }
  }

  // MARK: - Telemetry Injection

  func injectSyntheticPointer(
    screenPoint: CGPoint? = nil,
    normalizedPoint: CGPoint? = nil,
    isInside: Bool = true
  ) {
    guard state == .recording else { return }
    mouseTracker?.injectSyntheticPointer(
      screenPoint: screenPoint,
      normalizedPoint: normalizedPoint,
      isInside: isInside
    )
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
    guard state == .recording else { return }
    mouseTracker?.injectSyntheticClick(
      screenPoint: screenPoint,
      normalizedPoint: normalizedPoint,
      button: button,
      clickCount: clickCount,
      label: label,
      targetScreenRect: targetScreenRect,
      targetNormalizedRect: targetNormalizedRect
    )
  }

  func injectSyntheticKeystroke(
    display: String,
    key: String? = nil,
    modifiers: [String]? = nil
  ) {
    guard state == .recording else { return }
    mouseTracker?.injectSyntheticKeystroke(
      display: display,
      key: key,
      modifiers: modifiers
    )
  }

  func injectSyntheticFocusTarget(
    screenRect: CGRect? = nil,
    normalizedRect: RecordedNormalizedRect? = nil,
    label: String? = nil,
    zoomLevel: Double? = nil
  ) {
    guard state == .recording else { return }
    mouseTracker?.injectSyntheticFocusTarget(
      screenRect: screenRect,
      normalizedRect: normalizedRect,
      label: label,
      zoomLevel: zoomLevel
    )
  }

  /// Forwards hardware click events during interactive recordings (ignored in `.synthetic` mode).
  func recordHardwareClick(screenPoint: CGPoint, button: String = "left", clickCount: Int = 1) {
    guard state == .recording else { return }
    mouseTracker?.recordHardwareClick(screenPoint: screenPoint, button: button, clickCount: clickCount)
  }

  /// Forwards hardware keystroke events during interactive recordings (ignored in `.synthetic` mode).
  func recordHardwareKeystroke(display: String, key: String?, modifiers: [String]?) {
    guard state == .recording else { return }
    mouseTracker?.recordHardwareKeystroke(display: display, key: key, modifiers: modifiers)
  }

  /// Pause the recording
  func pauseRecording() {
    guard state == .recording else {
      DiagnosticLogger.shared.log(.debug, .recording, "pauseRecording ignored", context: ["state": "\(state)"])
      return
    }
    session.isCapturing = false
    mouseTracker?.pause()
    audioLevelMeter.freeze()
    pauseStartTime = Date()
    pauseStartHostTime = CMClockGetTime(CMClockGetHostTimeClock())
    state = .paused
    lifecycle.send(.paused(pauseStartTime ?? Date()))
    DiagnosticLogger.shared.log(.info, .recording, "Recording paused")
  }

  /// Resume the recording
  func resumeRecording() {
    guard state == .paused, let pauseStart = pauseStartTime else {
      DiagnosticLogger.shared.log(.debug, .recording, "resumeRecording ignored", context: ["state": "\(state)"])
      return
    }
    pausedDuration += Date().timeIntervalSince(pauseStart)
    pauseStartTime = nil
    pauseStartHostTime = nil

    // Set accumulated pause offset in CoreMedia time before resuming capture
    let offset = CMTime(seconds: pausedDuration, preferredTimescale: 1_000_000)
    session.setAccumulatedPauseOffset(offset)

    session.isCapturing = true
    mouseTracker?.resume()
    audioLevelMeter.unfreeze()
    state = .recording
    lifecycle.send(.resumed(Date()))
    DiagnosticLogger.shared.log(.info, .recording, "Recording resumed", context: [
      "pauseOffsetSeconds": String(format: "%.3f", pausedDuration)
    ])
  }

  /// Toggle pause/resume
  func togglePause() {
    if state == .recording {
      pauseRecording()
    } else if state == .paused {
      resumeRecording()
    }
  }

  func addRuntimeExcludedWindow(windowID: CGWindowID) async {
    guard state != .idle else {
      DiagnosticLogger.shared.log(.debug, .recording, "Runtime window exclusion ignored: recorder idle", context: [
        "windowID": "\(windowID)"
      ])
      return
    }
    guard excludedWindowIDs.insert(windowID).inserted else {
      DiagnosticLogger.shared.log(.debug, .recording, "Runtime window exclusion already present", context: [
        "windowID": "\(windowID)"
      ])
      return
    }
    guard let activeStream = stream else {
      DiagnosticLogger.shared.log(.warning, .recording, "Runtime window exclusion skipped: no active stream", context: [
        "windowID": "\(windowID)",
        "state": "\(state)",
      ])
      return
    }
    DiagnosticLogger.shared.log(.debug, .recording, "Runtime window exclusion added", context: [
      "windowID": "\(windowID)",
      "excludedWindows": "\(excludedWindowIDs.count)",
    ])
    await updateContentFilter(for: activeStream)
  }

  func removeRuntimeExcludedWindow(windowID: CGWindowID) async {
    guard state != .idle else {
      DiagnosticLogger.shared.log(.debug, .recording, "Runtime window exclusion removal ignored: recorder idle", context: [
        "windowID": "\(windowID)"
      ])
      return
    }
    guard excludedWindowIDs.remove(windowID) != nil else {
      DiagnosticLogger.shared.log(.debug, .recording, "Runtime window exclusion removal skipped: unknown window", context: [
        "windowID": "\(windowID)"
      ])
      return
    }
    guard let activeStream = stream else {
      DiagnosticLogger.shared.log(.warning, .recording, "Runtime window exclusion removal skipped: no active stream", context: [
        "windowID": "\(windowID)",
        "state": "\(state)",
      ])
      return
    }
    DiagnosticLogger.shared.log(.debug, .recording, "Runtime window exclusion removed", context: [
      "windowID": "\(windowID)",
      "excludedWindows": "\(excludedWindowIDs.count)",
    ])
    await updateContentFilter(for: activeStream)
  }

  /// Stop the recording and save the file
  func stopRecording() async -> URL? {
    guard state == .recording || state == .paused else {
      DiagnosticLogger.shared.log(.debug, .recording, "stopRecording ignored", context: ["state": "\(state)"])
      return nil
    }
    DiagnosticLogger.shared.log(.info, .recording, "Recording stop requested", context: [
      "state": "\(state)",
      "elapsedSeconds": "\(elapsedSeconds)",
      "outputFile": outputURL?.lastPathComponent ?? "nil",
    ])

    session.isCapturing = false
    session.setOnFirstVideoFrame(nil)
    resolveFirstFrameWaiters(with: false)
    // The video ends now, or where it was paused, even if the screen stopped changing earlier.
    let videoEnd = state == .paused ? pauseStartHostTime : CMClockGetTime(CMClockGetHostTimeClock())
    let recordedSeconds = startTime.map { max(0, (pauseStartTime ?? Date()).timeIntervalSince($0) - pausedDuration) }

    state = .stopping
    lifecycle.send(.stopping(Date()))

    timer?.invalidate()
    timer = nil

    if let activeStream = stream {
      await teardownStream(activeStream)
    }

    microphoneCapturer?.stop()

    session.finishInputs()

    await session.finishWriting(endingAt: videoEnd, maximumDuration: recordedSeconds)

    let videoWriteStats = session.videoWriteStats()

    let mouseSamples = mouseTracker?.stop() ?? []
    let clickEvents = mouseTracker?.clickEvents ?? []
    let keystrokeEvents = mouseTracker?.keystrokeEvents ?? []
    let focusEvents = mouseTracker?.focusEvents ?? []
    let recordedInputMode = inputSourceMode
    let writerURL = outputURL
    await logRecordingFrameDiagnostics(outputURL: writerURL, stats: videoWriteStats)
    let audioNormalization = await normalizeRecordingAudioForCompatibilityIfNeeded(writerURL: writerURL)
    let editorAudioSourceURL = storeRecordingAudioSourceIfNeeded(audioNormalization.audioSourceURL)
    let url = finalizeRecordingOutput(writerURL: audioNormalization.outputURL)
    outputURL = url
    if let url = url {
      let audioSourceTrackRoles = editorAudioSourceURL == nil ? [] : RecordingAudioSourceTrackRole.roles(
        capturesSystemAudio: captureSystemAudio,
        capturesMicrophone: captureMicrophone
      )
      let audioSourceTracks = await recordingAudioSourceTracks(
        for: editorAudioSourceURL,
        roles: audioSourceTrackRoles
      )
      let hasRichTelemetry =
        !clickEvents.isEmpty
        || !keystrokeEvents.isEmpty
        || !focusEvents.isEmpty
        || (recordedInputMode != .hardware && !mouseSamples.isEmpty)
      if mouseSamples.count >= 2 || editorAudioSourceURL != nil || hasRichTelemetry {
        do {
          let metadata = RecordingMetadata(
            coordinateSpace: .topLeftNormalized,
            captureSize: recordingRect.size,
            samplesPerSecond: mouseTracker?.samplesPerSecond ?? fps,
            mouseSamples: mouseSamples,
            audioSourceURL: editorAudioSourceURL,
            audioSourceTrackRoles: audioSourceTrackRoles,
            audioSourceTracks: audioSourceTracks,
            clickEvents: clickEvents.isEmpty ? nil : clickEvents,
            keystrokeEvents: keystrokeEvents.isEmpty ? nil : keystrokeEvents,
            focusEvents: focusEvents.isEmpty ? nil : focusEvents,
            inputSourceMode: recordedInputMode
          )
          try await RecordingMetadataStore.saveAsync(metadata, for: url)
          DiagnosticLogger.shared.log(.info, .recording, "Recording metadata saved", context: [
            "file": url.lastPathComponent,
            "samples": "\(mouseSamples.count)",
            "clicks": "\(clickEvents.count)",
            "keystrokes": "\(keystrokeEvents.count)",
            "focusTargets": "\(focusEvents.count)",
            "inputSourceMode": recordedInputMode.rawValue,
            "hasEditorAudioSource": editorAudioSourceURL == nil ? "false" : "true",
            "editorAudioSourceRoles": audioSourceTrackRoles.map(\.rawValue).joined(separator: ","),
            "editorAudioSourceTrackIDs": audioSourceTracks.map { "\($0.trackID):\($0.role.rawValue)" }.joined(separator: ","),
          ])
        } catch {
          DiagnosticLogger.shared.logError(.recording, error, "Failed to save recording metadata")
          deleteStoredRecordingAudioSourceIfUnused(editorAudioSourceURL)
        }
      } else {
        DiagnosticLogger.shared.log(.debug, .recording, "Recording metadata skipped", context: [
          "samples": "\(mouseSamples.count)"
        ])
      }
      if let diagnostics = mouseTracker?.diagnostics {
        DiagnosticLogger.shared.log(.info, .recording, "Mouse tracking diagnostics", context: [
          "samples": "\(diagnostics.sampleCount)",
          "durationSeconds": String(format: "%.3f", diagnostics.duration),
          "effectiveSamplesPerSecond": String(format: "%.2f", diagnostics.effectiveSamplesPerSecond),
          "averageIntervalMs": String(format: "%.2f", diagnostics.averageIntervalMs),
          "p95IntervalMs": String(format: "%.2f", diagnostics.p95IntervalMs),
        ])
      }
      DiagnosticLogger.shared.log(.info, .recording, "Recording stopped: \(url.lastPathComponent) (\(elapsedSeconds)s)")
    } else {
      deleteStoredRecordingAudioSourceIfUnused(editorAudioSourceURL)
      DiagnosticLogger.shared.log(.error, .recording, "Recording stopped without output URL")
    }

    // Reset state
    cleanup()

    lifecycle.send(url.map { .finished($0) } ?? .noVideo)
    return url
  }

  /// Cancel the recording without saving
  func cancelRecording() async {
    guard state != .idle else {
      DiagnosticLogger.shared.log(.debug, .recording, "cancelRecording ignored: recorder idle")
      return
    }
    lifecycle.send(.cancelled)
    DiagnosticLogger.shared.log(.info, .recording, "Recording cancel requested", context: [
      "state": "\(state)",
      "outputFile": outputURL?.lastPathComponent ?? "nil",
    ])

    timer?.invalidate()
    timer = nil

    if let activeStream = stream {
      await teardownStream(activeStream)
    }

    microphoneCapturer?.stop()
    session.setOnFirstVideoFrame(nil)
    session.cancelWriting()
    mouseTracker?.reset()
    DiagnosticLogger.shared.log(.info, .recording, "Recording cancelled")
    if let url = outputURL {
      guard FileManager.default.fileExists(atPath: url.path) else {
        DiagnosticLogger.shared.log(.debug, .recording, "Cancelled recording output was not created", context: [
          "file": url.lastPathComponent
        ])
        cleanup()
        return
      }
      do {
        try FileManager.default.removeItem(at: url)
        DiagnosticLogger.shared.log(.debug, .recording, "Cancelled recording output removed", context: [
          "file": url.lastPathComponent
        ])
      } catch {
        DiagnosticLogger.shared.logError(.recording, error, "Failed to remove cancelled recording output", context: [
          "file": url.lastPathComponent
        ])
      }
    }

    cleanup()
  }

  // MARK: - Private Methods

  private func normalizeRecordingAudioForCompatibilityIfNeeded(
    writerURL: URL?
  ) async -> RecordingAudioNormalizationResult {
    guard let writerURL else {
      return RecordingAudioNormalizationResult(outputURL: nil, audioSourceURL: nil)
    }

    do {
      let result = try await RecordingAudioCompatibilityExporter.normalizeIfNeeded(
        at: writerURL,
        fileType: videoFormat.fileType,
        appliesMixdownHeadroom: true,
        fastStart: fastStart
      )
      if result.didNormalize {
        DiagnosticLogger.shared.log(.info, .recording, "Recording audio normalized for compatibility", context: [
          "file": writerURL.lastPathComponent,
          "sourceAudioTracks": "\(result.audioTrackCount)",
          "outputAudioTracks": "1",
          "audioCodec": "aac-lc",
          "sampleRate": "\(RecordingAudioEncodingSettings.sampleRate)",
          "channels": "\(RecordingAudioEncodingSettings.channelCount)",
          "mixdownInputVolume": String(
            format: "%.3f",
            RecordingAudioCompatibilityExporter.mixdownInputVolume(audioTrackCount: result.audioTrackCount)
          ),
          "editorAudioSource": result.audioSourceURL?.lastPathComponent ?? "nil",
        ])
      } else {
        DiagnosticLogger.shared.log(.debug, .recording, "Recording audio normalization skipped", context: [
          "file": writerURL.lastPathComponent,
          "audioTracks": "\(result.audioTrackCount)",
        ])
      }
      return RecordingAudioNormalizationResult(
        outputURL: result.outputURL,
        audioSourceURL: result.audioSourceURL
      )
    } catch {
      DiagnosticLogger.shared.log(.warning, .recording, "Recording audio normalization failed; preserving original file", context: [
        "file": writerURL.lastPathComponent,
        "error": error.localizedDescription,
      ])
      return RecordingAudioNormalizationResult(outputURL: writerURL, audioSourceURL: nil)
    }
  }

  private func storeRecordingAudioSourceIfNeeded(_ sourceURL: URL?) -> URL? {
    guard let sourceURL else { return nil }
    defer {
      try? FileManager.default.removeItem(at: sourceURL)
    }

    do {
      let storedURL = try RecordingMetadataStore.storeAudioSource(from: sourceURL)
      DiagnosticLogger.shared.log(.info, .recording, "Stored editor audio source", context: [
        "file": storedURL.lastPathComponent
      ])
      return storedURL
    } catch {
      DiagnosticLogger.shared.log(.warning, .recording, "Failed to store editor audio source", context: [
        "file": sourceURL.lastPathComponent,
        "error": error.localizedDescription,
      ])
      return nil
    }
  }

  private func deleteStoredRecordingAudioSourceIfUnused(_ sourceURL: URL?) {
    guard let sourceURL else { return }
    do {
      try FileManager.default.removeItem(at: sourceURL)
      DiagnosticLogger.shared.log(.debug, .recording, "Removed unused editor audio source", context: [
        "file": sourceURL.lastPathComponent
      ])
    } catch {
      DiagnosticLogger.shared.log(.warning, .recording, "Failed to remove unused editor audio source", context: [
        "file": sourceURL.lastPathComponent,
        "error": error.localizedDescription,
      ])
    }
  }

  private func recordingAudioSourceTracks(
    for sourceURL: URL?,
    roles: [RecordingAudioSourceTrackRole]
  ) async -> [RecordingAudioSourceTrack] {
    guard let sourceURL, !roles.isEmpty else { return [] }

    do {
      let asset = AVURLAsset(url: sourceURL)
      let audioTracks = try await asset.loadTracks(withMediaType: .audio)
        .sorted { $0.trackID < $1.trackID }
      guard audioTracks.count == roles.count else {
        DiagnosticLogger.shared.log(.warning, .recording, "Editor audio source role count mismatch", context: [
          "file": sourceURL.lastPathComponent,
          "audioTracks": "\(audioTracks.count)",
          "roles": "\(roles.count)",
        ])
        return []
      }

      return zip(audioTracks, roles).map { track, role in
        RecordingAudioSourceTrack(trackID: Int(track.trackID), role: role)
      }
    } catch {
      DiagnosticLogger.shared.log(.warning, .recording, "Failed to inspect editor audio source tracks", context: [
        "file": sourceURL.lastPathComponent,
        "error": error.localizedDescription,
      ])
      return []
    }
  }

  private func finalizeRecordingOutput(writerURL: URL?) -> URL? {
    guard let writerURL else { return nil }

    guard FileManager.default.fileExists(atPath: writerURL.path) else {
      DiagnosticLogger.shared.log(
        .error,
        .recording,
        "Recording writer output missing before final move",
        context: ["file": writerURL.lastPathComponent]
      )
      cleanupRecordingProcessingDirectoryIfNeeded()
      return nil
    }

    guard let proposedFinalURL = finalOutputURL else {
      cleanupRecordingProcessingDirectoryIfNeeded()
      return writerURL
    }

    if sameFilePath(writerURL, proposedFinalURL) {
      cleanupRecordingProcessingDirectoryIfNeeded()
      return writerURL
    }

    do {
      let movedURL = try moveRecordingOutput(from: writerURL, to: proposedFinalURL)
      cleanupRecordingProcessingDirectoryIfNeeded()
      DiagnosticLogger.shared.log(.info, .recording, "Recording output moved to final directory", context: [
        "file": movedURL.lastPathComponent,
        "processingDirectory": writerURL.deletingLastPathComponent().lastPathComponent,
        "finalDirectory": movedURL.deletingLastPathComponent().lastPathComponent,
      ])
      return movedURL
    } catch {
      DiagnosticLogger.shared.logError(
        .recording,
        error,
        "Recording final move failed; attempting temp recovery",
        context: ["file": writerURL.lastPathComponent]
      )
    }

    let recoveredURL = TempCaptureManager.shared.makeRecoveredRecordingURL(for: writerURL)
    do {
      let movedURL = try moveRecordingOutput(from: writerURL, to: recoveredURL)
      cleanupRecordingProcessingDirectoryIfNeeded()
      DiagnosticLogger.shared.log(.info, .recording, "Recording output recovered to temp captures", context: [
        "file": movedURL.lastPathComponent
      ])
      return movedURL
    } catch {
      shouldPreserveProcessingOutputOnCleanup = true
      DiagnosticLogger.shared.logError(
        .recording,
        error,
        "Recording temp recovery failed; preserving writer output",
        context: ["file": writerURL.lastPathComponent]
      )
      return writerURL
    }
  }

  private func moveRecordingOutput(from sourceURL: URL, to proposedDestinationURL: URL) throws -> URL {
    let destinationURL = uniqueDestinationURL(for: proposedDestinationURL)
    try FileManager.default.createDirectory(
      at: destinationURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    try FileManager.default.moveItem(at: sourceURL, to: destinationURL)
    return destinationURL
  }

  private func uniqueDestinationURL(for proposedURL: URL) -> URL {
    guard FileManager.default.fileExists(atPath: proposedURL.path) else {
      return proposedURL
    }

    let directory = proposedURL.deletingLastPathComponent()
    let fileExtension = proposedURL.pathExtension
    let baseName = proposedURL.deletingPathExtension().lastPathComponent
    return CaptureOutputNaming.makeUniqueFileURL(
      in: directory,
      baseName: baseName,
      fileExtension: fileExtension
    )
  }

  private func cleanupRecordingProcessingDirectoryIfNeeded() {
    guard let directory = recordingProcessingDirectory else { return }
    defer {
      recordingProcessingDirectory = nil
      shouldPreserveProcessingOutputOnCleanup = false
    }

    if shouldPreserveProcessingOutputOnCleanup,
       let outputURL,
       isURL(outputURL, inside: directory),
       FileManager.default.fileExists(atPath: outputURL.path)
    {
      DiagnosticLogger.shared.log(
        .warning,
        .recording,
        "Recording processing directory preserved because final output still lives there",
        context: ["file": outputURL.lastPathComponent]
      )
      return
    }

    TempCaptureManager.shared.deleteRecordingProcessingDirectory(directory)
  }

  private func sameFilePath(_ lhs: URL, _ rhs: URL) -> Bool {
    lhs.standardizedFileURL.resolvingSymlinksInPath().path
      == rhs.standardizedFileURL.resolvingSymlinksInPath().path
  }

  private func isURL(_ url: URL, inside directory: URL) -> Bool {
    let directoryPath = directory.standardizedFileURL.resolvingSymlinksInPath().path
    let urlPath = url.standardizedFileURL.resolvingSymlinksInPath().path
    return urlPath.hasPrefix(directoryPath + "/")
  }

  private func setupAssetWriter(width: Int, height: Int, captureSystemAudio: Bool, captureMicrophone: Bool) throws {
    guard let url = outputURL else {
      DiagnosticLogger.shared.log(.error, .recording, "Asset writer setup failed: missing output URL")
      throw RecordingError.setupFailed(L10n.Recording.noOutputURL)
    }

    // Remove existing file if any
    if FileManager.default.fileExists(atPath: url.path) {
      do {
        try FileManager.default.removeItem(at: url)
      } catch {
        DiagnosticLogger.shared.logError(.recording, error, "Failed to remove existing recording output", context: [
          "file": url.lastPathComponent
        ])
      }
    }

    let writer = try AVAssetWriter(outputURL: url, fileType: videoFormat.fileType)
    writer.shouldOptimizeForNetworkUse = (videoFormat == .mp4) && fastStart
    session.assetWriter = writer
    session.configureExpectedVideoDimensions(width: width, height: height)

    var selectedCodec = preferredVideoCodec()
    var selectedBitrate = calculatedVideoBitrate(width: width, height: height, codec: selectedCodec)
    var videoSettings = makeVideoSettings(
      width: width,
      height: height,
      codec: selectedCodec,
      bitrate: selectedBitrate
    )

    var videoIn = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    // If HEVC cannot be added (unsupported path), fallback to H.264.
    if !writer.canAdd(videoIn), selectedCodec == .hevc {
      DiagnosticLogger.shared.log(.warning, .recording, "HEVC writer input unavailable; falling back to H.264", context: [
        "outputSize": "\(width)x\(height)",
        "format": videoFormat.rawValue,
      ])
      selectedCodec = .h264
      selectedBitrate = calculatedVideoBitrate(width: width, height: height, codec: selectedCodec)
      videoSettings = makeVideoSettings(
        width: width,
        height: height,
        codec: selectedCodec,
        bitrate: selectedBitrate
      )
      videoIn = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    }

    guard writer.canAdd(videoIn) else {
      DiagnosticLogger.shared.log(.error, .recording, "Cannot add recording video writer input", context: [
        "outputSize": "\(width)x\(height)",
        "format": videoFormat.rawValue,
      ])
      throw RecordingError.setupFailed(L10n.Recording.cannotAddVideoWriterInput)
    }

    videoIn.expectsMediaDataInRealTime = true
    session.videoInput = videoIn
    writer.add(videoIn)
    DiagnosticLogger.shared.log(.info, .recording, "Video encoding settings", context: [
      "codec": selectedCodec == .hevc ? "hevc" : "h264",
      "qualityPreset": videoQuality.rawValue,
      "bitrateBps": "\(selectedBitrate)",
      "fps": "\(fps)",
      "outputSize": "\(width)x\(height)",
    ])

    // Create pixel buffer adaptor for hardware YUV 4:2:0 (`420v`) input from ScreenCaptureKit
    let sourcePixelBufferAttributes: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      kCVPixelBufferWidthKey as String: width,
      kCVPixelBufferHeightKey as String: height,
    ]
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: videoIn,
      sourcePixelBufferAttributes: sourcePixelBufferAttributes
    )
    session.pixelBufferAdaptor = adaptor

    // Audio settings (AAC) for system audio
    if captureSystemAudio {
      let audioSettings = RecordingAudioEncodingSettings.makeSystemAudioSettings()
      let audioIn = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
      audioIn.expectsMediaDataInRealTime = true
      guard writer.canAdd(audioIn) else {
        DiagnosticLogger.shared.log(.error, .recording, "Cannot add system audio writer input")
        throw RecordingError.setupFailed(L10n.Recording.cannotAddSystemAudioWriterInput)
      }
      session.audioInput = audioIn
      writer.add(audioIn)
    }

    // Microphone audio settings (AAC) - separate track
    if captureMicrophone {
      let micSettings = RecordingAudioEncodingSettings.makeMicrophoneAudioSettings()
      let micIn = AVAssetWriterInput(mediaType: .audio, outputSettings: micSettings)
      micIn.expectsMediaDataInRealTime = true
      guard writer.canAdd(micIn) else {
        DiagnosticLogger.shared.log(.error, .recording, "Cannot add microphone writer input")
        throw RecordingError.setupFailed(L10n.Recording.cannotAddMicrophoneWriterInput)
      }
      session.microphoneInput = micIn
      writer.add(micIn)
    }
  }

  private func preferredVideoCodec() -> AVVideoCodecType {
    RecordingVideoEncodingSettings.preferredCodec(
      format: videoFormat,
      quality: videoQuality,
      codec: videoCodec
    )
  }

  private func calculatedVideoBitrate(width: Int, height: Int, codec: AVVideoCodecType) -> Int {
    RecordingVideoEncodingSettings.calculatedBitrate(
      width: width,
      height: height,
      fps: fps,
      quality: videoQuality,
      codec: codec
    )
  }

  private func makeVideoSettings(
    width: Int,
    height: Int,
    codec: AVVideoCodecType,
    bitrate: Int
  ) -> [String: Any] {
    RecordingVideoEncodingSettings.makeVideoSettings(
      width: width,
      height: height,
      fps: fps,
      quality: videoQuality,
      codec: codec,
      bitrate: bitrate
    )
  }

  private func resolveCaptureGeometry(
    display: SCDisplay,
    rect: CGRect,
    scaleFactor: CGFloat
  ) throws -> CaptureGeometry {
    guard let matchingScreen = NSScreen.screens.first(where: {
      Int($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID ?? 0)
        == display.displayID
    }) else {
      DiagnosticLogger.shared.log(.error, .recording, "Recording geometry failed: no matching NSScreen", context: [
        "displayID": "\(display.displayID)",
        "screens": "\(NSScreen.screens.count)",
      ])
      throw RecordingError.noDisplayFound
    }

    let screenFrame = matchingScreen.frame
    let relativeRect = CGRect(
      x: rect.origin.x - screenFrame.origin.x,
      y: rect.origin.y - screenFrame.origin.y,
      width: rect.width,
      height: rect.height
    )

    let screenBounds = CGRect(x: 0, y: 0, width: screenFrame.width, height: screenFrame.height)
    let clampedRect = relativeRect.intersection(screenBounds)
    guard !clampedRect.isEmpty else {
      DiagnosticLogger.shared.log(.error, .recording, "Recording geometry failed: selection outside display bounds", context: [
        "displayID": "\(display.displayID)",
        "relativeRect": "\(Int(relativeRect.width))x\(Int(relativeRect.height))",
        "screenBounds": "\(Int(screenBounds.width))x\(Int(screenBounds.height))",
      ])
      throw RecordingError.setupFailed(L10n.Recording.selectionOutsideDisplayBounds)
    }

    let alignedRect = pixelAlignedRect(clampedRect, scaleFactor: scaleFactor, bounds: screenBounds)
    guard !alignedRect.isEmpty else {
      DiagnosticLogger.shared.log(.error, .recording, "Recording geometry failed: pixel-aligned rect empty", context: [
        "displayID": "\(display.displayID)",
        "scaleFactor": String(format: "%.2f", scaleFactor),
      ])
      throw RecordingError.setupFailed(L10n.Recording.selectionOutsideDisplayBounds)
    }

    // ScreenCaptureKit sourceRect uses top-left origin relative to display.
    let flippedY = screenFrame.height - alignedRect.origin.y - alignedRect.height
    let sourceRect = CGRect(
      x: alignedRect.origin.x,
      y: flippedY,
      width: alignedRect.width,
      height: alignedRect.height
    )
    let globalCaptureRect = CGRect(
      x: alignedRect.origin.x + screenFrame.origin.x,
      y: alignedRect.origin.y + screenFrame.origin.y,
      width: alignedRect.width,
      height: alignedRect.height
    )

    // YUV 4:2:0 (`420v`) requires even pixel dimensions for 2x2 chroma subsampling.
    let rawWidth = max(2, Int((alignedRect.width * scaleFactor).rounded()))
    let rawHeight = max(2, Int((alignedRect.height * scaleFactor).rounded()))
    let evenWidth = rawWidth - (rawWidth % 2)
    let evenHeight = rawHeight - (rawHeight % 2)

    return CaptureGeometry(
      sourceRect: sourceRect,
      globalCaptureRect: globalCaptureRect,
      outputWidth: max(2, evenWidth),
      outputHeight: max(2, evenHeight)
    )
  }

  private func pixelAlignedRect(_ rect: CGRect, scaleFactor: CGFloat, bounds: CGRect) -> CGRect {
    guard scaleFactor > 0 else { return rect.intersection(bounds) }

    let minX = floor(rect.minX * scaleFactor) / scaleFactor
    let minY = floor(rect.minY * scaleFactor) / scaleFactor
    let maxX = ceil(rect.maxX * scaleFactor) / scaleFactor
    let maxY = ceil(rect.maxY * scaleFactor) / scaleFactor

    let aligned = CGRect(
      x: minX,
      y: minY,
      width: max(0, maxX - minX),
      height: max(0, maxY - minY)
    )

    return aligned.intersection(bounds)
  }

  private func setupStream(
    display: SCDisplay,
    captureGeometry: CaptureGeometry,
    captureSystemAudio: Bool,
    captureMicrophone: Bool,
    content: SCShareableContent
  ) async throws {
    let filter = makeContentFilter(display: display, content: content)

    let config = SCStreamConfiguration()
    // Higher queue depth helps absorb transient encoder backpressure at 60 FPS.
    config.queueDepth = fps >= 60 ? 8 : 5
    config.width = captureGeometry.outputWidth
    config.height = captureGeometry.outputHeight
    config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
    config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    config.colorSpaceName = CGColorSpace.itur_709
    config.colorMatrix = kCVImageBufferYCbCrMatrix_ITU_R_709_2
    config.showsCursor = showCursorInRecording
    config.sourceRect = captureGeometry.sourceRect
    let captureResolutionMode: String
    if #available(macOS 14.2, *) {
      config.captureResolution = .best
      captureResolutionMode = "best"
    } else {
      // Fallback for macOS 13/14.0/14.1:
      // rely on explicit native-scaled dimensions + pixel-aligned sourceRect.
      captureResolutionMode = "fallback-native-dimensions"
    }

    // System audio configuration
    if captureSystemAudio {
      config.capturesAudio = true
      config.excludesCurrentProcessAudio = true
      config.sampleRate = 48000
      config.channelCount = 2
    }

    // Microphone permission check (captured independently via MicrophoneAudioCapturer)
    if captureMicrophone {
      let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
      switch micStatus {
      case .notDetermined:
        DiagnosticLogger.shared.log(.debug, .recording, "Requesting microphone permission for recording")
        let granted = await AVCaptureDevice.requestAccess(for: .audio)
        if !granted {
          DiagnosticLogger.shared.log(.warning, .recording, "Microphone permission denied during request")
          throw RecordingError.microphonePermissionDenied
        }
      case .denied, .restricted:
        DiagnosticLogger.shared.log(.warning, .recording, "Microphone permission unavailable", context: [
          "status": audioAuthorizationStatusLabel(micStatus)
        ])
        throw RecordingError.microphonePermissionDenied
      case .authorized:
        break
      @unknown default:
        DiagnosticLogger.shared.log(.warning, .recording, "Unknown microphone permission status")
        break
      }
    }

    activeStreamConfiguration = config
    stream = SCStream(filter: filter, configuration: config, delegate: self)
    registeredOutputTypes.removeAll()
    try stream?.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoProcessingQueue)
    registeredOutputTypes.insert(.screen)

    if captureSystemAudio {
      try stream?.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioProcessingQueue)
      registeredOutputTypes.insert(.audio)
    }

    DiagnosticLogger.shared.log(.info, .recording, "Stream configuration", context: [
      "outputSize": "\(captureGeometry.outputWidth)x\(captureGeometry.outputHeight)",
      "fps": "\(fps)",
      "captureResolutionMode": captureResolutionMode,
      "sourceRect": String(
        format: "%.2f,%.2f %.2fx%.2f",
        captureGeometry.sourceRect.origin.x,
        captureGeometry.sourceRect.origin.y,
        captureGeometry.sourceRect.size.width,
        captureGeometry.sourceRect.size.height
      ),
      "systemAudio": "\(captureSystemAudio)",
      "microphone": "\(captureMicrophone)",
      "outputTypes": registeredOutputTypes.map { streamOutputTypeLabel($0) }.sorted().joined(separator: "+"),
    ])
  }

  // MARK: - Following a window

  private func startFollowingCaptureWindow() {
    stopFollowingCaptureWindow()
    guard followsCaptureWindow, let target = captureWindowTarget else { return }
    windowFollowFrame = target.frame
    let timer = Timer(timeInterval: 0.2, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in await self?.followCaptureWindow() }
    }
    windowFollowTimer = timer
    RunLoop.main.add(timer, forMode: .common)
  }

  private func stopFollowingCaptureWindow() {
    windowFollowTimer?.invalidate()
    windowFollowTimer = nil
    windowFollowFrame = nil
  }

  /// Moves the capture area with the window. The video keeps its size; a resized
  /// window is scaled to fit it.
  private func followCaptureWindow() async {
    guard state == .recording || state == .paused, !windowFollowUpdating, let target = captureWindowTarget,
      let display = activeCaptureDisplay, let config = activeStreamConfiguration, let activeStream = stream,
      let frame = Self.currentFrame(of: target.windowID), let previous = windowFollowFrame else { return }
    guard abs(frame.minX - previous.minX) > 0.5 || abs(frame.minY - previous.minY) > 0.5
      || abs(frame.width - previous.width) > 0.5 || abs(frame.height - previous.height) > 0.5 else { return }
    // A window moved entirely onto another display stays where it was last seen.
    guard let geometry = try? resolveCaptureGeometry(display: display, rect: frame, scaleFactor: activeCaptureScale) else { return }
    windowFollowUpdating = true
    defer { windowFollowUpdating = false }
    config.sourceRect = geometry.sourceRect
    do {
      try await activeStream.updateConfiguration(config)
      windowFollowFrame = frame
      recordingRect = geometry.globalCaptureRect
      mouseTracker?.updateRecordingRect(geometry.globalCaptureRect)
      DiagnosticLogger.shared.log(.debug, .recording, "Recording followed window", context: [
        "windowID": "\(target.windowID)",
        "frame": "\(Int(frame.minX)),\(Int(frame.minY)) \(Int(frame.width))x\(Int(frame.height))",
      ])
    } catch {
      // Try again on the next tick.
      DiagnosticLogger.shared.logError(.recording, error, "Could not follow the recorded window")
    }
  }

  /// The window's current frame in AppKit global coordinates, or nil when it is closed or hidden.
  private static func currentFrame(of windowID: CGWindowID) -> CGRect? {
    guard let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], windowID) as? [[String: Any]])?.first,
      (info[kCGWindowIsOnscreen as String] as? Bool) != false,
      let bounds = info[kCGWindowBounds as String] as? NSDictionary,
      let quartz = CGRect(dictionaryRepresentation: bounds)?.standardized else { return nil }
    let mainHeight = NSScreen.screens.first(where: { $0.displayID == CGMainDisplayID() })?.frame.height
      ?? CGDisplayBounds(CGMainDisplayID()).height
    return CGRect(x: quartz.minX, y: mainHeight - quartz.maxY, width: quartz.width, height: quartz.height).integral
  }

  private func makeContentFilter(display: SCDisplay, content: SCShareableContent) -> SCContentFilter {
    // Every window of the target's app, cropped to the target: browser dropdowns, menus, and
    // sheets are separate windows, and other apps' windows passing over it stay out of the video.
    if includesCaptureWindowApplication, let captureWindowTarget, let pid = captureWindowTarget.ownerPID,
       content.windows.contains(where: { $0.windowID == captureWindowTarget.windowID && $0.isOnScreen }),
       let application = content.applications.first(where: { $0.processID == pid }) {
      return SCContentFilter(display: display, including: [application],
        exceptingWindows: content.windows.filter { excludedWindowIDs.contains($0.windowID) })
    }

    if let captureWindowTarget,
       let primaryWindow = content.windows.first(where: {
         $0.windowID == captureWindowTarget.windowID && $0.isOnScreen
       }) {
      var includedWindows = [primaryWindow]
      includedWindows += content.windows.filter { exceptedWindowIDs.contains($0.windowID) }
      return SCContentFilter(
        display: display,
        including: uniqueWindows(includedWindows)
      )
    }

    if let captureWindowTarget {
      DiagnosticLogger.shared.log(
        .warning,
        .recording,
        "Recording application window missing from shareable content; falling back to rect filter",
        context: ["windowID": "\(captureWindowTarget.windowID)"]
      )
    }

    let iconManager = DesktopIconManager.shared

    if excludeOwnApplicationFromCapture {
      var excludedApps: [SCRunningApplication] = []
      if let bundleID = Bundle.main.bundleIdentifier {
        excludedApps += content.applications.filter { $0.bundleIdentifier == bundleID }
      }

      var exceptedWindows = content.windows.filter { exceptedWindowIDs.contains($0.windowID) }
      if excludeDesktopIconsFromCapture {
        excludedApps += iconManager.getFinderApps(from: content)
        exceptedWindows += iconManager.getVisibleFinderWindows(from: content)
      }
      if excludeDesktopWidgetsFromCapture {
        excludedApps += iconManager.getWidgetApps(from: content)
      }

      return SCContentFilter(
        display: display,
        excludingApplications: uniqueApplications(excludedApps),
        exceptingWindows: uniqueWindows(exceptedWindows)
      )
    }

    // When own-app capture is enabled, desktop icons/widgets still need app-level filtering.
    // Window-level filtering is unreliable for Finder desktop icons on some macOS setups.
    if excludeDesktopIconsFromCapture || excludeDesktopWidgetsFromCapture {
      var excludedApps: [SCRunningApplication] = []
      var exceptedWindows: [SCWindow] = []

      if excludeDesktopIconsFromCapture {
        excludedApps += iconManager.getFinderApps(from: content)
        exceptedWindows += iconManager.getVisibleFinderWindows(from: content)
      }
      if excludeDesktopWidgetsFromCapture {
        excludedApps += iconManager.getWidgetApps(from: content)
      }

      if !excludedApps.isEmpty {
        return SCContentFilter(
          display: display,
          excludingApplications: uniqueApplications(excludedApps),
          exceptingWindows: uniqueWindows(exceptedWindows)
        )
      }
    }

    var excludedWindows = content.windows.filter { excludedWindowIDs.contains($0.windowID) }
    if excludeDesktopIconsFromCapture {
      excludedWindows += iconManager.getDesktopIconWindows(from: content)
    }
    if excludeDesktopWidgetsFromCapture {
      excludedWindows += iconManager.getWidgetWindows(from: content)
    }

    return SCContentFilter(
      display: display,
      excludingWindows: uniqueWindows(excludedWindows)
    )
  }

  private func uniqueWindows(_ windows: [SCWindow]) -> [SCWindow] {
    var seenWindowIDs = Set<CGWindowID>()
    return windows.filter { seenWindowIDs.insert($0.windowID).inserted }
  }

  private func uniqueApplications(_ applications: [SCRunningApplication]) -> [SCRunningApplication] {
    var seenBundleIDs = Set<String>()
    var uniqueApps: [SCRunningApplication] = []

    for application in applications {
      let bundleID = application.bundleIdentifier
      guard seenBundleIDs.insert(bundleID).inserted else { continue }
      uniqueApps.append(application)
    }

    return uniqueApps
  }

  private func currentDisplay(from content: SCShareableContent) -> SCDisplay? {
    let targetDisplayID: CGDirectDisplayID
    if let screen = NSScreen.screens.first(where: { $0.frame.intersects(recordingRect) }),
       let displayID = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID {
      targetDisplayID = displayID
    } else {
      targetDisplayID = CGMainDisplayID()
    }

    return content.displays.first(where: { $0.displayID == Int(targetDisplayID) })
      ?? content.displays.first
  }

  private func loadShareableContentForCurrentFilters() async throws -> SCShareableContent {
    let requiresDesktopWindowEnumeration = excludeDesktopIconsFromCapture || excludeDesktopWidgetsFromCapture
    if requiresDesktopWindowEnumeration {
      // Finder/widget exclusion needs desktop windows in the shareable snapshot.
      return try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    }

    return try await SCShareableContent.current
  }

  private func updateContentFilter(for activeStream: SCStream) async {
    do {
      let content = try await loadShareableContentForCurrentFilters()
      guard let display = currentDisplay(from: content) else {
        DiagnosticLogger.shared.log(.warning, .recording, "Recording content filter update skipped: no current display", context: [
          "displays": "\(content.displays.count)",
          "windows": "\(content.windows.count)",
        ])
        return
      }
      let filter = makeContentFilter(display: display, content: content)
      try await activeStream.updateContentFilter(filter)
      DiagnosticLogger.shared.log(.debug, .recording, "Recording content filter updated", context: [
        "displayID": "\(display.displayID)",
        "excludedWindows": "\(excludedWindowIDs.count)",
        "exceptedWindows": "\(exceptedWindowIDs.count)",
      ])
    } catch {
      DiagnosticLogger.shared.logError(.recording, error, "Failed to update recording content filter")
    }
  }

  private func startTimer() {
    timer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
      Task { @MainActor in
        self?.updateElapsedTime()
      }
    }
    }

  private func updateElapsedTime() {
    guard let start = startTime, state == .recording else { return }
    elapsedSeconds = Int(Date().timeIntervalSince(start) - pausedDuration)
  }

  private func logRecordingFrameDiagnostics(outputURL: URL?, stats: RecordingSession.VideoWriteStats) async {
    guard stats.receivedFrames > 0 || outputURL != nil else { return }

    let droppedFrames = stats.droppedFramesDueToBackpressure + stats.failedAppendFrames
    let dropRate = stats.receivedFrames > 0
      ? (Double(droppedFrames) / Double(stats.receivedFrames)) * 100
      : 0

    var context: [String: String] = [
      "configuredFPS": "\(fps)",
      "receivedFrames": "\(stats.receivedFrames)",
      "appendedFrames": "\(stats.appendedFrames)",
      "droppedBackpressure": "\(stats.droppedFramesDueToBackpressure)",
      "failedAppend": "\(stats.failedAppendFrames)",
      "dropRatePercent": String(format: "%.2f", dropRate),
      "microphoneSamplesReceived": "\(stats.microphoneSamplesReceived)",
      "microphoneSamplesAppended": "\(stats.microphoneSamplesAppended)",
    ]

    if let outputURL {
      context["outputFile"] = outputURL.lastPathComponent
      context["outputExists"] = "\(FileManager.default.fileExists(atPath: outputURL.path))"
      if let size = try? FileManager.default.attributesOfItem(atPath: outputURL.path)[.size] as? Int {
        context["outputSizeBytes"] = "\(size)"
      }
      let asset = AVURLAsset(url: outputURL)
      if let track = try? await asset.loadTracks(withMediaType: .video).first {
        let nominalFrameRate = (try? await track.load(.nominalFrameRate)) ?? 0
        if nominalFrameRate > 0 {
          context["outputNominalFPS"] = String(format: "%.2f", nominalFrameRate)
        }

        let minFrameDuration = try? await track.load(.minFrameDuration)
        if let minFrameDuration,
           minFrameDuration.isValid,
           minFrameDuration.seconds > 0 {
          context["outputFrameDurationMs"] = String(format: "%.2f", minFrameDuration.seconds * 1000)
        }
      }
      if let audioTracks = try? await asset.loadTracks(withMediaType: .audio) {
        context["outputAudioTracks"] = "\(audioTracks.count)"
      }
    }

    DiagnosticLogger.shared.log(.info, .recording, "Recording frame diagnostics", context: context)
  }

  private func cleanup() {
    timer?.invalidate()
    timer = nil
    startTime = nil
    pauseStartTime = nil
    pauseStartHostTime = nil
    pausedDuration = 0
    exportDirectoryAccess?.stop()
    exportDirectoryAccess = nil
    registeredOutputTypes.removeAll()
    excludedWindowIDs.removeAll()
    exceptedWindowIDs.removeAll()
    captureWindowTarget = nil
    stopFollowingCaptureWindow()
    followsCaptureWindow = false
    includesCaptureWindowApplication = false
    activeStreamConfiguration = nil
    activeCaptureDisplay = nil
    session.setOnFirstVideoFrame(nil)
    hasReceivedFirstFrame = false
    resolveFirstFrameWaiters(with: false)
    videoCodec = .auto
    fastStart = true
    inputSourceMode = .hardware
    microphoneDeviceID = nil
    showCursorInRecording = true
    excludeOwnApplicationFromCapture = true
    excludeDesktopIconsFromCapture = false
    excludeDesktopWidgetsFromCapture = false
    mouseTracker = nil
    microphoneCapturer = nil
    audioLevelMeter.reset()
    session.reset()
    cleanupRecordingProcessingDirectoryIfNeeded()
    finalOutputURL = nil
    outputURL = nil
    state = .idle
    elapsedSeconds = 0
  }

  private func teardownStream(_ activeStream: SCStream) async {
    // Remove outputs first so SCStream can release pipeline buffers immediately.
    for outputType in registeredOutputTypes {
      do {
        try activeStream.removeStreamOutput(self, type: outputType)
      } catch {
        DiagnosticLogger.shared.logError(.recording, error, "Failed to remove recording stream output", context: [
          "type": streamOutputTypeLabel(outputType)
        ])
      }
    }
    registeredOutputTypes.removeAll()

    do {
      try await activeStream.stopCapture()
    } catch {
      DiagnosticLogger.shared.logError(.recording, error, "Failed to stop recording stream during teardown")
    }

    stream = nil
  }

  /// Add a window to the active recording filter.
  /// In display capture this behaves as an "excepted" window. In application capture
  /// it becomes an extra included overlay window so annotation/click effects stay visible.
  func addExceptedWindow(windowID: CGWindowID) async {
    await addExceptedWindows([windowID])
  }

  /// Batch-add multiple overlay windows to the active recording filter with a single IPC update.
  func addExceptedWindows(_ windowIDs: Set<CGWindowID>) async {
    guard !windowIDs.isEmpty else { return }
    guard let activeStream = stream else {
      DiagnosticLogger.shared.log(.warning, .recording, "Excepted recording windows skipped: no active stream", context: [
        "count": "\(windowIDs.count)"
      ])
      return
    }
    guard captureWindowTarget != nil || excludeOwnApplicationFromCapture else {
      DiagnosticLogger.shared.log(.debug, .recording, "Excepted recording windows skipped: own app is included", context: [
        "count": "\(windowIDs.count)"
      ])
      return
    }

    let previousCount = exceptedWindowIDs.count
    exceptedWindowIDs.formUnion(windowIDs)
    guard exceptedWindowIDs.count != previousCount else { return }
    DiagnosticLogger.shared.log(.debug, .recording, "Excepted recording windows added", context: [
      "added": "\(windowIDs.count)",
      "exceptedWindows": "\(exceptedWindowIDs.count)",
    ])
    await updateContentFilter(for: activeStream)
  }

  private func audioAuthorizationStatusLabel(_ status: AVAuthorizationStatus) -> String {
    switch status {
    case .notDetermined: return "notDetermined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .authorized: return "authorized"
    @unknown default: return "unknown"
    }
  }

  private func streamOutputTypeLabel(_ type: SCStreamOutputType) -> String {
    switch type {
    case .screen: return "screen"
    case .audio: return "audio"
    case .microphone: return "microphone"
    @unknown default: return "unknown"
    }
  }
}

// MARK: - MicrophoneAudioCapturerDelegate

extension ScreenRecordingManager: MicrophoneAudioCapturerDelegate {
  nonisolated func microphoneCapturer(_ capturer: MicrophoneAudioCapturer, didOutput sampleBuffer: CMSampleBuffer) {
    session.appendMicrophoneSample(sampleBuffer)
    audioLevelMeter.ingest(sampleBuffer, source: .microphone)
  }
}

// MARK: - SCStreamOutput

extension ScreenRecordingManager: SCStreamOutput {
  nonisolated func stream(
    _ stream: SCStream,
    didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
    of type: SCStreamOutputType
  ) {
    autoreleasepool {
      guard sampleBuffer.isValid else { return }

      // Write frames using the thread-safe session (no @MainActor crossing)
      switch type {
      case .screen:
        session.appendVideoSample(sampleBuffer)
      case .audio:
        session.appendAudioSample(sampleBuffer)
        audioLevelMeter.ingest(sampleBuffer, source: .system)
      case .microphone:
        session.appendMicrophoneSample(sampleBuffer)
        audioLevelMeter.ingest(sampleBuffer, source: .microphone)
      @unknown default:
        break
      }
    }
  }
}

// MARK: - SCStreamDelegate

extension ScreenRecordingManager: SCStreamDelegate {
  nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
    DiagnosticLogger.shared.logError(.recording, error, "Screen recording stream stopped unexpectedly")
    let at = Date(), reason = error.localizedDescription
    Task { @MainActor [weak self] in
      guard let self, self.state == .recording || self.state == .paused else { return }
      self.resolveFirstFrameWaiters(with: false)
      self.lifecycle.send(.interrupted(at, reason))
    }
  }
}
