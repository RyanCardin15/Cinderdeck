// oxlint-disable effecttsgo/global-timers, effecttsgo/global-timers-in-effect, effecttsgo/global-date, effecttsgo/node-builtin-import -- Native helper and CDP callbacks use Node timers and session identifiers outside the Effect runtime.
// Unified Excel & external window debug service: Mac ScreenCaptureKit + loopback CDP,
// ProbeHub telemetry with 120ms batched streams, PubSub session streams, and benchmark runner.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EXCEL_PROBE_DEFAULT_PORT,
  ExternalDebugError,
  type BenchmarkReport,
  type BenchmarkRequest,
  type BenchmarkResult,
  type DebugAttach,
  type DebugCallFrame,
  type DebugCommand,
  type DebugCommandAction,
  type DebugCommandResult,
  type DebugConflict,
  type DebugEndpoint,
  type DebugEvent,
  type DebugIdentity,
  type DebugOpen,
  type DebugOpenResult,
  type DebugRead,
  type DebugSession,
  type DebugSnapshot,
  type DebugTarget,
  type DoctorRequest,
  type DoctorResult,
  type ExcelProbeStreamEvent,
  type ExcelSessionStreamEvent,
  type FrameCaptureStats,
  type MacPermissionsStatus,
  type ProbeEvent,
  type ProbePatch,
  type ProbeProcessMetrics,
  type ProbeRequest,
  type ProbeResult,
  type ProbeSetup,
  type WorkbookRequest,
  type WorkbookResult,
} from "@t3tools/contracts/excel";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ServerConfig } from "../config.ts";
import {
  array,
  debugEndpoint,
  debugURL,
  externalDebugFailure,
  nativeDebugTransport,
  number,
  record,
  redactDebugText,
  sanitizeDebugValue,
  string,
  type DebugPeer,
  type DebugTransport,
} from "./ExternalDebugCDP.ts";
import { FrameCache } from "./ExternalDebugFrames.ts";
import { macPermissions, macWindowTransport } from "./ExternalDebugMac.ts";
import { ProbeHub } from "./ExcelProbe.ts";
import { applySetup, detectProbeSetup, removeSetup } from "./ExcelProbeSetup.ts";
import {
  BenchmarkStore,
  compareReports,
  exportReport,
  listing,
  runBenchmark,
  type BenchmarkDeps,
} from "./ExcelBenchmark.ts";
import { runDoctor, systemDoctorDeps, type DoctorDeps } from "./ExcelDoctor.ts";
import { runWorkbook } from "./ExcelWorkbook.ts";

// UI panels and authenticated MCP callers share this thread namespace.
export const externalDebugThreadOwner = (threadId: string) => `external-debug:thread:${threadId}`;

// Probe listener port and benchmark report directory; tests use an ephemeral port and
// point the Doctor at a disposable home directory.
export class ExcelPerformanceOptions extends Context.Service<
  ExcelPerformanceOptions,
  {
    readonly probePort: number;
    readonly reportsDirectory: string | null;
    readonly doctor?: Partial<
      Pick<
        DoctorDeps,
        "fs" | "execFile" | "homeDir" | "platform" | "applicationsDir" | "stateDir" | "reach"
      >
    >;
  }
>()("t3/excel/ExternalDebug/ExcelPerformanceOptions") {}

export class ExternalDebugTransport extends Context.Service<
  ExternalDebugTransport,
  DebugTransport
>()("t3/excel/ExternalDebug/ExternalDebugTransport") {}

type Result<A> = Effect.Effect<A, ExternalDebugError>;

export class ExternalDebug extends Context.Service<
  ExternalDebug,
  {
    readonly open: (actor: string, input: DebugOpen) => Result<DebugOpenResult>;
    readonly discover: (input: DebugEndpoint) => Result<ReadonlyArray<DebugTarget>>;
    readonly attach: (actor: string, input: DebugAttach) => Result<DebugSession>;
    readonly sessions: (actor: string) => Result<ReadonlyArray<DebugSession>>;
    readonly conflicts: (actor: string, input: DebugAttach) => Result<ReadonlyArray<DebugConflict>>;
    readonly read: (actor: string, input: DebugRead) => Result<DebugSnapshot>;
    readonly command: (actor: string, input: DebugCommand) => Result<DebugCommandResult>;
    readonly detach: (actor: string, input: DebugIdentity) => Result<void>;
    readonly probe: (actor: string, input: ProbeRequest) => Result<ProbeResult>;
    readonly benchmark: (actor: string, input: BenchmarkRequest) => Result<BenchmarkResult>;
    readonly workbook: (actor: string, input: WorkbookRequest) => Result<WorkbookResult>;
    readonly doctor: (actor: string, input: DoctorRequest) => Result<DoctorResult>;
    readonly permissions: () => Result<MacPermissionsStatus>;
    readonly subscribeSessions: (actor: string) => Stream.Stream<ExcelSessionStreamEvent>;
    readonly subscribeProbe: (
      actor: string,
      after?: number,
    ) => Stream.Stream<ExcelProbeStreamEvent>;
  }
>()("t3/excel/ExternalDebug") {}

type Session = {
  readonly actor: string;
  view: DebugSession;
  peer: DebugPeer | null;
  touched: number;
  sequence: number;
  readonly events: DebugEvent[];
  readonly scripts: Map<string, { readonly id: string; readonly url: string }>;
  readonly contexts: Map<
    number,
    { readonly id: number; readonly name: string; readonly origin: string }
  >;
  frames: DebugCallFrame[];
  frameAt: number;
  readonly frame: FrameCache;
  imageSequence: number;
  // The one capture in flight; every reader of the session shares it.
  framePending: Promise<void> | null;
  // Whether that capture is holding out for a new frame rather than answering at once.
  frameWaiting: boolean;
  imageUnavailable: boolean;
  frameStats: FrameCaptureStats | undefined;
  // Native helper frame sequence of the cached image; unchanged frames are not resent.
  nativeSequence: number;
  // After input, the next read waits briefly for a frame newer than this.
  awaitFrameAfter: number | undefined;
  readonly requests: Map<string, { url: string; method: string; status: number; started: number }>;
  // Reads waiting for something new to return.
  readonly waiters: Set<() => void>;
};

const wake = (session: Session) => {
  for (const waiter of session.waiters) waiter();
};
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
// The helper holds a frame request no longer than this.
const FRAME_WAIT_MS = 1500;
// How long a plain read waits on a capture another reader left holding out for a frame.
const SHARED_FRAME_WAIT_MS = 700;
// Gap between screenshots of a CDP page, and between retries of a window that cannot
// be captured.
const FRAME_GAP_MS = 1000;
const isWindow = (session: Session) => session.view.target.type === "mac-window";

const isDebugError = Schema.is(ExternalDebugError);
const wrap = (cause: unknown): ExternalDebugError =>
  isDebugError(cause)
    ? cause
    : externalDebugFailure(
        "unavailable",
        cause instanceof Error ? cause.message : "The external debug operation failed.",
        cause,
      );

const attempt = <A>(run: () => Promise<A>): Result<A> =>
  Effect.tryPromise({ try: run, catch: wrap });

const boundedSet = <K, V>(map: Map<K, V>, key: K, value: V, maximum: number) => {
  map.set(key, value);
  if (map.size > maximum) {
    const first = map.keys().next();
    if (!first.done) map.delete(first.value);
  }
};

const remoteText = (raw: unknown): string => {
  const value = record(raw);
  if (value.value !== undefined) {
    try {
      return JSON.stringify(value.value);
    } catch {
      return "(unserializable)";
    }
  }
  return string(value.description) || string(value.type);
};

// Native window actions and the inputs each forwards to the Mac helper.
const NATIVE_FIELDS: Partial<Record<DebugCommandAction, ReadonlyArray<keyof DebugCommand>>> = {
  click: ["x", "y", "ref", "button", "clickCount", "modifiers"],
  move: ["x", "y", "ref"],
  drag: ["x", "y", "toX", "toY", "modifiers"],
  scroll: ["x", "y", "deltaX", "deltaY"],
  type: ["text"],
  key: ["key", "modifiers"],
  press: ["ref"],
  snapshot: ["ref", "diff", "scope", "depth", "limit", "query", "interactive"],
  focus: [],
  permissions: [],
  pauseCapture: [],
  resumeCapture: [],
  metrics: [],
};

const OBSERVING_NATIVE_ACTIONS = new Set<DebugCommandAction>([
  "snapshot",
  "permissions",
  "metrics",
  "pauseCapture",
  "resumeCapture",
]);

function parseFrameStats(raw: unknown): FrameCaptureStats | undefined {
  const value = record(raw);
  if (
    typeof value.fps !== "number" &&
    typeof value.paused !== "boolean" &&
    typeof value.idle !== "boolean"
  ) {
    return undefined;
  }
  return {
    fps: number(value.fps),
    paused: value.paused === true,
    idle: value.idle === true,
    skippedUnchanged: Math.max(0, Math.round(number(value.skippedUnchanged))),
    lastEncodeMs: Math.max(0, number(value.lastEncodeMs)),
    lastBytes: Math.max(0, Math.round(number(value.lastBytes))),
  };
}

function parseMetrics(raw: unknown): ProbeProcessMetrics {
  const value = record(raw);
  return {
    cpuPercent: number(value.cpuPercent) || number(value.cpu),
    memoryMb: number(value.memoryMb) || number(value.memory),
    processCount: Math.max(0, Math.round(number(value.processCount) || number(value.processes))),
    sampledAt: number(value.sampledAt) || number(value.t) || Date.now(),
  };
}

function parsePermissions(raw: unknown): MacPermissionsStatus {
  const value = record(raw);
  return {
    screenRecording: value.screenRecording === true || value.screen === true,
    accessibility: value.accessibility === true,
    helperAvailable: value.helperAvailable !== false,
    helperError: typeof value.helperError === "string" ? value.helperError : null,
  };
}

type Run = {
  readonly actor: string;
  readonly sessionId: string;
  readonly controller: AbortController;
  report: BenchmarkReport;
  done: Promise<void>;
};

const make = Effect.gen(function* () {
  const transport = yield* ExternalDebugTransport;
  const configured = yield* Effect.serviceOption(ExcelPerformanceOptions);
  const serverConfig = yield* Effect.serviceOption(ServerConfig);
  const platform = yield* HostProcess.Platform;
  const envPortText = yield* Config.option(Config.String("CINDERDECK_EXCEL_PROBE_PORT")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const resolvedEnvPort = Option.match(envPortText, {
    onNone: () => undefined,
    onSome: (text) => Number(text),
  });
  const options: ExcelPerformanceOptions["Service"] = Option.getOrElse(configured, () => ({
    probePort:
      resolvedEnvPort !== undefined &&
      Number.isInteger(resolvedEnvPort) &&
      resolvedEnvPort > 0 &&
      resolvedEnvPort < 65536
        ? resolvedEnvPort
        : EXCEL_PROBE_DEFAULT_PORT,
    reportsDirectory: Option.match(serverConfig, {
      onNone: () => null,
      onSome: (config) => NodePath.join(config.stateDir, "excel-benchmarks"),
    }),
  }));

  const hub = new ProbeHub(options.probePort);
  const store = new BenchmarkStore(options.reportsDirectory);
  const runs = new Map<string, Run>();
  let closing = false;
  // Hold input ownership from before setup through native teardown.
  const benchmarkSessions = new Set<string>();
  const sessions = new Map<string, Session>();
  const reservations = new Map<string, string>();
  const attaching = new Set<Session>();
  const sessionChanges = yield* PubSub.unbounded<string>();
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const publishSessionsChanged = (actor: string) => {
    void runPromise(PubSub.publish(sessionChanges, actor)).catch(() => undefined);
  };

  const listSessionsFor = (actor: string): DebugSession[] =>
    [...sessions.values()].filter((s) => s.actor === actor).map((s) => s.view);

  const add = (
    session: Session,
    kind: DebugEvent["kind"],
    text: string,
    level: DebugEvent["level"] = "info",
  ) => {
    session.events.push({
      sequence: ++session.sequence,
      at: Date.now(),
      kind,
      level,
      text: redactDebugText(text, 4000),
    });
    if (session.events.length > 500) session.events.splice(0, session.events.length - 500);
    wake(session);
  };

  const handlePeerEvent = (session: Session, method: string, params: Record<string, unknown>) => {
    if (method === "Native.disconnected") {
      add(
        session,
        "connection",
        `Mac capture stopped (${redactDebugText(string(params.domain), 100)} ${number(params.code)}).`,
        "warning",
      );
      publishSessionsChanged(session.actor);
    } else if (method === "Runtime.consoleAPICalled") {
      const type = string(params.type);
      add(
        session,
        "console",
        array(params.args).slice(0, 20).map(remoteText).join(" "),
        type === "error" || type === "assert" ? "error" : type === "warning" ? "warning" : "info",
      );
    } else if (method === "Runtime.exceptionThrown") {
      const details = record(params.exceptionDetails);
      add(
        session,
        "exception",
        `${remoteText(details.exception) || string(details.text)} ${debugURL(string(details.url))}:${number(details.lineNumber) + 1}`,
        "error",
      );
    } else if (method === "Runtime.executionContextCreated") {
      const ctx = record(params.context);
      boundedSet(
        session.contexts,
        number(ctx.id),
        {
          id: number(ctx.id),
          name: redactDebugText(string(ctx.name), 200),
          origin: debugURL(string(ctx.origin)),
        },
        64,
      );
    } else if (method === "Runtime.executionContextDestroyed") {
      session.contexts.delete(number(params.executionContextId));
    } else if (method === "Runtime.executionContextsCleared") {
      session.contexts.clear();
    } else if (method === "Debugger.scriptParsed") {
      const id = string(params.scriptId);
      if (id && id.length <= 240) {
        boundedSet(session.scripts, id, { id, url: debugURL(string(params.url)) }, 1000);
      }
    } else if (method === "Debugger.globalObjectCleared") {
      session.scripts.clear();
      session.frames = [];
      session.view = { ...session.view, paused: false };
      publishSessionsChanged(session.actor);
    } else if (method === "Debugger.paused") {
      session.view = { ...session.view, paused: true };
      session.frames = array(params.callFrames)
        .slice(0, 40)
        .map((raw) => {
          const frame = record(raw);
          const location = record(frame.location);
          return {
            callFrameId: string(frame.callFrameId).slice(0, 240),
            functionName: redactDebugText(string(frame.functionName), 500),
            url: debugURL(string(frame.url)),
            lineNumber: Math.max(0, Math.round(number(location.lineNumber))),
            columnNumber: Math.max(0, Math.round(number(location.columnNumber))),
          };
        });
      add(session, "debugger", `Paused: ${string(params.reason)}`);
      publishSessionsChanged(session.actor);
    } else if (method === "Debugger.resumed") {
      session.view = { ...session.view, paused: false };
      session.frames = [];
      add(session, "debugger", "Resumed");
      publishSessionsChanged(session.actor);
    } else if (method === "Page.frameNavigated") {
      const frame = record(params.frame);
      if (!frame.parentId) {
        const url = debugURL(string(frame.url));
        session.view = { ...session.view, target: { ...session.view.target, url } };
        session.frame.clear();
        session.frameAt = 0;
        add(session, "navigation", url);
        publishSessionsChanged(session.actor);
      }
    } else if (method === "Network.requestWillBeSent") {
      const request = record(params.request);
      boundedSet(
        session.requests,
        string(params.requestId),
        {
          url: debugURL(string(request.url)),
          method: string(request.method).slice(0, 16),
          status: 0,
          started: number(params.timestamp),
        },
        1000,
      );
    } else if (method === "Network.responseReceived") {
      const request = session.requests.get(string(params.requestId));
      if (request) request.status = number(record(params.response).status);
    } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      const id = string(params.requestId);
      const request = session.requests.get(id);
      session.requests.delete(id);
      if (request) {
        const failed = method === "Network.loadingFailed";
        const elapsedMs = Math.max(
          0,
          Math.round((number(params.timestamp) - request.started) * 1000),
        );
        add(
          session,
          "network",
          `${request.method} ${request.status || (failed ? "FAILED" : "-")} ${request.url} · ${elapsedMs} ms${failed ? ` · ${string(params.errorText)}` : ""}`,
          failed || request.status >= 400 ? "error" : "info",
        );
      }
    }
  };

  const closeSession = async (session: Session) => {
    const peer = session.peer;
    session.peer = null;
    session.view = { ...session.view, state: "disconnected", paused: false };
    session.frame.clear();
    session.frames = [];
    wake(session);
    if (peer) {
      // Removing our debugger releases breakpoints and paused execution without closing the host app.
      try {
        if (session.view.target.type !== "mac-window") await peer.call("Debugger.disable");
      } catch {
        /* already gone */
      }
      peer.close();
    }
    publishSessionsChanged(session.actor);
  };

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.touched > 15 * 60_000) {
        sessions.delete(id);
        void closeSession(session);
      }
    }
    hub.expire(60 * 60_000);
  }, 60_000);
  sweep.unref();

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closing = true;
      clearInterval(sweep);
      for (const run of runs.values()) run.controller.abort();
      yield* Effect.forEach([...runs.values()], (run) => Effect.promise(() => run.done), {
        concurrency: 4,
        discard: true,
      });
      hub.close();
      yield* Effect.forEach(
        [...attaching, ...sessions.values()],
        (session) => Effect.promise(() => closeSession(session)),
        { concurrency: 4, discard: true },
      );
      sessions.clear();
    }),
  );

  const getSession = (actor: string, id: string): Session => {
    const session = sessions.get(id);
    if (!session || session.actor !== actor) throw externalDebugFailure("session_missing");
    session.touched = Date.now();
    return session;
  };

  const peerFor = (session: Session): DebugPeer => {
    if (!session.peer || session.view.state !== "connected") {
      throw externalDebugFailure("disconnected");
    }
    return session.peer;
  };

  const permissions: ExternalDebug["Service"]["permissions"] = Effect.fn(
    "ExternalDebug.permissions",
  )(function* () {
    return yield* attempt(async () => {
      if (transport.permissions) return await transport.permissions();
      return await macPermissions();
    });
  });

  const discover: ExternalDebug["Service"]["discover"] = Effect.fn("ExternalDebug.discover")(
    function* (input) {
      return yield* attempt(async () =>
        (await transport.discover(debugEndpoint(input.endpoint).href)).map(
          ({ socketURL: _socket, ...target }) => target,
        ),
      );
    },
  );

  const attach: ExternalDebug["Service"]["attach"] = Effect.fn("ExternalDebug.attach")(
    function* (actor, input) {
      return yield* attempt(async () => {
        const endpoint = debugEndpoint(input.endpoint).href;
        const key = `${endpoint}\0${input.targetId}`;
        if (
          reservations.has(key) ||
          sessions.size + reservations.size >= 16 ||
          [...sessions.values()].filter((s) => s.actor === actor).length +
            [...reservations.values()].filter((owner) => owner === actor).length >=
            4 ||
          [...sessions.values()].some(
            (s) =>
              s.view.state === "connected" &&
              s.view.endpoint === endpoint &&
              s.view.target.id === input.targetId,
          )
        ) {
          throw externalDebugFailure("busy");
        }
        reservations.set(key, actor);
        let session: Session | undefined;
        try {
          const target = (await transport.discover(endpoint)).find((t) => t.id === input.targetId);
          if (closing) throw externalDebugFailure("disconnected");
          if (!target) throw externalDebugFailure("target_missing");
          const { socketURL: _socket, ...publicTarget } = target;
          session = {
            actor,
            view: {
              sessionId: NodeCrypto.randomUUID(),
              endpoint,
              target: publicTarget,
              state: "connected",
              paused: false,
              capturePaused: false,
            },
            peer: null,
            touched: Date.now(),
            sequence: 0,
            events: [],
            scripts: new Map(),
            contexts: new Map(),
            requests: new Map(),
            frames: [],
            frame: new FrameCache(),
            imageSequence: 0,
            frameAt: 0,
            framePending: null,
            frameWaiting: false,
            imageUnavailable: false,
            frameStats: undefined,
            nativeSequence: 0,
            awaitFrameAfter: undefined,
            waiters: new Set(),
          };
          const current = session;
          const peer = await transport.connect(
            target,
            (method, params) => handlePeerEvent(current, method, params),
            () => {
              current.view = { ...current.view, state: "disconnected", paused: false };
              current.frame.clear();
              current.frames = [];
              current.requests.clear();
              add(
                current,
                "connection",
                "Runtime disconnected. Refresh targets to reconnect.",
                "warning",
              );
              publishSessionsChanged(current.actor);
            },
          );
          if (closing) {
            peer.close();
            throw externalDebugFailure("disconnected");
          }
          session.peer = peer;
          attaching.add(session);
          // Enable observation only; never navigate or disrupt Office sign-in state.
          if (target.type !== "mac-window") {
            await peer.call("Runtime.enable");
            await peer.call("Page.enable");
            await peer.call("Network.enable", {
              maxTotalBufferSize: 0,
              maxResourceBufferSize: 0,
              maxPostDataSize: 0,
            });
            try {
              await peer.call("Debugger.enable", { maxScriptsCacheSize: 1_000_000 });
            } catch {
              add(
                session,
                "debugger",
                "Source debugging is unavailable in this runtime.",
                "warning",
              );
            }
          }
          if (closing || session.view.state !== "connected")
            throw externalDebugFailure("disconnected");
          add(
            session,
            "connection",
            target.type === "mac-window"
              ? "Viewing the selected Mac window. WebKit debugging stays in the host's Web Inspector."
              : "Attached to the existing runtime. Excel keeps its Office and sign-in context.",
          );
          sessions.set(session.view.sessionId, session);
          publishSessionsChanged(actor);
          return session.view;
        } catch (cause) {
          if (session) await closeSession(session);
          throw cause;
        } finally {
          if (session) attaching.delete(session);
          reservations.delete(key);
        }
      });
    },
  );

  const open: ExternalDebug["Service"]["open"] = Effect.fn("ExternalDebug.open")(
    function* (_actor, input) {
      const endpoint = yield* attempt(async () => debugEndpoint(input.endpoint).href);
      if (!endpoint.startsWith("mac:")) {
        return yield* externalDebugFailure(
          "unsupported",
          "Only mac://local supports launching applications.",
        );
      }
      if (!transport.open) {
        return yield* externalDebugFailure("unsupported");
      }
      yield* attempt(() => transport.open!(input.bundleId));
      const discovered = yield* discover({ endpoint: "mac://local" });
      const targets = discovered.filter(
        (target) => target.bundleId === input.bundleId || target.url === input.bundleId,
      );
      return {
        opened: true,
        windows: targets.length > 0,
        targets,
      };
    },
  );

  // Captures the session's picture. One capture runs at a time and every reader shares
  // it. With `waitMs`, a window capture holds out that long for a frame newer than the
  // one already held instead of answering at once.
  const capture = (session: Session, wait: { waitMs?: number; interactive?: boolean } = {}) => {
    session.framePending ??= (async () => {
      session.frameAt = Date.now();
      const unavailable = session.imageUnavailable;
      let changed = false;
      try {
        const native = isWindow(session);
        const after = session.awaitFrameAfter;
        session.awaitFrameAfter = undefined;
        const holding = native && wait.waitMs !== undefined && session.frame.available;
        session.frameWaiting = holding;
        const value = native
          ? await peerFor(session).call("Native.frame", {
              ...(session.frame.available ? { known: session.nativeSequence } : {}),
              ...(holding
                ? { after: session.nativeSequence, waitMs: wait.waitMs }
                : after === undefined
                  ? {}
                  : { after, waitMs: 600 }),
              binary: true,
              ...(wait.interactive ? { interactive: true } : {}),
            })
          : await peerFor(session).call("Page.captureScreenshot", {
              format: "jpeg",
              quality: 55,
              fromSurface: true,
              captureBeyondViewport: false,
            });
        if (native) {
          session.nativeSequence = number(value.sequence);
          const stats = parseFrameStats(value.stats ?? value.frameStats);
          if (stats) session.frameStats = stats;
        }
        if (!(native && value.unchanged === true && session.frame.available)) {
          if (session.view.state === "connected" && session.frame.accept(value)) {
            session.imageSequence += 1;
            changed = true;
          }
        }
        session.imageUnavailable = false;
      } catch (cause) {
        session.frame.clear();
        session.imageUnavailable = true;
        if (isDebugError(cause) && cause.reason === "target_missing") {
          session.view = { ...session.view, state: "disconnected" };
          session.peer?.close();
          session.peer = null;
          changed = true;
          publishSessionsChanged(session.actor);
        }
      } finally {
        session.framePending = null;
        session.frameWaiting = false;
        if (changed || unavailable !== session.imageUnavailable) wake(session);
      }
    })();
    return session.framePending;
  };
  // A paused capture keeps its last picture; nothing new is asked of the helper.
  const wantsPicture = (session: Session, input: DebugRead) =>
    input.screenshot && !session.view.capturePaused && session.view.state === "connected";
  // Whether a held read may start a capture now. A CDP screenshot is taken at most once
  // a second, and a window that cannot be captured is retried no more often than that.
  const captureDue = (session: Session) =>
    (isWindow(session) && !session.imageUnavailable) ||
    Date.now() - session.frameAt >= FRAME_GAP_MS;
  // Holds a read until it has something new to return: an event, a disconnect, a changed
  // picture, or the picture becoming available or unavailable.
  const awaitNews = async (session: Session, input: DebugRead, waitMs: number) => {
    const deadline = Date.now() + waitMs;
    const unavailable = session.imageUnavailable;
    const ready = () =>
      session.sequence > input.after ||
      session.view.state !== "connected" ||
      (input.screenshot &&
        ((session.frame.available && input.afterImage !== session.imageSequence) ||
          session.imageUnavailable !== unavailable));
    const next = () =>
      wantsPicture(session, input)
        ? (session.framePending ??
          (captureDue(session)
            ? capture(session, {
                waitMs: Math.max(0, Math.min(FRAME_WAIT_MS, deadline - Date.now())),
                ...(input.interactive ? { interactive: true } : {}),
              })
            : null))
        : null;
    for (let round = 0; ; round++) {
      const started = Date.now();
      // Too little time is left for another capture to be worth starting.
      if (round > 0 && deadline - started < 20) {
        await delay(deadline - started);
        return;
      }
      let pending = next();
      // A capture that answers at once belongs to this read: wait for its picture, then
      // hold out for the one after it.
      if (pending && !session.frameWaiting) {
        await pending;
        if (ready()) return;
        pending = session.frame.available ? next() : null;
      }
      if (ready()) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const pause = pending
        ? remaining
        : Math.min(
            remaining,
            wantsPicture(session, input)
              ? FRAME_GAP_MS - (Date.now() - session.frameAt)
              : remaining,
          );
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          session.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.max(10, pause));
        session.waiters.add(done);
        void pending?.then(done);
      });
      if (ready()) return;
      // A capture that answers at once with nothing new must not become a busy loop.
      if (pending && Date.now() - started < 50) await delay(Math.min(50, deadline - Date.now()));
    }
  };

  const read: ExternalDebug["Service"]["read"] = Effect.fn("ExternalDebug.read")(
    function* (actor, input) {
      return yield* attempt(async () => {
        const session = getSession(actor, input.sessionId);
        if (input.after > session.sequence) {
          throw externalDebugFailure("invalid_command", "after sequence exceeds session sequence.");
        }
        if (input.waitMs !== undefined) await awaitNews(session, input, input.waitMs);
        else if (wantsPicture(session, input)) {
          // Another reader's capture may be holding out for a new frame; the picture held
          // is current until that one arrives, so wait on it only briefly.
          if (session.framePending && session.frameWaiting && session.frame.available) {
            await Promise.race([session.framePending, delay(SHARED_FRAME_WAIT_MS)]);
          } else if (
            session.framePending ||
            isWindow(session) ||
            Date.now() - session.frameAt >= FRAME_GAP_MS
          ) {
            await capture(session, input.interactive ? { interactive: true } : {});
          }
        }
        const first = session.events[0]?.sequence ?? 1;
        const events = session.events.filter((e) => e.sequence > input.after).slice(0, 100);
        return {
          session: session.view,
          events,
          nextSequence: events.at(-1)?.sequence ?? session.sequence,
          dropped: Math.max(0, first - input.after - 1),
          image:
            input.screenshot && input.afterImage !== session.imageSequence
              ? session.frame.base64
              : null,
          imageSequence: session.imageSequence,
          ...(session.frame.available && session.frame.at !== null
            ? { imageAt: session.frame.at }
            : {}),
          imageUnavailable: session.imageUnavailable,
          ...(session.frameStats === undefined ? {} : { frameStats: session.frameStats }),
          callFrames: session.frames,
        };
      });
    },
  );

  // Native window actions, shared by debug commands and benchmark steps.
  const executeNative = async (session: Session, input: DebugCommand) => {
    const call = (method: string, params?: Record<string, unknown>) =>
      peerFor(session).call(method, params);
    const fields = NATIVE_FIELDS[input.action];
    if (!fields) throw externalDebugFailure("unsupported");
    const params: Record<string, unknown> = {};
    for (const field of fields) {
      if (input[field] !== undefined) params[field] = input[field];
    }
    const has = (...keys: ReadonlyArray<keyof DebugCommand>) =>
      keys.every((key) => input[key] !== undefined);
    if (
      ((input.action === "click" || input.action === "move") && !has("ref") && !has("x", "y")) ||
      (input.action === "scroll" && !has("x", "y")) ||
      (input.action === "drag" && !has("x", "y", "toX", "toY")) ||
      (input.action === "press" && !has("ref")) ||
      (input.action === "type" && !input.text) ||
      (input.action === "key" && !has("key"))
    ) {
      throw externalDebugFailure("invalid_command");
    }

    const observing = OBSERVING_NATIVE_ACTIONS.has(input.action);
    try {
      const result = await call(`Native.${input.action}`, params);
      if (input.action === "snapshot" && string(result.text).length > 140_000) {
        throw externalDebugFailure("too_large");
      }
      if (input.action === "pauseCapture" || input.action === "resumeCapture") {
        const paused = input.action === "pauseCapture";
        session.view = { ...session.view, capturePaused: paused };
        if (!paused) {
          session.frameAt = 0;
          wake(session);
        }
        publishSessionsChanged(session.actor);
      }
      if (!observing) {
        session.awaitFrameAfter = session.nativeSequence;
        session.frameAt = 0;
        // Keep test evidence without copying typed workbook text into the action log.
        add(
          session,
          "action",
          `${input.action} accepted${input.action === "key" ? ` (${[...(input.modifiers ?? []), input.key].join("+")})` : input.ref ? ` (${input.ref})` : ""}`,
        );
      }
      return result;
    } catch (cause) {
      add(session, "action", `${input.action} failed: ${wrap(cause).reason}`, "error");
      throw cause;
    }
  };

  const command: ExternalDebug["Service"]["command"] = Effect.fn("ExternalDebug.command")(
    function* (actor, input) {
      return yield* attempt(async () => {
        const session = getSession(actor, input.sessionId);
        const peer = peerFor(session);
        const call = (method: string, params?: Record<string, unknown>) =>
          peer.call(method, params);

        if (isWindow(session)) {
          // A running benchmark owns this window's input; observation stays available.
          if (
            benchmarkSessions.has(session.view.sessionId) &&
            !OBSERVING_NATIVE_ACTIONS.has(input.action)
          ) {
            throw externalDebugFailure("busy", "A benchmark is currently driving this window.");
          }
          const result = await executeNative(session, input);
          if (input.action === "snapshot") {
            return {
              ok: true,
              text: string(result.text),
              ...(typeof result.elements === "number"
                ? { elements: Math.max(0, Math.round(result.elements)) }
                : {}),
              ...(typeof result.truncated === "boolean" ? { truncated: result.truncated } : {}),
              ...(typeof result.cached === "boolean" ? { cached: result.cached } : {}),
              ...(typeof result.diffed === "boolean" ? { diffed: result.diffed } : {}),
            };
          }
          if (input.action === "permissions") {
            return { ok: true, permissions: parsePermissions(result) };
          }
          if (input.action === "metrics") {
            return { ok: true, metrics: parseMetrics(result) };
          }
          return {
            ok: true,
            ...(typeof result.at === "number" ? { at: result.at } : {}),
            text: JSON.stringify(result),
          };
        }

        if (input.action in NATIVE_FIELDS) throw externalDebugFailure("unsupported");

        let result: Record<string, unknown>;
        switch (input.action) {
          case "evaluate": {
            if (!input.expression?.trim()) throw externalDebugFailure("invalid_command");
            const params = {
              expression: input.expression,
              returnByValue: true,
              generatePreview: false,
              silent: false,
              timeout: 5000,
              objectGroup: "cinderdeck-external",
            };
            try {
              result = await call("Runtime.evaluate", { ...params, awaitPromise: true });
            } finally {
              try {
                await call("Runtime.releaseObjectGroup", { objectGroup: "cinderdeck-external" });
              } catch {
                /* runtime may have navigated */
              }
            }
            break;
          }
          case "dom": {
            const selector = input.selector?.trim();
            const expression = selector
              ? `(function(){ var el = document.querySelector(${JSON.stringify(selector)}); return el ? el.outerHTML.slice(0, 120000) : null; })()`
              : "document.documentElement.outerHTML.slice(0, 120000)";
            result = await call("Runtime.evaluate", {
              expression,
              returnByValue: true,
              timeout: 5000,
            });
            break;
          }
          case "sources":
            result = {
              scripts: [...session.scripts.values()].slice(-200),
              totalScripts: session.scripts.size,
              contexts: [...session.contexts.values()],
            };
            break;
          case "source":
            if (!input.scriptId || !session.scripts.has(input.scriptId)) {
              throw externalDebugFailure("invalid_command");
            }
            result = await call("Debugger.getScriptSource", { scriptId: input.scriptId });
            break;
          case "breakpoint":
            if (input.lineNumber === undefined) throw externalDebugFailure("invalid_command");
            if (input.scriptId) {
              if (!session.scripts.has(input.scriptId)) {
                throw externalDebugFailure("invalid_command");
              }
              result = await call("Debugger.setBreakpoint", {
                location: {
                  scriptId: input.scriptId,
                  lineNumber: input.lineNumber,
                  columnNumber: input.columnNumber ?? 0,
                },
              });
            } else if (input.url) {
              result = await call("Debugger.setBreakpointByUrl", {
                url: input.url,
                lineNumber: input.lineNumber,
                columnNumber: input.columnNumber ?? 0,
              });
            } else {
              throw externalDebugFailure("invalid_command");
            }
            break;
          case "removeBreakpoint":
            if (!input.breakpointId) throw externalDebugFailure("invalid_command");
            result = await call("Debugger.removeBreakpoint", { breakpointId: input.breakpointId });
            break;
          case "exceptions":
            result = await call("Debugger.setPauseOnExceptions", {
              state: input.state ?? "none",
            });
            break;
          default:
            result = await call(`Debugger.${input.action}`);
            break;
        }
        const text = JSON.stringify(sanitizeDebugValue(result), null, 2);
        if (text.length > 140_000) throw externalDebugFailure("too_large");
        add(session, "debugger", `${input.action} completed`);
        const breakpointId = string(result.breakpointId);
        return {
          ok: true,
          text,
          ...(breakpointId ? { breakpointId } : {}),
        };
      });
    },
  );

  const probe: ExternalDebug["Service"]["probe"] = Effect.fn("ExternalDebug.probe")(
    function* (actor, input) {
      return yield* attempt(async () => {
        let setup: ProbeSetup | null = null;
        let applied: ReadonlyArray<ProbePatch> | undefined;
        let page: { events: ProbeEvent[]; cursor: number } | undefined;
        switch (input.action) {
          case "setup":
            if (!input.projectRoot) {
              throw externalDebugFailure(
                "invalid_command",
                "projectRoot is required for probe setup.",
              );
            }
            setup = await detectProbeSetup(input.projectRoot, hub.listeningPort);
            break;
          case "applySetup":
          case "removeSetup": {
            if (!input.projectRoot) {
              throw externalDebugFailure(
                "invalid_command",
                "projectRoot is required for probe setup.",
              );
            }
            const change = input.action === "applySetup" ? applySetup : removeSetup;
            ({ setup, applied } = await change(input.projectRoot, hub.listeningPort, {
              patchIds: input.patchIds,
              expect: input.expect,
            }));
            break;
          }
          case "arm":
            await hub.ensureListening();
            hub.arm(actor);
            // An idle page checks in every few seconds; return as soon as one does.
            await hub.waitForClient(input.waitForClientMs ?? 12_000);
            break;
          case "disarm":
            hub.disarm(actor);
            break;
          case "reset":
            hub.reset(actor);
            break;
          case "status":
            // Listening lets an installed probe report itself before anything is armed.
            await hub.ensureListening().catch(() => undefined);
            break;
          case "read": {
            const limit = input.limit ?? 200;
            page = hub.read(actor, input.after ?? 0, limit, input.kinds);
            // With waitMs, an empty read stays open until a matching event arrives.
            const deadline = Date.now() + (input.waitMs ?? 0);
            while (!page.events.length && hub.isArmed(actor)) {
              const remaining = deadline - Date.now();
              if (remaining <= 0) break;
              await hub.waitForIngest(remaining);
              page = hub.read(actor, Math.max(input.after ?? 0, page.cursor), limit, input.kinds);
            }
            break;
          }
          case "diagnose":
            break;
        }
        return {
          status: hub.status(actor),
          events: page?.events ?? [],
          setup,
          ...(page ? { cursor: page.cursor } : {}),
          ...(input.action === "diagnose" || input.include?.includes("diagnostics")
            ? { diagnostics: hub.diagnostics(actor) }
            : {}),
          ...(applied ? { applied: applied.slice(0, 10) } : {}),
        };
      });
    },
  );

  const waitForRun = async (run: Run, waitMs: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    });
    try {
      await Promise.race([run.done, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };

  const filterSamples = (report: BenchmarkReport | null, includeSamples: boolean | undefined) =>
    report && !includeSamples ? { ...report, samples: [] } : report;

  const startBenchmark = async (
    actor: string,
    session: Session,
    input: BenchmarkRequest,
    steps: NonNullable<BenchmarkRequest["steps"]>,
  ): Promise<BenchmarkResult> => {
    const baseline = input.baselineId
      ? await store.get(input.baselineId, actor)
      : input.baselineTag
        ? await store.tagged(input.baselineTag, actor)
        : null;
    if (input.baselineId && !baseline) {
      throw externalDebugFailure("invalid_command", `Baseline ${input.baselineId} not found.`);
    }

    const warnings: string[] = [];
    if (input.baselineTag && !input.baselineId && !baseline) {
      warnings.push(
        `No completed benchmark is tagged "${input.baselineTag}", so nothing was compared.`,
      );
    }
    await hub.ensureListening().catch(() => {
      warnings.push(
        hub.status(actor).unavailable ??
          "The probe listener is unavailable; Office.js and network metrics are missing.",
      );
    });
    const requireSession = () => {
      if (closing || !sessions.has(session.view.sessionId) || session.view.state !== "connected")
        throw externalDebugFailure("disconnected");
    };
    requireSession();
    const release = hub.retain(actor);
    let registered = false;
    try {
      // Give an installed probe a moment to switch from idle polling to streaming.
      if (!(await hub.waitForClient(3000))) {
        warnings.push(
          "No add-in probe is connected, so Office.js, network, mark/measure and console metrics are missing. Use cinderdeck_excel_probe setup to install the development hook, then reload the add-in.",
        );
      }

      requireSession();
      let paint = true;
      let processes = 0;
      try {
        const enabled = await peerFor(session).call("Native.benchmark", { enabled: true });
        processes = Math.max(0, Math.round(number(enabled.processes)));
        if (enabled.grouped === false) {
          warnings.push(
            "CPU and memory cover only the app process; its WebKit processes could not be grouped.",
          );
        }
      } catch {
        paint = false;
        warnings.push(
          "Repaint timing and CPU/memory sampling are unavailable for this window; durations use add-in activity only.",
        );
      }

      requireSession();
      const plan = {
        iterations: input.iterations ?? 5,
        warmup: input.warmup ?? 1,
        setup: input.setup ?? [],
        steps,
        region: input.region ?? null,
        settleMs: input.settleMs ?? 600,
        timeoutMs: input.timeoutMs ?? 20_000,
        paint,
      };
      const id = `bench-${NodeCrypto.randomUUID()}`;
      const report: BenchmarkReport = {
        id,
        name: input.name?.trim() || `${session.view.target.app || "Excel"} benchmark`,
        state: "running",
        createdAt: Date.now(),
        finishedAt: null,
        progress: { iteration: 0, iterations: plan.warmup + plan.iterations, step: "" },
        target: { app: session.view.target.app ?? "", title: session.view.target.title },
        clients: hub.connectedClients().filter((client) => client.connected).length,
        iterations: plan.iterations,
        warmup: plan.warmup,
        region: plan.region,
        paintMeasured: paint,
        processesMeasured: processes,
        steps: [],
        samples: [],
        warnings,
        error: null,
        comparison: null,
        spec: {
          setup: [...plan.setup],
          steps: [...plan.steps],
          settleMs: plan.settleMs,
          timeoutMs: plan.timeoutMs,
        },
        ...(input.tag?.trim() ? { tags: [input.tag.trim()] } : {}),
      };
      const run: Run = {
        actor,
        sessionId: session.view.sessionId,
        controller: new AbortController(),
        report,
        done: Promise.resolve(),
      };

      const deps: BenchmarkDeps = {
        now: () => Date.now(),
        sleep: (ms) =>
          NodeTimersPromises.setTimeout(ms, undefined, { signal: run.controller.signal }),
        act: async (step) => {
          const {
            label: _label,
            waitMs: _wait,
            until: _until,
            settleMs: _settle,
            timeoutMs: _timeout,
            action,
            ...fields
          } = step;
          session.touched = Date.now();
          if (action === "wait") return Date.now();
          const result = await executeNative(session, {
            sessionId: session.view.sessionId,
            action,
            ...fields,
          });
          return number(result.at) || Date.now();
        },
        timeline: async (since) => {
          const value = await peerFor(session).call("Native.timeline", { since });
          return {
            changes: array(value.changes).map((raw) => {
              const change = record(raw);
              return {
                t: number(change.t),
                area: number(change.area),
                rects: array(change.rects).map((rect) => array(rect).map(number)),
              };
            }),
            samples: array(value.samples).map((raw) => {
              const sample = record(raw);
              return {
                t: number(sample.t),
                cpu: number(sample.cpu),
                memory: number(sample.memory),
                processes: Math.max(0, Math.round(number(sample.processes))),
              };
            }),
          };
        },
        metrics: async () => {
          try {
            const raw = await peerFor(session).call("Native.metrics");
            const m = parseMetrics(raw);
            return {
              t: m.sampledAt,
              cpu: m.cpuPercent,
              memory: m.memoryMb,
              processes: m.processCount,
            };
          } catch {
            return null;
          }
        },
        probeEvents: (from, to) => hub.events(actor, from, to),
        probeActivity: () => hub.activity(),
        probeClients: () => hub.connectedClients(),
        waitForActivity: (timeoutMs) => hub.waitForIngest(timeoutMs),
        flush: () => hub.flush(1000),
        cancelled: () =>
          run.controller.signal.aborted || closing || session.view.state !== "connected",
        progress: (iteration, step) => {
          run.report = {
            ...run.report,
            progress: { ...run.report.progress, iteration, step },
          };
        },
      };

      runs.set(id, run);
      store.put(report, actor);
      add(
        session,
        "action",
        `benchmark started (${plan.iterations} iterations, ${plan.steps.length} steps)`,
      );
      run.done = runBenchmark(deps, plan, report, (next) => {
        run.report = next;
      })
        .then(async (finished) => {
          run.report = baseline
            ? { ...finished, comparison: compareReports(finished.steps, baseline) }
            : finished;
          await store.save(run.report, actor).catch(() => {
            run.report = {
              ...run.report,
              warnings: [
                ...run.report.warnings,
                "The report could not be saved for later comparison.",
              ],
            };
            store.put(run.report, actor);
          });
          add(session, "action", `benchmark ${run.report.state}`);
        })
        .finally(async () => {
          release();
          if (session.view.state === "connected") {
            await session.peer?.call("Native.benchmark", { enabled: false }).catch(() => undefined);
          }
          benchmarkSessions.delete(session.view.sessionId);
          runs.delete(id);
        });
      registered = true;
      if (input.waitMs) {
        await waitForRun(run, input.waitMs);
      }
      return { report: filterSamples(run.report, input.includeSamples), reports: [] };
    } finally {
      if (!registered) release();
    }
  };

  const benchmark: ExternalDebug["Service"]["benchmark"] = Effect.fn("ExternalDebug.benchmark")(
    function* (actor, input) {
      return yield* attempt(async () => {
        if (input.action === "list") {
          return { report: null, reports: (await store.list(actor)).map(listing) };
        }
        if (input.action === "delete") {
          if (!input.runId) {
            throw externalDebugFailure("invalid_command", "runId is required to delete a report.");
          }
          const activeRun = runs.get(input.runId);
          if (activeRun && activeRun.actor !== actor) {
            throw externalDebugFailure("session_missing");
          }
          if (activeRun) {
            activeRun.controller.abort();
            await activeRun.done;
          }
          if ((await store.delete(input.runId, actor)) === "running") {
            throw externalDebugFailure("busy", "The benchmark is still running.");
          }
          return { report: null, reports: (await store.list(actor)).map(listing) };
        }
        if (input.action !== "start") {
          if (!input.runId) throw externalDebugFailure("invalid_command", "runId is required.");
          const run = runs.get(input.runId);
          if (run && run.actor !== actor) throw externalDebugFailure("session_missing");
          if (input.action === "tag") {
            // A report still being written is not relabelled.
            if (run?.report.state === "running") {
              throw externalDebugFailure("busy", "The benchmark is still running.");
            }
            if (run) await run.done;
            const tagged = await store.tag(input.runId, input.tag ?? "", actor);
            if (!tagged) throw externalDebugFailure("session_missing");
            if (run) run.report = tagged;
            return { report: filterSamples(tagged, input.includeSamples), reports: [] };
          }
          if (input.action === "export") {
            const report = run?.report ?? (await store.get(input.runId, actor));
            if (!report) throw externalDebugFailure("session_missing");
            return {
              report: filterSamples(report, false),
              reports: [],
              exported: exportReport(report, input.format ?? "json"),
            };
          }
          if (run && input.action === "cancel") run.controller.abort();
          if (run && input.waitMs) {
            await waitForRun(run, input.waitMs);
          }
          const report = run?.report ?? (await store.get(input.runId, actor));
          if (!report) throw externalDebugFailure("session_missing");
          return { report: filterSamples(report, input.includeSamples), reports: [] };
        }

        if (!input.sessionId || !input.steps?.length) {
          throw externalDebugFailure("invalid_command", "sessionId and steps are required.");
        }
        const session = getSession(actor, input.sessionId);
        peerFor(session);
        if (session.view.target.type !== "mac-window") {
          throw externalDebugFailure(
            "unsupported",
            "Benchmarks require a mac-window session for paint & input measurement.",
          );
        }
        if (benchmarkSessions.has(session.view.sessionId)) {
          throw externalDebugFailure("busy", "A benchmark is already running on this session.");
        }
        // Claimed before the first await, so two starts cannot both pass the check above.
        benchmarkSessions.add(session.view.sessionId);
        try {
          return await startBenchmark(actor, session, input, input.steps);
        } catch (error) {
          benchmarkSessions.delete(session.view.sessionId);
          throw error;
        }
      });
    },
  );

  const workbook: ExternalDebug["Service"]["workbook"] = Effect.fn("ExternalDebug.workbook")(
    function* (actor, input) {
      return yield* attempt(async () => {
        // The add-in reaches the command channel through the probe listener.
        const wasListening = hub.status(actor).listening;
        await hub.ensureListening().catch(() => undefined);
        // A page that was idle while nothing listened needs a moment to check in.
        if (!wasListening && input.action !== "clients" && !hub.activity().clients) {
          await hub.waitForClient(2000);
        }
        return await runWorkbook(
          {
            command: (request) => hub.command(request),
            clients: () => hub.connectedClients(),
            audit: (text, level) => {
              for (const session of sessions.values()) {
                if (session.actor === actor && session.view.state === "connected") {
                  add(session, "action", text, level);
                }
              }
            },
          },
          input,
        );
      });
    },
  );

  const doctor: ExternalDebug["Service"]["doctor"] = Effect.fn("ExternalDebug.doctor")(
    function* (actor, input) {
      return yield* attempt(() =>
        runDoctor(
          systemDoctorDeps({
            stateDir: Option.match(serverConfig, {
              onNone: () => null,
              onSome: (config) => config.stateDir,
            }),
            getAppInfo: transport.appInfo ? (bundleId) => transport.appInfo!(bundleId) : null,
            getPermissions: transport.permissions
              ? async () => {
                  const status = await transport.permissions!();
                  // An unreachable helper cannot say either way: report unknown, not denied.
                  if (!status.helperAvailable) throw externalDebugFailure("native_unavailable");
                  return status;
                }
              : null,
            probeStatus: () => hub.status(actor),
            platform,
            ...options.doctor,
          }),
          input,
        ),
      );
    },
  );

  const conflicts: ExternalDebug["Service"]["conflicts"] = Effect.fn("ExternalDebug.conflicts")(
    function* (actor, input) {
      return yield* attempt(async () => {
        const endpoint = debugEndpoint(input.endpoint).href;
        const all = [...sessions.values()];
        const target = all.filter(
          (s) =>
            s.view.state === "connected" &&
            s.view.endpoint === endpoint &&
            s.view.target.id === input.targetId,
        );
        const own = all.filter((s) => s.actor === actor);
        const candidates = target.length
          ? target
          : own.length + [...reservations.values()].filter((owner) => owner === actor).length >= 4
            ? own
            : all.length + reservations.size >= 16
              ? all
              : [];
        return candidates.flatMap((s) => {
          const prefix = "external-debug:thread:";
          const threadId = s.actor.startsWith(prefix)
            ? ThreadId.make(s.actor.slice(prefix.length))
            : null;
          return threadId || s.actor === actor ? [{ session: s.view, threadId }] : [];
        });
      });
    },
  );

  const listSessions: ExternalDebug["Service"]["sessions"] = Effect.fn("ExternalDebug.sessions")(
    function* (actor) {
      return yield* Effect.sync(() => listSessionsFor(actor));
    },
  );

  const detach: ExternalDebug["Service"]["detach"] = Effect.fn("ExternalDebug.detach")(
    function* (actor, input) {
      return yield* attempt(async () => {
        const session = sessions.get(input.sessionId);
        if (!session) return;
        if (session.actor !== actor) throw externalDebugFailure("session_missing");
        for (const run of runs.values()) {
          if (run.sessionId === input.sessionId) {
            run.controller.abort();
            await run.done;
          }
        }
        sessions.delete(input.sessionId);
        await closeSession(session);
      });
    },
  );

  const subscribeSessions: ExternalDebug["Service"]["subscribeSessions"] = (actor) =>
    Stream.callback<ExcelSessionStreamEvent>(
      (mailbox) =>
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(sessionChanges);
          const perms = yield* permissions().pipe(Effect.orElseSucceed(() => undefined));
          Queue.offerUnsafe(mailbox, {
            sessions: listSessionsFor(actor),
            ...(perms === undefined ? {} : { permissions: perms }),
          });
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((changedActor) => changedActor === actor || changedActor === "*"),
            Stream.runForEach(() =>
              Effect.sync(() => {
                Queue.offerUnsafe(mailbox, { sessions: listSessionsFor(actor) });
              }),
            ),
            Effect.forkScoped,
          );
        }),
      { bufferSize: 16, strategy: "sliding" },
    );

  const subscribeProbe: ExternalDebug["Service"]["subscribeProbe"] = (actor, after = 0) =>
    Stream.callback<ExcelProbeStreamEvent>(
      (mailbox) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => hub.ensureListening().catch(() => undefined));
          const unsubscribe = hub.subscribe(actor, after, (event) => {
            Queue.offerUnsafe(mailbox, event);
          });
          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        }),
      { bufferSize: 32, strategy: "sliding" },
    );

  return ExternalDebug.of({
    open,
    discover,
    attach,
    sessions: listSessions,
    conflicts,
    read,
    command,
    detach,
    probe,
    benchmark,
    workbook,
    doctor,
    permissions,
    subscribeSessions,
    subscribeProbe,
  });
});

export const layer = Layer.effect(ExternalDebug, make);

export const layerLive = layer.pipe(
  Layer.provide(
    Layer.succeed(ExternalDebugTransport, {
      open: (bundleId: string) => macWindowTransport.open!(bundleId),
      permissions: () => macPermissions(),
      ...(macWindowTransport.appInfo
        ? { appInfo: (bundleId: string) => macWindowTransport.appInfo!(bundleId) }
        : {}),
      discover: (endpoint: string) =>
        endpoint.startsWith("mac:")
          ? macWindowTransport.discover(endpoint)
          : nativeDebugTransport.discover(endpoint),
      connect: (target, event, disconnected) =>
        target.type === "mac-window"
          ? macWindowTransport.connect(target, event, disconnected)
          : nativeDebugTransport.connect(target, event, disconnected),
    } satisfies DebugTransport),
  ),
);
