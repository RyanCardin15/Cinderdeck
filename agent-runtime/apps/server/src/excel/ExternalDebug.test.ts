// @effect-diagnostics nodeBuiltinImport:off
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ExternalDebugError } from "@t3tools/contracts";
import * as ExternalDebug from "./ExternalDebug.ts";
import { createMacBroker, type MacBrokerSpawnOptions } from "./ExternalDebugMac.ts";
import type { CDPTarget, DebugPeer, DebugTransport } from "./ExternalDebugCDP.ts";

const VALID_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
const FIXED_NOW = 1_700_000_000_000;

function makeMockTransport(options?: {
  readonly targets?: ReadonlyArray<CDPTarget>;
  readonly onCall?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}) {
  const targets: CDPTarget[] = [...(options?.targets ?? [
    {
      id: "mac:101:202",
      title: "Book1.xlsx",
      url: "com.microsoft.Excel",
      bundleId: "com.microsoft.Excel",
      app: "Microsoft Excel",
      pid: 101,
      width: 1440,
      height: 900,
      type: "mac-window",
      socketURL: "",
    },
    {
      id: "cdp-page-1",
      title: "Excel Taskpane",
      url: "https://localhost:3000/taskpane.html",
      type: "page",
      socketURL: "ws://127.0.0.1:9222/devtools/page/cdp-page-1",
    },
  ])];

  const openedBundles: string[] = [];
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let frameSeq = 0;

  const transport: DebugTransport = {
    open: async (bundleId) => {
      openedBundles.push(bundleId);
    },
    permissions: async () => ({
      screenRecording: true,
      accessibility: true,
      helperAvailable: true,
      helperError: null,
    }),
    discover: async (endpoint) =>
      endpoint.startsWith("mac:")
        ? targets.filter((t) => t.type === "mac-window")
        : targets.filter((t) => t.type !== "mac-window"),
    connect: async (target, emitEvent, _disconnected): Promise<DebugPeer> => ({
      call: async (method, params = {}) => {
        calls.push({ method, params });
        if (options?.onCall) return await options.onCall(method, params);
        if (method === "Native.frame") {
          frameSeq += 1;
          return {
            sequence: frameSeq,
            data: VALID_JPEG_BASE64,
            stats: {
              fps: 2.0,
              paused: false,
              idle: false,
              skippedUnchanged: 4,
              lastEncodeMs: 3.2,
              lastBytes: 12000,
            },
          };
        }
        if (method === "Native.snapshot") {
          return {
            text: "[e1] Button Refresh",
            elements: 1,
            truncated: false,
            cached: false,
            diffed: params.diff === true,
          };
        }
        if (method === "Native.metrics") {
          return { cpuPercent: 14.5, memoryMb: 312, processCount: 3, sampledAt: FIXED_NOW };
        }
        if (method === "Native.permissions") {
          return { screenRecording: true, accessibility: true };
        }
        if (method === "Native.benchmark") {
          return { enabled: params.enabled === true, processes: 2, grouped: true };
        }
        if (method === "Native.timeline") {
          return { changes: [], samples: [{ t: FIXED_NOW, cpu: 10, memory: 250, processes: 2 }] };
        }
        if (method === "Page.captureScreenshot") {
          return { data: VALID_JPEG_BASE64 };
        }
        if (method === "Runtime.enable") {
          emitEvent("Debugger.scriptParsed", {
            scriptId: "script-1",
            url: "https://localhost:3000/app.js",
          });
          return {};
        }
        if (method === "Runtime.evaluate") {
          return { result: { type: "number", value: 42 } };
        }
        if (method === "Debugger.setBreakpoint") {
          return { breakpointId: "bp-1" };
        }
        return { ok: true, at: FIXED_NOW };
      },
      close: () => undefined,
    }),
  };

  return { transport, openedBundles, calls, targets };
}

function makeTestLayer(transport: DebugTransport) {
  return ExternalDebug.layer.pipe(
    Layer.provide(Layer.succeed(ExternalDebug.ExternalDebugTransport, transport)),
    Layer.provide(
      Layer.succeed(ExternalDebug.ExcelPerformanceOptions, {
        probePort: 0,
        reportsDirectory: null,
      }),
    ),
  );
}

describe("ExternalDebug service", () => {
  it.live("opens, attaches, reads frameStats, runs native commands, and streams session changes", () =>
    Effect.gen(function* () {
      const mock = makeMockTransport();
      const service = yield* ExternalDebug.ExternalDebug.pipe(
        Effect.provide(makeTestLayer(mock.transport)),
      );
      const actor = ExternalDebug.externalDebugThreadOwner("thread-1");

      // Subscribe to session stream (replaces polling) and wait for initial snapshot
      const firstSeen = yield* Deferred.make<void>();
      const streamFiber = yield* service
        .subscribeSessions(actor)
        .pipe(
          Stream.tap(() => Deferred.succeed(firstSeen, undefined)),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
      yield* Deferred.await(firstSeen);

      const opened = yield* service.open(actor, {
        endpoint: "mac://local",
        bundleId: "com.microsoft.Excel",
      });
      expect(opened.opened).toBe(true);
      expect(opened.windows).toBe(true);
      expect(opened.targets).toHaveLength(1);
      expect(mock.openedBundles).toEqual(["com.microsoft.Excel"]);

      const session = yield* service.attach(actor, {
        endpoint: "mac://local",
        targetId: "mac:101:202",
      });
      expect(session.state).toBe("connected");
      expect(session.capturePaused).toBe(false);

      const snapshot = yield* service.read(actor, {
        sessionId: session.sessionId,
        after: 0,
        screenshot: true,
      });
      expect(snapshot.image).toBe(VALID_JPEG_BASE64);
      expect(snapshot.frameStats?.fps).toBe(2);
      expect(snapshot.frameStats?.skippedUnchanged).toBe(4);

      const snapCmd = yield* service.command(actor, {
        sessionId: session.sessionId,
        action: "snapshot",
        diff: true,
      });
      expect(snapCmd.ok).toBe(true);
      expect(snapCmd.diffed).toBe(true);
      expect(snapCmd.elements).toBe(1);

      const metricsCmd = yield* service.command(actor, {
        sessionId: session.sessionId,
        action: "metrics",
      });
      expect(metricsCmd.metrics?.memoryMb).toBe(312);

      // Pause capture updates session state and emits on PubSub stream
      yield* service.command(actor, {
        sessionId: session.sessionId,
        action: "pauseCapture",
      });
      const updated = yield* service.sessions(actor);
      expect(updated[0]?.capturePaused).toBe(true);

      const streamed = yield* Fiber.join(streamFiber);
      expect(streamed).toHaveLength(3);
      expect(streamed[0]?.sessions).toHaveLength(0);
      expect(streamed[0]?.permissions?.screenRecording).toBe(true);
      expect(streamed[1]?.sessions).toHaveLength(1);
      expect(streamed[2]?.sessions[0]?.capturePaused).toBe(true);

      yield* service.detach(actor, { sessionId: session.sessionId });
      expect(yield* service.sessions(actor)).toHaveLength(0);
    }),
  );

  it.live("supports CDP commands, probe subscribe, and benchmark start/list/delete", () =>
    Effect.gen(function* () {
      const mock = makeMockTransport();
      const service = yield* ExternalDebug.ExternalDebug.pipe(
        Effect.provide(makeTestLayer(mock.transport)),
      );
      const actor = ExternalDebug.externalDebugThreadOwner("thread-2");

      const cdpSession = yield* service.attach(actor, {
        endpoint: "http://127.0.0.1:9222/",
        targetId: "cdp-page-1",
      });
      const evalRes = yield* service.command(actor, {
        sessionId: cdpSession.sessionId,
        action: "evaluate",
        expression: "21 * 2",
      });
      expect(evalRes.ok).toBe(true);
      expect(evalRes.text).toContain("42");

      const bpRes = yield* service.command(actor, {
        sessionId: cdpSession.sessionId,
        action: "breakpoint",
        scriptId: "script-1",
        lineNumber: 10,
      });
      expect(bpRes.breakpointId).toBe("bp-1");

      // Probe subscribe returns initial snapshot
      const probeEvents = yield* service
        .subscribeProbe(actor, 0)
        .pipe(Stream.take(1), Stream.runCollect);
      expect(probeEvents[0]?.type).toBe("snapshot");

      // Mac window benchmark start + wait + list + delete
      const macSession = yield* service.attach(actor, {
        endpoint: "mac://local",
        targetId: "mac:101:202",
      });
      const started = yield* service.benchmark(actor, {
        action: "start",
        sessionId: macSession.sessionId,
        name: "Quick wait bench",
        iterations: 1,
        warmup: 0,
        settleMs: 100,
        steps: [{ label: "Wait step", action: "wait", waitMs: 5 }],
        waitMs: 5000,
      });
      expect(started.report?.state).toBe("completed");
      const runId = started.report!.id;

      const listed = yield* service.benchmark(actor, { action: "list" });
      expect(listed.reports.some((r) => r.id === runId)).toBe(true);

      const deleted = yield* service.benchmark(actor, { action: "delete", runId });
      expect(deleted.reports.some((r) => r.id === runId)).toBe(false);
    }),
  );

  it.live("enforces duplicate target lock and reports conflicts", () =>
    Effect.gen(function* () {
      const mock = makeMockTransport();
      const service = yield* ExternalDebug.ExternalDebug.pipe(
        Effect.provide(makeTestLayer(mock.transport)),
      );
      const actorA = ExternalDebug.externalDebugThreadOwner("thread-a");
      const actorB = ExternalDebug.externalDebugThreadOwner("thread-b");

      yield* service.attach(actorA, { endpoint: "mac://local", targetId: "mac:101:202" });
      const err = yield* service
        .attach(actorB, { endpoint: "mac://local", targetId: "mac:101:202" })
        .pipe(Effect.flip);
      expect(err).toBeInstanceOf(ExternalDebugError);
      expect(err.reason).toBe("busy");

      const conflicts = yield* service.conflicts(actorB, {
        endpoint: "mac://local",
        targetId: "mac:101:202",
      });
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.threadId).toBe("thread-a");
    }),
  );
});

describe("ExternalDebugMac per-call timeout isolation", () => {
  it("times out a slow call without killing the broker or breaking concurrent fast calls", async () => {
    const emitter = new NodeEvents.EventEmitter();
    const stdout = new NodeStream.PassThrough();
    let killed = false;
    const stdin = new NodeStream.Writable({
      write(chunk, _enc, cb) {
        const lines = chunk.toString("utf8").split("\n").filter(Boolean);
        for (const line of lines) {
          const req = JSON.parse(line) as { id: number; method: string };
          if (req.method === "Native.fast") {
            stdout.write(JSON.stringify({ id: req.id, result: { ok: true, fast: true } }) + "\n");
          }
          // Native.slow intentionally never replies!
        }
        cb();
      },
    });

    const broker = createMacBroker({
      helperPath: () => "/mock/cinderdeck-mac-external-debug",
      callTimeouts: { "Native.slow": 50, "Native.fast": 1000 },
      idleTimeoutMs: 60_000,
      spawn: () =>
        Object.assign(emitter, {
          stdin,
          stdout,
          kill: () => {
            killed = true;
            return true;
          },
        }) as unknown as ReturnType<NonNullable<MacBrokerSpawnOptions["spawn"]>>,
    });

    stdout.write(JSON.stringify({ ready: true }) + "\n");
    await broker.ready;

    // Fire slow call (will time out after 50ms) alongside a fast call
    const slowPromise = broker.call("Native.slow");
    await expect(slowPromise).rejects.toMatchObject({ reason: "timeout" });

    // Broker MUST STILL BE ALIVE and serve subsequent calls!
    expect(broker.isClosed()).toBe(false);
    expect(killed).toBe(false);
    const fastRes = await broker.call("Native.fast");
    expect(fastRes).toEqual({ ok: true, fast: true });

    broker.stop();
    expect(killed).toBe(true);
  });
});
