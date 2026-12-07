// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
// @effect-diagnostics globalDateInEffect:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalTimersInEffect:off
// @effect-diagnostics preferSchemaOverJson:off
// Loopback telemetry ingestion hub for the development-only Excel add-in probe.
// Uses O(1) fixed-size circular ring buffers per actor, ~120ms batched delivery
// to WebSocket and SSE subscribers, and automatic port fallback on EADDRINUSE.
import * as NodeHttp from "node:http";
import {
  EXCEL_PROBE_EVENTS_PATH,
  EXCEL_PROBE_HEADER,
  EXCEL_PROBE_SCRIPT_PATH,
  EXCEL_PROBE_STREAM_PATH,
  type Distribution,
  type ExcelProbeStreamEvent,
  type NamedDistribution,
  type ProbeClient,
  type ProbeEvent,
  type ProbeEventKind,
  type ProbeStatus,
  type ProbeSummary,
} from "@t3tools/contracts";
import {
  array,
  debugURL,
  externalDebugFailure,
  number,
  record,
  redactDebugText,
  string,
} from "./ExternalDebugCDP.ts";
import { EXCEL_PROBE_SCRIPT } from "./ExcelProbeScript.ts";

const CONNECTED_MS = 10_000;
export const RING_BUFFER_CAPACITY = 4_096;
const MAX_BODY = 512_000;
const PORT_FALLBACK_ATTEMPTS = 10;
const BATCH_TICK_MS = 120;

/**
 * Bounded, low-allocation O(1) circular ring buffer backed by a fixed-size array.
 * Overwriting the oldest slot never triggers Array.shift() or reallocation.
 */
export class RingBuffer<T> {
  private readonly slots: Array<T | undefined>;
  private head = 0;
  private count = 0;
  readonly capacity: number;

  constructor(capacity: number = RING_BUFFER_CAPACITY) {
    this.capacity = capacity;
    this.slots = new Array<T | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  /** Pushes an item in O(1). Returns true if an existing oldest slot was evicted. */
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

  clear(): void {
    this.slots.fill(undefined);
    this.head = 0;
    this.count = 0;
  }

  forEach(visit: (item: T) => void): void {
    for (let i = 0; i < this.count; i += 1) {
      const item = this.slots[(this.head + i) % this.capacity];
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
    for (let i = 0; i < this.count; i += 1) {
      const item = this.slots[(this.head + i) % this.capacity];
      if (item !== undefined && predicate(item)) {
        out.push(item);
        if (limit !== undefined && out.length >= limit) break;
      }
    }
    return out;
  }
}

export function distribution(values: ReadonlyArray<number>): Distribution {
  const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
  if (!sorted.length) {
    return { count: 0, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const total = sorted.reduce((sum, value) => sum + value, 0);
  // Nearest-rank percentiles: always an observed value, stable for small samples.
  const rank = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    count: sorted.length,
    total: round(total),
    min: round(sorted[0]!),
    p50: round(rank(0.5)),
    p95: round(rank(0.95)),
    p99: round(rank(0.99)),
    max: round(sorted.at(-1)!),
    mean: round(total / sorted.length),
  };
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

export const duration = (event: ProbeEvent): number =>
  event.duration !== undefined
    ? Math.max(0, event.duration)
    : Math.max(0, (event.end ?? event.start) - event.start);

export const isRequest = (event: ProbeEvent): boolean =>
  event.kind === "fetch" || event.kind === "xhr";

export const isFailure = (event: ProbeEvent): boolean =>
  event.kind === "error" || (event.kind === "console" && event.level === "error");

export function summarize(events: ReadonlyArray<ProbeEvent>): ProbeSummary {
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
      100,
    ),
  };
}

const VALID_KINDS = new Set<string>([
  "probe",
  "ready",
  "run",
  "sync",
  "fetch",
  "xhr",
  "resource",
  "navigation",
  "paint",
  "mark",
  "measure",
  "console",
  "error",
  "jank",
]);

const isUrlKind = (kind: string) =>
  kind === "fetch" || kind === "xhr" || kind === "resource" || kind === "navigation";

type MutableRawEvent = { -readonly [K in keyof Omit<ProbeEvent, "sequence">]: ProbeEvent[K] };

/**
 * Validates one page-reported event. Times must be plausible epoch milliseconds;
 * URLs lose credentials, queries and fragments; text is redacted.
 */
export function normalizeProbeEvent(
  client: string,
  raw: unknown,
  received: number,
): Omit<ProbeEvent, "sequence"> | null {
  const value = record(raw);
  const kind = string(value.k);
  if (!VALID_KINDS.has(kind)) return null;
  const start = number(value.t0) || number(value.t);
  if (Math.abs(start - received) > 24 * 60 * 60_000) return null;
  const end = number(value.t1);
  const event: MutableRawEvent = { client, kind: kind as ProbeEventKind, start };
  if (end >= start && end - start < 60 * 60_000) {
    event.end = end;
    event.duration = Math.round((end - start) * 10) / 10;
  }
  const name = string(value.n);
  if (name) {
    event.name = isUrlKind(kind)
      ? debugURL(name).slice(0, 512) || name.slice(0, 32)
      : redactDebugText(name, 512);
  }
  const detail = string(value.x);
  if (detail) event.detail = redactDebugText(detail, 2000);
  if (Number.isInteger(value.s)) event.status = Math.max(-1, Math.min(999, number(value.s)));
  const bytes = number(value.b);
  if (bytes > 0) event.bytes = Math.min(Math.round(bytes), 2 ** 40);
  const count = number(value.c);
  if (count > 0) event.count = Math.min(Math.round(count), 1_000_000);
  if (typeof value.ok === "boolean") event.ok = value.ok;
  if (kind === "console") {
    const level = string(value.l);
    event.level = level === "error" ? "error" : level === "warn" ? "warning" : "info";
  } else if (kind === "error") {
    event.level = "error";
  }
  return event;
}

type Client = ProbeClient & { touched: number };

type Collector = {
  actor: string;
  buffer: RingBuffer<ProbeEvent>;
  sequence: number;
  dropped: number;
  touched: number;
};

type Subscriber = {
  actor: string;
  lastDeliveredSequence: number;
  dirty: boolean;
  deliver: (event: ExcelProbeStreamEvent) => void;
};

const SSE_ACTOR = "__sse__";

export class ProbeHub {
  private server: NodeHttp.Server | null = null;
  private starting: Promise<void> | null = null;
  private unavailable: string | null = null;
  private readonly clients = new Map<string, Client>();
  private readonly collectors = new Map<string, Collector>();
  private readonly subscribers = new Set<Subscriber>();
  private readonly sseResponses = new Set<NodeHttp.ServerResponse>();
  private batchTimer: ReturnType<typeof setInterval> | null = null;
  private readonly requestedPort: number;
  private activePort: number;

  constructor(port: number) {
    this.requestedPort = port;
    this.activePort = port;
  }

  get listeningPort(): number {
    const address = this.server?.address();
    return typeof address === "object" && address ? address.port : this.activePort;
  }

  /**
   * Starts on first use so idle servers and tests never hold a port.
   * On EADDRINUSE (for non-ephemeral ports), tries up to 10 consecutive fallback ports.
   */
  ensureListening(): Promise<void> {
    if (this.server?.listening) return Promise.resolve();
    this.starting ??= this.bindWithFallback().catch((error) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }

  private async bindWithFallback(): Promise<void> {
    const maxAttempts = this.requestedPort === 0 ? 1 : PORT_FALLBACK_ATTEMPTS + 1;
    let lastCode: string | undefined;
    for (let offset = 0; offset < maxAttempts; offset += 1) {
      const candidatePort = this.requestedPort === 0 ? 0 : this.requestedPort + offset;
      if (candidatePort > 65535) break;
      try {
        const server = await this.listenOnPort(candidatePort);
        this.server = server;
        const address = server.address();
        this.activePort = typeof address === "object" && address ? address.port : candidatePort;
        this.unavailable = null;
        return;
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        lastCode = err.code;
        if (err.code !== "EADDRINUSE") break;
      }
    }
    this.unavailable =
      lastCode === "EADDRINUSE"
        ? `Ports ${this.requestedPort}-${Math.min(65535, this.requestedPort + PORT_FALLBACK_ATTEMPTS)} are in use by another process or Cinderdeck instance. Set CINDERDECK_EXCEL_PROBE_PORT for both Cinderdeck and the add-in dev server.`
        : "The probe listener could not start.";
    throw externalDebugFailure("busy", this.unavailable);
  }

  private listenOnPort(port: number): Promise<NodeHttp.Server> {
    return new Promise<NodeHttp.Server>((resolve, reject) => {
      const server = NodeHttp.createServer((request, response) => this.handle(request, response));
      server.requestTimeout = 10_000;
      server.headersTimeout = 10_000;
      server.once("error", (cause: NodeJS.ErrnoException) => {
        server.close();
        reject(cause);
      });
      server.listen(port, "127.0.0.1", () => {
        server.unref();
        resolve(server);
      });
    });
  }

  close(): void {
    if (this.batchTimer) {
      clearInterval(this.batchTimer);
      this.batchTimer = null;
    }
    for (const response of this.sseResponses) {
      try {
        response.end();
      } catch {
        /* ignore */
      }
    }
    this.sseResponses.clear();
    this.subscribers.clear();
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
    this.starting = null;
    this.collectors.clear();
    this.clients.clear();
  }

  arm(actor: string): void {
    const existing = this.collectors.get(actor);
    if (existing) {
      existing.touched = Date.now();
    } else {
      this.collectors.set(actor, {
        actor,
        buffer: new RingBuffer<ProbeEvent>(RING_BUFFER_CAPACITY),
        sequence: 0,
        dropped: 0,
        touched: Date.now(),
      });
    }
    this.markDirty(actor);
  }

  disarm(actor: string): void {
    this.collectors.delete(actor);
    this.markDirty(actor);
  }

  reset(actor: string): void {
    const collector = this.collectors.get(actor);
    if (collector) {
      collector.buffer.clear();
      collector.dropped = 0;
    }
    this.markDirty(actor);
  }

  isArmed(actor: string): boolean {
    return this.collectors.has(actor);
  }

  expire(idleMs: number): void {
    const now = Date.now();
    for (const [actor, collector] of this.collectors) {
      if (actor === SSE_ACTOR && this.sseResponses.size > 0) continue;
      if (now - collector.touched > idleMs) {
        this.collectors.delete(actor);
        this.markDirty(actor);
      }
    }
  }

  connectedClients(): ProbeClient[] {
    const cutoff = Date.now() - CONNECTED_MS;
    return [...this.clients.values()]
      .toSorted((a, b) => b.lastSeen - a.lastSeen)
      .map(({ touched: _touched, ...client }) => ({
        ...client,
        connected: client.lastSeen >= cutoff,
      }));
  }

  /**
   * Outstanding Office syncs and requests across connected pages, and the oldest
   * heartbeat, so a caller knows every event up to that time has been delivered.
   */
  activity(): { clients: number; pending: number; deliveredThrough: number | null } {
    const clients = this.connectedClients().filter((client) => client.connected);
    return {
      clients: clients.length,
      pending: clients.reduce(
        (sum, client) => sum + client.pendingSyncs + client.pendingRequests,
        0,
      ),
      deliveredThrough: clients.length ? Math.min(...clients.map((client) => client.lastSeen)) : null,
    };
  }

  events(actor: string, from: number, to: number): ProbeEvent[] {
    const collector = this.collectors.get(actor);
    if (!collector) return [];
    collector.touched = Date.now();
    return collector.buffer.filter((event) => event.start >= from && event.start <= to);
  }

  read(
    actor: string,
    after: number,
    limit: number,
    only?: ReadonlyArray<ProbeEventKind>,
  ): ProbeEvent[] {
    const collector = this.collectors.get(actor);
    if (!collector) return [];
    collector.touched = Date.now();
    const filter = only?.length ? new Set<string>(only) : null;
    return collector.buffer.filter(
      (event) => event.sequence > after && (!filter || filter.has(event.kind)),
      limit,
    );
  }

  status(actor: string): ProbeStatus {
    const collector = this.collectors.get(actor);
    return {
      armed: Boolean(collector),
      listening: Boolean(this.server?.listening),
      port: this.listeningPort,
      unavailable: this.unavailable,
      clients: this.connectedClients().slice(0, 20),
      nextSequence: collector?.sequence ?? 0,
      dropped: collector?.dropped ?? 0,
      summary: summarize(collector ? collector.buffer.toArray() : []),
    };
  }

  /**
   * Subscribes to ~120ms batched telemetry updates for an actor.
   * Immediately delivers an initial snapshot, then coalesces updates on the 120ms tick.
   */
  subscribe(
    actor: string,
    after: number,
    deliver: (event: ExcelProbeStreamEvent) => void,
  ): () => void {
    const initialEvents = this.read(actor, after, 500);
    const initialStatus = this.status(actor);
    const lastDeliveredSequence =
      initialEvents.at(-1)?.sequence ?? Math.max(after, initialStatus.nextSequence);
    deliver({
      type: "snapshot",
      status: initialStatus,
      events: initialEvents,
    });
    const subscriber: Subscriber = {
      actor,
      lastDeliveredSequence,
      dirty: false,
      deliver,
    };
    this.subscribers.add(subscriber);
    this.ensureBatchTimer();
    return () => {
      this.subscribers.delete(subscriber);
      this.maybeStopBatchTimer();
    };
  }

  private ensureBatchTimer(): void {
    if (this.batchTimer || this.subscribers.size === 0) return;
    this.batchTimer = setInterval(() => this.flushBatches(), BATCH_TICK_MS);
    this.batchTimer.unref();
  }

  private maybeStopBatchTimer(): void {
    if (this.batchTimer && this.subscribers.size === 0) {
      clearInterval(this.batchTimer);
      this.batchTimer = null;
    }
  }

  private markDirty(actor?: string): void {
    for (const subscriber of this.subscribers) {
      if (actor === undefined || subscriber.actor === actor) {
        subscriber.dirty = true;
      }
    }
  }

  /** Flushes dirty subscriber batches immediately (also invoked by the 120ms timer). */
  flushBatches(): void {
    const statusCache = new Map<string, ProbeStatus>();
    for (const subscriber of this.subscribers) {
      if (!subscriber.dirty) continue;
      subscriber.dirty = false;
      let status = statusCache.get(subscriber.actor);
      if (!status) {
        status = this.status(subscriber.actor);
        statusCache.set(subscriber.actor, status);
      }
      const events = this.read(subscriber.actor, subscriber.lastDeliveredSequence, 500);
      if (events.length > 0) {
        subscriber.lastDeliveredSequence = events.at(-1)!.sequence;
      } else if (status.nextSequence > subscriber.lastDeliveredSequence) {
        subscriber.lastDeliveredSequence = status.nextSequence;
      }
      try {
        subscriber.deliver({ type: "batch", status, events });
      } catch {
        /* subscriber delivery failure must not break other subscribers */
      }
    }
  }

  /**
   * One page batch. Returns whether any collector wants events, which switches the
   * page between idle polling and streaming.
   */
  ingest(body: unknown): { armed: boolean } {
    const value = record(body);
    const info = record(value.client);
    const id = string(info.id).slice(0, 120);
    if (!/^[a-zA-Z0-9-]{8,120}$/.test(id)) {
      throw externalDebugFailure("invalid_command", "Invalid probe client id.");
    }
    const received = Date.now();
    const sent = number(value.sent);
    const existing = this.clients.get(id);
    const client: Client = {
      id,
      page: debugURL(string(info.page)).slice(0, 512),
      title: redactDebugText(string(info.title), 256),
      office: string(info.office) ? redactDebugText(string(info.office), 256) : null,
      connected: true,
      firstSeen: existing?.firstSeen ?? received,
      // Page clock; events up to here have been sent.
      lastSeen: Math.abs(sent - received) < 60_000 ? Math.min(sent, received) : received,
      pendingSyncs: Math.max(0, Math.min(10_000, Math.round(number(info.pendingSyncs)))),
      pendingRequests: Math.max(0, Math.min(10_000, Math.round(number(info.pendingRequests)))),
      loadedAfterMs: Number.isFinite(info.loadedAfter) ? Math.round(number(info.loadedAfter)) : null,
      droppedEvents:
        (existing?.droppedEvents ?? 0) + Math.max(0, Math.round(number(value.dropped))),
      touched: received,
    };
    this.clients.delete(id);
    this.clients.set(id, client);
    if (this.clients.size > 20) {
      const oldestKey = this.clients.keys().next().value;
      if (oldestKey !== undefined) this.clients.delete(oldestKey);
    }
    if (!this.collectors.size) {
      this.markDirty();
      return { armed: false };
    }
    const events = array(value.events)
      .slice(0, 500)
      .flatMap((raw) => normalizeProbeEvent(id, raw, received) ?? []);
    for (const collector of this.collectors.values()) {
      for (const event of events) {
        const evicted = collector.buffer.push({ ...event, sequence: ++collector.sequence });
        if (evicted) collector.dropped += 1;
      }
      this.markDirty(collector.actor);
    }
    return { armed: true };
  }

  private handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse): void {
    const remote = request.socket.remoteAddress ?? "";
    const path = (request.url ?? "").split("?")[0];
    const reply = (status: number, body = "", type = "text/plain; charset=utf-8") => {
      response.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(body);
    };
    if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
      return reply(403);
    }
    if (request.method === "GET" && path === EXCEL_PROBE_SCRIPT_PATH) {
      return reply(200, EXCEL_PROBE_SCRIPT, "text/javascript; charset=utf-8");
    }
    if (request.method === "GET" && path === EXCEL_PROBE_STREAM_PATH) {
      this.handleSseStream(request, response);
      return;
    }
    if (request.method !== "POST" || path !== EXCEL_PROBE_EVENTS_PATH) return reply(404);
    if (request.headers[EXCEL_PROBE_HEADER] !== "1") return reply(403);
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reply(413);
        request.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (size > MAX_BODY) return;
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        reply(200, JSON.stringify(this.ingest(payload)), "application/json");
      } catch {
        reply(400);
      }
    });
  }

  private handleSseStream(
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ): void {
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    response.flushHeaders?.();
    this.sseResponses.add(response);
    if (!this.collectors.has(SSE_ACTOR)) {
      this.arm(SSE_ACTOR);
    }
    const unsubscribe = this.subscribe(SSE_ACTOR, 0, (event) => {
      if (response.writableEnded) return;
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    });
    const cleanup = () => {
      unsubscribe();
      this.sseResponses.delete(response);
      if (this.sseResponses.size === 0) {
        this.disarm(SSE_ACTOR);
      }
    };
    request.once("close", cleanup);
    response.once("close", cleanup);
  }
}
