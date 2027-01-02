import type { ComputerCursorMode } from "@t3tools/contracts/resourceTelemetry";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentCursor from "./agentCursor.ts";
import * as Driver from "./Driver.ts";
import { parseKeyChord } from "./keys.ts";
import { type Capture, captureToScreen } from "./pointerTarget.ts";
import { carryRefs, listedAction, onlyControl, sameName, SEEN_TEXT } from "./snapshotTree.ts";
import { explainFailure, explainRejection } from "./stepFailures.ts";
import {
  ComputerUseError,
  type ComputerAction,
  type ComputerStep,
  type DynamicTargetQuery,
  type ElementTarget,
  type ImageFormat,
  type ListedWindowInfo,
  type NativeSnapshot,
  type SnapshotMode,
  type SnapshotOptions,
  type WorkerRequest,
  type WorkerResponse,
} from "./protocol.ts";

export type TelemetryPoint = {
  readonly x: number;
  readonly y: number;
};

export type TelemetryRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/**
 * Structured action telemetry emitted by ComputerUse for external recorders / timelines.
 * All emissions are synchronous and fire-and-forget so they never stall the action hot path.
 */
export type ComputerTelemetryEvent =
  | {
      readonly kind: "move";
      readonly timestampMs: number;
      readonly app: string;
      readonly pid: number;
      readonly screenPoint: TelemetryPoint;
      readonly windowBounds?: TelemetryRect | undefined;
      readonly targetRect?: TelemetryRect | undefined;
      readonly label?: string | undefined;
      readonly durationMs: number;
    }
  | {
      readonly kind: "click";
      readonly timestampMs: number;
      readonly app: string;
      readonly pid: number;
      readonly screenPoint: TelemetryPoint;
      readonly windowBounds?: TelemetryRect | undefined;
      readonly targetRect?: TelemetryRect | undefined;
      readonly button: "left" | "right";
      readonly clickCount: 1 | 2;
      readonly label?: string | undefined;
    }
  | {
      readonly kind: "drag";
      readonly timestampMs: number;
      readonly app: string;
      readonly pid: number;
      readonly from: TelemetryPoint;
      readonly to: TelemetryPoint;
      readonly durationMs: number;
      readonly windowBounds?: TelemetryRect | undefined;
      readonly label?: string | undefined;
    }
  | {
      readonly kind: "key";
      readonly timestampMs: number;
      readonly app: string;
      readonly pid: number;
      readonly key: string;
      readonly modifiers: readonly string[];
      readonly repeat?: number | undefined;
    }
  | {
      readonly kind: "type";
      readonly timestampMs: number;
      readonly app: string;
      readonly pid: number;
      readonly text: string;
      readonly typingDelayMs?: number | undefined;
      readonly label?: string | undefined;
    }
  | {
      readonly kind: "scroll";
      readonly timestampMs: number;
      readonly app: string;
      readonly pid: number;
      readonly screenPoint?: TelemetryPoint | undefined;
      readonly windowBounds?: TelemetryRect | undefined;
      readonly dx: number;
      readonly dy: number;
      readonly smooth?: boolean | undefined;
    }
  | {
      readonly kind: "stage";
      readonly timestampMs: number;
      readonly app: string;
      readonly pid: number;
      readonly windowBounds?: TelemetryRect | undefined;
      readonly requested: {
        readonly width?: number | undefined;
        readonly height?: number | undefined;
        readonly x?: number | undefined;
        readonly y?: number | undefined;
        readonly center?: boolean | undefined;
      };
    }
  | {
      readonly kind: "wait_for";
      readonly timestampMs: number;
      readonly app: string;
      readonly pid: number;
      readonly name?: string | undefined;
      readonly role?: string | undefined;
      readonly text?: string | undefined;
      readonly disappear?: boolean | undefined;
      readonly timeoutMs: number;
      readonly elapsedMs: number;
      readonly matched: boolean;
    };

/**
 * Optional Effect service for observing Computer Use actions (e.g. Cinderdeck recording sync).
 * When not provided in the environment, ComputerUse uses a zero-cost no-op default.
 */
export class ComputerActionTelemetrySink extends Context.Service<
  ComputerActionTelemetrySink,
  {
    readonly emit: (event: ComputerTelemetryEvent) => void;
  }
>()("t3/computerUse/ComputerUse/ComputerActionTelemetrySink") {}

/** Helper to construct a layer providing `ComputerActionTelemetrySink`. */
export const layerTelemetrySink = (
  emit: (event: ComputerTelemetryEvent) => void,
): Layer.Layer<ComputerActionTelemetrySink> =>
  Layer.succeed(ComputerActionTelemetrySink, ComputerActionTelemetrySink.of({ emit }));

type Receipt = {
  readonly at: number;
  readonly caller: string;
  readonly snapshot: NativeSnapshot;
  /** How the snapshot was taken, so an action can return the same view afterwards. */
  readonly options: SnapshotOptions;
  /** The latest window image this caller received for the app, for coordinate steps. */
  readonly capture?: Capture | undefined;
  /** The ref the next new element gets; refs carry over to the caller's next snapshot. */
  readonly nextRef: number;
  /** Invalidated: kept only so the caller's next snapshot never reuses a removed ref. */
  readonly stale?: true;
};

const DEFAULT_LIMIT = 250;
// Steps re-find their element and stop on any change, so an older snapshot is
// safe to act on; a long expiry spares agents a snapshot after every reply.
const RECEIPT_TTL_MS = 10 * 60_000;
export const MAX_BATCH_STEPS = 20;
/** How long a step waits for its target to appear or become enabled, unless it says otherwise. */
const TARGET_TIMEOUT_MS = 3_000;
/** One worker call's share of that wait; settings are checked again between shares. */
const TARGET_WAIT_MS = 500;
const TARGET_RETRY_MS = 50;
const ACCESS_POLL_MS = 500;
/** How long the closing snapshot of a batch waits for a first visible change. */
const SETTLE_PATIENCE_MS = 1_000;
/** Typing with a delay must end well before the worker's time limit. */
const MAX_TYPING_MS = 40_000;
const DEFAULT_SCROLL = 600;
const NOT_OPENED =
  "macOS could not open an app with exactly this name, or it did not start in time. Use the app's full name as in Finder, such as Google Chrome.";
/** Apps that agents may work in at the same time. */
const MAX_PARALLEL_APPS = 8;

type ImageCaptureInput = {
  readonly imageFormat?: ImageFormat | undefined;
  readonly imageQuality?: number | undefined;
  readonly maxImageSide?: number | undefined;
};

type SnapshotInput = ImageCaptureInput & {
  readonly app: string;
  /** Undefined attaches an image only when accessibility shows few controls. */
  readonly includeImage?: boolean | undefined;
  readonly query?: string | undefined;
  readonly roles?: readonly string[] | undefined;
  /** A ref from the caller's latest snapshot of this app whose subtree to walk. */
  readonly root?: number | undefined;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
  readonly includeOffscreen?: boolean | undefined;
};

export type StatusResult = {
  readonly enabled: boolean;
  readonly allowAllApps: boolean;
  readonly allowedApps: readonly string[];
  readonly screenCaptureEnabled: boolean;
  /** macOS only: whether the T3 host process holds these permissions. */
  readonly accessibilityPermission?: boolean;
  readonly screenRecordingPermission?: boolean;
  /** Visible normal windows when requested with `includeWindows: true`. */
  readonly windows?: readonly ListedWindowInfo[];
};

type StepTarget = Pick<ComputerStep, "ref" | "name" | "role">;
type TargetLookup =
  | { readonly status: "found"; readonly element: ElementTarget }
  | { readonly status: "ambiguous"; readonly among: readonly ElementTarget[] }
  | { readonly status: "missing" };

/** The one snapshot element a step means: by ref, by exact name, else by the same name retyped. */
export function lookupStepTarget(
  elements: readonly ElementTarget[],
  step: StepTarget,
): TargetLookup {
  const { ref, name, role } = step;
  if (ref !== undefined) {
    const element = elements.find((candidate) => candidate.ref === ref);
    return element ? { status: "found", element } : { status: "missing" };
  }
  if (name === undefined) return { status: "missing" };
  const fitting = elements.filter((element) => role === undefined || element.role === role);
  let named = fitting.filter((element) => element.name === name);
  if (named.length === 0) named = fitting.filter((element) => sameName(element.name, name));
  // Recognized text repeats what a real control says.
  const real = named.filter((element) => element.role !== SEEN_TEXT);
  if (real.length > 0) named = real;
  if (named.length === 0) return { status: "missing" };
  const element = onlyControl(named, (candidate) => candidate);
  return element ? { status: "found", element } : { status: "ambiguous", among: named };
}

type ActionRequest = Extract<WorkerRequest, { kind: "action" }>;
type PlannedStep = Pick<
  ActionRequest,
  "action" | "target" | "targetQuery" | "drop" | "dropQuery" | "screen" | "markBefore" | "again"
> & {
  /** Where the snapshot showed what is looked up by name, for the cursor and recordings only. */
  readonly shown?: {
    readonly target?: ElementTarget | undefined;
    readonly drop?: ElementTarget | undefined;
  };
};

const pointsAtPixels = ({ target, drop, screen }: PlannedStep) =>
  screen !== undefined || target?.role === SEEN_TEXT || drop?.role === SEEN_TEXT;

/**
 * Checks one step against its snapshot and the latest capture, maps its verb to
 * the worker action that performs it, resolves element names and maps capture
 * pixels to screen points. Returns the error code that rejects the whole batch
 * when the step cannot run.
 */
export function planStep(
  elements: readonly ElementTarget[],
  capture: Capture | undefined,
  step: ComputerStep,
  stepIndex = 0,
  /** False when the agent has not seen `elements`, so a name must be looked up in the whole app. */
  seen = true,
): PlannedStep | ComputerUseError["code"] {
  const lookup = (target: StepTarget) => lookupStepTarget(elements, target);
  // wait_for uses name/role/text as live-tree match criteria, not a snapshot target ref.
  if (step.action === "wait_for") {
    if (step.ref !== undefined || step.x !== undefined || step.y !== undefined)
      return "invalid_input";
    if (step.name === undefined && step.role === undefined && step.text === undefined)
      return "invalid_input";
    return {
      action: {
        kind: "wait_for",
        ...(step.name !== undefined ? { name: step.name } : {}),
        ...(step.role !== undefined ? { role: step.role } : {}),
        ...(step.text !== undefined ? { text: step.text } : {}),
        ...(step.disappear ? { disappear: true } : {}),
        timeoutMs: step.timeoutMs ?? 3000,
      },
      target: null,
    };
  }
  // stage operates on the app's primary window, taking width/height/x/y/center.
  if (step.action === "stage") {
    if (step.ref !== undefined || step.name !== undefined || step.role !== undefined)
      return "invalid_input";
    if (
      step.width === undefined &&
      step.height === undefined &&
      step.x === undefined &&
      step.y === undefined &&
      step.center !== true
    )
      return "invalid_input";
    return {
      action: {
        kind: "stage",
        ...(step.width !== undefined ? { width: step.width } : {}),
        ...(step.height !== undefined ? { height: step.height } : {}),
        ...(step.x !== undefined ? { x: step.x } : {}),
        ...(step.y !== undefined ? { y: step.y } : {}),
        ...(step.center !== undefined ? { center: step.center } : {}),
      },
      target: null,
    };
  }

  const resolveOrQuery = (
    refStep: StepTarget,
  ):
    | {
        readonly target: ElementTarget | null;
        readonly query?: DynamicTargetQuery | undefined;
        readonly shown?: ElementTarget | undefined;
      }
    | "invalid_ref" => {
    if (refStep.ref !== undefined) {
      const found = lookup(refStep);
      return found.status === "found" ? { target: found.element } : "invalid_ref";
    }
    if (refStep.name !== undefined) {
      const found = lookup(refStep);
      const element = found.status === "found" ? found.element : null;
      if (element?.role === SEEN_TEXT) return { target: element };
      // An open sheet or menu can decide which control is meant, but not which drawn text.
      if (found.status === "ambiguous" && found.among[0]?.role === SEEN_TEXT) return "invalid_ref";
      // The first step means the element the agent saw. A later one may mean what earlier steps
      // revealed, so its name is looked up when it runs.
      return {
        target: seen && stepIndex === 0 ? element : null,
        shown: element ?? undefined,
        query: {
          name: refStep.name,
          ...(refStep.role !== undefined ? { role: refStep.role } : {}),
        },
      };
    }
    return { target: null };
  };

  const named = step.ref !== undefined || step.name !== undefined;
  const resolvedTarget = resolveOrQuery(step);
  if (resolvedTarget === "invalid_ref") return "invalid_ref";
  const target = resolvedTarget.target;
  const targetQuery = resolvedTarget.query;
  const hasTarget = target !== null || targetQuery !== undefined;

  if ((step.x === undefined) !== (step.y === undefined)) return "invalid_input";
  const point = step.x !== undefined && step.y !== undefined ? { x: step.x, y: step.y } : null;
  // A step starts from exactly one of an element or a capture pixel.
  if (named && point) return "invalid_input";
  const toScreen = (pixel: { readonly x: number; readonly y: number }) =>
    capture ? captureToScreen(capture, pixel) : undefined;
  const foreground = step.foreground === undefined ? {} : { foreground: step.foreground };
  const plan = (
    action: ComputerAction,
    more?: Pick<PlannedStep, "drop" | "dropQuery" | "screen">,
    shownDrop?: ElementTarget,
  ): PlannedStep => ({
    action,
    target,
    ...(targetQuery ? { targetQuery } : {}),
    ...(resolvedTarget.shown || shownDrop
      ? { shown: { target: resolvedTarget.shown, drop: shownDrop } }
      : {}),
    ...more,
  });
  switch (step.action) {
    case "click":
    case "hover": {
      const click = { button: step.button ?? "left", count: step.clickCount ?? 1, ...foreground };
      // The worker lands a single click on an element listing press (show_menu for
      // right) through that accessibility action.
      if (hasTarget)
        return plan(
          step.action === "click" ? { kind: "click", ...click } : { kind: "move", ...foreground },
        );
      if (!point) return "invalid_ref";
      const to = toScreen(point);
      if (!to || !capture) return "invalid_point";
      return plan(
        step.action === "click"
          ? { kind: "click_at", ...point, ...click }
          : { kind: "move_at", ...point, ...foreground },
        { screen: { window: capture.window, to } },
      );
    }
    case "drag": {
      if (!step.target) return "invalid_input";
      if (!hasTarget && !point) return "invalid_ref";
      const from = point ? toScreen(point) : undefined;
      if (point && !from) return "invalid_point";
      let to: ReturnType<typeof toScreen>;
      let drop: ElementTarget | undefined;
      let dropQuery: DynamicTargetQuery | undefined;
      let shownDrop: ElementTarget | undefined;
      if ("x" in step.target) {
        to = toScreen(step.target);
        if (!to) return "invalid_point";
      } else {
        const resolvedDrop = resolveOrQuery(step.target);
        if (resolvedDrop === "invalid_ref") return "invalid_ref";
        drop = resolvedDrop.target ?? undefined;
        dropQuery = resolvedDrop.query;
        shownDrop = resolvedDrop.shown;
        if (!drop && !dropQuery) return "invalid_ref";
        // The worker finds a drop by the element when there is one.
        if (drop) dropQuery = undefined;
      }
      return plan(
        { kind: "drag", ...(point ? { from: point } : {}), to: step.target, ...foreground },
        {
          ...(drop ? { drop } : {}),
          ...(dropQuery ? { dropQuery } : {}),
          ...(capture && (from || to)
            ? {
                screen: {
                  window: capture.window,
                  ...(from ? { from } : {}),
                  ...(to ? { to } : {}),
                },
              }
            : {}),
        },
        shownDrop,
      );
    }
  }
  if (step.action === "scroll") {
    const { deltaX = 0, deltaY = step.text === undefined || deltaX ? 0 : DEFAULT_SCROLL } = step;
    if (!deltaX && !deltaY) return "invalid_input";
    const by = { dx: deltaX, dy: deltaY, ...(step.smooth ? { smooth: true } : {}) };
    if (point) {
      const to = toScreen(point);
      if (!to || !capture) return "invalid_point";
      if (step.text !== undefined || step.repeat !== undefined || step.foreground)
        return "invalid_input";
      return plan(
        { kind: "scroll_at", ...point, ...by },
        { screen: { window: capture.window, to } },
      );
    }
    if (!hasTarget) return "invalid_ref";
    if (step.repeat !== undefined && step.text === undefined) return "invalid_input";
    return plan({
      kind: "scroll",
      ...by,
      ...(step.text !== undefined ? { until: step.text } : {}),
      ...(step.repeat !== undefined ? { repeat: step.repeat } : {}),
      ...foreground,
    });
  }
  if (point) return "invalid_input";
  switch (step.action) {
    case "press": {
      if (step.key === undefined) return "invalid_input";
      const key = [...(step.modifiers ?? []), step.key].join("+");
      if (!parseKeyChord(key)) return "invalid_key";
      return plan({ kind: "key", key, ...(step.repeat ? { repeat: step.repeat } : {}) });
    }
    case "menu":
      return step.path ? plan({ kind: "menu", path: step.path }) : "invalid_input";
    case "wait":
      return step.ms === undefined ? "invalid_input" : plan({ kind: "wait", ms: step.ms });
  }
  if (step.action === "type") {
    if (step.text === undefined || (step.clear && !hasTarget)) return "invalid_input";
    const typingDelayMs = Math.min(
      step.typingDelayMs ?? 0,
      Math.floor(MAX_TYPING_MS / Math.max(1, step.text.length)),
    );
    // Without a target the text goes to the focused element, like press.
    return plan({
      kind: "type",
      text: step.text,
      replace: step.clear ?? false,
      ...(typingDelayMs > 0 ? { typingDelayMs } : {}),
    });
  }
  if (!hasTarget) return "invalid_ref";
  switch (step.action) {
    case "perform":
      return step.perform === undefined
        ? "invalid_input"
        : plan({
            kind: "perform",
            action:
              (target ? listedAction(target.actions, step.perform) : undefined) ?? step.perform,
          });
  }
}

export type Observation = NativeSnapshot & {
  readonly snapshotId: string;
  /** The app came forward on its own and was sent back behind the user's app. */
  readonly sentBack?: true;
};

/**
 * Why a step or the closing snapshot failed, as plain data. Effect's toolkit encodes a tool's
 * result as JSON before it is rendered, and an Error instance is not a JSON value: carrying the
 * ComputerUseError itself turned every batch with a failed step into "Failed to encode result".
 */
type StepFailure = { readonly code: ComputerUseError["code"]; readonly message: string };
const stepFailure = (error: ComputerUseError): StepFailure => ({
  code: error.code,
  message: error.message,
});

export type ActResult = {
  readonly total: number;
  /** The app came forward on its own during the batch and was sent back behind the user's app. */
  readonly sentBack?: true;
  /** How each completed step was delivered, in order. */
  readonly completed: ReadonlyArray<
    NonNullable<Extract<WorkerResponse, { ok: true }>["via"]> | "wait"
  >;
  /** A hover reached the app as posted pointer moves, which only some apps act on. */
  readonly postedHover?: true;
  /** Why the batch stopped early. Later steps did not run. */
  readonly error?: StepFailure;
  /** The app after the batch, viewed the same way as the snapshot it started from. */
  readonly snapshot?: Observation;
  /** Reused snapshotId when `snapshot: "none"` skipped the closing AX walk. */
  readonly snapshotId?: string;
  /** Optional closing window image when `snapshot: "none"` was combined with `includeImage: true`. */
  readonly image?: NativeSnapshot["image"];
  /** The snapshot the batch ran against, when `snapshot` shows the same view of the app. */
  readonly before?: NativeSnapshot;
  /** That view leaves out part of the app. */
  readonly filtered?: boolean;
  readonly snapshotError?: StepFailure;
  /** What steps report besides having run, such as the size a window ended up with. */
  readonly notes?: readonly string[];
};

const centerOf = (rect: TelemetryRect): TelemetryPoint => ({
  x: rect.x + rect.width / 2,
  y: rect.y + rect.height / 2,
});

const pointOf = (
  target: ElementTarget | TelemetryPoint | undefined,
): TelemetryPoint | undefined => {
  if (!target) return undefined;
  if ("ref" in target) return target.bounds ? centerOf(target.bounds) : undefined;
  return target;
};

/** Matches `postTransitions` + `dragTransitions` pacing in `nativeWorker.ts` (84–220 ms). */
export function estimateDragDurationMs(
  from: TelemetryPoint,
  to: TelemetryPoint,
  mode: ComputerCursorMode = "natural",
): number {
  if (mode === "instant" || mode === "hidden") return 0;
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const steps = Math.max(8, Math.min(25, Math.ceil(dist / 24)));
  return 20 + steps * 8;
}

const splitKeySpec = (
  keySpec: string,
): { readonly key: string; readonly modifiers: readonly string[] } => {
  const parts = keySpec.split("+").filter(Boolean);
  if (parts.length <= 1) return { key: keySpec, modifiers: [] };
  return { key: parts[parts.length - 1]!, modifiers: parts.slice(0, -1) };
};

type ActInput = ImageCaptureInput & {
  readonly snapshotId?: string | undefined;
  /** Acts on this app by name without a snapshot, when there is no snapshotId. */
  readonly app?: string | undefined;
  readonly steps: readonly ComputerStep[];
  readonly includeImage?: boolean | undefined;
  readonly snapshot?: SnapshotMode | undefined;
  readonly cursorMode?: ComputerCursorMode | undefined;
};

/** Whether a step points at something only a snapshot or its image can define. */
const needsSnapshot = (step: ComputerStep) =>
  step.ref !== undefined ||
  (step.x !== undefined && step.action !== "stage") ||
  (step.target !== undefined && !("name" in step.target));

/** Whether the app came forward and was sent back while one operation ran. */
const SentBack = Context.Reference<{ happened: boolean }>("t3/computerUse/SentBack", {
  defaultValue: () => ({ happened: false }),
});

export class ComputerUse extends Context.Service<
  ComputerUse,
  {
    readonly status: Effect.Effect<StatusResult, ComputerUseError>;
    readonly statusWith: (options?: {
      readonly includeWindows?: boolean | undefined;
    }) => Effect.Effect<StatusResult, ComputerUseError>;
    readonly snapshot: (
      caller: string,
      input: SnapshotInput,
    ) => Effect.Effect<Observation, ComputerUseError>;
    /** Runs steps in order against one snapshot, stopping at the first failure. */
    readonly act: (caller: string, input: ActInput) => Effect.Effect<ActResult, ComputerUseError>;
    /** Launches or reopens an allowed app, without bringing it forward unless asked. */
    readonly open: (
      caller: string,
      input: { readonly app: string; readonly activate: boolean },
    ) => Effect.Effect<Observation, ComputerUseError>;
  }
>()("t3/computerUse/ComputerUse") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const driver = yield* Driver.Driver;
  const cursor = yield* AgentCursor.make;
  const telemetrySink = yield* Effect.serviceOption(ComputerActionTelemetrySink);
  const random = yield* SecureRandom.SecureRandom;
  const receipts = new Map<string, Receipt>();
  // Agents work in different apps at the same time; two in one app would undo each other's view.
  const appLocks = new Map<string, Semaphore.Semaphore>();
  /** Apps batches are acting on now, by process. */
  const working = new Map<number, number>();
  const everything = yield* Semaphore.make(MAX_PARALLEL_APPS);
  /** Runs `work` alone in its app, and alone on the Mac when it takes the pointer or the front. */
  const exclusively = <A, E, R>(app: string, takesFront: boolean, work: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      let lock = appLocks.get(app);
      if (!lock) appLocks.set(app, (lock = Semaphore.makeUnsafe(1)));
      return lock.withPermits(1)(everything.withPermits(takesFront ? MAX_PARALLEL_APPS : 1)(work));
    });
  const emitTelemetry = (event: ComputerTelemetryEvent) => {
    if (Option.isNone(telemetrySink)) return;
    try {
      telemetrySink.value.emit(event);
    } catch {
      // Telemetry is strictly fire-and-forget and must never fail or slow down actions.
    }
  };
  const fail = (code: ComputerUseError["code"]) => new ComputerUseError({ code });
  const execute = (request: WorkerRequest) =>
    driver.execute(request).pipe(
      Effect.tap((result) =>
        Effect.map(SentBack, (sentBack) => {
          if (result.sentBack) sentBack.happened = true;
        }),
      ),
      Effect.filterOrFail(
        (result): result is Extract<WorkerResponse, { readonly ok: true }> => result.ok,
        // orFailWith sees the whole union, so the failure fields are read with `in`.
        (result) =>
          new ComputerUseError({
            code: "code" in result ? result.code : "failed",
            ...("detail" in result && result.detail ? { detail: result.detail } : {}),
            ...("available" in result && result.available ? { available: result.available } : {}),
          }),
      ),
    );

  const statusWith: ComputerUse["Service"]["statusWith"] = Effect.fn("ComputerUse.status")(
    function* (options?: { readonly includeWindows?: boolean | undefined }) {
      const current = yield* settings.getSettings.pipe(
        Effect.mapError((cause) => new ComputerUseError({ code: "disabled", cause })),
      );
      const wantWindows = options?.includeWindows === true && current.enableAgentComputerAccess;
      // Off macOS, or when the helper cannot start, the permission fields are left out.
      const reply = yield* execute(
        wantWindows ? { kind: "permissions", includeWindows: true } : { kind: "permissions" },
      ).pipe(Effect.orElseSucceed(() => undefined));
      const granted = reply?.permissions;
      const windows =
        wantWindows && reply?.windows
          ? current.computerUseAllowAllApps
            ? reply.windows
            : reply.windows.filter((win) => current.computerUseAllowedApps.includes(win.app))
          : undefined;
      return {
        enabled: current.enableAgentComputerAccess,
        allowAllApps: current.computerUseAllowAllApps,
        allowedApps: current.computerUseAllowedApps,
        screenCaptureEnabled: current.enableComputerScreenCapture,
        ...(granted
          ? {
              accessibilityPermission: granted.accessibility,
              screenRecordingPermission: granted.screenRecording,
            }
          : {}),
        ...(windows !== undefined ? { windows } : {}),
      };
    },
  );
  const status = statusWith();

  /**
   * Checks the live settings. Native work runs for seconds to minutes, so it
   * must not hold the settings write lock: that would also hold back the user
   * turning computer use off. Batches check again whenever async work or glides ran.
   */
  const check = (app: string, includeImage: boolean) =>
    settings.getSettings.pipe(
      Effect.mapError((cause) => new ComputerUseError({ code: "disabled", cause })),
      Effect.flatMap((current) => {
        if (!current.enableAgentComputerAccess) {
          receipts.clear();
          return Effect.fail(fail("disabled"));
        }
        if (!current.computerUseAllowAllApps && !current.computerUseAllowedApps.includes(app))
          return Effect.fail(fail("app_denied"));
        if (includeImage && !current.enableComputerScreenCapture)
          return Effect.fail(fail("capture_denied"));
        return Effect.succeed(current);
      }),
    );
  const authorized = <A>(
    app: string,
    includeImage: boolean,
    work: Effect.Effect<A, ComputerUseError>,
  ) => check(app, includeImage).pipe(Effect.andThen(work));
  /** Stops work that takes seconds once the user turns off what it needs. */
  const whileAllowed = <A>(
    app: string,
    capture: boolean,
    work: Effect.Effect<A, ComputerUseError>,
  ) =>
    Effect.raceFirst(work, check(app, capture).pipe(Effect.delay(ACCESS_POLL_MS), Effect.forever));
  /** Marks an operation's result when the worker sent the app back while it ran. */
  const reportingSentBack = <A extends object, E>(work: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      const sentBack = { happened: false };
      return work.pipe(
        Effect.provideService(SentBack, sentBack),
        Effect.map((value): A & { readonly sentBack?: true } =>
          sentBack.happened ? { ...value, sentBack: true } : value,
        ),
      );
    });

  const imageFields = (input?: ImageCaptureInput) => ({
    ...(input?.imageFormat !== undefined ? { imageFormat: input.imageFormat } : {}),
    ...(input?.imageQuality !== undefined ? { imageQuality: input.imageQuality } : {}),
    ...(input?.maxImageSide !== undefined ? { maxImageSide: input.maxImageSide } : {}),
  });

  /** Drops what came from the window's pixels. */
  const withoutPixels = ({
    image: _image,
    autoImage: _auto,
    ...rest
  }: NativeSnapshot): NativeSnapshot => ({
    ...rest,
    elements: rest.elements.filter((element) => element.role !== SEEN_TEXT),
  });

  /**
   * Takes a snapshot and issues its receipt. Callers hold the app's lock and
   * authorization. The snapshot keeps the refs of the caller's previous one of
   * the same app, and a text-only snapshot keeps its capture, whose window the
   * worker checks before using its pixels.
   */
  const observe = Effect.fn("ComputerUse.observe")(function* (
    caller: string,
    app: string,
    options: SnapshotOptions,
    extra: {
      readonly image?:
        | (ImageCaptureInput & { readonly includeImage?: boolean | undefined })
        | undefined;
      readonly previous?: Receipt | undefined;
      /** Waits for the app to react, when a batch just acted on it. */
      readonly settle?: Extract<WorkerRequest, { kind: "snapshot" }>["settle"] | undefined;
      /** The batch worked by pixels, so the agent needs to see them again. */
      readonly pointing?: boolean | undefined;
      readonly seenText?: boolean | undefined;
    } = {},
  ) {
    const includeImage = extra.image?.includeImage;
    let { previous } = extra;
    const { enableComputerScreenCapture: mayCapture } = yield* check(app, includeImage === true);
    const mine = (receipt: Receipt) => receipt.caller === caller && receipt.snapshot.app === app;
    for (const receipt of receipts.values()) if (mine(receipt)) previous ??= receipt;
    // A failed refresh must not leave an older observation of this app usable.
    // The caller's snapshots of other apps keep their refs and captures.
    for (const [id, receipt] of receipts)
      if (mine(receipt)) receipts.set(id, { ...receipt, stale: true });
    const result = yield* execute({
      kind: "snapshot",
      app,
      ...(extra.previous ? { pid: extra.previous.snapshot.pid } : {}),
      includeImage: includeImage === true,
      ...imageFields(extra.image),
      ...(mayCapture && extra.seenText !== false ? { seenText: true } : {}),
      ...(mayCapture && extra.pointing && includeImage === undefined ? { pointing: true } : {}),
      ...(mayCapture && extra.image && includeImage === undefined ? { autoImage: true } : {}),
      ...(extra.settle ? { settle: extra.settle } : {}),
      options,
    });
    // Access or captures may have been turned off while the worker read the app.
    const now = yield* check(app, includeImage === true);
    if (!result.snapshot) return yield* fail("failed");
    const seen = now.enableComputerScreenCapture ? result.snapshot : withoutPixels(result.snapshot);
    const { elements, nextRef } = carryRefs(
      previous?.snapshot.pid === seen.pid ? previous.snapshot.elements : [],
      seen.elements,
      previous?.nextRef ?? 1,
    );
    const at = yield* Clock.currentTimeMillis;
    for (const [id, receipt] of receipts)
      if (at - receipt.at > RECEIPT_TTL_MS || mine(receipt)) receipts.delete(id);
    const oldest = receipts.keys().next().value;
    if (receipts.size >= 32 && oldest !== undefined) receipts.delete(oldest);
    const snapshotId = yield* random.uuidV4();
    // Images live only in the tool response, never in the receipt cache.
    const { image, ...remembered } = seen;
    const capture = image
      ? { window: image.window, width: image.width, height: image.height }
      : previous?.capture;
    receipts.set(snapshotId, {
      at,
      caller,
      snapshot: { ...remembered, elements },
      options,
      capture,
      nextRef,
    });
    return { ...seen, elements, snapshotId };
  });

  const snapshot: ComputerUse["Service"]["snapshot"] = Effect.fn("ComputerUse.snapshot")(function* (
    caller: string,
    input: SnapshotInput,
  ) {
    return yield* exclusively(
      input.app,
      false,
      authorized(
        input.app,
        input.includeImage === true,
        Effect.gen(function* () {
          let root: ElementTarget | undefined;
          if (input.root !== undefined) {
            const now = yield* Clock.currentTimeMillis;
            let latest: Receipt | undefined;
            for (const receipt of receipts.values()) {
              if (
                !receipt.stale &&
                receipt.caller === caller &&
                receipt.snapshot.app === input.app &&
                now - receipt.at <= RECEIPT_TTL_MS
              ) {
                latest = receipt;
              }
            }
            if (!latest) return yield* fail("snapshot_expired");
            root = latest.snapshot.elements.find((element) => element.ref === input.root);
            if (!root) return yield* fail("invalid_ref");
          }
          const observation = yield* observe(
            caller,
            input.app,
            {
              ...(input.query?.trim() ? { query: input.query.trim() } : {}),
              ...(input.roles?.length ? { roles: input.roles } : {}),
              ...(root ? { root } : {}),
              offset: input.offset ?? 0,
              limit: input.limit ?? DEFAULT_LIMIT,
              includeOffscreen: input.includeOffscreen ?? false,
            },
            { image: input },
          );
          yield* cursor.look(caller, observation);
          return observation;
        }).pipe(reportingSentBack),
      ),
    );
  });

  /** Runs one step, giving its target time to appear or become enabled. */
  const runStep = Effect.fn("ComputerUse.runStep")(function* (
    app: string,
    pid: number,
    { shown: _shown, ...step }: PlannedStep,
    timeoutMs: number,
  ) {
    const agentPids = [...working.keys()].filter((other) => other !== pid);
    const request = {
      kind: "action" as const,
      app,
      pid,
      ...step,
      ...(agentPids.length ? { agentPids } : {}),
    };
    // Recognized text is found again by capturing the window.
    const captures = step.target?.role === SEEN_TEXT || step.drop?.role === SEEN_TEXT;
    const run = (waitMs?: number) =>
      whileAllowed(app, captures, execute(waitMs === undefined ? request : { ...request, waitMs }));
    if (!step.target && !step.targetQuery) return yield* run();
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
    while (true) {
      const left = deadline - (yield* Clock.currentTimeMillis);
      const tried = yield* Effect.result(run(Math.max(0, Math.min(TARGET_WAIT_MS, left))));
      if (Result.isSuccess(tried)) return tried.success;
      const reason = tried.failure.detail?.reason;
      const mayCome =
        reason === "target_disabled" ||
        (reason === "target_missing" && step.targetQuery !== undefined && !step.target?.record);
      if (!mayCome || (yield* Clock.currentTimeMillis) + TARGET_RETRY_MS >= deadline)
        return yield* tried.failure;
      yield* Effect.sleep(TARGET_RETRY_MS);
      // Turning computer use off stops a step that is still waiting.
      yield* check(app, false);
    }
  });

  const act: ComputerUse["Service"]["act"] = Effect.fn("ComputerUse.act")(function* (
    caller: string,
    input: ActInput,
  ) {
    const { snapshotId } = input;
    const wantedApp = snapshotId === undefined ? input.app : receipts.get(snapshotId)?.snapshot.app;
    if (wantedApp === undefined)
      return yield* fail(snapshotId === undefined ? "invalid_input" : "snapshot_expired");
    if (input.steps.length === 0 || input.steps.length > MAX_BATCH_STEPS)
      return yield* fail("invalid_input");
    if (snapshotId === undefined && input.steps.some(needsSnapshot))
      return yield* new ComputerUseError({
        code: "snapshot_expired",
        explanation:
          "Nothing ran. A ref or x, y belongs to a snapshot: pass its snapshotId, or target by {name, role}.",
      });
    return yield* exclusively(
      wantedApp,
      input.steps.some((step) => step.foreground === true),
      Effect.gen(function* () {
        const fresh =
          snapshotId ??
          (yield* authorized(
            wantedApp,
            false,
            observe(
              caller,
              wantedApp,
              { offset: 0, limit: DEFAULT_LIMIT, includeOffscreen: false },
              // Only a name can mean drawn text; keys and menus need no reading of pixels.
              { seenText: input.steps.some((step) => (step.name ?? step.target) !== undefined) },
            ),
          )).snapshotId;
        const receipt = receipts.get(fresh);
        const now = yield* Clock.currentTimeMillis;
        if (
          !receipt ||
          receipt.stale ||
          receipt.caller !== caller ||
          now - receipt.at > RECEIPT_TTL_MS
        )
          return yield* fail("snapshot_expired");
        // Every step is checked against the snapshot before any of them runs.
        const { elements } = receipt.snapshot;
        const steps: PlannedStep[] = [];
        for (let idx = 0; idx < input.steps.length; idx++) {
          const planned = planStep(
            elements,
            receipt.capture,
            input.steps[idx]!,
            idx,
            snapshotId !== undefined,
          );
          if (typeof planned === "string") {
            const explanation = explainRejection(
              input.steps[idx]!,
              idx,
              planned,
              elements,
              receipt.capture,
            );
            return yield* new ComputerUseError({
              code: planned,
              ...(explanation ? { explanation } : {}),
            });
          }
          steps.push(planned);
        }
        const { app, pid } = receipt.snapshot;
        // Clicking "Delete" and then "Delete" means the one in the sheet the first opens. Digits and
        // signs are keys someone clicks twice.
        for (const [idx, { action, name }] of input.steps.entries()) {
          const earlier = input.steps[idx - 1];
          if (action !== "click" || earlier?.action !== "click" || !name) continue;
          const clicked = earlier.name ?? steps[idx - 1]!.target?.name ?? null;
          if (/\p{L}{2}/u.test(name) && sameName(clicked, name))
            steps[idx] = { ...steps[idx]!, again: true };
        }
        // What the closing snapshot is compared with, unless the batch itself ends by waiting or its
        // only step starts from the view just read.
        const last = steps.findLastIndex(
          ({ action }) => action.kind !== "move" && action.kind !== "move_at",
        );
        if (
          input.snapshot !== "none" &&
          last >= 0 &&
          (snapshotId !== undefined || steps.length > 1) &&
          !["wait", "wait_for"].includes(steps[last]!.action.kind)
        )
          steps[last] = { ...steps[last]!, markBefore: { ...receipt.options, offset: 0 } };
        // The cursor shows a user where the agent works. Steps wait for it only when the caller
        // asked for a mode, as recordings do.
        const cursorMode: ComputerCursorMode = input.cursorMode ?? "natural";
        const waitForCursor = input.cursorMode !== undefined;
        const defaultWindowBounds: TelemetryRect | undefined =
          receipt.capture?.window.bounds ??
          receipt.snapshot.elements.find((e) => e.role === "window" && e.bounds !== null)?.bounds ??
          undefined;
        const atWork = <A, E, R>(work: Effect.Effect<A, E, R>) =>
          Effect.acquireUseRelease(
            Effect.sync(() => working.set(pid, (working.get(pid) ?? 0) + 1)),
            () => work,
            () =>
              Effect.sync(() => {
                const left = working.get(pid)! - 1;
                if (left) working.set(pid, left);
                else working.delete(pid);
              }),
          );
        return yield* authorized(
          app,
          input.includeImage ?? false,
          atWork(
            driver.withSession(
              Effect.gen(function* () {
                // A failed/uncertain write is never replayed. An action invalidates every
                // thread's observations of this app; snapshots of other apps stay usable,
                // since steps re-find their element and stop on change.
                for (const [id, held] of receipts)
                  if (
                    held.snapshot.pid === pid ||
                    (held.caller === caller && held.snapshot.app === app)
                  )
                    receipts.set(id, { ...held, stale: true });
                const completed: ActResult["completed"][number][] = [];
                const notes: string[] = [];
                let postedHover = false;
                /** A step acted since the batch last waited for the app. */
                let acted = false;
                let error: ComputerUseError | undefined;
                // Settings were just verified by `authorized(...)` before entering the batch;
                // only re-check after async sleeps/glides or native work.
                let settingsVerified = true;
                let latestWindowBounds = defaultWindowBounds;
                for (const [index, step] of steps.entries()) {
                  if (!settingsVerified) {
                    // Turning computer use off, or removing the app, stops the rest of a batch.
                    const allowed = yield* Effect.result(check(app, false));
                    if (Result.isFailure(allowed)) {
                      error = allowed.failure;
                      break;
                    }
                    settingsVerified = true;
                  }
                  const { action } = step;
                  const target = step.target ?? step.shown?.target;
                  if (step.target?.role === SEEN_TEXT || step.drop?.role === SEEN_TEXT) {
                    // Recognized text is found again by capturing the window.
                    const allowed = yield* Effect.result(check(app, true));
                    if (Result.isFailure(allowed)) {
                      error = allowed.failure;
                      break;
                    }
                  }
                  if (action.kind === "wait") {
                    const waited = yield* Effect.result(
                      whileAllowed(app, false, Effect.sleep(action.ms)).pipe(
                        Effect.andThen(check(app, false)),
                      ),
                    );
                    if (Result.isFailure(waited)) {
                      error = waited.failure;
                      break;
                    }
                    acted = false;
                    completed.push("wait");
                    continue;
                  }
                  const windowBounds = step.screen?.window.bounds ?? latestWindowBounds;
                  const label = target?.name ?? step.targetQuery?.name ?? undefined;
                  const from = target ?? step.screen?.from ?? step.screen?.to;
                  if (from) {
                    const moved = yield* cursor.point(caller, action, from, {
                      mode: cursorMode,
                      wait: waitForCursor,
                    });
                    if (moved) {
                      emitTelemetry({
                        kind: "move",
                        timestampMs: yield* Clock.currentTimeMillis,
                        app,
                        pid,
                        screenPoint: moved.point,
                        ...(windowBounds ? { windowBounds } : {}),
                        ...(target?.bounds ? { targetRect: target.bounds } : {}),
                        ...(label ? { label } : {}),
                        durationMs: moved.durationMs,
                      });
                    }
                    if (moved?.waited) {
                      // Access can be turned off while the cursor glides or yields to telemetry.
                      const still = yield* Effect.result(check(app, false));
                      if (Result.isFailure(still)) {
                        error = still.failure;
                        break;
                      }
                    }
                  }
                  // For drag steps, start gliding the overlay cursor from `from` -> `to`
                  // concurrently with the native drag so recordings stay in smooth lockstep.
                  const dropped =
                    step.drop ??
                    step.shown?.drop ??
                    (action.kind === "drag" ? step.screen?.to : undefined);
                  const fromPt = pointOf(from);
                  const toPt = pointOf(dropped);
                  const dragEstMs =
                    action.kind === "drag" && fromPt && toPt
                      ? estimateDragDurationMs(fromPt, toPt, cursorMode)
                      : 0;
                  if (action.kind === "drag" && dropped) {
                    yield* cursor.point(caller, { kind: "move" }, dropped, {
                      wait: false,
                      mode: cursorMode,
                      durationMs: dragEstMs,
                    });
                  }
                  const stepStartedAt = yield* Clock.currentTimeMillis;
                  // Each step re-finds its element, so a step that changes the
                  // app cannot redirect a later step to a different element.
                  const timeoutMs = input.steps[index]!.timeoutMs ?? TARGET_TIMEOUT_MS;
                  const outcome = yield* Effect.result(runStep(app, pid, step, timeoutMs));
                  settingsVerified = false;
                  const stepFinishedAt = yield* Clock.currentTimeMillis;
                  if (Result.isFailure(outcome)) {
                    if (action.kind === "wait_for") {
                      emitTelemetry({
                        kind: "wait_for",
                        timestampMs: stepFinishedAt,
                        app,
                        pid,
                        ...(action.name !== undefined ? { name: action.name } : {}),
                        ...(action.role !== undefined ? { role: action.role } : {}),
                        ...(action.text !== undefined ? { text: action.text } : {}),
                        ...(action.disappear ? { disappear: true } : {}),
                        timeoutMs: action.timeoutMs,
                        elapsedMs: Math.max(0, stepFinishedAt - stepStartedAt),
                        matched: false,
                      });
                    }
                    error = outcome.failure;
                    break;
                  }
                  const resolvedBounds =
                    outcome.success.targetBounds ?? target?.bounds ?? undefined;
                  // A control found only now still gets its cursor.
                  if (!from && step.targetQuery && resolvedBounds)
                    yield* cursor.point(caller, action, centerOf(resolvedBounds), {
                      mode: cursorMode,
                      wait: false,
                    });
                  acted =
                    action.kind !== "wait_for" &&
                    (acted || (action.kind !== "move" && action.kind !== "move_at"));
                  const resolvedPoint =
                    fromPt ?? (resolvedBounds ? centerOf(resolvedBounds) : undefined);
                  switch (action.kind) {
                    case "click":
                    case "click_at":
                    case "press":
                      if (resolvedPoint) {
                        emitTelemetry({
                          kind: "click",
                          timestampMs: stepFinishedAt,
                          app,
                          pid,
                          screenPoint: resolvedPoint,
                          ...(windowBounds ? { windowBounds } : {}),
                          ...(resolvedBounds ? { targetRect: resolvedBounds } : {}),
                          button: action.kind === "press" ? "left" : action.button,
                          clickCount: action.kind === "press" ? 1 : action.count,
                          ...(label ? { label } : {}),
                        });
                      }
                      break;
                    case "drag":
                      if (fromPt && toPt) {
                        emitTelemetry({
                          kind: "drag",
                          timestampMs: stepFinishedAt,
                          app,
                          pid,
                          from: fromPt,
                          to: toPt,
                          durationMs: Math.max(dragEstMs, stepFinishedAt - stepStartedAt),
                          ...(windowBounds ? { windowBounds } : {}),
                          ...(label ? { label } : {}),
                        });
                      }
                      break;
                    case "key": {
                      const parsed = splitKeySpec(action.key);
                      emitTelemetry({
                        kind: "key",
                        timestampMs: stepFinishedAt,
                        app,
                        pid,
                        key: parsed.key,
                        modifiers: parsed.modifiers,
                        ...(action.repeat !== undefined ? { repeat: action.repeat } : {}),
                      });
                      break;
                    }
                    case "type":
                      emitTelemetry({
                        kind: "type",
                        timestampMs: stepFinishedAt,
                        app,
                        pid,
                        text: action.text,
                        ...(action.typingDelayMs !== undefined
                          ? { typingDelayMs: action.typingDelayMs }
                          : {}),
                        ...(label ? { label } : {}),
                      });
                      break;
                    case "scroll":
                    case "scroll_at":
                      emitTelemetry({
                        kind: "scroll",
                        timestampMs: stepFinishedAt,
                        app,
                        pid,
                        ...(resolvedPoint ? { screenPoint: resolvedPoint } : {}),
                        ...(windowBounds ? { windowBounds } : {}),
                        dx: action.dx,
                        dy: action.dy,
                        ...(action.smooth ? { smooth: true } : {}),
                      });
                      break;
                    case "stage":
                      if (outcome.success.targetBounds) {
                        latestWindowBounds = outcome.success.targetBounds;
                        const { x, y, width, height } = latestWindowBounds;
                        notes.push(
                          `The window is now ${Math.round(width)}x${Math.round(height)} at ${Math.round(x)},${Math.round(y)}.`,
                        );
                      }
                      emitTelemetry({
                        kind: "stage",
                        timestampMs: stepFinishedAt,
                        app,
                        pid,
                        ...(latestWindowBounds ? { windowBounds: latestWindowBounds } : {}),
                        requested: {
                          ...(action.width !== undefined ? { width: action.width } : {}),
                          ...(action.height !== undefined ? { height: action.height } : {}),
                          ...(action.x !== undefined ? { x: action.x } : {}),
                          ...(action.y !== undefined ? { y: action.y } : {}),
                          ...(action.center !== undefined ? { center: action.center } : {}),
                        },
                      });
                      break;
                    case "wait_for":
                      emitTelemetry({
                        kind: "wait_for",
                        timestampMs: stepFinishedAt,
                        app,
                        pid,
                        ...(action.name !== undefined ? { name: action.name } : {}),
                        ...(action.role !== undefined ? { role: action.role } : {}),
                        ...(action.text !== undefined ? { text: action.text } : {}),
                        ...(action.disappear ? { disappear: true } : {}),
                        timeoutMs: action.timeoutMs,
                        elapsedMs: Math.max(0, stepFinishedAt - stepStartedAt),
                        matched: true,
                      });
                      break;
                  }
                  completed.push(outcome.success.via ?? "accessibility");
                  if (
                    (action.kind === "move" || action.kind === "move_at") &&
                    outcome.success.via === "pointer_event"
                  )
                    postedHover = true;
                }
                const includeImage = input.includeImage === true;
                const skipClosingWalk = input.snapshot === "none" && !error;
                const stopped = (view: readonly ElementTarget[]) => {
                  if (!error) return {};
                  const index = completed.length;
                  const message = explainFailure({
                    step: input.steps[index]!,
                    action: steps[index]!.action,
                    target: steps[index]!.target,
                    error,
                    timeoutMs: input.steps[index]!.timeoutMs ?? TARGET_TIMEOUT_MS,
                    elements: view,
                  });
                  return { error: { ...stepFailure(error), ...(message ? { message } : {}) } };
                };
                // Fast path: `snapshot: "none"` skips the expensive closing AX tree walk completely,
                // keeping the caller's receipt reusable. A batch that failed shows what went wrong.
                if (skipClosingWalk) {
                  let closingImage: NativeSnapshot["image"];
                  let snapshotError: StepFailure | undefined;
                  let updatedCapture = receipt.capture;
                  if (includeImage) {
                    const captured = yield* Effect.result(
                      authorized(
                        app,
                        true,
                        Effect.gen(function* () {
                          const res = yield* execute({
                            kind: "snapshot",
                            app,
                            pid,
                            includeImage: true,
                            imageOnly: true,
                            ...imageFields(input),
                            options: { ...receipt.options, offset: 0 },
                          });
                          yield* check(app, true);
                          return res.snapshot?.image;
                        }),
                      ),
                    );
                    if (Result.isSuccess(captured) && captured.success) {
                      closingImage = captured.success;
                      updatedCapture = {
                        window: closingImage.window,
                        width: closingImage.width,
                        height: closingImage.height,
                      };
                    } else if (Result.isFailure(captured)) {
                      snapshotError = stepFailure(captured.failure);
                    }
                  }
                  const refreshedAt = yield* Clock.currentTimeMillis;
                  const { stale: _stale, ...activeReceipt } = receipt;
                  receipts.set(fresh, {
                    ...activeReceipt,
                    at: refreshedAt,
                    capture: updatedCapture,
                  });
                  return {
                    total: steps.length,
                    completed,
                    snapshotId: fresh,
                    ...(closingImage ? { image: closingImage } : {}),
                    ...(postedHover ? { postedHover: true as const } : {}),
                    ...(notes.length ? { notes } : {}),
                    ...(snapshotError ? { snapshotError } : {}),
                  };
                }
                const options = { ...receipt.options, offset: 0 };
                // Changes are shown against a view the agent has seen.
                let sameView = receipt.options.offset === 0 && snapshotId !== undefined;
                const settle =
                  acted && !error
                    ? {
                        // After several steps only the worker's own mark tells the last one's effect.
                        ...(steps.length === 1 &&
                        receipt.options.offset === 0 &&
                        receipt.snapshot.mark
                          ? { before: receipt.snapshot.mark }
                          : {}),
                        patienceMs: SETTLE_PATIENCE_MS,
                      }
                    : undefined;
                const pointing = steps.some(pointsAtPixels);
                const extra = { image: input, previous: receipt, settle, pointing };
                let after = yield* Effect.result(
                  authorized(app, includeImage, observe(caller, app, options, extra)),
                );
                if (
                  Result.isFailure(after) &&
                  after.failure.code === "target_changed" &&
                  options.root
                ) {
                  const { root: _root, ...whole } = options;
                  sameView = false;
                  after = yield* Effect.result(
                    authorized(app, includeImage, observe(caller, app, whole, extra)),
                  );
                }
                return {
                  total: steps.length,
                  completed,
                  ...(postedHover ? { postedHover: true as const } : {}),
                  ...(notes.length ? { notes } : {}),
                  ...stopped(Result.isSuccess(after) ? after.success.elements : []),
                  ...(Result.isSuccess(after)
                    ? {
                        snapshot: after.success,
                        ...(sameView ? { before: receipt.snapshot } : {}),
                        filtered: !!(options.query || options.roles?.length || options.root),
                      }
                    : { snapshotError: stepFailure(after.failure) }),
                };
              }),
            ),
          ),
        );
      }).pipe(reportingSentBack),
    );
  });

  const open: ComputerUse["Service"]["open"] = Effect.fn("ComputerUse.open")(function* (
    caller: string,
    input: { readonly app: string; readonly activate: boolean },
  ) {
    return yield* exclusively(
      input.app,
      input.activate,
      authorized(
        input.app,
        false,
        Effect.gen(function* () {
          yield* execute({ kind: "open", app: input.app, activate: input.activate }).pipe(
            Effect.mapError((error) =>
              error.code === "app_not_running"
                ? new ComputerUseError({ code: error.code, explanation: NOT_OPENED })
                : error,
            ),
          );
          // A launch can take seconds; access may have been turned off meanwhile.
          const observation = yield* authorized(
            input.app,
            false,
            observe(
              caller,
              input.app,
              { offset: 0, limit: DEFAULT_LIMIT, includeOffscreen: false },
              { image: {} },
            ),
          );
          yield* cursor.look(caller, observation);
          return observation;
        }).pipe(reportingSentBack),
      ),
    );
  });
  return ComputerUse.of({ status, statusWith, snapshot, act, open });
});
export const layer = Layer.effect(ComputerUse, make);
