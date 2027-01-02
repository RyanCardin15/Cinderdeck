// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Benchmark plans use native timers and timestamped JSON reports stored on the local filesystem.
// Scripted, repeated Excel interactions measured across three clocks that share wall time:
// native input dispatch, ScreenCaptureKit repaints, and the add-in probe's Office.js/network events.
// Learns the 24x24 background noise mask ONCE per run to avoid sleeping settleMs before every step.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import {
  BenchmarkReport as BenchmarkReportSchema,
  type BenchmarkComparison,
  type BenchmarkExport,
  type BenchmarkListing,
  type BenchmarkReport,
  type BenchmarkSample,
  type BenchmarkStep,
  type BenchmarkStepStats,
  type NormalizedRegion,
  type ProbeClient,
  type ProbeEvent,
} from "@t3tools/contracts/excel";
import { diagnose } from "./ExcelDiagnostics.ts";
import {
  distribution,
  duration,
  isFailure,
  isRequest,
  namedDistributions,
} from "./ExcelProbeStore.ts";

export type RepaintChange = {
  readonly t: number;
  readonly area: number;
  readonly rects: ReadonlyArray<ReadonlyArray<number>>;
};

export type ProcessSample = {
  readonly t: number;
  readonly cpu: number;
  readonly memory: number;
  readonly processes: number;
};

export interface BenchmarkDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Dispatches one native input and returns its wall-clock dispatch time. */
  act(step: BenchmarkStep): Promise<number>;
  timeline(since: number): Promise<{
    readonly changes: ReadonlyArray<RepaintChange>;
    readonly samples: ReadonlyArray<ProcessSample>;
  }>;
  metrics?(): Promise<ProcessSample | null>;
  probeEvents(from: number, to: number): ReadonlyArray<ProbeEvent>;
  probeActivity(): {
    readonly clients: number;
    readonly pending: number;
    readonly deliveredThrough: number | null;
  };
  probeClients(): ReadonlyArray<ProbeClient>;
  /** Resolves at the next page report or after the timeout, so a step ends without a poll delay. */
  waitForActivity?(timeoutMs: number): Promise<void>;
  /** Asks connected pages to send their queued events now. */
  flush?(): Promise<void>;
  cancelled(): boolean;
  progress(iteration: number, step: string): void;
}

export type BenchmarkPlan = {
  readonly iterations: number;
  readonly warmup: number;
  readonly setup: ReadonlyArray<BenchmarkStep>;
  readonly steps: ReadonlyArray<BenchmarkStep>;
  readonly region: NormalizedRegion | null;
  readonly settleMs: number;
  readonly timeoutMs: number;
  readonly paint: boolean;
};

// Caret blinks and cursor-sized repaints would otherwise never let a step settle.
const MIN_CHANGE_AREA = 0.0005;
const POLL_MS = 100;
const MIN_POLL_MS = 20;
const FLUSH_INTERVAL_MS = 200;

const intersects = (rect: ReadonlyArray<number>, region: NormalizedRegion) => {
  const [x = 0, y = 0, width = 0, height = 0] = rect;
  return (
    x < region.x + region.width &&
    x + width > region.x &&
    y < region.y + region.height &&
    y + height > region.y
  );
};

export function significantChanges(
  changes: ReadonlyArray<RepaintChange>,
  region: NormalizedRegion | null,
): RepaintChange[] {
  return changes.filter(
    (change) =>
      change.area >= MIN_CHANGE_AREA &&
      (!region || change.rects.some((rect) => intersects(rect, region))),
  );
}

// Background repaints, such as Excel redrawing its grid while idle, are learned once per run
// on a coarse 24x24 grid. Later repaints only count when they touch a cell that was quiet.
const GRID = 24;
export type NoiseMask = { readonly cells: ReadonlySet<number>; readonly coverage: number };

const cellsOf = (rect: ReadonlyArray<number>, dilate: number): number[] => {
  const [x = 0, y = 0, width = 0, height = 0] = rect;
  const clamp = (value: number) => Math.max(0, Math.min(GRID - 1, value));
  const cells: number[] = [];
  const left = clamp(Math.floor(x * GRID) - dilate);
  const right = clamp(Math.ceil((x + width) * GRID) - 1 + dilate);
  const top = clamp(Math.floor(y * GRID) - dilate);
  const bottom = clamp(Math.ceil((y + height) * GRID) - 1 + dilate);
  for (let row = top; row <= bottom; row += 1) {
    for (let column = left; column <= right; column += 1) {
      cells.push(row * GRID + column);
    }
  }
  return cells;
};

export function noiseMask(changes: ReadonlyArray<RepaintChange>): NoiseMask {
  const cells = new Set<number>();
  for (const change of changes) {
    for (const rect of change.rects) {
      for (const cell of cellsOf(rect, 1)) cells.add(cell);
    }
  }
  return { cells, coverage: cells.size / (GRID * GRID) };
}

export const relevantChange = (change: RepaintChange, mask: NoiseMask): boolean =>
  change.rects.some((rect) => cellsOf(rect, 0).some((cell) => !mask.cells.has(cell)));

// When background repaints cover most of the window, repaints cannot show completion.
const UNUSABLE_COVERAGE = 0.9;

export type StepOutcome = {
  readonly start: number;
  readonly end: number;
  readonly timedOut: boolean;
  readonly paints: ReadonlyArray<RepaintChange>;
  /** Share of the window that repainted before input and was ignored; null without paint. */
  readonly backgroundCoverage: number | null;
  readonly paintIgnored: boolean;
  readonly calibratedMask: NoiseMask | null;
};

const bounds = (changes: ReadonlyArray<RepaintChange>): NormalizedRegion | null => {
  const rects = changes.flatMap((change) => change.rects);
  if (!rects.length) return null;
  const left = Math.min(...rects.map((rect) => rect[0] ?? 0));
  const top = Math.min(...rects.map((rect) => rect[1] ?? 0));
  const right = Math.max(...rects.map((rect) => (rect[0] ?? 0) + (rect[2] ?? 0)));
  const bottom = Math.max(...rects.map((rect) => (rect[1] ?? 0) + (rect[3] ?? 0)));
  const fixed = (value: number) => Math.max(0, Math.min(1, Math.round(value * 100) / 100));
  return {
    x: fixed(left),
    y: fixed(top),
    width: fixed(right - left),
    height: fixed(bottom - top),
  };
};

export const repaintArea = bounds;

/**
 * Calibrates the 24x24 background repaint noise mask by observing idle repaints once.
 */
export async function calibrateNoiseMask(
  deps: BenchmarkDeps,
  plan: Pick<BenchmarkPlan, "region" | "settleMs">,
): Promise<NoiseMask> {
  const observed = deps.now();
  await deps.sleep(plan.settleMs);
  if (deps.cancelled()) throw new Error("cancelled");
  const timeline = await deps.timeline(observed);
  return noiseMask(significantChanges(timeline.changes, plan.region));
}

/**
 * Waits until a step's effects end: no relevant repaint, probe activity or outstanding
 * Office/network work for settleMs, with every probe event up to then delivered. A
 * step with `until` ends at its named mark or measure instead.
 * Accepts an optional cached noise mask so repeated steps skip redundant pre-input sleeps.
 */
export async function measureStep(
  deps: BenchmarkDeps,
  plan: BenchmarkPlan,
  step: BenchmarkStep,
  cachedMask?: NoiseMask | null,
): Promise<StepOutcome> {
  const checkCancelled = () => {
    if (deps.cancelled()) throw new Error("cancelled");
  };
  checkCancelled();
  const settle = step.settleMs ?? plan.settleMs;
  const timeout = step.timeoutMs ?? plan.timeoutMs;
  if (step.action === "wait") {
    const start = deps.now();
    await deps.sleep(step.waitMs ?? 0);
    checkCancelled();
    return {
      start,
      end: deps.now(),
      timedOut: false,
      paints: [],
      backgroundCoverage: null,
      paintIgnored: false,
      calibratedMask: cachedMask ?? null,
    };
  }
  let mask: NoiseMask | null = cachedMask ?? null;
  if (plan.paint && (mask === null || mask.coverage > UNUSABLE_COVERAGE)) {
    const observed = deps.now();
    await deps.sleep(settle);
    checkCancelled();
    mask = noiseMask(significantChanges((await deps.timeline(observed)).changes, plan.region));
  }
  const paintIgnored = (mask?.coverage ?? 0) > UNUSABLE_COVERAGE;
  checkCancelled();
  const start = await deps.act(step);
  const paints: RepaintChange[] = [];
  const outcome = (end: number, timedOut: boolean): StepOutcome => ({
    start,
    end,
    timedOut,
    paints,
    backgroundCoverage: mask ? Math.round(mask.coverage * 1000) / 1000 : null,
    paintIgnored,
    calibratedMask: mask,
  });
  let since = start - 1;
  let flushedAt = 0;
  while (true) {
    if (deps.cancelled()) throw new Error("cancelled");
    if (deps.waitForActivity) {
      const waited = deps.now();
      await deps.waitForActivity(POLL_MS);
      const short = MIN_POLL_MS - (deps.now() - waited);
      if (short > 0) await deps.sleep(short);
    } else await deps.sleep(POLL_MS);
    checkCancelled();
    const now = deps.now();
    if (plan.paint && !paintIgnored) {
      const timeline = await deps.timeline(since);
      checkCancelled();
      for (const change of significantChanges(timeline.changes, plan.region)) {
        if (change.t >= start && (!mask || relevantChange(change, mask))) {
          paints.push(change);
        }
      }
      if (timeline.changes.length > 0) {
        since = Math.max(since, ...timeline.changes.map((change) => change.t));
      }
    }
    const events = deps.probeEvents(start - 5, now);
    if (step.until?.measure || step.until?.mark) {
      const match = events.find((event) =>
        step.until?.measure
          ? event.kind === "measure" &&
            event.name === step.until.measure &&
            event.start >= start - 50
          : event.kind === "mark" && event.name === step.until?.mark && event.start >= start,
      );
      if (match) return outcome(match.end ?? match.start, false);
    } else {
      const activity = deps.probeActivity();
      const last = Math.max(
        start,
        ...paints.map((change) => change.t),
        ...events
          .filter((event) => event.kind !== "jank" && event.kind !== "probe")
          .map((event) => event.end ?? event.start),
      );
      const quiet = activity.pending === 0 && now - last >= settle;
      const delivered =
        activity.clients === 0 ||
        (activity.deliveredThrough ?? 0) >= last + (deps.flush ? settle : 0);
      if (quiet && delivered) return outcome(last, false);
      // An idle page reports only every couple of seconds; ask instead of waiting for it.
      if (quiet && deps.flush && now - flushedAt >= FLUSH_INTERVAL_MS) {
        flushedAt = now;
        await deps.flush();
      }
    }
    if (now - start >= timeout) return outcome(now, true);
  }
}

export async function sampleStep(
  deps: BenchmarkDeps,
  outcome: StepOutcome,
  iteration: number,
  label: string,
  plan: BenchmarkPlan,
  events: ReadonlyArray<ProbeEvent> = deps.probeEvents(outcome.start - 5, outcome.end + 5),
): Promise<BenchmarkSample> {
  const { start, end } = outcome;
  const paints = outcome.paints.map((change) => change.t);
  const of = (kind: ProbeEvent["kind"]) => events.filter((event) => event.kind === kind);
  const syncs = of("sync");
  const requests = events.filter(isRequest);
  const resources = of("resource");

  const [timelineResult, liveMetric] = await Promise.all([
    plan.paint
      ? deps.timeline(start - 250).catch(() => ({ changes: [], samples: [] as ProcessSample[] }))
      : Promise.resolve({ changes: [], samples: [] as ProcessSample[] }),
    deps.metrics ? deps.metrics().catch(() => null) : Promise.resolve(null),
  ]);

  const samples = timelineResult.samples.filter((sample) => sample.t <= end + 250);
  if (liveMetric && samples.length === 0) {
    samples.push(liveMetric);
  }
  const during = samples.filter((sample) => sample.t >= start);
  const cpu = during.map((sample) => sample.cpu);
  const memory = samples.map((sample) => sample.memory);
  const round = (value: number) => Math.round(value * 10) / 10;

  return {
    iteration,
    label,
    start,
    duration: round(Math.max(0, end - start)),
    timedOut: outcome.timedOut,
    firstPaint: paints.length ? round(Math.max(0, Math.min(...paints) - start)) : null,
    lastPaint: paints.length ? round(Math.max(0, Math.max(...paints) - start)) : null,
    runs: of("run").length,
    syncs: syncs.length,
    syncTime: round(syncs.reduce((sum, event) => sum + duration(event), 0)),
    syncFailures: syncs.filter((event) => event.ok === false).length,
    requests: requests.length,
    requestTime: round(requests.reduce((sum, event) => sum + duration(event), 0)),
    requestFailures: requests.filter((event) => event.ok === false).length,
    resources: resources.length,
    transferBytes: resources.reduce((sum, event) => sum + (event.bytes ?? 0), 0),
    errors: events.filter(isFailure).length,
    jankMax: round(Math.max(0, ...of("jank").map(duration))),
    cpuAverage: cpu.length ? round(cpu.reduce((sum, value) => sum + value, 0) / cpu.length) : null,
    cpuPeak: cpu.length ? round(Math.max(...cpu)) : null,
    memoryPeak: memory.length ? Math.round(Math.max(...memory)) : null,
    memoryDelta: memory.length > 1 ? Math.round(memory.at(-1)! - memory[0]!) : null,
    measures: namedDistributions(
      of("measure").map((event) => ({ name: event.name ?? "", value: duration(event) })),
      50,
    ),
  };
}

export function stepStats(
  label: string,
  samples: ReadonlyArray<BenchmarkSample>,
): BenchmarkStepStats {
  const pick = (read: (sample: BenchmarkSample) => number) => distribution(samples.map(read));
  const optional = (read: (sample: BenchmarkSample) => number | null) => {
    const values = samples.flatMap((sample) => {
      const value = read(sample);
      return value === null ? [] : [value];
    });
    return values.length ? distribution(values) : null;
  };
  return {
    label,
    samples: samples.length,
    timedOut: samples.filter((sample) => sample.timedOut).length,
    errors: samples.reduce((sum, sample) => sum + sample.errors, 0),
    duration: pick((sample) => sample.duration),
    firstPaint: optional((sample) => sample.firstPaint),
    syncs: pick((sample) => sample.syncs),
    syncTime: pick((sample) => sample.syncTime),
    requests: pick((sample) => sample.requests),
    requestTime: pick((sample) => sample.requestTime),
    transferBytes: pick((sample) => sample.transferBytes),
    jankMax: pick((sample) => sample.jankMax),
    cpuAverage: optional((sample) => sample.cpuAverage),
    memoryPeak: optional((sample) => sample.memoryPeak),
    memoryDelta: optional((sample) => sample.memoryDelta),
    measures: namedDistributions(
      samples.flatMap((sample) =>
        sample.measures.map((measure) => ({ name: measure.name, value: measure.mean })),
      ),
      50,
    ),
  };
}

/**
 * A step regresses when its median is both >10% and >20 ms slower than the baseline's.
 * It improves when its median is both >10% and >20 ms faster than the baseline's.
 */
export function compareReports(
  current: ReadonlyArray<BenchmarkStepStats>,
  baseline: BenchmarkReport,
): BenchmarkComparison {
  const percent = (from: number, to: number) =>
    from > 0 ? Math.round(((to - from) / from) * 1000) / 10 : 0;
  return {
    baselineId: baseline.id,
    baselineName: baseline.name,
    steps: current.flatMap((step) => {
      const before = baseline.steps.find((entry) => entry.label === step.label);
      if (!before || !before.samples || !step.samples) return [];
      const delta = step.duration.p50 - before.duration.p50;
      const ratio = percent(before.duration.p50, step.duration.p50);
      return [
        {
          label: step.label,
          baselineP50: before.duration.p50,
          currentP50: step.duration.p50,
          baselineP95: before.duration.p95,
          currentP95: step.duration.p95,
          baselineP99: before.duration.p99,
          currentP99: step.duration.p99,
          deltaP50Percent: ratio,
          deltaP95Percent: percent(before.duration.p95, step.duration.p95),
          deltaP99Percent: percent(before.duration.p99, step.duration.p99),
          verdict:
            delta > 20 && ratio > 10
              ? ("regression" as const)
              : delta < -20 && ratio < -10
                ? ("improvement" as const)
                : ("unchanged" as const),
        },
      ];
    }),
  };
}

const MAX_REVIEWED_EVENTS = 20_000;
export async function runBenchmark(
  deps: BenchmarkDeps,
  plan: BenchmarkPlan,
  report: BenchmarkReport,
  update: (report: BenchmarkReport) => void,
): Promise<BenchmarkReport> {
  let current = report;
  const samples: BenchmarkSample[] = [];
  const warnings = new Set(report.warnings);
  // Probe events of the measured steps, by sequence so an event is counted once.
  const reviewed = new Map<number, ProbeEvent>();
  const finish = (patch: Partial<BenchmarkReport>) => {
    const labels = [...new Set(plan.steps.map((step) => step.label))];
    current = {
      ...current,
      ...patch,
      clients: deps.probeClients().filter((client) => client.connected).length,
      steps: labels.map((label) =>
        stepStats(
          label,
          samples.filter((sample) => sample.label === label),
        ),
      ),
      samples: samples.slice(-2000),
      warnings: [...warnings].slice(0, 50),
      diagnostics: reviewed.size
        ? diagnose([...reviewed.values()].toSorted((a, b) => a.sequence - b.sequence))
        : null,
      spec: {
        setup: [...plan.setup],
        steps: [...plan.steps],
        settleMs: plan.settleMs,
        timeoutMs: plan.timeoutMs,
      },
    };
    update(current);
    return current;
  };

  try {
    if (deps.cancelled()) throw new Error("cancelled");
    // Learn the background repaint noise mask ONCE for the entire benchmark run.
    let cachedMask: NoiseMask | null = plan.paint ? await calibrateNoiseMask(deps, plan) : null;

    for (let iteration = 0; iteration < plan.warmup + plan.iterations; iteration += 1) {
      const measured = iteration >= plan.warmup;
      for (const step of plan.setup) {
        deps.progress(iteration, `setup: ${step.label}`);
        const setupOutcome = await measureStep(deps, plan, step, cachedMask);
        if (setupOutcome.timedOut)
          throw new Error(`Setup step "${step.label}" did not settle in time.`);
        if (setupOutcome.calibratedMask) cachedMask = setupOutcome.calibratedMask;
      }
      for (const step of plan.steps) {
        deps.progress(iteration, step.label);
        const outcome = await measureStep(deps, plan, step, cachedMask);
        if (outcome.calibratedMask) cachedMask = outcome.calibratedMask;
        if (outcome.timedOut) {
          const area = bounds(outcome.paints.filter((change) => change.t >= outcome.end - 2000));
          warnings.add(
            `"${step.label}" did not settle within ${step.timeoutMs ?? plan.timeoutMs} ms; its duration is the timeout.${area ? ` Repaints continued around x=${area.x}, y=${area.y}, width=${area.width}, height=${area.height}; exclude that area with region.` : ""} Or end the step with until and a mark/measure.`,
          );
        }
        if (outcome.paintIgnored) {
          warnings.add(
            `"${step.label}": the window repainted across most of its area before input, so repaints could not show completion and first paint is unavailable; durations use add-in activity. Set region, such as the task pane, for paint timing.`,
          );
        } else if (outcome.backgroundCoverage && outcome.backgroundCoverage > 0) {
          warnings.add(
            `"${step.label}": repaints already occurring before input (about ${Math.round(outcome.backgroundCoverage * 100)}% of the window) were ignored.`,
          );
        }
        if (!measured) continue;
        const events = deps.probeEvents(outcome.start - 5, outcome.end + 5);
        const sample = await sampleStep(
          deps,
          outcome,
          iteration - plan.warmup,
          step.label,
          plan,
          events,
        );
        for (const event of events)
          if (reviewed.size < MAX_REVIEWED_EVENTS) reviewed.set(event.sequence, event);
        if (
          !sample.syncs &&
          !sample.requests &&
          sample.firstPaint === null &&
          !step.until &&
          step.action !== "wait"
        ) {
          warnings.add(`"${step.label}" produced no observable repaint or add-in activity.`);
        }
        samples.push(sample);
      }
      finish({
        progress: { iteration: iteration + 1, iterations: plan.warmup + plan.iterations, step: "" },
      });
    }
    if (deps.cancelled()) throw new Error("cancelled");
    return finish({ state: "completed", finishedAt: deps.now() });
  } catch (cause) {
    const cancelled = deps.cancelled();
    return finish({
      state: cancelled ? "cancelled" : "failed",
      finishedAt: deps.now(),
      error: cancelled ? null : cause instanceof Error ? cause.message : "The benchmark failed.",
    });
  }
}

export const listing = (report: BenchmarkReport): BenchmarkListing => ({
  id: report.id,
  name: report.name,
  state: report.state,
  createdAt: report.createdAt,
  iterations: report.iterations,
  steps: report.steps.map((step) => ({
    label: step.label,
    p50: step.duration.p50,
    p95: step.duration.p95,
    p99: step.duration.p99,
  })),
  regressions: report.comparison?.steps.filter((step) => step.verdict === "regression").length ?? 0,
  improvements:
    report.comparison?.steps.filter((step) => step.verdict === "improvement").length ?? 0,
  ...(report.tags?.length ? { tags: report.tags } : {}),
});

const MAX_EXPORT_CHARS = 240_000;
// A spreadsheet treats a cell that starts with one of these as a formula.
const csvCell = (value: string | number | boolean | null | undefined) => {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") return String(value);
  const guarded = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
};
const tableCell = (value: string | number | null | undefined) =>
  String(value ?? "-")
    .replaceAll("|", "\\|")
    .replace(/\s*[\r\n]+\s*/g, " ");
function csvExport(report: BenchmarkReport): string {
  const rows: (string | number | boolean | null | undefined)[][] = report.samples.length
    ? [
        [
          "iteration",
          "step",
          "start",
          "duration_ms",
          "timed_out",
          "first_paint_ms",
          "last_paint_ms",
          "runs",
          "syncs",
          "sync_time_ms",
          "sync_failures",
          "requests",
          "request_time_ms",
          "request_failures",
          "resources",
          "transfer_bytes",
          "errors",
          "jank_max_ms",
          "cpu_average",
          "cpu_peak",
          "memory_peak",
          "memory_delta",
        ],
        ...report.samples.map((sample) => [
          sample.iteration,
          sample.label,
          new Date(sample.start).toISOString(),
          sample.duration,
          sample.timedOut,
          sample.firstPaint,
          sample.lastPaint,
          sample.runs,
          sample.syncs,
          sample.syncTime,
          sample.syncFailures,
          sample.requests,
          sample.requestTime,
          sample.requestFailures,
          sample.resources,
          sample.transferBytes,
          sample.errors,
          sample.jankMax,
          sample.cpuAverage,
          sample.cpuPeak,
          sample.memoryPeak,
          sample.memoryDelta,
        ]),
      ]
    : [
        [
          "step",
          "samples",
          "timed_out",
          "duration_p50_ms",
          "duration_p95_ms",
          "duration_p99_ms",
          "duration_mean_ms",
          "first_paint_p50_ms",
          "syncs_p50",
          "sync_time_p50_ms",
          "requests_p50",
          "request_time_p50_ms",
          "memory_delta_p50",
          "errors",
        ],
        ...report.steps.map((step) => [
          step.label,
          step.samples,
          step.timedOut,
          step.duration.p50,
          step.duration.p95,
          step.duration.p99,
          step.duration.mean,
          step.firstPaint?.p50,
          step.syncs.p50,
          step.syncTime.p50,
          step.requests.p50,
          step.requestTime.p50,
          step.memoryDelta?.p50,
          step.errors,
        ]),
      ];
  let text = "";
  for (const row of rows) {
    const line = `${row.map(csvCell).join(",")}\r\n`;
    if (text.length + line.length > MAX_EXPORT_CHARS) break;
    text += line;
  }
  return text;
}
function markdownExport(report: BenchmarkReport): string {
  const lines = [
    `# ${tableCell(report.name)}`,
    "",
    `- State: ${report.state}${report.error ? ` (${tableCell(report.error)})` : ""}`,
    `- Created: ${new Date(report.createdAt).toISOString()}`,
    `- Target: ${tableCell([report.target.app, report.target.title].filter(Boolean).join(" · "))}`,
    `- Iterations: ${report.iterations} measured, ${report.warmup} warm-up`,
    ...(report.tags?.length ? [`- Tags: ${report.tags.map(tableCell).join(", ")}`] : []),
    "",
    "## Steps",
    "",
    "| Step | Samples | p50 ms | p95 ms | p99 ms | First paint p50 | Syncs p50 | Sync ms p50 | Request ms p50 | Timed out |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...report.steps.map(
      (step) =>
        `| ${[step.label, step.samples, step.duration.p50, step.duration.p95, step.duration.p99, step.firstPaint?.p50, step.syncs.p50, step.syncTime.p50, step.requestTime.p50, step.timedOut].map(tableCell).join(" | ")} |`,
    ),
  ];
  if (report.comparison)
    lines.push(
      "",
      `## Compared with ${tableCell(report.comparison.baselineName)}`,
      "",
      "| Step | Baseline p50 ms | Current p50 ms | Change | Verdict |",
      "| --- | ---: | ---: | ---: | --- |",
      ...report.comparison.steps.map(
        (step) =>
          `| ${[step.label, step.baselineP50, step.currentP50, `${step.deltaP50Percent}%`, step.verdict].map(tableCell).join(" | ")} |`,
      ),
    );
  if (report.diagnostics)
    lines.push(
      "",
      "## Office.js review",
      "",
      `${report.diagnostics.score === null ? "Not enough round trips to score." : `Batching score ${report.diagnostics.score} (${report.diagnostics.grade}).`} ${report.diagnostics.roundTrips} round trips, ${report.diagnostics.wastedRoundTrips} avoidable (about ${report.diagnostics.estimatedSavingsMs} ms).`,
      ...report.diagnostics.findings
        .slice(0, 20)
        .flatMap((finding) => [
          `- **${tableCell(finding.title)}** (${finding.severity}, ${finding.count}×): ${tableCell(finding.detail)}`,
          `  - ${tableCell(finding.hint)}`,
        ]),
    );
  if (report.warnings.length)
    lines.push(
      "",
      "## Warnings",
      "",
      ...report.warnings.map((warning) => `- ${tableCell(warning)}`),
    );
  return `${lines.join("\n")}\n`.slice(0, MAX_EXPORT_CHARS);
}
export function exportReport(
  report: BenchmarkReport,
  format: BenchmarkExport["format"],
): BenchmarkExport {
  if (format === "csv") return { format, text: csvExport(report) };
  if (format === "markdown") return { format, text: markdownExport(report) };
  // Raw samples go first when the full report does not fit.
  const candidates = [
    () => JSON.stringify(report, null, 2),
    () => JSON.stringify({ ...report, samples: [] }, null, 2),
    () => JSON.stringify({ ...report, samples: [] }),
    () => JSON.stringify(listing(report)),
  ];
  for (const candidate of candidates) {
    const text = candidate();
    if (text.length <= MAX_EXPORT_CHARS) return { format, text };
  }
  return { format, text: "{}" };
}

const isReport = Schema.is(BenchmarkReportSchema);
const REPORT_ID = /^bench-[a-z0-9-]{1,100}$/;

/**
 * Reports survive restarts for baseline comparison. Only Cinderdeck-generated files in
 * its own state directory are read, deleted or pruned (newest 100 kept).
 */
// Legacy files predate thread ownership and are available only in the workspace UI.
const WORKSPACE_OWNER = "external-debug:workspace";
export class BenchmarkStore {
  private readonly owners = new Map<string, string>();
  private readonly reports = new Map<string, BenchmarkReport>();
  private loaded: Promise<void> | null = null;
  private readonly directory: string | null;

  constructor(directory: string | null) {
    this.directory = directory;
  }

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      if (!this.directory) return;
      const names = await NodeFSP.readdir(this.directory).catch(() => [] as string[]);
      for (const name of names.filter((entry) => /^bench-[a-z0-9-]+\.json$/.test(entry))) {
        try {
          const value: unknown = JSON.parse(
            await NodeFSP.readFile(NodePath.join(this.directory, name), "utf8"),
          );
          if (isReport(value) && name === `${value.id}.json` && !this.reports.has(value.id)) {
            const { owner, ...report } = value as BenchmarkReport & { owner?: string };
            if (owner !== undefined && typeof owner !== "string") continue;
            this.owners.set(report.id, owner ?? WORKSPACE_OWNER);
            this.reports.set(
              value.id,
              report.state === "running"
                ? {
                    ...report,
                    state: "failed",
                    error: "Cinderdeck restarted during this benchmark.",
                  }
                : report,
            );
          }
        } catch {
          /* ignore an unreadable report */
        }
      }
    })();
    return this.loaded;
  }

  async get(id: string, actor = WORKSPACE_OWNER): Promise<BenchmarkReport | null> {
    await this.load();
    return this.owners.get(id) === actor ? (this.reports.get(id) ?? null) : null;
  }

  async list(actor = WORKSPACE_OWNER): Promise<BenchmarkReport[]> {
    await this.load();
    return [...this.reports.values()]
      .filter((report) => this.owners.get(report.id) === actor)
      .toSorted((a, b) => b.createdAt - a.createdAt)
      .slice(0, 100);
  }

  // The most recent finished report carrying the tag: what "compare with baseline" means.
  async tagged(tag: string, actor = WORKSPACE_OWNER): Promise<BenchmarkReport | null> {
    return (
      (await this.list(actor)).find(
        (report) => report.state === "completed" && report.tags?.includes(tag),
      ) ?? null
    );
  }

  put(report: BenchmarkReport, actor = WORKSPACE_OWNER): void {
    this.owners.set(report.id, actor);
    this.reports.set(report.id, report);
  }

  // Removes a finished report and its file. A running report is left alone.
  async delete(id: string, actor = WORKSPACE_OWNER): Promise<"deleted" | "missing" | "running"> {
    const report = REPORT_ID.test(id) ? await this.get(id, actor) : undefined;
    if (!report) return "missing";
    if (report.state === "running") return "running";
    this.reports.delete(id);
    this.owners.delete(id);
    if (this.directory) {
      await NodeFSP.rm(NodePath.join(this.directory, `${id}.json`), { force: true }).catch(
        () => undefined,
      );
    }
    return "deleted";
  }

  // Adds a tag to a finished report; an empty tag clears its tags.
  async tag(id: string, tag: string, actor = WORKSPACE_OWNER): Promise<BenchmarkReport | null> {
    const report = await this.get(id, actor);
    if (!report || report.state === "running") return null;
    const name = tag.trim().slice(0, 80);
    const tags = name ? [...new Set([...(report.tags ?? []), name])].slice(-16) : [];
    const next = { ...report, tags };
    await this.save(next, actor);
    return next;
  }

  async save(report: BenchmarkReport, actor = WORKSPACE_OWNER): Promise<void> {
    await this.load();
    this.put(report, actor);
    const sorted = [...this.reports.values()]
      .filter((item) => item.state !== "running")
      .toSorted((a, b) => b.createdAt - a.createdAt);
    for (const old of sorted.slice(100)) {
      this.reports.delete(old.id);
      this.owners.delete(old.id);
      if (this.directory && REPORT_ID.test(old.id)) {
        await NodeFSP.rm(NodePath.join(this.directory, `${old.id}.json`), { force: true }).catch(
          () => undefined,
        );
      }
    }
    if (!this.directory || !this.reports.has(report.id)) return;
    await NodeFSP.mkdir(this.directory, { recursive: true });
    const filePath = NodePath.join(this.directory, `${report.id}.json`);
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    await NodeFSP.writeFile(tmpPath, JSON.stringify({ ...report, owner: actor }));
    await NodeFSP.rename(tmpPath, filePath);
  }
}
