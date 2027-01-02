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
  DoctorRequest,
  DoctorResult,
  ExcelAnalyzeRequest,
  ExcelCellsRequest,
  ExcelEditRequest,
  ExternalDebugError,
  MacPermissionsStatus,
  ProbeRequest,
  ProbeResult,
  WorkbookEvalRequest,
  WorkbookReadRequest,
  WorkbookResult,
} from "@t3tools/contracts/excel";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ExcelLive from "../../../excel/ExcelLive.ts";
import * as ExternalDebug from "../../../excel/ExternalDebug.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ExternalDebug.ExternalDebug,
];

const liveDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ExcelLive.ExcelLive,
  ServerSettings.ServerSettingsService,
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
    "Read the current JPEG screenshot, recent events, frame stats, and debugger call frames from an attached Excel/external window session. Pass imageSequence back as afterImage to get the picture only when it changed, and waitMs (up to 2000) to hold the read until a new frame, event, or disconnect instead of polling.",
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
    "Run a native window action (click, press, type, key, scroll, drag, move, focus, snapshot, pauseCapture, resumeCapture, metrics, permissions) or CDP debugger command on an attached session. snapshot returns an accessibility outline with [eN] refs; narrow it with ref (a subtree), scope (window, taskpane, focused), depth, limit, query (text match) or interactive (controls only), or pass diff for changes since the last outline.",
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
    "Structured telemetry from inside an Office add-in under development, alongside the Excel window tools. setup with an absolute projectRoot inspects the add-in project (webpack, Vite, Next.js, Parcel, esbuild or static HTML; entries; manifest validation) and returns previewed marker-delimited patches plus snippets; applySetup and removeSetup write or cleanly revert those patches (all, or the given patchIds) and refuse a file whose sha256 in expect no longer matches. The probe is served by Cinderdeck, inert without it and absent from production builds; after editing, restart the dev server and reload the add-in. arm starts collecting for this thread and waits up to waitForClientMs for the page to connect; status reports connected pages and a summary (Excel.run and context.sync round trips, fetch/XHR, resources, performance.measure timings, console errors, main-thread stalls); diagnose (or include: ['diagnostics'] on any action) reviews Office.js batching (sync-in-loop, empty-sync, slow-sync, unbatched-runs, per-cell-access, load-all, failed-sync) with a score and grade; read pages events after the returned cursor, filtered by kinds, and with waitMs holds an empty read open until an event arrives; reset clears; disarm stops. Times are epoch ms comparable with window input and repaints. URLs lose their queries and recognized credentials are redacted; request bodies, headers and cookies are not read. Output may contain app data.",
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
    "Benchmark scripted interactions with an attached Excel window (sessionId from cinderdeck_excel_attach). start runs warmup + iterations of optional unmeasured setup steps, then measured steps (click, press, type, key, drag, scroll, move, focus, wait; same fields as cinderdeck_excel_command, prefer snapshot refs). Each step lasts from input dispatch until repaints, probe activity and outstanding Office.js/network work have been quiet for settleMs (default 600), until a named probe mark/measure (until), or timeoutMs. Per step it reports duration, first repaint, Excel.run/context.sync counts and time, requests, downloaded bytes, measures, errors, longest main-thread stall, CPU, and memory peak and delta as p50/p95/p99 distributions, plus an Office.js batching review of the measured steps. region limits repaint detection to part of the window. Arms the probe automatically; without a connected probe only repaint and process metrics are available. Runs asynchronously: start returns a running report (waitMs waits up to 55 s), get polls by runId, cancel stops, list shows saved reports, tag labels a finished report (an empty tag clears its tags), delete removes one, export returns it as json, markdown or csv. Pass tag on start to label the run, and baselineId or baselineTag (the newest completed report with that tag) to compare and flag regressions and improvements. Each report keeps its spec (setup, steps, settleMs, timeoutMs) so it can be re-run. Input to the window is reserved for the run. Native input changes the live workbook; use a test document.",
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

const ExcelCellsTool = Tool.make("cinderdeck_excel_cells", {
  description:
    "Read any workbook open in Excel on this Mac, live and including unsaved changes, without an add-in. For an open workbook use this, not its file. books lists open workbooks and what the user has selected. map outlines every sheet: size, headers, formula patterns, charts, names and which sheets read which; start there in an unfamiliar workbook. read returns cells by address; a formula copied along a row or column is shown once, as its pattern. find searches values and formulas on every sheet.",
  parameters: ExcelCellsRequest,
  success: Schema.String,
  failure: ExcelToolFailure,
  dependencies: liveDependencies,
})
  .annotate(Tool.Title, "Read workbook cells")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutExcelAccess);

const ExcelEditTool = Tool.make("cinderdeck_excel_edit", {
  description:
    "Edit any workbook open in Excel on this Mac, in place. Never edit the file of an open workbook instead: Excel would overwrite it. apply runs ops in order, checks that Excel stored them, and reports results and new errors; if one fails, all are taken back. Put everything that belongs together in one apply. An apply that would overwrite filled cells you have not read is refused. Write calculations as formulas, not computed values. Excel's Undo does not cover these edits; revert takes back one change by its id. whatIf tries input values, reports the outputs Excel calculates, and restores the inputs. Saving is left to the user, though AutoSave may save a workbook stored online.",
  parameters: ExcelEditRequest,
  success: Schema.String,
  failure: ExcelToolFailure,
  dependencies: liveDependencies,
})
  .annotate(Tool.Title, "Edit workbook")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutExcelAccess);

const ExcelAnalyzeTool = Tool.make("cinderdeck_excel_analyze", {
  description:
    "Check a workbook open in Excel on this Mac. issues finds errors with their root cause, formulas that differ from matching neighbours, numbers typed over formulas, numbers stored as text, hard-coded constants and circular references. precedents and dependents trace what a cell reads and what reads it, across sheets. checkpoint remembers the workbook; diff lists cells and names changed since, by anyone. changes lists this thread's edits, for cinderdeck_excel_edit revert.",
  parameters: ExcelAnalyzeRequest,
  success: Schema.String,
  failure: ExcelToolFailure,
  dependencies: liveDependencies,
})
  .annotate(Tool.Title, "Analyze workbook")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutExcelAccess);

const ExcelWorkbookTool = Tool.make("cinderdeck_excel_workbook", {
  description:
    "For developing an Excel add-in; to read or edit an open workbook use cinderdeck_excel_cells and cinderdeck_excel_edit. Read live Excel workbook state and task pane DOM from the running add-in over the loopback Cinderdeck probe (Standalone and Mac App Store Excel alike, no Web Inspector, and the probe need not be armed). clients lists connected add-in pages that accept commands. snapshot reads the workbook name, sheets, active sheet, a preview of the selection's values and formulas, tables, named items, calculation mode and Office/ExcelApi version. readRange reads an A1 address (optionally with sheetName) or a named item: values, formulas, numberFormats, valueTypes or text per include, clipped to previewRows/previewColumns and at most 5,000 cells. domSummary describes the task pane's elements and text, optionally under a selector and with sanitized html. Pass clientId when more than one page is connected. Requires the probe hook in the add-in (cinderdeck_excel_probe setup). Output may contain workbook data.",
  parameters: WorkbookReadRequest,
  success: WorkbookResult,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Read Excel workbook")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ExcelEvalTool = Tool.make("cinderdeck_excel_eval", {
  description:
    "Run development JavaScript inside the live add-in page, or reload its task pane, over the loopback probe command channel. eval with mode 'excel' runs code as the body of Excel.run(async (context) => { ... }); mode 'expression' evaluates an async JavaScript expression. The JSON-serializable result is returned redacted and capped. reload refreshes the task pane and refuses while Office.js work is pending unless force is true. Only loopback pages are driven, and cookies, storage and tokens are not read. This can change the live workbook: stay within the user's task and use a test workbook.",
  parameters: WorkbookEvalRequest,
  success: WorkbookResult,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Run code in Excel add-in")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ExcelDoctorTool = Tool.make("cinderdeck_excel_doctor", {
  description:
    "Diagnose and fix Mac Excel add-in development setup. check inspects the Excel install (Standalone or Mac App Store), the OfficeWebAddinDeveloperExtras setting behind Web Inspector, Screen Recording and Accessibility permissions, manifests sideloaded in Excel's wef folder, the manifests under projectRoot (XML and JSON validation, dev-server reachability), add-in cache size, office-addin-dev-certs, and the probe. fix applies one explicit fix by fixId: inspector.enable, inspector.disable, sideload.add (an XML manifest by manifestPath, or the only one under projectRoot; replace overwrites a manifest with the same add-in id that Cinderdeck did not add), sideload.remove (with entry; only manifests Cinderdeck sideloaded), or cache.clear (refused while Excel is running). dryRun reports what a fix would do without changing anything.",
  parameters: DoctorRequest.mapFields(Struct.omit(["projectOnly"])),
  success: DoctorResult,
  failure: ExcelToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Check Excel add-in setup")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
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
  ExcelCellsTool,
  ExcelEditTool,
  ExcelAnalyzeTool,
  ExcelWorkbookTool,
  ExcelEvalTool,
  ExcelDoctorTool,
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
  ExcelCellsTool,
  ExcelEditTool,
  ExcelAnalyzeTool,
  ExcelWorkbookTool,
  ExcelEvalTool,
  ExcelDoctorTool,
);
