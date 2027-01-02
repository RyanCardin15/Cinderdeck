import type {
  BenchmarkComparison,
  BenchmarkListing,
  BenchmarkReport,
  ProbeActionSummary,
  ProbeDebugInfo,
  ProbeDiagnostics,
  ProbeEvent,
  ProbeFinding,
  WorkbookCellValue,
  WorkbookRangeData,
} from "@t3tools/contracts/excel";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export interface OfficeSyncSpan {
  readonly sequence: number;
  readonly client?: string | undefined;
  readonly runId?: number | undefined;
  readonly start: number;
  readonly end: number;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly site?: string | undefined;
  readonly actions?: ProbeActionSummary | undefined;
  readonly debug?: ProbeDebugInfo | undefined;
  readonly detail?: string | undefined;
}

export interface OfficeRunGroup {
  readonly id: string;
  readonly client?: string | undefined;
  readonly runSequence?: number | undefined;
  readonly runId?: number | undefined;
  readonly start: number;
  readonly end: number;
  readonly durationMs: number;
  ok: boolean;
  readonly site?: string | undefined;
  readonly syncs: OfficeSyncSpan[];
  totalSyncMs: number;
  actionCount: number;
  readonly debug?: ProbeDebugInfo | undefined;
  readonly detail?: string | undefined;
}

export interface NetworkPhases {
  readonly dns: number;
  readonly connect: number;
  readonly tls: number;
  readonly ttfb: number;
  readonly download: number;
}

export interface NetworkWaterfallEntry {
  readonly sequence: number;
  readonly kind: "fetch" | "xhr" | "resource";
  readonly method: string;
  readonly url: string;
  readonly host: string;
  readonly path: string;
  readonly status?: number | undefined;
  readonly ok: boolean;
  readonly start: number;
  readonly durationMs: number;
  readonly bytes: number;
  readonly cached: boolean;
  readonly phases: NetworkPhases;
  readonly detail?: string | undefined;
}

const EXCEL_ERROR_VALUES = new Set([
  "#REF!",
  "#DIV/0!",
  "#VALUE!",
  "#NAME?",
  "#N/A",
  "#NUM!",
  "#NULL!",
  "#SPILL!",
  "#CALC!",
  "#GETTING_DATA",
  "#BLOCKED!",
  "#CONNECT!",
  "#FIELD!",
  "#UNKNOWN!",
]);

export function isExcelErrorValue(value: WorkbookCellValue | string | undefined): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim().toUpperCase();
  return EXCEL_ERROR_VALUES.has(trimmed);
}

function readProbeClientId(entry: { readonly client?: string | undefined }): string | undefined {
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- reads the Excel telemetry probe client ID string, not an RPC client
  return entry.client;
}

/**
 * Correlates `run` and `sync` probe events into grouped waterfalls.
 * Uses `client + event.run` when emitted by the probe and falls back to time containment.
 */
export function correlateOfficeRuns(events: ReadonlyArray<ProbeEvent>): OfficeRunGroup[] {
  const runs: OfficeRunGroup[] = [];
  const runsByKey = new Map<string, OfficeRunGroup>();
  const syncSpans: OfficeSyncSpan[] = [];

  for (const event of events) {
    const eventClient = readProbeClientId(event);
    if (event.kind === "run") {
      const end = event.end ?? event.start;
      const group: OfficeRunGroup = {
        id: `run-${event.sequence}`,
        client: eventClient,
        runSequence: event.sequence,
        runId: event.run,
        start: event.start,
        end,
        durationMs: Math.max(0, end - event.start),
        ok: event.ok !== false,
        site: event.site,
        syncs: [],
        totalSyncMs: 0,
        actionCount: event.actions?.total ?? 0,
        debug: event.debug,
        detail: event.detail,
      };
      runs.push(group);
      if (event.run !== undefined) {
        runsByKey.set(`${eventClient ?? ""}\0${event.run}`, group);
      }
    } else if (event.kind === "sync") {
      const end = event.end ?? event.start;
      syncSpans.push({
        sequence: event.sequence,
        client: eventClient,
        runId: event.run,
        start: event.start,
        end,
        durationMs: Math.max(0, end - event.start),
        ok: event.ok !== false,
        site: event.site,
        actions: event.actions,
        debug: event.debug,
        detail: event.detail,
      });
    }
  }

  const standalone: OfficeRunGroup[] = [];
  for (const span of syncSpans) {
    const spanClient = readProbeClientId(span);
    let parent =
      span.runId !== undefined ? runsByKey.get(`${spanClient ?? ""}\0${span.runId}`) : undefined;
    if (!parent) {
      parent = runs.find((run) => {
        const runClient = readProbeClientId(run);
        return (
          (!runClient || !spanClient || runClient === spanClient) &&
          span.start >= run.start - 5 &&
          span.end <= run.end + 25
        );
      });
    }
    if (parent) {
      parent.syncs.push(span);
      parent.totalSyncMs += span.durationMs;
      parent.actionCount += span.actions?.total ?? 0;
      if (!span.ok) parent.ok = false;
    } else {
      standalone.push({
        id: `sync-${span.sequence}`,
        client: spanClient,
        runId: span.runId,
        start: span.start,
        end: span.end,
        durationMs: span.durationMs,
        ok: span.ok,
        site: span.site,
        syncs: [span],
        totalSyncMs: span.durationMs,
        actionCount: span.actions?.total ?? 0,
        debug: span.debug,
        detail: span.detail,
      });
    }
  }

  return [...runs, ...standalone].sort((a, b) => b.start - a.start);
}

/**
 * Prefers authoritative server-computed `ProbeDiagnostics` when available;
 * otherwise performs deterministic client-side Office.js batching analysis.
 */
export function analyzeOfficeDiagnostics(
  events: ReadonlyArray<ProbeEvent>,
  serverDiagnostics?: ProbeDiagnostics | null,
  m: MessageResolver = mSource,
): ProbeDiagnostics {
  if (
    serverDiagnostics &&
    (serverDiagnostics.score !== null ||
      serverDiagnostics.roundTrips > 0 ||
      serverDiagnostics.findings.length > 0)
  ) {
    return serverDiagnostics;
  }

  const groups = correlateOfficeRuns(events);
  const allSyncs = groups.flatMap((group) => group.syncs);
  const roundTrips = allSyncs.length;

  if (roundTrips === 0) {
    const jankEvents = events.filter(
      (event) =>
        event.kind === "jank" && Math.max(0, (event.end ?? event.start) - event.start) >= 100,
    );
    const findings: ProbeFinding[] = [];
    if (jankEvents.length > 0) {
      const totalMs = jankEvents.reduce(
        (acc, e) => acc + Math.max(0, (e.end ?? e.start) - e.start),
        0,
      );
      findings.push({
        rule: "main-thread-jank",
        severity: totalMs > 500 ? "error" : "warning",
        title: m(msg("Main-thread stalls detected")),
        detail: m(
          msg("{count} long task stall(s) totaling {totalMs} ms blocked the taskpane UI."),
          { count: jankEvents.length, totalMs: Math.round(totalMs) },
        ),
        count: jankEvents.length,
        totalMs,
        firstSequence: jankEvents[0]!.sequence,
        lastSequence: jankEvents.at(-1)!.sequence,
        hint: m(
          msg(
            "Chunk large spreadsheet transformations with requestAnimationFrame or move heavy parsing off the main thread.",
          ),
        ),
      });
    }
    return {
      score: null,
      grade: null,
      roundTrips: 0,
      wastedRoundTrips: 0,
      actionsPerSync: null,
      estimatedSavingsMs: 0,
      findings,
    };
  }

  const findings: ProbeFinding[] = [];
  let wastedRoundTrips = 0;
  let estimatedSavingsMs = 0;
  let totalActions = 0;
  let syncsWithActionData = 0;

  for (const sync of allSyncs) {
    if (sync.actions) {
      totalActions += sync.actions.total;
      syncsWithActionData += 1;
    }
  }

  // 1. Sync-in-loop: multiple syncs inside one Excel.run (>= 3)
  for (const group of groups) {
    if (group.syncs.length >= 3) {
      const wasted = group.syncs.length - 1;
      const savings = Math.max(0, group.totalSyncMs - (group.syncs[0]?.durationMs ?? 0) * 1.25);
      wastedRoundTrips += wasted;
      estimatedSavingsMs += savings;
      const site = group.site ?? group.syncs[0]?.site;
      findings.push({
        rule: "sync-in-loop",
        severity: group.syncs.length >= 6 ? "error" : "warning",
        title: m(msg("Multiple context.sync() calls inside one Excel.run ({count}×)"), {
          count: group.syncs.length,
        }),
        detail: m(
          msg(
            "{count} sequential sync round trips ({totalMs} ms) executed inside a single Excel.run batch.",
          ),
          { count: group.syncs.length, totalMs: Math.round(group.totalSyncMs) },
        ),
        ...(site ? { site } : {}),
        count: group.syncs.length,
        totalMs: group.totalSyncMs,
        firstSequence: group.syncs[0]!.sequence,
        lastSequence: group.syncs.at(-1)!.sequence,
        hint: m(
          msg("Queue all reads/writes before calling await context.sync() once outside the loop."),
        ),
      });
    }
  }

  // 2. Redundant syncs: empty action queues
  const emptySyncs = allSyncs.filter((sync) => sync.actions && sync.actions.total === 0);
  if (emptySyncs.length > 0) {
    const totalMs = emptySyncs.reduce((acc, s) => acc + s.durationMs, 0);
    wastedRoundTrips += emptySyncs.length;
    estimatedSavingsMs += totalMs;
    const site = emptySyncs[0]?.site;
    findings.push({
      rule: "empty-sync",
      severity: "warning",
      title: m(msg("Empty context.sync() round trips ({count}×)"), { count: emptySyncs.length }),
      detail: m(
        msg("{count} context.sync() calls flushed 0 queued Office.js actions ({totalMs} ms)."),
        { count: emptySyncs.length, totalMs: Math.round(totalMs) },
      ),
      ...(site ? { site } : {}),
      count: emptySyncs.length,
      totalMs,
      firstSequence: emptySyncs[0]!.sequence,
      lastSequence: emptySyncs.at(-1)!.sequence,
      hint: m(
        msg("Remove redundant context.sync() calls when no properties were loaded or mutated."),
      ),
    });
  }

  // 3. Unbounded load("*") calls
  const loadAllSyncs = allSyncs.filter((sync) => (sync.actions?.loadAll ?? 0) > 0);
  if (loadAllSyncs.length > 0) {
    const totalMs = loadAllSyncs.reduce((acc, s) => acc + s.durationMs, 0);
    const loadAllCount = loadAllSyncs.reduce((acc, s) => acc + (s.actions?.loadAll ?? 0), 0);
    estimatedSavingsMs += totalMs * 0.35;
    const site = loadAllSyncs[0]?.site;
    findings.push({
      rule: "unbounded-load",
      severity: "warning",
      title: m(msg("Wildcard or unscoped .load() calls ({count}×)"), { count: loadAllCount }),
      detail: m(
        msg(
          "{count} load calls fetched all scalar properties instead of an explicit property list.",
        ),
        { count: loadAllCount },
      ),
      ...(site ? { site } : {}),
      count: loadAllCount,
      totalMs,
      firstSequence: loadAllSyncs[0]!.sequence,
      lastSequence: loadAllSyncs.at(-1)!.sequence,
      hint: m(
        msg(
          'Pass explicit property names like range.load("values,formulas,address") to cut serialization overhead.',
        ),
      ),
    });
  }

  // 4. Slow syncs (>= 250ms)
  const slowSyncs = allSyncs.filter((sync) => sync.durationMs >= 250);
  if (slowSyncs.length > 0) {
    const totalMs = slowSyncs.reduce((acc, s) => acc + s.durationMs, 0);
    const site = slowSyncs[0]?.site;
    findings.push({
      rule: "slow-sync",
      severity: slowSyncs.some((s) => s.durationMs >= 800) ? "error" : "warning",
      title: m(msg("Slow context.sync() round trips ({count}× ≥ 250 ms)"), {
        count: slowSyncs.length,
      }),
      detail: m(msg("Slowest sync took {maxMs} ms."), {
        maxMs: Math.round(Math.max(...slowSyncs.map((s) => s.durationMs))),
      }),
      ...(site ? { site } : {}),
      count: slowSyncs.length,
      totalMs,
      firstSequence: slowSyncs[0]!.sequence,
      lastSequence: slowSyncs.at(-1)!.sequence,
      hint: m(
        msg(
          "Narrow range addresses, suspend calculation during bulk writes, or split massive payload writes.",
        ),
      ),
    });
  }

  // 5. Failed syncs
  const failedSyncs = allSyncs.filter((sync) => !sync.ok);
  if (failedSyncs.length > 0) {
    const totalMs = failedSyncs.reduce((acc, s) => acc + s.durationMs, 0);
    const site = failedSyncs[0]?.site;
    findings.push({
      rule: "sync-failure",
      severity: "error",
      title: m(msg("Failed context.sync() calls ({count}×)"), { count: failedSyncs.length }),
      detail:
        failedSyncs[0]?.debug?.message ??
        failedSyncs[0]?.detail ??
        m(msg("{count} sync operations rejected with an OfficeExtension.Error."), {
          count: failedSyncs.length,
        }),
      ...(site ? { site } : {}),
      count: failedSyncs.length,
      totalMs,
      firstSequence: failedSyncs[0]!.sequence,
      lastSequence: failedSyncs.at(-1)!.sequence,
      hint: m(
        msg("Inspect debugInfo.statement and ensure objects are loaded before reading properties."),
      ),
    });
  }

  // 6. Main-thread jank
  const jankEvents = events.filter(
    (event) =>
      event.kind === "jank" && Math.max(0, (event.end ?? event.start) - event.start) >= 100,
  );
  if (jankEvents.length > 0) {
    const totalMs = jankEvents.reduce(
      (acc, e) => acc + Math.max(0, (e.end ?? e.start) - e.start),
      0,
    );
    findings.push({
      rule: "main-thread-jank",
      severity: totalMs >= 500 ? "error" : "warning",
      title: m(msg("Main-thread stalls ({count}×)"), { count: jankEvents.length }),
      detail: m(msg("{count} long tasks stalled the add-in UI for {totalMs} ms total."), {
        count: jankEvents.length,
        totalMs: Math.round(totalMs),
      }),
      count: jankEvents.length,
      totalMs,
      firstSequence: jankEvents[0]!.sequence,
      lastSequence: jankEvents.at(-1)!.sequence,
      hint: m(
        msg("Break large data transforms into smaller chunks or defer non-critical renders."),
      ),
    });
  }

  let penalty = 0;
  for (const finding of findings) {
    if (finding.rule === "sync-failure") penalty += 22;
    else if (finding.rule === "sync-in-loop") penalty += Math.min(35, finding.count * 5);
    else if (finding.rule === "empty-sync") penalty += Math.min(20, finding.count * 4);
    else if (finding.rule === "unbounded-load") penalty += Math.min(18, finding.count * 4);
    else if (finding.rule === "slow-sync") penalty += finding.severity === "error" ? 18 : 10;
    else if (finding.rule === "main-thread-jank") penalty += finding.severity === "error" ? 15 : 8;
  }

  const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));
  const grade: "A" | "B" | "C" | "D" =
    score >= 90 ? "A" : score >= 75 ? "B" : score >= 55 ? "C" : "D";

  return {
    score,
    grade,
    roundTrips,
    wastedRoundTrips,
    actionsPerSync:
      syncsWithActionData > 0 ? Number((totalActions / syncsWithActionData).toFixed(1)) : null,
    estimatedSavingsMs: Math.round(estimatedSavingsMs),
    findings: findings.sort((a, b) => {
      const rank = { error: 0, warning: 1, info: 2 } as const;
      return rank[a.severity] - rank[b.severity] || b.totalMs - a.totalMs;
    }),
  };
}

function parsePhaseNumbers(
  detail: string | undefined,
  totalMs: number,
): {
  readonly phases: NetworkPhases;
  readonly cached: boolean;
} {
  const zero: NetworkPhases = { dns: 0, connect: 0, tls: 0, ttfb: 0, download: 0 };
  if (!detail) {
    return {
      phases: totalMs > 0 ? { ...zero, ttfb: totalMs * 0.7, download: totalMs * 0.3 } : zero,
      cached: false,
    };
  }

  const cached = /\b(cache|304|transferSize=0)\b/i.test(detail);

  if (detail.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(detail) as Record<string, unknown>;
      const num = (key: string) =>
        typeof parsed[key] === "number" && Number.isFinite(parsed[key])
          ? Math.max(0, parsed[key])
          : 0;
      const dns = num("dns") || num("dnsMs");
      const connect = num("connect") || num("tcp") || num("connectMs");
      const tls = num("tls") || num("ssl") || num("tlsMs");
      const ttfb = num("ttfb") || num("wait") || num("ttfbMs");
      const download = num("download") || num("receive") || num("downloadMs");
      if (dns + connect + tls + ttfb + download > 0) {
        return {
          phases: { dns, connect, tls, ttfb, download },
          cached: cached || parsed.cached === true,
        };
      }
    } catch {
      // Fall through to key=value parsing when detail is not valid JSON.
    }
  }

  const extract = (pattern: RegExp) => {
    const match = pattern.exec(detail);
    if (!match?.[1]) return 0;
    const value = Number.parseFloat(match[1]);
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };
  const dns = extract(/\bdns[=:]\s*([\d.]+)/i);
  const connect = extract(/\b(?:connect|tcp)[=:]\s*([\d.]+)/i);
  const tls = extract(/\b(?:tls|ssl)[=:]\s*([\d.]+)/i);
  const ttfb = extract(/\b(?:ttfb|wait)[=:]\s*([\d.]+)/i);
  const download = extract(/\b(?:download|dl|recv)[=:]\s*([\d.]+)/i);

  if (dns + connect + tls + ttfb + download > 0) {
    return { phases: { dns, connect, tls, ttfb, download }, cached };
  }

  return {
    phases:
      totalMs > 0
        ? cached
          ? { ...zero, download: totalMs }
          : { ...zero, ttfb: totalMs * 0.72, download: totalMs * 0.28 }
        : zero,
    cached,
  };
}

function splitMethodAndUrl(
  rawName: string | undefined,
  kind: "fetch" | "xhr" | "resource",
  rawDetail?: string | undefined,
) {
  const raw = (rawName ?? "").trim();
  const methodMatch = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/i.exec(raw);
  const detailMethodMatch =
    !methodMatch && (kind === "fetch" || kind === "xhr") && rawDetail
      ? /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)(?:\s|$)/i.exec(rawDetail.trim())
      : null;
  const method =
    methodMatch?.[1]?.toUpperCase() ??
    detailMethodMatch?.[1]?.toUpperCase() ??
    (kind === "resource" ? "RES" : "GET");
  const url = methodMatch?.[2]?.trim() ?? raw;
  try {
    const parsed = new URL(url, "https://addin.local");
    const isAbsolute = /^https?:\/\//i.test(url);
    return {
      method,
      url,
      host: isAbsolute ? parsed.host : "",
      path: `${parsed.pathname}${parsed.search}`,
    };
  } catch {
    return { method, url, host: "", path: url || "(unknown)" };
  }
}

export function parseNetworkEvents(events: ReadonlyArray<ProbeEvent>): NetworkWaterfallEntry[] {
  const entries: NetworkWaterfallEntry[] = [];
  for (const event of events) {
    if (event.kind !== "fetch" && event.kind !== "xhr" && event.kind !== "resource") continue;
    const durationMs = Math.max(0, (event.end ?? event.start) - event.start);
    const { method, url, host, path } = splitMethodAndUrl(event.name, event.kind, event.detail);
    const { phases, cached } = parsePhaseNumbers(event.detail, durationMs);
    const ok =
      event.ok !== undefined
        ? event.ok
        : event.status !== undefined
          ? event.status >= 200 && event.status < 400
          : true;
    entries.push({
      sequence: event.sequence,
      kind: event.kind,
      method,
      url,
      host,
      path,
      status: event.status,
      ok,
      start: event.start,
      durationMs,
      bytes: event.bytes ?? 0,
      cached: cached || (event.kind === "resource" && (event.bytes ?? 0) === 0 && durationMs < 15),
      phases,
      detail: event.detail,
    });
  }
  return entries.sort((a, b) => b.start - a.start);
}

/**
 * Client-side benchmark comparator matching the server rule in `ExcelBenchmark.compareReports`:
 * a step regresses when its p50 is both >10% and >20 ms slower than the baseline's,
 * and improves when its p50 is both >10% and >20 ms faster.
 */
export function compareBenchmarks(
  current: BenchmarkReport,
  baseline: BenchmarkReport | BenchmarkListing,
): BenchmarkComparison {
  const percent = (from: number, to: number) =>
    from > 0 ? Math.round(((to - from) / from) * 1000) / 10 : 0;

  const baselineSteps = new Map<
    string,
    {
      readonly p50: number;
      readonly p95: number;
      readonly p99: number;
      readonly hasSamples: boolean;
    }
  >();
  for (const step of baseline.steps) {
    if ("duration" in step) {
      baselineSteps.set(step.label, {
        p50: step.duration.p50,
        p95: step.duration.p95,
        p99: step.duration.p99,
        hasSamples: step.samples > 0,
      });
    } else {
      baselineSteps.set(step.label, {
        p50: step.p50,
        p95: step.p95,
        p99: step.p99,
        hasSamples: true,
      });
    }
  }

  const steps: BenchmarkComparison["steps"][number][] = [];
  for (const step of current.steps) {
    const base = baselineSteps.get(step.label);
    if (!base || !base.hasSamples || !step.samples) continue;
    const baselineP50 = base.p50;
    const currentP50 = step.duration.p50;
    const baselineP95 = base.p95;
    const currentP95 = step.duration.p95;
    const baselineP99 = base.p99;
    const currentP99 = step.duration.p99;
    const deltaP50 = currentP50 - baselineP50;
    const deltaP50Percent = percent(baselineP50, currentP50);
    const deltaP95Percent = percent(baselineP95, currentP95);
    const deltaP99Percent = percent(baselineP99, currentP99);
    const verdict: "regression" | "improvement" | "unchanged" =
      deltaP50 > 20 && deltaP50Percent > 10
        ? "regression"
        : deltaP50 < -20 && deltaP50Percent < -10
          ? "improvement"
          : "unchanged";
    steps.push({
      label: step.label,
      baselineP50,
      currentP50,
      baselineP95,
      currentP95,
      baselineP99,
      currentP99,
      deltaP50Percent,
      deltaP95Percent,
      deltaP99Percent,
      verdict,
    });
  }

  return {
    baselineId: baseline.id,
    baselineName: baseline.name,
    steps,
  };
}

const formatMs = (value: number) =>
  value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;

const formatBytesShort = (value: number) =>
  value >= 1_048_576
    ? `${(value / 1_048_576).toFixed(1)} MB`
    : value >= 1024
      ? `${Math.round(value / 1024)} KB`
      : `${value} B`;

export function formatBenchmarkMarkdown(
  report: BenchmarkReport,
  comparison?: BenchmarkComparison | null,
): string {
  const comp = comparison ?? report.comparison;
  const lines = [
    `## Excel Benchmark: ${report.name}`,
    "",
    `- Target: ${report.target.title || report.target.app}`,
    `- Iterations: ${report.iterations}${report.warmup ? ` (${report.warmup} warm-up)` : ""}`,
    ...(comp ? [`- Baseline: ${comp.baselineName}`] : []),
    "",
  ];
  const headers = [
    "Step",
    "p50",
    "p95",
    ...(comp ? ["Change"] : []),
    "First paint",
    "Office syncs",
    "Requests",
    "Stall",
  ];
  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| ${headers.map(() => "---").join(" | ")} |`);
  for (const step of report.steps) {
    const change = comp?.steps.find((s) => s.label === step.label);
    const cols = [
      step.label,
      formatMs(step.duration.p50),
      formatMs(step.duration.p95),
      ...(comp
        ? [
            change
              ? `${change.deltaP50Percent > 0 ? "+" : ""}${change.deltaP50Percent}% (${change.verdict})`
              : "-",
          ]
        : []),
      step.firstPaint?.count ? formatMs(step.firstPaint.p50) : "-",
      `${step.syncs.p50} (${formatMs(step.syncTime.p50)})`,
      `${step.requests.p50} (${formatBytesShort(step.transferBytes.p50)})`,
      step.jankMax.count ? formatMs(step.jankMax.p50) : "-",
    ];
    lines.push(`| ${cols.join(" | ")} |`);
  }
  return lines.join("\n");
}

function escapeCsvCell(value: WorkbookCellValue | string | undefined): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

export function formatRangeCsv(
  range: WorkbookRangeData,
  mode: "values" | "formulas" = "values",
): string {
  const rows =
    mode === "formulas" && range.formulas?.length ? range.formulas : (range.values ?? []);
  return rows.map((row) => row.map((cell) => escapeCsvCell(cell)).join(",")).join("\n");
}
