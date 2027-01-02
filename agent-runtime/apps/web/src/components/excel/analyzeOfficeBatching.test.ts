import type {
  BenchmarkReport,
  ProbeDiagnostics,
  ProbeEvent,
  WorkbookRangeData,
} from "@t3tools/contracts/excel";
import { describe, expect, it } from "vite-plus/test";

import {
  analyzeOfficeDiagnostics,
  compareBenchmarks,
  correlateOfficeRuns,
  formatBenchmarkMarkdown,
  formatRangeCsv,
  isExcelErrorValue,
  parseNetworkEvents,
} from "./analyzeOfficeBatching";

const makeEvent = (
  partial: Partial<ProbeEvent> & Pick<ProbeEvent, "sequence" | "kind" | "start">,
): ProbeEvent => ({
  client: "client-1",
  ...partial,
});

const makeReport = (
  id: string,
  name: string,
  stepP50: number,
  stepP95 = stepP50 + 20,
  stepP99 = stepP95 + 10,
): BenchmarkReport => ({
  id,
  name,
  state: "completed",
  createdAt: 1700000000000,
  finishedAt: 1700000060000,
  progress: { iteration: 5, iterations: 5, step: "" },
  target: { app: "Excel", title: "Model.xlsx" },
  clients: 1,
  iterations: 5,
  warmup: 1,
  region: null,
  paintMeasured: true,
  processesMeasured: 2,
  steps: [
    {
      label: "Recalc",
      samples: 5,
      timedOut: 0,
      duration: {
        count: 5,
        total: stepP50 * 5,
        min: stepP50 - 10,
        p50: stepP50,
        p95: stepP95,
        p99: stepP99,
        max: stepP99,
        mean: stepP50,
      },
      firstPaint: {
        count: 5,
        total: 200,
        min: 30,
        p50: 40,
        p95: 55,
        p99: 60,
        max: 60,
        mean: 40,
      },
      syncs: { count: 5, total: 15, min: 3, p50: 3, p95: 3, p99: 3, max: 3, mean: 3 },
      syncTime: { count: 5, total: 400, min: 70, p50: 80, p95: 90, p99: 95, max: 95, mean: 80 },
      requests: { count: 5, total: 5, min: 1, p50: 1, p95: 1, p99: 1, max: 1, mean: 1 },
      requestTime: { count: 5, total: 100, min: 18, p50: 20, p95: 25, p99: 25, max: 25, mean: 20 },
      transferBytes: {
        count: 5,
        total: 10240,
        min: 2048,
        p50: 2048,
        p95: 2048,
        p99: 2048,
        max: 2048,
        mean: 2048,
      },
      errors: 0,
      jankMax: { count: 1, total: 80, min: 80, p50: 80, p95: 80, p99: 80, max: 80, mean: 80 },
      cpuAverage: null,
      memoryPeak: null,
      memoryDelta: null,
      measures: [],
    },
  ],
  samples: [],
  warnings: [],
  error: null,
  comparison: null,
});

describe("correlateOfficeRuns", () => {
  it("groups syncs under their parent run by run id and falls back to time range or standalone", () => {
    const events: ProbeEvent[] = [
      makeEvent({ sequence: 1, kind: "run", run: 7, start: 1000, end: 1300, site: "sheet.ts:12" }),
      makeEvent({
        sequence: 2,
        kind: "sync",
        run: 7,
        start: 1020,
        end: 1120,
        actions: { total: 4, reads: 2, writes: 2, methods: 0, loadAll: 0, top: [] },
      }),
      makeEvent({
        sequence: 3,
        kind: "sync",
        start: 1150,
        end: 1250,
        actions: { total: 2, reads: 1, writes: 1, methods: 0, loadAll: 0, top: [] },
      }),
      makeEvent({
        sequence: 4,
        kind: "sync",
        start: 2000,
        end: 2040,
        site: "orphan.ts:5",
      }),
    ];

    const groups = correlateOfficeRuns(events);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.id).toBe("sync-4");
    expect(groups[0]?.syncs).toHaveLength(1);
    expect(groups[1]?.id).toBe("run-1");
    expect(groups[1]?.syncs).toHaveLength(2);
    expect(groups[1]?.actionCount).toBe(6);
    expect(groups[1]?.totalSyncMs).toBe(200);
  });

  it("isolates identical run ids across different taskpane client ids after reload", () => {
    const events: ProbeEvent[] = [
      makeEvent({ client: "client-old", sequence: 1, kind: "run", run: 1, start: 1000, end: 1100 }),
      makeEvent({
        client: "client-old",
        sequence: 2,
        kind: "sync",
        run: 1,
        start: 1010,
        end: 1080,
      }),
      makeEvent({ client: "client-new", sequence: 3, kind: "run", run: 1, start: 2000, end: 2100 }),
      makeEvent({
        client: "client-new",
        sequence: 4,
        kind: "sync",
        run: 1,
        start: 2010,
        end: 2070,
      }),
    ];
    const groups = correlateOfficeRuns(events);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.client).toBe("client-new");
    expect(groups[0]?.syncs.map((s) => s.sequence)).toEqual([4]);
    expect(groups[1]?.client).toBe("client-old");
    expect(groups[1]?.syncs.map((s) => s.sequence)).toEqual([2]);
  });
});

describe("analyzeOfficeDiagnostics", () => {
  it("prefers server-computed diagnostics when provided", () => {
    const serverDiag: ProbeDiagnostics = {
      score: 94,
      grade: "A",
      roundTrips: 2,
      wastedRoundTrips: 0,
      actionsPerSync: 6.5,
      estimatedSavingsMs: 0,
      findings: [],
    };
    const result = analyzeOfficeDiagnostics([], serverDiag);
    expect(result).toBe(serverDiag);
  });

  it("detects sync-in-loop, empty-sync, unbounded-load, slow-sync, sync-failure, and jank", () => {
    const events: ProbeEvent[] = [
      makeEvent({ sequence: 1, kind: "run", run: 1, start: 100, end: 1000, site: "loop.ts:44" }),
      makeEvent({
        sequence: 2,
        kind: "sync",
        run: 1,
        start: 110,
        end: 420,
        actions: { total: 3, reads: 2, writes: 1, methods: 0, loadAll: 2, top: [] },
      }),
      makeEvent({
        sequence: 3,
        kind: "sync",
        run: 1,
        start: 430,
        end: 460,
        actions: { total: 0, reads: 0, writes: 0, methods: 0, loadAll: 0, top: [] },
      }),
      makeEvent({
        sequence: 4,
        kind: "sync",
        run: 1,
        start: 470,
        end: 530,
        ok: false,
        debug: { code: "InvalidArgument", message: "Bad range" },
      }),
      makeEvent({ sequence: 5, kind: "jank", start: 600, end: 760 }),
    ];

    const diag = analyzeOfficeDiagnostics(events);
    const rules = diag.findings.map((f) => f.rule);
    expect(rules).toContain("sync-in-loop");
    expect(rules).toContain("empty-sync");
    expect(rules).toContain("unbounded-load");
    expect(rules).toContain("slow-sync");
    expect(rules).toContain("sync-failure");
    expect(rules).toContain("main-thread-jank");
    expect(diag.roundTrips).toBe(3);
    expect(diag.wastedRoundTrips).toBeGreaterThanOrEqual(2);
    expect(diag.score).toBeTypeOf("number");
    expect(diag.score!).toBeLessThan(75);
    expect(["C", "D"]).toContain(diag.grade);
  });
});

describe("parseNetworkEvents", () => {
  it("parses JSON phases, key=value phases, cache hits, and HTTP error statuses", () => {
    const events: ProbeEvent[] = [
      makeEvent({
        sequence: 10,
        kind: "fetch",
        start: 1000,
        end: 1120,
        name: "POST https://api.example.com/v1/calc?sheet=1",
        status: 200,
        bytes: 4096,
        detail: JSON.stringify({ dns: 5, connect: 10, tls: 15, ttfb: 60, download: 30 }),
      }),
      makeEvent({
        sequence: 11,
        kind: "xhr",
        start: 1200,
        end: 1350,
        name: "GET /api/fail",
        status: 500,
        ok: false,
        detail: "dns=2 connect=8 ttfb=100 download=40",
      }),
      makeEvent({
        sequence: 12,
        kind: "resource",
        start: 1400,
        end: 1405,
        name: "https://cdn.example.com/app.js",
        bytes: 0,
        detail: "transferSize=0",
      }),
    ];

    const parsed = parseNetworkEvents(events);
    expect(parsed).toHaveLength(3);
    const cachedRes = parsed[0]!;
    expect(cachedRes.cached).toBe(true);
    expect(cachedRes.kind).toBe("resource");

    const failed = parsed[1]!;
    expect(failed.ok).toBe(false);
    expect(failed.status).toBe(500);
    expect(failed.phases).toEqual({ dns: 2, connect: 8, tls: 0, ttfb: 100, download: 40 });

    const api = parsed[2]!;
    expect(api.method).toBe("POST");
    expect(api.host).toBe("api.example.com");
    expect(api.path).toBe("/v1/calc?sheet=1");
    expect(api.phases).toEqual({ dns: 5, connect: 10, tls: 15, ttfb: 60, download: 30 });
  });

  it("extracts HTTP methods from event.detail when event.name is a bare URL (probe v2 format)", () => {
    const events: ProbeEvent[] = [
      makeEvent({
        sequence: 20,
        kind: "fetch",
        start: 1000,
        end: 1080,
        name: "https://api.example.com/v1/rows",
        status: 201,
        detail: "POST",
      }),
      makeEvent({
        sequence: 21,
        kind: "xhr",
        start: 1100,
        end: 1150,
        name: "https://api.example.com/v1/rows/9",
        status: 0,
        ok: false,
        detail: "DELETE TypeError: Failed to fetch",
      }),
    ];
    const parsed = parseNetworkEvents(events);
    expect(parsed[0]?.method).toBe("DELETE");
    expect(parsed[1]?.method).toBe("POST");
  });
});

describe("compareBenchmarks and formatting", () => {
  it("applies exact 10% + 20ms verdict rule", () => {
    const baseline = makeReport("base", "Baseline", 200);

    // +30ms (+15%) -> regression
    const regressed = compareBenchmarks(makeReport("r1", "Slow", 230), baseline);
    expect(regressed.steps[0]?.verdict).toBe("regression");
    expect(regressed.steps[0]?.deltaP50Percent).toBe(15);

    // -30ms (-15%) -> improvement
    const improved = compareBenchmarks(makeReport("r2", "Fast", 170), baseline);
    expect(improved.steps[0]?.verdict).toBe("improvement");
    expect(improved.steps[0]?.deltaP50Percent).toBe(-15);

    // +15ms on 100ms (+15%, but < 20ms) -> unchanged
    const smallDelta = compareBenchmarks(
      makeReport("r3", "Tiny", 115),
      makeReport("b2", "Base100", 100),
    );
    expect(smallDelta.steps[0]?.verdict).toBe("unchanged");

    // +25ms on 500ms (+5%, < 10%) -> unchanged
    const smallPercent = compareBenchmarks(
      makeReport("r4", "SmallPct", 525),
      makeReport("b3", "Base500", 500),
    );
    expect(smallPercent.steps[0]?.verdict).toBe("unchanged");

    // Exact server boundary: +20ms on 100ms (+20%) is NOT strictly > 20ms -> unchanged
    const exactBoundary = compareBenchmarks(
      makeReport("r5", "Exact20", 120),
      makeReport("b4", "Base100", 100),
    );
    expect(exactBoundary.steps[0]?.verdict).toBe("unchanged");
  });

  it("formats benchmark markdown tables and RFC-4180 CSV ranges", () => {
    const report = makeReport("r1", "Quarter Close", 180, 220);
    const md = formatBenchmarkMarkdown(report);
    expect(md).toContain("## Excel Benchmark: Quarter Close");
    expect(md).toContain("| Recalc | 180 ms | 220 ms |");

    const range: WorkbookRangeData = {
      address: "Sheet1!A1:C2",
      rowCount: 2,
      columnCount: 3,
      values: [
        ["Name", 'Quote "A"', "Value, USD"],
        ["Alpha", 42, "#DIV/0!"],
      ],
      formulas: [
        ["Name", 'Quote "A"', "Value, USD"],
        ["Alpha", "=21*2", "=1/0"],
      ],
    };
    expect(formatRangeCsv(range, "values")).toBe(
      'Name,"Quote ""A""","Value, USD"\nAlpha,42,#DIV/0!',
    );
    expect(formatRangeCsv(range, "formulas")).toContain("=21*2");
    expect(isExcelErrorValue("#DIV/0!")).toBe(true);
    expect(isExcelErrorValue("#SPILL!")).toBe(true);
    expect(isExcelErrorValue("42")).toBe(false);
    expect(isExcelErrorValue(42)).toBe(false);
  });
});
