import { describe, expect, it } from "vite-plus/test";
import {
  distribution,
  EventRing,
  MAX_PROBE_EVENTS,
  ProbeCollector,
  SortedSamples,
  summarize,
  type StoredProbeEvent,
} from "./ExcelProbeStore.ts";

const T0 = 1_765_000_000_000;
const mark = (index: number): StoredProbeEvent => ({
  client: "page",
  kind: "mark",
  start: T0 + index,
  name: `m${index}`,
});
// A repeatable source of varied events, so a failure can be reproduced.
function generator(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
  const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(next() * values.length)]!;
  return (index: number): StoredProbeEvent => {
    const kind = pick([
      "run",
      "sync",
      "sync",
      "fetch",
      "xhr",
      "resource",
      "jank",
      "measure",
      "measure",
      "console",
      "error",
      "mark",
    ] as const);
    const start = T0 + index * 10;
    const event: {
      -readonly [K in keyof StoredProbeEvent]: StoredProbeEvent[K];
    } = { client: "page", kind, start };
    // Many equal durations, so removal must take out exactly one of several equal samples.
    if (kind !== "mark" && kind !== "console" && kind !== "error")
      event.end = start + Math.floor(next() * 8) * 12.5;
    if (kind === "sync" || kind === "fetch" || kind === "xhr") event.ok = next() > 0.2;
    if (kind === "resource") event.bytes = Math.floor(next() * 5000);
    if (kind === "measure") event.name = `step-${Math.floor(next() * 140)}`;
    if (kind === "console") event.level = pick(["info", "warning", "error"] as const);
    return event;
  };
}

describe("probe event storage", () => {
  it("summarizes values by nearest rank and ignores values that are not numbers", () => {
    expect(distribution([])).toEqual({
      count: 0,
      total: 0,
      min: 0,
      p50: 0,
      p95: 0,
      p99: 0,
      max: 0,
      mean: 0,
    });
    expect(distribution([5, Number.NaN, 1, Infinity, 3, 2, 4])).toEqual({
      count: 5,
      total: 15,
      min: 1,
      p50: 3,
      p95: 5,
      p99: 5,
      max: 5,
      mean: 3,
    });
    // Percentiles are observed values, never interpolated ones.
    expect(distribution([10, 20])).toMatchObject({ p50: 10, p95: 20, p99: 20 });
    expect(distribution(Array.from({ length: 100 }, (_, i) => i + 1))).toMatchObject({
      p50: 50,
      p95: 95,
      p99: 99,
    });
  });

  it("keeps samples sorted through inserts and removals of equal values", () => {
    const samples = new SortedSamples(2);
    const kept: number[] = [];
    const values = [40, 10, 30, 10, 20, 10, 50, 30, 0.5, 1e6];
    for (const value of values) {
      samples.insert(value);
      kept.push(value);
      expect(samples.distribution()).toEqual(distribution(kept));
    }
    samples.insert(Number.NaN);
    for (const value of [10, 30, 1e6, 10]) {
      expect(samples.remove(value)).toBe(true);
      kept.splice(kept.indexOf(value), 1);
      expect(samples.distribution()).toEqual(distribution(kept));
    }
    expect(samples.remove(999)).toBe(false);
    expect(samples.distribution()).toEqual(distribution(kept));
    samples.clear();
    expect(samples.distribution().count).toBe(0);
  });

  it("numbers events once, evicts the oldest, and reads forward from any cursor", () => {
    const ring = new EventRing(5);
    expect(ring.read(0, 10)).toEqual({ events: [], cursor: 0 });
    expect(ring.push(mark(1), T0)).toBeUndefined();
    for (let index = 2; index <= 5; index++) ring.push(mark(index), T0 + index);
    expect(ring.read(0, 3)).toMatchObject({
      events: [{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }],
      cursor: 3,
    });
    // The sixth event displaces the first, and is handed back for accounting.
    expect(ring.push(mark(6), T0 + 6)).toMatchObject({ name: "m1" });
    ring.push(mark(7), T0 + 7);
    expect(ring).toMatchObject({ size: 5, firstSequence: 3, lastSequence: 7 });
    // A reader that fell behind resumes at the oldest event still held.
    expect(ring.read(0, 10).events.map((event) => event.name)).toEqual([
      "m3",
      "m4",
      "m5",
      "m6",
      "m7",
    ]);
    expect(ring.read(5, 10)).toMatchObject({
      events: [
        { sequence: 6, name: "m6" },
        { sequence: 7, name: "m7" },
      ],
      cursor: 7,
    });
    expect(ring.read(7, 10)).toEqual({ events: [], cursor: 7 });
    // A cursor from the future is brought back to what exists.
    expect(ring.read(99, 10)).toEqual({ events: [], cursor: 7 });
    expect(ring.all().map((event) => event.sequence)).toEqual([3, 4, 5, 6, 7]);
    // Clearing empties the buffer but never reuses a sequence, so cursors stay valid.
    ring.clear();
    expect(ring.read(4, 10)).toEqual({ events: [], cursor: 7 });
    ring.push(mark(8), T0 + 8);
    expect(ring.read(7, 10)).toMatchObject({ events: [{ sequence: 8, name: "m8" }], cursor: 8 });
    expect(ring.all()).toHaveLength(1);
  });

  it("bounds a filtered read's scan and lets the reader continue from its cursor", () => {
    const ring = new EventRing();
    for (let index = 1; index <= 12_000; index++) ring.push(mark(index), T0 + index);
    ring.push({ client: "page", kind: "error", start: T0 + 12_001, name: "boom" }, T0 + 12_001);
    const first = ring.read(0, 100, ["error"]);
    expect(first).toEqual({ events: [], cursor: 5000 });
    const second = ring.read(first.cursor, 100, ["error"]);
    expect(second).toEqual({ events: [], cursor: 10_000 });
    expect(ring.read(second.cursor, 100, ["error"])).toMatchObject({
      events: [{ sequence: 12_001, name: "boom" }],
      cursor: 12_001,
    });
    // An unfiltered read is limited by its limit alone.
    expect(ring.read(0, 500)).toMatchObject({ cursor: 500 });
    expect(ring.read(0, 500).events).toHaveLength(500);
  });

  it("finds events by start time even when they were reported late or out of order", () => {
    const ring = new EventRing(1000);
    // A long sync is reported when it ends, after shorter events that started later.
    ring.push({ client: "page", kind: "mark", start: T0 + 100 }, T0 + 110);
    ring.push({ client: "page", kind: "mark", start: T0 + 400 }, T0 + 410);
    ring.push({ client: "page", kind: "sync", start: T0 + 50, end: T0 + 900 }, T0 + 910);
    // A page whose clock runs ahead stamps an event later than its receipt.
    ring.push({ client: "page", kind: "mark", start: T0 + 2000 }, T0 + 920);
    for (let index = 0; index < 200; index++)
      ring.push({ client: "page", kind: "mark", start: T0 + 3000 + index }, T0 + 3000 + index);
    const starts = (from: number, to: number) =>
      ring.events(T0 + from, T0 + to).map((event) => event.start - T0);
    expect(starts(0, 500)).toEqual([100, 400, 50]);
    expect(starts(40, 60)).toEqual([50]);
    expect(starts(1500, 2500)).toEqual([2000]);
    expect(starts(3190, 9999)).toEqual(Array.from({ length: 10 }, (_, i) => 3190 + i));
    expect(starts(5000, 6000)).toEqual([]);
    expect(ring.events(T0 + 40, T0 + 60)[0]).toMatchObject({ sequence: 3, kind: "sync" });
  });

  it("keeps a running summary equal to a full recount as events arrive and are evicted", () => {
    for (const seed of [1, 7, 20_261_210]) {
      const next = generator(seed);
      const collector = new ProbeCollector(T0, 60);
      for (let index = 0; index < 1500; index++) {
        collector.push(next(index), T0 + index * 10);
        if (index % 37 === 0 || index > 1480)
          expect(collector.summary(), `seed ${seed}, event ${index}`).toEqual(
            summarize(collector.ring.all()),
          );
      }
      expect(collector.dropped).toBe(1440);
      expect(collector.ring.size).toBe(60);
      const version = collector.version;
      collector.reset();
      expect(collector.version).toBeGreaterThan(version);
      expect(collector.dropped).toBe(0);
      expect(collector.summary()).toEqual(summarize([]));
      // Collection continues after a reset with later sequences.
      collector.push(next(0), T0);
      expect(collector.ring.lastSequence).toBe(1501);
      expect(collector.summary()).toEqual(summarize(collector.ring.all()));
    }
  });

  it("lists the first hundred measure names in order of first appearance", () => {
    const collector = new ProbeCollector(T0);
    for (let index = 0; index < 130; index++)
      collector.push(
        {
          client: "page",
          kind: "measure",
          start: T0 + index,
          end: T0 + index + 5,
          name: `m${index}`,
        },
        T0 + index,
      );
    collector.push(
      { client: "page", kind: "measure", start: T0 + 200, end: T0 + 215, name: "m3" },
      T0 + 200,
    );
    const summary = collector.summary();
    expect(summary).toEqual(summarize(collector.ring.all()));
    expect(summary.measures).toHaveLength(100);
    expect(summary.measures[3]).toMatchObject({ name: "m3", count: 2, min: 5, max: 15 });
    expect(summary.measures.at(-1)?.name).toBe("m99");
    expect(MAX_PROBE_EVENTS).toBe(20_000);
  });
});
