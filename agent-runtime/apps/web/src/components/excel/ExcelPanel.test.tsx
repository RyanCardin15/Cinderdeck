import { describe, expect, it } from "vite-plus/test";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  applyExcelProbeStreamEvent,
  mergeExcelProbeStreamEvents,
} from "@t3tools/client-runtime/state/excel";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EXCEL_EXTERNAL_APP,
  EXCEL_PROBE_DEFAULT_PORT,
  type BenchmarkListing,
  type BenchmarkReport,
  type DebugSession,
  type DebugTarget,
  type Distribution,
  type ExcelChangeBlock,
  type ExcelIssue,
  type ExcelLiveBook,
  type ExcelLiveRange,
  type ExcelLiveSheet,
  type ProbeEvent,
  type ProbeSetup,
  type ProbeStatus,
} from "@t3tools/contracts/excel";

import { useComposerDraftStore } from "~/composerDraftStore";
import { insertExcelRangeReference } from "./excelAgentPrompts";
import {
  buildProbeSetupPrompt,
  classifyExcelTarget,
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
import {
  computeSheetDimensions,
  computeVisibleTiles,
  diffChangeBlock,
  extractNotRevertedNotes,
  formatComposerRangeRef,
  groupIssuesBySeverity,
  lookupCellInTiles,
  MAX_SHEET_COLS,
  MAX_SHEET_ROWS,
  MAX_TILE_COLS,
  MAX_TILE_ROWS,
  parseA1Box,
  resolveActiveSheet,
  resolveLiveBook,
  TILE_COLS,
  TILE_ROWS,
} from "./excelLiveLogic";
import { compareBenchmarks } from "./analyzeOfficeBatching";
import { parseRangeOrigin } from "./ExcelRangeGrid";
import { selectThreadExcelUiState, useExcelSessionStore } from "./excelSessionStore";
import { useExcelStudioStore } from "./useExcelStudioStore";
import {
  isRightPanelOpen,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";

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

describe("compareBenchmarks with BenchmarkListing baseline", () => {
  it("classifies regression, improvement, and unchanged steps using the server 20ms + 10% rule", () => {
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
        {
          label: "Fast Check",
          samples: 5,
          timedOut: 0,
          errors: 0,
          duration: makeDist(3, 4, 5),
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
        { label: "Fast Check", p50: 2, p95: 3, p99: 4 },
      ],
      regressions: 0,
      improvements: 0,
    };

    const comparison = compareBenchmarks(current, baseline);
    expect(comparison.baselineId).toBe("run-1");
    expect(comparison.steps.map((s) => [s.label, s.verdict, s.deltaP50Percent])).toEqual([
      ["Recalculate", "regression", 50],
      ["Load Sheet", "improvement", -30],
      ["Format Cells", "unchanged", 2],
      ["Fast Check", "unchanged", 50],
    ]);
  });
});

describe("parseRangeOrigin", () => {
  it("parses standard, whole-column, whole-row, and multi-area references", () => {
    expect(parseRangeOrigin("'Q4 Forecast'!$B$2:$D$9")).toEqual({ startRow: 2, startCol: 1 });
    expect(parseRangeOrigin("Sheet1!C:E")).toEqual({ startRow: 1, startCol: 2 });
    expect(parseRangeOrigin("5:10")).toEqual({ startRow: 5, startCol: 0 });
    expect(parseRangeOrigin("Sheet1!D4:E5,A1:B2")).toEqual({ startRow: 4, startCol: 3 });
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
    expect(pickUnambiguousInspector([workbookTarget, inspectorTarget], EXCEL_EXTERNAL_APP)).toEqual(
      inspectorTarget,
    );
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
    const status = { ...makeProbeStatus(), nextSequence: 4 };
    const e1: ProbeEvent = { sequence: 1, client: "c1", kind: "sync", start: 100, duration: 25 };
    const e2: ProbeEvent = {
      sequence: 2,
      client: "c1",
      kind: "fetch",
      start: 140,
      duration: 80,
      level: "error",
    };
    const e3: ProbeEvent = {
      sequence: 3,
      client: "c1",
      kind: "jank",
      start: 200,
      duration: 130,
      level: "warning",
    };

    const snap = applyExcelProbeStreamEvent(null, {
      type: "snapshot",
      status,
      events: [e1],
      diagnostics: {
        score: 82,
        grade: "B",
        roundTrips: 3,
        wastedRoundTrips: 1,
        actionsPerSync: 2,
        estimatedSavingsMs: 40,
        findings: [
          {
            rule: "empty-sync",
            severity: "warning",
            title: "Empty sync",
            detail: "No queued actions",
            hint: "Remove empty context.sync calls.",
            count: 1,
            totalMs: 40,
            firstSequence: 1,
            lastSequence: 1,
          },
        ],
      },
    });
    const batched = applyExcelProbeStreamEvent(snap, {
      type: "batch",
      status,
      events: [e1, e2, e3],
    });
    expect(snap.diagnostics?.grade).toBe("B");
    expect(batched.diagnostics?.findings).toHaveLength(1);
    const resetFrame = applyExcelProbeStreamEvent(batched, {
      type: "batch",
      status: { ...status, nextSequence: 1 },
      events: [{ sequence: 1, client: "c2", kind: "sync", start: 300, duration: 10 }],
    });
    expect(resetFrame.diagnostics).toBeNull();
    expect(batched.events.map((e) => e.sequence)).toEqual([1, 2, 3]);
    expect(mergeExcelProbeStreamEvents([e1, e2], [e3], 2).map((e) => e.sequence)).toEqual([2, 3]);

    expect(filterProbeEvents(batched.events, "error", "all").map((e) => e.sequence)).toEqual([2]);
    expect(filterProbeEvents(batched.events, "all", "office").map((e) => e.sequence)).toEqual([1]);
    expect(filterProbeEvents(batched.events, "warning", "jank").map((e) => e.sequence)).toEqual([
      3,
    ]);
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

    expect(
      selectThreadExcelUiState(useExcelSessionStore.getState().byThreadKey, ref),
    ).toMatchObject({
      activeTab: "sheet",
      addinUsed: false,
      zoomMode: "fit",
      showAllMacWindows: false,
    });

    store.setActiveTab(ref, "changes");
    store.setZoomMode(ref, "150");
    store.setShowAllMacWindows(ref, true);

    expect(
      selectThreadExcelUiState(useExcelSessionStore.getState().byThreadKey, ref),
    ).toMatchObject({
      activeTab: "changes",
      addinUsed: false,
      zoomMode: "150",
      showAllMacWindows: true,
    });

    store.setActiveTab(ref, "addin");
    expect(
      selectThreadExcelUiState(useExcelSessionStore.getState().byThreadKey, ref).addinUsed,
    ).toBe(true);

    store.resetThread(ref);
  });

  it("respects dismissedExcel and active Side Chat on automatic openExcel, and cleans Excel stores on removeThread", () => {
    const ref = scopeThreadRef(EnvironmentId.make("env-rp"), ThreadId.make("thread-rp"));
    const sideThreadId = ThreadId.make("thread-side");
    const rp = useRightPanelStore.getState();

    const isOpen = () => isRightPanelOpen(ref);

    rp.removeThread(ref);
    rp.openExcel(ref, true);
    expect(isOpen()).toBe(true);

    // User closes Excel tab -> dismissedExcel blocks automatic re-open
    const excelSurface = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      ref,
    ).surfaces.find((s) => s.kind === "excel");
    expect(excelSurface).toBeDefined();
    rp.closeSurface(ref, excelSurface!.id);
    expect(isOpen()).toBe(false);

    rp.openExcel(ref, true);
    expect(isOpen()).toBe(false);

    // Manual open clears dismissal
    rp.openExcel(ref, false);
    expect(isOpen()).toBe(true);

    // Automatic openExcel must not steal focus from an active Side Chat
    const ref2 = scopeThreadRef(EnvironmentId.make("env-rp"), ThreadId.make("thread-rp-2"));
    rp.removeThread(ref2);
    rp.openThread(ref2, sideThreadId);
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref2)?.kind,
    ).toBe("thread");
    rp.openExcel(ref2, true);
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref2)?.kind,
    ).toBe("thread");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref2).surfaces.some(
        (s) => s.kind === "excel",
      ),
    ).toBe(true);

    // removeThread cleans Excel session and studio stores
    useExcelSessionStore.getState().setActiveTab(ref, "addin");
    useExcelStudioStore.getState().activateProbe(ref);
    rp.removeThread(ref);
    expect(
      selectThreadExcelUiState(useExcelSessionStore.getState().byThreadKey, ref).activeTab,
    ).toBe("sheet");
    expect(
      useExcelStudioStore.getState().byThread[`${ref.environmentId}:${ref.threadId}`],
    ).toBeUndefined();

    rp.removeThread(ref2);
  });
});

describe("excelLiveLogic tiling, range references, diffs, and follow resolution", () => {
  it("clamps virtualized tile fetching cleanly at empty, remainder, and Excel max sheet edges", () => {
    // Empty sheet -> single tile within minimum bounds
    const emptyDims = computeSheetDimensions("", null);
    const emptyTiles = computeVisibleTiles(
      { scrollTop: 0, scrollLeft: 0, clientHeight: 360, clientWidth: 480 },
      { ...emptyDims, rowHeight: 24, colWidth: 96, rowHeaderWidth: 44, colHeaderHeight: 24 },
    );
    expect(emptyTiles).toEqual([
      {
        key: "0:0",
        tileRow: 0,
        tileCol: 0,
        row: 1,
        column: 1,
        rows: 40,
        columns: 16,
      },
    ]);

    // Remainder edges (135 rows x 38 cols): scrolling to bottom-right clamps final tile cleanly
    const edgeDims = computeSheetDimensions("A1:AF125", null);
    expect(edgeDims).toEqual({ totalRows: 135, totalCols: 38 });
    const edgeTiles = computeVisibleTiles(
      {
        scrollTop: 120 * 24,
        scrollLeft: 32 * 96,
        clientHeight: 300,
        clientWidth: 400,
      },
      { ...edgeDims, rowHeight: 24, colWidth: 96, rowHeaderWidth: 44, colHeaderHeight: 24 },
    );
    expect(edgeTiles).toEqual([
      {
        key: "1:1",
        tileRow: 1,
        tileCol: 1,
        row: 101,
        column: 31,
        rows: 35,
        columns: 8,
      },
    ]);

    // Excel maximum boundary: never overflows 1,048,576 x 16,384 or 200x60 per tile
    const maxTiles = computeVisibleTiles(
      {
        scrollTop: (MAX_SHEET_ROWS - 5) * 24,
        scrollLeft: (MAX_SHEET_COLS - 3) * 96,
        clientHeight: 300,
        clientWidth: 400,
      },
      {
        totalRows: MAX_SHEET_ROWS,
        totalCols: MAX_SHEET_COLS,
        rowHeight: 24,
        colWidth: 96,
        rowHeaderWidth: 44,
        colHeaderHeight: 24,
      },
      250,
      90,
    );
    expect(maxTiles.length).toBeGreaterThan(0);
    for (const tile of maxTiles) {
      expect(tile.rows).toBeGreaterThan(0);
      expect(tile.rows).toBeLessThanOrEqual(MAX_TILE_ROWS);
      expect(tile.columns).toBeGreaterThan(0);
      expect(tile.columns).toBeLessThanOrEqual(MAX_TILE_COLS);
      expect(tile.row + tile.rows - 1).toBeLessThanOrEqual(MAX_SHEET_ROWS);
      expect(tile.column + tile.columns - 1).toBeLessThanOrEqual(MAX_SHEET_COLS);
    }
  });

  it("looks up cells across tile coordinates and formats short composer references without pasting cell data", () => {
    const tile: ExcelLiveRange = {
      book: "Budget.xlsx",
      sheet: "Model",
      address: "A1:AD100",
      row: 1,
      column: 1,
      cells: [
        ["Header", "Value"],
        ["Revenue", "=B1*2"],
      ],
      values: [
        ["Header", "Value"],
        ["Revenue", 200],
      ],
      text: [
        ["Header", "Value"],
        ["Revenue", "$200"],
      ],
    };
    const tiles = new Map<string, ExcelLiveRange>([["0:0", tile]]);
    expect(lookupCellInTiles(tiles, 2, 2, TILE_ROWS, TILE_COLS)).toEqual({
      stored: "=B1*2",
      value: 200,
      text: "$200",
      loaded: true,
    });
    expect(lookupCellInTiles(tiles, 150, 2, TILE_ROWS, TILE_COLS).loaded).toBe(false);

    const box = parseA1Box("B2:D9")!;
    expect(formatComposerRangeRef("Budget.xlsx", "Model", box)).toBe("Model!B2:D9 in Budget.xlsx");
    expect(formatComposerRangeRef("Budget.xlsx", "Q4 Model", box)).toBe(
      "'Q4 Model'!B2:D9 in Budget.xlsx",
    );

    const ref = scopeThreadRef(EnvironmentId.make("env-ref"), ThreadId.make("thread-ref"));
    useComposerDraftStore.getState().setPrompt(ref, "Check the totals in");
    expect(insertExcelRangeReference(ref, "Model!B2:D9 in Budget.xlsx")).toBe(true);
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toBe(
      "Check the totals in Model!B2:D9 in Budget.xlsx",
    );
    // Duplicate insertion is ignored
    expect(insertExcelRangeReference(ref, "Model!B2:D9 in Budget.xlsx")).toBe(false);
  });

  it("diffs change blocks, extracts Not reverted notes, groups issues, and resolves follow/unfollow sheet selection", () => {
    const block: ExcelChangeBlock = {
      sheet: "Model",
      row: 2,
      column: 2,
      before: [
        ["=SUM(B1:B1)", 10],
        ["ok", 5],
      ],
      after: [
        [42, "#DIV/0!"],
        ["ok", 5],
      ],
      clipped: false,
    };
    expect(diffChangeBlock(block)).toEqual([
      {
        row: 2,
        column: 2,
        address: "B2",
        before: "=SUM(B1:B1)",
        after: "42",
        replacedFormula: true,
        isNewError: false,
      },
      {
        row: 2,
        column: 3,
        address: "C2",
        before: "10",
        after: "#DIV/0!",
        replacedFormula: false,
        isNewError: true,
      },
    ]);

    expect(
      extractNotRevertedNotes([
        "Formatted B2:C2",
        "Not reverted: chart SalesChart still exists.",
        "Not reverted: sheet Model was protected.",
      ]),
    ).toEqual([
      "Not reverted: chart SalesChart still exists.",
      "Not reverted: sheet Model was protected.",
    ]);

    const issues: ExcelIssue[] = [
      {
        kind: "volatile",
        severity: "low",
        sheet: "Model",
        address: "A1",
        detail: "NOW()",
        count: 1,
      },
      {
        kind: "error",
        severity: "high",
        sheet: "Model",
        address: "C2",
        detail: "#DIV/0!",
        count: 1,
      },
      {
        kind: "inconsistent-formula",
        severity: "medium",
        sheet: "Model",
        address: "D4",
        detail: "Differs from neighbors",
        count: 2,
      },
    ];
    const grouped = groupIssuesBySeverity(issues);
    expect(grouped.high.map((i) => i.address)).toEqual(["C2"]);
    expect(grouped.medium.map((i) => i.address)).toEqual(["D4"]);
    expect(grouped.low.map((i) => i.address)).toEqual(["A1"]);

    const books: ExcelLiveBook[] = [
      { name: "Budget.xlsx", path: "/tmp/Budget.xlsx", saved: true, readOnly: false },
      { name: "Forecast.xlsx", path: "/tmp/Forecast.xlsx", saved: false, readOnly: false },
    ];
    expect(resolveLiveBook(books, null, "Forecast.xlsx")?.name).toBe("Forecast.xlsx");
    expect(resolveLiveBook(books, "Budget.xlsx", "Forecast.xlsx")?.name).toBe("Budget.xlsx");
    expect(resolveLiveBook(books, "Closed.xlsx", "Forecast.xlsx")?.name).toBe("Forecast.xlsx");

    const sheets: ExcelLiveSheet[] = [
      { name: "Summary", used: "A1:D10", visible: true, protected: false },
      { name: "Model", used: "A1:F40", visible: true, protected: false },
    ];
    expect(resolveActiveSheet(sheets, "Summary", "Model", true)?.name).toBe("Model");
    expect(resolveActiveSheet(sheets, "Summary", "Model", false)?.name).toBe("Summary");
  });
});
