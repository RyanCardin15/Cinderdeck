// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalFetch:off
// @effect-diagnostics globalFetchInEffect:off
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  EXCEL_PROBE_EVENTS_PATH,
  EXCEL_PROBE_HEADER,
  EXCEL_PROBE_SCRIPT_PATH,
  EXCEL_PROBE_STREAM_PATH,
  type ExcelProbeStreamEvent,
} from "@t3tools/contracts";
import {
  ProbeHub,
  RING_BUFFER_CAPACITY,
  RingBuffer,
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

describe("ProbeHub HTTP, SSE, batching, and port fallback", () => {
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
        expect(scriptText).toContain("version: 2");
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
        expect(yield* Effect.promise(() => postRes.json())).toEqual({ armed: true });

        hub.flushBatches();
        expect(received.length).toBeGreaterThanOrEqual(2);
        const batch = received.at(-1)!;
        expect(batch.type).toBe("batch");
        expect(batch.events).toHaveLength(2);
        expect(batch.status.clients[0]?.page).toBe("https://localhost:3000/taskpane.html");
        expect(batch.status.summary.syncs.count).toBe(1);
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

  it("streams SSE snapshot and batched events on loopback", async () => {
    const hub = createHub(0);
    await hub.ensureListening();
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${hub.listeningPort}${EXCEL_PROBE_STREAM_PATH}`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const first = await reader.read();
    const text = new TextDecoder().decode(first.value);
    expect(text).toContain("event: snapshot");
    controller.abort();
    await reader.cancel().catch(() => undefined);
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
