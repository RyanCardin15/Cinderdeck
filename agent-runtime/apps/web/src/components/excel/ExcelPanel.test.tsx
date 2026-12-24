import { describe, expect, it } from "vite-plus/test";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  applyExcelProbeStreamEvent,
  mergeExcelProbeStreamEvents,
} from "@t3tools/client-runtime/state/excel";
import {
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  EXCEL_EXTERNAL_APP,
  EXCEL_PROBE_DEFAULT_PORT,
  type BenchmarkListing,
  type BenchmarkReport,
  type DebugSession,
  type DebugTarget,
  type Distribution,
  type ProbeEvent,
  type ProbeSetup,
  type ProbeStatus,
} from "@t3tools/contracts/excel";

import {
  buildProbeSetupPrompt,
  classifyExcelTarget,
  computeBenchmarkBaselineComparison,
  computeNormalizedPointerCoords,
  computeZoomImageStyle,
  filterProbeEvents,
  formatBytes,
  formatDeltaPercent,
  formatDurationMs,
  formatPercent,
  mapKeyboardEventToDebugKey,
  partitionExcelSessions,
  pickUnambiguousInspector,
} from "./excelHelpers";
import { selectThreadExcelUiState, useExcelSessionStore } from "./excelSessionStore";

const ZERO_DIST: Distribution = {
  count: 0,
  total: 0,
  min: 0,
  p50: 0,
  p95: 0,
  p99: 0,
  max: 0,
  mean: 0,
};

function makeDist(p50: number, p95: number, p99: number): Distribution {
  return {
    count: 5,
    total: p50 * 5,
    min: p50 * 0.8,
    p50,
    p95,
    p99,
    max: p99,
    mean: p50,
  };
}

function makeProbeStatus(): ProbeStatus {
  return {
    armed: true,
    listening: true,
    port: EXCEL_PROBE_DEFAULT_PORT,
    unavailable: null,
    clients: [],
    nextSequence: 0,
    dropped: 0,
    summary: {
      runs: ZERO_DIST,
      syncs: ZERO_DIST,
      syncFailures: 0,
      requests: ZERO_DIST,
      requestFailures: 0,
      resources: 0,
      transferBytes: 0,
      errors: 0,
      warnings: 0,
      jank: ZERO_DIST,
      measures: [],
      process: null,
    },
  };
}

describe("computeNormalizedPointerCoords", () => {
  it("maps center and corners accurately", () => {
    const rect = { left: 100, top: 50, width: 400, height: 200 };
    expect(computeNormalizedPointerCoords(300, 150, rect)).toEqual({ x: 0.5, y: 0.5 });
    expect(computeNormalizedPointerCoords(100, 50, rect)).toEqual({ x: 0, y: 0 });
    expect(computeNormalizedPointerCoords(500, 250, rect)).toEqual({ x: 1, y: 1 });
  });

  it("clamps out-of-bounds pointer coordinates to [0, 1]", () => {
    const rect = { left: 20, top: 40, width: 200, height: 100 };
    expect(computeNormalizedPointerCoords(-50, 10, rect)).toEqual({ x: 0, y: 0 });
    expect(computeNormalizedPointerCoords(500, 999, rect)).toEqual({ x: 1, y: 1 });
  });

  it("returns null for degenerate or non-finite rects", () => {
    expect(
      computeNormalizedPointerCoords(10, 10, { left: 0, top: 0, width: 0, height: 100 }),
    ).toBeNull();
    expect(
      computeNormalizedPointerCoords(Number.NaN, 10, { left: 0, top: 0, width: 100, height: 100 }),
    ).toBeNull();
  });
});

describe("computeZoomImageStyle", () => {
  it("computes fit and width modes without letterboxing", () => {
    expect(computeZoomImageStyle("fit", 1440, 900)).toEqual({
      maxWidth: "100%",
      maxHeight: "100%",
      width: "auto",
      height: "auto",
    });
    expect(computeZoomImageStyle("width", 1440, 900)).toEqual({
      width: "100%",
      height: "auto",
      maxWidth: "100%",
    });
  });

  it("scales natural dimensions cleanly for 100%, 150%, 200%, 300%", () => {
    expect(computeZoomImageStyle("100", 800, 600)).toEqual({
      width: "800px",
      height: "600px",
      maxWidth: "none",
      maxHeight: "none",
    });
    expect(computeZoomImageStyle("150", 800, 600)).toEqual({
      width: "1200px",
      height: "900px",
      maxWidth: "none",
      maxHeight: "none",
    });
    expect(computeZoomImageStyle("200", 800, 600)).toEqual({
      width: "1600px",
      height: "1200px",
      maxWidth: "none",
      maxHeight: "none",
    });
    expect(computeZoomImageStyle("300", 800, 600)).toEqual({
      width: "2400px",
      height: "1800px",
      maxWidth: "none",
      maxHeight: "none",
    });
  });

  it("falls back to percentage width before natural dimensions load", () => {
    expect(computeZoomImageStyle("200", 0, 0)).toEqual({
      width: "200%",
      height: "auto",
      maxWidth: "none",
    });
  });
});

describe("buildProbeSetupPrompt", () => {
  it("builds a Cinderdeck-branded prompt with detected bundler, config, and port", () => {
    const setup: ProbeSetup = {
      projectRoot: "/Users/dev/excel-addin",
      bundler: "vite",
      configFile: "vite.config.ts",
      entryFiles: ["src/taskpane/taskpane.html"],
      manifests: ["manifest.xml"],
      proxyConfigured: false,
      loaderInstalled: false,
      proxySnippet: "",
      loaderSnippet: "",
      instructions: "",
    };

    const prompt = buildProbeSetupPrompt(setup, 47823);
    expect(prompt).toContain("Cinderdeck Excel telemetry probe");
    expect(prompt).toContain("Bundler: vite");
    expect(prompt).toContain("vite.config.ts");
    expect(prompt).toContain("src/taskpane/taskpane.html");
    expect(prompt).toContain("manifest.xml");
    expect(prompt).toContain("/__cinderdeck");
    expect(prompt).toContain("http://127.0.0.1:47823");
    expect(prompt).toContain("/__cinderdeck/excel-probe.js");
    expect(prompt).not.toMatch(/T3 Code|Deckhand/i);
  });
});

describe("metric formatters", () => {
  it("formats durations across sub-ms, ms, and seconds", () => {
    expect(formatDurationMs(null)).toBe("-");
    expect(formatDurationMs(-5)).toBe("-");
    expect(formatDurationMs(0)).toBe("0 ms");
    expect(formatDurationMs(0.4)).toBe("<1 ms");
    expect(formatDurationMs(42.6)).toBe("43 ms");
    expect(formatDurationMs(1420)).toBe("1.42 s");
  });

  it("formats byte counts cleanly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(840)).toBe("840 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.00 MB");
  });

  it("formats percentages and delta percentages with sign", () => {
    expect(formatPercent(14.24)).toBe("14.2%");
    expect(formatPercent(undefined)).toBe("-");
    expect(formatDeltaPercent(18.4)).toBe("+18.4%");
    expect(formatDeltaPercent(-12.0)).toBe("-12.0%");
    expect(formatDeltaPercent(0)).toBe("0.0%");
  });
});

describe("computeBenchmarkBaselineComparison", () => {
  it("classifies regression, improvement, and unchanged steps accurately", () => {
    const current: BenchmarkReport = {
      id: "run-2",
      name: "After refactor",
      state: "completed",
      createdAt: 2000,
      finishedAt: 3000,
      progress: { iteration: 5, iterations: 5, step: "done" },
      target: { app: "Microsoft Excel", title: "Model.xlsx" },
      clients: 1,
      iterations: 5,
      warmup: 1,
      region: null,
      paintMeasured: true,
      processesMeasured: 2,
      steps: [
        {
          label: "Recalculate",
          samples: 5,
          timedOut: 0,
          errors: 0,
          duration: makeDist(150, 180, 200),
          firstPaint: null,
          syncs: ZERO_DIST,
          syncTime: ZERO_DIST,
          requests: ZERO_DIST,
          requestTime: ZERO_DIST,
          transferBytes: ZERO_DIST,
          jankMax: ZERO_DIST,
          cpuAverage: null,
          memoryPeak: null,
          memoryDelta: null,
          measures: [],
        },
        {
          label: "Load Sheet",
          samples: 5,
          timedOut: 0,
          errors: 0,
          duration: makeDist(70, 85, 95),
          firstPaint: null,
          syncs: ZERO_DIST,
          syncTime: ZERO_DIST,
          requests: ZERO_DIST,
          requestTime: ZERO_DIST,
          transferBytes: ZERO_DIST,
          jankMax: ZERO_DIST,
          cpuAverage: null,
          memoryPeak: null,
          memoryDelta: null,
          measures: [],
        },
        {
          label: "Format Cells",
          samples: 5,
          timedOut: 0,
          errors: 0,
          duration: makeDist(102, 112, 120),
          firstPaint: null,
          syncs: ZERO_DIST,
          syncTime: ZERO_DIST,
          requests: ZERO_DIST,
          requestTime: ZERO_DIST,
          transferBytes: ZERO_DIST,
          jankMax: ZERO_DIST,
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
    };

    const baseline: BenchmarkListing = {
      id: "run-1",
      name: "Baseline",
      state: "completed",
      createdAt: 1000,
      iterations: 5,
      steps: [
        { label: "Recalculate", p50: 100, p95: 120, p99: 130 },
        { label: "Load Sheet", p50: 100, p95: 120, p99: 140 },
        { label: "Format Cells", p50: 100, p95: 110, p99: 120 },
      ],
      regressions: 0,
      improvements: 0,
    };

    const comparison = computeBenchmarkBaselineComparison(current, baseline);
    expect(comparison.baselineId).toBe("run-1");
    expect(comparison.steps.map((s) => [s.label, s.verdict, s.deltaP50Percent])).toEqual([
      ["Recalculate", "regression", 50],
      ["Load Sheet", "improvement", -30],
      ["Format Cells", "unchanged", 2],
    ]);
  });
});

describe("Excel target classification & session partitioning", () => {
  const workbookTarget: DebugTarget = {
    id: "win-1",
    title: "QuarterlyModel.xlsx",
    url: "mac://local/win-1",
    type: "window",
    app: "Microsoft Excel",
    bundleId: "com.microsoft.Excel",
  };
  const inspectorTarget: DebugTarget = {
    id: "win-2",
    title: "Web Inspector — taskpane.html",
    url: "mac://local/win-2",
    type: "window",
    app: "Microsoft Excel",
    bundleId: "com.microsoft.Excel",
  };
  const safariTarget: DebugTarget = {
    id: "win-3",
    title: "Safari",
    url: "mac://local/win-3",
    type: "window",
    app: "Safari",
    bundleId: "com.apple.Safari",
  };

  it("classifies workbooks, inspectors, and unrelated apps", () => {
    expect(classifyExcelTarget(workbookTarget, EXCEL_EXTERNAL_APP)).toBe("workbook");
    expect(classifyExcelTarget(inspectorTarget, EXCEL_EXTERNAL_APP)).toBe("inspector");
    expect(classifyExcelTarget(safariTarget, EXCEL_EXTERNAL_APP)).toBe("other");
  });

  it("picks an inspector only when unambiguous", () => {
    expect(
      pickUnambiguousInspector([workbookTarget, inspectorTarget], EXCEL_EXTERNAL_APP),
    ).toEqual(inspectorTarget);
    expect(
      pickUnambiguousInspector(
        [workbookTarget, inspectorTarget, { ...inspectorTarget, id: "win-4" }],
        EXCEL_EXTERNAL_APP,
      ),
    ).toBeNull();
  });

  it("partitions attached sessions by role", () => {
    const sessions: DebugSession[] = [
      {
        sessionId: "s1",
        endpoint: "mac://local",
        target: workbookTarget,
        state: "connected",
        paused: false,
      },
      {
        sessionId: "s2",
        endpoint: "mac://local",
        target: inspectorTarget,
        state: "connected",
        paused: false,
      },
    ];
    const result = partitionExcelSessions(sessions, EXCEL_EXTERNAL_APP);
    expect(result.workbooks.map((s) => s.sessionId)).toEqual(["s1"]);
    expect(result.inspectors.map((s) => s.sessionId)).toEqual(["s2"]);
    expect(result.others).toEqual([]);
  });
});

describe("probe stream merging, filtering, keyboard mapping, and panel store", () => {
  it("merges and deduplicates batched probe events cleanly", () => {
    const status = makeProbeStatus();
    const e1: ProbeEvent = { sequence: 1, client: "c1", kind: "sync", start: 100, duration: 25 };
    const e2: ProbeEvent = {
      sequence: 2,
      client: "c1",
      kind: "fetch",
      start: 140,
      duration: 80,
      level: "error",
    };
    const e3: ProbeEvent = { sequence: 3, client: "c1", kind: "jank", start: 200, duration: 130, level: "warning" };

    const snap = applyExcelProbeStreamEvent(null, { type: "snapshot", status, events: [e1] });
    const batched = applyExcelProbeStreamEvent(snap, {
      type: "batch",
      status,
      events: [e1, e2, e3],
    });
    expect(batched.events.map((e) => e.sequence)).toEqual([1, 2, 3]);
    expect(mergeExcelProbeStreamEvents([e1, e2], [e3], 2).map((e) => e.sequence)).toEqual([2, 3]);

    expect(filterProbeEvents(batched.events, "error", "all").map((e) => e.sequence)).toEqual([2]);
    expect(filterProbeEvents(batched.events, "all", "office").map((e) => e.sequence)).toEqual([1]);
    expect(filterProbeEvents(batched.events, "warning", "jank").map((e) => e.sequence)).toEqual([3]);
  });

  it("maps DOM keyboard events to DebugKey payloads", () => {
    expect(
      mapKeyboardEventToDebugKey({
        key: "c",
        metaKey: true,
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      }),
    ).toEqual({ key: "c", modifiers: ["meta"] });
    expect(
      mapKeyboardEventToDebugKey({
        key: " ",
        metaKey: false,
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      }),
    ).toEqual({ key: "Space", modifiers: [] });
    expect(
      mapKeyboardEventToDebugKey({
        key: "CapsLock",
        metaKey: false,
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      }),
    ).toBeNull();
  });

  it("tracks per-thread Excel panel tab and zoom state in excelSessionStore", () => {
    const ref = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
    const store = useExcelSessionStore.getState();
    store.resetThread(ref);

    expect(selectThreadExcelUiState(useExcelSessionStore.getState().byThreadKey, ref)).toMatchObject(
      {
        activeTab: "window",
        zoomMode: "fit",
        showAllMacWindows: false,
      },
    );

    store.setActiveTab(ref, "performance");
    store.setZoomMode(ref, "150");
    store.setShowAllMacWindows(ref, true);

    expect(selectThreadExcelUiState(useExcelSessionStore.getState().byThreadKey, ref)).toMatchObject(
      {
        activeTab: "performance",
        zoomMode: "150",
        showAllMacWindows: true,
      },
    );

    store.resetThread(ref);
  });
});
