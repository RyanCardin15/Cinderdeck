//
//  RecordingMetadata.swift
//  Cinderdeck
//
//  Internal metadata for recordings that need editor-only context.
//

import CoreGraphics
import Foundation
import os.log

private let recordingMetadataLogger = Logger(subsystem: "Cinderdeck", category: "RecordingMetadata")

nonisolated struct RecordedMouseSample: Codable, Equatable, Sendable {
  var time: TimeInterval
  var normalizedX: CGFloat
  var normalizedY: CGFloat
  var isInsideCapture: Bool

  var normalizedPoint: CGPoint {
    CGPoint(x: normalizedX, y: normalizedY)
  }
}

nonisolated enum RecordingCoordinateSpace: String, Codable, Sendable {
  case bottomLeftNormalized
  case topLeftNormalized
}

nonisolated enum RecordingAudioSourceTrackRole: String, Codable, Equatable, Sendable {
  case systemAudio
  case microphone

  static func roles(capturesSystemAudio: Bool, capturesMicrophone: Bool) -> [RecordingAudioSourceTrackRole] {
    var roles: [RecordingAudioSourceTrackRole] = []
    if capturesSystemAudio {
      roles.append(.systemAudio)
    }
    if capturesMicrophone {
      roles.append(.microphone)
    }
    return roles
  }
}

nonisolated struct RecordingAudioSourceTrack: Codable, Equatable, Sendable {
  var trackID: Int
  var role: RecordingAudioSourceTrackRole
}

nonisolated enum RecordingInputSourceMode: String, Codable, Equatable, Sendable {
  case hardware
  case synthetic
  case hybrid
}

nonisolated struct RecordedNormalizedRect: Codable, Equatable, Sendable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

nonisolated struct RecordedClickEvent: Codable, Equatable, Sendable {
  let time: Double
  let normalizedX: Double
  let normalizedY: Double
  let button: String
  let clickCount: Int
  let label: String?
  let targetRect: RecordedNormalizedRect?
}

nonisolated struct RecordedKeystrokeEvent: Codable, Equatable, Sendable {
  let time: Double
  let display: String
  let key: String?
  let modifiers: [String]?
}

nonisolated struct RecordedFocusEvent: Codable, Equatable, Sendable {
  let time: Double
  let rect: RecordedNormalizedRect
  let label: String?
  let zoomLevel: Double?
}

nonisolated struct RecordingMetadata: Codable, Equatable, Sendable {
  static let currentVersion = 6
  static let currentSchemaVersion = 6

  var version: Int
  var coordinateSpace: RecordingCoordinateSpace
  var captureSize: CGSize
  var samplesPerSecond: Int
  var mouseSamples: [RecordedMouseSample]
  var audioSourceURL: URL?
  var audioSourceTrackRoles: [RecordingAudioSourceTrackRole]
  var audioSourceTracks: [RecordingAudioSourceTrack]
  var clickEvents: [RecordedClickEvent]?
  var keystrokeEvents: [RecordedKeystrokeEvent]?
  var focusEvents: [RecordedFocusEvent]?
  var inputSourceMode: RecordingInputSourceMode?

  init(
    version: Int = RecordingMetadata.currentVersion,
    coordinateSpace: RecordingCoordinateSpace = .topLeftNormalized,
    captureSize: CGSize,
    samplesPerSecond: Int,
    mouseSamples: [RecordedMouseSample],
    audioSourceURL: URL? = nil,
    audioSourceTrackRoles: [RecordingAudioSourceTrackRole] = [],
    audioSourceTracks: [RecordingAudioSourceTrack] = [],
    clickEvents: [RecordedClickEvent]? = nil,
    keystrokeEvents: [RecordedKeystrokeEvent]? = nil,
    focusEvents: [RecordedFocusEvent]? = nil,
    inputSourceMode: RecordingInputSourceMode? = nil
  ) {
    self.version = version
    self.coordinateSpace = coordinateSpace
    self.captureSize = captureSize
    self.samplesPerSecond = samplesPerSecond
    self.mouseSamples = mouseSamples
    self.audioSourceURL = audioSourceURL
    self.audioSourceTrackRoles = audioSourceTrackRoles
    self.audioSourceTracks = audioSourceTracks
    self.clickEvents = clickEvents
    self.keystrokeEvents = keystrokeEvents
    self.focusEvents = focusEvents
    self.inputSourceMode = inputSourceMode
  }

  private enum CodingKeys: String, CodingKey {
    case version
    case coordinateSpace
    case captureSize
    case samplesPerSecond
    case mouseSamples
    case audioSourceURL
    case audioSourceTrackRoles
    case audioSourceTracks
    case clickEvents
    case keystrokeEvents
    case focusEvents
    case inputSourceMode
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let decodedVersion = try container.decodeIfPresent(Int.self, forKey: .version) ?? 1
    let decodedCoordinateSpace = try container.decodeIfPresent(
      RecordingCoordinateSpace.self,
      forKey: .coordinateSpace
    )

    version = decodedVersion
    coordinateSpace = decodedCoordinateSpace ?? (
      decodedVersion >= 2
        ? .topLeftNormalized
        : .bottomLeftNormalized
    )
    captureSize = try container.decode(CGSize.self, forKey: .captureSize)
    samplesPerSecond = try container.decode(Int.self, forKey: .samplesPerSecond)
    mouseSamples = try container.decode([RecordedMouseSample].self, forKey: .mouseSamples)
    audioSourceURL = try container.decodeIfPresent(URL.self, forKey: .audioSourceURL)
    audioSourceTrackRoles = try container.decodeIfPresent(
      [RecordingAudioSourceTrackRole].self,
      forKey: .audioSourceTrackRoles
    ) ?? []
    audioSourceTracks = try container.decodeIfPresent(
      [RecordingAudioSourceTrack].self,
      forKey: .audioSourceTracks
    ) ?? []
    clickEvents = try container.decodeIfPresent([RecordedClickEvent].self, forKey: .clickEvents)
    keystrokeEvents = try container.decodeIfPresent([RecordedKeystrokeEvent].self, forKey: .keystrokeEvents)
    focusEvents = try container.decodeIfPresent([RecordedFocusEvent].self, forKey: .focusEvents)
    inputSourceMode = try container.decodeIfPresent(RecordingInputSourceMode.self, forKey: .inputSourceMode)
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(version, forKey: .version)
    try container.encode(coordinateSpace, forKey: .coordinateSpace)
    try container.encode(captureSize, forKey: .captureSize)
    try container.encode(samplesPerSecond, forKey: .samplesPerSecond)
    try container.encode(mouseSamples, forKey: .mouseSamples)
    try container.encodeIfPresent(audioSourceURL, forKey: .audioSourceURL)
    if !audioSourceTrackRoles.isEmpty {
      try container.encode(audioSourceTrackRoles, forKey: .audioSourceTrackRoles)
    }
    if !audioSourceTracks.isEmpty {
      try container.encode(audioSourceTracks, forKey: .audioSourceTracks)
    }
    try container.encodeIfPresent(clickEvents, forKey: .clickEvents)
    try container.encodeIfPresent(keystrokeEvents, forKey: .keystrokeEvents)
    try container.encodeIfPresent(focusEvents, forKey: .focusEvents)
    try container.encodeIfPresent(inputSourceMode, forKey: .inputSourceMode)
  }
}

@MainActor
enum RecordingMetadataStore {
  private nonisolated struct StoreLocation: Sendable {
    let entriesURL: URL
    let indexURL: URL
    let audioSourcesURL: URL
  }

  private nonisolated struct MetadataIndex: Codable, Sendable {
    var entries: [MetadataIndexEntry] = []
  }

  private nonisolated struct MetadataIndexEntry: Codable, Equatable, Sendable {
    var id: UUID
    var lastKnownPath: String
    var bookmarkData: Data
    var staleSince: Date?
  }

  private enum CleanupDisposition {
    case keep(MetadataIndexEntry)
    case delete
  }

  private static let appSupportFolderName = "Cinderdeck"
  private static let capturesFolderName = "Captures"
  private static let storeFolderName = "RecordingMetadata"
  private static let entriesFolderName = "Entries"
  private static let audioSourcesFolderName = "AudioSources"
  private static let indexFileName = "index.json"
  private static let metadataFileExtension = "json"
  private static let legacySidecarExtension = "cinderdeck-recording.json"
  private static let orphanGracePeriod: TimeInterval = 24 * 60 * 60

  private enum StoreLayout {
    case unified
    case legacy

    var pathComponents: [String] {
      switch self {
      case .unified:
        return [RecordingMetadataStore.capturesFolderName, RecordingMetadataStore.storeFolderName]
      case .legacy:
        return [RecordingMetadataStore.storeFolderName]
      }
    }
  }

  static func load(for videoURL: URL) -> RecordingMetadata? {
    do {
      let unifiedLocation = try requiredStoreLocation()
      var unifiedIndex = loadIndex(from: unifiedLocation)

      if let metadata = try loadStoredMetadata(
        for: videoURL,
        location: unifiedLocation,
        index: &unifiedIndex
      ) {
        return metadata.canonicalizedForCurrentVersion()
      }

      if let metadata = try migrateLegacySidecarIfNeeded(
        for: videoURL,
        location: unifiedLocation,
        index: &unifiedIndex
      ) {
        return metadata.canonicalizedForCurrentVersion()
      }

      for (layout, location) in try allStoreLocationsForRead() where layout == .legacy {
        var index = loadIndex(from: location)
        guard let metadata = try loadStoredMetadata(for: videoURL, location: location, index: &index)
        else {
          continue
        }

        let canonicalMetadata = metadata.canonicalizedForCurrentVersion()
        try save(canonicalMetadata, for: videoURL)
        try? deleteStoredMetadata(for: videoURL, location: location, index: &index)
        return canonicalMetadata
      }
    } catch {
      recordingMetadataLogger.error("Failed to load recording metadata for \(videoURL.path, privacy: .public): \(error.localizedDescription, privacy: .public)")
    }

    return nil
  }

  static func save(_ metadata: RecordingMetadata, for videoURL: URL) throws {
    let location = try requiredStoreLocation()
    var index = loadIndex(from: location)

    let existingEntry = resolveEntry(for: videoURL, index: index)?.entry
    let entry = try makeEntry(id: existingEntry?.id ?? UUID(), for: videoURL)
    let metadataURL = self.metadataURL(for: entry.id, location: location)
    let normalizedMetadata = metadata.canonicalizedForCurrentVersion()

    let data = try Self.encodeCompactJSON(normalizedMetadata)
    try data.write(to: metadataURL, options: .atomic)

    upsert(entry: entry, into: &index)
    try saveIndex(index, to: location)
    if let legacyLocation = try storeLocation(layout: .legacy, createIfNeeded: false),
       legacyLocation.entriesURL != location.entriesURL {
      var legacyIndex = loadIndex(from: legacyLocation)
      try? deleteStoredMetadata(for: videoURL, location: legacyLocation, index: &legacyIndex)
    }
    try deleteLegacySidecarIfPresent(for: videoURL)
  }

  /// Persists recording metadata off `@MainActor` (encoding compact JSON and writing atomically
  /// on a detached utility task) so recording stop never stalls the UI thread.
  static func saveAsync(_ metadata: RecordingMetadata, for videoURL: URL) async throws {
    let location = try requiredStoreLocation()
    let legacyLocation = try storeLocation(layout: .legacy, createIfNeeded: false)
    let bookmarkData = try videoBookmarkData(for: videoURL)
    let sidecarURL = legacySidecarURL(for: videoURL)
    let sidecarAccess = SandboxFileAccessManager.shared.beginAccessingURL(sidecarURL.deletingLastPathComponent())

    try await Task.detached(priority: .utility) {
      defer { sidecarAccess.stop() }
      let normalizedPath = Self.normalizedPathOffMain(for: videoURL)
      var index = Self.loadIndexOffMain(from: location)

      let existingEntryID = Self.resolveEntryIDOffMain(for: normalizedPath, index: index)
      let entry = MetadataIndexEntry(
        id: existingEntryID ?? UUID(),
        lastKnownPath: normalizedPath,
        bookmarkData: bookmarkData,
        staleSince: nil
      )
      let metadataURL = Self.metadataURLOffMain(for: entry.id, location: location)
      let normalizedMetadata = metadata.canonicalizedForCurrentVersion()

      let data = try Self.encodeCompactJSON(normalizedMetadata)
      try data.write(to: metadataURL, options: .atomic)

      if let existingIndex = index.entries.firstIndex(where: { $0.id == entry.id }) {
        index.entries[existingIndex] = entry
      } else {
        index.entries.append(entry)
      }
      try Self.saveIndexOffMain(index, to: location)

      if let legacyLocation, legacyLocation.entriesURL != location.entriesURL {
        var legacyIndex = Self.loadIndexOffMain(from: legacyLocation)
        if let legacyIdx = legacyIndex.entries.firstIndex(where: { $0.lastKnownPath == normalizedPath }) {
          let removed = legacyIndex.entries.remove(at: legacyIdx)
          try? Self.saveIndexOffMain(legacyIndex, to: legacyLocation)
          let legacyMetaURL = Self.metadataURLOffMain(for: removed.id, location: legacyLocation)
          try? FileManager.default.removeItem(at: legacyMetaURL)
        }
      }

      if FileManager.default.fileExists(atPath: sidecarURL.path) {
        try? FileManager.default.removeItem(at: sidecarURL)
      }
    }.value
  }

  static func storeAudioSource(from sourceURL: URL) throws -> URL {
    let location = try requiredStoreLocation()
    let fileExtension = sourceURL.pathExtension.isEmpty ? "mov" : sourceURL.pathExtension
    let destinationURL = location.audioSourcesURL
      .appendingPathComponent(UUID().uuidString)
      .appendingPathExtension(fileExtension)

    try FileManager.default.copyItem(at: sourceURL, to: destinationURL)
    return destinationURL
  }

  static func moveAssociation(from oldURL: URL, to newURL: URL) throws {
    let unifiedLocation = try requiredStoreLocation()
    var unifiedIndex = loadIndex(from: unifiedLocation)

    if let resolved = resolveEntry(for: oldURL, index: unifiedIndex) {
      let entry = try makeEntry(id: resolved.entry.id, for: newURL)
      unifiedIndex.entries[resolved.index] = entry
      try saveIndex(unifiedIndex, to: unifiedLocation)
      if let legacyLocation = try storeLocation(layout: .legacy, createIfNeeded: false),
         legacyLocation.entriesURL != unifiedLocation.entriesURL {
        var legacyIndex = loadIndex(from: legacyLocation)
        try? deleteStoredMetadata(for: oldURL, location: legacyLocation, index: &legacyIndex)
      }
      try deleteLegacySidecarIfPresent(for: oldURL)
      try deleteLegacySidecarIfPresent(for: newURL)
      return
    }

    if let legacyLocation = try storeLocation(layout: .legacy, createIfNeeded: false),
       legacyLocation.entriesURL != unifiedLocation.entriesURL {
      var legacyIndex = loadIndex(from: legacyLocation)
      if let metadata = try loadStoredMetadata(for: oldURL, location: legacyLocation, index: &legacyIndex) {
        try save(metadata, for: newURL)
        try? deleteStoredMetadata(for: oldURL, location: legacyLocation, index: &legacyIndex)
        try deleteLegacySidecarIfPresent(for: oldURL)
        try deleteLegacySidecarIfPresent(for: newURL)
        return
      }
    }

    if let metadata = try loadLegacySidecarMetadata(for: oldURL) {
      try save(metadata, for: newURL)
      try deleteLegacySidecarIfPresent(for: oldURL)
    }
  }

  static func delete(for videoURL: URL) throws {
    for location in try allStoreLocationsForMaintenance() {
      var index = loadIndex(from: location)
      try deleteStoredMetadata(for: videoURL, location: location, index: &index)
    }

    try deleteLegacySidecarIfPresent(for: videoURL)
  }

  static func performOrphanCleanup(now: Date = Date()) throws {
    for location in try allStoreLocationsForMaintenance() {
      var index = loadIndex(from: location)
      var keptEntries: [MetadataIndexEntry] = []
      var metadataURLsToDelete: [URL] = []

      for entry in index.entries {
        let metadataURL = self.metadataURL(for: entry.id, location: location)

        guard FileManager.default.fileExists(atPath: metadataURL.path) else {
          metadataURLsToDelete.append(metadataURL)
          continue
        }

        switch cleanupDisposition(for: entry, now: now) {
        case .keep(let updatedEntry):
          keptEntries.append(updatedEntry)
        case .delete:
          metadataURLsToDelete.append(metadataURL)
        }
      }

      guard keptEntries != index.entries || !metadataURLsToDelete.isEmpty else {
        continue
      }

      index.entries = keptEntries
      try saveIndex(index, to: location)

      for metadataURL in metadataURLsToDelete {
        deleteMetadataFileAndAudioSource(at: metadataURL, location: location)
      }
    }
  }

  private static func storeLocation(
    layout: StoreLayout,
    createIfNeeded: Bool
  ) throws -> StoreLocation? {
    let baseURL: URL
    #if DEBUG
      if let path = ProcessInfo.processInfo.environment["CINDERDECK_STACKS_PREVIEW_ROOT"], path.hasPrefix("/") {
        // Both current and legacy metadata layouts stay in the fixture, including
        // their audio assets and migration/cleanup paths.
        baseURL = URL(fileURLWithPath: path, isDirectory: true)
      } else {
        guard let appSupportURL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
        baseURL = appSupportURL.appendingPathComponent(appSupportFolderName, isDirectory: true)
      }
    #else
      guard let appSupportURL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
      baseURL = appSupportURL.appendingPathComponent(appSupportFolderName, isDirectory: true)
    #endif

    let rootURL = layout.pathComponents.reduce(baseURL) { partial, component in
      partial.appendingPathComponent(component, isDirectory: true)
    }
    let entriesURL = rootURL.appendingPathComponent(entriesFolderName, isDirectory: true)
    let audioSourcesURL = rootURL.appendingPathComponent(audioSourcesFolderName, isDirectory: true)
    let indexURL = rootURL.appendingPathComponent(indexFileName)

    if createIfNeeded {
      try FileManager.default.createDirectory(
        at: entriesURL,
        withIntermediateDirectories: true,
        attributes: nil
      )
      try FileManager.default.createDirectory(
        at: audioSourcesURL,
        withIntermediateDirectories: true,
        attributes: nil
      )
    } else if !FileManager.default.fileExists(atPath: rootURL.path) {
      return nil
    }

    return StoreLocation(
      entriesURL: entriesURL,
      indexURL: indexURL,
      audioSourcesURL: audioSourcesURL
    )
  }

  private static func requiredStoreLocation() throws -> StoreLocation {
    if let location = try storeLocation(layout: .unified, createIfNeeded: true) {
      return location
    }

    throw CocoaError(.fileNoSuchFile)
  }

  private static func allStoreLocationsForRead() throws -> [(layout: StoreLayout, location: StoreLocation)] {
    var result: [(layout: StoreLayout, location: StoreLocation)] = []

    if let unified = try storeLocation(layout: .unified, createIfNeeded: false) {
      result.append((.unified, unified))
    }

    if let legacy = try storeLocation(layout: .legacy, createIfNeeded: false) {
      let alreadyIncluded = result.contains { $0.location.entriesURL == legacy.entriesURL }
      if !alreadyIncluded {
        result.append((.legacy, legacy))
      }
    }

    return result
  }

  private static func allStoreLocationsForMaintenance() throws -> [StoreLocation] {
    var locations: [StoreLocation] = []

    if let unified = try storeLocation(layout: .unified, createIfNeeded: false) {
      locations.append(unified)
    }

    if let legacy = try storeLocation(layout: .legacy, createIfNeeded: false),
       !locations.contains(where: { $0.entriesURL == legacy.entriesURL }) {
      locations.append(legacy)
    }

    return locations
  }

  private nonisolated static func encodeCompactJSON<T: Encodable>(_ value: T) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return try encoder.encode(value)
  }

  private nonisolated static func loadIndexOffMain(from location: StoreLocation) -> MetadataIndex {
    guard FileManager.default.fileExists(atPath: location.indexURL.path),
          let data = try? Data(contentsOf: location.indexURL)
    else {
      return MetadataIndex()
    }

    do {
      return try JSONDecoder().decode(MetadataIndex.self, from: data)
    } catch {
      recordingMetadataLogger.error("Failed to decode metadata index at \(location.indexURL.path, privacy: .public): \(error.localizedDescription, privacy: .public)")
      return MetadataIndex()
    }
  }

  private nonisolated static func saveIndexOffMain(_ index: MetadataIndex, to location: StoreLocation) throws {
    let data = try encodeCompactJSON(index)
    try data.write(to: location.indexURL, options: .atomic)
  }

  private nonisolated static func normalizedPathOffMain(for videoURL: URL) -> String {
    videoURL.standardizedFileURL.resolvingSymlinksInPath().path
  }

  private nonisolated static func metadataURLOffMain(for id: UUID, location: StoreLocation) -> URL {
    location.entriesURL
      .appendingPathComponent(id.uuidString)
      .appendingPathExtension("json")
  }

  private nonisolated static func resolveEntryIDOffMain(
    for targetPath: String,
    index: MetadataIndex
  ) -> UUID? {
    if let exact = index.entries.first(where: { $0.lastKnownPath == targetPath }) {
      return exact.id
    }
    for entry in index.entries {
      var isStale = false
      guard let url = try? URL(
        resolvingBookmarkData: entry.bookmarkData,
        options: [.withoutUI, .withoutMounting],
        relativeTo: nil,
        bookmarkDataIsStale: &isStale
      ) else { continue }
      if normalizedPathOffMain(for: url) == targetPath {
        return entry.id
      }
    }
    return nil
  }

  private static func loadIndex(from location: StoreLocation) -> MetadataIndex {
    loadIndexOffMain(from: location)
  }

  private static func saveIndex(_ index: MetadataIndex, to location: StoreLocation) throws {
    try saveIndexOffMain(index, to: location)
  }

  private static func loadStoredMetadata(
    for videoURL: URL,
    location: StoreLocation,
    index: inout MetadataIndex
  ) throws -> RecordingMetadata? {
    guard let resolved = resolveEntry(for: videoURL, index: index) else {
      return nil
    }

    let metadataURL = self.metadataURL(for: resolved.entry.id, location: location)
    guard FileManager.default.fileExists(atPath: metadataURL.path) else {
      index.entries.remove(at: resolved.index)
      try saveIndex(index, to: location)
      return nil
    }

    let data = try Data(contentsOf: metadataURL)
    let metadata = try JSONDecoder().decode(RecordingMetadata.self, from: data)

    if index.entries[resolved.index] != resolved.entry {
      index.entries[resolved.index] = resolved.entry
      try saveIndex(index, to: location)
    }

    return metadata
  }

  private static func deleteStoredMetadata(
    for videoURL: URL,
    location: StoreLocation,
    index: inout MetadataIndex
  ) throws {
    guard let resolved = resolveEntry(for: videoURL, index: index) else {
      return
    }

    let metadataURL = self.metadataURL(for: resolved.entry.id, location: location)
    index.entries.remove(at: resolved.index)
    try saveIndex(index, to: location)

    deleteMetadataFileAndAudioSource(at: metadataURL, location: location)
  }

  private static func resolveEntry(
    for videoURL: URL,
    index: MetadataIndex
  ) -> (index: Int, entry: MetadataIndexEntry)? {
    let targetPath = normalizedPath(for: videoURL)

    if let exactIndex = index.entries.firstIndex(where: { $0.lastKnownPath == targetPath }) {
      return (exactIndex, refreshedEntry(index.entries[exactIndex], with: videoURL))
    }

    for (indexPosition, entry) in index.entries.enumerated() {
      guard let bookmarkedURL = resolveBookmarkedURL(for: entry) else { continue }
      guard normalizedPath(for: bookmarkedURL) == targetPath else { continue }
      return (indexPosition, refreshedEntry(entry, with: videoURL))
    }

    return nil
  }

  private static func upsert(entry: MetadataIndexEntry, into index: inout MetadataIndex) {
    if let existingIndex = index.entries.firstIndex(where: { $0.id == entry.id }) {
      index.entries[existingIndex] = entry
    } else {
      index.entries.append(entry)
    }
  }

  private static func makeEntry(id: UUID, for videoURL: URL) throws -> MetadataIndexEntry {
    MetadataIndexEntry(
      id: id,
      lastKnownPath: normalizedPath(for: videoURL),
      bookmarkData: try videoBookmarkData(for: videoURL),
      staleSince: nil
    )
  }

  private static func refreshedEntry(_ entry: MetadataIndexEntry, with videoURL: URL) -> MetadataIndexEntry {
    var refreshed = entry
    refreshed.lastKnownPath = normalizedPath(for: videoURL)
    refreshed.staleSince = nil

    if let bookmarkData = try? videoBookmarkData(for: videoURL) {
      refreshed.bookmarkData = bookmarkData
    }

    return refreshed
  }

  private static func videoBookmarkData(for videoURL: URL) throws -> Data {
    try SandboxFileAccessManager.shared.withScopedAccess(to: videoURL) {
      try videoURL.standardizedFileURL.bookmarkData(
        options: [.minimalBookmark],
        includingResourceValuesForKeys: nil,
        relativeTo: nil
      )
    }
  }

  private static func resolveBookmarkedURL(for entry: MetadataIndexEntry) -> URL? {
    var isStale = false

    do {
      return try URL(
        resolvingBookmarkData: entry.bookmarkData,
        options: [.withoutUI, .withoutMounting],
        relativeTo: nil,
        bookmarkDataIsStale: &isStale
      )
      .standardizedFileURL
      .resolvingSymlinksInPath()
    } catch {
      return nil
    }
  }

  private static func cleanupDisposition(
    for entry: MetadataIndexEntry,
    now: Date
  ) -> CleanupDisposition {
    if let bookmarkedURL = resolveBookmarkedURL(for: entry),
       FileManager.default.fileExists(atPath: bookmarkedURL.path)
    {
      return .keep(refreshedCleanupEntry(entry, resolvedURL: bookmarkedURL))
    }

    let lastKnownURL = URL(fileURLWithPath: entry.lastKnownPath)
    if FileManager.default.fileExists(atPath: lastKnownURL.path) {
      return .keep(refreshedCleanupEntry(entry, resolvedURL: lastKnownURL))
    }

    guard let staleSince = entry.staleSince else {
      var staleEntry = entry
      staleEntry.staleSince = now
      return .keep(staleEntry)
    }

    if now.timeIntervalSince(staleSince) >= orphanGracePeriod {
      return .delete
    }

    return .keep(entry)
  }

  private static func refreshedCleanupEntry(
    _ entry: MetadataIndexEntry,
    resolvedURL: URL
  ) -> MetadataIndexEntry {
    var refreshed = entry
    refreshed.lastKnownPath = normalizedPath(for: resolvedURL)
    refreshed.staleSince = nil

    if let bookmarkData = try? videoBookmarkData(for: resolvedURL) {
      refreshed.bookmarkData = bookmarkData
    }

    return refreshed
  }

  private static func normalizedPath(for videoURL: URL) -> String {
    videoURL.standardizedFileURL.resolvingSymlinksInPath().path
  }

  private static func metadataURL(for id: UUID, location: StoreLocation) -> URL {
    location.entriesURL
      .appendingPathComponent(id.uuidString)
      .appendingPathExtension(metadataFileExtension)
  }

  private static func deleteMetadataFileAndAudioSource(at metadataURL: URL, location: StoreLocation) {
    if
      let data = try? Data(contentsOf: metadataURL),
      let metadata = try? JSONDecoder().decode(RecordingMetadata.self, from: data),
      let audioSourceURL = metadata.audioSourceURL,
      isStoredAudioSourceURL(audioSourceURL, location: location),
      FileManager.default.fileExists(atPath: audioSourceURL.path)
    {
      try? FileManager.default.removeItem(at: audioSourceURL)
    }

    if FileManager.default.fileExists(atPath: metadataURL.path) {
      try? FileManager.default.removeItem(at: metadataURL)
    }
  }

  private static func isStoredAudioSourceURL(_ url: URL, location: StoreLocation) -> Bool {
    let sourcePath = url.standardizedFileURL.resolvingSymlinksInPath().path
    let rootPath = location.audioSourcesURL.standardizedFileURL.resolvingSymlinksInPath().path
    return sourcePath.hasPrefix(rootPath + "/")
  }

  private static func migrateLegacySidecarIfNeeded(
    for videoURL: URL,
    location: StoreLocation,
    index: inout MetadataIndex
  ) throws -> RecordingMetadata? {
    guard let metadata = try loadLegacySidecarMetadata(for: videoURL) else {
      return nil
    }

    let entry = try makeEntry(id: UUID(), for: videoURL)
    let metadataURL = self.metadataURL(for: entry.id, location: location)
    let data = try Self.encodeCompactJSON(metadata)

    try data.write(to: metadataURL, options: .atomic)
    upsert(entry: entry, into: &index)
    try saveIndex(index, to: location)
    try deleteLegacySidecarIfPresent(for: videoURL)

    return metadata
  }

  private static func loadLegacySidecarMetadata(for videoURL: URL) throws -> RecordingMetadata? {
    let sidecarURL = legacySidecarURL(for: videoURL)

    return try SandboxFileAccessManager.shared.withScopedAccess(to: sidecarURL.deletingLastPathComponent()) {
      guard FileManager.default.fileExists(atPath: sidecarURL.path) else {
        return nil
      }

      let data = try Data(contentsOf: sidecarURL)
      return try JSONDecoder().decode(RecordingMetadata.self, from: data)
    }
  }

  private static func deleteLegacySidecarIfPresent(for videoURL: URL) throws {
    let sidecarURL = legacySidecarURL(for: videoURL)

    try SandboxFileAccessManager.shared.withScopedAccess(to: sidecarURL.deletingLastPathComponent()) {
      guard FileManager.default.fileExists(atPath: sidecarURL.path) else { return }
      try FileManager.default.removeItem(at: sidecarURL)
    }
  }

  private static func legacySidecarURL(for videoURL: URL) -> URL {
    videoURL
      .deletingPathExtension()
      .appendingPathExtension(legacySidecarExtension)
  }
}

private extension RecordingMetadata {
  func canonicalizedForCurrentVersion() -> RecordingMetadata {
    let normalizedSamples: [RecordedMouseSample]
    switch coordinateSpace {
    case .topLeftNormalized:
      normalizedSamples = mouseSamples
    case .bottomLeftNormalized:
      normalizedSamples = mouseSamples.map { sample in
        var normalized = sample
        normalized.normalizedY = (1 - sample.normalizedY).clamped(to: 0...1)
        return normalized
      }
    }

    return RecordingMetadata(
      version: RecordingMetadata.currentVersion,
      coordinateSpace: .topLeftNormalized,
      captureSize: captureSize,
      samplesPerSecond: samplesPerSecond,
      mouseSamples: normalizedSamples,
      audioSourceURL: audioSourceURL,
      audioSourceTrackRoles: audioSourceTrackRoles,
      audioSourceTracks: audioSourceTracks,
      clickEvents: clickEvents,
      keystrokeEvents: keystrokeEvents,
      focusEvents: focusEvents,
      inputSourceMode: inputSourceMode
    )
  }
}

private extension CGFloat {
  func clamped(to range: ClosedRange<CGFloat>) -> CGFloat {
    Swift.min(Swift.max(self, range.lowerBound), range.upperBound)
  }
}
