// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { BenchmarkReport, BenchmarkStep, ProbeEvent } from "@t3tools/contracts";
import {
  BenchmarkStore,
  compareReports,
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
    expect(cmp.steps.map((s) => [s.label, s.verdict, s.deltaP50Percent, s.deltaP99Percent])).toEqual([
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

      expect(await store2.delete("bench-aaaa1111")).toBe(true);
      expect(await store2.get("bench-aaaa1111")).toBeNull();

      const store3 = new BenchmarkStore(dir);
      expect((await store3.list()).map((r) => r.id)).toEqual(["bench-bbbb2222"]);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
