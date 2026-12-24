// Bounded per-thread storage for add-in probe events. Appends, cursor reads, time-window
// reads and the running summary avoid rescanning the buffer: a page can report thousands
// of events per second while several panels poll.
import type {
  Distribution,
  NamedDistribution,
  ProbeEvent,
  ProbeEventKind,
  ProbeSummary,
} from "@t3tools/contracts/excel";

export const RING_BUFFER_CAPACITY = 4_096;
export const MAX_PROBE_EVENTS = 20_000;
// A filtered read stops here and returns its cursor, so a rare kind cannot scan the buffer.
const MAX_SCAN = 5_000;
const MAX_MEASURES = 100;

export type StoredProbeEvent = Omit<ProbeEvent, "sequence">;

// Fixed-size circular buffer: overwriting the oldest slot never shifts or reallocates.
export class RingBuffer<T> {
  private readonly slots: Array<T | undefined>;
  private head = 0;
  private count = 0;
  readonly capacity: number;

  constructor(capacity: number = RING_BUFFER_CAPACITY) {
    this.capacity = capacity;
    this.slots = Array.from<T | undefined>({ length: capacity });
  }

  get size(): number {
    return this.count;
  }

  // Returns true when the oldest item was overwritten.
  push(item: T): boolean {
    if (this.count < this.capacity) {
      this.slots[(this.head + this.count) % this.capacity] = item;
      this.count += 1;
      return false;
    }
    this.slots[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
    return true;
  }

  // The item `index` places after the oldest one.
  at(index: number): T | undefined {
    return index >= 0 && index < this.count
      ? this.slots[(this.head + index) % this.capacity]
      : undefined;
  }

  clear(): void {
    this.slots.fill(undefined);
    this.head = 0;
    this.count = 0;
  }

  forEach(visit: (item: T) => void): void {
    for (let index = 0; index < this.count; index += 1) {
      const item = this.slots[(this.head + index) % this.capacity];
      if (item !== undefined) visit(item);
    }
  }

  toArray(): T[] {
    const out: T[] = [];
    this.forEach((item) => out.push(item));
    return out;
  }

  filter(predicate: (item: T) => boolean, limit?: number): T[] {
    const out: T[] = [];
    for (let index = 0; index < this.count; index += 1) {
      const item = this.slots[(this.head + index) % this.capacity];
      if (item !== undefined && predicate(item)) {
        out.push(item);
        if (limit !== undefined && out.length >= limit) break;
      }
    }
    return out;
  }
}

const round = (value: number) => Math.round(value * 10) / 10;
// `sorted` is ascending. Nearest-rank percentiles: always an observed value, stable for
// small samples.
function describeSorted(sorted: ArrayLike<number>, count: number): Distribution {
  if (!count) return { count: 0, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  let total = 0;
  for (let index = 0; index < count; index++) total += sorted[index]!;
  const rank = (p: number) => sorted[Math.min(count - 1, Math.max(0, Math.ceil(p * count) - 1))]!;
  return {
    count,
    total: round(total),
    min: round(sorted[0]!),
    p50: round(rank(0.5)),
    p95: round(rank(0.95)),
    p99: round(rank(0.99)),
    max: round(sorted[count - 1]!),
    mean: round(total / count),
  };
}
export function distribution(values: ReadonlyArray<number>): Distribution {
  const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
  return describeSorted(sorted, sorted.length);
}
export function namedDistributions(
  entries: ReadonlyArray<{ readonly name: string; readonly value: number }>,
  limit: number,
): NamedDistribution[] {
  const groups = new Map<string, number[]>();
  for (const entry of entries) {
    const group = groups.get(entry.name);
    if (group) group.push(entry.value);
    else if (groups.size < limit) groups.set(entry.name, [entry.value]);
  }
  return [...groups].map(([name, values]) => ({ name, ...distribution(values) }));
}
export const duration = (event: StoredProbeEvent): number =>
  event.duration !== undefined
    ? Math.max(0, event.duration)
    : Math.max(0, (event.end ?? event.start) - event.start);
export const isRequest = (event: StoredProbeEvent): boolean =>
  event.kind === "fetch" || event.kind === "xhr";
export const isFailure = (event: StoredProbeEvent): boolean =>
  event.kind === "error" || (event.kind === "console" && event.level === "error");

// The reference summary: a full pass over the events. ProbeCollector.summary() maintains
// the same result incrementally and must stay equal to it.
export function summarize(events: ReadonlyArray<StoredProbeEvent | ProbeEvent>): ProbeSummary {
  const of = (kind: ProbeEventKind) => events.filter((event) => event.kind === kind);
  const requests = events.filter(isRequest);
  const resources = of("resource");
  return {
    runs: distribution(of("run").map(duration)),
    syncs: distribution(of("sync").map(duration)),
    syncFailures: of("sync").filter((event) => event.ok === false).length,
    requests: distribution(requests.map(duration)),
    requestFailures: requests.filter((event) => event.ok === false).length,
    resources: resources.length,
    transferBytes: resources.reduce((sum, event) => sum + (event.bytes ?? 0), 0),
    errors: events.filter(isFailure).length,
    warnings: events.filter((event) => event.kind === "console" && event.level === "warning")
      .length,
    jank: distribution(of("jank").map(duration)),
    measures: namedDistributions(
      of("measure").map((event) => ({ name: event.name ?? "", value: duration(event) })),
      MAX_MEASURES,
    ),
  };
}

// Ascending samples kept sorted on insert, so percentiles are a lookup.
export class SortedSamples {
  private values: Float64Array;
  private count = 0;
  constructor(capacity = 16) {
    this.values = new Float64Array(Math.max(1, capacity));
  }
  // First index whose value is not below `value`.
  private lowerBound(value: number) {
    let low = 0,
      high = this.count;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.values[middle]! < value) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  insert(value: number) {
    if (!Number.isFinite(value)) return;
    if (this.count === this.values.length) {
      const grown = new Float64Array(this.values.length * 2);
      grown.set(this.values);
      this.values = grown;
    }
    const index = this.lowerBound(value);
    this.values.copyWithin(index + 1, index, this.count);
    this.values[index] = value;
    this.count += 1;
  }
  remove(value: number) {
    if (!Number.isFinite(value)) return false;
    const index = this.lowerBound(value);
    if (index >= this.count || this.values[index] !== value) return false;
    this.values.copyWithin(index, index + 1, this.count);
    this.count -= 1;
    return true;
  }
  clear() {
    this.count = 0;
  }
  // Summed in ascending order, exactly as the reference does, so totals match to the bit.
  distribution(): Distribution {
    return describeSorted(this.values, this.count);
  }
}

// A RingBuffer addressed by sequence number. Events are stored once and shared; a
// caller's sequence is the event's position, attached only to the events it reads.
export class EventRing {
  private readonly items: RingBuffer<StoredProbeEvent>;
  private readonly received: Float64Array;
  // Sequence of the newest event ever stored; sequences are never reused.
  private last = 0;
  // How far an event's start has ever run ahead of its receipt, so a time-window read
  // can bound its search by receipt time without missing events.
  private lead = 0;
  constructor(capacity = MAX_PROBE_EVENTS) {
    this.items = new RingBuffer<StoredProbeEvent>(capacity);
    this.received = new Float64Array(capacity);
  }
  get size() {
    return this.items.size;
  }
  get lastSequence() {
    return this.last;
  }
  get firstSequence() {
    return this.last - this.items.size + 1;
  }
  private slot(sequence: number) {
    return (sequence - 1) % this.items.capacity;
  }
  private at(sequence: number) {
    return this.items.at(sequence - this.firstSequence)!;
  }
  // Returns the event this one displaced, if the buffer was full.
  push(event: StoredProbeEvent, received: number): StoredProbeEvent | undefined {
    const evicted = this.items.size === this.items.capacity ? this.items.at(0) : undefined;
    const previous = this.items.size > 0 ? this.received[this.slot(this.last)]! : received;
    this.items.push(event);
    this.last += 1;
    // Receipt times never go backwards, which keeps them searchable.
    const slot = this.slot(this.last);
    this.received[slot] = Math.max(received, previous);
    this.lead = Math.max(this.lead, event.start - this.received[slot]!);
    return evicted;
  }
  // Keeps the sequence counter so a reader's cursor stays valid after a reset.
  clear() {
    this.items.clear();
    this.lead = 0;
  }
  read(
    after: number,
    limit: number,
    only?: ReadonlyArray<ProbeEventKind>,
  ): { events: ProbeEvent[]; cursor: number } {
    const filter = only?.length ? new Set<string>(only) : null;
    const events: ProbeEvent[] = [];
    let sequence = Math.max(after + 1, this.firstSequence);
    let cursor = Math.min(Math.max(after, this.firstSequence - 1), this.last);
    for (
      let scanned = 0;
      sequence <= this.last && scanned < MAX_SCAN && events.length < limit;
      sequence++, scanned++
    ) {
      const event = this.at(sequence);
      cursor = sequence;
      if (!filter || filter.has(event.kind)) events.push({ ...event, sequence });
    }
    return { events, cursor };
  }
  // Events that started within [from, to]. An event is received no earlier than its start
  // less the largest lead seen, so the search begins at that receipt time.
  events(from: number, to: number): ProbeEvent[] {
    const events: ProbeEvent[] = [];
    if (!this.items.size) return events;
    const threshold = from - this.lead;
    let low = this.firstSequence,
      high = this.last + 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.received[this.slot(middle)]! < threshold) low = middle + 1;
      else high = middle;
    }
    for (let sequence = low; sequence <= this.last; sequence++) {
      const event = this.at(sequence);
      if (event.start >= from && event.start <= to) events.push({ ...event, sequence });
    }
    return events;
  }
  all(): ProbeEvent[] {
    const events: ProbeEvent[] = [];
    for (let sequence = this.firstSequence; sequence <= this.last; sequence++)
      events.push({ ...this.at(sequence), sequence });
    return events;
  }
}

type Measure = {
  samples: SortedSamples;
  // Sequences of this name's retained events, oldest first; `head` skips evicted ones.
  sequences: number[];
  head: number;
};

// One thread's armed collection: the ring plus a summary updated as events arrive and
// leave, equal at all times to summarize() over the retained events.
export class ProbeCollector {
  readonly ring: EventRing;
  dropped = 0;
  touched: number;
  // Changes whenever the retained events do.
  version = 0;
  private readonly runs = new SortedSamples();
  private readonly syncs = new SortedSamples();
  private readonly requests = new SortedSamples();
  private readonly jank = new SortedSamples();
  private readonly measures = new Map<string, Measure>();
  private syncFailures = 0;
  private requestFailures = 0;
  private resources = 0;
  private transferBytes = 0;
  private errors = 0;
  private warnings = 0;
  private cached: { version: number; summary: ProbeSummary } | null = null;
  constructor(now: number, capacity = MAX_PROBE_EVENTS) {
    this.touched = now;
    this.ring = new EventRing(capacity);
  }
  private account(event: StoredProbeEvent, sequence: number, sign: 1 | -1) {
    const value = duration(event);
    const samples =
      event.kind === "run"
        ? this.runs
        : event.kind === "sync"
          ? this.syncs
          : isRequest(event)
            ? this.requests
            : event.kind === "jank"
              ? this.jank
              : null;
    if (samples) {
      if (sign > 0) samples.insert(value);
      else samples.remove(value);
    }
    if (event.kind === "sync" && event.ok === false) this.syncFailures += sign;
    if (isRequest(event) && event.ok === false) this.requestFailures += sign;
    if (event.kind === "resource") {
      this.resources += sign;
      this.transferBytes += sign * (event.bytes ?? 0);
    }
    if (isFailure(event)) this.errors += sign;
    if (event.kind === "console" && event.level === "warning") this.warnings += sign;
    if (event.kind !== "measure") return;
    const name = event.name ?? "";
    let measure = this.measures.get(name);
    if (sign > 0) {
      if (!measure) {
        measure = { samples: new SortedSamples(4), sequences: [], head: 0 };
        this.measures.set(name, measure);
      }
      measure.samples.insert(value);
      measure.sequences.push(sequence);
    } else if (measure) {
      measure.samples.remove(value);
      measure.head += 1;
      if (measure.head >= measure.sequences.length) this.measures.delete(name);
      else if (measure.head > 1024) {
        measure.sequences = measure.sequences.slice(measure.head);
        measure.head = 0;
      }
    }
  }
  push(event: StoredProbeEvent, received: number) {
    const first = this.ring.size ? this.ring.firstSequence : 0;
    const evicted = this.ring.push(event, received);
    if (evicted) {
      this.account(evicted, first, -1);
      this.dropped += 1;
    }
    this.account(event, this.ring.lastSequence, 1);
    this.version += 1;
  }
  reset() {
    this.ring.clear();
    this.dropped = 0;
    for (const samples of [this.runs, this.syncs, this.requests, this.jank]) samples.clear();
    this.measures.clear();
    this.syncFailures = this.requestFailures = this.resources = this.transferBytes = 0;
    this.errors = this.warnings = 0;
    this.version += 1;
  }
  summary(): ProbeSummary {
    if (this.cached?.version === this.version) return this.cached.summary;
    // The reference keeps the first hundred names in order of first appearance.
    const measures = [...this.measures]
      .toSorted(([, a], [, b]) => a.sequences[a.head]! - b.sequences[b.head]!)
      .slice(0, MAX_MEASURES)
      .map(([name, measure]) => ({ name, ...measure.samples.distribution() }));
    const summary: ProbeSummary = {
      runs: this.runs.distribution(),
      syncs: this.syncs.distribution(),
      syncFailures: this.syncFailures,
      requests: this.requests.distribution(),
      requestFailures: this.requestFailures,
      resources: this.resources,
      transferBytes: this.transferBytes,
      errors: this.errors,
      warnings: this.warnings,
      jank: this.jank.distribution(),
      measures,
    };
    this.cached = { version: this.version, summary };
    return summary;
  }
}
