import AppKit
import Foundation
import SwiftUI

/// Process entry point for the Cinderdeck macOS application.
@main
enum CinderdeckMain {
  static func main() {
    if let exitCode = CinderdeckCLI.runIfRequested(CommandLine.arguments) {
      exit(exitCode)
    }
    do {
      #if DEBUG
      try CinderdeckMigration.repairIdentity()
      #else
      try CinderdeckMigration.runIfNeeded()
      #endif
    } catch {
      let alert = NSAlert()
      alert.messageText = "Cinderdeck could not update your local data"
      alert.informativeText = "Your original data has not been deleted. Quit and try again after resolving this error: \(error.localizedDescription)"
      alert.addButton(withTitle: "Quit")
      alert.runModal()
      exit(1)
    }
    CinderdeckApp.main()
  }
}
