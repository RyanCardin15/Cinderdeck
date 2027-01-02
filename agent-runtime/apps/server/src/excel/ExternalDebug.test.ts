// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers-in-effect -- Tests exercise native transport lifetimes and probe HTTP requests with real timeouts.
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  BenchmarkResult,
  DebugSnapshot,
  DoctorResult,
  EXCEL_PROBE_CHANNEL_PATH,
  EXCEL_PROBE_EVENTS_PATH,
  EXCEL_PROBE_HEADER,
  ExternalDebugError,
  ProbeResult,
  WorkbookResult,
  type BenchmarkRequest,
} from "@t3tools/contracts/excel";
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
  const targets: CDPTarget[] = [
    ...(options?.targets ?? [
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
    ]),
  ];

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
  const liveService = (transport: DebugTransport) =>
    Layer.build(makeTestLayer(transport)).pipe(
      Effect.map((context) => Context.get(context, ExternalDebug.ExternalDebug)),
    );
  it.live("closes a peer that arrives after shutdown instead of publishing its session", () =>
    Effect.gen(function* () {
      const pending = Promise.withResolvers<void>(),
        finish = Promise.withResolvers<void>();
      let closed = 0;
      const scope = yield* Scope.make();
      const service = yield* Scope.provide(
        liveService({
          ...makeMockTransport().transport,
          connect: async () => {
            pending.resolve();
            await finish.promise;
            return {
              call: async () => ({}),
              close: () => {
                closed++;
              },
            };
          },
        }),
        scope,
      );
      const attaching = yield* service
        .attach("owner", { endpoint: "mac://local", targetId: "mac:101:202" })
        .pipe(Effect.result, Effect.forkChild);
      yield* Effect.promise(() => pending.promise);
      yield* Scope.close(scope, Exit.void);
      finish.resolve();
      expect(yield* Fiber.join(attaching)).toMatchObject({
        _tag: "Failure",
        failure: { reason: "disconnected" },
      });
      expect(closed).toBe(1);
      expect(yield* service.sessions("owner")).toEqual([]);
    }),
  );

  it.live(
    "opens, attaches, reads frameStats, runs native commands, and streams session changes",
    () =>
      Effect.gen(function* () {
        const mock = makeMockTransport();
        const service = yield* liveService(mock.transport);
        const actor = ExternalDebug.externalDebugThreadOwner("thread-1");

        // Subscribe to session stream (replaces polling) and wait for initial snapshot
        const firstSeen = yield* Deferred.make<void>();
        const streamFiber = yield* service.subscribeSessions(actor).pipe(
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
      }).pipe(Effect.scoped),
  );

  it.live("supports CDP commands, probe subscribe, and benchmark start/list/delete", () =>
    Effect.gen(function* () {
      const mock = makeMockTransport();
      const service = yield* liveService(mock.transport);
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
    }).pipe(Effect.scoped),
  );

  it.live("enforces duplicate target lock and reports conflicts", () =>
    Effect.gen(function* () {
      const mock = makeMockTransport();
      const service = yield* liveService(mock.transport);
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
    }).pipe(Effect.scoped),
  );
});

const isSnapshot = Schema.is(DebugSnapshot);
const isWorkbookResult = Schema.is(WorkbookResult);
const isDoctorResult = Schema.is(DoctorResult);
const isProbeResult = Schema.is(ProbeResult);
const isBenchmarkResult = Schema.is(BenchmarkResult);
type DoctorOptions = NonNullable<ExternalDebug.ExcelPerformanceOptions["Service"]["doctor"]>;
type FrameReply = (
  params: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;
// Longer than any test may run: a wait this long ends only when something wakes it.
const UNTIL_WOKEN_MS = 600_000;
const jpeg = (fill: number, length = 6) => {
  const bytes = Buffer.alloc(length, fill);
  bytes.set([0xff, 0xd8], 0);
  bytes.set([0xff, 0xd9], length - 2);
  return bytes;
};

// One target whose helper replies the test controls; the Doctor never reads this machine's
// real home folder or runs its tools.
function fixture(native = false, doctor: DoctorOptions = {}) {
  const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
  let emit: (method: string, params: Record<string, unknown>) => void = () => {};
  let disconnect: () => void = () => {};
  let frame: FrameReply | null = null;
  // Set by an input; the next timeline read reports the repaint it caused.
  let repaintDue = false;
  const target: CDPTarget = {
    id: "excel-pane",
    title: "Excel add-in",
    url: native ? "com.microsoft.Excel" : "https://localhost:3000/taskpane.html",
    type: native ? "mac-window" : "page",
    socketURL: "ws://127.0.0.1:9222/devtools/page/excel-pane",
  };
  const transport: DebugTransport = {
    permissions: async () => ({
      screenRecording: true,
      accessibility: false,
      helperAvailable: true,
      helperError: null,
    }),
    appInfo: async () => ({
      installed: true,
      path: "/Applications/Microsoft Excel.app",
      version: "16.90",
      build: "24121212",
      isAppStore: false,
      runningPids: [],
    }),
    discover: async () => [target],
    connect: async (_target, event, disconnected) => {
      emit = event;
      disconnect = disconnected;
      return {
        call: async (method, params) => {
          calls.push({ method, params });
          if (method === "Page.captureScreenshot") return { data: "aGVsbG8=" };
          if (method === "Native.frame")
            return frame
              ? frame(params ?? {})
              : params?.known === 1
                ? { sequence: 1, unchanged: true }
                : { sequence: 1, data: "aGVsbG8=" };
          if (method === "Native.press") {
            repaintDue = true;
            return { accepted: true };
          }
          if (method === "Native.benchmark")
            return { enabled: params?.enabled, processes: 3, grouped: true };
          if (method === "Native.timeline") {
            const t = Number(params?.since) + 1;
            const changes = repaintDue ? [{ t, area: 0.1, rects: [[0.7, 0, 0.3, 1]] }] : [];
            repaintDue = false;
            return { changes, samples: [{ t, cpu: 35, memory: 250, processes: 3 }] };
          }
          if (method === "Native.snapshot")
            return { text: '[e0] Window "Book1"\n  [e1] Button "Run add-in"', elements: 2 };
          return {};
        },
        close: () => disconnect(),
      };
    },
  };
  return {
    calls,
    emit: (method: string, params: Record<string, unknown>) => emit(method, params),
    disconnect: () => disconnect(),
    frames: (reply: FrameReply) => {
      frame = reply;
    },
    layer: ExternalDebug.layer.pipe(
      Layer.provide(Layer.succeed(ExternalDebug.ExternalDebugTransport, transport)),
      Layer.provide(
        Layer.succeed(ExternalDebug.ExcelPerformanceOptions, {
          probePort: 0,
          reportsDirectory: null,
          doctor: {
            homeDir: NodePath.join(NodeOS.tmpdir(), "cinderdeck-doctor-absent-home"),
            applicationsDir: NodePath.join(NodeOS.tmpdir(), "cinderdeck-doctor-absent-apps"),
            stateDir: null,
            platform: "darwin",
            execFile: async () => ({ code: 1, stdout: "", stderr: "" }),
            reach: async () => false,
            ...doctor,
          },
        }),
      ),
    ),
    target,
  };
}

// An add-in page as the probe listener sees it over HTTP.
type PageReply = {
  token?: string;
  commands?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
};
const pagePost = (port: number, path: string, body: unknown): Promise<PageReply> =>
  new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const request = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: { [EXCEL_PROBE_HEADER]: "1", "content-length": Buffer.byteLength(text) },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      },
    );
    request.on("error", reject);
    request.end(text);
  });
async function connectPage(port: number, events: unknown[] = []) {
  const client = {
    id: "client-0001-page",
    page: "https://localhost:3000/taskpane.html",
    title: "Contoso",
    office: "Excel Mac 16.90",
    pendingSyncs: 0,
    pendingRequests: 0,
    commands: true,
    version: 2,
    visible: true,
  };
  const send = (path: string, extra: Record<string, unknown>) =>
    pagePost(port, path, { v: 2, dropped: 0, client, ...extra });
  const { token } = await send(EXCEL_PROBE_EVENTS_PATH, { events });
  return {
    report: (more: unknown[]) => send(EXCEL_PROBE_EVENTS_PATH, { token, events: more }),
    poll: (extra: Record<string, unknown> = {}) =>
      send(EXCEL_PROBE_CHANNEL_PATH, { token, waitMs: 0, ...extra }),
  };
}
const MANIFEST = `<?xml version="1.0" encoding="UTF-8"?>
<OfficeApp xmlns="http://schemas.microsoft.com/office/appforoffice/1.1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="TaskPaneApp">
  <Id>05c2e1c9-3e1d-406e-9a91-e9ac64854143</Id>
  <Version>1.0.0.0</Version>
  <ProviderName>Contoso</ProviderName>
  <DefaultLocale>en-US</DefaultLocale>
  <DisplayName DefaultValue="Contoso Validation"/>
  <Description DefaultValue="Validates the workbook."/>
  <IconUrl DefaultValue="https://localhost:3000/assets/icon-32.png"/>
  <SupportUrl DefaultValue="https://www.contoso.com/help"/>
  <Hosts><Host Name="Workbook"/></Hosts>
  <DefaultSettings><SourceLocation DefaultValue="https://localhost:3000/taskpane.html"/></DefaultSettings>
  <Permissions>ReadWriteDocument</Permissions>
</OfficeApp>
`;
const withService = (
  f: ReturnType<typeof fixture>,
  run: (service: ExternalDebug.ExternalDebug["Service"]) => Effect.Effect<void, ExternalDebugError>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* run(yield* ExternalDebug.ExternalDebug);
    }).pipe(Effect.provide(f.layer)),
  );

describe("ExternalDebug window frames and held reads", () => {
  it.live("sends window frames as bytes and refuses pictures that are not a bounded JPEG", () => {
    const f = fixture(true);
    return withService(f, (service) =>
      Effect.gen(function* () {
        const session = yield* service.attach("owner", {
          endpoint: "mac://local",
          targetId: f.target.id,
        });
        const read = (afterImage?: number) =>
          service.read("owner", {
            sessionId: session.sessionId,
            after: 0,
            screenshot: true,
            ...(afterImage === undefined ? {} : { afterImage }),
          });
        const frameCalls = () => f.calls.filter((call) => call.method === "Native.frame").length;
        const picture = jpeg(7, 64);
        f.frames(() => ({
          sequence: 4,
          binary: 64,
          bytes: picture,
          at: 1_765_000_000_123,
          scale: 2,
        }));
        const first = yield* read();
        expect(first.image).toBe(picture.toString("base64"));
        expect(first).toMatchObject({ imageSequence: 1, imageAt: 1_765_000_000_123 });
        expect(isSnapshot(first)).toBe(true);
        // The same bytes again are not a new picture.
        const same = yield* read(first.imageSequence);
        expect(same).toMatchObject({ image: null, imageSequence: 1, imageUnavailable: false });
        expect(f.calls.at(-1)).toEqual({
          method: "Native.frame",
          params: { known: 4, binary: true },
        });
        for (const bad of [
          Buffer.from("<html>not a picture</html>"),
          jpeg(1, 520_001),
          Buffer.from([0xff, 0xd8, 0xff]),
        ]) {
          f.frames(() => ({ sequence: 5, binary: bad.length, bytes: bad, at: 1_765_000_000_200 }));
          const refused = yield* read(first.imageSequence);
          expect(refused).toMatchObject({ image: null, imageUnavailable: true });
          expect(refused).not.toHaveProperty("imageAt");
          expect(refused.session.state).toBe("connected");
        }
        // A window that cannot be captured right now answers with no picture at all.
        f.frames(() => ({ sequence: 6, data: "", at: 1_765_000_000_300 }));
        expect(yield* read()).toMatchObject({ image: null, imageUnavailable: true });
        const next = jpeg(9, 32);
        f.frames(() => ({ sequence: 7, binary: 32, bytes: next, at: 1_765_000_000_456 }));
        const recovered = yield* read(first.imageSequence);
        expect(recovered).toMatchObject({
          image: next.toString("base64"),
          imageSequence: 2,
          imageAt: 1_765_000_000_456,
          imageUnavailable: false,
        });

        // A paused capture keeps its picture and asks the helper for nothing.
        yield* service.command("owner", { sessionId: session.sessionId, action: "pauseCapture" });
        const asked = frameCalls();
        const paused = yield* service.read("owner", {
          sessionId: session.sessionId,
          after: 0,
          screenshot: true,
          waitMs: 40,
        });
        expect(paused).toMatchObject({ image: next.toString("base64"), imageSequence: 2 });
        expect(paused.session.capturePaused).toBe(true);
        expect(frameCalls()).toBe(asked);
        yield* service.command("owner", { sessionId: session.sessionId, action: "resumeCapture" });
        yield* read(recovered.imageSequence);
        expect(frameCalls()).toBe(asked + 1);
      }),
    );
  });

  it.live("holds a read open until a new frame, an event or a disconnect", () => {
    const f = fixture(true);
    return withService(f, (service) =>
      Effect.gen(function* () {
        // A helper that, like the real one, holds a frame request until the window
        // repaints. Here only the test ends a hold, and each hold is announced.
        const holding = yield* Queue.unbounded<number>();
        const window = { sequence: 1, bytes: jpeg(1), waiting: new Set<() => void>() };
        const release = () => {
          for (const done of window.waiting) done();
        };
        const repaint = () => {
          window.sequence += 1;
          window.bytes = jpeg(window.sequence);
          release();
        };
        f.frames(async (params) => {
          if (params.after === window.sequence && Number(params.waitMs) > 0)
            await new Promise<void>((resolve) => {
              const done = () => {
                window.waiting.delete(done);
                resolve();
              };
              window.waiting.add(done);
              Queue.offerUnsafe(holding, Number(params.waitMs));
            });
          return params.known === window.sequence
            ? { sequence: window.sequence, unchanged: true, at: 1_765_000_000_000 }
            : {
                sequence: window.sequence,
                binary: window.bytes.length,
                bytes: window.bytes,
                at: 1_765_000_000_000 + window.sequence,
              };
        });
        const session = yield* service.attach("owner", {
          endpoint: "mac://local",
          targetId: f.target.id,
        });
        const held = (previous: DebugSnapshot, waitMs: number) =>
          service.read("owner", {
            sessionId: session.sessionId,
            after: previous.nextSequence,
            screenshot: true,
            afterImage: previous.imageSequence ?? 0,
            waitMs,
            interactive: true,
          });
        // With nothing held yet, the first picture comes back at once.
        const first = yield* service.read("owner", {
          sessionId: session.sessionId,
          after: 0,
          screenshot: true,
          waitMs: UNTIL_WOKEN_MS,
          interactive: true,
        });
        expect(first.image).toBe(jpeg(1).toString("base64"));
        expect(f.calls.at(-1)).toEqual({
          method: "Native.frame",
          params: { binary: true, interactive: true },
        });

        // Nothing new: the helper is asked to hold for the time the read has, and the
        // read comes back empty on its own when that time is up.
        const quiet = yield* held(first, 200);
        expect(quiet).toMatchObject({ events: [], image: null, imageSequence: 1 });
        const asked = yield* Queue.take(holding);
        expect(asked).toBeGreaterThan(0);
        expect(asked).toBeLessThanOrEqual(200);
        expect(f.calls.at(-1)?.params).toMatchObject({
          known: 1,
          after: 1,
          binary: true,
          interactive: true,
        });
        expect(f.calls.filter((call) => call.method === "Native.frame")).toHaveLength(2);

        // A repaint ends the wait with the new picture.
        const painting = yield* held(quiet, UNTIL_WOKEN_MS).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        repaint();
        const painted = yield* Fiber.join(painting);
        expect(painted).toMatchObject({
          events: [],
          image: jpeg(2).toString("base64"),
          imageSequence: 2,
          imageAt: 1_765_000_000_002,
        });
        expect(isSnapshot(painted)).toBe(true);

        // So does an event, without a picture to send.
        const noting = yield* held(painted, UNTIL_WOKEN_MS).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Queue.take(holding);
        f.emit("Native.disconnected", { domain: "SCStream", code: -3808 });
        const noted = yield* Fiber.join(noting);
        expect(noted.events.map((event) => event.kind)).toEqual(["connection"]);
        expect(noted.image).toBeNull();

        // A plain read alongside a held one is answered from the picture held, without
        // waiting for the frame the held read is holding out for.
        const waiting = yield* held(noted, UNTIL_WOKEN_MS).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const plain = yield* service.read("owner", {
          sessionId: session.sessionId,
          after: noted.nextSequence,
          screenshot: true,
        });
        expect(plain.image).toBe(jpeg(2).toString("base64"));

        // And a disconnect ends the wait.
        f.disconnect();
        const gone = yield* Fiber.join(waiting);
        expect(gone.session.state).toBe("disconnected");
        expect(gone.image).toBeNull();
        release();
      }),
    );
  });

  it.live("holds a CDP read for events and screenshots at most once a second", () => {
    const f = fixture();
    return withService(f, (service) =>
      Effect.gen(function* () {
        const session = yield* service.attach("owner", {
          endpoint: "http://127.0.0.1:9222",
          targetId: f.target.id,
        });
        const first = yield* service.read("owner", {
          sessionId: session.sessionId,
          after: 0,
          screenshot: true,
          waitMs: UNTIL_WOKEN_MS,
        });
        expect(first.image).toBe("aGVsbG8=");
        const reading = yield* service
          .read("owner", {
            sessionId: session.sessionId,
            after: first.nextSequence,
            screenshot: true,
            afterImage: first.imageSequence ?? 0,
            waitMs: UNTIL_WOKEN_MS,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        f.emit("Runtime.consoleAPICalled", { type: "log", args: [{ value: "loaded" }] });
        const next = yield* Fiber.join(reading);
        expect(next.events.map((event) => event.text)).toEqual(['"loaded"']);
        expect(f.calls.filter((call) => call.method === "Page.captureScreenshot")).toHaveLength(1);
        // Without a screenshot the wait is for events alone.
        const idle = yield* service.read("owner", {
          sessionId: session.sessionId,
          after: next.nextSequence,
          screenshot: false,
          waitMs: 60,
        });
        expect(idle.events).toEqual([]);
      }),
    );
  });

  it.live("forwards the outline's scope, depth, limit, query and interactive filter", () => {
    const f = fixture(true);
    return withService(f, (service) =>
      Effect.gen(function* () {
        const session = yield* service.attach("owner", {
          endpoint: "mac://local",
          targetId: f.target.id,
        });
        const outline = yield* service.command("owner", {
          sessionId: session.sessionId,
          action: "snapshot",
          scope: "taskpane",
          depth: 6,
          limit: 50,
          query: "Run",
          interactive: true,
          // Not an outline input: never reaches the helper.
          text: "ignored",
        });
        expect(outline).toMatchObject({ ok: true, elements: 2 });
        expect(f.calls.at(-1)).toEqual({
          method: "Native.snapshot",
          params: { scope: "taskpane", depth: 6, limit: 50, query: "Run", interactive: true },
        });
      }),
    );
  });
});

describe("ExternalDebug workbook, doctor, probe and benchmark services", () => {
  it.live("runs workbook commands in the connected add-in page and records that they ran", () => {
    const f = fixture(true);
    return withService(f, (service) =>
      Effect.gen(function* () {
        const session = yield* service.attach("owner", {
          endpoint: "mac://local",
          targetId: f.target.id,
        });
        const none = yield* service.workbook("owner", { action: "snapshot" });
        expect(none).toMatchObject({ ok: false, clientId: null, error: { code: "no_client" } });
        expect(isWorkbookResult(none)).toBe(true);
        const invalid = yield* service.workbook("owner", {
          action: "readRange",
          address: "A1:B2); DROP",
        });
        expect(invalid).toMatchObject({ ok: false, error: { code: "invalid_request" } });

        const { port } = (yield* service.probe("owner", { action: "status" })).status;
        const page = yield* Effect.promise(() => connectPage(port));
        yield* Effect.promise(() => page.poll());
        const listed = yield* service.workbook("owner", { action: "clients" });
        expect(listed).toMatchObject({
          ok: true,
          clientId: null,
          clients: [{ id: "client-0001-page", commands: true, connected: true }],
        });

        const reading = yield* service
          .workbook("owner", {
            action: "readRange",
            address: "Sheet1!A1:B2",
            include: ["values", "formulas"],
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const delivered = yield* Effect.promise(() => page.poll({ waitMs: 3000 }));
        expect(delivered.commands).toMatchObject([
          {
            name: "readRange",
            args: { address: "Sheet1!A1:B2", include: ["values", "formulas"] },
          },
        ]);
        yield* Effect.promise(() =>
          page.poll({
            results: [
              {
                id: delivered.commands![0]!.id,
                ok: true,
                value: {
                  address: "Sheet1!A1:B2",
                  rowCount: 2,
                  columnCount: 2,
                  values: [
                    ["Region", "Total"],
                    ["West", 1250.5],
                  ],
                  formulas: [
                    ["Region", "Total"],
                    ["West", "=SUM(C2:F2)"],
                  ],
                  secret: "Bearer abc.def.ghi",
                },
              },
            ],
          }),
        );
        const range = yield* Fiber.join(reading);
        expect(range).toMatchObject({
          ok: true,
          clientId: "client-0001-page",
          range: {
            address: "Sheet1!A1:B2",
            rowCount: 2,
            columnCount: 2,
            values: [
              ["Region", "Total"],
              ["West", 1250.5],
            ],
            formulas: [
              ["Region", "Total"],
              ["West", "=SUM(C2:F2)"],
            ],
          },
        });
        expect(JSON.stringify(range)).not.toContain("abc.def");
        expect(isWorkbookResult(range)).toBe(true);
        // The session's action log says what ran, never what was read.
        const log = yield* service.read("owner", {
          sessionId: session.sessionId,
          after: 0,
          screenshot: false,
        });
        expect(
          log.events.filter((event) => event.kind === "action").map((event) => event.text),
        ).toEqual([
          "workbook snapshot failed: no_client",
          "workbook readRange failed: invalid_request",
          "workbook readRange completed",
        ]);
        expect(JSON.stringify(log)).not.toContain("West");
      }),
    );
  });

  it.live("checks and fixes the Excel environment inside the configured home only", () =>
    Effect.gen(function* () {
      const home = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "doctor-home-")),
      );
      const ran: string[] = [];
      const f = fixture(true, {
        homeDir: home,
        stateDir: NodePath.join(home, "state"),
        execFile: async (file, args) => {
          ran.push([NodePath.basename(file), ...args].join(" "));
          return { code: 1, stdout: "", stderr: "The domain/default pair does not exist" };
        },
      });
      const wef = NodePath.join(home, "Library/Containers/com.microsoft.Excel/Data/Documents/wef");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(wef, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(wef, "theirs.xml"), MANIFEST);
        await NodeFSP.mkdir(NodePath.join(home, "project"));
        await NodeFSP.writeFile(NodePath.join(home, "project/manifest.xml"), MANIFEST);
      });
      yield* withService(f, (service) =>
        Effect.gen(function* () {
          const checked = yield* service.doctor("owner", {
            action: "check",
            projectRoot: NodePath.join(home, "project"),
          });
          expect(isDoctorResult(checked)).toBe(true);
          // Excel's state comes from the window helper, permissions likewise.
          expect(checked.excel).toMatchObject({
            installed: true,
            version: "16.90",
            developerExtras: false,
          });
          expect(checked.permissions).toEqual({ screenRecording: true, accessibility: false });
          expect(checked.sideloads).toMatchObject([
            { fileName: "theirs.xml", managedByCinderdeck: false, report: { valid: true } },
          ]);
          const status = Object.fromEntries(
            checked.checks.map((check) => [check.id, check.status]),
          );
          expect(status).toMatchObject({
            "excel.install": "ok",
            "excel.inspector": "warn",
            "permissions.screenRecording": "ok",
            "permissions.accessibility": "warn",
            "sideload.project": "ok",
            devServer: "warn",
            probe: "warn",
          });
          const fixed = yield* service.doctor("owner", {
            action: "fix",
            fixId: "inspector.enable",
            dryRun: true,
          });
          expect(fixed.fixResult).toMatchObject({ ok: true, dryRun: true });
          expect(ran.some((command) => command.startsWith("defaults write"))).toBe(false);
          // A manifest someone else sideloaded is never removed.
          const kept = yield* service.doctor("owner", {
            action: "fix",
            fixId: "sideload.remove",
            entry: "theirs.xml",
          });
          expect(kept.fixResult).toMatchObject({ ok: false, blocked: "not_managed" });
          expect((yield* service.doctor("owner", { action: "fix" }).pipe(Effect.result))._tag).toBe(
            "Failure",
          );
        }),
      );
      expect(yield* Effect.promise(() => NodeFSP.readdir(wef))).toEqual(["theirs.xml"]);
      yield* Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true }));
    }),
  );

  it.live("reads probe events by cursor, waits for new ones and reviews Office.js usage", () => {
    const f = fixture(true);
    return withService(f, (service) =>
      Effect.gen(function* () {
        expect((yield* service.probe("owner", { action: "diagnose" })).diagnostics).toBeNull();
        const armed = yield* service.probe("owner", { action: "arm", waitForClientMs: 0 });
        const port = armed.status.port;
        // The listener drops page times far from its own clock.
        const now = yield* Clock.currentTimeMillis;
        const sync = (index: number) => ({
          k: "sync",
          t0: now - 900 + index * 100,
          t1: now - 860 + index * 100,
          r: 3,
          st: "fill@https://localhost:3000/taskpane.js:40:9",
          a: { total: 1, reads: 0, writes: 1, methods: 0, loadAll: 0, top: [] },
        });
        const page = yield* Effect.promise(() =>
          connectPage(
            port,
            Array.from({ length: 6 }, (_, index) => sync(index)),
          ),
        );
        // Arming returns because a page is there, not because its wait ran out.
        yield* service.probe("owner", { action: "arm", waitForClientMs: UNTIL_WOKEN_MS });
        const first = yield* service.probe("owner", {
          action: "read",
          after: 0,
          limit: 4,
          include: ["diagnostics"],
        });
        expect(first.events.map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
        expect(first.cursor).toBe(4);
        expect(first.diagnostics).toMatchObject({
          roundTrips: 6,
          findings: [{ rule: "sync-in-loop", count: 6 }],
        });
        expect(isProbeResult(first)).toBe(true);
        const rest = yield* service.probe("owner", { action: "read", after: first.cursor! });
        expect(rest.events.map((event) => event.sequence)).toEqual([5, 6]);
        expect(rest).not.toHaveProperty("diagnostics");
        // An empty read with waitMs stays open until the page reports something.
        const waiting = yield* service
          .probe("owner", { action: "read", after: rest.cursor!, waitMs: UNTIL_WOKEN_MS })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.promise(() => page.report([{ k: "mark", t: now, n: "saved" }]));
        const waited = yield* Fiber.join(waiting);
        expect(waited.events).toMatchObject([{ kind: "mark", name: "saved", sequence: 7 }]);
        const empty = yield* service.probe("owner", {
          action: "read",
          after: waited.cursor!,
          kinds: ["jank"],
          waitMs: 60,
        });
        expect(empty).toMatchObject({ events: [], cursor: 7 });
        // Other threads see neither the events nor the review.
        expect(
          yield* service.probe("other", { action: "read", after: 0, waitMs: 50 }),
        ).toMatchObject({ events: [], cursor: 0 });
        expect((yield* service.probe("other", { action: "diagnose" })).diagnostics).toBeNull();
      }),
    );
  });

  it.live("installs and removes the probe hook in a project only when asked", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "addin-service-")),
      );
      const config = NodePath.join(root, "webpack.config.js");
      const original = "module.exports = {\n  devServer: {\n    port: 3000,\n  },\n};\n";
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          NodePath.join(root, "package.json"),
          '{"devDependencies":{"webpack":"^5.90.0"}}',
        );
        await NodeFSP.writeFile(config, original);
      });
      yield* withService(fixture(true), (service) =>
        Effect.gen(function* () {
          for (const action of ["applySetup", "removeSetup"] as const)
            expect((yield* service.probe("owner", { action }).pipe(Effect.result))._tag).toBe(
              "Failure",
            );
          // The ephemeral test listener has no port until it is first asked for.
          yield* service.probe("owner", { action: "status" });
          const preview = yield* service.probe("owner", { action: "setup", projectRoot: root });
          expect(preview.setup?.patches).toMatchObject([
            { id: "proxy:webpack.config.js", kind: "proxy", applied: false },
          ]);
          expect(yield* Effect.promise(() => NodeFSP.readFile(config, "utf8"))).toBe(original);
          const applied = yield* service.probe("owner", {
            action: "applySetup",
            projectRoot: root,
            patchIds: ["proxy:webpack.config.js"],
            expect: [
              { id: "proxy:webpack.config.js", sha256: preview.setup!.patches![0]!.beforeSha256 },
            ],
          });
          expect(applied.applied).toMatchObject([{ id: "proxy:webpack.config.js", applied: true }]);
          expect(applied.setup).toMatchObject({ proxyConfigured: true });
          expect(isProbeResult(applied)).toBe(true);
          expect(yield* Effect.promise(() => NodeFSP.readFile(config, "utf8"))).toContain(
            'context: ["/__cinderdeck"]',
          );
          const removed = yield* service.probe("owner", {
            action: "removeSetup",
            projectRoot: root,
          });
          expect(removed.applied).toMatchObject([
            { id: "proxy:webpack.config.js", applied: false },
          ]);
          expect(yield* Effect.promise(() => NodeFSP.readFile(config, "utf8"))).toBe(original);
        }),
      );
      yield* Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }));
    }),
  );

  it.live("tags a benchmark as the baseline, compares against it, exports and deletes it", () => {
    const f = fixture(true);
    let reporting: ReturnType<typeof setInterval> | undefined;
    return withService(f, (service) =>
      Effect.gen(function* () {
        const session = yield* service.attach("owner", {
          endpoint: "mac://local",
          targetId: f.target.id,
        });
        // A connected page that keeps reporting, as an armed probe does, so every step's
        // events count as delivered.
        const { port } = (yield* service.probe("owner", { action: "status" })).status;
        const page = yield* Effect.promise(() => connectPage(port));
        reporting = setInterval(() => void page.report([]).catch(() => undefined), 40);
        const start = (extra: Partial<BenchmarkRequest>) =>
          service.benchmark("owner", {
            action: "start",
            sessionId: session.sessionId,
            steps: [{ label: "Run validation", action: "press", ref: "e1" }],
            iterations: 1,
            warmup: 0,
            settleMs: 100,
            ...extra,
          });
        // Two starts at once: only one may claim the window.
        const [running, refused, blocked] = yield* Effect.all(
          [
            start({ tag: "main" }).pipe(Effect.result),
            start({}).pipe(Effect.result),
            service
              .command("owner", { sessionId: session.sessionId, action: "key", key: "F9" })
              .pipe(Effect.result),
          ],
          { concurrency: 3 },
        );
        expect(refused).toMatchObject({ _tag: "Failure", failure: { reason: "busy" } });
        expect(blocked).toMatchObject({ _tag: "Failure", failure: { reason: "busy" } });
        if (running._tag !== "Success") return expect(running._tag).toBe("Success");
        const baselineId = running.success.report!.id;
        // A report still being written is not relabelled.
        expect(
          (yield* service
            .benchmark("owner", { action: "tag", runId: baselineId, tag: "x" })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        const baseline = yield* service.benchmark("owner", {
          action: "get",
          runId: baselineId,
          waitMs: 10_000,
        });
        expect(baseline.report).toMatchObject({ state: "completed", tags: ["main"] });
        expect(baseline.report?.spec).toMatchObject({
          settleMs: 100,
          setup: [],
          steps: [{ label: "Run validation", action: "press", ref: "e1" }],
        });

        const compared = yield* start({ baselineTag: "main", waitMs: 10_000 });
        expect(compared.report?.comparison).toMatchObject({
          baselineId,
          steps: [{ label: "Run validation", verdict: "unchanged" }],
        });
        const unmatched = yield* start({ baselineTag: "release", waitMs: 10_000 });
        expect(unmatched.report?.comparison).toBeNull();
        expect(unmatched.report?.warnings.join(" ")).toContain(
          'No completed benchmark is tagged "release"',
        );

        const tagged = yield* service.benchmark("owner", {
          action: "tag",
          runId: compared.report!.id,
          tag: "candidate",
        });
        expect(tagged.report?.tags).toEqual(["candidate"]);
        const listed = yield* service.benchmark("owner", { action: "list" });
        expect(listed.reports.find((entry) => entry.id === baselineId)?.tags).toEqual(["main"]);
        expect(listed.reports.find((entry) => entry.id === compared.report!.id)?.tags).toEqual([
          "candidate",
        ]);
        expect(
          (yield* service
            .benchmark("other", { action: "tag", runId: baselineId, tag: "x" })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");

        const csv = yield* service.benchmark("owner", {
          action: "export",
          runId: baselineId,
          format: "csv",
        });
        expect(csv.exported?.format).toBe("csv");
        expect(csv.exported?.text.split("\r\n")[1]).toContain("0,Run validation,");
        const json = yield* service.benchmark("owner", { action: "export", runId: baselineId });
        expect(JSON.parse(json.exported!.text)).toMatchObject({ id: baselineId, tags: ["main"] });
        expect(isBenchmarkResult(csv)).toBe(true);

        const deleted = yield* service.benchmark("owner", { action: "delete", runId: baselineId });
        expect(deleted.reports.map((entry) => entry.id)).not.toContain(baselineId);
        expect(deleted.reports).toHaveLength(2);
        for (const action of ["get", "export", "tag"] as const)
          expect(
            (yield* service.benchmark("owner", { action, runId: baselineId }).pipe(Effect.result))
              ._tag,
          ).toBe("Failure");
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => clearInterval(reporting))));
  });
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
