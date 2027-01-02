import * as Schema from "effect/Schema";
import {
  NonNegativeInt,
  PortSchema,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const ExternalAppProfileId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]{1,80}$/));
export type ExternalAppProfileId = typeof ExternalAppProfileId.Type;

export const ExternalAppProfile = Schema.Struct({
  id: ExternalAppProfileId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  enabled: Schema.Boolean,
  applicationFilter: Schema.String.check(Schema.isMaxLength(120)),
  includeInspector: Schema.Boolean,
  inspectorFilter: Schema.String.check(Schema.isMaxLength(120)),
});
export type ExternalAppProfile = typeof ExternalAppProfile.Type;

export const EXCEL_EXTERNAL_APP: ExternalAppProfile = {
  id: "excel",
  name: "Excel",
  enabled: true,
  applicationFilter: "com.microsoft.Excel",
  includeInspector: true,
  inspectorFilter: "Web Inspector",
};

export const ExternalAppProfiles = Schema.Array(ExternalAppProfile).check(Schema.isMaxLength(16));
export type ExternalAppProfiles = typeof ExternalAppProfiles.Type;

export function resolveExternalAppProfiles(
  profiles: ReadonlyArray<ExternalAppProfile> | undefined,
): ReadonlyArray<ExternalAppProfile> {
  const seen = new Set<string>();
  const others: Array<ExternalAppProfile> = [];
  let excelProfile: ExternalAppProfile = EXCEL_EXTERNAL_APP;
  for (const profile of profiles ?? []) {
    if (seen.has(profile.id)) continue;
    seen.add(profile.id);
    if (profile.id === EXCEL_EXTERNAL_APP.id) {
      excelProfile = profile;
    } else if (others.length < 15) {
      others.push(profile);
    }
  }
  return [excelProfile, ...others];
}

export const DEBUG_KEYS = [
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "Space",
  "ArrowLeft",
  "ArrowRight",
  "ArrowDown",
  "ArrowUp",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
  "a",
  "b",
  "c",
  "d",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "k",
  "l",
  "m",
  "n",
  "o",
  "p",
  "q",
  "r",
  "s",
  "t",
  "u",
  "v",
  "w",
  "x",
  "y",
  "z",
  "0",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "-",
  "=",
  "[",
  "]",
  "\\",
  ";",
  "'",
  ",",
  ".",
  "/",
  "`",
] as const;

export const DebugKey = Schema.Literals(DEBUG_KEYS);
export type DebugKey = typeof DebugKey.Type;

export const DebugModifier = Schema.Literals(["meta", "alt", "shift", "control"]);
export type DebugModifier = typeof DebugModifier.Type;

const NormalizedUnit = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: 0, maximum: 1 }),
);

const ScrollDelta = Schema.Int.check(Schema.isBetween({ minimum: -1200, maximum: 1200 }));

export const NativeElementRef = Schema.String.check(Schema.isPattern(/^e\d{1,4}$/));
export type NativeElementRef = typeof NativeElementRef.Type;

export const NativeInputFields = {
  x: Schema.optionalKey(NormalizedUnit),
  y: Schema.optionalKey(NormalizedUnit),
  toX: Schema.optionalKey(NormalizedUnit),
  toY: Schema.optionalKey(NormalizedUnit),
  button: Schema.optionalKey(Schema.Literals(["left", "right"])),
  clickCount: Schema.optionalKey(Schema.Literals([1, 2])),
  ref: Schema.optionalKey(NativeElementRef),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  key: Schema.optionalKey(DebugKey),
  modifiers: Schema.optionalKey(Schema.Array(DebugModifier).check(Schema.isMaxLength(4))),
  deltaX: Schema.optionalKey(ScrollDelta),
  deltaY: Schema.optionalKey(ScrollDelta),
};

export const NormalizedRegion = Schema.Struct({
  x: NormalizedUnit,
  y: NormalizedUnit,
  width: NormalizedUnit,
  height: NormalizedUnit,
});
export type NormalizedRegion = typeof NormalizedRegion.Type;

export const MacPermissionsStatus = Schema.Struct({
  screenRecording: Schema.Boolean,
  accessibility: Schema.Boolean,
  helperAvailable: Schema.Boolean,
  helperError: Schema.NullOr(Schema.String),
});
export type MacPermissionsStatus = typeof MacPermissionsStatus.Type;

export const FrameCaptureStats = Schema.Struct({
  fps: Schema.Number,
  paused: Schema.Boolean,
  idle: Schema.Boolean,
  skippedUnchanged: NonNegativeInt,
  lastEncodeMs: Schema.Number,
  lastBytes: NonNegativeInt,
});
export type FrameCaptureStats = typeof FrameCaptureStats.Type;

export const EXCEL_PROBE_DEFAULT_PORT = 47823;
export const EXCEL_PROBE_PATH = "/__cinderdeck";
export const EXCEL_PROBE_SCRIPT_PATH = "/__cinderdeck/excel-probe.js";
export const EXCEL_PROBE_EVENTS_PATH = "/__cinderdeck/excel-probe/events";
export const EXCEL_PROBE_CHANNEL_PATH = "/__cinderdeck/excel-probe/channel";
export const EXCEL_PROBE_HEADER = "x-cinderdeck-probe";

export const ProbeEventKind = Schema.Literals([
  "probe",
  "ready",
  "run",
  "sync",
  "fetch",
  "xhr",
  "resource",
  "navigation",
  "paint",
  "mark",
  "measure",
  "console",
  "error",
  "jank",
]);
export type ProbeEventKind = typeof ProbeEventKind.Type;

export const ProbeEventLevel = Schema.Literals(["info", "warning", "error"]);
export type ProbeEventLevel = typeof ProbeEventLevel.Type;

export const ProbeActionSummary = Schema.Struct({
  total: NonNegativeInt,
  reads: NonNegativeInt,
  writes: NonNegativeInt,
  methods: NonNegativeInt,
  loadAll: NonNegativeInt,
  top: Schema.Array(
    Schema.Struct({
      name: Schema.String.check(Schema.isMaxLength(120)),
      count: NonNegativeInt,
    }),
  ).check(Schema.isMaxLength(8)),
});
export type ProbeActionSummary = typeof ProbeActionSummary.Type;

export const ProbeDebugInfo = Schema.Struct({
  code: Schema.String.check(Schema.isMaxLength(160)),
  message: Schema.String.check(Schema.isMaxLength(2000)),
  location: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  statement: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(600))),
  surrounding: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(400))).check(Schema.isMaxLength(10)),
  ),
  innerCode: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
});
export type ProbeDebugInfo = typeof ProbeDebugInfo.Type;

export const ProbeFinding = Schema.Struct({
  rule: Schema.String.check(Schema.isMaxLength(80)),
  severity: ProbeEventLevel,
  title: Schema.String.check(Schema.isMaxLength(512)),
  detail: Schema.String.check(Schema.isMaxLength(2000)),
  site: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
  count: NonNegativeInt,
  totalMs: Schema.Number,
  firstSequence: NonNegativeInt,
  lastSequence: NonNegativeInt,
  hint: Schema.String.check(Schema.isMaxLength(2000)),
});
export type ProbeFinding = typeof ProbeFinding.Type;

export const ProbeDiagnostics = Schema.Struct({
  score: Schema.NullOr(NonNegativeInt),
  grade: Schema.NullOr(Schema.Literals(["A", "B", "C", "D"])),
  roundTrips: NonNegativeInt,
  wastedRoundTrips: NonNegativeInt,
  actionsPerSync: Schema.NullOr(Schema.Number),
  estimatedSavingsMs: Schema.Number,
  findings: Schema.Array(ProbeFinding).check(Schema.isMaxLength(100)),
});
export type ProbeDiagnostics = typeof ProbeDiagnostics.Type;

export const ProbePatch = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(120)),
  file: Schema.String.check(Schema.isMaxLength(2000)),
  kind: Schema.Literals(["proxy", "loader", "helper"]),
  diff: Schema.String.check(Schema.isMaxLength(32_000)),
  beforeSha256: Schema.String.check(Schema.isMaxLength(64)),
  applied: Schema.optionalKey(Schema.Boolean),
});
export type ProbePatch = typeof ProbePatch.Type;

export const ProbePatchExpectation = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(120)),
  sha256: Schema.String.check(Schema.isMaxLength(64)),
});
export type ProbePatchExpectation = typeof ProbePatchExpectation.Type;

export const ManifestIssue = Schema.Struct({
  severity: Schema.Literals(["error", "warning"]),
  code: Schema.String.check(Schema.isMaxLength(80)),
  message: Schema.String.check(Schema.isMaxLength(4000)),
});
export type ManifestIssue = typeof ManifestIssue.Type;

export const ManifestReport = Schema.Struct({
  file: Schema.String.check(Schema.isMaxLength(4000)),
  kind: Schema.Literals(["xml", "json", "unknown"]),
  valid: Schema.Boolean,
  id: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  displayName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  version: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  sourceLocation: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  hosts: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(500))).check(Schema.isMaxLength(16)),
  ),
  issues: Schema.Array(ManifestIssue).check(Schema.isMaxLength(100)),
});
export type ManifestReport = typeof ManifestReport.Type;

export const ProbeEvent = Schema.Struct({
  sequence: NonNegativeInt,
  client: Schema.String.check(Schema.isMaxLength(120)),
  kind: ProbeEventKind,
  start: Schema.Number,
  end: Schema.optionalKey(Schema.Number),
  duration: Schema.optionalKey(Schema.Number),
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
  status: Schema.optionalKey(Schema.Int),
  bytes: Schema.optionalKey(NonNegativeInt),
  count: Schema.optionalKey(NonNegativeInt),
  ok: Schema.optionalKey(Schema.Boolean),
  level: Schema.optionalKey(ProbeEventLevel),
  run: Schema.optionalKey(NonNegativeInt),
  site: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
  actions: Schema.optionalKey(ProbeActionSummary),
  debug: Schema.optionalKey(ProbeDebugInfo),
});
export type ProbeEvent = typeof ProbeEvent.Type;

export const ProbeClient = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(120)),
  page: Schema.String.check(Schema.isMaxLength(512)),
  title: Schema.String.check(Schema.isMaxLength(256)),
  office: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  connected: Schema.Boolean,
  firstSeen: Schema.Number,
  lastSeen: Schema.Number,
  pendingSyncs: NonNegativeInt,
  pendingRequests: NonNegativeInt,
  loadedAfterMs: Schema.NullOr(Schema.Number),
  droppedEvents: NonNegativeInt,
  visible: Schema.optionalKey(Schema.Boolean),
  commands: Schema.optionalKey(Schema.Boolean),
  probeVersion: Schema.optionalKey(NonNegativeInt),
});
export type ProbeClient = typeof ProbeClient.Type;

export const Distribution = Schema.Struct({
  count: NonNegativeInt,
  total: Schema.Number,
  min: Schema.Number,
  p50: Schema.Number,
  p95: Schema.Number,
  p99: Schema.Number,
  max: Schema.Number,
  mean: Schema.Number,
});
export type Distribution = typeof Distribution.Type;

export const NamedDistribution = Schema.Struct({
  name: Schema.String.check(Schema.isMaxLength(256)),
  ...Distribution.fields,
});
export type NamedDistribution = typeof NamedDistribution.Type;

export const ProbeProcessMetrics = Schema.Struct({
  cpuPercent: Schema.Number,
  memoryMb: Schema.Number,
  processCount: NonNegativeInt,
  sampledAt: Schema.Number,
});
export type ProbeProcessMetrics = typeof ProbeProcessMetrics.Type;

export const ProbeSummary = Schema.Struct({
  runs: Distribution,
  syncs: Distribution,
  syncFailures: NonNegativeInt,
  requests: Distribution,
  requestFailures: NonNegativeInt,
  resources: NonNegativeInt,
  transferBytes: NonNegativeInt,
  errors: NonNegativeInt,
  warnings: NonNegativeInt,
  jank: Distribution,
  measures: Schema.Array(NamedDistribution).check(Schema.isMaxLength(100)),
  process: Schema.optionalKey(Schema.NullOr(ProbeProcessMetrics)),
});
export type ProbeSummary = typeof ProbeSummary.Type;

export const ProbeStatus = Schema.Struct({
  armed: Schema.Boolean,
  listening: Schema.Boolean,
  port: PortSchema,
  unavailable: Schema.NullOr(Schema.String),
  clients: Schema.Array(ProbeClient).check(Schema.isMaxLength(20)),
  nextSequence: NonNegativeInt,
  dropped: NonNegativeInt,
  summary: ProbeSummary,
});
export type ProbeStatus = typeof ProbeStatus.Type;

export const ProbeBundler = Schema.Literals([
  "webpack",
  "vite",
  "next",
  "esbuild",
  "parcel",
  "html",
  "unknown",
]);
export type ProbeBundler = typeof ProbeBundler.Type;
export type ProbeSnippetTarget = ProbeBundler;

export const ProbeSetup = Schema.Struct({
  projectRoot: Schema.String,
  bundler: ProbeBundler,
  framework: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  frameworkVersion: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)))),
  devServerUrl: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))),
  configFile: Schema.NullOr(Schema.String),
  entryFiles: Schema.Array(Schema.String).check(Schema.isMaxLength(20)),
  manifests: Schema.Array(Schema.String).check(Schema.isMaxLength(20)),
  proxyConfigured: Schema.Boolean,
  loaderInstalled: Schema.Boolean,
  proxySnippet: Schema.String,
  loaderSnippet: Schema.String,
  instructions: Schema.String,
  patches: Schema.optionalKey(Schema.Array(ProbePatch).check(Schema.isMaxLength(10))),
  manifestReports: Schema.optionalKey(Schema.Array(ManifestReport).check(Schema.isMaxLength(20))),
  warnings: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(2000))).check(Schema.isMaxLength(20)),
  ),
});
export type ProbeSetup = typeof ProbeSetup.Type;

export function excelProbeSnippets(
  bundler: ProbeBundler,
  port: number = EXCEL_PROBE_DEFAULT_PORT,
): { readonly proxySnippet: string; readonly loaderSnippet: string } {
  const target = `http://127.0.0.1:${port}`;
  let proxySnippet: string;
  if (bundler === "vite") {
    proxySnippet = `// vite.config.ts (inside server.proxy)\n"${EXCEL_PROBE_PATH}": {\n  target: "${target}",\n  changeOrigin: true,\n  xfwd: true,\n}`;
  } else if (bundler === "next") {
    proxySnippet = `// next.config.mjs (inside async rewrites(), dev only)\nasync rewrites() {\n  return process.env.NODE_ENV === "development"\n    ? [{ source: "${EXCEL_PROBE_PATH}/:path*", destination: "${target}${EXCEL_PROBE_PATH}/:path*" }]\n    : [];\n}`;
  } else if (bundler === "parcel") {
    proxySnippet = `// .proxyrc.json (Parcel development proxy)\n{\n  "${EXCEL_PROBE_PATH}": {\n    "target": "${target}",\n    "changeOrigin": true,\n    "xfwd": true\n  }\n}`;
  } else if (bundler === "html") {
    proxySnippet = `<!-- Forward ${EXCEL_PROBE_PATH}/* to ${target} in your dev server (e.g. http-server -P ${target}) -->`;
  } else if (bundler === "esbuild") {
    proxySnippet = `// Dev server proxy middleware\nif (req.url?.startsWith("${EXCEL_PROBE_PATH}")) {\n  // forward to ${target}\n}`;
  } else {
    proxySnippet = `// webpack.config.js (inside devServer.proxy)\n[\n  {\n    context: ["${EXCEL_PROBE_PATH}"],\n    target: "${target}",\n    changeOrigin: true,\n    xfwd: true,\n    logLevel: "silent",\n  },\n]`;
  }

  const loaderSnippet = `<!-- Dev-only Cinderdeck Excel telemetry probe (in taskpane.html <head>) -->\n<script src="${EXCEL_PROBE_SCRIPT_PATH}" defer></script>`;
  return { proxySnippet, loaderSnippet };
}

export const ProbeAction = Schema.Literals([
  "status",
  "arm",
  "disarm",
  "read",
  "reset",
  "setup",
  "diagnose",
  "applySetup",
  "removeSetup",
]);
export type ProbeAction = typeof ProbeAction.Type;

export const ProbeRequest = Schema.Struct({
  action: ProbeAction,
  after: Schema.optionalKey(NonNegativeInt),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  kinds: Schema.optionalKey(Schema.Array(ProbeEventKind).check(Schema.isMaxLength(14))),
  include: Schema.optionalKey(
    Schema.Array(Schema.Literals(["diagnostics"])).check(Schema.isMaxLength(4)),
  ),
  projectRoot: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  waitForClientMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30_000 })),
  ),
  waitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 25_000 }))),
  patchIds: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(120))).check(Schema.isMaxLength(10)),
  ),
  expect: Schema.optionalKey(Schema.Array(ProbePatchExpectation).check(Schema.isMaxLength(10))),
  threadId: Schema.optionalKey(ThreadId),
});
export type ProbeRequest = typeof ProbeRequest.Type;

export const ProbeResult = Schema.Struct({
  status: ProbeStatus,
  events: Schema.Array(ProbeEvent).check(Schema.isMaxLength(500)),
  setup: Schema.NullOr(ProbeSetup),
  cursor: Schema.optionalKey(NonNegativeInt),
  diagnostics: Schema.optionalKey(Schema.NullOr(ProbeDiagnostics)),
  applied: Schema.optionalKey(Schema.Array(ProbePatch).check(Schema.isMaxLength(10))),
});
export type ProbeResult = typeof ProbeResult.Type;

export const ExcelProbeStreamEvent = Schema.Struct({
  type: Schema.Literals(["snapshot", "batch"]),
  status: ProbeStatus,
  events: Schema.Array(ProbeEvent).check(Schema.isMaxLength(500)),
  diagnostics: Schema.optionalKey(Schema.NullOr(ProbeDiagnostics)),
});
export type ExcelProbeStreamEvent = typeof ExcelProbeStreamEvent.Type;

export const BenchmarkStepAction = Schema.Literals([
  "click",
  "press",
  "type",
  "key",
  "drag",
  "scroll",
  "move",
  "focus",
  "wait",
]);
export type BenchmarkStepAction = typeof BenchmarkStepAction.Type;

export const BenchmarkStepUntil = Schema.Struct({
  mark: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  measure: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
});
export type BenchmarkStepUntil = typeof BenchmarkStepUntil.Type;

export const BenchmarkStep = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  action: BenchmarkStepAction,
  ...NativeInputFields,
  waitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 }))),
  until: Schema.optionalKey(BenchmarkStepUntil),
  settleMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 10_000 })),
  ),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 300_000 })),
  ),
});
export type BenchmarkStep = typeof BenchmarkStep.Type;

export const BenchmarkSample = Schema.Struct({
  iteration: NonNegativeInt,
  label: Schema.String.check(Schema.isMaxLength(120)),
  start: Schema.Number,
  duration: Schema.Number,
  timedOut: Schema.Boolean,
  firstPaint: Schema.NullOr(Schema.Number),
  lastPaint: Schema.NullOr(Schema.Number),
  runs: NonNegativeInt,
  syncs: NonNegativeInt,
  syncTime: Schema.Number,
  syncFailures: NonNegativeInt,
  requests: NonNegativeInt,
  requestTime: Schema.Number,
  requestFailures: NonNegativeInt,
  resources: NonNegativeInt,
  transferBytes: NonNegativeInt,
  errors: NonNegativeInt,
  jankMax: Schema.Number,
  cpuAverage: Schema.NullOr(Schema.Number),
  cpuPeak: Schema.NullOr(Schema.Number),
  memoryPeak: Schema.NullOr(Schema.Number),
  memoryDelta: Schema.NullOr(Schema.Number),
  measures: Schema.Array(NamedDistribution).check(Schema.isMaxLength(50)),
});
export type BenchmarkSample = typeof BenchmarkSample.Type;

export const BenchmarkStepStats = Schema.Struct({
  label: Schema.String.check(Schema.isMaxLength(120)),
  samples: NonNegativeInt,
  timedOut: NonNegativeInt,
  errors: NonNegativeInt,
  duration: Distribution,
  firstPaint: Schema.NullOr(Distribution),
  syncs: Distribution,
  syncTime: Distribution,
  requests: Distribution,
  requestTime: Distribution,
  transferBytes: Distribution,
  jankMax: Distribution,
  cpuAverage: Schema.NullOr(Distribution),
  memoryPeak: Schema.NullOr(Distribution),
  memoryDelta: Schema.NullOr(Distribution),
  measures: Schema.Array(NamedDistribution).check(Schema.isMaxLength(50)),
});
export type BenchmarkStepStats = typeof BenchmarkStepStats.Type;

export const BenchmarkVerdict = Schema.Literals(["regression", "improvement", "unchanged"]);
export type BenchmarkVerdict = typeof BenchmarkVerdict.Type;

export const BenchmarkStepComparison = Schema.Struct({
  label: Schema.String.check(Schema.isMaxLength(120)),
  baselineP50: Schema.Number,
  currentP50: Schema.Number,
  baselineP95: Schema.Number,
  currentP95: Schema.Number,
  baselineP99: Schema.Number,
  currentP99: Schema.Number,
  deltaP50Percent: Schema.Number,
  deltaP95Percent: Schema.Number,
  deltaP99Percent: Schema.Number,
  verdict: BenchmarkVerdict,
});
export type BenchmarkStepComparison = typeof BenchmarkStepComparison.Type;

export const BenchmarkComparison = Schema.Struct({
  baselineId: Schema.String,
  baselineName: Schema.String,
  steps: Schema.Array(BenchmarkStepComparison).check(Schema.isMaxLength(40)),
});
export type BenchmarkComparison = typeof BenchmarkComparison.Type;

export const BenchmarkState = Schema.Literals(["running", "completed", "failed", "cancelled"]);
export type BenchmarkState = typeof BenchmarkState.Type;

export const BenchmarkReport = Schema.Struct({
  id: Schema.String,
  name: Schema.String.check(Schema.isMaxLength(160)),
  state: BenchmarkState,
  createdAt: Schema.Number,
  finishedAt: Schema.NullOr(Schema.Number),
  progress: Schema.Struct({
    iteration: NonNegativeInt,
    iterations: NonNegativeInt,
    step: Schema.String,
  }),
  target: Schema.Struct({
    app: Schema.String,
    title: Schema.String,
  }),
  clients: NonNegativeInt,
  iterations: PositiveInt,
  warmup: NonNegativeInt,
  region: Schema.NullOr(NormalizedRegion),
  paintMeasured: Schema.Boolean,
  processesMeasured: NonNegativeInt,
  steps: Schema.Array(BenchmarkStepStats).check(Schema.isMaxLength(40)),
  samples: Schema.Array(BenchmarkSample).check(Schema.isMaxLength(2000)),
  warnings: Schema.Array(Schema.String).check(Schema.isMaxLength(50)),
  error: Schema.NullOr(Schema.String),
  comparison: Schema.NullOr(BenchmarkComparison),
  tags: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(Schema.isMaxLength(16)),
  ),
  diagnostics: Schema.optionalKey(Schema.NullOr(ProbeDiagnostics)),
  spec: Schema.optionalKey(
    Schema.Struct({
      setup: Schema.Array(BenchmarkStep).check(Schema.isMaxLength(20)),
      steps: Schema.Array(BenchmarkStep).check(Schema.isMaxLength(20)),
      settleMs: NonNegativeInt,
      timeoutMs: NonNegativeInt,
    }),
  ),
});
export type BenchmarkReport = typeof BenchmarkReport.Type;

export const BenchmarkListingStep = Schema.Struct({
  label: Schema.String,
  p50: Schema.Number,
  p95: Schema.Number,
  p99: Schema.Number,
});

export const BenchmarkListing = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  state: BenchmarkState,
  createdAt: Schema.Number,
  iterations: PositiveInt,
  steps: Schema.Array(BenchmarkListingStep).check(Schema.isMaxLength(40)),
  regressions: NonNegativeInt,
  improvements: NonNegativeInt,
  tags: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(Schema.isMaxLength(16)),
  ),
});
export type BenchmarkListing = typeof BenchmarkListing.Type;

export const BenchmarkExport = Schema.Struct({
  format: Schema.Literals(["json", "markdown", "csv"]),
  text: Schema.String.check(Schema.isMaxLength(240_000)),
});
export type BenchmarkExport = typeof BenchmarkExport.Type;

export const BenchmarkAction = Schema.Literals([
  "start",
  "get",
  "list",
  "cancel",
  "delete",
  "export",
  "tag",
]);
export type BenchmarkAction = typeof BenchmarkAction.Type;

export const BenchmarkRequest = Schema.Struct({
  action: BenchmarkAction,
  sessionId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  runId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  iterations: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  warmup: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))),
  setup: Schema.optionalKey(Schema.Array(BenchmarkStep).check(Schema.isMaxLength(20))),
  steps: Schema.optionalKey(Schema.Array(BenchmarkStep).check(Schema.isMaxLength(20))),
  region: Schema.optionalKey(NormalizedRegion),
  settleMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 10_000 })),
  ),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 300_000 })),
  ),
  baselineId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  baselineTag: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  tag: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  format: Schema.optionalKey(Schema.Literals(["json", "markdown", "csv"])),
  includeSamples: Schema.optionalKey(Schema.Boolean),
  waitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 55_000 }))),
  threadId: Schema.optionalKey(ThreadId),
});
export type BenchmarkRequest = typeof BenchmarkRequest.Type;

export const BenchmarkResult = Schema.Struct({
  report: Schema.NullOr(BenchmarkReport),
  reports: Schema.Array(BenchmarkListing).check(Schema.isMaxLength(100)),
  exported: Schema.optionalKey(Schema.NullOr(BenchmarkExport)),
});
export type BenchmarkResult = typeof BenchmarkResult.Type;

export const DebugEndpoint = Schema.Struct({
  endpoint: Schema.String.check(Schema.isMaxLength(256)),
});
export type DebugEndpoint = typeof DebugEndpoint.Type;

export const DebugTarget = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(256)),
  title: Schema.String.check(Schema.isMaxLength(512)),
  url: Schema.String.check(Schema.isMaxLength(1024)),
  type: Schema.String.check(Schema.isMaxLength(64)),
  app: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  bundleId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  pid: Schema.optionalKey(NonNegativeInt),
  width: Schema.optionalKey(NonNegativeInt),
  height: Schema.optionalKey(NonNegativeInt),
});
export type DebugTarget = typeof DebugTarget.Type;

export const DebugOpen = Schema.Struct({
  endpoint: Schema.String.check(Schema.isMaxLength(256)),
  bundleId: Schema.String.check(Schema.isMaxLength(160)),
  threadId: Schema.optionalKey(ThreadId),
});
export type DebugOpen = typeof DebugOpen.Type;

export const DebugOpenResult = Schema.Struct({
  opened: Schema.Boolean,
  windows: Schema.Boolean,
  targets: Schema.Array(DebugTarget).check(Schema.isMaxLength(200)),
});
export type DebugOpenResult = typeof DebugOpenResult.Type;

export const DebugAttach = Schema.Struct({
  endpoint: Schema.String.check(Schema.isMaxLength(256)),
  targetId: Schema.String.check(Schema.isMaxLength(256)),
  threadId: Schema.optionalKey(ThreadId),
});
export type DebugAttach = typeof DebugAttach.Type;

export const DebugIdentity = Schema.Struct({
  sessionId: Schema.String.check(Schema.isMaxLength(120)),
  threadId: Schema.optionalKey(ThreadId),
});
export type DebugIdentity = typeof DebugIdentity.Type;

export const DebugSessionState = Schema.Literals(["connected", "disconnected"]);
export type DebugSessionState = typeof DebugSessionState.Type;

export const DebugSession = Schema.Struct({
  sessionId: Schema.String.check(Schema.isMaxLength(120)),
  endpoint: Schema.String.check(Schema.isMaxLength(256)),
  target: DebugTarget,
  state: DebugSessionState,
  paused: Schema.Boolean,
  capturePaused: Schema.optionalKey(Schema.Boolean),
});
export type DebugSession = typeof DebugSession.Type;

export const DebugConflict = Schema.Struct({
  session: DebugSession,
  threadId: Schema.NullOr(ThreadId),
  threadTitle: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
});
export type DebugConflict = typeof DebugConflict.Type;

export const DebugEventKind = Schema.Literals([
  "console",
  "exception",
  "network",
  "navigation",
  "debugger",
  "connection",
  "action",
]);
export type DebugEventKind = typeof DebugEventKind.Type;

export const DebugEvent = Schema.Struct({
  sequence: NonNegativeInt,
  at: Schema.Number,
  kind: DebugEventKind,
  level: ProbeEventLevel,
  text: Schema.String.check(Schema.isMaxLength(4000)),
});
export type DebugEvent = typeof DebugEvent.Type;

export const DebugCallFrame = Schema.Struct({
  callFrameId: Schema.String,
  functionName: Schema.String,
  url: Schema.String,
  lineNumber: NonNegativeInt,
  columnNumber: NonNegativeInt,
});
export type DebugCallFrame = typeof DebugCallFrame.Type;

export const DebugRead = Schema.Struct({
  sessionId: Schema.String.check(Schema.isMaxLength(120)),
  after: NonNegativeInt,
  screenshot: Schema.Boolean,
  afterImage: Schema.optionalKey(NonNegativeInt),
  waitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_000 }))),
  interactive: Schema.optionalKey(Schema.Boolean),
  threadId: Schema.optionalKey(ThreadId),
});
export type DebugRead = typeof DebugRead.Type;

export const DebugSnapshot = Schema.Struct({
  session: DebugSession,
  events: Schema.Array(DebugEvent).check(Schema.isMaxLength(100)),
  nextSequence: NonNegativeInt,
  dropped: NonNegativeInt,
  image: Schema.NullOr(Schema.String.check(Schema.isMaxLength(800_000))),
  imageUnavailable: Schema.Boolean,
  imageSequence: Schema.optionalKey(NonNegativeInt),
  imageAt: Schema.optionalKey(Schema.Number),
  frameStats: Schema.optionalKey(FrameCaptureStats),
  callFrames: Schema.Array(DebugCallFrame).check(Schema.isMaxLength(40)),
});
export type DebugSnapshot = typeof DebugSnapshot.Type;

export const DebugCommandAction = Schema.Literals([
  // CDP actions
  "evaluate",
  "dom",
  "sources",
  "source",
  "breakpoint",
  "removeBreakpoint",
  "pause",
  "resume",
  "stepOver",
  "stepInto",
  "stepOut",
  "exceptions",
  // Native window actions
  "click",
  "press",
  "type",
  "key",
  "scroll",
  "drag",
  "move",
  "focus",
  "permissions",
  "snapshot",
  "pauseCapture",
  "resumeCapture",
  "metrics",
]);
export type DebugCommandAction = typeof DebugCommandAction.Type;

export const DebugCommand = Schema.Struct({
  sessionId: Schema.String.check(Schema.isMaxLength(120)),
  action: DebugCommandAction,
  ...NativeInputFields,
  expression: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_000))),
  selector: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  scriptId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  lineNumber: Schema.optionalKey(NonNegativeInt),
  columnNumber: Schema.optionalKey(NonNegativeInt),
  breakpointId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  state: Schema.optionalKey(Schema.Literals(["none", "uncaught", "all"])),
  diff: Schema.optionalKey(Schema.Boolean),
  scope: Schema.optionalKey(Schema.Literals(["window", "taskpane", "focused"])),
  depth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 }))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 500 }))),
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  interactive: Schema.optionalKey(Schema.Boolean),
  threadId: Schema.optionalKey(ThreadId),
});
export type DebugCommand = typeof DebugCommand.Type;

export const DebugCommandResult = Schema.Struct({
  ok: Schema.Boolean,
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(140_000))),
  elements: Schema.optionalKey(NonNegativeInt),
  truncated: Schema.optionalKey(Schema.Boolean),
  cached: Schema.optionalKey(Schema.Boolean),
  diffed: Schema.optionalKey(Schema.Boolean),
  at: Schema.optionalKey(Schema.Number),
  permissions: Schema.optionalKey(MacPermissionsStatus),
  metrics: Schema.optionalKey(ProbeProcessMetrics),
  breakpointId: Schema.optionalKey(Schema.String),
});
export type DebugCommandResult = typeof DebugCommandResult.Type;

export const ExcelSessionsQuery = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
});
export type ExcelSessionsQuery = typeof ExcelSessionsQuery.Type;

export const ExcelProbeSubscribeInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  after: Schema.optionalKey(NonNegativeInt),
});
export type ExcelProbeSubscribeInput = typeof ExcelProbeSubscribeInput.Type;

export const ExcelSessionStreamEvent = Schema.Struct({
  sessions: Schema.Array(DebugSession).check(Schema.isMaxLength(32)),
  permissions: Schema.optionalKey(MacPermissionsStatus),
});
export type ExcelSessionStreamEvent = typeof ExcelSessionStreamEvent.Type;

export const ExternalDebugErrorReason = Schema.Literals([
  "invalid_endpoint",
  "unavailable",
  "target_missing",
  "busy",
  "session_missing",
  "disconnected",
  "timeout",
  "unsupported",
  "invalid_command",
  "too_large",
  "screen_permission",
  "accessibility_permission",
  "automation_permission",
  // The user has not allowed agents to use the app.
  "access_denied",
  "native_unavailable",
  "app_missing",
]);
export type ExternalDebugErrorReason = typeof ExternalDebugErrorReason.Type;

export class ExternalDebugError extends Schema.TaggedError<ExternalDebugError>()(
  "ExternalDebugError",
  {
    reason: ExternalDebugErrorReason,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const ExternalSessionId = Schema.String.check(Schema.isPattern(/^external:[a-f0-9-]{36}$/));
export type ExternalSessionId = typeof ExternalSessionId.Type;

export const ExternalSessionRole = Schema.Literals(["writer", "reviewer", "observer"]);
export type ExternalSessionRole = typeof ExternalSessionRole.Type;

export const ExternalSessionView = Schema.Struct({
  sessionId: ExternalSessionId,
  workspaceId: TrimmedNonEmptyString,
  providerName: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  providerSessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  role: ExternalSessionRole,
  connection: Schema.Literals(["connected", "stale"]),
  leaseSeconds: PositiveInt,
  lastSequence: NonNegativeInt,
  registeredAt: Schema.Number,
  lastSeenAt: Schema.Number,
  expiresAt: Schema.Number,
  archivedAt: Schema.NullOr(Schema.Number),
  control: Schema.Struct({
    transcript: Schema.Literal(false),
    interrupt: Schema.Literal(false),
    resume: Schema.Literal(false),
    approvals: Schema.Literal(false),
  }),
});
export type ExternalSessionView = typeof ExternalSessionView.Type;

export const ExternalSessionErrorReason = Schema.Literals([
  "invalid_request",
  "unauthorized",
  "stale",
  "wrong_context",
  "source_unavailable",
  "missing",
  "capacity",
  "storage",
]);
export type ExternalSessionErrorReason = typeof ExternalSessionErrorReason.Type;

export class ExternalSessionError extends Schema.TaggedError<ExternalSessionError>()(
  "ExternalSessionError",
  {
    reason: ExternalSessionErrorReason,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const wbId = TrimmedNonEmptyString.check(Schema.isMaxLength(240));
const wbShort = Schema.String.check(Schema.isMaxLength(500));
const wbLong = Schema.String.check(Schema.isMaxLength(4000));
const wbFinite = Schema.Number.check(Schema.isFinite());

export const WorkbookCellValue = Schema.Union([
  Schema.String.check(Schema.isMaxLength(1000)),
  Schema.Number,
  Schema.Boolean,
  Schema.Null,
]);
export type WorkbookCellValue = typeof WorkbookCellValue.Type;

const wbCellRow = Schema.Array(WorkbookCellValue).check(Schema.isMaxLength(100));
const wbStringRow = Schema.Array(Schema.String.check(Schema.isMaxLength(1000))).check(
  Schema.isMaxLength(100),
);

export const WorkbookRangeData = Schema.Struct({
  address: wbShort,
  sheetName: Schema.optionalKey(wbShort),
  rowCount: NonNegativeInt,
  columnCount: NonNegativeInt,
  totalRows: Schema.optionalKey(NonNegativeInt),
  totalColumns: Schema.optionalKey(NonNegativeInt),
  truncated: Schema.optionalKey(Schema.Boolean),
  values: Schema.optionalKey(Schema.Array(wbCellRow).check(Schema.isMaxLength(500))),
  formulas: Schema.optionalKey(Schema.Array(wbStringRow).check(Schema.isMaxLength(500))),
  numberFormats: Schema.optionalKey(Schema.Array(wbStringRow).check(Schema.isMaxLength(500))),
  valueTypes: Schema.optionalKey(Schema.Array(wbStringRow).check(Schema.isMaxLength(500))),
  text: Schema.optionalKey(Schema.Array(wbStringRow).check(Schema.isMaxLength(500))),
});
export type WorkbookRangeData = typeof WorkbookRangeData.Type;

export const WorkbookSheetInfo = Schema.Struct({
  id: Schema.optionalKey(wbShort),
  name: wbShort,
  visibility: wbShort,
  position: Schema.optionalKey(NonNegativeInt),
  usedRangeAddress: Schema.optionalKey(Schema.NullOr(wbShort)),
  rowCount: Schema.optionalKey(NonNegativeInt),
  columnCount: Schema.optionalKey(NonNegativeInt),
});
export type WorkbookSheetInfo = typeof WorkbookSheetInfo.Type;

export const WorkbookTableInfo = Schema.Struct({
  id: Schema.optionalKey(wbShort),
  name: wbShort,
  sheetName: Schema.optionalKey(wbShort),
  address: Schema.optionalKey(wbShort),
  rowCount: Schema.optionalKey(NonNegativeInt),
  headerCount: Schema.optionalKey(NonNegativeInt),
  columns: Schema.optionalKey(Schema.Array(wbShort).check(Schema.isMaxLength(64))),
});
export type WorkbookTableInfo = typeof WorkbookTableInfo.Type;

export const WorkbookNamedItemInfo = Schema.Struct({
  name: wbShort,
  type: Schema.optionalKey(wbShort),
  formula: Schema.optionalKey(wbLong),
  value: Schema.optionalKey(wbLong),
  scope: Schema.optionalKey(wbShort),
  sheetName: Schema.optionalKey(wbShort),
});
export type WorkbookNamedItemInfo = typeof WorkbookNamedItemInfo.Type;

export const WorkbookSnapshotData = Schema.Struct({
  workbookName: wbShort,
  host: wbShort,
  platform: wbShort,
  version: Schema.optionalKey(wbShort),
  excelApiVersion: Schema.optionalKey(wbShort),
  calculationMode: Schema.optionalKey(wbShort),
  activeSheet: wbShort,
  sheets: Schema.Array(WorkbookSheetInfo).check(Schema.isMaxLength(100)),
  selection: Schema.optionalKey(Schema.NullOr(WorkbookRangeData)),
  tables: Schema.Array(WorkbookTableInfo).check(Schema.isMaxLength(100)),
  namedItems: Schema.Array(WorkbookNamedItemInfo).check(Schema.isMaxLength(200)),
  truncated: Schema.optionalKey(Schema.Boolean),
  warnings: Schema.optionalKey(Schema.Array(wbShort).check(Schema.isMaxLength(12))),
  capturedAt: wbFinite,
});
export type WorkbookSnapshotData = typeof WorkbookSnapshotData.Type;

export const DomSummaryElement = Schema.Struct({
  tag: Schema.String.check(Schema.isMaxLength(64)),
  id: Schema.optionalKey(wbShort),
  classes: Schema.optionalKey(wbShort),
  role: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
  rect: Schema.optionalKey(
    Schema.Struct({
      x: Schema.Number,
      y: Schema.Number,
      width: Schema.Number,
      height: Schema.Number,
    }),
  ),
});
export type DomSummaryElement = typeof DomSummaryElement.Type;

export const DomSummaryData = Schema.Struct({
  title: wbShort,
  url: wbLong,
  viewport: Schema.optionalKey(
    Schema.Struct({
      width: NonNegativeInt,
      height: NonNegativeInt,
    }),
  ),
  elementCount: NonNegativeInt,
  elements: Schema.Array(DomSummaryElement).check(Schema.isMaxLength(150)),
  html: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(24_000))),
});
export type DomSummaryData = typeof DomSummaryData.Type;

export const EvalResultData = Schema.Struct({
  resultType: Schema.String.check(Schema.isMaxLength(64)),
  preview: Schema.String.check(Schema.isMaxLength(8000)),
  value: Schema.optionalKey(Schema.Unknown),
  isError: Schema.optionalKey(Schema.Boolean),
  errorMessage: Schema.optionalKey(wbLong),
  debugInfo: Schema.optionalKey(ProbeDebugInfo),
  durationMs: wbFinite,
});
export type EvalResultData = typeof EvalResultData.Type;

export const WorkbookError = Schema.Struct({
  code: Schema.String.check(Schema.isMaxLength(80)),
  message: wbLong,
});
export type WorkbookError = typeof WorkbookError.Type;

export const RangeIncludeField = Schema.Literals([
  "values",
  "formulas",
  "numberFormats",
  "valueTypes",
  "text",
]);
export type RangeIncludeField = typeof RangeIncludeField.Type;

export const WorkbookReadRequest = Schema.Struct({
  action: Schema.Literals(["snapshot", "readRange", "domSummary", "clients"]),
  clientId: Schema.optionalKey(wbId),
  previewRows: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  previewColumns: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
  address: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  sheetName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  include: Schema.optionalKey(Schema.Array(RangeIncludeField).check(Schema.isMaxLength(5))),
  selector: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  html: Schema.optionalKey(Schema.Boolean),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 30_000 })),
  ),
  threadId: Schema.optionalKey(ThreadId),
});
export type WorkbookReadRequest = typeof WorkbookReadRequest.Type;

export const WorkbookEvalRequest = Schema.Struct({
  action: Schema.Literals(["eval", "reload"]),
  clientId: Schema.optionalKey(wbId),
  code: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_000))),
  mode: Schema.optionalKey(Schema.Literals(["expression", "excel"])),
  force: Schema.optionalKey(Schema.Boolean),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 30_000 })),
  ),
  threadId: Schema.optionalKey(ThreadId),
});
export type WorkbookEvalRequest = typeof WorkbookEvalRequest.Type;

export const WorkbookRequest = Schema.Struct({
  action: Schema.Literals(["snapshot", "readRange", "domSummary", "clients", "eval", "reload"]),
  clientId: Schema.optionalKey(wbId),
  previewRows: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  previewColumns: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
  address: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  sheetName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  include: Schema.optionalKey(Schema.Array(RangeIncludeField).check(Schema.isMaxLength(5))),
  selector: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  html: Schema.optionalKey(Schema.Boolean),
  code: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_000))),
  mode: Schema.optionalKey(Schema.Literals(["expression", "excel"])),
  force: Schema.optionalKey(Schema.Boolean),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 30_000 })),
  ),
  threadId: Schema.optionalKey(ThreadId),
});
export type WorkbookRequest = typeof WorkbookRequest.Type;

export const WorkbookResult = Schema.Struct({
  ok: Schema.Boolean,
  clientId: Schema.NullOr(wbId),
  durationMs: NonNegativeInt,
  clients: Schema.Array(ProbeClient).check(Schema.isMaxLength(20)),
  snapshot: Schema.optionalKey(Schema.NullOr(WorkbookSnapshotData)),
  range: Schema.optionalKey(Schema.NullOr(WorkbookRangeData)),
  dom: Schema.optionalKey(Schema.NullOr(DomSummaryData)),
  evalResult: Schema.optionalKey(Schema.NullOr(EvalResultData)),
  reloaded: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.NullOr(WorkbookError)),
});
export type WorkbookResult = typeof WorkbookResult.Type;

export const SideloadEntry = Schema.Struct({
  fileName: wbShort,
  path: wbLong,
  managedByCinderdeck: Schema.Boolean,
  stale: Schema.optionalKey(Schema.Boolean),
  report: ManifestReport,
});
export type SideloadEntry = typeof SideloadEntry.Type;

export const DoctorFixId = Schema.Literals([
  "inspector.enable",
  "inspector.disable",
  "sideload.add",
  "sideload.remove",
  "cache.clear",
]);
export type DoctorFixId = typeof DoctorFixId.Type;

export const DoctorCheck = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(120)),
  title: wbShort,
  status: Schema.Literals(["ok", "warn", "error", "unknown", "na"]),
  summary: wbLong,
  detail: Schema.optionalKey(wbLong),
  fixIds: Schema.optionalKey(Schema.Array(DoctorFixId).check(Schema.isMaxLength(8))),
  commandHint: Schema.optionalKey(wbLong),
  settingsUrl: Schema.optionalKey(wbShort),
});
export type DoctorCheck = typeof DoctorCheck.Type;

export const DoctorExcelInfo = Schema.Struct({
  installed: Schema.Boolean,
  path: Schema.NullOr(wbLong),
  version: Schema.NullOr(wbShort),
  build: Schema.NullOr(wbShort),
  isAppStore: Schema.Boolean,
  runningPids: Schema.Array(NonNegativeInt).check(Schema.isMaxLength(32)),
  developerExtras: Schema.NullOr(Schema.Boolean),
});
export type DoctorExcelInfo = typeof DoctorExcelInfo.Type;

export const DoctorPermissionsInfo = Schema.Struct({
  screenRecording: Schema.NullOr(Schema.Boolean),
  accessibility: Schema.NullOr(Schema.Boolean),
});
export type DoctorPermissionsInfo = typeof DoctorPermissionsInfo.Type;

export const DoctorCacheInfo = Schema.Struct({
  totalBytes: Schema.NullOr(NonNegativeInt),
  fileCount: Schema.NullOr(NonNegativeInt),
  accessBlocked: Schema.Boolean,
});
export type DoctorCacheInfo = typeof DoctorCacheInfo.Type;

export const DoctorFixResult = Schema.Struct({
  fixId: DoctorFixId,
  ok: Schema.Boolean,
  message: wbLong,
  restartRequired: Schema.optionalKey(Schema.Boolean),
  blocked: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  removedFiles: Schema.optionalKey(NonNegativeInt),
  freedBytes: Schema.optionalKey(NonNegativeInt),
  dryRun: Schema.optionalKey(Schema.Boolean),
  entry: Schema.optionalKey(wbShort),
});
export type DoctorFixResult = typeof DoctorFixResult.Type;

export const DoctorRequest = Schema.Struct({
  action: Schema.Literals(["check", "fix"]),
  projectRoot: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  fixId: Schema.optionalKey(DoctorFixId),
  manifestPath: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  entry: Schema.optionalKey(wbId),
  replace: Schema.optionalKey(Schema.Boolean),
  dryRun: Schema.optionalKey(Schema.Boolean),
  // With check: report only the project's manifests and leave Excel's own files alone. macOS asks
  // the person before an app reads those, so nothing may do it unprompted.
  projectOnly: Schema.optionalKey(Schema.Boolean),
  threadId: Schema.optionalKey(ThreadId),
});
export type DoctorRequest = typeof DoctorRequest.Type;

export const DoctorResult = Schema.Struct({
  checkedAt: Schema.String,
  excel: DoctorExcelInfo,
  permissions: DoctorPermissionsInfo,
  sideloads: Schema.Array(SideloadEntry).check(Schema.isMaxLength(100)),
  projectManifests: Schema.Array(ManifestReport).check(Schema.isMaxLength(20)),
  cache: DoctorCacheInfo,
  checks: Schema.Array(DoctorCheck).check(Schema.isMaxLength(32)),
  fixResult: Schema.optionalKey(Schema.NullOr(DoctorFixResult)),
});
export type DoctorResult = typeof DoctorResult.Type;

// Live workbooks: reading and editing what is open in Excel for Mac, with no add-in.
const liveText = (maximum: number) => Schema.String.check(Schema.isMaxLength(maximum));

// A formula starts with "=". Text that would read as one starts with an apostrophe.
export const ExcelCell = Schema.NullOr(
  Schema.Union([liveText(32_767), Schema.Finite, Schema.Boolean]),
);
export type ExcelCell = typeof ExcelCell.Type;

export const ExcelLiveBook = Schema.Struct({
  name: liveText(300),
  path: Schema.NullOr(liveText(4096)),
  saved: Schema.NullOr(Schema.Boolean),
  readOnly: Schema.NullOr(Schema.Boolean),
});
export type ExcelLiveBook = typeof ExcelLiveBook.Type;

export const ExcelLiveSheet = Schema.Struct({
  name: liveText(300),
  // Empty when nothing on the sheet has been used.
  used: liveText(60),
  visible: Schema.Boolean,
  protected: Schema.Boolean,
});
export type ExcelLiveSheet = typeof ExcelLiveSheet.Type;

const ExcelPlace = Schema.Struct({
  book: liveText(300),
  sheet: liveText(300),
  address: liveText(60),
});

export const ExcelEditOp = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("set"),
    range: liveText(400).annotate({
      description: "Sheet1!B2 or Sheet1!B2:D4. One cell anchors rows of any size.",
    }),
    rows: Schema.Array(Schema.Array(ExcelCell)).annotate({
      description:
        'Rows of cells. null leaves a cell as it is; "" clears it. 2026-01-31 becomes a date. Other text stays text: for 10% send 0.1 and set a numberFormat.',
    }),
  }),
  Schema.Struct({
    op: Schema.Literal("fill"),
    range: liveText(400),
    value: ExcelCell.annotate({
      description: "One value, or the first cell's formula; it adjusts across the range.",
    }),
  }),
  Schema.Struct({
    op: Schema.Literal("copy"),
    from: liveText(400),
    to: liveText(400).annotate({ description: "The top-left cell, or a range to repeat into." }),
  }),
  Schema.Struct({ op: Schema.Literal("clear"), range: liveText(400) }),
  Schema.Struct({
    op: Schema.Literal("format"),
    range: liveText(400),
    numberFormat: Schema.optionalKey(
      liveText(255).annotate({ description: 'An en-US Excel format, such as "#,##0.00".' }),
    ),
    bold: Schema.optionalKey(Schema.Boolean),
    italic: Schema.optionalKey(Schema.Boolean),
    wrap: Schema.optionalKey(Schema.Boolean),
    color: Schema.optionalKey(liveText(7).annotate({ description: "#RRGGBB" })),
    fill: Schema.optionalKey(liveText(7).annotate({ description: '#RRGGBB or "none"' })),
    align: Schema.optionalKey(Schema.Literals(["left", "center", "right", "general"])),
    columnWidth: Schema.optionalKey(
      Schema.Union([Schema.Finite, Schema.Literal("auto")]).annotate({
        description: "Characters, or auto to fit the contents.",
      }),
    ),
  }),
  Schema.Struct({
    op: Schema.Literals(["insert", "delete"]),
    range: liveText(400).annotate({
      description: "Whole rows (Sheet1!5:7) or whole columns (Sheet1!C:D).",
    }),
  }),
  Schema.Struct({ op: Schema.Literal("addSheet"), sheet: liveText(31) }),
  Schema.Struct({
    op: Schema.Literal("renameSheet"),
    sheet: liveText(300),
    to: liveText(31),
  }),
  Schema.Struct({
    op: Schema.Literal("name"),
    name: liveText(255),
    refersTo: Schema.NullOr(liveText(1000)).annotate({
      description: "Such as Sheet1!$B$2. null deletes the name.",
    }),
  }),
  Schema.Struct({
    op: Schema.Literal("chart"),
    range: liveText(400).annotate({ description: "The data, including its header cells." }),
    type: Schema.Literals([
      "column",
      "stackedColumn",
      "bar",
      "stackedBar",
      "line",
      "area",
      "pie",
      "scatter",
    ]),
    name: liveText(80),
    title: Schema.optionalKey(liveText(200)),
    at: Schema.optionalKey(
      liveText(400).annotate({ description: "Its top-left cell. Defaults beside the data." }),
    ),
  }),
]);
export type ExcelEditOp = typeof ExcelEditOp.Type;

const openBook = {
  book: Schema.optionalKey(
    liveText(300).annotate({
      description: "Name of an open workbook. May be left out when only one is open.",
    }),
  ),
};

// What an agent asks of the workbooks open in Excel.
export const ExcelCellsRequest = Schema.Struct({
  action: Schema.Literals(["books", "map", "read", "find"]),
  ...openBook,
  ranges: Schema.optionalKey(
    Schema.Array(liveText(400)).check(Schema.isMaxLength(40)).annotate({
      description:
        'For read: sheet-qualified ranges, whole sheets, names, or "selection" for what the user has selected.',
    }),
  ),
  detail: Schema.optionalKey(
    Schema.Literals(["all", "inputs", "none", "formats"]).annotate({
      description:
        "For read. all (default): formulas and every value. inputs: formulas and typed values, without results. none: formulas and a summary per column with counts, range, sum and samples, for large sheets. formats: number formats, fonts, fills and widths instead of contents.",
    }),
  ),
  text: Schema.optionalKey(
    liveText(500).annotate({ description: "For find: text in a value or formula, any case." }),
  ),
  maxChars: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 80_000 })).annotate({
      description: "For read: the size of the reply. Defaults to 24000.",
    }),
  ),
});
export type ExcelCellsRequest = typeof ExcelCellsRequest.Type;

export const ExcelEditRequest = Schema.Struct({
  action: Schema.Literals(["apply", "revert", "whatIf"]),
  ...openBook,
  label: Schema.optionalKey(
    liveText(200).annotate({ description: "For apply: what the edit does, shown to the user." }),
  ),
  ops: Schema.optionalKey(
    Schema.Array(ExcelEditOp).check(Schema.isMaxLength(200)).annotate({
      description: "For apply: steps in order. After an insert or delete, use the new addresses.",
    }),
  ),
  dryRun: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "For apply: report the effect, change nothing." }),
  ),
  change: Schema.optionalKey(liveText(40).annotate({ description: "For revert: the change id." })),
  inputs: Schema.optionalKey(
    Schema.Array(liveText(400))
      .check(Schema.isMaxLength(20))
      .annotate({ description: "For whatIf: the cells to vary." }),
  ),
  cases: Schema.optionalKey(
    Schema.Array(Schema.Array(ExcelCell))
      .check(Schema.isMaxLength(200))
      .annotate({ description: "For whatIf: one list of input values per case." }),
  ),
  outputs: Schema.optionalKey(
    Schema.Array(liveText(400))
      .check(Schema.isMaxLength(50))
      .annotate({ description: "For whatIf: the cells to report." }),
  ),
});
export type ExcelEditRequest = typeof ExcelEditRequest.Type;

export const ExcelAnalyzeRequest = Schema.Struct({
  action: Schema.Literals(["issues", "precedents", "dependents", "checkpoint", "diff", "changes"]),
  ...openBook,
  range: Schema.optionalKey(
    liveText(400).annotate({ description: "For precedents and dependents: the cell to trace." }),
  ),
  depth: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })).annotate({
      description: "For precedents and dependents. Defaults to 3.",
    }),
  ),
  since: Schema.optionalKey(
    liveText(40).annotate({ description: "For diff: a checkpoint id. Defaults to your latest." }),
  ),
});
export type ExcelAnalyzeRequest = typeof ExcelAnalyzeRequest.Type;

export const ExcelChange = Schema.Struct({
  id: liveText(40),
  at: Schema.Number,
  threadId: Schema.NullOr(ThreadId),
  book: liveText(300),
  label: liveText(200),
  state: Schema.Literals(["applied", "reverted"]),
  // What it touched, as sheet-qualified addresses or short phrases.
  places: Schema.Array(liveText(400)).check(Schema.isMaxLength(50)),
  cells: NonNegativeInt,
  formulas: NonNegativeInt,
  // Formulas that became plain values, and cells that now show an error they did not before.
  replacedFormulas: NonNegativeInt,
  newErrors: NonNegativeInt,
  notes: Schema.Array(liveText(1000)).check(Schema.isMaxLength(20)),
});
export type ExcelChange = typeof ExcelChange.Type;

export const ExcelChangeBlock = Schema.Struct({
  sheet: liveText(300),
  row: PositiveInt,
  column: PositiveInt,
  before: Schema.Array(Schema.Array(ExcelCell)),
  after: Schema.Array(Schema.Array(ExcelCell)),
  // Whether the change was larger than the part carried here.
  clipped: Schema.Boolean,
});
export type ExcelChangeBlock = typeof ExcelChangeBlock.Type;

export const ExcelIssue = Schema.Struct({
  kind: Schema.Literals([
    "error",
    "inconsistent-formula",
    "overwritten-formula",
    "hardcoded-number",
    "number-as-text",
    "circular",
    "volatile",
    "whole-column",
    "external-link",
  ]),
  severity: Schema.Literals(["high", "medium", "low"]),
  sheet: liveText(300),
  address: liveText(60),
  detail: liveText(1000),
  count: NonNegativeInt,
  affected: Schema.optionalKey(NonNegativeInt),
});
export type ExcelIssue = typeof ExcelIssue.Type;

export const ExcelTraceNode = Schema.Struct({
  sheet: liveText(300),
  address: liveText(60),
  depth: PositiveInt,
  formula: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(ExcelCell),
  via: Schema.optionalKey(Schema.String),
  typed: Schema.optionalKey(Schema.String),
});
export type ExcelTraceNode = typeof ExcelTraceNode.Type;

export const ExcelLiveRange = Schema.Struct({
  book: liveText(300),
  sheet: liveText(300),
  address: liveText(60),
  row: PositiveInt,
  column: PositiveInt,
  // What is stored, what it evaluates to, and how Excel displays it.
  cells: Schema.Array(Schema.Array(ExcelCell)),
  values: Schema.Array(Schema.Array(ExcelCell)),
  text: Schema.Array(Schema.Array(Schema.String)),
});
export type ExcelLiveRange = typeof ExcelLiveRange.Type;

// Everything a panel shows about Excel without asking, sent when it changes.
export const ExcelLiveStatus = Schema.Struct({
  running: Schema.Boolean,
  automation: Schema.Literals(["granted", "denied", "undetermined", "unknown"]),
  books: Schema.Array(ExcelLiveBook).check(Schema.isMaxLength(50)),
  selection: Schema.NullOr(ExcelPlace),
  // Whether the user has stopped agents from editing.
  paused: Schema.Boolean,
  changes: Schema.Array(ExcelChange).check(Schema.isMaxLength(200)),
  // Why the rest may be out of date, such as Excel showing a dialog.
  problem: Schema.NullOr(liveText(1000)),
});
export type ExcelLiveStatus = typeof ExcelLiveStatus.Type;

export const ExcelLiveSubscribeInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
});

const liveBook = { book: liveText(300) };
const liveThread = { threadId: Schema.optionalKey(ThreadId) };
export const ExcelLiveRequest = Schema.Union([
  // Asks macOS for permission to control Excel, which shows the system prompt once.
  Schema.Struct({ action: Schema.Literal("allow"), ...liveThread }),
  Schema.Struct({ action: Schema.Literal("sheets"), ...liveBook, ...liveThread }),
  Schema.Struct({
    action: Schema.Literal("range"),
    ...liveBook,
    sheet: liveText(300),
    row: PositiveInt,
    column: PositiveInt,
    rows: PositiveInt.check(Schema.isLessThanOrEqualTo(200)),
    columns: PositiveInt.check(Schema.isLessThanOrEqualTo(60)),
    ...liveThread,
  }),
  // Shows a range in Excel, without bringing Excel forward.
  Schema.Struct({
    action: Schema.Literal("show"),
    ...liveBook,
    sheet: liveText(300),
    address: liveText(60),
    ...liveThread,
  }),
  Schema.Struct({ action: Schema.Literal("issues"), ...liveBook, ...liveThread }),
  Schema.Struct({
    action: Schema.Literal("trace"),
    ...liveBook,
    sheet: liveText(300),
    address: liveText(60),
    direction: Schema.Literals(["precedents", "dependents"]),
    ...liveThread,
  }),
  Schema.Struct({ action: Schema.Literal("change"), id: liveText(40), ...liveThread }),
  Schema.Struct({ action: Schema.Literal("revert"), id: liveText(40), ...liveThread }),
  Schema.Struct({ action: Schema.Literal("pause"), paused: Schema.Boolean, ...liveThread }),
]);
export type ExcelLiveRequest = typeof ExcelLiveRequest.Type;

export const ExcelLiveResult = Schema.Struct({
  sheets: Schema.optionalKey(Schema.Array(ExcelLiveSheet)),
  range: Schema.optionalKey(ExcelLiveRange),
  issues: Schema.optionalKey(Schema.Array(ExcelIssue)),
  // What a scan could not check, such as sheets beyond its size limit.
  unchecked: Schema.optionalKey(Schema.Array(Schema.String)),
  trace: Schema.optionalKey(Schema.Array(ExcelTraceNode)),
  truncated: Schema.optionalKey(Schema.Boolean),
  change: Schema.optionalKey(ExcelChange),
  blocks: Schema.optionalKey(Schema.Array(ExcelChangeBlock)),
});
export type ExcelLiveResult = typeof ExcelLiveResult.Type;
