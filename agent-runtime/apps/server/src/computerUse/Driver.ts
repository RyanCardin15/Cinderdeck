// oxlint-disable effecttsgo/node-builtin-import effecttsgo/global-timers -- Native addon isolation requires a killable child process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  captureFilePrefix,
  ComputerUseError,
  FailureReason,
  FailureStage,
  type ListedWindowInfo,
  MAX_REQUEST_BYTES,
  type NativeSnapshot,
  Via,
  WorkerErrorCode,
  type WorkerRequest,
  type WorkerResponse,
} from "./protocol.ts";

export class Driver extends Context.Service<
  Driver,
  {
    readonly execute: (request: WorkerRequest) => Effect.Effect<WorkerResponse, ComputerUseError>;
    readonly withSession: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ComputerUseError, R>;
  }
>()("t3/computerUse/Driver") {}

const isComputerUseError = Schema.is(ComputerUseError);
const failure = (stage: "worker_start" | "worker_exit" | "worker_response") =>
  new ComputerUseError({ code: "failed", detail: { stage, reason: "unknown" } });

const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const VALID_VIA = new Set<string>(Via.literals);
const VALID_ERROR_CODES = new Set<string>(WorkerErrorCode.literals);
const VALID_FAILURE_STAGES = new Set<string>(FailureStage.literals);
const VALID_FAILURE_REASONS = new Set<string>(FailureReason.literals);
const VALID_SETTLED = new Set(["changed", "unchanged", "changing"]);

type OkResponse = Extract<WorkerResponse, { readonly ok: true }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
}

function isIntArray(value: unknown): value is number[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!isInt(value[i])) return false;
  }
  return true;
}

function isBounds(value: unknown): boolean {
  return (
    isRecord(value) &&
    isNumber(value.x) &&
    isNumber(value.y) &&
    isNumber(value.width) &&
    isNumber(value.height)
  );
}

function isElementTarget(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (
    !isInt(value.ref) ||
    typeof value.role !== "string" ||
    (value.name !== null && typeof value.name !== "string") ||
    (value.value !== null && typeof value.value !== "string") ||
    typeof value.enabled !== "boolean" ||
    typeof value.editable !== "boolean" ||
    !isStringArray(value.actions) ||
    (value.bounds !== null && !isBounds(value.bounds)) ||
    (value.description !== null && typeof value.description !== "string") ||
    !isStringArray(value.states) ||
    !isInt(value.depth) ||
    !isIntArray(value.path) ||
    (value.stableId !== null && typeof value.stableId !== "string")
  ) {
    return false;
  }
  if ("context" in value && !isStringArray(value.context)) return false;
  if ("windowId" in value && !isInt(value.windowId)) return false;
  if ("valueLength" in value && !isInt(value.valueLength)) return false;
  if ("fullValue" in value && typeof value.fullValue !== "string") return false;
  if (
    "record" in value &&
    !(
      isRecord(value.record) &&
      isInt(value.record.depth) &&
      isStringArray(value.record.text) &&
      (value.record.key === undefined || typeof value.record.key === "string")
    )
  )
    return false;
  return true;
}

function isListedWindowInfo(value: unknown): boolean {
  return (
    isRecord(value) &&
    isInt(value.id) &&
    typeof value.app === "string" &&
    (value.title === null || typeof value.title === "string") &&
    isBounds(value.bounds)
  );
}

const isEncodedImage = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) &&
  typeof value.data === "string" &&
  (value.mimeType === "image/png" || value.mimeType === "image/jpeg") &&
  isInt(value.width) &&
  isInt(value.height);

const isPixels = (value: unknown): value is NonNullable<OkResponse["pixels"]> =>
  isRecord(value) &&
  (!("image" in value) || isEncodedImage(value.image)) &&
  (!("stalled" in value) || value.stalled === true) &&
  (!("lines" in value) ||
    (Array.isArray(value.lines) &&
      value.lines.every(
        (line) => isRecord(line) && typeof line.text === "string" && isBounds(line.box),
      )));

function isNativeSnapshot(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (
    typeof value.app !== "string" ||
    !isInt(value.pid) ||
    typeof value.truncated !== "boolean" ||
    !isInt(value.offscreen) ||
    typeof value.frontmost !== "boolean" ||
    !Array.isArray(value.elements)
  ) {
    return false;
  }
  if ("nextOffset" in value && !isInt(value.nextOffset)) return false;
  if ("settled" in value && !VALID_SETTLED.has(value.settled as string)) return false;
  if ("mark" in value && typeof value.mark !== "string") return false;
  if ("autoImage" in value && value.autoImage !== true) return false;
  if ("menus" in value && !isStringArray(value.menus)) return false;
  if ("image" in value) {
    const image = value.image;
    if (
      !isEncodedImage(image) ||
      !isRecord(image.window) ||
      !isInt(image.window.id) ||
      !isBounds(image.window.bounds)
    ) {
      return false;
    }
  }
  const elements = value.elements;
  for (let i = 0; i < elements.length; i++) {
    if (!isElementTarget(elements[i])) return false;
  }
  return true;
}

/**
 * Parses and strictly validates one JSON response frame from the native worker without
 * running deep Effect Schema decoding over hundreds of elements or megabytes of base64.
 * Throws a sanitized ComputerUseError and never leaks raw worker output.
 */
export function parseWorkerResponse(raw: string): WorkerResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw failure("worker_response");
  }
  if (!isRecord(parsed) || typeof parsed.ok !== "boolean") {
    throw failure("worker_response");
  }
  if ("sentBack" in parsed && parsed.sentBack !== true) {
    throw failure("worker_response");
  }
  if (parsed.ok) {
    if ("snapshot" in parsed && !isNativeSnapshot(parsed.snapshot)) {
      throw failure("worker_response");
    }
    if ("pixels" in parsed && !isPixels(parsed.pixels)) throw failure("worker_response");
    if ("permissions" in parsed) {
      const permissions = parsed.permissions;
      if (
        !isRecord(permissions) ||
        typeof permissions.accessibility !== "boolean" ||
        typeof permissions.screenRecording !== "boolean"
      ) {
        throw failure("worker_response");
      }
    }
    if ("windows" in parsed) {
      if (
        !Array.isArray(parsed.windows) ||
        !parsed.windows.every((entry) => isListedWindowInfo(entry))
      ) {
        throw failure("worker_response");
      }
    }
    if ("targetBounds" in parsed && !isBounds(parsed.targetBounds)) {
      throw failure("worker_response");
    }
    if ("via" in parsed && (typeof parsed.via !== "string" || !VALID_VIA.has(parsed.via))) {
      throw failure("worker_response");
    }
    return {
      ok: true,
      ...(parsed.sentBack === true ? { sentBack: true as const } : {}),
      ...("snapshot" in parsed ? { snapshot: parsed.snapshot as NativeSnapshot } : {}),
      ...("pixels" in parsed ? { pixels: parsed.pixels as NonNullable<OkResponse["pixels"]> } : {}),
      ...("permissions" in parsed
        ? {
            permissions: {
              accessibility: (parsed.permissions as { accessibility: boolean }).accessibility,
              screenRecording: (parsed.permissions as { screenRecording: boolean }).screenRecording,
            },
          }
        : {}),
      ...("windows" in parsed ? { windows: parsed.windows as readonly ListedWindowInfo[] } : {}),
      ...("targetBounds" in parsed
        ? {
            targetBounds: parsed.targetBounds as NonNullable<OkResponse["targetBounds"]>,
          }
        : {}),
      ...("via" in parsed ? { via: parsed.via as NonNullable<OkResponse["via"]> } : {}),
    };
  }
  if (typeof parsed.code !== "string" || !VALID_ERROR_CODES.has(parsed.code)) {
    throw failure("worker_response");
  }
  type ErrorResponse = Extract<WorkerResponse, { readonly ok: false }>;
  let detail: ErrorResponse["detail"];
  if ("detail" in parsed) {
    const rawDetail = parsed.detail;
    if (
      !isRecord(rawDetail) ||
      typeof rawDetail.stage !== "string" ||
      !VALID_FAILURE_STAGES.has(rawDetail.stage) ||
      typeof rawDetail.reason !== "string" ||
      !VALID_FAILURE_REASONS.has(rawDetail.reason) ||
      ("output" in rawDetail &&
        (typeof rawDetail.output !== "string" || rawDetail.output.length > 160))
    ) {
      throw failure("worker_response");
    }
    const typedDetail = rawDetail as NonNullable<ErrorResponse["detail"]>;
    detail =
      "output" in rawDetail
        ? { stage: typedDetail.stage, reason: typedDetail.reason, output: typedDetail.output! }
        : { stage: typedDetail.stage, reason: typedDetail.reason };
  }
  if ("available" in parsed && !isStringArray(parsed.available)) {
    throw failure("worker_response");
  }
  return {
    ok: false,
    ...(parsed.sentBack === true ? { sentBack: true as const } : {}),
    code: parsed.code as ErrorResponse["code"],
    ...(detail ? { detail } : {}),
    ...("available" in parsed ? { available: parsed.available as readonly string[] } : {}),
  };
}

type Session = {
  execute: Driver["Service"]["execute"];
  close: () => Promise<void>;
  /** Hands the process to one batch and starts that batch's lifetime limit. */
  claim: () => void;
  readonly alive: () => boolean;
};
const CurrentSession = Context.Reference<Session | undefined>("t3/computerUse/CurrentSession", {
  defaultValue: () => undefined,
});

/** How long a started worker waits for a call before it exits. */
const SPARE_IDLE_MS = 120_000;
/**
 * Reads one worker answers before it is replaced, well below the worker's own limit on
 * requests, while reusing loaded native handles.
 */
const READER_REQUESTS = 400;
/** Likewise for the capture worker, which more than one worker can keep busy. */
const CAMERA_REQUESTS = 1_500;
const READER_AGE_MS = 600_000;

/** How long the capture worker lives; shorter once captures stall, which only a new one cures. */
const CAMERA_AGE_MS = 600_000;
const CAMERA_STALLED_MS = 30_000;
/** A camera that fails later than this hung rather than died, so another try would be too late. */
const CAMERA_HUNG_MS = 1_000;
/** Typing waits this long after a Tab or Return that moves the focus. */
const FOCUS_CHECK_MS = 250;
/** After two cameras died on one capture. */
const CAMERA_REST_MS = 2_000;

/** Whether a long-lived worker that answered this can only repeat it. */
const needsNewProcess = (response: Extract<WorkerResponse, { readonly ok: false }>) =>
  response.code === "permissions" ||
  response.detail?.stage === "load" ||
  (response.detail?.stage === "capture" && response.detail.reason === "timeout");

/** Runs one worker's request for window pixels in the process that captures for all of them. */
type TakePixels = (request: WorkerRequest, signal: AbortSignal) => Promise<WorkerResponse>;

/** How a worker's line that asks for pixels starts. */
const ASK = '{"ask":';

const removeCaptures = (workerPid: number) => {
  const directory = NodeOS.tmpdir();
  const prefix = captureFilePrefix(workerPid);
  return NodeFSP.readdir(directory)
    .then((names) =>
      Promise.all(
        names
          .filter((name) => name.startsWith(prefix))
          .map((name) => NodeFSP.rm(NodePath.join(directory, name), { force: true })),
      ),
    )
    .catch(() => undefined);
};

function start(
  execPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  takePixels: TakePixels,
): Session {
  // No prompt or user text enters argv, nor inherited --watch/--inspect flags.
  const child = NodeChildProcess.spawn(execPath, [...args, "--session"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
  });
  let stopped: ComputerUseError | undefined;
  let chunks: Buffer[] = [];
  let totalBytes = 0;
  let pending:
    | { resolve: (response: WorkerResponse) => void; reject: (error: ComputerUseError) => void }
    | undefined;
  const stop = (error: ComputerUseError) => {
    stopped ??= error;
    chunks = [];
    totalBytes = 0;
    if (child.exitCode === null && child.signalCode === null) {
      // A worker stopped mid-step first tells its app it is no longer active; a hung one is killed.
      child.kill("SIGTERM");
      gracefulKill ??= setTimeout(() => child.kill("SIGKILL"), 200);
      gracefulKill.unref();
    }
    pending?.reject(stopped);
  };
  let gracefulKill: ReturnType<typeof setTimeout> | undefined;
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      stop(failure("worker_exit"));
      resolve();
    }),
  );
  let lifetime: ReturnType<typeof setTimeout> | undefined;
  void closed.then(() => {
    clearTimeout(lifetime);
    clearTimeout(gracefulKill);
    // A killed worker cannot delete a window capture it was still reading.
    if (child.pid !== undefined) void removeCaptures(child.pid);
  });
  child.on("error", () => stop(failure("worker_start")));
  child.stdin.on("error", () => stop(failure("worker_exit")));
  // Native error messages can contain app text; never relay or log stderr.
  child.stderr.resume();
  // Images wait here and join the final response, rather than pass through the worker.
  const held = new Map<string, string>();
  let running = new AbortController();
  const answer = async (id: number, wanted: WorkerRequest) => {
    const { signal } = running;
    const reply = await takePixels(wanted, signal);
    if (stopped || signal.aborted) return;
    let sent = reply;
    if (reply.ok && reply.pixels?.image) {
      const key = `held:${id}`;
      held.set(key, reply.pixels.image.data);
      sent = { ...reply, pixels: { ...reply.pixels, image: { ...reply.pixels.image, data: key } } };
    }
    child.stdin.write(`{"answer":${id},"reply":${JSON.stringify(sent)}}\n`);
  };
  const onLine = (raw: string) => {
    if (raw.startsWith(ASK)) {
      const { ask, pixels } = JSON.parse(raw) as { ask: number; pixels: WorkerRequest };
      void answer(ask, pixels);
      return;
    }
    let response = parseWorkerResponse(raw);
    const image = response.ok ? response.snapshot?.image : undefined;
    if (response.ok && response.snapshot && image) {
      const data = held.get(image.data) ?? image.data;
      response = { ...response, snapshot: { ...response.snapshot, image: { ...image, data } } };
    }
    held.clear();
    pending?.resolve(response);
  };
  child.stdout.on("data", (chunk: Buffer) => {
    let rest = chunk;
    while (!stopped && rest.byteLength > 0) {
      if (!pending) return stop(failure("worker_response"));
      const newline = rest.indexOf(0x0a);
      const end = newline === -1 ? rest.byteLength : newline;
      totalBytes += end;
      if (totalBytes > MAX_RESPONSE_BYTES) return stop(failure("worker_response"));
      chunks.push(rest.subarray(0, end));
      if (newline === -1) return;
      const raw = Buffer.concat(chunks, totalBytes).toString("utf8");
      chunks = [];
      totalBytes = 0;
      rest = rest.subarray(newline + 1);
      try {
        // Nothing may follow a response until the next request.
        if (rest.byteLength > 0 && !raw.startsWith(ASK)) throw failure("worker_response");
        onLine(raw);
      } catch {
        return stop(failure("worker_response"));
      }
    }
  });
  const mutex = Semaphore.makeUnsafe(1);
  return {
    execute: (request) =>
      mutex.withPermits(1)(
        Effect.tryPromise({
          try: (signal) =>
            new Promise<WorkerResponse>((resolve, reject) => {
              if (stopped) return reject(stopped);
              const raw = JSON.stringify(request);
              if (
                raw.length > MAX_REQUEST_BYTES ||
                (raw.length * 3 > MAX_REQUEST_BYTES && Buffer.byteLength(raw) > MAX_REQUEST_BYTES)
              )
                return reject(new ComputerUseError({ code: "invalid_input" }));
              const abort = () => stop(failure("worker_exit"));
              let timeoutMs =
                request.kind === "open" ? 25_000 : request.kind === "pixels" ? 7_000 : 12_000;
              if (request.kind === "action") {
                if (request.action.kind === "wait_for") {
                  timeoutMs = Math.max(timeoutMs, request.action.timeoutMs + 5_000);
                } else if (request.action.kind === "scroll" && request.action.until) {
                  timeoutMs = 20_000;
                } else if (request.action.kind === "type") {
                  const { text, typingDelayMs = 0 } = request.action;
                  const checks = text.match(/[\t\r\n]/g)?.length ?? 0;
                  const typing = text.length * typingDelayMs * 1.3 + checks * FOCUS_CHECK_MS;
                  timeoutMs = Math.min(120_000, Math.max(timeoutMs, Math.ceil(typing) + 8_000));
                }
              }
              const timer = setTimeout(abort, timeoutMs);
              running = new AbortController();
              const finish = () => {
                running.abort();
                clearTimeout(timer);
                signal.removeEventListener("abort", abort);
                pending = undefined;
              };
              pending = {
                resolve: (response) => {
                  finish();
                  resolve(response);
                },
                reject: (error) => {
                  finish();
                  reject(error);
                },
              };
              signal.addEventListener("abort", abort, { once: true });
              if (signal.aborted) return abort();
              child.stdin.write(`${raw}\n`);
            }),
          catch: (cause) => (isComputerUseError(cause) ? cause : failure("worker_start")),
        }),
      ),
    close: () => {
      if (!stopped) {
        // End stdin first so a session worker's finally block can release any active virtual
        // activation lease before exiting; fall back to SIGKILL if it does not exit promptly.
        stopped = failure("worker_exit");
        chunks = [];
        totalBytes = 0;
        pending?.reject(stopped);
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.stdin.end();
          } catch {
            child.kill("SIGKILL");
          }
          gracefulKill = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          }, 200);
          gracefulKill.unref();
        }
      }
      return closed;
    },
    claim: () => {
      if (lifetime) return;
      // A batch owns the process; even a forgotten caller cannot keep it indefinitely.
      lifetime = setTimeout(() => stop(failure("worker_exit")), 300_000);
      lifetime.unref();
    },
    alive: () => stopped === undefined && child.exitCode === null && child.signalCode === null,
  };
}

const make = Effect.gen(function* () {
  const argv = yield* HostProcess.Arguments;
  const execPath = yield* HostProcess.ExecutablePath;
  const env = yield* HostProcess.Environment;
  const isExecutable = yield* HostProcess.IsExecutable;
  const spawn = () => {
    if (!isExecutable && !argv[1]) throw failure("worker_start");
    return start(
      execPath,
      isExecutable ? ["__computer-use"] : [argv[1]!, "__computer-use"],
      env,
      takePixels,
    );
  };
  const runPromise = Effect.runPromiseWith(yield* Effect.context());
  let disposed = false;
  // Starting a worker and loading its native libraries takes longer than most
  // calls, so each batch still gets a fresh process, started before it asked.
  let spare: { readonly worker: Session; readonly idle: ReturnType<typeof setTimeout> } | undefined;
  const takeSpare = () => {
    const ready = spare;
    spare = undefined;
    if (!ready) return undefined;
    clearTimeout(ready.idle);
    if (ready.worker.alive()) return ready.worker;
    void ready.worker.close();
    return undefined;
  };
  const refill = () => {
    if (disposed) return;
    if (spare?.worker.alive()) return;
    if (spare) {
      clearTimeout(spare.idle);
      void spare.worker.close();
      spare = undefined;
    }
    try {
      const worker = spawn();
      const idle = setTimeout(() => {
        if (spare?.worker === worker) spare = undefined;
        void worker.close();
      }, SPARE_IDLE_MS);
      idle.unref();
      spare = { worker, idle };
    } catch {
      // The next batch starts its own worker and reports the failure.
    }
  };
  // Snapshots change nothing and never arm the focus guard, so consecutive ones share a
  // worker until it has answered READER_REQUESTS, gets old, fails or sits idle. A snapshot
  // that arrives while another is running gets its own worker rather than waiting behind it.
  // Every action batch, and every permission check, still gets a fresh process.
  type Timer = ReturnType<typeof setTimeout>;
  type Reader = {
    readonly worker: Session;
    served: number;
    stale: boolean;
    busy: boolean;
    idle?: Timer;
    age?: Timer;
  };
  let reader: Reader | undefined;
  const retire = (current: Reader | undefined) => {
    if (!current || reader !== current) return;
    reader = undefined;
    clearTimeout(current.idle);
    clearTimeout(current.age);
    void current.worker.close();
  };
  const idleUntilRetired = (current: Reader) => {
    clearTimeout(current.idle);
    if (reader !== current) return;
    current.idle = setTimeout(() => retire(current), SPARE_IDLE_MS);
    current.idle.unref();
  };
  const readerFor = (): Reader | undefined => {
    if (reader?.busy) return undefined;
    if (reader && reader.worker.alive() && !reader.stale && reader.served < READER_REQUESTS) {
      clearTimeout(reader.idle);
      refill();
      return reader;
    }
    retire(reader);
    const current: Reader = {
      worker: takeSpare() ?? spawn(),
      served: 0,
      stale: false,
      busy: false,
    };
    refill();
    current.age = setTimeout(() => {
      current.stale = true;
    }, READER_AGE_MS);
    current.age.unref();
    reader = current;
    return current;
  };
  // macOS lets one worker capture at a time, and only once the one before it has exited.
  type Camera = { readonly worker: Session; served: number; expires: number; idle?: Timer };
  let camera: Camera | undefined;
  let cameraRestsUntil = 0;
  const retireCamera = async () => {
    const current = camera;
    camera = undefined;
    clearTimeout(current?.idle);
    await current?.worker.close();
  };
  const cameraFor = async (): Promise<Camera> => {
    if (
      camera &&
      (!camera.worker.alive() ||
        camera.served >= CAMERA_REQUESTS ||
        performance.now() > camera.expires)
    )
      await retireCamera();
    if (disposed) throw failure("worker_start");
    if (!camera) {
      camera = {
        worker: takeSpare() ?? spawn(),
        served: 0,
        expires: performance.now() + CAMERA_AGE_MS,
      };
      refill();
    }
    clearTimeout(camera.idle);
    return camera;
  };
  // One job at a time, so a camera is only ever replaced between two of them.
  let lastJob: Promise<unknown> = Promise.resolve();
  const inTurn = <A>(job: () => Promise<A>): Promise<A> => {
    const next = lastJob.then(job).finally(() => {
      const current = camera;
      if (!current) return;
      clearTimeout(current.idle);
      current.idle = setTimeout(() => {
        void inTurn(async () => {
          if (camera === current) await retireCamera();
        });
      }, SPARE_IDLE_MS);
      current.idle.unref();
    });
    lastJob = next.catch(() => undefined);
    return next;
  };
  const noPixels: WorkerResponse = {
    ok: false,
    code: "failed",
    detail: { stage: "capture", reason: "timeout" },
  };
  const takePixels: TakePixels = (request, signal) =>
    inTurn(async () => {
      // A capture can be taken again, so a camera that died gets one replacement.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal.aborted || disposed || performance.now() < cameraRestsUntil) return noPixels;
        const started = performance.now();
        try {
          const current = await cameraFor();
          current.served++;
          const response = await runPromise(current.worker.execute(request), { signal });
          if (response.ok && response.pixels?.stalled)
            current.expires = Math.min(current.expires, performance.now() + CAMERA_STALLED_MS);
          // macOS decides Screen Recording when a process starts, and neither a stalled capture
          // nor native libraries that failed to load recover within one.
          if (!response.ok && needsNewProcess(response)) await retireCamera();
          return response;
        } catch {
          await retireCamera();
          if (performance.now() - started > CAMERA_HUNG_MS) return noPixels;
        }
      }
      cameraRestsUntil = performance.now() + CAMERA_REST_MS;
      return noPixels;
    });
  const once = (request: WorkerRequest) =>
    Effect.scoped(Effect.flatMap(session, (single) => single.execute(request)));
  const read = (request: WorkerRequest) =>
    Effect.suspend(() => {
      let current: Reader | undefined;
      try {
        current = readerFor();
      } catch {
        return Effect.fail(failure("worker_start"));
      }
      if (!current) return once(request);
      const used = current;
      used.served++;
      used.busy = true;
      return used.worker.execute(request).pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            if (!response.ok && needsNewProcess(response)) retire(used);
          }),
        ),
        Effect.tapError(() => Effect.sync(() => retire(used))),
        Effect.ensuring(
          Effect.sync(() => {
            used.busy = false;
            idleUntilRetired(used);
          }),
        ),
      );
    });
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      disposed = true;
      const current = reader;
      retire(current);
      await Promise.all([takeSpare()?.close(), current?.worker.close(), retireCamera()]);
    }),
  );
  const session = Effect.acquireRelease(
    Effect.try({
      try: () => {
        const worker = takeSpare() ?? spawn();
        worker.claim();
        refill();
        return worker;
      },
      catch: () => failure("worker_start"),
    }),
    (worker) => Effect.promise(() => worker.close()),
  );
  const withSession: Driver["Service"]["withSession"] = (effect) =>
    Effect.scoped(Effect.provideServiceEffect(effect, CurrentSession, session));
  const execute = Effect.fn("ComputerUse.Driver.execute")(function* (request: WorkerRequest) {
    // Starts the capture worker while the walk runs, so its start costs nothing extra.
    if (!camera && request.kind === "snapshot" && (request.includeImage || request.seenText))
      void inTurn(cameraFor).catch(() => undefined);
    const worker = yield* CurrentSession;
    if (worker) return yield* worker.execute(request);
    if (request.kind === "snapshot") return yield* read(request);
    return yield* once(request);
  });
  return Driver.of({ execute, withSession });
});
export const layer = Layer.effect(Driver, make);
