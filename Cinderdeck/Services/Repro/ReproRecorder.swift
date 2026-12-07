import AVFoundation
import Combine
import Foundation

extension ReproLogScope {
  static func load(from defaults: UserDefaults) -> ReproLogScope {
    // Default to capturing T3 runtime logs when not explicitly disabled.
    guard let mode = defaults.string(forKey: PreferencesKeys.reproLogScope) else {
      return .running
    }
    return ReproLogScope(mode: mode, workspaces: defaults.stringArray(forKey: PreferencesKeys.reproLogWorkspaces))
  }

  func save(to defaults: UserDefaults) {
    defaults.set(mode, forKey: PreferencesKeys.reproLogScope)
    defaults.set(workspaces, forKey: PreferencesKeys.reproLogWorkspaces)
  }
}

/// Request metadata for a screen or CDP browser recording with synchronized logs.
struct ReproRequest: Sendable {
  var id = UUID()
  var title: String?
  var origin: ReproOrigin
  var actor: ReproActor
  var workspaces: Set<String>?
  var capture: String?
  var note: String?
  var requestedAt = Date()
}

/// Captures synchronized live terminal & preview browser logs from the embedded T3 runtime
/// (plus standalone CDP browser capture) alongside macOS screen recordings.
@MainActor
final class ReproRecorder: ObservableObject {
  static let shared = ReproRecorder(
    store: .shared,
    events: ScreenRecordingManager.shared.lifecycle.eraseToAnyPublisher()
  )

  struct Live: Equatable {
    var id: UUID
    var title: String
    var origin: ReproOrigin
    var actor: String
    var startedAt: Date
    var lines = 0
    var errors = 0
    var warnings = 0
    var sources = 0
    var markers = 0
    var lastError: String?
    var workspaces: [String] = []
    var isPaused = false
    var isFinalizing = false
  }

  struct ExternalLine: Sendable {
    var text: String
    var at: Date?
    var level: ReproLogLevel?
  }

  struct Added: Sendable {
    var sessionID: UUID
    var linesAdded: Int
  }

  static let lineLimit = 250_000
  static let externalBatchLimit = 1_000
  static let preRoll: TimeInterval = 3
  static let postRoll: TimeInterval = 1.5
  static let lateWindow: TimeInterval = 120
  private static let titleFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.dateFormat = "MMM d, HH:mm"
    return formatter
  }()

  @Published private(set) var live: Live?
  @Published private(set) var sessions: [ReproSession] = []
  @Published private(set) var lastError: String?
  @Published private(set) var scope: ReproLogScope

  var onSaved: ((ReproSession) -> Void)?

  let store: ReproStore
  private let defaults: UserDefaults
  private let isTemporary: (URL) -> Bool
  private var subscriptions = Set<AnyCancellable>()
  private var started = false
  private var browserCapture = false

  private var request: ReproRequest?
  private var session: ReproSession?
  private var clock: ReproClock?
  private var lines: [ReproLogLine] = []
  private var sourceIndex: [String: ReproSource] = [:]
  private var nextLineID = 1
  private var stopRequested = false
  private var failureReason: String?
  private var finishing = Set<UUID>()
  private var saveWaiters: [UUID: [CheckedContinuation<ReproSession?, Never>]] = [:]

  init(
    store: ReproStore,
    events: AnyPublisher<RecordingLifecycleEvent, Never>,
    defaults: UserDefaults = .standard,
    isTemporary: ((URL) -> Bool)? = nil
  ) {
    self.store = store
    self.defaults = defaults
    self.scope = ReproLogScope.load(from: defaults)
    self.isTemporary = isTemporary ?? { url in
      TempCaptureManager.shared.isTempFile(url)
    }

    events
      .receive(on: DispatchQueue.main)
      .sink { [weak self] event in
        self?.handleRecordingEvent(event)
      }
      .store(in: &subscriptions)
  }

  func start() {
    guard !started else { return }
    started = true
    sessions = store.loadSessions()
  }

  var isCapturing: Bool { session != nil }
  var activeSessionID: UUID? { session?.id }
  var stoppingSessionID: UUID? { stopRequested ? session?.id : nil }
  var logsNextToVideo: Bool { defaults.object(forKey: PreferencesKeys.reproLogNextToVideo) as? Bool ?? true }
  var now: Double { clock?.position(at: Date()).t ?? 0 }

  func setScope(_ scope: ReproLogScope) {
    self.scope = scope
    scope.save(to: defaults)
  }

  func expect(_ request: ReproRequest) { self.request = request }
  func clearExpectation(_ id: UUID) { if request?.id == id { request = nil } }

  func beginBrowser(_ request: ReproRequest, at date: Date) {
    browserCapture = true
    begin(request: request, at: date)
  }

  func browserEvent(_ event: RecordingLifecycleEvent, id: UUID) {
    guard session?.id == id else { return }
    handleRecordingEvent(event, fromBrowser: true)
  }

  func captureFailed(_ reason: String) {
    failureReason = reason
    lastError = reason
  }

  // MARK: - Runtime Log Ingestion (T3 Code terminals & preview browser)

  func appendRuntimeLog(_ payload: CinderdeckRuntimeReproLogPayload) {
    guard session != nil, let clock else { return }
    let text = payload.text.trimmingCharacters(in: .newlines)
    guard !text.isEmpty else { return }
    let timestamp = Date(timeIntervalSince1970: payload.timestampMs / 1000.0)
    let sourceKind: ReproSource.Kind = payload.sourceKind == "browser" ? .external : .service
    let workspaceLabel = payload.project ?? (payload.sourceKind == "browser" ? "Preview" : "Terminal")
    let sourceID = "\(payload.sourceKind):\(payload.source)"
    let source = ensureSource(
      id: sourceID,
      workspaceID: workspaceLabel.lowercased(),
      workspaceName: workspaceLabel,
      name: payload.source,
      kind: sourceKind
    )
    let level = ReproLogLevel(rawValue: payload.level) ?? ReproLogLevel.classify(text)
    appendLine(text: text, source: source, clock: clock, at: timestamp, level: level)
  }

  @discardableResult
  func appendExternal(_ entries: [ExternalLine], source name: String) throws -> Int {
    guard session != nil, let clock else {
      throw CinderdeckRuntimeError.notFound("No active recording to append logs to")
    }
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let sourceName = cleanName.isEmpty ? "external" : cleanName
    let source = ensureSource(
      id: "external:\(sourceName)",
      workspaceID: "browser",
      workspaceName: "Browser",
      name: sourceName,
      kind: .external
    )
    var added = 0
    for entry in entries.prefix(Self.externalBatchLimit) {
      let text = entry.text.trimmingCharacters(in: .newlines)
      guard !text.isEmpty else { continue }
      let at = entry.at ?? Date()
      let level = entry.level ?? ReproLogLevel.classify(text)
      appendLine(text: text, source: source, clock: clock, at: at, level: level)
      added += 1
    }
    return added
  }

  func append(_ entries: [ExternalLine], source name: String, to query: String? = nil) async throws -> Added {
    guard let id = session?.id else {
      throw CinderdeckRuntimeError.notFound("No active recording to append logs to")
    }
    let count = try appendExternal(entries, source: name)
    return Added(sessionID: id, linesAdded: count)
  }

  @discardableResult
  func addMarker(
    label: String,
    detail: String? = nil,
    outcome: ReproMarker.Outcome? = nil,
    kind: ReproMarker.Kind = .note,
    by actor: String? = nil
  ) throws -> ReproMarker {
    guard var current = session, let clock else {
      throw CinderdeckRuntimeError.notFound("No recording is active")
    }
    let at = Date()
    let pos = clock.position(at: at)
    let marker = ReproMarker(
      t: pos.t,
      at: at,
      kind: kind,
      label: label,
      detail: detail,
      outcome: outcome,
      by: actor
    )
    current.markers.append(marker)
    session = current
    live?.markers = current.markers.count
    return marker
  }

  // MARK: - Recording Lifecycle

  private func handleRecordingEvent(_ event: RecordingLifecycleEvent, fromBrowser: Bool = false) {
    if browserCapture && !fromBrowser { return }
    switch event {
    case .started(let date):
      guard session == nil else { return }
      if let pending = request {
        request = nil
        begin(request: pending, at: date)
      } else if !scope.isOff {
        let autoRequest = ReproRequest(
          title: nil,
          origin: .recording,
          actor: .user,
          workspaces: nil,
          capture: nil,
          note: nil
        )
        begin(request: autoRequest, at: date)
      }

    case .firstFrame(let date):
      clock?.firstFrame(at: date)

    case .paused(let date):
      clock?.pause(at: date)
      live?.isPaused = true

    case .resumed(let date):
      clock?.resume(at: date)
      live?.isPaused = false

    case .interrupted(_, let reason):
      captureFailed(reason)

    case .stopping(let date):
      guard session != nil else { return }
      stopRequested = true
      clock?.stop(at: date)
      live?.isFinalizing = true
      CinderdeckRuntimeController.shared.setReproLogStreaming(active: false)

    case .finished(let videoURL):
      finish(videoURL: videoURL, cancelled: false)

    case .noVideo:
      finish(videoURL: nil, cancelled: false)

    case .cancelled:
      finish(videoURL: nil, cancelled: true)
    }
  }

  private func begin(request: ReproRequest, at date: Date) {
    let title = request.title?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedTitle = (title?.isEmpty == false) ? title! : "Recording \(Self.titleFormatter.string(from: date))"
    let newSession = ReproSession(
      id: request.id,
      title: resolvedTitle,
      status: .recording,
      origin: request.origin,
      createdAt: date,
      capture: request.capture,
      actor: request.actor,
      selectedWorkspaceIDs: request.workspaces.map { Array($0).sorted() }
    )
    session = newSession
    clock = ReproClock(start: date)
    lines = []
    sourceIndex = [:]
    nextLineID = 1
    stopRequested = false
    failureReason = nil
    lastError = nil
    live = Live(
      id: newSession.id,
      title: newSession.title,
      origin: newSession.origin,
      actor: newSession.actor.label,
      startedAt: date
    )
    if let note = request.note, !note.isEmpty {
      _ = try? addMarker(label: note, kind: .note, by: request.actor.label)
    }
    CinderdeckRuntimeController.shared.setReproLogStreaming(active: true)
  }

  private func finish(videoURL: URL?, cancelled: Bool) {
    CinderdeckRuntimeController.shared.setReproLogStreaming(active: false)
    guard var finishedSession = session else {
      browserCapture = false
      return
    }
    let finishedLines = lines
    let finishedClock = clock
    let reason = failureReason
    let sessionID = finishedSession.id
    let origin = finishedSession.origin

    session = nil
    clock = nil
    lines = []
    sourceIndex = [:]
    stopRequested = false
    failureReason = nil
    browserCapture = false
    live = nil

    if cancelled {
      try? store.delete(sessionID)
      resolveWaiters(for: sessionID, with: nil)
      return
    }

    // For ordinary recordings without logs or markers, skip saving an empty repro sidecar.
    if origin == .recording && finishedLines.isEmpty && finishedSession.markers.isEmpty {
      resolveWaiters(for: sessionID, with: nil)
      return
    }

    finishedSession.endedAt = Date()
    finishedSession.clock = finishedClock
    finishedSession.duration = finishedClock?.duration ?? 0
    finishedSession.videoPath = videoURL?.standardizedFileURL.path
    finishedSession.videoBookmark = videoURL.flatMap { try? $0.bookmarkData(options: .minimalBookmark) }
    finishedSession.status = reason == nil ? .ready : .failed
    finishedSession.lineCount = finishedLines.count
    finishedSession.errorCount = finishedLines.filter { $0.level == .error }.count
    finishedSession.warningCount = finishedLines.filter { $0.level == .warning }.count
    finishedSession.firstErrorLine = finishedLines.first(where: { $0.level == .error })?.id

    finishing.insert(sessionID)
    let store = self.store
    let writeSidecar = logsNextToVideo && videoURL.map { !isTemporary($0) } == true

    Task.detached(priority: .utility) {
      var saved = finishedSession
      do {
        try store.prepare(saved.id)
        try store.rewriteLines(finishedLines, id: saved.id)
        let logText = ReproReport.logFile(saved, lines: finishedLines, videoName: videoURL?.lastPathComponent)
        if writeSidecar, let videoURL {
          let sidecarURL = videoURL.deletingPathExtension().appendingPathExtension("log")
          try? logText.write(to: sidecarURL, atomically: true, encoding: .utf8)
          saved.logFile = sidecarURL.path
        } else {
          let internalLog = store.folder(saved.id).appendingPathComponent("recording.log")
          try? logText.write(to: internalLog, atomically: true, encoding: .utf8)
          saved.logFile = internalLog.path
        }
        try store.save(saved)
      } catch {
        // Persist best effort.
      }
      let finalSession = saved
      await MainActor.run { [weak self] in
        guard let self else { return }
        self.finishing.remove(sessionID)
        self.sessions.removeAll { $0.id == sessionID }
        self.sessions.insert(finalSession, at: 0)
        self.onSaved?(finalSession)
        self.resolveWaiters(for: sessionID, with: finalSession)
      }
    }
  }

  private func ensureSource(
    id: String,
    workspaceID: String,
    workspaceName: String,
    name: String,
    kind: ReproSource.Kind
  ) -> ReproSource {
    if let existing = sourceIndex[id] { return existing }
    let created = ReproSource(
      id: id,
      kind: kind,
      workspace: workspaceID,
      workspaceName: workspaceName,
      name: name
    )
    sourceIndex[id] = created
    session?.sources.append(created)
    live?.sources = sourceIndex.count
    if let live, !live.workspaces.contains(workspaceName) {
      self.live?.workspaces.append(workspaceName)
    }
    return created
  }

  private func appendLine(
    text: String,
    source: ReproSource,
    clock: ReproClock,
    at timestamp: Date,
    level: ReproLogLevel
  ) {
    guard lines.count < Self.lineLimit else {
      session?.truncated = true
      return
    }
    let pos = clock.position(at: timestamp)
    let line = ReproLogLine(
      id: nextLineID,
      t: pos.t,
      at: timestamp,
      source: source.id,
      text: text,
      level: level,
      offscreen: !pos.visible
    )
    nextLineID += 1
    lines.append(line)
    live?.lines = lines.count
    if level == .error {
      live?.errors += 1
      live?.lastError = text
    } else if level == .warning {
      live?.warnings += 1
    }
  }

  private func resolveWaiters(for id: UUID, with session: ReproSession?) {
    guard let waiters = saveWaiters.removeValue(forKey: id) else { return }
    for waiter in waiters { waiter.resume(returning: session) }
  }

  // MARK: - Queries & Maintenance

  func waitUntilSaved(_ id: UUID) async -> ReproSession? {
    if let existing = sessions.first(where: { $0.id == id }), !finishing.contains(id), session?.id != id {
      return existing
    }
    guard session?.id == id || finishing.contains(id) else {
      return sessions.first(where: { $0.id == id })
    }
    return await withCheckedContinuation { continuation in
      saveWaiters[id, default: []].append(continuation)
    }
  }

  func isRecordingOrSaving(_ id: UUID) -> Bool {
    session?.id == id || finishing.contains(id)
  }

  func current(_ id: UUID) -> ReproSession? {
    if session?.id == id { return session }
    return sessions.first(where: { $0.id == id })
  }

  func resolve(_ query: String?) throws -> ReproSession {
    guard let query, !query.isEmpty else {
      if let active = session { return active }
      if let latest = sessions.first { return latest }
      throw CinderdeckRuntimeError.notFound("No saved recordings with logs found")
    }
    if let uuid = UUID(uuidString: query), let found = current(uuid) { return found }
    let prefix = query.lowercased()
    if let found = sessions.first(where: { $0.id.uuidString.lowercased().hasPrefix(prefix) }) {
      return found
    }
    throw CinderdeckRuntimeError.notFound("No recording found matching \(query)")
  }

  func session(forVideo url: URL) -> ReproSession? {
    let target = url.standardizedFileURL.resolvingSymlinksInPath().path
    return sessions.first { session in
      guard let path = session.videoPath else { return false }
      return URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path == target
    }
  }

  func lines(for id: UUID) async -> [ReproLogLine] {
    if session?.id == id { return lines }
    let store = self.store
    return await Task.detached(priority: .userInitiated) {
      store.loadLines(id)
    }.value
  }

  func logFileURL(for session: ReproSession) async -> URL? {
    if let path = session.logFile, FileManager.default.fileExists(atPath: path) {
      return URL(fileURLWithPath: path)
    }
    let fallback = store.folder(session.id).appendingPathComponent("recording.log")
    if FileManager.default.fileExists(atPath: fallback.path) { return fallback }
    return nil
  }

  func logText(for session: ReproSession) async -> String {
    let loaded = await lines(for: session.id)
    return ReproReport.logFile(session, lines: loaded, videoName: session.videoURL?.lastPathComponent)
  }

  func videoMoved(from source: URL, to destination: URL) {
    let sourcePath = source.standardizedFileURL.resolvingSymlinksInPath().path
    guard let index = sessions.firstIndex(where: {
      $0.videoPath.map { URL(fileURLWithPath: $0).standardizedFileURL.resolvingSymlinksInPath().path } == sourcePath
    }) else { return }
    var updated = sessions[index]
    updated.videoPath = destination.standardizedFileURL.path
    updated.videoBookmark = try? destination.bookmarkData(options: .minimalBookmark)
    if logsNextToVideo, !isTemporary(destination), let existingLog = updated.logFile,
       FileManager.default.fileExists(atPath: existingLog) {
      let sidecar = destination.deletingPathExtension().appendingPathExtension("log")
      if existingLog != sidecar.path {
        try? FileManager.default.copyItem(atPath: existingLog, toPath: sidecar.path)
        updated.logFile = sidecar.path
      }
    }
    sessions[index] = updated
    try? store.save(updated)
  }

  func rename(_ id: UUID, to title: String) {
    guard let index = sessions.firstIndex(where: { $0.id == id }) else { return }
    sessions[index].title = title
    try? store.save(sessions[index])
  }

  func delete(_ id: UUID) throws {
    try store.delete(id)
    sessions.removeAll { $0.id == id }
  }
}
