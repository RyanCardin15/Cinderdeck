//
//  RecordingToolbarWorkspacePicker.swift
//  Cinderdeck
//
//  Toggles synchronized T3 runtime log capture (terminals & preview browser)
//  alongside screen recordings.
//

import SwiftUI

struct ToolbarWorkspacePicker: View {
  @ObservedObject var recorder: ReproRecorder
  @State private var isHovered = false

  init(recorder: ReproRecorder = .shared) {
    self.recorder = recorder
  }

  private var isEnabled: Bool { !recorder.scope.isOff }

  var body: some View {
    HStack(spacing: ToolbarConstants.itemSpacing) {
      RecordingToolbarDivider()
      Button {
        recorder.setScope(isEnabled ? .off : .running)
      } label: {
        HStack(spacing: 5) {
          Image(systemName: isEnabled ? "text.alignleft" : "video")
            .font(.system(size: 12, weight: .regular))
            .foregroundColor(isEnabled ? .accentColor : .secondary)
          Text(isEnabled ? "Logs On" : "Logs Off")
            .font(.system(size: 13, weight: .regular))
            .lineLimit(1)
        }
        .foregroundColor(.primary)
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(
          RoundedRectangle(cornerRadius: ToolbarConstants.buttonCornerRadius)
            .fill(Color.primary.opacity(isHovered ? 0.1 : 0))
        )
        .contentShape(RoundedRectangle(cornerRadius: ToolbarConstants.buttonCornerRadius))
        .animation(ToolbarConstants.hoverAnimation, value: isHovered)
      }
      .buttonStyle(.plain)
      .fixedSize()
      .onHover { isHovered = $0 }
      .help(isEnabled
        ? "Saving live terminal & browser preview logs with this recording. Click to turn off."
        : "Plain video only. Click to save live terminal & browser preview logs with this recording.")
      .accessibilityLabel("Recording logs")
      .accessibilityValue(isEnabled ? "On" : "Off")
    }
  }
}
