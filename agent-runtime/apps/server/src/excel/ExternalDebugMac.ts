// oxlint-disable effecttsgo/node-builtin-import -- owns a helper process outside Effect
// oxlint-disable effecttsgo/global-timers -- call timeouts run outside Effect
// oxlint-disable effecttsgo/global-date -- deadlines are compared with the helper's own clock
// Native macOS window boundary: bounded JSON lines, and binary frames, with the bundled
// ScreenCaptureKit helper. A call that times out fails alone; other sessions keep running.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import type { ExternalDebugError, MacPermissionsStatus } from "@t3tools/contracts/excel";
import {
  array,
  externalDebugFailure,
  number,
  record,
  redactDebugText,
  string,
  type DebugPeer,
  type DebugTransport,
} from "./ExternalDebugCDP.ts";
import { HelperStream } from "./ExternalDebugFrames.ts";

function helperFailure(value: unknown, detail?: string): ExternalDebugError {
  switch (value) {
    case "screen_permission":
    case "accessibility_permission":
    case "automation_permission":
    case "disconnected":
    case "timeout":
    case "target_missing":
    case "invalid_command":
    case "app_missing":
    case "busy":
    case "too_large":
    case "unsupported":
      return externalDebugFailure(value, detail);
    default:
      return externalDebugFailure("unavailable", detail);
  }
}

const HELPER_BINARY_NAMES = [
  "cinderdeck-mac-external-debug",
  "deckhand-mac-external-debug",
] as const;

export function macHelperPath(): string {
  const envPath = process.env.CINDERDECK_MAC_EXTERNAL_DEBUG_PATH?.trim();
  if (envPath && NodeFS.existsSync(envPath)) return envPath;

  const baseDirs: string[] = [NodePath.dirname(process.execPath)];
  if (process.argv[1]) baseDirs.push(NodePath.dirname(process.argv[1]));
  const moduleDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  baseDirs.push(
    moduleDir,
    NodePath.resolve(moduleDir, "../../../.."),
    NodePath.resolve(moduleDir, "../../../../.."),
  );

  const candidates: string[] = [];
  for (const binary of HELPER_BINARY_NAMES) {
    for (const dir of baseDirs) {
      candidates.push(
        NodePath.join(dir, "native", binary),
        NodePath.join(dir, ".cinderdeck", "native", binary),
        NodePath.join(dir, ".deckhand", "native", binary),
      );
    }
  }

  for (const candidate of candidates) {
    const unpacked = candidate.replace("app.asar/", "app.asar.unpacked/");
    if (NodeFS.existsSync(unpacked)) return unpacked;
  }
  throw externalDebugFailure("native_unavailable");
}

type Link = {
  readonly event: (method: string, params: Record<string, unknown>) => void;
  readonly disconnected: () => void;
};

// The part of a spawned helper the broker uses.
export interface MacHelperProcess {
  readonly stdin: {
    write(data: string, callback?: (error?: Error | null) => void): unknown;
    end(): unknown;
    on?(event: "error", listener: () => void): unknown;
  };
  readonly stdout: { on(event: "data", listener: (chunk: Buffer) => void): unknown };
  once(event: "error" | "exit", listener: () => void): unknown;
  kill(): unknown;
}

export interface MacBroker {
  readonly ready: Promise<void>;
  readonly call: DebugPeer["call"];
  readonly links: Map<string, Link>;
  readonly idle: () => void;
  readonly isClosed: () => boolean;
  readonly stop: (reason?: ExternalDebugError) => void;
}

export interface MacBrokerSpawnOptions {
  readonly spawn?: (command: string, args: ReadonlyArray<string>) => MacHelperProcess;
  readonly helperPath?: () => string;
  readonly callTimeouts?: Readonly<Record<string, number>>;
  readonly defaultTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

type Request = {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: ExternalDebugError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  // The window whose frame this call reads; null for every other call.
  readonly frame: string | null;
};

// Office cold launch waits for its first window; snapshots have their own 3 s budget
// plus per-element AX messaging timeouts.
const DEFAULT_CALL_TIMEOUTS: Readonly<Record<string, number>> = {
  "Native.open": 45_000,
  "Native.snapshot": 15_000,
  "Native.benchmark": 15_000,
  "Native.appInfo": 3_000,
  "Native.permissions": 3_000,
};
// One workbook call is several Apple Events, each with its own limit in the helper.
const EXCEL_TIMEOUT_MS = 120_000;
const MAX_CONTROL_CALLS = 16;
const FRAME_GRACE_MS = 4_000;
const FRAME_TIMEOUTS_BEFORE_RESTART = 2;

let sharedBroker: MacBroker | undefined;

// One long-lived helper owns discovery and all streams: exiting a separate discovery
// process can interrupt existing ScreenCaptureKit clients.
export function createMacBroker(
  options: MacBrokerSpawnOptions = {},
  onStopped?: (instance: MacBroker) => void,
): MacBroker {
  const path = (options.helperPath ?? macHelperPath)();
  const child: MacHelperProcess = options.spawn
    ? options.spawn(path, ["--serve"])
    : NodeChildProcess.spawn(path, ["--serve"], { stdio: ["pipe", "pipe", "ignore"] });

  const timeouts = { ...DEFAULT_CALL_TIMEOUTS, ...options.callTimeouts };
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 2_000;

  let sequence = 0;
  let closed = false;
  let frameTimeouts = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const links = new Map<string, Link>();
  // Control and input calls share one budget. Frame reads have their own, one per window,
  // so a viewer streaming frames can never starve input.
  const pending = new Map<number, Request>();
  const frames = new Map<string, number>();
  const stream = new HelperStream();

  let readyResolve: () => void = () => {};
  let readyReject: (error: ExternalDebugError) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const settle = (id: number) => {
    const request = pending.get(id);
    if (!request) return undefined;
    clearTimeout(request.timer);
    pending.delete(id);
    if (request.frame !== null && frames.get(request.frame) === id) frames.delete(request.frame);
    return request;
  };

  const stop = (reason: ExternalDebugError = externalDebugFailure("disconnected")) => {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    onStopped?.(instance);
    try {
      child.stdin.end();
    } catch {
      /* the pipe is already gone */
    }
    try {
      // Only this captured helper process is terminated, never a discovered host app.
      child.kill();
    } catch {
      /* the process already exited */
    }
    readyReject(reason);
    for (const id of pending.keys()) settle(id)?.reject(reason);
    for (const link of links.values()) link.disconnected();
    links.clear();
  };

  const idle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (!closed && links.size === 0 && pending.size === 0) {
      idleTimer = setTimeout(() => stop(externalDebugFailure("disconnected")), idleTimeoutMs);
      idleTimer.unref();
    }
  };

  const call: DebugPeer["call"] = (method, params = {}) => {
    if (closed) return Promise.reject(externalDebugFailure("disconnected"));
    const frame = method === "Native.frame" ? string(params.targetId) : null;
    if (frame !== null ? frames.has(frame) : pending.size - frames.size >= MAX_CONTROL_CALLS)
      return Promise.reject(externalDebugFailure("busy"));
    if (idleTimer) clearTimeout(idleTimer);
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timeoutMs =
        frame !== null
          ? Math.max(0, number(params.waitMs)) + FRAME_GRACE_MS
          : (timeouts[method] ??
            (method.startsWith("Excel.") ? EXCEL_TIMEOUT_MS : defaultTimeoutMs));
      const timer = setTimeout(() => {
        const timeout = externalDebugFailure("timeout", `Native helper call ${method} timed out.`);
        settle(id)?.reject(timeout);
        // Only a helper that stops answering frame reads altogether is restarted.
        if (frame !== null && ++frameTimeouts >= FRAME_TIMEOUTS_BEFORE_RESTART)
          return stop(timeout);
        idle();
      }, timeoutMs);
      timer.unref();
      pending.set(id, { resolve, reject, timer, frame });
      if (frame !== null) frames.set(frame, id);
      // The helper starts nothing after this moment: by then the caller has been told that
      // it failed and may have tried again.
      const deadline = Date.now() + timeoutMs;
      const request = { id, method, params: { ...params, deadline } };
      child.stdin.write(JSON.stringify(request) + "\n", (error) => {
        if (error) stop(externalDebugFailure("disconnected"));
      });
    });
  };

  const instance: MacBroker = { ready, links, idle, isClosed: () => closed, stop, call };

  const receive = (message: Record<string, unknown>) => {
    if (message.ready) readyResolve();
    else if (message.method === "Native.disconnected") {
      const params = record(message.params);
      const targetId = string(params.targetId);
      const link = links.get(targetId);
      links.delete(targetId);
      link?.event("Native.disconnected", params);
      link?.disconnected();
      void call("Native.detach", { targetId }).catch(() => {});
    } else if (typeof message.id === "number") {
      // A reply to a call that already timed out is dropped here.
      const request = settle(message.id);
      if (!request) return;
      if (request.frame !== null) frameTimeouts = 0;
      if (message.error)
        request.reject(helperFailure(message.error, string(message.detail) || undefined));
      else request.resolve(record(message.result));
      idle();
    } else if (message.error)
      stop(helperFailure(message.error, string(message.detail) || undefined));
  };

  // A write that lands after the helper died fails on the pipe itself; unheard, that would
  // end the whole server.
  child.stdin.on?.("error", () => stop(externalDebugFailure("disconnected")));
  child.once("error", () => stop(externalDebugFailure("native_unavailable")));
  child.once("exit", () => stop(externalDebugFailure("disconnected")));
  child.stdout.on("data", (chunk: Buffer | string) => {
    for (const output of stream.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)) {
      if (closed) return;
      if (output.kind === "message") receive(output.message);
      else if (output.kind === "invalid") stop(externalDebugFailure("disconnected"));
      // Only a frame can be that large, and its reply cannot be matched to a call.
      else for (const id of frames.values()) settle(id)?.reject(externalDebugFailure("too_large"));
    }
  });

  const startup = setTimeout(
    () => stop(externalDebugFailure("timeout", "Native helper failed to start in time.")),
    startupTimeoutMs,
  );
  startup.unref();
  void ready.then(
    () => {
      clearTimeout(startup);
      idle();
    },
    () => clearTimeout(startup),
  );
  return instance;
}

async function getBroker(): Promise<MacBroker> {
  const value = (sharedBroker ??= createMacBroker({}, (stopped) => {
    if (sharedBroker === stopped) sharedBroker = undefined;
  }));
  await value.ready;
  return value;
}

export async function macPermissions(): Promise<MacPermissionsStatus> {
  try {
    const connection = await getBroker();
    const result = await connection.call("Native.permissions");
    return {
      screenRecording: result.screenRecording === true || result.screen === true,
      accessibility: result.accessibility === true,
      helperAvailable: true,
      helperError: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Native helper unavailable.";
    return {
      screenRecording: false,
      accessibility: false,
      helperAvailable: false,
      helperError: message,
    };
  }
}

const text = (value: unknown, limit: number) =>
  typeof value === "string" && value ? redactDebugText(value, limit) : null;

// Attaches one window through a broker. Calls made on the returned peer are scoped to it.
export async function connectMacWindow(
  connection: MacBroker,
  targetId: string,
  event: Link["event"],
  disconnected: () => void,
): Promise<DebugPeer> {
  if (!/^mac:\d+:\d+$/.test(targetId))
    throw externalDebugFailure(
      "invalid_command",
      `Invalid Mac target id: ${targetId.slice(0, 80)}`,
    );
  if (connection.links.has(targetId))
    throw externalDebugFailure("busy", `Window ${targetId} is already attached.`);
  let closed = false;
  const notify = () => {
    if (!closed) {
      closed = true;
      disconnected();
    }
  };
  const release = () =>
    void connection
      .call("Native.detach", { targetId })
      .catch(() => {})
      .finally(connection.idle);
  connection.links.set(targetId, { event, disconnected: notify });
  try {
    await connection.call("Native.attach", { targetId });
  } catch (cause) {
    connection.links.delete(targetId);
    // The helper may still finish an attach that timed out here, and would then refuse the
    // next one for a window it already has.
    release();
    throw cause;
  }
  return {
    call: (method, params = {}) =>
      closed
        ? Promise.reject(externalDebugFailure("disconnected"))
        : connection.call(method, { ...params, targetId }),
    close: () => {
      if (closed) return;
      notify();
      connection.links.delete(targetId);
      release();
    },
  };
}

// Workbook calls need no attached window: they address Excel itself. They wait their turn here,
// because the helper serves one at a time and the broker refuses what piles up. A refusal in the
// middle of an edit would also keep the edit from being taken back.
let excelTail: Promise<unknown> = Promise.resolve();
export const callExcel: DebugPeer["call"] = (method, params) => {
  const next = excelTail.then(async () => (await getBroker()).call(method, params));
  excelTail = next.catch(() => undefined);
  return next;
};

export const macWindowTransport: DebugTransport = {
  open: async (bundleId) => {
    const connection = await getBroker();
    await connection.call("Native.open", { bundleId });
  },
  permissions: macPermissions,
  appInfo: async (bundleId) => {
    const value = await (await getBroker()).call("Native.appInfo", { bundleId });
    return {
      installed: value.installed === true,
      path: text(value.path, 4000),
      version: text(value.version, 200),
      build: text(value.build, 200),
      isAppStore: value.isAppStore === true,
      runningPids: array(value.runningPids)
        .filter((pid): pid is number => Number.isInteger(pid) && number(pid) > 0)
        .slice(0, 32),
    };
  },
  discover: async () => {
    const connection = await getBroker();
    const value = await connection.call("Native.list");
    return array(value.targets)
      .slice(0, 200)
      .flatMap((raw) => {
        const row = record(raw);
        const id = string(row.id);
        if (!/^mac:\d+:\d+$/.test(id)) return [];
        const bundle = redactDebugText(string(row.bundle) || string(row.bundleId), 256);
        const pid = Math.max(0, Math.round(number(row.pid)));
        const width = Math.max(0, Math.round(number(row.width)));
        const height = Math.max(0, Math.round(number(row.height)));
        return [
          {
            id,
            title: redactDebugText(string(row.title), 512),
            app: redactDebugText(string(row.app), 256),
            url: bundle,
            ...(bundle ? { bundleId: bundle } : {}),
            ...(pid > 0 ? { pid } : {}),
            ...(width > 0 ? { width } : {}),
            ...(height > 0 ? { height } : {}),
            type: "mac-window",
            socketURL: "",
          },
        ];
      });
  },
  connect: async (target, event, disconnected) =>
    connectMacWindow(await getBroker(), target.id, event, disconnected),
};
