import AppKit
import Foundation

// Read-only facts about an installed app, looked up by bundle identifier. Needs no
// permission: nothing is launched, captured or inspected beyond its Info.plist.

/// Bundle identifiers are the only way to name an app here, never a path or URL.
func validBundleIdentifier(_ value: Any?) -> String? {
  guard let bundleID = value as? String, bundleID.utf8.count <= 240,
    bundleID.range(of: "^[a-zA-Z0-9-]+(\\.[a-zA-Z0-9-]+)+$", options: .regularExpression) != nil
  else { return nil }
  return bundleID
}

func appInfo(bundleID: String) -> [String: Any] {
  let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
    .map(\.processIdentifier).filter { $0 > 0 }.sorted()
  guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else {
    return [
      "installed": false, "path": NSNull(), "version": NSNull(), "build": NSNull(),
      "isAppStore": false, "runningPids": running,
    ]
  }
  let info = Bundle(url: url)?.infoDictionary
  // A Mac App Store copy carries its receipt inside the bundle; Office from the
  // store behaves differently from the direct download for add-in debugging.
  let receipt = url.appendingPathComponent("Contents/_MASReceipt/receipt").path
  return [
    "installed": true, "path": url.path,
    "version": info?["CFBundleShortVersionString"] as? String ?? NSNull(),
    "build": info?["CFBundleVersion"] as? String ?? NSNull(),
    "isAppStore": FileManager.default.fileExists(atPath: receipt), "runningPids": running,
  ]
}
