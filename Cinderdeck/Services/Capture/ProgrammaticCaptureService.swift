//
//  ProgrammaticCaptureService.swift
//  Cinderdeck
//
//  Single @MainActor entry point for silent programmatic screenshots, recordings,
//  timeline markers, log appending, and synthetic telemetry injection.
//

import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Shared Geometry Primitives

nonisolated struct ProgrammaticPoint: Codable, Equatable, Sendable {
  var x: Double
  var y: Double

  var cgPoint: CGPoint { CGPoint(x: x, y: y) }

  init(x: Double, y: Double) {
    self.x = x
    self.y = y
  }

  init(_ point: CGPoint) {
    self.x = Double(point.x)
    self.y = Double(point.y)
  }
}

nonisolated struct ProgrammaticRect: Codable, Equatable, Sendable {
  var x: Double
  var y: Double
  var width: Double
  var height: Double

  var cgRect: CGRect { CGRect(x: x, y: y, width: width, height: height) }

  init(x: Double, y: Double, width: Double, height: Double) {
    self.x = x
    self.y = y
    self.width = width
    self.height = height
  }

  init(_ rect: CGRect) {
    self.x = Double(rect.origin.x)
    self.y = Double(rect.origin.y)
    self.width = Double(rect.size.width)
    self.height = Double(rect.size.height)
  }
}

// MARK: - Window Listing & Status Models

nonisolated struct ProgrammaticWindowInfo: Codable, Equatable, Sendable {
  let windowID: CGWindowID
  let ownerName: String
  let bundleIdentifier: String?
  let title: String?
  let ownerPID: Int32?
  let displayID: CGDirectDisplayID
  let frame: ProgrammaticRect
  let windowLayer: Int
  let isOnScreen: Bool
}

nonisolated struct ProgrammaticRecordingStatus: Codable, Equatable, Sendable {
  let state: String
  let isRecording: Bool
  let isPaused: Bool
  let isActive: Bool
  let sessionID: String?
  let elapsedSeconds: Double
  let captureRect: ProgrammaticRect?
  let isBrowser: Bool
  let browserEndpoint: String?
  let browserPageID: String?
  let hasScreenRecordingPermission: Bool
  let requiresRelaunchToActivate: Bool
}

// MARK: - Screenshot Models

nonisolated struct ProgrammaticScreenshotRequest: Codable, Equatable, Sendable {
  enum TargetKind: String, Codable, Sendable {
    case fullscreen
    case display
    case area
    case window
  }

  var target: TargetKind?
  var displayID: CGDirectDisplayID?
  var display: String?
  var windowID: CGWindowID?
  var window: String?
  var rect: ProgrammaticRect?
  /// `"png"` (default), `"jpeg"` / `"jpg"`, or `"webp"`.
  var format: String?
  /// Lossy quality in `0.0...1.0` for JPEG / WebP (default `0.85`).
  var quality: Double?
  /// Optional maximum longest-side pixel dimension (never upscales).
  var maxDimension: Int?
  /// Optional absolute file path to save the encoded image atomically.
  var outputPath: String?
  /// Whether to include `imageBase64` in the result (defaults to `true` when `outputPath == nil`).
  var includeBase64: Bool?
  var showCursor: Bool?
  var excludeDesktopIcons: Bool?
  var excludeDesktopWidgets: Bool?
  var excludeOwnApplication: Bool?

  init(
    target: TargetKind? = nil,
    displayID: CGDirectDisplayID? = nil,
    display: String? = nil,
    windowID: CGWindowID? = nil,
    window: String? = nil,
    rect: ProgrammaticRect? = nil,
    format: String? = nil,
    quality: Double? = nil,
    maxDimension: Int? = nil,
    outputPath: String? = nil,
    includeBase64: Bool? = nil,
    showCursor: Bool? = nil,
    excludeDesktopIcons: Bool? = nil,
    excludeDesktopWidgets: Bool? = nil,
    excludeOwnApplication: Bool? = nil
  ) {
    self.target = target
    self.displayID = displayID
    self.display = display
    self.windowID = windowID
    self.window = window
    self.rect = rect
    self.format = format
    self.quality = quality
    self.maxDimension = maxDimension
    self.outputPath = outputPath
    self.includeBase64 = includeBase64
    self.showCursor = showCursor
    self.excludeDesktopIcons = excludeDesktopIcons
    self.excludeDesktopWidgets = excludeDesktopWidgets
    self.excludeOwnApplication = excludeOwnApplication
  }
}

nonisolated struct ProgrammaticScreenshotResult: Codable, Equatable, Sendable {
  let path: String?
  let mimeType: String
  let format: String
  let width: Int
  let height: Int
  let scaleFactor: Double
  let byteCount: Int
  let imageBase64: String?
}

// MARK: - Recording Control Models

nonisolated struct ProgrammaticRecordingStartRequest: Codable, Equatable, Sendable {
  var title: String?
  var display: String?
  var displayID: CGDirectDisplayID?
  var window: String?
  var windowID: CGWindowID?
  var rect: ProgrammaticRect?
  var fps: Int?
  var quality: String?
  var codec: RecordingVideoCodec?
  var systemAudio: Bool?
  var showCursor: Bool?
  /// Defaults to `false` for programmatic recordings so no floating panel appears.
  var showControlsPanel: Bool?
  var fastStart: Bool?
  var inputSourceMode: RecordingInputSourceMode?
  var exceptedWindowIDs: [CGWindowID]?
  var waitForFirstFrame: Bool?
  var maxSeconds: Double?
  var note: String?
  var workspaces: [String]?
  var actorLabel: String?

  // Optional CDP / headless Chromium capture fields
  var headlessURL: String?
  var cdpEndpoint: String?
  var pageID: String?
  var browserExecutable: String?
  var browserWidth: Int?
  var browserHeight: Int?
  var deviceScaleFactor: Double?
  var jpegQuality: Int?

  init(
    title: String? = nil,
    display: String? = nil,
    displayID: CGDirectDisplayID? = nil,
    window: String? = nil,
    windowID: CGWindowID? = nil,
    rect: ProgrammaticRect? = nil,
    fps: Int? = nil,
    quality: String? = nil,
    codec: RecordingVideoCodec? = nil,
    systemAudio: Bool? = nil,
    showCursor: Bool? = nil,
    showControlsPanel: Bool? = nil,
    fastStart: Bool? = nil,
    inputSourceMode: RecordingInputSourceMode? = nil,
    exceptedWindowIDs: [CGWindowID]? = nil,
    waitForFirstFrame: Bool? = nil,
    maxSeconds: Double? = nil,
    note: String? = nil,
    workspaces: [String]? = nil,
    actorLabel: String? = nil,
    headlessURL: String? = nil,
    cdpEndpoint: String? = nil,
    pageID: String? = nil,
    browserExecutable: String? = nil,
    browserWidth: Int? = nil,
    browserHeight: Int? = nil,
    deviceScaleFactor: Double? = nil,
    jpegQuality: Int? = nil
  ) {
    self.title = title
    self.display = display
    self.displayID = displayID
    self.window = window
    self.windowID = windowID
    self.rect = rect
    self.fps = fps
    self.quality = quality
    self.codec = codec
    self.systemAudio = systemAudio
    self.showCursor = showCursor
    self.showControlsPanel = showControlsPanel
    self.fastStart = fastStart
    self.inputSourceMode = inputSourceMode
    self.exceptedWindowIDs = exceptedWindowIDs
    self.waitForFirstFrame = waitForFirstFrame
    self.maxSeconds = maxSeconds
    self.note = note
    self.workspaces = workspaces
    self.actorLabel = actorLabel
    self.headlessURL = headlessURL
    self.cdpEndpoint = cdpEndpoint
    self.pageID = pageID
    self.browserExecutable = browserExecutable
    self.browserWidth = browserWidth
    self.browserHeight = browserHeight
    self.deviceScaleFactor = deviceScaleFactor
    self.jpegQuality = jpegQuality
  }
}

nonisolated struct ProgrammaticRecordingStartResult: Codable, Equatable, Sendable {
  let sessionID: String
  let title: String
  let capture: String?
  let startedAt: Date
  let captureRect: ProgrammaticRect?
  let isBrowser: Bool
  let browserEndpoint: String?
  let browserPageID: String?
}

nonisolated struct ProgrammaticRecordingStopResult: Codable, Equatable, Sendable {
  let sessionID: String?
  let title: String?
  let status: String
  let duration: Double
  let videoPath: String?
  let logFile: String?
  let lineCount: Int
  let errorCount: Int
  let warningCount: Int
  let markerCount: Int
}

nonisolated struct ProgrammaticRecordingCancelResult: Codable, Equatable, Sendable {
  let cancelled: Bool
  let sessionID: String?
}

// MARK: - Mark, Logs, & Telemetry Models

nonisolated struct ProgrammaticMarkRequest: Codable, Equatable, Sendable {
  var label: String
  var detail: String?
  var outcome: ReproMarker.Outcome?
  var kind: ReproMarker.Kind?
  var by: String?
  /// Optional session ID or prefix; supports post-stop late marking within `ReproRecorder.lateWindow`.
  var sessionQuery: String?

  init(
    label: String,
    detail: String? = nil,
    outcome: ReproMarker.Outcome? = nil,
    kind: ReproMarker.Kind? = nil,
    by: String? = nil,
    sessionQuery: String? = nil
  ) {
    self.label = label
    self.detail = detail
    self.outcome = outcome
    self.kind = kind
    self.by = by
    self.sessionQuery = sessionQuery
  }
}

nonisolated struct ProgrammaticMarkResult: Codable, Equatable, Sendable {
  let sessionID: String
  let marker: ReproMarker
}

nonisolated struct ProgrammaticAppendLogsRequest: Codable, Equatable, Sendable {
  struct Line: Codable, Equatable, Sendable {
    var text: String
    var at: Date?
    var level: ReproLogLevel?

    init(text: String, at: Date? = nil, level: ReproLogLevel? = nil) {
      self.text = text
      self.at = at
      self.level = level
    }
  }

  var source: String
  var lines: [Line]
  /// Optional session ID or prefix; supports post-stop late appending within `ReproRecorder.lateWindow`.
  var sessionQuery: String?

  init(source: String, lines: [Line], sessionQuery: String? = nil) {
    self.source = source
    self.lines = lines
    self.sessionQuery = sessionQuery
  }
}

nonisolated struct ProgrammaticAppendLogsResult: Codable, Equatable, Sendable {
  let sessionID: String
  let linesAdded: Int
}

nonisolated struct ProgrammaticTelemetryEvent: Codable, Equatable, Sendable {
  enum Kind: String, Codable, Sendable {
    case pointer
    case click
    case keystroke
    case focus
  }

  var kind: Kind
  var screenPoint: ProgrammaticPoint?
  var normalizedPoint: ProgrammaticPoint?
  var isInside: Bool?
  var button: String?
  var clickCount: Int?
  var label: String?
  var targetScreenRect: ProgrammaticRect?
  var targetNormalizedRect: RecordedNormalizedRect?
  var display: String?
  var key: String?
  var modifiers: [String]?
  var screenRect: ProgrammaticRect?
  var normalizedRect: RecordedNormalizedRect?
  var zoomLevel: Double?

  init(
    kind: Kind,
    screenPoint: ProgrammaticPoint? = nil,
    normalizedPoint: ProgrammaticPoint? = nil,
    isInside: Bool? = nil,
    button: String? = nil,
    clickCount: Int? = nil,
    label: String? = nil,
    targetScreenRect: ProgrammaticRect? = nil,
    targetNormalizedRect: RecordedNormalizedRect? = nil,
    display: String? = nil,
    key: String? = nil,
    modifiers: [String]? = nil,
    screenRect: ProgrammaticRect? = nil,
    normalizedRect: RecordedNormalizedRect? = nil,
    zoomLevel: Double? = nil
  ) {
    self.kind = kind
    self.screenPoint = screenPoint
    self.normalizedPoint = normalizedPoint
    self.isInside = isInside
    self.button = button
    self.clickCount = clickCount
    self.label = label
    self.targetScreenRect = targetScreenRect
    self.targetNormalizedRect = targetNormalizedRect
    self.display = display
    self.key = key
    self.modifiers = modifiers
    self.screenRect = screenRect
    self.normalizedRect = normalizedRect
    self.zoomLevel = zoomLevel
  }
}

// MARK: - ProgrammaticCaptureService

@MainActor
final class ProgrammaticCaptureService {
  static let shared = ProgrammaticCaptureService()

  private let captureManager = ScreenCaptureManager.shared
  private let recordingManager = ScreenRecordingManager.shared
  private let reproController = ReproRecordingController.shared
  private let reproRecorder = ReproRecorder.shared

  private init() {}

  // No actor-bound cleanup: avoid the Swift 6.2 main-actor deinit back-deployment shim.
  nonisolated deinit {}

  // MARK: - Status

  func status() -> ProgrammaticRecordingStatus {
    let browserInfo = reproController.browserInfo
    let isBrowser = browserInfo != nil
    let stateLabel: String
    let isRecording: Bool
    let isPaused: Bool
    let isActive: Bool
    let elapsed: Double

    if isBrowser {
      isPaused = reproController.isPaused
      isActive = reproController.isBusy
      isRecording = isActive && !isPaused
      stateLabel = isPaused ? "paused" : (isActive ? "recording" : "idle")
      elapsed = reproRecorder.now
    } else {
      switch recordingManager.state {
      case .idle: stateLabel = "idle"
      case .preparing: stateLabel = "preparing"
      case .recording: stateLabel = "recording"
      case .paused: stateLabel = "paused"
      case .stopping: stateLabel = "stopping"
      }
      isRecording = recordingManager.isRecording
      isPaused = recordingManager.isPaused
      isActive = recordingManager.isActive || reproController.isBusy
      elapsed = reproRecorder.isCapturing ? reproRecorder.now : Double(recordingManager.elapsedSeconds)
    }

    let rect = recordingManager.activeRecordingRect
    let captureRect: ProgrammaticRect? = (!isBrowser && rect.width > 0 && rect.height > 0)
      ? ProgrammaticRect(rect)
      : nil

    return ProgrammaticRecordingStatus(
      state: stateLabel,
      isRecording: isRecording,
      isPaused: isPaused,
      isActive: isActive,
      sessionID: (reproController.activeID ?? reproRecorder.activeSessionID)?.uuidString,
      elapsedSeconds: elapsed,
      captureRect: captureRect,
      isBrowser: isBrowser,
      browserEndpoint: browserInfo?.endpoint.absoluteString,
      browserPageID: browserInfo?.pageID,
      hasScreenRecordingPermission: captureManager.hasPermission,
      requiresRelaunchToActivate: captureManager.requiresRelaunchToActivate
    )
  }

  // MARK: - Window Listing

  func listWindows(
    query: String? = nil,
    includeOffscreen: Bool = false,
    excludeOwnApplication: Bool = true
  ) async throws -> [ProgrammaticWindowInfo] {
    let trimmedQuery = query?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let hasQuery = trimmedQuery?.isEmpty == false
    let ownBundleIdentifier = Bundle.main.bundleIdentifier

    let shareableContent: SCShareableContent?
    if await captureManager.ensureCaptureAvailability(allowPermissionPrompt: false) == nil {
      shareableContent = try? await SCShareableContent.excludingDesktopWindows(
        false,
        onScreenWindowsOnly: !includeOffscreen
      )
    } else {
      shareableContent = nil
    }

    let shareableByID: [CGWindowID: SCWindow] = Dictionary(
      uniqueKeysWithValues: (shareableContent?.windows ?? []).map { ($0.windowID, $0) }
    )

    let rawList = await Task.detached(priority: .userInitiated) {
      WindowSelectionQueryService.rawWindowInfoList(includeOffscreen: includeOffscreen)
    }.value

    let onScreenSet: Set<CGWindowID>
    if includeOffscreen {
      onScreenSet = Set(
        await Task.detached(priority: .userInitiated) {
          WindowSelectionQueryService.rawWindowInfoList(includeOffscreen: false).map(\.windowID)
        }.value
      )
    } else {
      onScreenSet = Set(rawList.map(\.windowID))
    }

    var seen = Set<CGWindowID>()
    var results: [ProgrammaticWindowInfo] = []
    results.reserveCapacity(rawList.count)

    for info in rawList {
      guard seen.insert(info.windowID).inserted else { continue }
      guard let quartzBounds = info.quartzBounds else { continue }
      let frame = WindowSelectionQueryService.appKitGlobalRect(fromQuartzGlobalRect: quartzBounds).integral
      guard frame.width > 32, frame.height > 32 else { continue }
      guard info.alpha > 0 else { continue }

      let shareable = shareableByID[info.windowID]
      let windowLayer = info.layer ?? shareable?.windowLayer ?? 0
      guard windowLayer == 0 else { continue }

      let bundleID = shareable?.owningApplication?.bundleIdentifier
        ?? info.ownerPID.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
      if excludeOwnApplication, let ownBundleIdentifier, bundleID == ownBundleIdentifier {
        continue
      }

      let ownerName = (shareable?.owningApplication?.applicationName.isEmpty == false
        ? shareable?.owningApplication?.applicationName
        : nil) ?? info.ownerName ?? ""
      let title = (shareable?.title?.isEmpty == false ? shareable?.title : nil)
        ?? (info.title?.isEmpty == false ? info.title : nil)

      if WindowCaptureSelectionPolicy.isSystemOwned(bundleIdentifier: bundleID, ownerName: ownerName) {
        continue
      }

      let displayID = WindowSelectionQueryService.displayID(for: frame) ?? CGMainDisplayID()
      let isOnScreen = shareable?.isOnScreen ?? onScreenSet.contains(info.windowID)

      if hasQuery, let q = trimmedQuery {
        let matchesOwner = ownerName.lowercased().contains(q)
        let matchesTitle = title?.lowercased().contains(q) == true
        let matchesBundle = bundleID?.lowercased().contains(q) == true
        guard matchesOwner || matchesTitle || matchesBundle else { continue }
      }

      results.append(
        ProgrammaticWindowInfo(
          windowID: info.windowID,
          ownerName: ownerName,
          bundleIdentifier: bundleID,
          title: title,
          ownerPID: info.ownerPID,
          displayID: displayID,
          frame: ProgrammaticRect(frame),
          windowLayer: windowLayer,
          isOnScreen: isOnScreen
        )
      )
    }

    return results
  }

  // MARK: - Silent Screenshot

  func captureScreenshot(
    _ request: ProgrammaticScreenshotRequest
  ) async throws -> ProgrammaticScreenshotResult {
    let target = try await resolveScreenshotTarget(request)
    let clampedQuality = CGFloat(min(max(request.quality ?? 0.85, 0.05), 1.0))
    let format = try resolveImageFormat(request.format, quality: clampedQuality)

    let outputURL: URL?
    if let rawPath = request.outputPath?.trimmingCharacters(in: .whitespacesAndNewlines), !rawPath.isEmpty {
      guard rawPath.hasPrefix("/") else {
        throw CinderdeckRuntimeError.invalid("outputPath must be an absolute path")
      }
      outputURL = URL(fileURLWithPath: rawPath)
    } else {
      outputURL = nil
    }

    let output = try await captureManager.captureSilentScreenshot(
      target: target,
      format: format,
      webpQuality: clampedQuality,
      maxDimension: request.maxDimension,
      outputURL: outputURL,
      showCursor: request.showCursor ?? false,
      excludeDesktopIcons: request.excludeDesktopIcons ?? false,
      excludeDesktopWidgets: request.excludeDesktopWidgets ?? false,
      excludeOwnApplication: request.excludeOwnApplication ?? true,
      allowPermissionPrompt: false
    )

    let shouldEncodeBase64 = request.includeBase64 ?? (outputURL == nil)
    let base64: String?
    if shouldEncodeBase64 {
      let data = output.data
      base64 = await Task.detached(priority: .userInitiated) {
        data.base64EncodedString()
      }.value
    } else {
      base64 = nil
    }

    return ProgrammaticScreenshotResult(
      path: output.fileURL?.path,
      mimeType: output.mimeType,
      format: output.fileExtension,
      width: output.width,
      height: output.height,
      scaleFactor: Double(output.scaleFactor),
      byteCount: output.data.count,
      imageBase64: base64
    )
  }

  // MARK: - Recording Lifecycle

  func startRecording(
    _ request: ProgrammaticRecordingStartRequest
  ) async throws -> ProgrammaticRecordingStartResult {
    var options = ReproRecordingController.Options()
    options.title = request.title
    options.display = try resolveDisplayOption(display: request.display, displayID: request.displayID)
    options.window = request.window
    options.windowID = request.windowID
    options.rect = request.rect?.cgRect
    options.fps = request.fps
    options.quality = request.quality
    options.codec = request.codec
    options.systemAudio = request.systemAudio ?? false
    options.showCursor = request.showCursor ?? true
    options.showControlsPanel = request.showControlsPanel ?? false
    options.fastStart = request.fastStart ?? true
    options.inputSourceMode = request.inputSourceMode ?? .hardware
    options.exceptedWindowIDs = request.exceptedWindowIDs.map(Set.init)
    options.waitForFirstFrame = request.waitForFirstFrame ?? true
    options.allowPermissionPrompt = false
    if let maxSeconds = request.maxSeconds {
      options.maxSeconds = maxSeconds
    }
    options.note = request.note
    if let workspaces = request.workspaces {
      options.workspaces = Set(workspaces)
    }

    if request.headlessURL != nil || request.cdpEndpoint != nil {
      options.browser = try buildBrowserOptions(from: request)
    }

    let actor = ReproActor(
      label: request.actorLabel?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        ? request.actorLabel!
        : "Agent",
      isAgent: true
    )

    let session = try await reproController.start(options, origin: .agent, actor: actor)
    let browserInfo = reproController.browserInfo
    let activeRect = recordingManager.activeRecordingRect
    let captureRect: ProgrammaticRect? = (browserInfo == nil && activeRect.width > 0 && activeRect.height > 0)
      ? ProgrammaticRect(activeRect)
      : nil

    return ProgrammaticRecordingStartResult(
      sessionID: session.id.uuidString,
      title: session.title,
      capture: session.capture,
      startedAt: session.createdAt,
      captureRect: captureRect,
      isBrowser: browserInfo != nil,
      browserEndpoint: browserInfo?.endpoint.absoluteString,
      browserPageID: browserInfo?.pageID
    )
  }

  func stopRecording() async throws -> ProgrammaticRecordingStopResult {
    if reproController.ownsRecording {
      let saved = try await reproController.stop()
      return ProgrammaticRecordingStopResult(
        sessionID: saved.id.uuidString,
        title: saved.title,
        status: saved.status.rawValue,
        duration: saved.duration,
        videoPath: saved.videoPath,
        logFile: saved.logFile,
        lineCount: saved.lineCount,
        errorCount: saved.errorCount,
        warningCount: saved.warningCount,
        markerCount: saved.markers.count
      )
    }

    if recordingManager.isActive {
      let duration = Double(recordingManager.elapsedSeconds)
      let url = await recordingManager.stopRecording()
      return ProgrammaticRecordingStopResult(
        sessionID: nil,
        title: nil,
        status: url != nil ? ReproStatus.ready.rawValue : ReproStatus.failed.rawValue,
        duration: duration,
        videoPath: url?.path,
        logFile: nil,
        lineCount: 0,
        errorCount: 0,
        warningCount: 0,
        markerCount: 0
      )
    }

    throw CinderdeckRuntimeError.notFound("No active recording to stop")
  }

  func cancelRecording() async throws -> ProgrammaticRecordingCancelResult {
    if reproController.ownsRecording {
      let id = reproController.activeID?.uuidString
      await reproController.cancel()
      return ProgrammaticRecordingCancelResult(cancelled: true, sessionID: id)
    }

    if recordingManager.isActive {
      await recordingManager.cancelRecording()
      return ProgrammaticRecordingCancelResult(cancelled: true, sessionID: nil)
    }

    return ProgrammaticRecordingCancelResult(cancelled: false, sessionID: nil)
  }

  func pauseRecording() async throws -> ProgrammaticRecordingStatus {
    guard reproController.ownsRecording || recordingManager.isActive else {
      throw CinderdeckRuntimeError.notFound("No active recording to pause")
    }
    if reproController.ownsRecording {
      await reproController.setPaused(true)
    } else {
      recordingManager.pauseRecording()
    }
    return status()
  }

  func resumeRecording() async throws -> ProgrammaticRecordingStatus {
    guard reproController.ownsRecording || recordingManager.isActive else {
      throw CinderdeckRuntimeError.notFound("No active recording to resume")
    }
    if reproController.ownsRecording {
      await reproController.setPaused(false)
    } else {
      recordingManager.resumeRecording()
    }
    return status()
  }

  // MARK: - Markers & Logs

  func mark(_ request: ProgrammaticMarkRequest) async throws -> ProgrammaticMarkResult {
    let trimmed = request.label.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw CinderdeckRuntimeError.invalid("Marker label must not be empty")
    }
    let result = try await reproRecorder.mark(
      label: trimmed,
      detail: request.detail,
      outcome: request.outcome,
      kind: request.kind ?? .note,
      by: request.by ?? "Agent",
      to: request.sessionQuery
    )
    return ProgrammaticMarkResult(
      sessionID: result.sessionID.uuidString,
      marker: result.marker
    )
  }

  func appendLogs(_ request: ProgrammaticAppendLogsRequest) async throws -> ProgrammaticAppendLogsResult {
    let entries = request.lines.map {
      ReproRecorder.ExternalLine(text: $0.text, at: $0.at, level: $0.level)
    }
    let added = try await reproRecorder.append(entries, source: request.source, to: request.sessionQuery)
    return ProgrammaticAppendLogsResult(
      sessionID: added.sessionID.uuidString,
      linesAdded: added.linesAdded
    )
  }

  // MARK: - Synthetic Telemetry Injection

  func injectTelemetry(_ request: ProgrammaticTelemetryEvent) {
    if reproController.browserInfo != nil {
      _ = reproController.forwardBrowserTelemetry { browser in
        switch request.kind {
        case .pointer:
          if let normalized = request.normalizedPoint?.cgPoint {
            await browser.injectPointer(normalizedPoint: normalized, isInside: request.isInside ?? true)
          }
        case .click:
          if let normalized = request.normalizedPoint?.cgPoint {
            await browser.injectClick(
              normalizedPoint: normalized,
              button: request.button ?? "left",
              clickCount: request.clickCount ?? 1,
              label: request.label,
              targetRect: request.targetNormalizedRect
            )
          } else if let rect = request.targetNormalizedRect {
            await browser.injectClick(
              normalizedPoint: CGPoint(x: rect.x + rect.width * 0.5, y: rect.y + rect.height * 0.5),
              button: request.button ?? "left",
              clickCount: request.clickCount ?? 1,
              label: request.label,
              targetRect: rect
            )
          }
        case .keystroke:
          if let display = request.display {
            await browser.injectKeystroke(display: display, key: request.key, modifiers: request.modifiers)
          }
        case .focus:
          if let rect = request.normalizedRect {
            await browser.injectFocus(rect: rect, label: request.label, zoomLevel: request.zoomLevel)
          }
        }
      }
      return
    }

    switch request.kind {
    case .pointer:
      recordingManager.injectSyntheticPointer(
        screenPoint: request.screenPoint?.cgPoint,
        normalizedPoint: request.normalizedPoint?.cgPoint,
        isInside: request.isInside ?? true
      )
    case .click:
      recordingManager.injectSyntheticClick(
        screenPoint: request.screenPoint?.cgPoint,
        normalizedPoint: request.normalizedPoint?.cgPoint,
        button: request.button ?? "left",
        clickCount: request.clickCount ?? 1,
        label: request.label,
        targetScreenRect: request.targetScreenRect?.cgRect,
        targetNormalizedRect: request.targetNormalizedRect
      )
    case .keystroke:
      if let display = request.display {
        recordingManager.injectSyntheticKeystroke(
          display: display,
          key: request.key,
          modifiers: request.modifiers
        )
      }
    case .focus:
      recordingManager.injectSyntheticFocusTarget(
        screenRect: request.screenRect?.cgRect,
        normalizedRect: request.normalizedRect,
        label: request.label,
        zoomLevel: request.zoomLevel
      )
    }
  }

  // MARK: - Private Resolution Helpers

  private func resolveScreenshotTarget(
    _ request: ProgrammaticScreenshotRequest
  ) async throws -> ProgrammaticCaptureTarget {
    if let windowID = request.windowID {
      return .window(windowID)
    }

    if let windowQuery = request.window?.trimmingCharacters(in: .whitespacesAndNewlines), !windowQuery.isEmpty {
      let matches = try await listWindows(
        query: windowQuery,
        includeOffscreen: false,
        excludeOwnApplication: request.excludeOwnApplication ?? true
      )
      guard let match = matches.first else {
        throw CinderdeckRuntimeError.notFound("No visible window matches \"\(windowQuery)\"")
      }
      return .window(match.windowID)
    }

    if let rect = request.rect {
      guard rect.width > 0, rect.height > 0 else {
        throw CinderdeckRuntimeError.invalid("Screenshot rect width and height must be positive")
      }
      return .area(rect.cgRect)
    }

    if let displayID = request.displayID {
      return .display(displayID)
    }

    if let displaySpec = request.display?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !displaySpec.isEmpty {
      if displaySpec == "main" {
        return .fullscreen(displayID: CGMainDisplayID())
      }
      let screens = NSScreen.screens
      guard let index = Int(displaySpec), (1...screens.count).contains(index),
            let displayID = screens[index - 1].displayID else {
        throw CinderdeckRuntimeError.invalid("display must be \"main\" or 1–\(screens.count)")
      }
      return .display(displayID)
    }

    if request.target == .window {
      throw CinderdeckRuntimeError.invalid("window target requires windowID or window query")
    }
    if request.target == .area {
      throw CinderdeckRuntimeError.invalid("area target requires rect")
    }

    return .fullscreen(displayID: nil)
  }

  private func resolveImageFormat(_ raw: String?, quality: CGFloat) throws -> ImageFormat {
    guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !normalized.isEmpty else {
      return .png
    }
    switch normalized {
    case "png":
      return .png
    case "jpg", "jpeg":
      return .jpeg(quality: quality)
    case "webp":
      return .webp
    default:
      throw CinderdeckRuntimeError.invalid("Unsupported screenshot format \"\(normalized)\". Use png, jpeg, or webp.")
    }
  }

  private func resolveDisplayOption(display: String?, displayID: CGDirectDisplayID?) throws -> String? {
    if let displayID {
      let screens = NSScreen.screens
      guard let idx = screens.firstIndex(where: { $0.displayID == displayID }) else {
        throw CinderdeckRuntimeError.notFound("Display \(displayID) was not found")
      }
      return "\(idx + 1)"
    }
    return display
  }

  private func buildBrowserOptions(from request: ProgrammaticRecordingStartRequest) throws -> BrowserReproOptions {
    var options = BrowserReproOptions()
    if let headlessURL = request.headlessURL {
      options.url = try BrowserReproOptions.navigationURL(headlessURL)
    }
    if let rawEndpoint = request.cdpEndpoint {
      guard let url = URL(string: rawEndpoint),
            ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
            url.host != nil,
            url.user == nil,
            url.password == nil,
            url.query == nil,
            url.fragment == nil
      else {
        throw CinderdeckRuntimeError.invalid("cdpEndpoint must be an HTTP debugging endpoint, e.g. http://127.0.0.1:9222")
      }
      options.endpoint = url
    }
    guard options.url != nil || options.endpoint != nil else {
      throw CinderdeckRuntimeError.invalid("Pass headlessURL or cdpEndpoint for browser recording")
    }
    guard options.url == nil || options.endpoint == nil else {
      throw CinderdeckRuntimeError.invalid("Pass headlessURL or cdpEndpoint, not both")
    }
    options.pageID = request.pageID
    options.executable = request.browserExecutable
    if let w = request.browserWidth {
      guard (240...3840).contains(w) else { throw CinderdeckRuntimeError.invalid("browserWidth must be 240...3840") }
      options.width = w
    }
    if let h = request.browserHeight {
      guard (240...3840).contains(h) else { throw CinderdeckRuntimeError.invalid("browserHeight must be 240...3840") }
      options.height = h
    }
    if let scale = request.deviceScaleFactor {
      guard (1.0...2.0).contains(scale) else { throw CinderdeckRuntimeError.invalid("deviceScaleFactor must be 1...2") }
      options.deviceScaleFactor = scale >= 1.5 ? 2.0 : 1.0
    }
    if let q = request.jpegQuality {
      guard (30...95).contains(q) else { throw CinderdeckRuntimeError.invalid("jpegQuality must be 30...95") }
      options.jpegQuality = q
    }
    options.codec = request.codec ?? .auto
    options.fastStart = request.fastStart ?? true
    return options
  }
}
