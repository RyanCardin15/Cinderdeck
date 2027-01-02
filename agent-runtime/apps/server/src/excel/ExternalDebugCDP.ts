// oxlint-disable effecttsgo/global-timers, effecttsgo/global-fetch -- a callback-based WebSocket adapter that owns its deadlines outside the Effect runtime
// Loopback-only CDP WebSocket adapter with URL stripping and credential redaction.
import {
  ExternalDebugError,
  type DebugTarget,
  type ExternalDebugErrorReason,
  type MacPermissionsStatus,
} from "@t3tools/contracts/excel";

export const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const string = (value: unknown): string => (typeof value === "string" ? value : "");

export const number = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

export const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const DEFAULT_ERROR_DETAILS: Record<ExternalDebugErrorReason, string> = {
  invalid_endpoint: "Debug endpoint must be mac://local or a loopback http:// URL.",
  unavailable: "The external debug target or helper is unavailable.",
  target_missing: "The requested target window or runtime was not found.",
  busy: "The debug target or session capacity is currently busy.",
  session_missing: "The requested debug session does not exist.",
  disconnected: "The debug session is disconnected.",
  timeout: "The debug operation timed out.",
  unsupported: "This command is not supported by the target runtime.",
  invalid_command: "The debug command or its parameters are invalid.",
  too_large: "The debug response exceeded the safety size limit.",
  screen_permission: "macOS Screen Recording permission is required to capture windows.",
  accessibility_permission: "macOS Accessibility permission is required to send native input.",
  automation_permission:
    "Allow control of Microsoft Excel in System Settings > Privacy & Security > Automation.",
  access_denied: "The user has not allowed agents to use this app.",
  native_unavailable: "The macOS native window helper binary is unavailable on this host.",
  app_missing: "The requested macOS application could not be found.",
};

export function externalDebugFailure(
  reason: ExternalDebugErrorReason,
  detail?: string,
  cause?: unknown,
): ExternalDebugError {
  return new ExternalDebugError({
    reason,
    detail: detail ?? DEFAULT_ERROR_DETAILS[reason],
    ...(cause === undefined ? {} : { cause }),
  });
}

export function debugEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw externalDebugFailure("invalid_endpoint");
  }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  if (
    url.protocol === "mac:" &&
    url.hostname === "local" &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.pathname === "" || url.pathname === "/")
  ) {
    url.pathname = "/";
    return url;
  }
  if (
    url.protocol !== "http:" ||
    (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw externalDebugFailure("invalid_endpoint");
  }
  return url;
}

export function debugURL(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    // data/blob URLs can contain an entire document or opaque credential.
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "file:"
      ? url.href.slice(0, 1024)
      : url.protocol;
  } catch {
    return "";
  }
}

export function redactDebugText(raw: string, limit = 8192): string {
  return raw
    .slice(0, limit * 2)
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => debugURL(url))
    .replace(/\bBearer\s+[^\s"',;}]+/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted token]")
    .replace(
      /((?:access_token|refresh_token|id_token|authorization|client_secret|password|cookie)["']?\s*[:=]\s*)["']?[^\s,;}"']+/gi,
      "$1[redacted]",
    )
    .slice(0, limit);
}

export function sanitizeDebugValue(value: unknown, depth = 0): unknown {
  if (depth > 10) return "(nested value omitted)";
  if (typeof value === "string") return redactDebugText(value, 140_000);
  if (Array.isArray(value)) {
    return value.slice(0, 1000).map((entry) => sanitizeDebugValue(entry, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 1000)
        .map(([key, entry]) => [
          key,
          /^(access_token|refresh_token|id_token|authorization|client_secret|password|cookie)$/i.test(
            key,
          )
            ? "[redacted]"
            : sanitizeDebugValue(entry, depth + 1),
        ]),
    );
  }
  return value;
}

export interface CDPTarget extends DebugTarget {
  readonly socketURL: string;
}

export interface DebugPeer {
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
}

export interface NativeAppInfo {
  readonly installed: boolean;
  readonly path: string | null;
  readonly version: string | null;
  readonly build: string | null;
  readonly isAppStore: boolean;
  readonly runningPids: readonly number[];
}

export interface DebugTransport {
  open?(bundleId: string): Promise<void>;
  permissions?(): Promise<MacPermissionsStatus>;
  appInfo?(bundleId: string): Promise<NativeAppInfo>;
  discover(endpoint: string): Promise<CDPTarget[]>;
  connect(
    target: CDPTarget,
    event: (method: string, params: Record<string, unknown>) => void,
    disconnected: () => void,
  ): Promise<DebugPeer>;
}

async function discover(raw: string): Promise<CDPTarget[]> {
  const endpoint = debugEndpoint(raw);
  const response = await fetch(new URL("json/list", endpoint), {
    signal: AbortSignal.timeout(5000),
    redirect: "error",
  });
  if (!response.ok || !response.body) throw externalDebugFailure("unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512_000) throw externalDebugFailure("too_large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!Array.isArray(json) || json.length > 200) throw externalDebugFailure("too_large");
  return json.flatMap((item) => {
    const row = record(item);
    const type = string(row.type);
    const id = string(row.id);
    if ((type !== "page" && type !== "webview" && type !== "iframe") || !id || id.length > 240) {
      return [];
    }
    let socket: URL;
    try {
      socket = new URL(string(row.webSocketDebuggerUrl));
    } catch {
      return [];
    }
    if (
      (socket.protocol !== "ws:" && socket.protocol !== "wss:") ||
      socket.search ||
      socket.hash ||
      socket.username ||
      socket.password ||
      !/^\/devtools\/(page|browser)\/[^/]+$/.test(socket.pathname)
    ) {
      return [];
    }
    // Always route through the explicitly selected loopback authority, never an advertised host/port.
    const local = new URL(endpoint);
    local.protocol = "ws:";
    local.pathname = socket.pathname;
    return [
      {
        id,
        title: redactDebugText(string(row.title), 300),
        url: debugURL(string(row.url)),
        type,
        socketURL: local.href,
      },
    ];
  });
}

class CDPPeer implements DebugPeer {
  private sequence = 0;
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: ExternalDebugError) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly socket: WebSocket;
  private readonly event: (method: string, params: Record<string, unknown>) => void;
  private readonly disconnected: () => void;

  private constructor(
    socket: WebSocket,
    event: (method: string, params: Record<string, unknown>) => void,
    disconnected: () => void,
  ) {
    this.socket = socket;
    this.event = event;
    this.disconnected = disconnected;
    socket.addEventListener("message", (message) => {
      if (typeof message.data !== "string" || message.data.length > 2_000_000) {
        this.stop("too_large");
        return;
      }
      try {
        const value = record(JSON.parse(message.data));
        const id = number(value.id);
        if (id) {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          if (value.error) {
            const err = record(value.error);
            entry.reject(
              externalDebugFailure(
                "unsupported",
                redactDebugText(string(err.message), 500) || undefined,
              ),
            );
          } else {
            entry.resolve(record(value.result));
          }
        } else if (typeof value.method === "string") {
          this.event(value.method, record(value.params));
        }
      } catch {
        this.stop("disconnected");
      }
    });
    socket.addEventListener("close", () => this.stop("disconnected"));
    socket.addEventListener("error", () => this.stop("disconnected"));
  }

  static connect: DebugTransport["connect"] = (target, event, disconnected) =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(target.socketURL);
      const timer = setTimeout(() => {
        socket.close();
        reject(externalDebugFailure("timeout"));
      }, 5000);
      timer.unref();
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve(new CDPPeer(socket, event, disconnected));
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(externalDebugFailure("unavailable"));
        },
        { once: true },
      );
      socket.addEventListener(
        "close",
        () => {
          clearTimeout(timer);
          reject(externalDebugFailure("unavailable"));
        },
        { once: true },
      );
    });

  call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(externalDebugFailure("disconnected"));
    if (this.pending.size >= 32) return Promise.reject(externalDebugFailure("busy"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(externalDebugFailure("timeout", `CDP command ${method} timed out.`));
      }, 8000);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(externalDebugFailure("disconnected"));
      }
    });
  }

  private stop(reason: ExternalDebugErrorReason) {
    if (this.closed) return;
    this.closed = true;
    this.socket.close();
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(externalDebugFailure(reason));
    }
    this.pending.clear();
    this.disconnected();
  }

  close() {
    this.stop("disconnected");
  }
}

export const nativeDebugTransport: DebugTransport = {
  discover,
  connect: CDPPeer.connect,
};
