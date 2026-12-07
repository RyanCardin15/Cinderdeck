import AppKit
import Foundation

/// Only user-requested native capture, history, annotation, and update surfaces.
@MainActor
enum CinderdeckRuntimeNativeUI {
  private static weak var captureViewModel: ScreenCaptureViewModel?

  static func configure(_ viewModel: ScreenCaptureViewModel) {
    captureViewModel = viewModel
  }

  static func open(_ request: CinderdeckRuntimeUIRequest) throws {
    switch request.surface {
    case "history":
      guard request.mode == nil else { throw CinderdeckRuntimeError.invalid("History does not accept a mode") }
      HistoryWindowController.shared.showWindow()
    case "preferences":
      let tab: PreferencesTab?
      if let mode = request.mode {
        guard let selected = PreferencesTab(rawValue: mode) else {
          throw CinderdeckRuntimeError.invalid("Unknown preferences category")
        }
        tab = selected
      } else {
        tab = nil
      }
      AppStatusBarController.shared.openPreferencesWindow(tab: tab)
    case "capture":
      let mode = request.mode ?? "region"
      guard CinderdeckRuntimeUIRequest.captureModes.contains(mode), let viewModel = captureViewModel else {
        throw CinderdeckRuntimeError(code: "unsupported_capability", message: "This capture action is unavailable")
      }
      switch mode {
      case "region": viewModel.captureArea()
      case "window": viewModel.captureApplication()
      case "fullscreen": viewModel.captureFullscreen()
      case "scrolling": viewModel.captureScrolling()
      case "ocr": viewModel.captureOCR()
      default: break
      }
    case "recording":
      guard request.mode == nil || request.mode == "screen" || request.mode == "window",
        let viewModel = captureViewModel else {
        throw CinderdeckRuntimeError(code: "unsupported_capability", message: "This recording action is unavailable")
      }
      guard !ReproRecordingController.shared.isBusy, !RecordingCoordinator.shared.isActive else {
        throw CinderdeckRuntimeError(code: "busy", message: "Another recording is in progress. Stop it first.")
      }
      if request.mode == "window" { viewModel.startApplicationRecordingFlow() }
      else { viewModel.startRecordingFlow() }
    case "annotate":
      guard request.mode == nil else { throw CinderdeckRuntimeError.invalid("Annotation does not accept a mode") }
      AnnotateManager.shared.openEmptyAnnotation()
      NSApp.activate(ignoringOtherApps: true)
    case "updates":
      guard request.mode == nil else { throw CinderdeckRuntimeError.invalid("Updates does not accept a mode") }
      UpdaterManager.shared.checkForUpdates()
    default:
      throw CinderdeckRuntimeError.invalid("Unsupported native surface")
    }
  }
}
