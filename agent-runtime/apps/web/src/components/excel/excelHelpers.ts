import { msg } from "gt-react";
import {
  DEBUG_KEYS,
  EXCEL_PROBE_DEFAULT_PORT,
  EXCEL_PROBE_PATH,
  EXCEL_PROBE_SCRIPT_PATH,
  type BenchmarkComparison,
  type BenchmarkListing,
  type BenchmarkReport,
  type BenchmarkStepComparison,
  type BenchmarkVerdict,
  type DebugKey,
  type DebugModifier,
  type DebugSession,
  type DebugTarget,
  type ExternalAppProfile,
  type ProbeEvent,
  type ProbeEventKind,
  type ProbeEventLevel,
  type ProbeSetup,
} from "@t3tools/contracts/excel";

export const MAC_LOCAL_ENDPOINT = "mac://local";
export const EXCEL_BUNDLE_ID = "com.microsoft.Excel";
export const EXCEL_DEV_EXTRAS_COMMAND =
  "defaults write com.microsoft.Excel OfficeWebAddinDeveloperExtras -bool true";
export const MAC_SCREEN_RECORDING_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
export const MAC_ACCESSIBILITY_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

export type ExcelPanelTab =
  | "window"
  | "inspector"
  | "split"
  | "workbook"
  | "console"
  | "telemetry"
  | "performance"
  | "setup";

export type ExcelZoomMode = "fit" | "width" | "100" | "150" | "200" | "300";

export const EXCEL_ZOOM_OPTIONS: ReadonlyArray<{
  readonly mode: ExcelZoomMode;
  readonly label: string;
}> = [
  { mode: "fit", label: msg("Fit") },
  { mode: "width", label: msg("Width") },
  { mode: "100", label: "100%" },
  { mode: "150", label: "150%" },
  { mode: "200", label: "200%" },
  { mode: "300", label: "300%" },
];

export interface PointerRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface NormalizedPoint {
  readonly x: number;
  readonly y: number;
}

function clampUnit(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Maps a DOM pointer position onto normalized [0, 1] coordinates inside the
 * rendered window image rectangle, clamped to [0, 1] on both axes.
 */
export function computeNormalizedPointerCoords(
  clientX: number,
  clientY: number,
  rect: PointerRect,
): NormalizedPoint | null {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }
  const rawX = (clientX - rect.left) / rect.width;
  const rawY = (clientY - rect.top) / rect.height;
  return {
    x: Number(clampUnit(rawX).toFixed(5)),
    y: Number(clampUnit(rawY).toFixed(5)),
  };
}

export interface ZoomImageDimensions {
  readonly width?: string;
  readonly height?: string;
  readonly maxWidth?: string;
  readonly maxHeight?: string;
}

/**
 * Computes explicit CSS image sizing for each zoom preset so the `<img>` element's
 * bounding box matches the rendered frame without letterboxing.
 */
export function computeZoomImageStyle(
  zoomMode: ExcelZoomMode,
  naturalWidth: number,
  naturalHeight: number,
): ZoomImageDimensions {
  if (zoomMode === "fit") {
    return {
      maxWidth: "100%",
      maxHeight: "100%",
      width: "auto",
      height: "auto",
    };
  }
  if (zoomMode === "width") {
    return {
      width: "100%",
      height: "auto",
      maxWidth: "100%",
    };
  }
  const scale = Number(zoomMode) / 100;
  if (
    Number.isFinite(naturalWidth) &&
    Number.isFinite(naturalHeight) &&
    naturalWidth > 0 &&
    naturalHeight > 0
  ) {
    return {
      width: `${Math.round(naturalWidth * scale)}px`,
      height: `${Math.round(naturalHeight * scale)}px`,
      maxWidth: "none",
      maxHeight: "none",
    };
  }
  return {
    width: `${Math.round(100 * scale)}%`,
    height: "auto",
    maxWidth: "none",
  };
}

export type ExcelTargetRole = "workbook" | "inspector" | "other";

function matchesFilter(needle: string, haystack: string | undefined): boolean {
  const trimmed = needle.trim().toLowerCase();
  if (!trimmed || !haystack) return false;
  return haystack.toLowerCase().includes(trimmed);
}

export function classifyExcelTarget(
  target: Pick<DebugTarget, "title" | "app" | "bundleId" | "type">,
  profile: ExternalAppProfile,
): ExcelTargetRole {
  const inspectorFilter = profile.inspectorFilter.trim();
  const isInspectorMatch =
    profile.includeInspector &&
    inspectorFilter.length > 0 &&
    (matchesFilter(inspectorFilter, target.title) || matchesFilter(inspectorFilter, target.app));

  const appFilter = profile.applicationFilter.trim();
  const isAppMatch =
    appFilter.length === 0 ||
    matchesFilter(appFilter, target.bundleId) ||
    matchesFilter(appFilter, target.app) ||
    matchesFilter(appFilter, target.title);

  if (isInspectorMatch && (isAppMatch || matchesFilter("Web Inspector", target.title))) {
    return "inspector";
  }
  if (isAppMatch) {
    return "workbook";
  }
  return "other";
}

export function partitionExcelSessions(
  sessions: ReadonlyArray<DebugSession>,
  profile: ExternalAppProfile,
): {
  readonly workbooks: ReadonlyArray<DebugSession>;
  readonly inspectors: ReadonlyArray<DebugSession>;
  readonly others: ReadonlyArray<DebugSession>;
} {
  const workbooks: DebugSession[] = [];
  const inspectors: DebugSession[] = [];
  const others: DebugSession[] = [];
  for (const session of sessions) {
    const role = classifyExcelTarget(session.target, profile);
    if (role === "inspector") inspectors.push(session);
    else if (role === "workbook") workbooks.push(session);
    else others.push(session);
  }
  return { workbooks, inspectors, others };
}

export function pickUnambiguousInspector(
  targets: ReadonlyArray<DebugTarget>,
  profile: ExternalAppProfile,
): DebugTarget | null {
  if (!profile.includeInspector) return null;
  const inspectors = targets.filter(
    (target) => classifyExcelTarget(target, profile) === "inspector",
  );
  return inspectors.length === 1 ? (inspectors[0] ?? null) : null;
}

const DEBUG_KEY_SET: ReadonlySet<string> = new Set(DEBUG_KEYS);

const KEY_ALIASES: Readonly<Record<string, DebugKey>> = {
  " ": "Space",
  Esc: "Escape",
  Del: "Delete",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Up: "ArrowUp",
  Down: "ArrowDown",
};

export interface MappedDebugKey {
  readonly key: DebugKey;
  readonly modifiers: ReadonlyArray<DebugModifier>;
}

export function mapKeyboardEventToDebugKey(event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
}): MappedDebugKey | null {
  const raw = event.key;
  const aliased = KEY_ALIASES[raw] ?? (raw.length === 1 ? raw.toLowerCase() : raw);
  if (!DEBUG_KEY_SET.has(aliased)) return null;
  const modifiers: DebugModifier[] = [];
  if (event.metaKey) modifiers.push("meta");
  if (event.altKey) modifiers.push("alt");
  if (event.shiftKey) modifiers.push("shift");
  if (event.ctrlKey) modifiers.push("control");
  return { key: aliased as DebugKey, modifiers };
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
  if (ms === 0) return "0 ms";
  if (ms < 1) return "<1 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "-";
  return `${value.toFixed(1)}%`;
}

export function formatDeltaPercent(delta: number | null | undefined): string {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return "-";
  const rounded = Number(delta.toFixed(1));
  if (rounded > 0) return `+${rounded.toFixed(1)}%`;
  if (rounded < 0) return `${rounded.toFixed(1)}%`;
  return "0.0%";
}

function percentDelta(current: number, baseline: number): number {
  if (!Number.isFinite(baseline) || baseline <= 0) {
    return current > 0 ? 100 : 0;
  }
  return Number((((current - baseline) / baseline) * 100).toFixed(1));
}

function classifyDeltaVerdict(deltaP50: number, deltaP95: number): BenchmarkVerdict {
  if (deltaP50 >= 10 || deltaP95 >= 10) return "regression";
  if (deltaP50 <= -10 || deltaP95 <= -10) return "improvement";
  return "unchanged";
}

export function computeBenchmarkBaselineComparison(
  current: BenchmarkReport,
  baseline: BenchmarkReport | BenchmarkListing,
): BenchmarkComparison {
  const baselineSteps = new Map<string, { p50: number; p95: number; p99: number }>();
  for (const step of baseline.steps) {
    if ("duration" in step) {
      baselineSteps.set(step.label, {
        p50: step.duration.p50,
        p95: step.duration.p95,
        p99: step.duration.p99,
      });
    } else {
      baselineSteps.set(step.label, {
        p50: step.p50,
        p95: step.p95,
        p99: step.p99,
      });
    }
  }

  const steps: BenchmarkStepComparison[] = [];
  for (const step of current.steps) {
    const base = baselineSteps.get(step.label);
    if (!base) continue;
    const deltaP50Percent = percentDelta(step.duration.p50, base.p50);
    const deltaP95Percent = percentDelta(step.duration.p95, base.p95);
    const deltaP99Percent = percentDelta(step.duration.p99, base.p99);
    steps.push({
      label: step.label,
      baselineP50: base.p50,
      currentP50: step.duration.p50,
      baselineP95: base.p95,
      currentP95: step.duration.p95,
      baselineP99: base.p99,
      currentP99: step.duration.p99,
      deltaP50Percent,
      deltaP95Percent,
      deltaP99Percent,
      verdict: classifyDeltaVerdict(deltaP50Percent, deltaP95Percent),
    });
  }

  return {
    baselineId: baseline.id,
    baselineName: baseline.name,
    steps,
  };
}

export type ProbeEventCategory = "all" | "office" | "network" | "measures" | "console" | "jank";

export function probeEventCategory(kind: ProbeEventKind): Exclude<ProbeEventCategory, "all"> {
  switch (kind) {
    case "probe":
    case "ready":
    case "run":
    case "sync":
      return "office";
    case "fetch":
    case "xhr":
    case "resource":
    case "navigation":
      return "network";
    case "mark":
    case "measure":
    case "paint":
      return "measures";
    case "console":
    case "error":
      return "console";
    case "jank":
      return "jank";
  }
}

export function filterProbeEvents(
  events: ReadonlyArray<ProbeEvent>,
  levelFilter: "all" | ProbeEventLevel,
  categoryFilter: ProbeEventCategory,
): ReadonlyArray<ProbeEvent> {
  if (levelFilter === "all" && categoryFilter === "all") return events;
  return events.filter((event) => {
    if (levelFilter !== "all" && (event.level ?? "info") !== levelFilter) {
      return false;
    }
    if (categoryFilter !== "all" && probeEventCategory(event.kind) !== categoryFilter) {
      return false;
    }
    return true;
  });
}

export function buildProbeSetupPrompt(
  setup: ProbeSetup,
  port: number = EXCEL_PROBE_DEFAULT_PORT,
): string {
  const lines: string[] = [
    "Set up the dev-only Cinderdeck Excel telemetry probe in this Office.js add-in project.",
    "",
    `Detected project details:`,
    `- Workspace root: ${setup.projectRoot}`,
    `- Bundler: ${setup.bundler}`,
  ];
  if (setup.configFile) {
    lines.push(`- Bundler config: ${setup.configFile}`);
  }
  if (setup.entryFiles.length > 0) {
    lines.push(`- Taskpane / HTML entry files: ${setup.entryFiles.join(", ")}`);
  }
  if (setup.manifests.length > 0) {
    lines.push(`- Office.js manifests: ${setup.manifests.join(", ")}`);
  }
  lines.push(
    `- Proxy status: ${setup.proxyConfigured ? "already configured" : "needs configuration"}`,
    `- Loader script status: ${setup.loaderInstalled ? "already installed" : "needs installation"}`,
    "",
    "Requirements:",
    `1. Forward \`${EXCEL_PROBE_PATH}\` requests from the dev server to \`http://127.0.0.1:${port}\` (development mode only; never affect production builds).`,
    `2. Inject \`<script src="${EXCEL_PROBE_SCRIPT_PATH}" defer></script>\` into the dev taskpane HTML (guarded so it only loads in development).`,
    "3. Preserve existing dev server HTTPS certificates, headers, and Office.js manifest configuration.",
    "4. Verify the config compiles cleanly after editing.",
  );
  return lines.join("\n");
}
