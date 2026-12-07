import AppKit

/// Opens Settings in the unified Cinderdeck window.
enum UnifiedSettingsNavigation {
  nonisolated static func section(for tab: PreferencesTab?) -> String {
    "settings:" + (tab?.rawValue ?? "general")
  }

  @MainActor static func openUpdates() {
    present(section: "settings:updates")
  }

  @MainActor static func open(_ tab: PreferencesTab? = nil) {
    present(section: section(for: tab))
  }

  @MainActor private static func present(section: String) {
    if !CinderdeckRuntimeController.shared.show(section: section) {
      let alert = NSAlert()
      alert.messageText = "Settings requires the complete Cinderdeck app"
      alert.informativeText = "Build the unified app with scripts/build-unified.sh to open Settings."
      alert.runModal()
    }
  }
}
