import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ComputerCursorMode } from "@t3tools/contracts/resourceTelemetry";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ComputerUse from "../../../computerUse/ComputerUse.ts";
import {
  ComputerStep,
  ComputerUseError,
  ImageFormat,
  ImageQuality,
  ListedWindowInfo,
  MaxImageSide,
  SnapshotMode,
} from "../../../computerUse/protocol.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  ComputerUse.ComputerUse,
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];
// McpToolAccess refuses a caller without a thread credential before the handler runs.
const failure = Schema.Union([ComputerUseError, OrchestratorMcpFailure]);
const AppName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
export const ComputerStatusTool = Tool.make("computer_status", {
  description:
    "Check macOS computer-use access, allowlist (allowAllApps permits any app; else exact names in allowedApps), screen capture, and Accessibility/Screen Recording permissions. Set includeWindows=true to list visible windows (id, app, title, bounds). Prefer preview_* for in-app web tabs. Never alter settings yourself.",
  parameters: Schema.Struct({
    refresh: Schema.optionalKey(Schema.Boolean),
    includeWindows: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    enabled: Schema.Boolean,
    allowAllApps: Schema.Boolean,
    allowedApps: Schema.Array(Schema.String),
    screenCaptureEnabled: Schema.Boolean,
    accessibilityPermission: Schema.optionalKey(Schema.Boolean),
    screenRecordingPermission: Schema.optionalKey(Schema.Boolean),
    windows: Schema.optionalKey(Schema.Array(ListedWindowInfo)),
  }),
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Check computer access")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const ComputerSnapshotTool = Tool.make("computer_snapshot", {
  description:
    'Inspect a running macOS app by exact name (runs in background). Returns snapshotId, menus, and elements ([ref] role "name" = "value" (states) {actions} @x,y wxh). Narrow large apps with query, roles, root, offset, or includeOffscreen=true. Set includeImage=true for a window capture (imageFormat="jpeg" for faster/smaller shots, imageQuality, maxImageSide); its pixels are the x,y space for computer_action. Never operate password fields.',
  parameters: Schema.Struct({
    app: AppName,
    includeImage: Schema.optionalKey(Schema.Boolean),
    imageFormat: Schema.optionalKey(ImageFormat),
    imageQuality: Schema.optionalKey(ImageQuality),
    maxImageSide: Schema.optionalKey(MaxImageSide),
    query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    roles: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(20)),
    ),
    root: Schema.optionalKey(Schema.Int),
    offset: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000 })),
    ),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }))),
    includeOffscreen: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Unknown,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Inspect computer app")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

export const ComputerActionTool = Tool.make("computer_action", {
  description:
    'Run 1-20 steps against snapshotId in the background (user pointer untouched); stops at first failure. Target by ref, {name, role?} (re-resolved mid-batch if new), or capture x,y. Verbs: click (button, clickCount), hover, type (text, clear, typingDelayMs 0-120), press (key, modifiers, repeat), scroll (deltaX, deltaY, smooth), drag (target), perform, menu (path), wait (ms), wait_for (name/role/text, disappear, timeoutMs), stage (width/height/x/y/center). snapshot: "diff"|"full"|"none" ("none" skips closing AX walk; pair with includeImage/imageFormat="jpeg" for fast captures). cursorMode: natural|fast|cinematic|instant|hidden. Use foreground=true only if frontmost and background pointer failed. Ask user before destructive/external actions.',
  parameters: Schema.Struct({
    snapshotId: Schema.String,
    steps: Schema.Array(ComputerStep).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(ComputerUse.MAX_BATCH_STEPS),
    ),
    includeImage: Schema.optionalKey(Schema.Boolean),
    imageFormat: Schema.optionalKey(ImageFormat),
    imageQuality: Schema.optionalKey(ImageQuality),
    maxImageSide: Schema.optionalKey(MaxImageSide),
    snapshot: Schema.optionalKey(SnapshotMode),
    fullSnapshot: Schema.optionalKey(Schema.Boolean),
    cursorMode: Schema.optionalKey(ComputerCursorMode),
  }),
  success: Schema.Unknown,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Control computer app")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const ComputerOpenTool = Tool.make("computer_open", {
  description:
    "Launch or reopen an allowed macOS app in the background and return its snapshot. Only set activate=true when the user asks or is away; background apps that self-activate are sent back.",
  parameters: Schema.Struct({ app: AppName, activate: Schema.optionalKey(Schema.Boolean) }),
  success: Schema.Unknown,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Open computer app")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

export const ComputerToolkit = Toolkit.make(ComputerStatusTool);
/** Tools whose results McpHttpServer renders as text and window images rather than JSON. */
export const ComputerContentToolkit = Toolkit.make(
  ComputerSnapshotTool,
  ComputerActionTool,
  ComputerOpenTool,
);
