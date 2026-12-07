// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalTimersInEffect:off
// @effect-diagnostics preferSchemaOverJson:off
// Native macOS window boundary: bounded JSONL with the bundled ScreenCaptureKit helper.
// Per-call timeouts are isolated so a slow AX call never tears down the broker or other sessions.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import type { ExternalDebugError, MacPermissionsStatus } from "@t3tools/contracts";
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

function helperFailure(value: unknown, detail?: string): ExternalDebugError {
  switch (value) {
    case "screen_permission":
    case "accessibility_permission":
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

export interface MacBroker {
  readonly ready: Promise<void>;
  readonly call: DebugPeer["call"];
  readonly links: Map<string, Link>;
  readonly idle: () => void;
  readonly isClosed: () => boolean;
  readonly stop: (reason?: ExternalDebugError) => void;
}

export interface MacBrokerSpawnOptions {
  readonly spawn?: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Pick<NodeChildProcess.ChildProcessWithoutNullStreams, "stdin" | "stdout" | "once" | "kill">;
  readonly helperPath?: () => string;
  readonly callTimeouts?: Readonly<Record<string, number>>;
  readonly defaultTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

const DEFAULT_CALL_TIMEOUTS: Readonly<Record<string, number>> = {
  "Native.open": 45_000,
  "Native.snapshot": 15_000,
  "Native.benchmark": 15_000,
};
const MAX_STDOUT_BUFFER_BYTES = 2_000_000;

let sharedBroker: MacBroker | undefined;

export function createMacBroker(
  options: MacBrokerSpawnOptions = {},
  onStopped?: (instance: MacBroker) => void,
): MacBroker {
  const path = (options.helperPath ?? macHelperPath)();
  const child = options.spawn
    ? options.spawn(path, ["--serve"])
    : NodeChildProcess.spawn(path, ["--serve"], {
        stdio: ["pipe", "pipe", "ignore"],
      });

  const timeouts = { ...DEFAULT_CALL_TIMEOUTS, ...options.callTimeouts };
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 2_000;

  let sequence = 0;
  let closed = false;
  let buffer = "";
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const links = new Map<string, Link>();
  const pending = new Map<
    number,
    {
      readonly resolve: (value: Record<string, unknown>) => void;
      readonly reject: (error: ExternalDebugError) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  let readyResolve: () => void = () => {};
  let readyReject: (error: ExternalDebugError) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const stop = (reason: ExternalDebugError = externalDebugFailure("disconnected")) => {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    onStopped?.(instance);
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      // Only this captured helper process is terminated, never a discovered host app.
      child.kill();
    } catch {
      /* ignore */
    }
    readyReject(reason);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }
    pending.clear();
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

  const instance: MacBroker = {
    ready,
    links,
    idle,
    isClosed: () => closed,
    stop,
    call: (method, params = {}) => {
      if (closed) return Promise.reject(externalDebugFailure("disconnected"));
      if (pending.size >= 16) return Promise.reject(externalDebugFailure("busy"));
      if (idleTimer) clearTimeout(idleTimer);
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timeoutMs = timeouts[method] ?? defaultTimeoutMs;
        // Isolate per-call timeouts: reject ONLY this timed-out request so other active
        // sessions on the broker stay alive.
        const timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          reject(externalDebugFailure("timeout", `Native helper call ${method} timed out.`));
          idle();
        }, timeoutMs);
        timer.unref();
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n", (error) => {
          if (error) stop(externalDebugFailure("disconnected"));
        });
      });
    },
  };

  child.once("error", () => stop(externalDebugFailure("native_unavailable")));
  child.once("exit", () => stop(externalDebugFailure("disconnected")));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > MAX_STDOUT_BUFFER_BYTES) {
      stop(externalDebugFailure("too_large"));
      return;
    }
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      try {
        const message = record(JSON.parse(line));
        if (message.ready) {
          readyResolve();
        } else if (message.method === "Native.disconnected") {
          const params = record(message.params);
          const targetId = string(params.targetId);
          const link = links.get(targetId);
          links.delete(targetId);
          link?.event("Native.disconnected", params);
          link?.disconnected();
          void instance.call("Native.detach", { targetId }).catch(() => {});
        } else if (typeof message.id === "number") {
          const request = pending.get(message.id);
          if (!request) continue;
          clearTimeout(request.timer);
          pending.delete(message.id);
          if (message.error) {
            const detail = string(message.detail) || undefined;
            request.reject(helperFailure(message.error, detail));
          } else {
            request.resolve(record(message.result));
          }
          idle();
        } else if (message.error) {
          stop(helperFailure(message.error, string(message.detail) || undefined));
        }
      } catch {
        stop(externalDebugFailure("disconnected"));
      }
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

export const macWindowTransport: DebugTransport = {
  open: async (bundleId) => {
    const connection = await getBroker();
    await connection.call("Native.open", { bundleId });
  },
  permissions: macPermissions,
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
  connect: async (target, event, disconnected) => {
    if (!/^mac:\d+:\d+$/.test(target.id)) {
      throw externalDebugFailure("invalid_command", `Invalid Mac target id: ${target.id}`);
    }
    const connection = await getBroker();
    if (connection.links.has(target.id)) {
      throw externalDebugFailure("busy", `Window ${target.id} is already attached.`);
    }
    let closed = false;
    const notify = () => {
      if (!closed) {
        closed = true;
        disconnected();
      }
    };
    const link: Link = { event, disconnected: notify };
    connection.links.set(target.id, link);
    try {
      await connection.call("Native.attach", { targetId: target.id });
    } catch (cause) {
      connection.links.delete(target.id);
      connection.idle();
      throw cause;
    }
    return {
      call: (method, params = {}) =>
        closed
          ? Promise.reject(externalDebugFailure("disconnected"))
          : connection.call(method, { ...params, targetId: target.id }),
      close: () => {
        if (closed) return;
        notify();
        connection.links.delete(target.id);
        void connection
          .call("Native.detach", { targetId: target.id })
          .catch(() => {})
          .finally(connection.idle);
      },
    };
  },
};
