import * as NodeNet from "node:net";
import {
  CinderdeckNativeError,
  type CinderdeckNativeErrorCode,
} from "@t3tools/contracts/cinderdeckNative";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ComputerUse from "../computerUse/ComputerUse.ts";

export const CINDERDECK_NATIVE_SOCKET_ENV = "CINDERDECK_NATIVE_SOCKET";
export const CINDERDECK_NATIVE_TOKEN_ENV = "CINDERDECK_NATIVE_TOKEN";

export const MAX_NATIVE_FRAME_BYTES = 16 * 1024 * 1024;
export const DEFAULT_NATIVE_TIMEOUT_MS = 30_000;
export const PROMO_RENDER_TIMEOUT_MS = 180_000;
const PING_TIMEOUT_MS = 2_000;
const MAX_TELEMETRY_BACKPRESSURE_BYTES = 256 * 1024;

const UNAVAILABLE_MESSAGE =
  "Cinderdeck native capture/recording host is not connected. Launch Cinderdeck.app to use native macOS capture, recording, and promo tools.";

const KNOWN_ERROR_CODES = new Set<CinderdeckNativeErrorCode>([
  "unavailable",
  "unauthorized",
  "invalid_request",
  "permission_denied",
  "busy",
  "not_recording",
  "not_found",
  "timeout",
  "failed",
]);

function normalizeErrorCode(code: unknown): CinderdeckNativeErrorCode {
  return typeof code === "string" && KNOWN_ERROR_CODES.has(code as CinderdeckNativeErrorCode)
    ? (code as CinderdeckNativeErrorCode)
    : "failed";
}

export interface CinderdeckNativeCallOptions {
  readonly timeoutMs?: number | undefined;
}

export interface RecordingTelemetryOptions {
  readonly autoMark?: boolean | undefined;
}

export interface CinderdeckNativeBridgeConfig {
  readonly socketPath?: string | undefined;
  readonly token?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}

const MODIFIER_GLYPHS: Readonly<
  Record<string, { readonly order: number; readonly glyph: string }>
> = {
  ctrl: { order: 0, glyph: "⌃" },
  control: { order: 0, glyph: "⌃" },
  alt: { order: 1, glyph: "⌥" },
  opt: { order: 1, glyph: "⌥" },
  option: { order: 1, glyph: "⌥" },
  shift: { order: 2, glyph: "⇧" },
  cmd: { order: 3, glyph: "⌘" },
  command: { order: 3, glyph: "⌘" },
  meta: { order: 3, glyph: "⌘" },
  super: { order: 3, glyph: "⌘" },
};

const KEY_DISPLAY: Readonly<Record<string, string>> = {
  return: "↩",
  enter: "↩",
  escape: "⎋",
  esc: "⎋",
  tab: "⇥",
  space: "␣",
  " ": "␣",
  backspace: "⌫",
  delete: "⌫",
  forwarddelete: "⌦",
  up: "↑",
  arrowup: "↑",
  down: "↓",
  arrowdown: "↓",
  left: "←",
  arrowleft: "←",
  right: "→",
  arrowright: "→",
};

/** Formats a Computer Use key chord into a concise macOS keystroke HUD string (e.g. `⌘⇧P`). */
export function formatShortcut(modifiers: readonly string[], key: string): string {
  const seen = new Set<string>();
  const resolvedModifiers: Array<{ readonly order: number; readonly glyph: string }> = [];
  for (const raw of modifiers) {
    const entry = MODIFIER_GLYPHS[raw.trim().toLowerCase()];
    if (entry && !seen.has(entry.glyph)) {
      seen.add(entry.glyph);
      resolvedModifiers.push(entry);
    }
  }
  resolvedModifiers.sort((a, b) => a.order - b.order);
  const trimmedKey = key.trim();
  const mappedKey =
    KEY_DISPLAY[trimmedKey.toLowerCase()] ??
    (trimmedKey.length === 1 ? trimmedKey.toUpperCase() : trimmedKey);
  return `${resolvedModifiers.map((m) => m.glyph).join("")}${mappedKey}`;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: CinderdeckNativeError) => void;
}

interface WireResponse {
  readonly id?: unknown;
  readonly ok?: unknown;
  readonly result?: unknown;
  readonly error?: {
    readonly code?: unknown;
    readonly message?: unknown;
  };
}

function serializeRequestFrame(
  id: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
): string {
  return `${JSON.stringify({ id, token, method, params })}\n`;
}

class NativeUdsClient {
  readonly #socketPath: string | undefined;
  readonly #token: string;
  readonly #defaultTimeoutMs: number;

  #socket: NodeNet.Socket | null = null;
  #chunks: Array<Buffer> = [];
  #bufferedBytes = 0;
  #pending = new Map<string, PendingCall>();
  #nextRequestId = 0;
  #closed = false;

  #recordingTelemetryActive = false;
  #autoMark = false;

  constructor(config: CinderdeckNativeBridgeConfig) {
    const trimmedPath = config.socketPath?.trim();
    this.#socketPath = trimmedPath && trimmedPath.length > 0 ? trimmedPath : undefined;
    this.#token = config.token?.trim() ?? "";
    this.#defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_NATIVE_TIMEOUT_MS;
  }

  get hasSocketPath(): boolean {
    return this.#socketPath !== undefined;
  }

  setRecordingTelemetryActive(active: boolean, options?: RecordingTelemetryOptions): void {
    this.#recordingTelemetryActive = active;
    this.#autoMark = active ? options?.autoMark === true : false;
  }

  isRecordingTelemetryActive(): boolean {
    return this.#recordingTelemetryActive;
  }

  close(): void {
    this.#closed = true;
    this.#recordingTelemetryActive = false;
    this.#autoMark = false;
    const sock = this.#socket;
    this.#socket = null;
    this.#chunks = [];
    this.#bufferedBytes = 0;
    this.#failAllPending(
      new CinderdeckNativeError({
        code: "unavailable",
        message: "Cinderdeck native bridge closed.",
      }),
    );
    if (sock) {
      sock.removeAllListeners();
      sock.destroy();
    }
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options?: CinderdeckNativeCallOptions,
  ): Effect.Effect<T, CinderdeckNativeError> {
    if (this.#closed || !this.#socketPath) {
      return Effect.fail(
        new CinderdeckNativeError({
          code: "unavailable",
          message: UNAVAILABLE_MESSAGE,
        }),
      );
    }

    const timeoutMs =
      options?.timeoutMs ??
      (method === "promo.render" ? PROMO_RENDER_TIMEOUT_MS : this.#defaultTimeoutMs);

    const requestEffect = Effect.callback<T, CinderdeckNativeError>((resume) => {
      const id = `cd-${++this.#nextRequestId}`;
      let payload: string;
      try {
        payload = serializeRequestFrame(id, this.#token, method, params);
      } catch (error) {
        resume(
          Effect.fail(
            new CinderdeckNativeError({
              code: "invalid_request",
              message: `Failed to serialize Cinderdeck native request for '${method}': ${error instanceof Error ? error.message : String(error)}`,
            }),
          ),
        );
        return;
      }

      const payloadBytes = Buffer.byteLength(payload, "utf8");
      if (payloadBytes > MAX_NATIVE_FRAME_BYTES) {
        resume(
          Effect.fail(
            new CinderdeckNativeError({
              code: "invalid_request",
              message: `Cinderdeck native request for '${method}' exceeded ${MAX_NATIVE_FRAME_BYTES} bytes.`,
            }),
          ),
        );
        return;
      }

      const sock = this.#ensureSocket();
      if (!sock) {
        resume(
          Effect.fail(
            new CinderdeckNativeError({
              code: "unavailable",
              message: UNAVAILABLE_MESSAGE,
            }),
          ),
        );
        return;
      }

      this.#pending.set(id, {
        resolve: (value) => resume(Effect.succeed(value as T)),
        reject: (error) => resume(Effect.fail(error)),
      });
      this.#syncSocketRef();

      try {
        sock.write(payload, "utf8");
      } catch (error) {
        this.#pending.delete(id);
        this.#syncSocketRef();
        this.#resetSocket(sock, error instanceof Error ? error.message : String(error));
        resume(
          Effect.fail(
            new CinderdeckNativeError({
              code: "unavailable",
              message: `Failed to write to Cinderdeck native socket: ${error instanceof Error ? error.message : String(error)}`,
            }),
          ),
        );
        return;
      }

      return Effect.sync(() => {
        if (this.#pending.delete(id)) {
          this.#syncSocketRef();
        }
      });
    });

    return requestEffect.pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new CinderdeckNativeError({
                code: "timeout",
                message: `Cinderdeck native call '${method}' timed out after ${timeoutMs}ms.`,
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );
  }

  notifyTelemetry(event: ComputerUse.ComputerTelemetryEvent): void {
    if (!this.#recordingTelemetryActive || !this.#socketPath || this.#closed) {
      return;
    }
    try {
      switch (event.kind) {
        case "move":
          this.#sendFireAndForget(
            "recording.injectEvent",
            {
              kind: "pointer",
              screenPoint: event.screenPoint,
              isInside: true,
            },
            true,
          );
          break;
        case "click":
          this.#sendFireAndForget("recording.injectEvent", {
            kind: "click",
            screenPoint: event.screenPoint,
            button: event.button,
            clickCount: event.clickCount,
            ...(event.label !== undefined ? { label: event.label } : {}),
            ...(event.targetRect !== undefined ? { targetScreenRect: event.targetRect } : {}),
          });
          if (this.#autoMark && event.label) {
            this.#sendFireAndForget("recording.mark", {
              label: `Click ${event.label}`,
            });
          }
          break;
        case "drag":
          this.#sendFireAndForget("recording.injectEvent", {
            kind: "pointer",
            screenPoint: event.from,
            isInside: true,
          });
          this.#sendFireAndForget("recording.injectEvent", {
            kind: "click",
            screenPoint: event.from,
            button: "left",
            clickCount: 1,
            ...(event.label !== undefined ? { label: event.label } : {}),
          });
          this.#sendFireAndForget("recording.injectEvent", {
            kind: "pointer",
            screenPoint: event.to,
            isInside: true,
          });
          break;
        case "key":
          this.#sendFireAndForget("recording.injectEvent", {
            kind: "keystroke",
            display: formatShortcut(event.modifiers, event.key),
            key: event.key,
            modifiers: [...event.modifiers],
          });
          break;
        case "type": {
          const display = event.text.length > 24 ? `${event.text.slice(0, 21)}…` : event.text;
          this.#sendFireAndForget("recording.injectEvent", {
            kind: "keystroke",
            display,
          });
          break;
        }
        case "stage":
          if (event.windowBounds) {
            this.#sendFireAndForget("recording.injectEvent", {
              kind: "focus",
              screenRect: event.windowBounds,
              label: "Stage window",
            });
          }
          break;
        case "scroll":
        case "wait_for":
          break;
      }
    } catch {
      // Telemetry is strictly fire-and-forget and must never throw or block Computer Use.
    }
  }

  #sendFireAndForget(
    method: string,
    params: Record<string, unknown>,
    dropUnderBackpressure = false,
  ): void {
    const sock = this.#ensureSocket();
    if (!sock || sock.destroyed) return;
    if (dropUnderBackpressure && sock.writableLength > MAX_TELEMETRY_BACKPRESSURE_BYTES) {
      return;
    }
    const id = `ff-${++this.#nextRequestId}`;
    const line = `${JSON.stringify({ id, token: this.#token, method, params })}\n`;
    sock.write(line, "utf8");
  }

  #ensureSocket(): NodeNet.Socket | null {
    if (this.#closed || !this.#socketPath) return null;
    if (this.#socket && !this.#socket.destroyed) {
      return this.#socket;
    }

    const sock = NodeNet.createConnection(this.#socketPath);
    this.#socket = sock;
    this.#chunks = [];
    this.#bufferedBytes = 0;
    this.#syncSocketRef();

    sock.on("data", (chunk: Buffer) => {
      if (this.#socket !== sock) return;
      this.#onData(sock, chunk);
    });

    sock.on("error", (error: Error) => {
      if (this.#socket !== sock) return;
      this.#resetSocket(sock, error.message);
    });

    sock.on("close", () => {
      if (this.#socket !== sock) return;
      this.#resetSocket(sock, "Cinderdeck native control socket closed.");
    });

    return sock;
  }

  #syncSocketRef(): void {
    const sock = this.#socket;
    if (!sock || sock.destroyed) return;
    if (this.#pending.size > 0) {
      sock.ref();
    } else {
      sock.unref();
    }
  }

  #onData(sock: NodeNet.Socket, chunk: Buffer): void {
    let start = 0;
    let newlineIdx = chunk.indexOf(0x0a, start);
    while (newlineIdx !== -1) {
      const slice = chunk.subarray(start, newlineIdx);
      const frameLength = this.#bufferedBytes + slice.length;
      if (frameLength > MAX_NATIVE_FRAME_BYTES) {
        this.#resetSocket(sock, "Cinderdeck native response frame exceeded 16 MiB limit.");
        return;
      }
      const frameBuffer =
        this.#chunks.length === 0 ? slice : Buffer.concat([...this.#chunks, slice], frameLength);
      this.#chunks = [];
      this.#bufferedBytes = 0;
      this.#dispatchFrame(frameBuffer);
      if (this.#socket !== sock) return;
      start = newlineIdx + 1;
      newlineIdx = chunk.indexOf(0x0a, start);
    }

    if (start < chunk.length) {
      const tail = chunk.subarray(start);
      if (this.#bufferedBytes + tail.length > MAX_NATIVE_FRAME_BYTES) {
        this.#resetSocket(sock, "Cinderdeck native response frame exceeded 16 MiB limit.");
        return;
      }
      this.#chunks.push(tail);
      this.#bufferedBytes += tail.length;
    }
  }

  #dispatchFrame(frameBuffer: Buffer): void {
    const text = frameBuffer.toString("utf8").trim();
    if (text.length === 0) return;

    let parsed: WireResponse;
    try {
      parsed = JSON.parse(text) as WireResponse;
    } catch {
      return;
    }

    if (typeof parsed.id !== "string") return;
    const entry = this.#pending.get(parsed.id);
    if (!entry) return;

    this.#pending.delete(parsed.id);
    this.#syncSocketRef();

    if (parsed.ok === true) {
      entry.resolve(parsed.result);
    } else {
      const code = normalizeErrorCode(parsed.error?.code);
      const message =
        typeof parsed.error?.message === "string" && parsed.error.message.length > 0
          ? parsed.error.message
          : "Cinderdeck native operation failed.";
      entry.reject(new CinderdeckNativeError({ code, message }));
    }
  }

  #resetSocket(sock: NodeNet.Socket, reason: string): void {
    if (this.#socket === sock) {
      this.#socket = null;
      this.#chunks = [];
      this.#bufferedBytes = 0;
    }
    sock.removeAllListeners();
    if (!sock.destroyed) {
      sock.destroy();
    }
    this.#failAllPending(
      new CinderdeckNativeError({
        code: "unavailable",
        message: `${UNAVAILABLE_MESSAGE} (${reason})`,
      }),
    );
  }

  #failAllPending(error: CinderdeckNativeError): void {
    if (this.#pending.size === 0) return;
    const entries = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of entries) {
      entry.reject(error);
    }
  }
}

export class CinderdeckNativeBridge extends Context.Service<
  CinderdeckNativeBridge,
  {
    readonly isAvailable: Effect.Effect<boolean>;
    readonly call: <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      options?: CinderdeckNativeCallOptions,
    ) => Effect.Effect<T, CinderdeckNativeError>;
    readonly notifyTelemetry: (event: ComputerUse.ComputerTelemetryEvent) => void;
    readonly setRecordingTelemetryActive: (
      active: boolean,
      options?: RecordingTelemetryOptions,
    ) => void;
    readonly isRecordingTelemetryActive: () => boolean;
  }
>()("t3/cinderdeck/NativeBridge/CinderdeckNativeBridge") {}

export const make = Effect.fn("CinderdeckNativeBridge.make")(function* (
  config: CinderdeckNativeBridgeConfig = {},
) {
  const client = new NativeUdsClient(config);
  yield* Effect.addFinalizer(() => Effect.sync(() => client.close()));

  const callRaw = Effect.fn("CinderdeckNativeBridge.call")(function* (
    method: string,
    params?: Record<string, unknown>,
    options?: CinderdeckNativeCallOptions,
  ) {
    return yield* client.call(method, params, options);
  });

  const call: CinderdeckNativeBridge["Service"]["call"] = <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: CinderdeckNativeCallOptions,
  ) => callRaw(method, params, options) as Effect.Effect<T, CinderdeckNativeError>;

  return CinderdeckNativeBridge.of({
    isAvailable: client.hasSocketPath
      ? client.call("ping", {}, { timeoutMs: PING_TIMEOUT_MS }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false),
    call,
    notifyTelemetry: (event) => client.notifyTelemetry(event),
    setRecordingTelemetryActive: (active, options) =>
      client.setRecordingTelemetryActive(active, options),
    isRecordingTelemetryActive: () => client.isRecordingTelemetryActive(),
  });
});

export const layerWithConfig = (config: CinderdeckNativeBridgeConfig) =>
  Layer.effect(CinderdeckNativeBridge, make(config));

export const layerLive = Layer.effect(
  CinderdeckNativeBridge,
  Effect.gen(function* () {
    const socketPath = Option.getOrUndefined(
      yield* Config.option(Config.String(CINDERDECK_NATIVE_SOCKET_ENV)).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
    );
    const token = Option.getOrUndefined(
      yield* Config.option(Config.String(CINDERDECK_NATIVE_TOKEN_ENV)).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
    );
    return yield* make({ socketPath, token });
  }),
);

export const layerUnavailable = layerWithConfig({});

/**
 * Provides `ComputerUse.ComputerActionTelemetrySink` backed by `CinderdeckNativeBridge`.
 * When recording telemetry is active, Computer Use actions stream to Cinderdeck fire-and-forget.
 */
export const layerComputerTelemetrySink: Layer.Layer<
  ComputerUse.ComputerActionTelemetrySink,
  never,
  CinderdeckNativeBridge
> = Layer.effect(
  ComputerUse.ComputerActionTelemetrySink,
  Effect.map(CinderdeckNativeBridge, (bridge) =>
    ComputerUse.ComputerActionTelemetrySink.of({
      emit: (event) => bridge.notifyTelemetry(event),
    }),
  ),
);
