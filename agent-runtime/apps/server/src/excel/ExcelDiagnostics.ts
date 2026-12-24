// Office.js usage review over probe events: round trips that batching would remove, slow
// or failed syncs, and how well the add-in batches overall. Pure; callers choose the events.
import type {
  ProbeDiagnostics,
  ProbeEvent,
  ProbeFinding,
} from "@t3tools/contracts/excel";
import { duration } from "./ExcelProbeStore.ts";

const LOOP_SITE_SYNCS = 5;
const LOOP_ANONYMOUS_SYNCS = 8;
const LOOP_ANONYMOUS_GAP_MS = 50;
const LOOP_ERROR_SYNCS = 20;
const SLOW_SYNC_MS = 500;
const VERY_SLOW_SYNC_MS = 2000;
const UNBATCHED_RUNS = 3;
const UNBATCHED_GAP_MS = 100;
const UNBATCHED_MAX_SYNCS = 2;
const PER_CELL_CALLS = 50;
const MIN_ROUND_TRIPS = 3;
const PER_CELL_METHOD = /^(?:getCell|getRange|getRangeByIndexes)$/i;

const HINTS = {
  loop: "Queue every load or write for the loop first, then call context.sync() once after it. For read-modify-write, sync once to read all values and once more to write them.",
  empty:
    "Nothing was queued when this context.sync() ran. Remove it, or move it after the load and set calls it is meant to send.",
  slow: "Load only the properties you need, read or write large ranges as whole arrays in chunks, and suspend calculation during large writes with context.application.suspendApiCalculationUntilNextSync().",
  unbatched:
    "Combine these back-to-back Excel.run calls into one batch so their work shares round trips.",
  perCell:
    "Address the whole block once and use its values or formulas array instead of calling getCell or getRange per cell.",
  loadAll:
    "Name the properties to load, such as range.load('values,address'). An empty load() makes Excel serialize every scalar property.",
} as const;
// The most common Office.js failures and what resolves them.
const FAILURE_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /ItemNotFound/i,
    "The named sheet, table or item does not exist. Check its name, or use the matching getItemOrNullObject method and test isNullObject after sync.",
  ],
  [
    /PropertyNotLoaded/i,
    "Read a property only after loading it: call load() with its name and await context.sync() first.",
  ],
  [
    /InvalidArgument|InvalidReference/i,
    "An argument was rejected. Check range addresses and that value arrays match the range's row and column counts.",
  ],
  [
    /InvalidSelection|InvalidOperationInCellEditMode/i,
    "Excel cannot run this while a cell is being edited or with the current selection. Leave edit mode, or retry after the user finishes.",
  ],
  [
    /InvalidObjectPath|InvalidRequestContext/i,
    "An API object was used outside the Excel.run that created it. Recreate it in this batch or track it with context.trackedObjects.add.",
  ],
  [
    /RequestPayloadSizeLimitExceeded|ResponsePayloadSizeLimitExceeded/i,
    "The batch was too large. Split the range into smaller blocks and sync between them.",
  ],
  [
    /AccessDenied|Unauthenticated/i,
    "The workbook refused the operation. Check sheet protection, read-only mode and the add-in's manifest permissions.",
  ],
  [
    /ApiNotFound|NotImplemented/i,
    "This Excel build does not support the API. Guard it with Office.context.requirements.isSetSupported.",
  ],
];
const failureHint = (code: string) =>
  FAILURE_HINTS.find(([pattern]) => pattern.test(code))?.[1] ??
  "The batch stops at the first failing action. The statement and location above name it; nothing after it in the same sync was applied.";

const round = (value: number) => Math.round(value * 10) / 10;
const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : 0;
};
const severityRank = { error: 0, warning: 1, info: 2 } as const;
type Draft = { -readonly [K in keyof ProbeFinding]: ProbeFinding[K] };

class Findings {
  private readonly drafts = new Map<string, Draft>();
  // Syncs a fix would remove, with the time each took.
  readonly wasted = new Map<number, number>();
  add(
    key: string,
    events: ReadonlyArray<ProbeEvent>,
    make: () => Omit<Draft, "count" | "totalMs" | "firstSequence" | "lastSequence">,
    count = events.length,
  ) {
    if (!events.length) return;
    const sequences = events.map((event) => event.sequence);
    const total = events.reduce((sum, event) => sum + duration(event), 0);
    const first = Math.min(...sequences),
      last = Math.max(...sequences);
    const existing = this.drafts.get(key);
    if (!existing) {
      this.drafts.set(key, {
        ...make(),
        count,
        totalMs: total,
        firstSequence: first,
        lastSequence: last,
      });
      return;
    }
    const next = make();
    existing.count += count;
    existing.totalMs += total;
    existing.firstSequence = Math.min(existing.firstSequence, first);
    existing.lastSequence = Math.max(existing.lastSequence, last);
    if (severityRank[next.severity] < severityRank[existing.severity]) {
      existing.severity = next.severity;
      existing.detail = next.detail;
    }
  }
  // All but the longest event of a group could share one round trip.
  waste(events: ReadonlyArray<ProbeEvent>, keep: number) {
    const longestFirst = events.toSorted((a, b) => duration(b) - duration(a));
    for (const event of longestFirst.slice(keep)) this.wasted.set(event.sequence, duration(event));
  }
  list(): ProbeFinding[] {
    return [...this.drafts.values()]
      .toSorted(
        (a, b) =>
          severityRank[a.severity] - severityRank[b.severity] ||
          b.totalMs - a.totalMs ||
          a.firstSequence - b.firstSequence,
      )
      .slice(0, 100)
      .map((draft) => ({ ...draft, totalMs: round(draft.totalMs) }));
  }
}

const grade = (score: number) => (score >= 90 ? "A" : score >= 75 ? "B" : score >= 50 ? "C" : "D");
const where = (site: string | undefined) => (site ? ` at ${site}` : "");

export function diagnose(events: ReadonlyArray<ProbeEvent>): ProbeDiagnostics {
  const syncs = events.filter((event) => event.kind === "sync");
  const runs = events.filter((event) => event.kind === "run");
  const findings = new Findings();

  // sync-in-loop: one call site, or an anonymous tight series, syncing repeatedly in a run.
  const byRun = new Map<string, ProbeEvent[]>();
  for (const sync of syncs) {
    if (sync.run === undefined) continue;
    const key = `${sync.client}\0${sync.run}`;
    const group = byRun.get(key);
    if (group) group.push(sync);
    else byRun.set(key, [sync]);
  }
  for (const group of byRun.values()) {
    const run = group[0]!.run!;
    const bySite = new Map<string, ProbeEvent[]>();
    const anonymous: ProbeEvent[] = [];
    for (const sync of group) {
      if (!sync.site) anonymous.push(sync);
      else {
        const list = bySite.get(sync.site);
        if (list) list.push(sync);
        else bySite.set(sync.site, [sync]);
      }
    }
    for (const [site, list] of bySite) {
      if (list.length < LOOP_SITE_SYNCS) continue;
      findings.add(`sync-in-loop\0${site}`, list, () => ({
        rule: "sync-in-loop",
        severity: list.length >= LOOP_ERROR_SYNCS ? "error" : "warning",
        title: "context.sync() runs inside a loop",
        detail: `${site} called context.sync() ${list.length} times in one Excel.run (run ${run}).`,
        site,
        hint: HINTS.loop,
      }));
      findings.waste(list, 1);
    }
    if (anonymous.length >= LOOP_ANONYMOUS_SYNCS) {
      const ordered = anonymous.toSorted((a, b) => a.start - b.start);
      const gaps = ordered
        .slice(1)
        .map((sync, index) =>
          Math.max(0, sync.start - (ordered[index]!.end ?? ordered[index]!.start)),
        );
      if (median(gaps) < LOOP_ANONYMOUS_GAP_MS) {
        findings.add("sync-in-loop\0", ordered, () => ({
          rule: "sync-in-loop",
          severity: ordered.length >= LOOP_ERROR_SYNCS ? "error" : "warning",
          title: "context.sync() runs inside a loop",
          detail: `One Excel.run (run ${run}) called context.sync() ${ordered.length} times back to back. Call sites were not captured.`,
          hint: HINTS.loop,
        }));
        findings.waste(ordered, 1);
      }
    }
  }

  for (const sync of syncs) {
    const time = duration(sync);
    // empty-sync: nothing queued, from the add-in's own code rather than Excel.run's
    // closing sync.
    if (sync.actions?.total === 0 && sync.site) {
      findings.add(`empty-sync\0${sync.site}`, [sync], () => ({
        rule: "empty-sync",
        severity: "info",
        title: "context.sync() with nothing queued",
        detail: `${sync.site} called context.sync() with no pending load or write.`,
        site: sync.site!,
        hint: HINTS.empty,
      }));
      findings.waste([sync], 0);
    }
    if (time >= SLOW_SYNC_MS)
      findings.add(`slow-sync\0${sync.site ?? ""}`, [sync], () => ({
        rule: "slow-sync",
        severity: time >= VERY_SLOW_SYNC_MS ? "error" : "warning",
        title: "Slow context.sync()",
        detail: `A sync${where(sync.site)} took ${Math.round(time)} ms${sync.actions ? ` for ${sync.actions.total} queued actions` : sync.count ? ` for ${sync.count} queued actions` : ""}.`,
        ...(sync.site ? { site: sync.site } : {}),
        hint: HINTS.slow,
      }));
    const perCell = (sync.actions?.top ?? [])
      .filter((entry) => PER_CELL_METHOD.test(entry.name))
      .reduce((sum, entry) => sum + entry.count, 0);
    if (perCell >= PER_CELL_CALLS)
      findings.add(`per-cell-access\0${sync.site ?? ""}`, [sync], () => ({
        rule: "per-cell-access",
        severity: "warning",
        title: "Cells addressed one at a time",
        detail: `One sync${where(sync.site)} carried ${perCell} getCell/getRange calls.`,
        ...(sync.site ? { site: sync.site } : {}),
        hint: HINTS.perCell,
      }));
    const loadAll = sync.actions?.loadAll ?? 0;
    if (loadAll > 0)
      findings.add(
        `load-all\0${sync.site ?? ""}`,
        [sync],
        () => ({
          rule: "load-all",
          severity: "info",
          title: "load() without property names",
          detail: `A sync${where(sync.site)} loaded every scalar property of ${loadAll} object${loadAll === 1 ? "" : "s"}.`,
          ...(sync.site ? { site: sync.site } : {}),
          hint: HINTS.loadAll,
        }),
        loadAll,
      );
    if (sync.ok === false) {
      const code = sync.debug?.code || sync.detail || "Error";
      const parts = [
        sync.debug?.message,
        sync.debug?.location ? `Location: ${sync.debug.location}.` : "",
        sync.debug?.statement ? `Statement: ${sync.debug.statement}` : "",
        sync.debug?.innerCode ? `Inner error: ${sync.debug.innerCode}.` : "",
      ].filter(Boolean);
      findings.add(`failed-sync\0${sync.site ?? ""}\0${code}`, [sync], () => ({
        rule: "failed-sync",
        severity: "error",
        title: `context.sync() failed: ${code}`.slice(0, 500),
        detail: (parts.join(" ") || `A sync${where(sync.site)} was rejected with ${code}.`).slice(
          0,
          2000,
        ),
        ...(sync.site ? { site: sync.site } : {}),
        hint: failureHint(code),
      }));
    }
  }

  // unbatched-runs: small batches started back to back that could have been one.
  const byClient = new Map<string, ProbeEvent[]>();
  for (const run of runs) {
    const list = byClient.get(run.client);
    if (list) list.push(run);
    else byClient.set(run.client, [run]);
  }
  for (const list of byClient.values()) {
    const ordered = list.toSorted((a, b) => a.start - b.start);
    const flush = (series: ProbeEvent[]) => {
      if (series.length < UNBATCHED_RUNS) return;
      const ids = new Set(series.map((run) => run.run));
      const inside = syncs.filter(
        (sync) => sync.client === series[0]!.client && sync.run !== undefined && ids.has(sync.run),
      );
      findings.add(`unbatched-runs\0${series[0]!.client}`, series, () => ({
        rule: "unbatched-runs",
        severity: "warning",
        title: "Back-to-back Excel.run calls",
        detail: `${series.length} Excel.run calls started within ${UNBATCHED_GAP_MS} ms of each other, each with at most ${UNBATCHED_MAX_SYNCS} syncs.`,
        hint: HINTS.unbatched,
      }));
      findings.waste(
        inside,
        Math.max(1, ...series.map((run) => Math.min(run.count ?? 1, UNBATCHED_MAX_SYNCS))),
      );
    };
    let series: ProbeEvent[] = [];
    for (const run of ordered) {
      const previous = series.at(-1);
      const small = (run.count ?? 0) <= UNBATCHED_MAX_SYNCS;
      const adjacent =
        previous !== undefined &&
        run.start - (previous.end ?? previous.start) < UNBATCHED_GAP_MS &&
        run.start >= previous.start;
      if (small && (adjacent || !series.length)) series.push(run);
      else {
        flush(series);
        series = small ? [run] : [];
      }
    }
    flush(series);
  }

  const list = findings.list();
  const roundTrips = syncs.length;
  const wasted = Math.min(findings.wasted.size, Math.max(0, roundTrips - 1));
  const counted = syncs.flatMap((sync) => sync.actions?.total ?? sync.count ?? []);
  let score: number | null = null;
  if (roundTrips >= MIN_ROUND_TRIPS) {
    const rules = (rule: string) => list.filter((finding) => finding.rule === rule).length;
    const penalty =
      Math.min(20, 10 * rules("per-cell-access")) + Math.min(10, 5 * rules("load-all"));
    score = Math.max(
      0,
      Math.min(100, Math.round((100 * (roundTrips - wasted)) / roundTrips) - penalty),
    );
  }
  return {
    score,
    grade: score === null ? null : grade(score),
    roundTrips,
    wastedRoundTrips: wasted,
    actionsPerSync: counted.length
      ? round(counted.reduce((sum, value) => sum + value, 0) / counted.length)
      : null,
    estimatedSavingsMs: round([...findings.wasted.values()].reduce((sum, value) => sum + value, 0)),
    findings: list,
  };
}
