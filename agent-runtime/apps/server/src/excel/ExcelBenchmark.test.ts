// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise persisted reports and file retention in temporary directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  BenchmarkReport as BenchmarkReportSchema,
  type BenchmarkReport,
  type BenchmarkStep,
  type ProbeEvent,
} from "@t3tools/contracts/excel";
import {
  BenchmarkStore,
  compareReports,
  exportReport,
  listing,
  measureStep,
  noiseMask,
  relevantChange,
  runBenchmark,
  significantChanges,
  type BenchmarkDeps,
  type BenchmarkPlan,
  type RepaintChange,
} from "./ExcelBenchmark.ts";
import { distribution } from "./ExcelProbeStore.ts";

function makeVirtualClockDeps(options: {
  readonly changes?: RepaintChange[];
  readonly probeEvents?: ProbeEvent[];
  readonly onAct?: (step: BenchmarkStep, at: number) => void;
}) {
  let clock = 10_000;
  let sleepCount = 0;
  let totalSleptMs = 0;
  const timelineCalls: number[] = [];
  const changes = options.changes ?? [];
  const probeEvents = options.probeEvents ?? [];

  const deps: BenchmarkDeps = {
    now: () => clock,
    sleep: async (ms) => {
      sleepCount += 1;
      totalSleptMs += ms;
      clock += ms;
    },
    act: async (step) => {
      const at = clock;
      options.onAct?.(step, at);
      return at;
    },
    timeline: async (since) => {
      timelineCalls.push(since);
      return {
        changes: changes.filter((change) => change.t >= since && change.t <= clock),
        samples: [
          { t: since + 250, cpu: 12.5, memory: 200, processes: 2 },
          { t: since + 350, cpu: 25.0, memory: 210, processes: 2 },
        ],
      };
    },
    metrics: async () => ({ t: clock, cpu: 18, memory: 205, processes: 2 }),
    probeEvents: (from, to) => probeEvents.filter((ev) => ev.start >= from && ev.start <= to),
    probeActivity: () => ({ clients: 1, pending: 0, deliveredThrough: clock }),
    probeClients: () => [
      {
        id: "client-11111111",
        page: "https://localhost:3000/taskpane.html",
        title: "Excel Add-in",
        office: "Excel Mac",
        connected: true,
        firstSeen: 9000,
        lastSeen: clock,
        pendingSyncs: 0,
        pendingRequests: 0,
        loadedAfterMs: 10,
        droppedEvents: 0,
      },
    ],
    cancelled: () => false,
    progress: () => undefined,
  };

  return {
    deps,
    getClock: () => clock,
    getSleepCount: () => sleepCount,
    getTotalSleptMs: () => totalSleptMs,
    timelineCalls,
  };
}

describe("noiseMask and repaint filtering", () => {
  it("filters insignificant areas and ignores background noise cells", () => {
    const bg: RepaintChange = { t: 100, area: 0.02, rects: [[0.0, 0.0, 0.05, 0.05]] };
    const tiny: RepaintChange = { t: 200, area: 0.0001, rects: [[0.5, 0.5, 0.01, 0.01]] };
    const real: RepaintChange = { t: 300, area: 0.1, rects: [[0.5, 0.5, 0.2, 0.2]] };

    expect(significantChanges([bg, tiny, real], null)).toEqual([bg, real]);
    const mask = noiseMask([bg]);
    expect(relevantChange(bg, mask)).toBe(false);
    expect(relevantChange(real, mask)).toBe(true);
  });
});

describe("runBenchmark and cached noise mask", () => {
  it("calibrates background noise mask ONCE per run and computes p50/p95/p99 stats", async () => {
    const dynamicChanges: RepaintChange[] = [];
    const dynamicEvents: ProbeEvent[] = [];
    let seq = 0;

    const env = makeVirtualClockDeps({
      changes: dynamicChanges,
      probeEvents: dynamicEvents,
      onAct: (_step, at) => {
        dynamicChanges.push({ t: at + 100, area: 0.2, rects: [[0.5, 0.5, 0.3, 0.3]] });
        dynamicEvents.push({
          sequence: ++seq,
          client: "client-11111111",
          kind: "sync",
          start: at + 20,
          end: at + 80,
          ok: true,
        });
        dynamicEvents.push({
          sequence: ++seq,
          client: "client-11111111",
          kind: "measure",
          start: at + 10,
          end: at + 90,
          name: "format-grid",
        });
      },
    });

    const plan: BenchmarkPlan = {
      iterations: 3,
      warmup: 1,
      setup: [],
      steps: [{ label: "Click Refresh", action: "click", x: 0.5, y: 0.5 }],
      region: null,
      settleMs: 300,
      timeoutMs: 5000,
      paint: true,
    };

    const initialReport: BenchmarkReport = {
      id: "bench-test-1",
      name: "Refresh benchmark",
      state: "running",
      createdAt: 10_000,
      finishedAt: null,
      progress: { iteration: 0, iterations: 4, step: "" },
      target: { app: "Microsoft Excel", title: "Book1.xlsx" },
      clients: 1,
      iterations: 3,
      warmup: 1,
      region: null,
      paintMeasured: true,
      processesMeasured: 2,
      steps: [],
      samples: [],
      warnings: [],
      error: null,
      comparison: null,
    };

    const finished = await runBenchmark(env.deps, plan, initialReport, () => undefined);
    expect(finished.state).toBe("completed");
    expect(finished.samples).toHaveLength(3);
    expect(finished.steps).toHaveLength(1);
    const step = finished.steps[0]!;
    expect(step.duration.p50).toBe(100);
    expect(step.duration.p95).toBe(100);
    expect(step.duration.p99).toBe(100);
    expect(step.firstPaint?.p50).toBe(100);
    expect(step.syncs.p50).toBe(1);
    expect(step.syncTime.p50).toBe(60);
    expect(step.memoryDelta?.p50).toBe(10);
    expect(step.measures[0]?.name).toBe("format-grid");

    // 1 initial calibration sleep (300ms) + 4 iterations * (100ms paint + 300ms settle = 400ms) = 1900ms
    // Without cached noise mask, it would have slept an extra 3 * 300ms = 900ms (total >= 2800ms).
    expect(env.getTotalSleptMs()).toBeLessThan(2300);
  });

  it("stops immediately when a step's `until.mark` arrives", async () => {
    const events: ProbeEvent[] = [];
    const env = makeVirtualClockDeps({
      probeEvents: events,
      onAct: (_step, at) => {
        events.push({
          sequence: 1,
          client: "c1",
          kind: "mark",
          name: "done-calc",
          start: at + 150,
        });
      },
    });
    const outcome = await measureStep(
      env.deps,
      {
        iterations: 1,
        warmup: 0,
        setup: [],
        steps: [],
        region: null,
        settleMs: 600,
        timeoutMs: 5000,
        paint: false,
      },
      { label: "Recalc", action: "key", key: "F9", until: { mark: "done-calc" } },
      null,
    );
    expect(outcome.timedOut).toBe(false);
    expect(outcome.end - outcome.start).toBe(150);
  });
});

describe("compareReports and BenchmarkStore", () => {
  const makeStats = (label: string, p50: number, p95: number, p99: number) => ({
    label,
    samples: 5,
    timedOut: 0,
    errors: 0,
    duration: { count: 5, total: p50 * 5, min: p50, p50, p95, p99, max: p99, mean: p50 },
    firstPaint: null,
    syncs: { count: 5, total: 5, min: 1, p50: 1, p95: 1, p99: 1, max: 1, mean: 1 },
    syncTime: { count: 5, total: 50, min: 10, p50: 10, p95: 10, p99: 10, max: 10, mean: 10 },
    requests: { count: 5, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 },
    requestTime: { count: 5, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 },
    transferBytes: { count: 5, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 },
    jankMax: { count: 5, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 },
    cpuAverage: null,
    memoryPeak: null,
    memoryDelta: null,
    measures: [],
  });

  const makeReport = (
    id: string,
    createdAt: number,
    steps: BenchmarkReport["steps"],
  ): BenchmarkReport => ({
    id,
    name: id,
    state: "completed",
    createdAt,
    finishedAt: createdAt + 1000,
    progress: { iteration: 5, iterations: 5, step: "" },
    target: { app: "Microsoft Excel", title: "Book1.xlsx" },
    clients: 1,
    iterations: 5,
    warmup: 1,
    region: null,
    paintMeasured: true,
    processesMeasured: 1,
    steps,
    samples: [],
    warnings: [],
    error: null,
    comparison: null,
  });

  it("classifies regression, improvement, and unchanged with p50/p95/p99 deltas", () => {
    const baseline = makeReport("bench-base", 1000, [
      makeStats("slow-step", 200, 240, 260),
      makeStats("fast-step", 200, 240, 260),
      makeStats("tiny-step", 50, 60, 70),
    ]);
    const current = [
      makeStats("slow-step", 260, 300, 325), // +30% and +60ms -> regression
      makeStats("fast-step", 140, 180, 200), // -30% and -60ms -> improvement
      makeStats("tiny-step", 60, 70, 80), // +20% but only +10ms -> unchanged
    ];
    const cmp = compareReports(current, baseline);
    expect(
      cmp.steps.map((s) => [s.label, s.verdict, s.deltaP50Percent, s.deltaP99Percent]),
    ).toEqual([
      ["slow-step", "regression", 30, 25],
      ["fast-step", "improvement", -30, -23.1],
      ["tiny-step", "unchanged", 20, 14.3],
    ]);

    const item = listing({ ...makeReport("bench-cur", 2000, current), comparison: cmp });
    expect(item.regressions).toBe(1);
    expect(item.improvements).toBe(1);
    expect(item.steps[0]?.p99).toBe(325);
  });

  it("persists atomically, reloads from disk, and supports delete", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "excel-bench-store-"));
    try {
      const store1 = new BenchmarkStore(dir);
      const r1 = makeReport("bench-aaaa1111", 1000, [makeStats("step-a", 100, 120, 130)]);
      const r2 = makeReport("bench-bbbb2222", 2000, [makeStats("step-a", 90, 110, 120)]);
      await store1.save(r1);
      await store1.save(r2);

      const store2 = new BenchmarkStore(dir);
      const list = await store2.list();
      expect(list.map((r) => r.id)).toEqual(["bench-bbbb2222", "bench-aaaa1111"]);

      expect(await store2.delete("bench-aaaa1111")).toBe("deleted");
      expect(await store2.get("bench-aaaa1111")).toBeNull();

      const store3 = new BenchmarkStore(dir);
      expect((await store3.list()).map((r) => r.id)).toEqual(["bench-bbbb2222"]);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps reports private across restarts and confines legacy reports to the workspace", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "excel-owner-"));
    try {
      const store = new BenchmarkStore(dir);
      await store.save(makeReport("bench-own", 2000, []), "owner");
      await store.tag("bench-own", "main", "owner");
      await NodeFSP.writeFile(
        NodePath.join(dir, "bench-old.json"),
        JSON.stringify(makeReport("bench-old", 1000, [])),
      );
      const reopened = new BenchmarkStore(dir);
      expect((await reopened.list()).map((r) => r.id)).toEqual(["bench-old"]);
      expect(await reopened.list("other")).toEqual([]);
      expect(await reopened.get("bench-own", "other")).toBeNull();
      expect(await reopened.tagged("main", "other")).toBeNull();
      expect(await reopened.tag("bench-own", "other", "other")).toBeNull();
      expect(await reopened.delete("bench-own", "other")).toBe("missing");
      expect((await reopened.tagged("main", "owner"))?.id).toBe("bench-own");
      expect(await reopened.get("bench-own", "owner")).not.toHaveProperty("owner");
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("tags finished reports as baselines and deletes only finished reports", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "excel-bench-tags-"));
    try {
      const store = new BenchmarkStore(dir);
      await store.save(makeReport("bench-old", 1000, []));
      await store.save(makeReport("bench-new", 2000, []));
      await store.save({ ...makeReport("bench-failed", 3000, []), state: "failed" });
      store.put({ ...makeReport("bench-live", 4000, []), state: "running", finishedAt: null });
      expect(await store.tagged("main")).toBeNull();
      expect((await store.tag("bench-old", " main "))?.tags).toEqual(["main"]);
      expect((await store.tag("bench-old", "main"))?.tags).toEqual(["main"]);
      expect((await store.tag("bench-old", "release"))?.tags).toEqual(["main", "release"]);
      expect((await store.tagged("main"))?.id).toBe("bench-old");
      // The newest finished report with the tag is the baseline; a failed one never is.
      await store.tag("bench-new", "main");
      await store.tag("bench-failed", "main");
      expect((await store.tagged("main"))?.id).toBe("bench-new");
      expect(await store.tag("bench-live", "main")).toBeNull();
      expect(await store.tag("bench-missing", "main")).toBeNull();
      expect(listing((await store.get("bench-old"))!).tags).toEqual(["main", "release"]);
      expect(listing((await store.get("bench-live"))!)).not.toHaveProperty("tags");
      // Tags survive a restart; an empty tag clears them.
      const reopened = new BenchmarkStore(dir);
      expect((await reopened.tagged("release"))?.id).toBe("bench-old");
      expect((await reopened.tag("bench-old", ""))?.tags).toEqual([]);
      expect(await reopened.tagged("release")).toBeNull();

      expect(await store.delete("bench-live")).toBe("running");
      expect(await store.delete("bench-missing")).toBe("missing");
      // An id is never used as a path.
      const outside = NodePath.join(dir, "..", `${NodePath.basename(dir)}-keep.json`);
      await NodeFSP.writeFile(outside, "{}");
      try {
        expect(await store.delete(`../${NodePath.basename(dir)}-keep`)).toBe("missing");
        expect(await NodeFSP.readFile(outside, "utf8")).toBe("{}");
      } finally {
        await NodeFSP.rm(outside, { force: true });
      }
      expect(await store.delete("bench-new")).toBe("deleted");
      expect(await store.get("bench-new")).toBeNull();
      expect(await NodeFSP.readdir(dir)).not.toContain("bench-new.json");
      expect((await new BenchmarkStore(dir).list()).map((entry) => entry.id)).toEqual([
        "bench-failed",
        "bench-old",
      ]);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("benchmark review, spec and export", () => {
  const isReport = Schema.is(BenchmarkReportSchema);
  const running = (overrides: Partial<BenchmarkReport> = {}): BenchmarkReport => ({
    id: "bench-test",
    name: "Validation",
    state: "running",
    createdAt: Date.UTC(2026, 9, 5, 12),
    finishedAt: null,
    progress: { iteration: 0, iterations: 2, step: "" },
    target: { app: "Microsoft Excel", title: "Book1" },
    clients: 1,
    iterations: 2,
    warmup: 0,
    region: null,
    paintMeasured: false,
    processesMeasured: 2,
    steps: [],
    samples: [],
    warnings: [],
    error: null,
    comparison: null,
    ...overrides,
  });
  const plan = (overrides: Partial<BenchmarkPlan> = {}): BenchmarkPlan => ({
    iterations: 2,
    warmup: 0,
    setup: [],
    steps: [{ label: "Validate sheet", action: "press", ref: "e4" }],
    region: null,
    settleMs: 300,
    timeoutMs: 5000,
    paint: false,
    ...overrides,
  });
  // Each input schedules the add-in events it causes, relative to its dispatch.
  const responding = (
    respond: (step: BenchmarkStep, at: number, run: number) => Omit<ProbeEvent, "sequence">[],
  ) => {
    const events: ProbeEvent[] = [];
    let run = 0;
    return makeVirtualClockDeps({
      probeEvents: events,
      onAct: (step, at) => {
        for (const event of respond(step, at, run++))
          events.push({ ...event, sequence: events.length + 1 });
      },
    });
  };

  it("respects cancellation during calibration and wait-only runs and stops on setup timeout", async () => {
    for (const paint of [true, false]) {
      let acted = false;
      const env = makeVirtualClockDeps({
        onAct: () => {
          acted = true;
        },
      });
      const result = await runBenchmark(
        { ...env.deps, cancelled: () => env.getClock() > 10000 },
        plan(paint ? { paint } : { steps: [{ label: "Pause", action: "wait", waitMs: 1000 }] }),
        running(),
        () => undefined,
      );
      expect(result.state).toBe("cancelled");
      expect(acted).toBe(false);
    }
    const actions: string[] = [];
    const env = makeVirtualClockDeps({ onAct: (step) => actions.push(step.label) });
    const result = await runBenchmark(
      env.deps,
      plan({
        setup: [
          {
            label: "Prepare",
            action: "key",
            key: "Escape",
            until: { mark: "missing" },
            timeoutMs: 300,
          },
        ],
      }),
      running(),
      () => undefined,
    );
    expect(result.state).toBe("failed");
    expect(actions).toEqual(["Prepare"]);
  });

  it("reviews the Office.js round trips of measured steps and keeps the plan for a re-run", async () => {
    const env = responding((step, at, run) =>
      step.label === "Fill rows"
        ? Array.from({ length: 6 }, (_, i) => ({
            client: "page",
            kind: "sync" as const,
            start: at + 10 + i * 40,
            end: at + 40 + i * 40,
            ok: true,
            run,
            site: "fill@taskpane.js:40:9",
            actions: { total: 1, reads: 0, writes: 1, methods: 0, loadAll: 0, top: [] },
          }))
        : [{ client: "page", kind: "sync" as const, start: at + 10, end: at + 60, ok: true, run }],
    );
    const steps: BenchmarkStep[] = [
      { label: "Fill rows", action: "press", ref: "e1" },
      { label: "Read total", action: "press", ref: "e2" },
    ];
    const setup: BenchmarkStep[] = [{ label: "Reset", action: "key", key: "Escape" }];
    const result = await runBenchmark(
      env.deps,
      plan({ warmup: 1, steps, setup }),
      running(),
      () => undefined,
    );
    // Warm-up and setup round trips are not part of the review: 2 iterations of 6 + 1 syncs.
    expect(result.diagnostics).toMatchObject({
      roundTrips: 14,
      wastedRoundTrips: 10,
      findings: [{ rule: "sync-in-loop", site: "fill@taskpane.js:40:9", count: 12 }],
    });
    expect(result.diagnostics!.score).toBeLessThan(50);
    expect(result.spec).toEqual({ setup, steps, settleMs: 300, timeoutMs: 5000 });
    expect(isReport(result)).toBe(true);
  });

  it("requires delivery through the quiet window even after a recent heartbeat", async () => {
    const env = makeVirtualClockDeps({});
    let through = env.getClock() + 30;
    let flushes = 0;
    const result = await runBenchmark(
      {
        ...env.deps,
        probeActivity: () => ({ clients: 1, pending: 0, deliveredThrough: through }),
        flush: async () => {
          flushes++;
          through = env.getClock();
        },
      },
      plan({ iterations: 1 }),
      running(),
      () => undefined,
    );
    expect(result.state).toBe("completed");
    expect(flushes).toBe(1);
  });

  it("asks an idle page for its events instead of waiting out its reporting interval", async () => {
    const run = async (canFlush: boolean) => {
      const env = responding((_step, at) => [
        { client: "page", kind: "sync", start: at + 5, end: at + 180, ok: true },
      ]);
      let deliveredThrough = 0;
      let flushes = 0;
      const deps: BenchmarkDeps = {
        ...env.deps,
        // The page holds its events until it is asked for them.
        probeActivity: () => ({ clients: 1, pending: 0, deliveredThrough }),
        ...(canFlush
          ? {
              flush: async () => {
                flushes += 1;
                deliveredThrough = env.getClock();
              },
            }
          : {}),
      };
      const result = await runBenchmark(
        deps,
        plan({ timeoutMs: 1500 }),
        running(),
        () => undefined,
      );
      return { result, flushes };
    };
    const asked = await run(true);
    expect(asked.result.steps[0]).toMatchObject({ timedOut: 0 });
    expect(asked.result.steps[0]!.duration.p50).toBe(180);
    expect(asked.flushes).toBe(2);
    expect((await run(false)).result.steps[0]).toMatchObject({ timedOut: 2 });
  });

  it("keeps a bounded polling rate when page activity never pauses", async () => {
    const env = responding((_step, at) => [
      { client: "page", kind: "sync", start: at + 5, end: at + 180, ok: true },
    ]);
    let polls = 0;
    const result = await runBenchmark(
      {
        ...env.deps,
        // Every wait is cut short at once, as when a busy page reports continuously.
        waitForActivity: async () => {
          polls += 1;
        },
      },
      plan({ iterations: 1 }),
      running(),
      () => undefined,
    );
    expect(result.steps[0]!.duration.p50).toBe(180);
    // 480 ms to settle at no less than 20 ms a poll.
    expect(polls).toBe(24);
  });

  it("exports a report as CSV, Markdown and JSON within the transport limit", async () => {
    const label = '=SUM(A1:A2),"x" | y';
    const env = responding((_step, at) => [
      { client: "page", kind: "sync", start: at + 10, end: at + 120, ok: true, count: 4 },
      { client: "page", kind: "measure", start: at + 2, end: at + 125, name: "validate" },
    ]);
    const result = await runBenchmark(
      env.deps,
      plan({ steps: [{ label, action: "press", ref: "e4" }] }),
      running({ tags: ["main"], warnings: ["Line one\nline two"] }),
      () => undefined,
    );
    const csv = exportReport(result, "csv");
    expect(csv.format).toBe("csv");
    const rows = csv.text.trimEnd().split("\r\n");
    expect(rows).toHaveLength(3);
    expect(rows[0]!.startsWith("iteration,step,start,duration_ms,timed_out")).toBe(true);
    // A label a spreadsheet would run as a formula is stored as text, and quoted.
    expect(rows[1]!.startsWith(`0,"'=SUM(A1:A2),""x"" | y",`)).toBe(true);
    expect(rows[1]).toContain(",125,false,");
    // Without samples the export summarizes each step instead.
    const summary = exportReport({ ...result, samples: [] }, "csv")
      .text.trimEnd()
      .split("\r\n");
    expect(summary).toHaveLength(2);
    expect(summary[0]!.startsWith("step,samples,timed_out,duration_p50_ms")).toBe(true);

    const markdown = exportReport(result, "markdown").text;
    expect(markdown).toContain("# Validation");
    expect(markdown).toContain("- Created: 2026-10-05T12:00:00.000Z");
    expect(markdown).toContain("- Tags: main");
    // A pipe in a label must not split the table row; a line break must not end it.
    expect(markdown).toContain('| =SUM(A1:A2),"x" \\| y | 2 | 125 | 125 | 125 |');
    expect(markdown).toContain("- Line one line two");

    const json = exportReport(result, "json");
    expect(JSON.parse(json.text)).toEqual(JSON.parse(JSON.stringify(result)));
    // A report too large to send whole keeps its statistics and drops raw samples.
    const sample = {
      ...result.samples[0]!,
      measures: Array.from({ length: 50 }, (_, i) => ({
        name: `measure-${i}`,
        ...distribution([i]),
      })),
    };
    const large = { ...result, samples: Array.from({ length: 2000 }, () => sample) };
    for (const format of ["json", "csv", "markdown"] as const) {
      const exported = exportReport(large, format);
      expect(exported.text.length).toBeLessThanOrEqual(240_000);
      expect(exported.text.length).toBeGreaterThan(0);
    }
    const trimmed = JSON.parse(exportReport(large, "json").text) as BenchmarkReport;
    expect(trimmed.samples).toEqual([]);
    expect(trimmed.steps).toEqual(JSON.parse(JSON.stringify(result.steps)));
    // A CSV cut to fit still ends on a whole row.
    expect(exportReport(large, "csv").text.endsWith("\r\n")).toBe(true);
  });
});
