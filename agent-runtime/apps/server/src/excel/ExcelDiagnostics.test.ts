import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  ProbeDiagnostics,
  type ProbeActionSummary,
  type ProbeEvent,
} from "@t3tools/contracts/excel";
import { diagnose } from "./ExcelDiagnostics.ts";

const isDiagnostics = Schema.is(ProbeDiagnostics);
const T0 = 1_765_000_000_000;
const SITE = "fill@https://localhost:3000/taskpane.js:40:9";
const actions = (total: number, extra: Partial<ProbeActionSummary> = {}): ProbeActionSummary => ({
  total,
  reads: 0,
  writes: total,
  methods: 0,
  loadAll: 0,
  top: [],
  ...extra,
});
// Builds events with sequences in the order given.
function events(list: ReadonlyArray<Partial<ProbeEvent> & Pick<ProbeEvent, "kind" | "start">>) {
  return list.map((event, index): ProbeEvent => ({
    client: "page",
    sequence: index + 1,
    ...event,
  }));
}
const sync = (
  start: number,
  ms: number,
  extra: Partial<ProbeEvent> = {},
): Partial<ProbeEvent> & Pick<ProbeEvent, "kind" | "start"> => ({
  kind: "sync",
  start: T0 + start,
  end: T0 + start + ms,
  ok: true,
  ...extra,
});
const rules = (result: ProbeDiagnostics) => result.findings.map((finding) => finding.rule);

describe("Office.js usage review", () => {
  it("says nothing, and gives no score, for too little or well-batched work", () => {
    expect(diagnose([])).toEqual({
      score: null,
      grade: null,
      roundTrips: 0,
      wastedRoundTrips: 0,
      actionsPerSync: null,
      estimatedSavingsMs: 0,
      findings: [],
    });
    const two = diagnose(events([sync(0, 40, { run: 1 }), sync(100, 40, { run: 2 })]));
    expect(two).toMatchObject({ score: null, grade: null, roundTrips: 2, findings: [] });
    // One run that reads, then writes, then reads back: three round trips, none avoidable.
    const batched = diagnose(
      events([
        { kind: "run", start: T0, end: T0 + 400, run: 1, count: 3 },
        sync(10, 80, { run: 1, site: "load@app.js:1:1", actions: actions(40) }),
        sync(120, 90, { run: 1, site: "save@app.js:9:1", actions: actions(60) }),
        sync(230, 30, { run: 1, count: 20 }),
      ]),
    );
    expect(batched).toMatchObject({
      score: 100,
      grade: "A",
      roundTrips: 3,
      wastedRoundTrips: 0,
      actionsPerSync: 40,
      estimatedSavingsMs: 0,
      findings: [],
    });
    expect(isDiagnostics(batched)).toBe(true);
  });

  it("finds context.sync() called from one place over and over in a run", () => {
    const looped = events([
      ...Array.from({ length: 6 }, (_, i) => sync(i * 50, 20 + i, { run: 4, site: SITE })),
      // Four from another place in the same run are ordinary.
      ...Array.from({ length: 4 }, (_, i) =>
        sync(400 + i * 50, 10, { run: 4, site: "b@x.js:2:2" }),
      ),
      // The same place in another run counts separately, and stays under the limit.
      ...Array.from({ length: 4 }, (_, i) => sync(700 + i * 50, 10, { run: 5, site: SITE })),
    ]);
    const result = diagnose(looped);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      rule: "sync-in-loop",
      severity: "warning",
      site: SITE,
      count: 6,
      firstSequence: 1,
      lastSequence: 6,
      totalMs: 135,
    });
    expect(result.findings[0]!.detail).toContain("6 times in one Excel.run (run 4)");
    expect(result.findings[0]!.hint).toContain("context.sync() once");
    // All but the slowest of the six could have shared its round trip.
    expect(result).toMatchObject({
      roundTrips: 14,
      wastedRoundTrips: 5,
      estimatedSavingsMs: 110,
      score: 64,
      grade: "C",
    });
    // Twenty or more is an error, not a warning.
    const heavy = diagnose(
      events(Array.from({ length: 25 }, (_, i) => sync(i * 30, 10, { run: 1, site: SITE }))),
    );
    expect(heavy.findings[0]).toMatchObject({ rule: "sync-in-loop", severity: "error", count: 25 });
    expect(heavy).toMatchObject({ wastedRoundTrips: 24, score: 4, grade: "D" });
  });

  it("recognizes a loop without call sites only when the syncs run back to back", () => {
    const tight = diagnose(
      events(Array.from({ length: 8 }, (_, i) => sync(i * 30, 20, { run: 2 }))),
    );
    expect(tight.findings).toMatchObject([{ rule: "sync-in-loop", severity: "warning", count: 8 }]);
    expect(tight.findings[0]).not.toHaveProperty("site");
    expect(tight.findings[0]!.detail).toContain("Call sites were not captured");
    // The same eight spread out, as steps of a long workflow, are not a loop.
    const spread = diagnose(
      events(Array.from({ length: 8 }, (_, i) => sync(i * 400, 20, { run: 2 }))),
    );
    expect(spread.findings).toEqual([]);
    // Syncs outside any Excel.run are never grouped.
    expect(
      diagnose(events(Array.from({ length: 12 }, (_, i) => sync(i * 30, 20)))).findings,
    ).toEqual([]);
  });

  it("reports empty, slow, per-cell and load-everything syncs with where they were called", () => {
    const result = diagnose(
      events([
        sync(0, 15, { run: 1, site: "a@app.js:5:3", actions: actions(0) }),
        // Excel.run's own closing sync has no call site and is not the add-in's doing.
        sync(20, 15, { run: 1, actions: actions(0) }),
        sync(100, 650, { run: 2, site: "b@app.js:20:3", actions: actions(900) }),
        sync(800, 2400, { run: 3, count: 12 }),
        sync(3300, 80, {
          run: 4,
          site: "c@app.js:30:3",
          actions: actions(130, {
            methods: 128,
            top: [
              { name: "Worksheet.getCell", count: 0 },
              { name: "getCell", count: 40 },
              { name: "getRange", count: 25 },
              { name: "load", count: 60 },
            ],
          }),
        }),
        sync(3500, 60, {
          run: 5,
          site: "d@app.js:44:3",
          actions: actions(4, { reads: 4, writes: 0, loadAll: 3 }),
        }),
      ]),
    );
    expect(
      result.findings.map((finding) => [finding.rule, finding.severity, finding.site]),
    ).toEqual([
      ["slow-sync", "error", undefined],
      ["slow-sync", "warning", "b@app.js:20:3"],
      ["per-cell-access", "warning", "c@app.js:30:3"],
      ["load-all", "info", "d@app.js:44:3"],
      ["empty-sync", "info", "a@app.js:5:3"],
    ]);
    const byRule = Object.fromEntries(result.findings.map((finding) => [finding.rule, finding]));
    expect(result.findings[0]!.detail).toBe("A sync took 2400 ms for 12 queued actions.");
    expect(result.findings[1]!.detail).toBe(
      "A sync at b@app.js:20:3 took 650 ms for 900 queued actions.",
    );
    expect(byRule["per-cell-access"]!.detail).toContain("65 getCell/getRange calls");
    expect(byRule["load-all"]).toMatchObject({ count: 3 });
    expect(byRule["load-all"]!.detail).toContain("every scalar property of 3 objects");
    // The empty sync is a round trip that need not exist; the rest cost a score penalty.
    expect(result).toMatchObject({
      roundTrips: 6,
      wastedRoundTrips: 1,
      estimatedSavingsMs: 15,
      score: 68,
      grade: "C",
    });
    expect(isDiagnostics(result)).toBe(true);
  });

  it("explains a failed sync from Office's own error details", () => {
    const result = diagnose(
      events([
        sync(0, 30, {
          ok: false,
          run: 1,
          site: "open@app.js:12:5",
          debug: {
            code: "ItemNotFound",
            message: "The requested resource doesn't exist.",
            location: "Workbook.worksheets.getItem",
            statement: 'var sheet = context.workbook.worksheets.getItem("Missing");',
            innerCode: "GeneralException",
          },
        }),
        sync(40, 30, {
          ok: false,
          run: 1,
          site: "open@app.js:12:5",
          debug: { code: "ItemNotFound", message: "Again." },
        }),
        sync(80, 30, { ok: false, run: 2, detail: "RichApi.Error" }),
        sync(120, 30, { ok: false, run: 3, debug: { code: "ApiNotFound", message: "" } }),
      ]),
    );
    expect(rules(result)).toEqual(["failed-sync", "failed-sync", "failed-sync"]);
    const [itemNotFound, generic, apiNotFound] = result.findings;
    expect(itemNotFound).toMatchObject({
      severity: "error",
      title: "context.sync() failed: ItemNotFound",
      site: "open@app.js:12:5",
      count: 2,
      firstSequence: 1,
      lastSequence: 2,
    });
    expect(itemNotFound!.detail).toBe(
      'The requested resource doesn\'t exist. Location: Workbook.worksheets.getItem. Statement: var sheet = context.workbook.worksheets.getItem("Missing"); Inner error: GeneralException.',
    );
    expect(itemNotFound!.hint).toContain("getItemOrNullObject");
    expect(generic).toMatchObject({ title: "context.sync() failed: RichApi.Error" });
    expect(generic!.detail).toBe("A sync was rejected with RichApi.Error.");
    expect(generic!.hint).toContain("first failing action");
    expect(apiNotFound!.hint).toContain("isSetSupported");
    // A failure is not an avoidable round trip.
    expect(result.wastedRoundTrips).toBe(0);
  });

  it("finds small Excel.run calls made back to back that could be one batch", () => {
    const run = (id: number, start: number, count = 1) =>
      ({ kind: "run", start: T0 + start, end: T0 + start + 40, run: id, count }) as const;
    const result = diagnose(
      events([
        run(1, 0),
        sync(5, 30, { run: 1 }),
        run(2, 60),
        sync(65, 30, { run: 2 }),
        run(3, 120, 2),
        sync(125, 10, { run: 3 }),
        sync(140, 12, { run: 3 }),
        // A pause, then a large run: neither joins the series.
        run(4, 1000, 6),
        sync(1010, 20, { run: 4 }),
        // Two more small ones are too few to report.
        run(5, 2000),
        run(6, 2050),
        // Another page's runs are its own.
        { ...run(1, 10), client: "other" },
      ]),
    );
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      rule: "unbatched-runs",
      severity: "warning",
      count: 3,
      firstSequence: 1,
      lastSequence: 5,
    });
    expect(result.findings[0]!.detail).toContain("3 Excel.run calls started within 100 ms");
    // One batch would still need the two round trips its largest run made.
    expect(result).toMatchObject({ roundTrips: 5, wastedRoundTrips: 2, estimatedSavingsMs: 22 });
  });

  it("orders findings by severity then cost, and never claims every round trip was wasted", () => {
    const result = diagnose(
      events([
        ...Array.from({ length: 5 }, (_, i) =>
          sync(i * 40, 10, { run: 1, site: SITE, actions: actions(0) }),
        ),
        sync(400, 700, { run: 2, site: "slow@app.js:1:1" }),
        sync(1200, 20, {
          ok: false,
          run: 3,
          debug: { code: "AccessDenied", message: "Protected." },
        }),
      ]),
    );
    expect(rules(result)).toEqual(["failed-sync", "slow-sync", "sync-in-loop", "empty-sync"]);
    // Five empty syncs in a loop are five wasted round trips, counted once each.
    expect(result).toMatchObject({ roundTrips: 7, wastedRoundTrips: 5 });
    const only = diagnose(
      events(
        Array.from({ length: 5 }, (_, i) =>
          sync(i * 40, 10, { run: 1, site: SITE, actions: actions(0) }),
        ),
      ),
    );
    expect(only).toMatchObject({ roundTrips: 5, wastedRoundTrips: 4, score: 20, grade: "D" });
  });
});
