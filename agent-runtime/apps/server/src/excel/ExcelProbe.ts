// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- The local HTTP listener tracks long polls and compares wall-clock timestamps with add-in telemetry.
// Loopback ingestion and command channel for the development-only add-in probe, with
// ~120ms batched delivery to WebSocket subscribers and port fallback on
// EADDRINUSE. Transient, bounded state.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import {
  EXCEL_PROBE_CHANNEL_PATH,
  EXCEL_PROBE_EVENTS_PATH,
  EXCEL_PROBE_HEADER,
  EXCEL_PROBE_SCRIPT_PATH,
  type ExcelProbeStreamEvent,
  type ProbeActionSummary,
  type ProbeClient,
  type ProbeDebugInfo,
  type ProbeDiagnostics,
  type ProbeEvent,
  type ProbeEventKind,
  type ProbeStatus,
} from "@t3tools/contracts/excel";
import {
  array,
  debugURL,
  externalDebugFailure,
  number,
  record,
  redactDebugText,
  string,
} from "./ExternalDebugCDP.ts";
import { diagnose } from "./ExcelDiagnostics.ts";
import { EXCEL_PROBE_SCRIPT } from "./ExcelProbeScript.ts";
import { ProbeCollector, summarize, type StoredProbeEvent } from "./ExcelProbeStore.ts";

export {
  RING_BUFFER_CAPACITY,
  RingBuffer,
  distribution,
  duration,
  isFailure,
  isRequest,
  namedDistributions,
  summarize,
} from "./ExcelProbeStore.ts";

const CONNECTED_MS = 10_000;
const MAX_BODY = 512_000;
const PORT_FALLBACK_ATTEMPTS = 10;
const BATCH_TICK_MS = 120;
const BATCH_EVENTS = 500;
// Diagnostics rescan the whole buffer, so a stream recomputes them at most this often.
const STREAM_DIAGNOSTICS_GAP_MS = 1_000;
// Shorter than the proxy timeouts of common dev servers.
const CHANNEL_HOLD_MS = 20_000;
// A page between polls, or busy with a command, is still reachable.
const CHANNEL_RECENT_MS = 25_000;
const COMMAND_DEFAULT_MS = 5_000;
const COMMAND_MAX_MS = 30_000;
const MAX_QUEUED_PER_CLIENT = 8;
const MAX_COMMANDS = 32;
const RATE_BURST = 40;
const RATE_PER_SECOND = 20;

const kinds = new Set<string>([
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
export function redactProbeText(raw: string, limit = 8192): string {
  return redactDebugText(
    raw
      .slice(0, limit * 2)
      .replace(
        /(\b(?:(?:access|refresh|id|auth)[_-]?token|api[_-]?key|authorization|client[_-]?secret|password|cookie|token|secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|Bearer\s+[^\s,;}]+|[^\s,;}"']+)/gi,
        "$1[redacted]",
      ),
    limit,
  );
}
const count = (value: unknown, maximum: number) =>
  Math.max(0, Math.min(maximum, Math.round(number(value))));
// A call site is `function@url:line:column`. The URL keeps its path, which names the
// source file, and loses credentials, query and fragment.
function normalizeSite(raw: string): string {
  const match = /^([^@]{0,120})@(.+):(\d{1,7}):(\d{1,7})$/.exec(raw.slice(0, 600));
  if (!match) return redactProbeText(raw, 300);
  let location = match[2]!;
  try {
    const url = new URL(location);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    location = ["data:", "blob:", "javascript:"].includes(url.protocol) ? url.protocol : url.href;
  } catch {
    location = redactProbeText(location.split(/[?#]/)[0]!, 200);
  }
  return `${redactProbeText(match[1]!, 80)}@${location.slice(0, 200)}:${match[3]}:${match[4]}`;
}
function normalizeActions(raw: unknown): ProbeActionSummary | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = record(raw);
  return {
    total: count(value.total, 1_000_000),
    reads: count(value.reads, 1_000_000),
    writes: count(value.writes, 1_000_000),
    methods: count(value.methods, 1_000_000),
    loadAll: count(value.loadAll, 1_000_000),
    top: array(value.top)
      .slice(0, 8)
      .flatMap((entry) => {
        const item = record(entry);
        const name = redactProbeText(string(item.name), 120);
        return name ? [{ name, count: count(item.count, 1_000_000) }] : [];
      }),
  };
}
export function normalizeProbeDebug(raw: unknown): ProbeDebugInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = record(raw);
  const code = redactProbeText(string(value.code), 160);
  const message = redactProbeText(string(value.message), 2000);
  if (!code && !message) return null;
  const debug: { -readonly [K in keyof ProbeDebugInfo]: ProbeDebugInfo[K] } = { code, message };
  const location = redactProbeText(string(value.location), 500);
  if (location) debug.location = location;
  const statement = redactProbeText(string(value.statement), 600);
  if (statement) debug.statement = statement;
  const surrounding = array(value.surrounding)
    .slice(0, 10)
    .flatMap((line) => (typeof line === "string" && line ? [redactProbeText(line, 400)] : []));
  if (surrounding.length) debug.surrounding = surrounding;
  const innerCode = redactProbeText(string(value.innerCode), 160);
  if (innerCode) debug.innerCode = innerCode;
  return debug;
}
const isUrlKind = (kind: string) =>
  kind === "fetch" || kind === "xhr" || kind === "resource" || kind === "navigation";
type Raw = { -readonly [K in keyof StoredProbeEvent]: StoredProbeEvent[K] };
// Validates one page-reported event. Times must be plausible epoch milliseconds; URLs lose
// credentials, queries and fragments; text is redacted like other external diagnostics.
export function normalizeProbeEvent(
  client: string,
  raw: unknown,
  received: number,
): StoredProbeEvent | null {
  const value = record(raw);
  const kind = string(value.k);
  if (!kinds.has(kind)) return null;
  const start = number(value.t0) || number(value.t);
  if (Math.abs(start - received) > 24 * 60 * 60_000) return null;
  const end = number(value.t1);
  const event: Raw = { client, kind: kind as ProbeEventKind, start };
  if (end >= start && end - start < 60 * 60_000) {
    event.end = end;
    event.duration = Math.round((end - start) * 10) / 10;
  }
  const name = string(value.n);
  if (name)
    event.name = isUrlKind(kind)
      ? (debugURL(name) || name.slice(0, 32)).slice(0, 512)
      : redactProbeText(name, 512);
  const detail = string(value.x);
  if (detail) event.detail = redactProbeText(detail, 2000);
  if (Number.isInteger(value.s)) event.status = Math.max(-1, Math.min(999, number(value.s)));
  const bytes = number(value.b);
  if (bytes > 0) event.bytes = Math.min(Math.round(bytes), 2 ** 40);
  const total = number(value.c);
  if (total > 0) event.count = Math.min(Math.round(total), 1_000_000);
  if (typeof value.ok === "boolean") event.ok = value.ok;
  if (kind === "console") {
    const level = string(value.l);
    event.level = level === "error" ? "error" : level === "warn" ? "warning" : "info";
  } else if (kind === "error") event.level = "error";
  if (Number.isInteger(value.r) && number(value.r) >= 0)
    event.run = Math.min(number(value.r), 2 ** 31);
  const site = string(value.st);
  if (site) event.site = normalizeSite(site);
  const actions = normalizeActions(value.a);
  if (actions) event.actions = actions;
  const debug = normalizeProbeDebug(value.d);
  if (debug) event.debug = debug;
  return event;
}

// Commands are accepted only for a page served from this Mac's loopback: the listener is
// addressed by a loopback name (not a rebound DNS name), and a browser-reported origin
// or fetch site, when present, is the page's own.
const LOOPBACK_AUTHORITY = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const LOOPBACK_ORIGIN = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const LOOPBACK_IP = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/i;
export function channelEligible(headers: NodeHttp.IncomingHttpHeaders): boolean {
  if (typeof headers.host !== "string" || !LOOPBACK_AUTHORITY.test(headers.host)) return false;
  const forwarded = headers["x-forwarded-for"];
  if (forwarded !== undefined) {
    const list = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (!list.length || !list.every((ip) => LOOPBACK_IP.test(ip))) return false;
  }
  const origin = headers.origin;
  if (origin !== undefined && (typeof origin !== "string" || !LOOPBACK_ORIGIN.test(origin)))
    return false;
  const site = headers["sec-fetch-site"];
  return site === undefined || site === "same-origin";
}

export type ProbeCommandError = { readonly code: string; readonly message: string };
export type ProbeCommandOutcome =
  | {
      readonly ok: true;
      readonly clientId: string;
      readonly value: unknown;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly clientId: string | null;
      readonly error: ProbeCommandError;
      readonly durationMs: number;
    };
export type ProbeCommandRequest = {
  readonly clientId?: string | undefined;
  readonly name: string;
  readonly args?: unknown;
  readonly timeoutMs?: number | undefined;
};
type Command = {
  id: string;
  name: string;
  args: unknown;
  started: number;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  finish: (outcome: ProbeCommandOutcome) => void;
};
type ChannelReply = {
  armed: boolean;
  channel: true;
  token?: string;
  commands: ReadonlyArray<{ id: string; name: string; args: unknown; timeoutMs: number }>;
};
type Parked = { respond: (reply: ChannelReply) => void; timer: ReturnType<typeof setTimeout> };
type Client = {
  -readonly [K in keyof Omit<ProbeClient, "connected" | "commands">]: ProbeClient[K];
} & {
  // Server receipt time of the page's last contact of any kind.
  touched: number;
  token: string | null;
  // The page's own gate: it executes commands only on loopback or by explicit opt-in.
  gate: boolean;
  channelAt: number;
  deliveredThrough: number;
  parked: Parked | null;
  queue: Command[];
  executing: Command | null;
  uncertain: Pick<Command, "id" | "name"> | null;
  retired: boolean;
  allowance: number;
  refilled: number;
};
type Subscriber = {
  actor: string;
  cursor: number;
  dirty: boolean;
  // The collector version whose diagnostics this subscriber last received.
  diagnosed: number;
  deliver: (event: ExcelProbeStreamEvent) => void;
};
// oxlint-disable-next-line effecttsgo/extends-native-error -- a local throw sentinel caught by the HTTP handler, never an Effect failure.
class TokenMismatch extends Error {}

const sameToken = (expected: string, presented: string) => {
  const a = Buffer.from(expected),
    b = Buffer.from(presented);
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
};

export class ProbeHub {
  private server: NodeHttp.Server | null = null;
  private starting: Promise<void> | null = null;
  private unavailable: string | null = null;
  private readonly clients = new Map<string, Client>();
  private readonly collectors = new Map<string, ProbeCollector>();
  private readonly diagnosed = new WeakMap<
    ProbeCollector,
    { version: number; at: number; value: ProbeDiagnostics }
  >();
  private readonly waiters = new Set<() => void>();
  private readonly subscribers = new Set<Subscriber>();
  private closed = false;
  private readonly leases = new Map<string, number>();
  private readonly manual = new Set<string>();
  private batchTimer: ReturnType<typeof setInterval> | null = null;
  private commands = 0;
  private readonly requestedPort: number;
  private activePort: number;
  constructor(port: number) {
    this.requestedPort = port;
    this.activePort = port;
  }
  get listeningPort() {
    const address = this.server?.address();
    return typeof address === "object" && address ? address.port : this.activePort;
  }
  // Starts on first use so idle servers and tests never hold a port. A fixed port that is
  // taken falls back to the next ten.
  ensureListening(): Promise<void> {
    if (this.closed)
      return Promise.reject(externalDebugFailure("busy", "The probe listener is closed."));
    if (this.server?.listening) return Promise.resolve();
    this.starting ??= this.bindWithFallback().catch((error) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }
  private async bindWithFallback(): Promise<void> {
    const attempts = this.requestedPort === 0 ? 1 : PORT_FALLBACK_ATTEMPTS + 1;
    let lastCode: string | undefined;
    for (let offset = 0; offset < attempts; offset += 1) {
      const candidate = this.requestedPort === 0 ? 0 : this.requestedPort + offset;
      if (candidate > 65535) break;
      try {
        const server = await this.listenOnPort(candidate);
        if (this.closed) {
          server.close();
          server.closeAllConnections();
          break;
        }
        this.server = server;
        const address = server.address();
        this.activePort = typeof address === "object" && address ? address.port : candidate;
        this.unavailable = null;
        return;
      } catch (error) {
        lastCode = (error as NodeJS.ErrnoException).code;
        if (lastCode !== "EADDRINUSE") break;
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
  close() {
    if (this.batchTimer) {
      clearInterval(this.batchTimer);
      this.batchTimer = null;
    }
    this.closed = true;
    this.subscribers.clear();
    for (const client of this.clients.values()) this.release(client);
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
    this.starting = null;
    this.collectors.clear();
    this.leases.clear();
    this.manual.clear();
    this.clients.clear();
    this.notify();
  }
  private get armed() {
    return this.collectors.size > 0;
  }
  // Parked pages learn at once that collection started or stopped.
  private armedChanged(before: boolean) {
    if (before === this.armed) return;
    for (const client of this.clients.values()) this.answer(client, []);
  }
  // Benchmark leases and explicit user collection have independent lifetimes.
  retain(actor: string) {
    this.leases.set(actor, (this.leases.get(actor) ?? 0) + 1);
    this.collect(actor);
    return () => {
      const count = this.leases.get(actor) ?? 0;
      if (count > 1) this.leases.set(actor, count - 1);
      else {
        this.leases.delete(actor);
        if (!this.manual.has(actor)) this.disarm(actor);
      }
    };
  }
  arm(actor: string) {
    this.manual.add(actor);
    this.collect(actor);
  }
  private collect(actor: string) {
    const before = this.armed;
    const existing = this.collectors.get(actor);
    if (existing) existing.touched = Date.now();
    else {
      this.collectors.set(actor, new ProbeCollector(Date.now()));
      for (const subscriber of this.subscribers)
        if (subscriber.actor === actor) {
          subscriber.cursor = 0;
          subscriber.diagnosed = -1;
        }
    }
    this.armedChanged(before);
    this.markDirty(actor);
  }
  disarm(actor: string) {
    this.manual.delete(actor);
    if (this.leases.has(actor)) return;
    const before = this.armed;
    this.collectors.delete(actor);
    this.armedChanged(before);
    this.markDirty(actor);
  }
  reset(actor: string) {
    this.collectors.get(actor)?.reset();
    this.markDirty(actor);
  }
  isArmed(actor: string) {
    return this.collectors.has(actor);
  }
  expire(idleMs: number) {
    const before = this.armed;
    const now = Date.now();
    for (const [actor, collector] of this.collectors) {
      if (!this.leases.has(actor) && now - collector.touched > idleMs) {
        this.manual.delete(actor);
        this.collectors.delete(actor);
        this.markDirty(actor);
      }
    }
    this.armedChanged(before);
  }
  private connected(client: Client, now: number) {
    return (
      !client.retired &&
      (client.parked !== null || client.executing !== null || now - client.touched < CONNECTED_MS)
    );
  }
  private commandCapable(client: Client, now: number) {
    return (
      !client.retired &&
      client.gate &&
      client.token !== null &&
      (client.parked !== null ||
        client.executing !== null ||
        (client.uncertain !== null && this.connected(client, now)) ||
        now - client.channelAt <= CHANNEL_RECENT_MS)
    );
  }
  private view(client: Client, now: number): ProbeClient {
    return {
      id: client.id,
      page: client.page,
      title: client.title,
      office: client.office,
      connected: this.connected(client, now),
      firstSeen: client.firstSeen,
      lastSeen: client.lastSeen,
      pendingSyncs: client.pendingSyncs,
      pendingRequests: client.pendingRequests,
      loadedAfterMs: client.loadedAfterMs,
      droppedEvents: client.droppedEvents,
      ...(client.visible === undefined ? {} : { visible: client.visible }),
      commands: this.commandCapable(client, now),
      ...(client.probeVersion === undefined ? {} : { probeVersion: client.probeVersion }),
    };
  }
  connectedClients(): ProbeClient[] {
    const now = Date.now();
    return [...this.clients.values()]
      .toSorted((a, b) => b.touched - a.touched)
      .map((client) => this.view(client, now));
  }
  // Outstanding Office syncs and requests across connected pages, and the oldest
  // flush, so a caller knows every event up to that time has been delivered.
  activity() {
    const now = Date.now();
    let clients = 0,
      pending = 0,
      through = Infinity;
    for (const client of this.clients.values()) {
      if (!this.connected(client, now)) continue;
      clients++;
      pending += client.pendingSyncs + client.pendingRequests;
      through = Math.min(through, client.deliveredThrough);
    }
    return { clients, pending, deliveredThrough: clients ? through : null };
  }
  private notify() {
    for (const waiter of this.waiters) waiter();
  }
  // Resolves at the next page contact, or after the timeout.
  waitForIngest(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      this.waiters.add(done);
    });
  }
  // Resolves true as soon as a page is connected.
  async waitForClient(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!this.activity().clients) {
      const remaining = deadline - Date.now();
      if (this.closed || remaining <= 0) return false;
      await this.waitForIngest(remaining);
    }
    return true;
  }
  events(actor: string, from: number, to: number): ProbeEvent[] {
    const collector = this.collectors.get(actor);
    if (!collector) return [];
    collector.touched = Date.now();
    return collector.ring.events(from, to);
  }
  read(
    actor: string,
    after: number,
    limit: number,
    only?: ReadonlyArray<ProbeEventKind>,
  ): { events: ProbeEvent[]; cursor: number } {
    const collector = this.collectors.get(actor);
    if (!collector) return { events: [], cursor: 0 };
    collector.touched = Date.now();
    return collector.ring.read(after, limit, only);
  }
  private diagnose(collector: ProbeCollector, now: number): ProbeDiagnostics {
    const cached = this.diagnosed.get(collector);
    if (cached?.version === collector.version) return cached.value;
    const value = diagnose(collector.ring.all());
    this.diagnosed.set(collector, { version: collector.version, at: now, value });
    return value;
  }
  diagnostics(actor: string): ProbeDiagnostics | null {
    const collector = this.collectors.get(actor);
    if (!collector) return null;
    const now = Date.now();
    collector.touched = now;
    return this.diagnose(collector, now);
  }
  status(actor: string): ProbeStatus {
    const collector = this.collectors.get(actor);
    return {
      armed: Boolean(collector),
      listening: Boolean(this.server?.listening),
      port: this.listeningPort,
      unavailable: this.unavailable,
      clients: this.connectedClients().slice(0, 20),
      nextSequence: collector?.ring.lastSequence ?? 0,
      dropped: collector?.dropped ?? 0,
      summary: collector?.summary() ?? summarize([]),
    };
  }

  // Delivers a snapshot at once, then coalesces changes onto the 120ms tick.
  subscribe(
    actor: string,
    after: number,
    deliver: (event: ExcelProbeStreamEvent) => void,
  ): () => void {
    const collector = this.collectors.get(actor);
    const { events, cursor } = this.read(actor, after, BATCH_EVENTS);
    const status = this.status(actor);
    const subscriber: Subscriber = {
      actor,
      cursor,
      dirty: cursor < status.nextSequence,
      diagnosed: collector?.version ?? -1,
      deliver,
    };
    deliver({
      type: "snapshot",
      status,
      events,
      ...(collector ? { diagnostics: this.diagnose(collector, Date.now()) } : {}),
    });
    this.subscribers.add(subscriber);
    if (!this.batchTimer) {
      this.batchTimer = setInterval(() => this.flushBatches(), BATCH_TICK_MS);
      this.batchTimer.unref();
    }
    return () => {
      this.subscribers.delete(subscriber);
      if (this.batchTimer && this.subscribers.size === 0) {
        clearInterval(this.batchTimer);
        this.batchTimer = null;
      }
    };
  }
  private markDirty(actor?: string) {
    for (const subscriber of this.subscribers)
      if (actor === undefined || subscriber.actor === actor) subscriber.dirty = true;
  }
  // Sends each changed subscriber one batch. Also runs on the 120ms timer.
  flushBatches() {
    const now = Date.now();
    const statuses = new Map<string, ProbeStatus>();
    for (const subscriber of this.subscribers) {
      const collector = this.collectors.get(subscriber.actor);
      let diagnostics: ProbeDiagnostics | undefined;
      if (collector && subscriber.diagnosed !== collector.version) {
        const cached = this.diagnosed.get(collector);
        if (
          cached?.version === collector.version ||
          !cached ||
          now - cached.at >= STREAM_DIAGNOSTICS_GAP_MS
        )
          diagnostics = this.diagnose(collector, now);
      }
      if (!subscriber.dirty && !diagnostics) continue;
      let status = statuses.get(subscriber.actor);
      if (!status) {
        status = this.status(subscriber.actor);
        statuses.set(subscriber.actor, status);
      }
      const { events, cursor } = this.read(subscriber.actor, subscriber.cursor, BATCH_EVENTS);
      subscriber.cursor = cursor;
      // A backlog longer than one batch drains on the following ticks.
      subscriber.dirty = cursor < status.nextSequence;
      if (collector && diagnostics) subscriber.diagnosed = collector.version;
      try {
        subscriber.deliver({
          type: "batch",
          status,
          events,
          ...(diagnostics ? { diagnostics } : {}),
        });
      } catch {
        /* one subscriber's failure must not stop the others */
      }
    }
  }

  // Records who is calling. The first contact of a command-capable page from an eligible
  // origin is issued a token; later contacts must present it.
  private contact(body: unknown, eligible: boolean, flushed: boolean) {
    const value = record(body);
    const info = record(value.client);
    const id = string(info.id).slice(0, 120);
    if (!/^[a-zA-Z0-9-]{8,120}$/.test(id))
      throw externalDebugFailure("invalid_command", "Invalid probe client id.");
    const received = Date.now();
    const sent = number(value.sent);
    const reported = Math.abs(sent - received) < 60_000 ? Math.min(sent, received) : received;
    const existing = this.clients.get(id);
    let issued: string | null = null;
    if (existing?.token) {
      if (!sameToken(existing.token, string(value.token))) throw new TokenMismatch();
    } else if (eligible && number(value.v) >= 2)
      issued = NodeCrypto.randomBytes(16).toString("hex");
    const client: Client = existing ?? {
      id,
      page: "",
      title: "",
      office: null,
      firstSeen: received,
      lastSeen: reported,
      pendingSyncs: 0,
      pendingRequests: 0,
      loadedAfterMs: null,
      droppedEvents: 0,
      touched: received,
      token: null,
      gate: false,
      channelAt: 0,
      deliveredThrough: 0,
      parked: null,
      queue: [],
      executing: null,
      uncertain: null,
      retired: false,
      allowance: RATE_BURST,
      refilled: received,
    };
    client.page = debugURL(string(info.page)).slice(0, 512);
    client.title = redactProbeText(string(info.title), 256);
    client.office = string(info.office) ? redactProbeText(string(info.office), 256) : null;
    client.pendingSyncs = count(info.pendingSyncs, 10_000);
    client.pendingRequests = count(info.pendingRequests, 10_000);
    client.loadedAfterMs = Number.isFinite(info.loadedAfter)
      ? Math.round(number(info.loadedAfter))
      : null;
    client.droppedEvents += count(value.dropped, 1_000_000_000);
    client.touched = received;
    // Page clock; events up to here have been sent.
    if (flushed) {
      client.lastSeen = reported;
      if (!value.backlog) client.deliveredThrough = reported;
    }
    if (typeof info.visible === "boolean") client.visible = info.visible;
    if (Number.isInteger(info.version)) client.probeVersion = count(info.version, 1000);
    client.gate = info.commands === true;
    if (issued) client.token = issued;
    this.clients.delete(id);
    this.clients.set(id, client);
    if (this.clients.size > 20) {
      // Prefer evicting an ineligible/non-channel client before an active command client.
      const values = [...this.clients.values()];
      const oldest =
        values.find((entry) => entry.id !== id && !entry.token) ??
        values.find((entry) => entry.id !== id && !entry.parked && !entry.executing) ??
        values[0]!;
      this.clients.delete(oldest.id);
      this.release(oldest);
    }
    return { value, client, issued, received };
  }
  // One page batch. The reply says whether any collector wants events, which switches the
  // page between idle and streaming, and whether this caller may open the command channel.
  ingest(
    body: unknown,
    eligible = true,
  ): { armed: boolean; channel: boolean; token?: string; reset?: boolean } {
    let contact: ReturnType<ProbeHub["contact"]>;
    try {
      contact = this.contact(body, eligible, true);
    } catch (cause) {
      if (cause instanceof TokenMismatch) return { armed: false, channel: eligible, reset: true };
      throw cause;
    }
    const { value, client, issued, received } = contact;
    if (this.armed) {
      const events = array(value.events)
        .slice(0, 500)
        .flatMap((raw) => normalizeProbeEvent(client.id, raw, received) ?? []);
      for (const collector of this.collectors.values()) {
        for (const event of events) collector.push(event, received);
      }
    }
    this.markDirty();
    this.notify();
    return { armed: this.armed, channel: eligible, ...(issued ? { token: issued } : {}) };
  }
  private reply(commands: ChannelReply["commands"], issued?: string | null) {
    return {
      armed: this.armed,
      channel: true,
      ...(issued ? { token: issued } : {}),
      commands,
    } satisfies ChannelReply;
  }
  // Completes a parked poll, with the next queued command when the page is free.
  private answer(client: Client, fallback: ChannelReply["commands"] | null) {
    const parked = client.parked;
    if (!parked) return;
    const next =
      client.executing || client.retired || client.uncertain ? null : client.queue.shift();
    if (!next && fallback === null) return;
    client.parked = null;
    clearTimeout(parked.timer);
    if (next) client.executing = next;
    parked.respond(this.reply(next ? [this.wire(next)] : (fallback ?? [])));
  }
  private wire(command: Command) {
    return {
      id: command.id,
      name: command.name,
      args: command.args,
      // Older installed pages use this budget for their own watchdog.
      timeoutMs: Math.max(100, command.deadline - Date.now() - 250),
    };
  }
  // Drops a page's channel state: an evicted or closed client can no longer answer.
  private release(client: Client) {
    const parked = client.parked;
    client.parked = null;
    if (parked) {
      clearTimeout(parked.timer);
      parked.respond(this.reply([]));
    }
    for (const command of [...client.queue, ...(client.executing ? [client.executing] : [])])
      command.finish({
        ok: false,
        clientId: client.id,
        durationMs: Date.now() - command.started,
        error: { code: "no_client", message: "The add-in page disconnected." },
      });
  }
  // One long poll from a page: takes its command results, then waits for work.
  private poll(body: unknown, respond: (status: number, reply: object) => void): () => void {
    let contact: ReturnType<ProbeHub["contact"]>;
    try {
      contact = this.contact(body, true, false);
    } catch (cause) {
      if (!(cause instanceof TokenMismatch)) throw cause;
      respond(409, { armed: false, channel: true, reset: true, commands: [] });
      return () => undefined;
    }
    const { value, client, issued, received } = contact;
    client.channelAt = received;
    // A newer poll replaces one the page has abandoned; commands go only to the live one.
    const stale = client.parked;
    if (stale) {
      client.parked = null;
      clearTimeout(stale.timer);
      stale.respond(this.reply([]));
    }
    for (const raw of array(value.results).slice(0, 8)) {
      const result = record(raw);
      const command = client.executing;
      if (client.uncertain?.id === string(result.id)) {
        // Older probes can acknowledge the watchdog deadline before work settles.
        if (record(result.error).code === "timeout") continue;
        if (client.uncertain.name === "reload" && result.ok === true) client.retired = true;
        client.uncertain = null;
        continue;
      }
      if (!command || command.id !== string(result.id)) continue;
      const error = record(result.error);
      command.finish(
        result.ok === true
          ? {
              ok: true,
              clientId: client.id,
              value: result.value,
              durationMs: received - command.started,
            }
          : {
              ok: false,
              clientId: client.id,
              durationMs: received - command.started,
              error: {
                code: redactProbeText(string(error.code), 80) || "failed",
                message: redactProbeText(string(error.message), 4000) || "The add-in page failed.",
              },
            },
      );
      if (result.ok === true && command.name === "reload") {
        // The page is reloading and will obtain a new client id; retire this old id immediately.
        client.retired = true;
      }
    }
    this.markDirty();
    this.notify();
    if (client.retired) {
      client.channelAt = 0;
      client.visible = false;
      this.release(client);
      respond(200, this.reply([]));
      return () => undefined;
    }
    const hold = Math.max(
      0,
      Math.min(
        CHANNEL_HOLD_MS,
        value.waitMs === undefined ? CHANNEL_HOLD_MS : number(value.waitMs),
      ),
    );
    const next = client.executing ? undefined : client.queue.shift();
    if (next) client.executing = next;
    if (next || issued || hold === 0) {
      respond(200, this.reply(next ? [this.wire(next)] : [], issued));
      return () => undefined;
    }
    const parked: Parked = {
      respond: (reply) => respond(200, reply),
      timer: setTimeout(() => {
        if (client.parked !== parked) return;
        client.parked = null;
        respond(200, this.reply([]));
      }, hold),
    };
    client.parked = parked;
    return () => {
      if (client.parked !== parked) return;
      client.parked = null;
      clearTimeout(parked.timer);
    };
  }
  private select(clientId: string | undefined, now: number): Client | ProbeCommandError {
    const capable = [...this.clients.values()].filter((client) => this.commandCapable(client, now));
    if (clientId !== undefined) {
      const client = capable.find((entry) => entry.id === clientId);
      return (
        client ?? {
          code: "no_client",
          message: this.clients.has(clientId)
            ? "That add-in page is not accepting commands. It must be served from localhost with the current probe; reload the add-in."
            : "That add-in page is not connected. List clients and choose a connected page.",
        }
      );
    }
    if (capable.length === 1) return capable[0]!;
    if (capable.length > 1)
      return {
        code: "ambiguous_client",
        message: `${capable.length} add-in pages accept commands. Pass clientId to choose one of ${capable.map((client) => client.id).join(", ")}.`,
      };
    const connected = this.connectedClients().filter((client) => client.connected).length;
    return {
      code: "no_client",
      message: connected
        ? 'A connected add-in page is not accepting commands. Commands need the page served from localhost (or the probe script tagged data-cinderdeck-commands="allow"); reload the add-in after updating.'
        : "No add-in page is connected. Install the probe hook, start the dev server and open the add-in task pane.",
    };
  }
  // Runs one built-in probe command in a page. Never throws: every failure is an outcome.
  command(request: ProbeCommandRequest): Promise<ProbeCommandOutcome> {
    const started = Date.now();
    const refuse = (clientId: string | null, error: ProbeCommandError) =>
      Promise.resolve<ProbeCommandOutcome>({ ok: false, clientId, durationMs: 0, error });
    const selected = this.select(request.clientId, started);
    if (!("id" in selected)) return refuse(null, selected);
    const client = selected;
    if (client.uncertain)
      return refuse(client.id, {
        code: "busy",
        message:
          "A previous command may still be running. Wait for it to finish or reload the add-in manually.",
      });
    if (client.queue.length >= MAX_QUEUED_PER_CLIENT || this.commands >= MAX_COMMANDS)
      return refuse(client.id, {
        code: "busy",
        message: "Too many commands are waiting for the add-in page. Retry shortly.",
      });
    client.allowance = Math.min(
      RATE_BURST,
      client.allowance + ((started - client.refilled) / 1000) * RATE_PER_SECOND,
    );
    client.refilled = started;
    if (client.allowance < 1)
      return refuse(client.id, {
        code: "rate_limited",
        message: "Commands are arriving too quickly for this add-in page. Retry shortly.",
      });
    client.allowance -= 1;
    const timeout = Math.max(
      100,
      Math.min(COMMAND_MAX_MS, request.timeoutMs ?? COMMAND_DEFAULT_MS),
    );
    return new Promise((resolve) => {
      let finished = false;
      const command: Command = {
        id: NodeCrypto.randomBytes(8).toString("hex"),
        name: request.name,
        args: request.args ?? {},
        started,
        deadline: started + timeout,
        timer: setTimeout(
          () =>
            command.finish({
              ok: false,
              clientId: client.id,
              durationMs: Date.now() - started,
              error: {
                code: "timeout",
                message: `The add-in page did not answer within ${timeout} ms.`,
              },
            }),
          timeout,
        ),
        finish: (outcome) => {
          if (finished) return;
          finished = true;
          clearTimeout(command.timer);
          this.commands -= 1;
          if (client.executing === command) {
            client.executing = null;
            if (
              !outcome.ok &&
              (outcome.error.code === "timeout" || outcome.error.code === "no_client") &&
              (command.name === "eval" || command.name === "reload")
            ) {
              client.uncertain = { id: command.id, name: command.name };
              outcome = {
                ...outcome,
                error: {
                  code: "outcome_unknown",
                  message:
                    "The page did not confirm completion. The command may still have effects. Check the workbook before retrying.",
                },
              };
              for (const waiting of client.queue.splice(0))
                waiting.finish({
                  ok: false,
                  clientId: client.id,
                  durationMs: Date.now() - waiting.started,
                  error: {
                    code: "busy",
                    message: "A preceding command may still be running. This command was not sent.",
                  },
                });
            }
          } else {
            const index = client.queue.indexOf(command);
            if (index >= 0) client.queue.splice(index, 1);
          }
          resolve(outcome);
          this.answer(client, null);
        },
      };
      this.commands += 1;
      client.queue.push(command);
      this.answer(client, null);
    });
  }
  // Asks every command-capable page to send its queued events now.
  async flush(timeoutMs: number): Promise<void> {
    const now = Date.now();
    await Promise.all(
      [...this.clients.values()]
        .filter((client) => this.commandCapable(client, now))
        .map((client) => this.command({ clientId: client.id, name: "flush", timeoutMs })),
    );
  }
  private handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
    const remote = request.socket.remoteAddress ?? "";
    const path = (request.url ?? "").split("?")[0];
    const reply = (status: number, body = "", type = "text/plain; charset=utf-8") => {
      if (response.writableEnded) return;
      response.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(body);
    };
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) return reply(403);
    if (request.method === "GET" && path === EXCEL_PROBE_SCRIPT_PATH)
      return reply(200, EXCEL_PROBE_SCRIPT, "text/javascript; charset=utf-8");
    const channel = path === EXCEL_PROBE_CHANNEL_PATH;
    if (request.method !== "POST" || (path !== EXCEL_PROBE_EVENTS_PATH && !channel))
      return reply(404);
    if (request.headers[EXCEL_PROBE_HEADER] !== "1") return reply(403);
    const eligible = channelEligible(request.headers);
    if (channel && !eligible) return reply(403);
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reply(413);
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => {
      if (size > MAX_BODY) return;
      try {
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!channel) {
          const result = this.ingest(body, eligible);
          return reply(result.reset ? 409 : 200, JSON.stringify(result), "application/json");
        }
        const abandon = this.poll(body, (status, value) =>
          reply(status, JSON.stringify(value), "application/json"),
        );
        response.once("close", abandon);
      } catch {
        reply(400);
      }
    });
  }
}
