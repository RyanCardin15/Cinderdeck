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
import { carryRefs, listedAction } from "./snapshotTree.ts";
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

type ElementIndex = {
  readonly byRef: ReadonlyMap<number, ElementTarget>;
  readonly byName: ReadonlyMap<string, readonly ElementTarget[]>;
};

type Receipt = {
  readonly at: number;
  readonly caller: string;
  readonly snapshot: NativeSnapshot;
  readonly byRef: ReadonlyMap<number, ElementTarget>;
  readonly byName: ReadonlyMap<string, readonly ElementTarget[]>;
  /** How the snapshot was taken, so an action can return the same view afterwards. */
  readonly options: SnapshotOptions;
  /** The latest window image this caller received for the app, for coordinate steps. */
  readonly capture?: Capture | undefined;
  /** The ref the next new element gets; refs carry over to the caller's next snapshot. */
  readonly nextRef: number;
  /** Invalidated: kept only so the caller's next snapshot never reuses a removed ref. */
  readonly stale?: true;
};

function indexElements(elements: readonly ElementTarget[]): ElementIndex {
  const byRef = new Map<number, ElementTarget>();
  const byName = new Map<string, ElementTarget[]>();
  for (const element of elements) {
    if (!byRef.has(element.ref)) byRef.set(element.ref, element);
    if (element.name !== null) {
      let bucket = byName.get(element.name);
      if (!bucket) {
        bucket = [];
        byName.set(element.name, bucket);
      }
      bucket.push(element);
    }
  }
  return { byRef, byName };
}

const DEFAULT_LIMIT = 250;
// Steps re-find their element and stop on any change, so an older snapshot is
// safe to act on; a long expiry spares agents a snapshot after every reply.
const RECEIPT_TTL_MS = 10 * 60_000;
export const MAX_BATCH_STEPS = 20;

type ImageCaptureInput = {
  readonly imageFormat?: ImageFormat | undefined;
  readonly imageQuality?: number | undefined;
  readonly maxImageSide?: number | undefined;
};

type SnapshotInput = ImageCaptureInput & {
  readonly app: string;
  readonly includeImage: boolean;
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

/** The one snapshot element a step names; undefined when absent or ambiguous. */
export function resolveStepTarget(
  elements: readonly ElementTarget[],
  step: Pick<ComputerStep, "ref" | "name" | "role">,
): ElementTarget | undefined {
  if (step.ref !== undefined) {
    for (const element of elements) if (element.ref === step.ref) return element;
    return undefined;
  }
  if (step.name === undefined) return undefined;
  let match: ElementTarget | undefined;
  for (const element of elements) {
    if (element.name === step.name && (step.role === undefined || element.role === step.role)) {
      if (match !== undefined) return undefined;
      match = element;
    }
  }
  return match;
}

type TargetLookup =
  | { readonly status: "found"; readonly element: ElementTarget }
  | { readonly status: "ambiguous" }
  | { readonly status: "missing" };

function lookupStepTarget(
  elements: readonly ElementTarget[],
  step: Pick<ComputerStep, "ref" | "name" | "role">,
): TargetLookup {
  if (step.ref !== undefined) {
    for (const element of elements)
      if (element.ref === step.ref) return { status: "found", element };
    return { status: "missing" };
  }
  if (step.name === undefined) return { status: "missing" };
  let match: ElementTarget | undefined;
  for (const element of elements) {
    if (element.name === step.name && (step.role === undefined || element.role === step.role)) {
      if (match !== undefined) return { status: "ambiguous" };
      match = element;
    }
  }
  return match ? { status: "found", element: match } : { status: "missing" };
}

function lookupStepTargetIndexed(
  index: ElementIndex,
  step: Pick<ComputerStep, "ref" | "name" | "role">,
): TargetLookup {
  if (step.ref !== undefined) {
    const found = index.byRef.get(step.ref);
    return found ? { status: "found", element: found } : { status: "missing" };
  }
  if (step.name === undefined) return { status: "missing" };
  const bucket = index.byName.get(step.name);
  if (!bucket || bucket.length === 0) return { status: "missing" };
  if (step.role === undefined) {
    return bucket.length === 1 ? { status: "found", element: bucket[0]! } : { status: "ambiguous" };
  }
  let match: ElementTarget | undefined;
  for (const element of bucket) {
    if (element.role === step.role) {
      if (match !== undefined) return { status: "ambiguous" };
      match = element;
    }
  }
  return match ? { status: "found", element: match } : { status: "missing" };
}

type ActionRequest = Extract<WorkerRequest, { kind: "action" }>;
type PlannedStep = Pick<
  ActionRequest,
  "action" | "target" | "targetQuery" | "drop" | "dropQuery" | "screen"
>;

function planStepWith(
  lookup: (step: Pick<ComputerStep, "ref" | "name" | "role">) => TargetLookup,
  capture: Capture | undefined,
  step: ComputerStep,
  stepIndex = 0,
): PlannedStep | ComputerUseError["code"] {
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
    refStep: Pick<ComputerStep, "ref" | "name" | "role">,
  ):
    | { readonly target: ElementTarget | null; readonly query?: DynamicTargetQuery | undefined }
    | "invalid_ref" => {
    if (refStep.ref !== undefined) {
      const found = lookup(refStep);
      return found.status === "found" ? { target: found.element } : "invalid_ref";
    }
    if (refStep.name !== undefined) {
      const found = lookup(refStep);
      if (found.status === "found") return { target: found.element };
      // Ambiguous names on the initial step still fail fast so the agent adds `role` or `ref`.
      if (found.status === "ambiguous" && stepIndex === 0) return "invalid_ref";
      return {
        target: null,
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
  ): PlannedStep => ({
    action,
    target,
    ...(targetQuery ? { targetQuery } : {}),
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
      if ("x" in step.target) {
        to = toScreen(step.target);
        if (!to) return "invalid_point";
      } else {
        const resolvedDrop = resolveOrQuery(step.target);
        if (resolvedDrop === "invalid_ref") return "invalid_ref";
        drop = resolvedDrop.target ?? undefined;
        dropQuery = resolvedDrop.query;
        if (!drop && !dropQuery) return "invalid_ref";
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
      );
    }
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
    // Without a target the text goes to the focused element, like press.
    return plan({
      kind: "type",
      text: step.text,
      replace: step.clear ?? false,
      ...(step.typingDelayMs !== undefined && step.typingDelayMs > 0
        ? { typingDelayMs: step.typingDelayMs }
        : {}),
    });
  }
  if (!hasTarget) return "invalid_ref";
  switch (step.action) {
    case "scroll":
      return !step.deltaX && !step.deltaY
        ? "invalid_input"
        : plan({
            kind: "scroll",
            dx: step.deltaX ?? 0,
            dy: step.deltaY ?? 0,
            ...(step.smooth ? { smooth: true } : {}),
            ...foreground,
          });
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
): PlannedStep | ComputerUseError["code"] {
  return planStepWith((target) => lookupStepTarget(elements, target), capture, step, stepIndex);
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
  readonly snapshotError?: StepFailure;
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
    readonly act: (
      caller: string,
      input: ImageCaptureInput & {
        readonly snapshotId: string;
        readonly steps: readonly ComputerStep[];
        readonly includeImage?: boolean | undefined;
        readonly snapshot?: SnapshotMode | undefined;
        readonly cursorMode?: ComputerCursorMode | undefined;
      },
    ) => Effect.Effect<ActResult, ComputerUseError>;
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
  const mutex = yield* Semaphore.make(1);
  const receipts = new Map<string, Receipt>();
  // Whether the worker sent the app back since the running operation started.
  // The mutex runs one operation at a time.
  let sentBack = false;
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
        Effect.sync(() => {
          if (result.sentBack) sentBack = true;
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
  /** Marks an operation's result when the worker sent the app back while it ran. */
  const reportingSentBack = <A extends object, E>(work: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      sentBack = false;
      return work;
    }).pipe(
      Effect.map((value): A & { readonly sentBack?: true } =>
        sentBack ? { ...value, sentBack: true } : value,
      ),
    );

  const imageFields = (input?: ImageCaptureInput) => ({
    ...(input?.imageFormat !== undefined ? { imageFormat: input.imageFormat } : {}),
    ...(input?.imageQuality !== undefined ? { imageQuality: input.imageQuality } : {}),
    ...(input?.maxImageSide !== undefined ? { maxImageSide: input.maxImageSide } : {}),
  });

  /**
   * Takes a snapshot and issues its receipt. Callers hold the mutex and
   * authorization. The snapshot keeps the refs of the caller's previous one of
   * the same app, and a text-only snapshot keeps its capture, whose window the
   * worker checks before using its pixels.
   */
  const observe = Effect.fn("ComputerUse.observe")(function* (
    caller: string,
    app: string,
    includeImage: boolean,
    options: SnapshotOptions,
    previous?: Receipt,
    imageOpts?: ImageCaptureInput,
  ) {
    const mine = (receipt: Receipt) => receipt.caller === caller && receipt.snapshot.app === app;
    for (const receipt of receipts.values()) if (mine(receipt)) previous ??= receipt;
    // A failed refresh must not leave an older observation of this app usable.
    // The caller's snapshots of other apps keep their refs and captures.
    for (const [id, receipt] of receipts)
      if (mine(receipt)) receipts.set(id, { ...receipt, stale: true });
    const result = yield* execute({
      kind: "snapshot",
      app,
      includeImage,
      ...imageFields(imageOpts),
      options,
    });
    // Access or captures may have been turned off while the worker read the app.
    yield* check(app, includeImage);
    if (!result.snapshot) return yield* fail("failed");
    const { elements, nextRef } = carryRefs(
      previous?.snapshot.pid === result.snapshot.pid ? previous.snapshot.elements : [],
      result.snapshot.elements,
      previous?.nextRef ?? 1,
    );
    const at = yield* Clock.currentTimeMillis;
    for (const [id, receipt] of receipts)
      if (at - receipt.at > RECEIPT_TTL_MS || mine(receipt)) receipts.delete(id);
    const oldest = receipts.keys().next().value;
    if (receipts.size >= 32 && oldest !== undefined) receipts.delete(oldest);
    const snapshotId = yield* random.uuidV4();
    // Images live only in the tool response, never in the receipt cache.
    const { image, ...remembered } = result.snapshot;
    const capture = image
      ? { window: image.window, width: image.width, height: image.height }
      : previous?.capture;
    receipts.set(snapshotId, {
      at,
      caller,
      snapshot: { ...remembered, elements },
      ...indexElements(elements),
      options,
      capture,
      nextRef,
    });
    return { ...result.snapshot, elements, snapshotId };
  });

  const snapshot: ComputerUse["Service"]["snapshot"] = Effect.fn("ComputerUse.snapshot")(function* (
    caller: string,
    input: SnapshotInput,
  ) {
    return yield* mutex.withPermits(1)(
      authorized(
        input.app,
        input.includeImage,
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
            root = latest.byRef.get(input.root);
            if (!root) return yield* fail("invalid_ref");
          }
          const observation = yield* observe(
            caller,
            input.app,
            input.includeImage,
            {
              ...(input.query?.trim() ? { query: input.query.trim() } : {}),
              ...(input.roles?.length ? { roles: input.roles } : {}),
              ...(root ? { root } : {}),
              offset: input.offset ?? 0,
              limit: input.limit ?? DEFAULT_LIMIT,
              includeOffscreen: input.includeOffscreen ?? false,
            },
            undefined,
            input,
          );
          yield* cursor.look(caller, observation);
          return observation;
        }).pipe(reportingSentBack),
      ),
    );
  });

  const act: ComputerUse["Service"]["act"] = Effect.fn("ComputerUse.act")(function* (
    caller: string,
    input: ImageCaptureInput & {
      readonly snapshotId: string;
      readonly steps: readonly ComputerStep[];
      readonly includeImage?: boolean | undefined;
      readonly snapshot?: SnapshotMode | undefined;
      readonly cursorMode?: ComputerCursorMode | undefined;
    },
  ) {
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const receipt = receipts.get(input.snapshotId);
        const now = yield* Clock.currentTimeMillis;
        if (
          !receipt ||
          receipt.stale ||
          receipt.caller !== caller ||
          now - receipt.at > RECEIPT_TTL_MS
        )
          return yield* fail("snapshot_expired");
        if (input.steps.length === 0 || input.steps.length > MAX_BATCH_STEPS)
          return yield* fail("invalid_input");
        // Every step is checked against the snapshot before any of them runs.
        const lookup = (target: Pick<ComputerStep, "ref" | "name" | "role">) =>
          lookupStepTargetIndexed(receipt, target);
        const steps: PlannedStep[] = [];
        for (let idx = 0; idx < input.steps.length; idx++) {
          const planned = planStepWith(lookup, receipt.capture, input.steps[idx]!, idx);
          if (typeof planned === "string") return yield* fail(planned);
          steps.push(planned);
        }
        const { app, pid } = receipt.snapshot;
        const cursorMode: ComputerCursorMode = input.cursorMode ?? "natural";
        const skipClosingWalk = input.snapshot === "none";
        const defaultWindowBounds: TelemetryRect | undefined =
          receipt.capture?.window.bounds ??
          receipt.snapshot.elements.find((e) => e.role === "window" && e.bounds !== null)?.bounds ??
          undefined;
        return yield* authorized(
          app,
          input.includeImage ?? false,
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
              let postedHover = false;
              let error: ComputerUseError | undefined;
              // Settings were just verified by `authorized(...)` before entering the batch;
              // only re-check after async sleeps/glides or native work.
              let settingsVerified = true;
              let latestWindowBounds = defaultWindowBounds;
              for (const step of steps) {
                if (!settingsVerified) {
                  // Turning computer use off, or removing the app, stops the rest of a batch.
                  const allowed = yield* Effect.result(check(app, false));
                  if (Result.isFailure(allowed)) {
                    error = allowed.failure;
                    break;
                  }
                  settingsVerified = true;
                }
                const { action, target } = step;
                if (action.kind === "wait") {
                  yield* Effect.sleep(action.ms);
                  settingsVerified = false;
                  completed.push("wait");
                  continue;
                }
                const windowBounds = step.screen?.window.bounds ?? latestWindowBounds;
                const label = target?.name ?? step.targetQuery?.name ?? undefined;
                const from = target ?? step.screen?.from ?? step.screen?.to;
                if (from) {
                  const moved = yield* cursor.point(caller, action, from, { mode: cursorMode });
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
                const dropped = step.drop ?? (action.kind === "drag" ? step.screen?.to : undefined);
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
                const outcome = yield* Effect.result(
                  execute({
                    kind: "action",
                    app,
                    pid,
                    ...step,
                  }),
                );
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
                const resolvedBounds = outcome.success.targetBounds ?? target?.bounds ?? undefined;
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
              const includeImage = input.includeImage ?? false;
              // Fast path: `snapshot: "none"` skips the expensive closing AX tree walk completely,
              // keeping the caller's receipt reusable when the batch succeeded.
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
                if (!error) {
                  const refreshedAt = yield* Clock.currentTimeMillis;
                  const { stale: _stale, ...activeReceipt } = receipt;
                  receipts.set(input.snapshotId, {
                    ...activeReceipt,
                    at: refreshedAt,
                    capture: updatedCapture,
                  });
                }
                return {
                  total: steps.length,
                  completed,
                  ...(!error ? { snapshotId: input.snapshotId } : {}),
                  ...(closingImage ? { image: closingImage } : {}),
                  ...(postedHover ? { postedHover: true as const } : {}),
                  ...(error ? { error: stepFailure(error) } : {}),
                  ...(snapshotError ? { snapshotError } : {}),
                };
              }
              const options = { ...receipt.options, offset: 0 };
              let sameView = receipt.options.offset === 0;
              let after = yield* Effect.result(
                authorized(
                  app,
                  includeImage,
                  observe(caller, app, includeImage, options, receipt, input),
                ),
              );
              if (
                Result.isFailure(after) &&
                after.failure.code === "target_changed" &&
                options.root
              ) {
                const { root: _root, ...whole } = options;
                sameView = false;
                after = yield* Effect.result(
                  authorized(
                    app,
                    includeImage,
                    observe(caller, app, includeImage, whole, receipt, input),
                  ),
                );
              }
              return {
                total: steps.length,
                completed,
                ...(postedHover ? { postedHover: true as const } : {}),
                ...(error ? { error: stepFailure(error) } : {}),
                ...(Result.isSuccess(after)
                  ? {
                      snapshot: after.success,
                      ...(sameView ? { before: receipt.snapshot } : {}),
                    }
                  : { snapshotError: stepFailure(after.failure) }),
              };
            }),
          ),
        );
      }).pipe(reportingSentBack),
    );
  });

  const open: ComputerUse["Service"]["open"] = Effect.fn("ComputerUse.open")(function* (
    caller: string,
    input: { readonly app: string; readonly activate: boolean },
  ) {
    return yield* mutex.withPermits(1)(
      authorized(
        input.app,
        false,
        Effect.gen(function* () {
          yield* execute({ kind: "open", app: input.app, activate: input.activate });
          // A launch can take seconds; access may have been turned off meanwhile.
          const observation = yield* authorized(
            input.app,
            false,
            observe(caller, input.app, false, {
              offset: 0,
              limit: DEFAULT_LIMIT,
              includeOffscreen: false,
            }),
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
