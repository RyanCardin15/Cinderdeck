// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-fetch-in-effect -- The local HTTP listener tracks long polls and compares wall-clock timestamps with add-in telemetry.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  EXCEL_PROBE_CHANNEL_PATH,
  EXCEL_PROBE_DEFAULT_PORT,
  EXCEL_PROBE_EVENTS_PATH,
  EXCEL_PROBE_HEADER,
  EXCEL_PROBE_SCRIPT_PATH,
  ProbeStatus,
  type ExcelProbeStreamEvent,
} from "@t3tools/contracts/excel";
import {
  ProbeHub,
  RING_BUFFER_CAPACITY,
  RingBuffer,
  channelEligible,
  distribution,
  normalizeProbeEvent,
  summarize,
} from "./ExcelProbe.ts";
import { EXCEL_PROBE_SCRIPT } from "./ExcelProbeScript.ts";
import { detectProbeSetup } from "./ExcelProbeSetup.ts";

const activeHubs: ProbeHub[] = [];
const activeServers: NodeHttp.Server[] = [];

afterEach(async () => {
  while (activeHubs.length > 0) activeHubs.pop()!.close();
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

function createHub(port = 0): ProbeHub {
  const hub = new ProbeHub(port);
  activeHubs.push(hub);
  return hub;
}

describe("RingBuffer", () => {
  it("stores items in FIFO order and evicts oldest slots in O(1) when full", () => {
    const ring = new RingBuffer<number>(4);
    expect(ring.push(1)).toBe(false);
    expect(ring.push(2)).toBe(false);
    expect(ring.push(3)).toBe(false);
    expect(ring.push(4)).toBe(false);
    expect(ring.size).toBe(4);
    expect(ring.push(5)).toBe(true);
    expect(ring.push(6)).toBe(true);
    expect(ring.size).toBe(4);
    expect(ring.toArray()).toEqual([3, 4, 5, 6]);
    expect(ring.filter((n) => n > 3, 2)).toEqual([4, 5]);
    ring.clear();
    expect(ring.size).toBe(0);
    expect(ring.toArray()).toEqual([]);
  });

  it("defaults to 4096 slots", () => {
    const ring = new RingBuffer<number>();
    expect(ring.capacity).toBe(4096);
    expect(RING_BUFFER_CAPACITY).toBe(4096);
  });
});

describe("distribution and summarize", () => {
  it("computes nearest-rank p50, p95, p99, min, max, mean, total", () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    const stats = distribution(values);
    expect(stats).toEqual({
      count: 100,
      total: 5050,
      min: 1,
      p50: 50,
      p95: 95,
      p99: 99,
      max: 100,
      mean: 50.5,
    });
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
  });

  it("redacts secrets and strips query strings in normalizeProbeEvent", () => {
    const now = 1_700_000_000_000;
    const ev = normalizeProbeEvent(
      "client-12345678",
      {
        k: "fetch",
        t0: now - 40,
        t1: now,
        n: "https://user:pass@api.example.com/v1/sheet?token=secret#frag",
        x: "GET Bearer super-secret-token",
        s: 200,
        ok: true,
        b: 1024,
      },
      now,
    );
    expect(ev).not.toBeNull();
    expect(ev?.name).toBe("https://api.example.com/v1/sheet");
    expect(ev?.detail).toBe("GET Bearer [redacted]");
    expect(ev?.duration).toBe(40);
    expect(ev?.bytes).toBe(1024);
    const consoleEvent = normalizeProbeEvent(
      "client-12345678",
      {
        k: "console",
        t: now,
        x: '{"password":"two words","refreshToken":"more words","apiKey":"another"}',
      },
      now,
    );
    expect(consoleEvent?.detail).toBe(
      '{"password":[redacted],"refreshToken":[redacted],"apiKey":[redacted]}',
    );

    // Implausible timestamp (>24h away) is rejected
    expect(normalizeProbeEvent("client-12345678", { k: "mark", t: now - 48 * 3600_000 }, now)).toBe(
      null,
    );
  });

  it("summarizes runs, syncs, requests, resources, errors, jank, and measures", () => {
    const now = 1_700_000_000_000;
    const summary = summarize([
      { sequence: 1, client: "c1", kind: "run", start: now, end: now + 50, ok: true },
      { sequence: 2, client: "c1", kind: "sync", start: now, end: now + 20, ok: true },
      { sequence: 3, client: "c1", kind: "sync", start: now, end: now + 30, ok: false },
      { sequence: 4, client: "c1", kind: "fetch", start: now, end: now + 100, ok: true },
      { sequence: 5, client: "c1", kind: "resource", start: now, end: now + 10, bytes: 2048 },
      { sequence: 6, client: "c1", kind: "error", start: now, level: "error", detail: "boom" },
      { sequence: 7, client: "c1", kind: "console", start: now, level: "warning", detail: "warn" },
      { sequence: 8, client: "c1", kind: "jank", start: now, end: now + 75 },
      { sequence: 9, client: "c1", kind: "measure", start: now, end: now + 15, name: "recalc" },
    ]);
    expect(summary.runs.count).toBe(1);
    expect(summary.syncs.count).toBe(2);
    expect(summary.syncFailures).toBe(1);
    expect(summary.requests.count).toBe(1);
    expect(summary.resources).toBe(1);
    expect(summary.transferBytes).toBe(2048);
    expect(summary.errors).toBe(1);
    expect(summary.warnings).toBe(1);
    expect(summary.jank.p99).toBe(75);
    expect(summary.measures).toHaveLength(1);
    expect(summary.measures[0]?.name).toBe("recalc");
  });
});

describe("ProbeHub HTTP, batching, and port fallback", () => {
  it.live(
    "serves the v2 probe script, enforces headers, ingests events, and batches subscriber updates",
    () =>
      Effect.gen(function* () {
        const hub = createHub(0);
        yield* Effect.promise(() => hub.ensureListening());
        const base = `http://127.0.0.1:${hub.listeningPort}`;

        const scriptRes = yield* Effect.promise(() => fetch(`${base}${EXCEL_PROBE_SCRIPT_PATH}`));
        expect(scriptRes.status).toBe(200);
        const scriptText = yield* Effect.promise(() => scriptRes.text());
        expect(scriptText).toBe(EXCEL_PROBE_SCRIPT);
        expect(scriptText).toContain("var VERSION = 2");
        expect(scriptText).toContain("longtask");
        expect(scriptText).toContain("//# sourceURL=cinderdeck-excel-probe.js");

        // Rejects missing header
        const noHeader = yield* Effect.promise(() =>
          fetch(`${base}${EXCEL_PROBE_EVENTS_PATH}`, {
            method: "POST",
            body: "{}",
          }),
        );
        expect(noHeader.status).toBe(403);

        const received: ExcelProbeStreamEvent[] = [];
        const unsub = hub.subscribe("actor-a", 0, (ev) => received.push(ev));
        expect(received).toHaveLength(1);
        expect(received[0]?.type).toBe("snapshot");

        hub.arm("actor-a");
        const now = yield* Clock.currentTimeMillis;
        const postRes = yield* Effect.promise(() =>
          fetch(`${base}${EXCEL_PROBE_EVENTS_PATH}`, {
            method: "POST",
            headers: { [EXCEL_PROBE_HEADER]: "1", "content-type": "text/plain" },
            body: JSON.stringify({
              v: 2,
              sent: now,
              dropped: 0,
              client: {
                id: "client-aaaaaaaa",
                page: "https://localhost:3000/taskpane.html?token=xyz",
                title: "My Add-in",
                office: "Excel Mac 16.90",
                loadedAfter: 42,
                pendingSyncs: 0,
                pendingRequests: 0,
              },
              events: [
                { k: "sync", t0: now - 12, t1: now, n: "run 1", c: 3, ok: true },
                { k: "measure", t0: now - 25, t1: now, n: "validate-sheet" },
              ],
            }),
          }),
        );
        expect(postRes.status).toBe(200);
        // A version-2 loopback page is also offered the command channel and its token.
        expect(yield* Effect.promise(() => postRes.json())).toEqual({
          armed: true,
          channel: true,
          token: expect.stringMatching(/^[0-9a-f]{32}$/),
        });

        hub.flushBatches();
        expect(received.length).toBeGreaterThanOrEqual(2);
        const frame = received.at(-1)!;
        expect(frame.type).toBe("batch");
        expect(frame.events).toHaveLength(2);
        expect(frame.status.clients[0]?.page).toBe("https://localhost:3000/taskpane.html");
        expect(frame.status.summary.syncs.count).toBe(1);
        expect(frame.diagnostics).toMatchObject({ roundTrips: 1, findings: [] });
        // Nothing changed, so the next tick sends nothing.
        const delivered = received.length;
        hub.flushBatches();
        expect(received).toHaveLength(delivered);
        unsub();
      }),
  );

  it("falls back to the next free port on EADDRINUSE", async () => {
    const blocker = NodeHttp.createServer((_req, res) => res.end("busy"));
    activeServers.push(blocker);
    const blockedPort = await new Promise<number>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => {
        const addr = blocker.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    const hub = createHub(blockedPort);
    await hub.ensureListening();
    expect(hub.listeningPort).toBeGreaterThan(blockedPort);
    expect(hub.listeningPort).toBeLessThanOrEqual(blockedPort + 10);
  });

  it.live("resets stream cursors on rearm and reports client changes to idle subscribers", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const hub = createHub(0);
      const active: ExcelProbeStreamEvent[] = [],
        idle: ExcelProbeStreamEvent[] = [];
      hub.arm("a");
      hub.subscribe("a", 0, (event) => active.push(event));
      hub.subscribe("b", 0, (event) => idle.push(event));
      const emit = (name: string) =>
        hub.ingest({
          client: { id: "page-123456" },
          events: [{ k: "mark", t: now, n: name }],
        });
      emit("old");
      hub.flushBatches();
      expect(idle).toHaveLength(2);
      hub.disarm("a");
      hub.arm("a");
      emit("fresh");
      hub.flushBatches();
      expect(active.at(-1)?.events.map((event) => event.name)).toEqual(["fresh"]);
    }),
  );

  it("keeps collection open until both manual capture and all benchmarks finish", () => {
    const hub = createHub(0);
    const release1 = hub.retain("a");
    const release2 = hub.retain("a");
    release1();
    expect(hub.isArmed("a")).toBe(true);
    hub.arm("a");
    release2();
    expect(hub.isArmed("a")).toBe(true);
    hub.disarm("a");
    expect(hub.isArmed("a")).toBe(false);
  });

  it("does not expose a separate telemetry stream on the probe listener", async () => {
    const hub = createHub(0);
    await hub.ensureListening();
    const res = await fetch(
      `http://127.0.0.1:${hub.listeningPort}/__cinderdeck/excel-probe/stream`,
    );
    expect(res.status).toBe(404);
  });
  it("closes a listener even when binding has not finished", async () => {
    const hub = createHub(0);
    const started = hub.ensureListening();
    hub.close();
    await expect(started).rejects.toBeDefined();
    await expect(hub.ensureListening()).rejects.toBeDefined();
  });
});

describe("detectProbeSetup", () => {
  it("detects bundler, manifests, entries, and existing proxy/loader hooks", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "excel-probe-setup-"));
    try {
      await NodeFSP.mkdir(NodePath.join(dir, "src/taskpane"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(dir, "vite.config.ts"),
        `export default { server: { proxy: { "/__cinderdeck": { target: "http://127.0.0.1:47823" } } } };`,
      );
      await NodeFSP.writeFile(
        NodePath.join(dir, "src/taskpane/taskpane.html"),
        `<head><script src="/__cinderdeck/excel-probe.js" defer></script></head>`,
      );
      await NodeFSP.writeFile(NodePath.join(dir, "manifest.xml"), `<OfficeApp />`);

      const setup = await detectProbeSetup(dir, 47823);
      expect(setup.bundler).toBe("vite");
      expect(setup.configFile).toBe("vite.config.ts");
      expect(setup.manifests).toEqual(["manifest.xml"]);
      expect(setup.proxyConfigured).toBe(true);
      expect(setup.loaderInstalled).toBe(true);
      expect(setup.entryFiles).toContain("src/taskpane/taskpane.html");
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("detects next.js and esbuild projects when no webpack/vite config exists", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "excel-probe-next-"));
    try {
      await NodeFSP.writeFile(NodePath.join(dir, "next.config.mjs"), `export default {};`);
      const setup = await detectProbeSetup(dir, 47825);
      expect(setup.bundler).toBe("next");
      expect(setup.proxyConfigured).toBe(false);
      expect(setup.proxySnippet).toContain("47825");
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

const isProbeStatus = Schema.is(ProbeStatus);
const client = {
  id: "client-0001-page",
  page: "https://localhost:3000/taskpane.html?token=secret",
  title: "Contoso",
  office: "Excel Mac 16.90",
  pendingSyncs: 1,
  pendingRequests: 0,
  loadedAfter: 120,
};
const batch = (events: unknown[], extra: Record<string, unknown> = {}) => ({
  v: 1,
  dropped: 0,
  client,
  events,
  ...extra,
});
type Reply = {
  status: number;
  body: {
    armed?: boolean;
    channel?: boolean;
    token?: string;
    reset?: boolean;
    commands?: Array<{ id: string; name: string; args: unknown; timeoutMs: number }>;
  };
};
// A plain HTTP post, so a test controls exactly which headers the listener sees.
const post = (
  hub: ProbeHub,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const request = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: hub.listeningPort,
        path,
        method: "POST",
        headers: {
          "x-cinderdeck-probe": "1",
          "content-type": "text/plain",
          "content-length": Buffer.byteLength(text),
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: response.statusCode ?? 0, body: raw ? JSON.parse(raw) : {} });
        });
      },
    );
    request.on("error", reject);
    request.end(text);
  });
// Sends a long poll and resolves once the hub holds it: the hub notifies at each page
// contact, before it parks the poll in the same turn.
const park = async (hub: ProbeHub, poll: () => Promise<Reply>) => {
  const arrived = hub.waitForIngest(30_000);
  const reply = poll();
  await arrived;
  return { reply };
};
// A version-2 page as the listener sees it: it announces itself, receives a token, and
// then polls the command channel.
async function connectPage(hub: ProbeHub, id: string, info: Record<string, unknown> = {}) {
  const page = { ...client, id, commands: true, version: 2, visible: true, ...info };
  const hello = await post(hub, EXCEL_PROBE_EVENTS_PATH, {
    v: 2,
    dropped: 0,
    client: page,
    events: [],
  });
  const token = hello.body.token;
  const poll = (extra: Record<string, unknown> = {}) =>
    post(hub, EXCEL_PROBE_CHANNEL_PATH, {
      v: 2,
      token,
      client: page,
      waitMs: 0,
      ...extra,
    });
  return { hello, token, poll };
}
const withHub = async (run: (hub: ProbeHub) => Promise<void>) => {
  const hub = new ProbeHub(0);
  try {
    await hub.ensureListening();
    await run(hub);
  } finally {
    hub.close();
  }
};

describe("Excel add-in probe", () => {
  it.live("collects only for armed threads and normalizes untrusted page events", () =>
    Effect.gen(function* () {
      const hub = new ProbeHub(EXCEL_PROBE_DEFAULT_PORT);
      // The hub drops page times far from its own clock.
      const now = yield* Clock.currentTimeMillis;
      const sync = { k: "sync", t0: now - 200, t1: now - 80, c: 12, ok: true, n: "run 1" };
      expect(hub.ingest(batch([sync]))).toEqual({ armed: false, channel: true });
      expect(hub.status("thread-a").clients[0]).toMatchObject({
        page: "https://localhost:3000/taskpane.html",
        office: "Excel Mac 16.90",
        pendingSyncs: 1,
        connected: true,
        commands: false,
      });
      hub.arm("thread-a");
      expect(
        hub.ingest(
          batch([
            sync,
            {
              k: "fetch",
              t0: now - 70,
              t1: now - 10,
              n: "https://graph.microsoft.com/v1.0/me?access_token=secret#x",
              x: "GET",
              s: 401,
              ok: false,
            },
            { k: "console", t: now, l: "error", x: "Failed with Bearer abc.def.ghi" },
            { k: "measure", t0: now - 300, t1: now - 50, n: "validate" },
            {
              k: "resource",
              t0: now - 900,
              t1: now - 600,
              n: "https://localhost:3000/taskpane.js",
              b: 512000,
              x: "script ttfb=20 download=280",
            },
            { k: "bogus", t: now },
            { k: "sync", t: 5 },
          ]),
        ),
      ).toEqual({ armed: true, channel: true });
      const { events, cursor } = hub.read("thread-a", 0, 100);
      expect(cursor).toBe(5);
      expect(events.map((event) => event.kind)).toEqual([
        "sync",
        "fetch",
        "console",
        "measure",
        "resource",
      ]);
      expect(events[1]).toMatchObject({
        name: "https://graph.microsoft.com/v1.0/me",
        status: 401,
        ok: false,
      });
      expect(JSON.stringify(events)).not.toContain("secret");
      expect(JSON.stringify(events)).not.toContain("abc.def");
      expect(hub.read("thread-b", 0, 100)).toEqual({ events: [], cursor: 0 });
      const status = hub.status("thread-a");
      expect(isProbeStatus(status)).toBe(true);
      expect(status.summary).toMatchObject({
        syncs: { count: 1, p50: 120 },
        requestFailures: 1,
        errors: 1,
        transferBytes: 512000,
        measures: [expect.objectContaining({ name: "validate", p50: 250 })],
      });
      expect(hub.read("thread-a", 3, 100, ["measure"]).events.map((event) => event.kind)).toEqual([
        "measure",
      ]);
      // A filtered read that matches nothing still moves the cursor past what it scanned.
      expect(hub.read("thread-a", 0, 100, ["jank"])).toEqual({ events: [], cursor: 5 });
      expect(() => hub.ingest({ client: { id: "x" }, events: [] })).toThrow();
      hub.disarm("thread-a");
      expect(hub.ingest(batch([sync]))).toEqual({ armed: false, channel: true });
    }),
  );

  it.live("keeps what a sync queued, where it was called and why it failed, without secrets", () =>
    Effect.gen(function* () {
      const hub = new ProbeHub(EXCEL_PROBE_DEFAULT_PORT);
      // The hub drops page times far from its own clock.
      const now = yield* Clock.currentTimeMillis;
      hub.arm("thread-a");
      hub.ingest(
        batch([
          {
            k: "sync",
            t0: now - 90,
            t1: now - 40,
            ok: false,
            r: 7,
            st: "loadRows@https://user:pw@localhost:3000/taskpane.js?sig=secret#frag:120:18",
            a: {
              total: 60,
              reads: 55,
              writes: 5,
              methods: 52,
              loadAll: 1,
              top: [{ name: "Worksheet.getCell", count: 52 }, { name: "", count: 3 }, "junk"],
            },
            d: {
              code: "ItemNotFound",
              message: "The requested resource doesn't exist. Bearer abc.def.ghi",
              location: "Worksheet.getItem",
              statement: 'var sheet = context.workbook.worksheets.getItem("Missing");',
              surrounding: ["var a = 1;", 42, "sheet.load();"],
            },
          },
          { k: "sync", t0: now - 30, t1: now - 20, r: -1, st: "not a call site", a: "x", d: {} },
        ]),
      );
      const [failed, plain] = hub.read("thread-a", 0, 10).events;
      expect(failed).toMatchObject({
        run: 7,
        site: "loadRows@https://localhost:3000/taskpane.js:120:18",
        actions: {
          total: 60,
          reads: 55,
          writes: 5,
          methods: 52,
          loadAll: 1,
          top: [{ name: "Worksheet.getCell", count: 52 }],
        },
        debug: {
          code: "ItemNotFound",
          location: "Worksheet.getItem",
          surrounding: ["var a = 1;", "sheet.load();"],
        },
      });
      expect(JSON.stringify(failed)).not.toContain("abc.def");
      expect(JSON.stringify(failed)).not.toContain("secret");
      expect(plain).toMatchObject({ site: "not a call site" });
      expect(plain).not.toHaveProperty("run");
      expect(plain).not.toHaveProperty("actions");
      expect(plain).not.toHaveProperty("debug");
      expect(isProbeStatus(hub.status("thread-a"))).toBe(true);
    }),
  );

  it.live("reviews an armed thread's Office.js usage and nothing for other threads", () =>
    Effect.gen(function* () {
      const hub = new ProbeHub(0);
      // The hub drops page times far from its own clock.
      const now = yield* Clock.currentTimeMillis;
      expect(hub.diagnostics("thread-a")).toBeNull();
      hub.arm("thread-a");
      expect(hub.diagnostics("thread-a")).toMatchObject({
        score: null,
        roundTrips: 0,
        findings: [],
      });
      hub.ingest(
        batch(
          Array.from({ length: 6 }, (_, index) => ({
            k: "sync",
            t0: now - 600 + index * 100,
            t1: now - 560 + index * 100,
            r: 1,
            st: "fill@https://localhost:3000/taskpane.js:40:9",
            a: { total: 1, reads: 0, writes: 1, methods: 0, loadAll: 0, top: [] },
          })),
        ),
      );
      expect(hub.diagnostics("thread-a")).toMatchObject({
        roundTrips: 6,
        wastedRoundTrips: 5,
        findings: [{ rule: "sync-in-loop", count: 6, firstSequence: 1, lastSequence: 6 }],
      });
      expect(hub.diagnostics("thread-b")).toBeNull();
    }),
  );

  it("serves the probe on loopback and refuses cross-site posts without its header", async () => {
    const hub = new ProbeHub(0);
    try {
      await hub.ensureListening();
      const base = `http://127.0.0.1:${hub.listeningPort}`;
      const script = await fetch(base + EXCEL_PROBE_SCRIPT_PATH);
      expect(script.headers.get("content-type")).toContain("javascript");
      const source = await script.text();
      expect(source).toContain("__cinderdeckProbe");
      // The embedded probe must stay parseable browser JavaScript.
      expect(() => new Function(source)).not.toThrow();
      const body = JSON.stringify(batch([]));
      expect((await fetch(base + EXCEL_PROBE_EVENTS_PATH, { method: "POST", body })).status).toBe(
        403,
      );
      hub.arm("thread-a");
      const accepted = await fetch(base + EXCEL_PROBE_EVENTS_PATH, {
        method: "POST",
        body,
        headers: { "x-cinderdeck-probe": "1" },
      });
      expect(await accepted.json()).toEqual({ armed: true, channel: true });
      expect(
        (
          await fetch(base + EXCEL_PROBE_EVENTS_PATH, {
            method: "POST",
            body: "x".repeat(600_000),
            headers: { "x-cinderdeck-probe": "1" },
          }).catch(() => ({ status: 413 }))
        ).status,
      ).toBe(413);
      expect(hub.activity()).toMatchObject({ clients: 1, pending: 1 });
    } finally {
      hub.close();
    }
  });

  it("wakes a waiting caller as soon as a page reports in", async () => {
    const hub = new ProbeHub(0);
    expect(await hub.waitForClient(30)).toBe(false);
    // Far longer than the test may run: only the page's report can end this wait.
    const waiting = hub.waitForClient(600_000);
    hub.ingest(batch([]));
    expect(await waiting).toBe(true);
    // Already connected: no wait at all.
    expect(await hub.waitForClient(600_000)).toBe(true);
  });
});

describe("Excel add-in command channel", () => {
  it("offers the channel only to a page that this Mac's loopback is serving", () => {
    const headers = (extra: Record<string, string>) => ({ host: "localhost:3000", ...extra });
    expect(channelEligible(headers({}))).toBe(true);
    expect(channelEligible({ host: "127.0.0.1:47823" })).toBe(true);
    expect(channelEligible({ host: "[::1]:47823" })).toBe(true);
    expect(channelEligible(headers({ origin: "https://localhost:3000" }))).toBe(true);
    expect(channelEligible(headers({ "sec-fetch-site": "same-origin" }))).toBe(true);
    // A rebound DNS name reaches the listener with its own name in Host.
    expect(channelEligible({ host: "attacker.example:47823" })).toBe(false);
    expect(channelEligible({ host: "localhost.attacker.example" })).toBe(false);
    expect(channelEligible({})).toBe(false);
    expect(channelEligible(headers({ origin: "https://attacker.example" }))).toBe(false);
    expect(channelEligible(headers({ origin: "null" }))).toBe(false);
    expect(channelEligible(headers({ "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(channelEligible(headers({ "sec-fetch-site": "same-site" }))).toBe(false);
  });

  it("issues one token to a version-2 loopback page and resets a caller without it", () =>
    withHub(async (hub) => {
      const { hello, token, poll } = await connectPage(hub, "client-0002-page");
      expect(hello.status).toBe(200);
      expect(hello.body).toMatchObject({ armed: false, channel: true });
      expect(token).toMatch(/^[0-9a-f]{32}$/);
      const page = { ...client, id: "client-0002-page", commands: true, version: 2 };
      const again = { v: 2, dropped: 0, client: page, events: [] };
      // The same page id without the token is someone else, or a page that reloaded.
      const stranger = await post(hub, EXCEL_PROBE_EVENTS_PATH, again);
      expect(stranger.status).toBe(409);
      expect(stranger.body).toMatchObject({ reset: true });
      expect(stranger.body.token).toBeUndefined();
      expect(
        (await post(hub, EXCEL_PROBE_CHANNEL_PATH, { ...again, token: "0".repeat(32) })).status,
      ).toBe(409);
      const known = await post(hub, EXCEL_PROBE_EVENTS_PATH, { ...again, token });
      expect(known.status).toBe(200);
      expect(known.body.token).toBeUndefined();
      expect((await poll()).body).toEqual({ armed: false, channel: true, commands: [] });
    }));

  it("refuses the channel to cross-site callers and gives them no token", () =>
    withHub(async (hub) => {
      const page = { ...client, id: "client-0003-page", commands: true, version: 2 };
      const body = { v: 2, dropped: 0, client: page, events: [] };
      for (const headers of [
        { origin: "https://attacker.example" },
        { host: "attacker.example" },
        { "sec-fetch-site": "cross-site" },
      ]) {
        expect((await post(hub, EXCEL_PROBE_CHANNEL_PATH, body, headers)).status).toBe(403);
        // Events are still accepted, as from any proxied dev server, but without a token.
        const reported = await post(hub, EXCEL_PROBE_EVENTS_PATH, body, headers);
        expect(reported.status).toBe(200);
        expect(reported.body).toEqual({ armed: false, channel: false });
      }
      expect(hub.connectedClients()[0]).toMatchObject({ id: "client-0003-page", commands: false });
      expect(await hub.command({ name: "ping" })).toMatchObject({
        ok: false,
        clientId: null,
        error: { code: "no_client" },
      });
      // A first contact on the channel itself is answered at once with the token.
      const first = await post(hub, EXCEL_PROBE_CHANNEL_PATH, {
        ...body,
        client: { ...page, id: "client-0004-page" },
        waitMs: 5000,
      });
      expect(first.body.token).toMatch(/^[0-9a-f]{32}$/);
    }));

  it("hands commands to the page's long poll one at a time and returns its answers", () =>
    withHub(async (hub) => {
      const { poll } = await connectPage(hub, "client-0005-page");
      const { reply: parked } = await park(hub, () => poll({ waitMs: 5000 }));
      const first = hub.command({ name: "readRange", args: { address: "A1:B2" } });
      const second = hub.command({ name: "ping" });
      const delivered = (await parked).body.commands ?? [];
      expect(delivered).toMatchObject([{ name: "readRange", args: { address: "A1:B2" } }]);
      expect(delivered[0]!.timeoutMs).toBeGreaterThan(1000);
      // The page is busy with the first command, so a poll without its result gets nothing.
      expect((await poll()).body.commands).toEqual([]);
      const next = await poll({
        results: [{ id: delivered[0]!.id, ok: true, value: { values: [[1, 2]] }, ms: 4 }],
      });
      expect(await first).toMatchObject({
        ok: true,
        clientId: "client-0005-page",
        value: { values: [[1, 2]] },
      });
      expect(next.body.commands).toMatchObject([{ name: "ping", args: {} }]);
      await poll({
        results: [
          { id: "not-the-command", ok: true, value: "forged" },
          {
            id: next.body.commands![0]!.id,
            ok: false,
            error: { code: "ItemNotFound", message: "No such sheet. Bearer abc.def.ghi" },
          },
        ],
      });
      const failed = await second;
      expect(failed).toMatchObject({
        ok: false,
        clientId: "client-0005-page",
        error: { code: "ItemNotFound" },
      });
      expect(JSON.stringify(failed)).not.toContain("abc.def");
    }));

  it("tells a parked page at once when collection starts", () =>
    withHub(async (hub) => {
      const { poll } = await connectPage(hub, "client-0006-page");
      const { reply: parked } = await park(hub, () => poll({ waitMs: 5000 }));
      hub.arm("thread-a");
      // Queued after arming: it would ride on the parked poll had arming not answered it.
      const later = hub.command({ name: "ping", timeoutMs: 100 });
      expect((await parked).body).toEqual({ armed: true, channel: true, commands: [] });
      expect(await later).toMatchObject({ ok: false, error: { code: "timeout" } });
    }));

  it("asks which page even when only one is visible", () =>
    withHub(async (hub) => {
      expect(await hub.command({ name: "ping" })).toMatchObject({
        ok: false,
        clientId: null,
        durationMs: 0,
        error: { code: "no_client" },
      });
      const shown = await connectPage(hub, "client-0007-shown");
      const hidden = await connectPage(hub, "client-0008-hidden", { visible: false });
      await shown.poll();
      await hidden.poll();
      expect(await hub.command({ name: "eval" })).toMatchObject({
        error: {
          code: "ambiguous_client",
          message: expect.stringMatching(/client-0007-shown.*client-0008-hidden/),
        },
      });
      const toShown = hub.command({ clientId: "client-0007-shown", name: "ping", timeoutMs: 2000 });
      expect((await shown.poll()).body.commands).toMatchObject([{ name: "ping" }]);
      const toHidden = hub.command({
        clientId: "client-0008-hidden",
        name: "domSummary",
        timeoutMs: 2000,
      });
      expect((await hidden.poll()).body.commands).toMatchObject([{ name: "domSummary" }]);
      expect(await hub.command({ clientId: "client-9999-gone", name: "ping" })).toMatchObject({
        ok: false,
        error: { code: "no_client" },
      });
      const other = await connectPage(hub, "client-0009-shown");
      await other.poll();
      expect(await hub.command({ name: "ping" })).toMatchObject({
        ok: false,
        clientId: null,
        error: { code: "ambiguous_client" },
      });
      // Closing the listener answers what was still waiting instead of leaving it hanging.
      hub.close();
      expect(await toShown).toMatchObject({ ok: false, error: { code: "no_client" } });
      expect(await toHidden).toMatchObject({ ok: false, error: { code: "no_client" } });
    }));

  it("quarantines delivered evaluations until the page confirms completion", () =>
    withHub(async (hub) => {
      const { poll } = await connectPage(hub, "client-uncertain");
      await poll();
      const call = hub.command({ name: "eval", timeoutMs: 150 });
      const command = (await poll()).body.commands![0]!;
      const later = hub.command({ name: "reload" });
      expect(await call).toMatchObject({ error: { code: "outcome_unknown" } });
      expect(await later).toMatchObject({ error: { code: "busy" } });
      expect(await hub.command({ name: "eval" })).toMatchObject({ error: { code: "busy" } });
      await poll({ results: [{ id: command.id, ok: true }] });
      const retry = hub.command({ name: "ping" });
      const ping = (await poll()).body.commands![0]!;
      await poll({ results: [{ id: ping.id, ok: true }] });
      expect(await retry).toMatchObject({ ok: true });
    }));

  it("times out a page that never answers and bounds what may wait for it", () =>
    withHub(async (hub) => {
      const { poll } = await connectPage(hub, "client-0010-page");
      await poll();
      const waiting = Array.from({ length: 8 }, () =>
        hub.command({ name: "ping", timeoutMs: 150 }),
      );
      expect(await hub.command({ name: "ping" })).toMatchObject({
        ok: false,
        clientId: "client-0010-page",
        error: { code: "busy" },
      });
      const outcomes = await Promise.all(waiting);
      expect(outcomes.map((outcome) => (outcome.ok ? "ok" : outcome.error.code))).toEqual(
        Array.from({ length: 8 }, () => "timeout"),
      );
      // A timed-out command frees its place.
      const retry = hub.command({ name: "ping", timeoutMs: 2000 });
      const delivered = await poll();
      expect(delivered.body.commands).toMatchObject([{ name: "ping" }]);
      await poll({ results: [{ id: delivered.body.commands![0]!.id, ok: true, value: "pong" }] });
      expect(await retry).toMatchObject({ ok: true, value: "pong" });
    }));

  it("requires explicit targeting and retires a page before dispatching anything after reload", () =>
    withHub(async (hub) => {
      const ghost = await connectPage(hub, "client-0011-ghost");
      await ghost.poll();
      const fresh = await connectPage(hub, "client-0012-fresh");
      // Fresh page parks a long-poll while the ghost client is no longer parked.
      const { reply: parked } = await park(hub, () => fresh.poll({ waitMs: 2000 }));
      expect(await hub.command({ name: "reload" })).toMatchObject({
        error: { code: "ambiguous_client" },
      });
      const cmd = hub.command({ clientId: "client-0012-fresh", name: "ping", timeoutMs: 2000 });
      const delivered = await parked;
      expect(delivered.body.commands).toMatchObject([{ name: "ping" }]);
      await fresh.poll({
        results: [{ id: delivered.body.commands![0]!.id, ok: true, value: "pong" }],
      });
      expect(await cmd).toMatchObject({ ok: true, clientId: "client-0012-fresh", value: "pong" });

      // Answering a reload command retires that page immediately instead of lingering 25 s.
      const { reply: reloadParked } = await park(hub, () => fresh.poll({ waitMs: 2000 }));
      const reloadCmd = hub.command({
        clientId: "client-0012-fresh",
        name: "reload",
        timeoutMs: 2000,
      });
      const reloadDelivered = await reloadParked;
      const queued = hub.command({ clientId: "client-0012-fresh", name: "ping" });
      const ack = await fresh.poll({
        results: [
          { id: reloadDelivered.body.commands![0]!.id, ok: true, value: { reloading: true } },
        ],
        waitMs: 0,
      });
      expect(ack.body.commands).toEqual([]);
      expect(await queued).toMatchObject({ error: { code: "no_client" } });
      expect(await reloadCmd).toMatchObject({ ok: true, clientId: "client-0012-fresh" });
      expect(
        await hub.command({ clientId: "client-0012-fresh", name: "ping", timeoutMs: 500 }),
      ).toMatchObject({ ok: false, error: { code: "no_client" } });
    }));

  it("refuses the command channel when X-Forwarded-For reports a non-loopback client", () =>
    withHub(async (hub) => {
      const response = await post(
        hub,
        EXCEL_PROBE_CHANNEL_PATH,
        { client: { id: "client-0013-remote", page: "/taskpane.html" }, waitMs: 0 },
        { "x-forwarded-for": "203.0.113.42, 127.0.0.1" },
      );
      expect(response.status).toBe(403);
    }));
});
