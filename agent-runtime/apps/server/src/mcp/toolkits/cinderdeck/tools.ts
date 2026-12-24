import {
  CinderdeckCaptureRequest,
  CinderdeckNativeError,
  CinderdeckNativeObjectResult,
  CinderdeckPromoRenderRequest,
  CinderdeckRecordControlRequest,
  CinderdeckRecordInspectRequest,
  CinderdeckRecordStartRequest,
} from "@t3tools/contracts/cinderdeckNative";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as CinderdeckNativeBridge from "../../../cinderdeck/NativeBridge.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  CinderdeckNativeBridge.CinderdeckNativeBridge,
];

const CinderdeckToolFailure = Schema.Union([CinderdeckNativeError, OrchestratorMcpFailure]);

export const CinderdeckCaptureTool = Tool.make("cinderdeck_capture", {
  description:
    "Silent macOS screenshot, window list, or recording status via Cinderdeck. mode: 'screenshot' (default, returns inline image), 'windows' (filter with query), or 'status'. Defaults: format='jpeg', quality=0.85, maxDimension=1600.",
  parameters: CinderdeckCaptureRequest,
  success: Schema.Unknown,
  failure: CinderdeckToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Capture macOS screen")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CinderdeckRecordStartTool = Tool.make("cinderdeck_record_start", {
  description:
    "Start a silent macOS or headless Chromium screen recording in Cinderdeck. Presets: 'promo' (60fps HEVC high, synthetic input), 'repro' (30fps H.264 medium), 'fast' (30fps H.264 low). Auto-syncs Computer Use pointer/click/keystroke telemetry when autoSyncComputerUse!=false.",
  parameters: CinderdeckRecordStartRequest,
  success: CinderdeckNativeObjectResult,
  failure: CinderdeckToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Start Cinderdeck recording")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CinderdeckRecordControlTool = Tool.make("cinderdeck_record_control", {
  description:
    "Control or inspect Cinderdeck recordings. action: 'status', 'mark' (label, detail, outcome), 'append_logs' (source, lines), 'pause', 'resume', 'stop', 'cancel', 'list', 'summary', 'logs' (around, span, level, grep), 'export' (zip), 'open'.",
  parameters: CinderdeckRecordControlRequest,
  success: CinderdeckNativeObjectResult,
  failure: CinderdeckToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Control Cinderdeck recording")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CinderdeckRecordInspectTool = Tool.make("cinderdeck_record_inspect", {
  description:
    "Visually inspect a Cinderdeck recording or video. mode: 'contact_sheet' (default, 4x3 timestamped JPEG grid) or 'frames' (up to 6 frames by moments/timestamps). Returns metadata and inline image(s).",
  parameters: CinderdeckRecordInspectRequest,
  success: Schema.Unknown,
  failure: CinderdeckToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Inspect Cinderdeck recording")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CinderdeckPromoRenderTool = Tool.make("cinderdeck_promo_render", {
  description:
    "Render a studio promo MP4/MOV, optional GIF, and inline QA contact sheet from a recording (defaults to recordingId='latest'). Presets: 'studio', 'minimal', 'social_vertical', 'gif_demo'. Supports trim, speed/zoom segments, autoZoom, canvas, overlays, and actionEvents.",
  parameters: CinderdeckPromoRenderRequest,
  success: Schema.Unknown,
  failure: CinderdeckToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Render promo video")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CinderdeckStandardToolkit = Toolkit.make(
  CinderdeckRecordStartTool,
  CinderdeckRecordControlTool,
);

export const CinderdeckCaptureToolkit = Toolkit.make(CinderdeckCaptureTool);

export const CinderdeckRecordInspectToolkit = Toolkit.make(CinderdeckRecordInspectTool);

export const CinderdeckPromoRenderToolkit = Toolkit.make(CinderdeckPromoRenderTool);

export const CinderdeckToolkit = Toolkit.make(
  CinderdeckCaptureTool,
  CinderdeckRecordStartTool,
  CinderdeckRecordControlTool,
  CinderdeckRecordInspectTool,
  CinderdeckPromoRenderTool,
);
