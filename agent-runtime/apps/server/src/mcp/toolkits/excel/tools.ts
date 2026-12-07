import {
  BenchmarkRequest,
  BenchmarkResult,
  DebugAttach,
  DebugCommand,
  DebugCommandResult,
  DebugIdentity,
  DebugOpenResult,
  DebugRead,
  DebugSession,
  DebugSnapshot,
  DebugTarget,
  ExternalDebugError,
  MacPermissionsStatus,
  OrchestratorMcpFailure,
  ProbeRequest,
  ProbeResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ExternalDebug from "../../../excel/ExternalDebug.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ExternalDebug.ExternalDebug,
];

const ExcelToolFailure = Schema.Union([ExternalDebugError, OrchestratorMcpFailure]);

const ExcelWindowResult = Schema.Struct({
  endpoint: Schema.String,
  sessions: Schema.Array(DebugSession),
  targets: Schema.Array(DebugTarget),
  permissions: MacPermissionsStatus,
});

const ExcelWindowTool = Tool.make("cinderdeck_excel_window", {
  description:
    "List active Cinderdeck Excel/external window sessions, discoverable targets (defaults to mac://local), and macOS Screen Recording / Accessibility permissions.",
  parameters: Schema.Struct({
    endpoint: Schema.optional(
      Schema.String.annotate({
        description:
          "Target discovery endpoint (defaults to 'mac://local'; also accepts loopback http://127.0.0.1:<port>/).",
      }),
    ),
    refresh: Schema.optional(
      Schema.Boolean.annotate({
        description: "Re-query native window targets and macOS permissions.",
      }),
    ),
  }),
  success: ExcelWindowResult,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List Excel windows")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ExcelOpenTool = Tool.make("cinderdeck_excel_open", {
  description:
    "Launch Microsoft Excel (or another macOS bundleId) on mac://local and return its discovered windows so you can attach to one.",
  parameters: Schema.Struct({
    bundleId: Schema.optional(
      Schema.String.annotate({
        description: "macOS bundle identifier to launch (defaults to 'com.microsoft.Excel').",
      }),
    ),
    endpoint: Schema.optional(
      Schema.String.annotate({
        description: "Target endpoint (defaults to 'mac://local').",
      }),
    ),
  }),
  success: DebugOpenResult,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Open Excel")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ExcelAttachTool = Tool.make("cinderdeck_excel_attach", {
  description:
    "Attach Cinderdeck to a discovered macOS window (on mac://local) or loopback CDP target to mirror frames, inspect accessibility trees, send input, and run benchmarks.",
  parameters: DebugAttach,
  success: DebugSession,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Attach to Excel window")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ExcelReadTool = Tool.make("cinderdeck_excel_read", {
  description:
    "Read the current JPEG screenshot, recent events, frame stats, and debugger call frames from an attached Excel/external window session.",
  parameters: DebugRead,
  success: DebugSnapshot,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Read Excel window")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ExcelCommandTool = Tool.make("cinderdeck_excel_command", {
  description:
    "Run a native window action (click, press, type, key, scroll, drag, move, focus, snapshot, pauseCapture, resumeCapture, metrics, permissions) or CDP debugger command on an attached session.",
  parameters: DebugCommand,
  success: DebugCommandResult,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Control Excel window")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ExcelDetachTool = Tool.make("cinderdeck_excel_detach", {
  description:
    "Detach from an Excel or external window session and cancel any active benchmark on that session.",
  parameters: DebugIdentity,
  success: Schema.Struct({ detached: Schema.Boolean }),
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Detach Excel window")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ExcelProbeTool = Tool.make("cinderdeck_excel_probe", {
  description:
    "Manage the development-only Excel add-in telemetry probe (status, arm, disarm, read, reset, setup) for Office.js syncs, network requests, jank, and performance.measure marks.",
  parameters: ProbeRequest,
  success: ProbeResult,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Inspect Excel add-in probe")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ExcelBenchmarkTool = Tool.make("cinderdeck_excel_benchmark", {
  description:
    "Start, inspect, list, cancel, or delete multi-iteration Excel performance benchmarks with ScreenCaptureKit paint timing, Office.js probe metrics, p50/p95/p99 stats, and saved baseline diffing.",
  parameters: BenchmarkRequest,
  success: BenchmarkResult,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Run Excel benchmark")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ExcelStandardToolkit = Toolkit.make(
  ExcelWindowTool,
  ExcelOpenTool,
  ExcelAttachTool,
  ExcelCommandTool,
  ExcelDetachTool,
  ExcelProbeTool,
  ExcelBenchmarkTool,
);

export const ExcelReadToolkit = Toolkit.make(ExcelReadTool);

export const ExcelToolkit = Toolkit.make(
  ExcelWindowTool,
  ExcelOpenTool,
  ExcelAttachTool,
  ExcelReadTool,
  ExcelCommandTool,
  ExcelDetachTool,
  ExcelProbeTool,
  ExcelBenchmarkTool,
);
