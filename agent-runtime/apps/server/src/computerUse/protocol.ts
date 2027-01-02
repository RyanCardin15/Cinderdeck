import * as Schema from "effect/Schema";

const BoundedText = Schema.String.check(Schema.isMaxLength(16_384));
/** One request frame to the worker: the longest text, escaped, plus its target. */
export const MAX_REQUEST_BYTES = 262_144;
const ScrollDelta = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: -2000, maximum: 2000 }),
);
const PixelCoordinate = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: 0, maximum: 100_000 }),
);
const StageCoordinate = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: -20_000, maximum: 100_000 }),
);
const WindowDimension = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 10_000 }));
/** A pixel in the latest window capture of the app (includeImage=true). */
const ImagePoint = Schema.Struct({ x: PixelCoordinate, y: PixelCoordinate });
const ElementName = Schema.String.check(Schema.isMaxLength(500));
const ElementRole = Schema.String.check(Schema.isMaxLength(64));
export const DynamicTargetQuery = Schema.Struct({
  name: ElementName,
  role: Schema.optionalKey(ElementRole),
});
export type DynamicTargetQuery = typeof DynamicTargetQuery.Type;
/** An element of the same snapshot, by ref or exact name (plus role when names repeat). */
const ElementRef = Schema.Union([Schema.Struct({ ref: Schema.Int }), DynamicTargetQuery]);
const KeySpec = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const KeyRepeat = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }));
const MenuPath = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
).check(Schema.isMinLength(1), Schema.isMaxLength(6));
const WaitMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5000 }));
export const TypingDelayMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 120 }));
export const WaitForTimeoutMs = Schema.Int.check(
  Schema.isBetween({ minimum: 100, maximum: 10_000 }),
);
export const ImageFormat = Schema.Literals(["png", "jpeg"]);
export type ImageFormat = typeof ImageFormat.Type;
export const ImageQuality = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: 0.1, maximum: 1 }),
);
export const MaxImageSide = Schema.Int.check(Schema.isBetween({ minimum: 320, maximum: 2400 }));
export const SnapshotMode = Schema.Literals(["diff", "full", "none"]);
export type SnapshotMode = typeof SnapshotMode.Type;
/**
 * Pointer steps reach the app in the background by default. `foreground: true`
 * instead moves the user's real pointer when the app is already frontmost and
 * owns the target points, for the rare control that ignores posted input.
 */
const Foreground = { foreground: Schema.optionalKey(Schema.Boolean) };

/**
 * One computer_action step, in the flat shape and field names of preview_act,
 * so agents drive apps and tabs with the same verbs. A step targets an element
 * (ref, or name plus role) or a capture pixel (x, y); planStep checks the
 * fields its action needs and maps it to a worker action.
 */
export const ComputerStep = Schema.Struct({
  action: Schema.Literals([
    "click",
    "hover",
    "type",
    "press",
    "scroll",
    "drag",
    "perform",
    "menu",
    "wait",
    "wait_for",
    "stage",
  ]),
  ref: Schema.optionalKey(Schema.Int),
  name: Schema.optionalKey(ElementName),
  role: Schema.optionalKey(ElementRole),
  x: Schema.optionalKey(StageCoordinate),
  y: Schema.optionalKey(StageCoordinate),
  button: Schema.optionalKey(Schema.Literals(["left", "right"])),
  clickCount: Schema.optionalKey(Schema.Literals([1, 2])),
  text: Schema.optionalKey(BoundedText),
  clear: Schema.optionalKey(Schema.Boolean),
  typingDelayMs: Schema.optionalKey(TypingDelayMs),
  key: Schema.optionalKey(KeySpec),
  modifiers: Schema.optionalKey(Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"]))),
  repeat: Schema.optionalKey(KeyRepeat),
  deltaX: Schema.optionalKey(ScrollDelta),
  deltaY: Schema.optionalKey(ScrollDelta),
  smooth: Schema.optionalKey(Schema.Boolean),
  /** Where a drag drops. */
  target: Schema.optionalKey(Schema.Union([ImagePoint, ElementRef])),
  /** An accessibility action the element lists, such as expand or raise. */
  perform: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  path: Schema.optionalKey(MenuPath),
  ms: Schema.optionalKey(WaitMs),
  disappear: Schema.optionalKey(Schema.Boolean),
  timeoutMs: Schema.optionalKey(WaitForTimeoutMs),
  width: Schema.optionalKey(WindowDimension),
  height: Schema.optionalKey(WindowDimension),
  center: Schema.optionalKey(Schema.Boolean),
  ...Foreground,
});
export type ComputerStep = typeof ComputerStep.Type;

/** What the native worker runs for one planned step. */
export const ComputerAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("press") }),
  Schema.Struct({ kind: Schema.Literal("move"), ...Foreground }),
  Schema.Struct({
    kind: Schema.Literal("click"),
    button: Schema.Literals(["left", "right"]),
    count: Schema.Literals([1, 2]),
    ...Foreground,
  }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    dx: ScrollDelta,
    dy: ScrollDelta,
    smooth: Schema.optionalKey(Schema.Boolean),
    /** Repeats the scroll until this text shows, at most `repeat` times. */
    until: Schema.optionalKey(BoundedText),
    repeat: Schema.optionalKey(KeyRepeat),
    ...Foreground,
  }),
  // A scroll at a pixel of the latest window capture.
  Schema.Struct({
    kind: Schema.Literal("scroll_at"),
    ...ImagePoint.fields,
    dx: ScrollDelta,
    dy: ScrollDelta,
    smooth: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("type"),
    text: BoundedText,
    replace: Schema.Boolean,
    typingDelayMs: Schema.optionalKey(TypingDelayMs),
  }),
  Schema.Struct({
    kind: Schema.Literal("perform"),
    // The raw descriptor of a custom action runs longer than the title agents see.
    action: Schema.String.check(Schema.isMaxLength(1000)),
  }),
  // A key or shortcut such as "Return", "Escape", "Down" or "cmd+shift+t".
  Schema.Struct({
    kind: Schema.Literal("key"),
    key: KeySpec,
    repeat: Schema.optionalKey(KeyRepeat),
  }),
  // A menu bar command by titles, such as ["File", "New Window"].
  Schema.Struct({ kind: Schema.Literal("menu"), path: MenuPath }),
  Schema.Struct({ kind: Schema.Literal("wait"), ms: WaitMs }),
  // Pointer input at a pixel of the latest window capture, for content
  // without usable accessibility controls (canvases, games, custom views).
  Schema.Struct({
    kind: Schema.Literal("click_at"),
    ...ImagePoint.fields,
    button: Schema.Literals(["left", "right"]),
    count: Schema.Literals([1, 2]),
    ...Foreground,
  }),
  Schema.Struct({ kind: Schema.Literal("move_at"), ...ImagePoint.fields, ...Foreground }),
  // Drags from the step's element, or from a capture pixel, to an element or a capture pixel.
  Schema.Struct({
    kind: Schema.Literal("drag"),
    from: Schema.optionalKey(ImagePoint),
    to: Schema.Union([ImagePoint, ElementRef]),
    ...Foreground,
  }),
  // Polls the live accessibility tree until a matching element appears or disappears.
  Schema.Struct({
    kind: Schema.Literal("wait_for"),
    name: Schema.optionalKey(ElementName),
    role: Schema.optionalKey(ElementRole),
    text: Schema.optionalKey(BoundedText),
    disappear: Schema.optionalKey(Schema.Boolean),
    timeoutMs: WaitForTimeoutMs,
  }),
  // Sizes and/or positions the app's primary window cleanly before recording or acting.
  Schema.Struct({
    kind: Schema.Literal("stage"),
    width: Schema.optionalKey(WindowDimension),
    height: Schema.optionalKey(WindowDimension),
    x: Schema.optionalKey(StageCoordinate),
    y: Schema.optionalKey(StageCoordinate),
    center: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type ComputerAction = typeof ComputerAction.Type;

const Bounds = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
export const ListedWindowInfo = Schema.Struct({
  id: Schema.Int,
  app: Schema.String,
  title: Schema.NullOr(Schema.String),
  bounds: Bounds,
});
export type ListedWindowInfo = typeof ListedWindowInfo.Type;
/** The window an image shows, in the screen's logical points. */
const CaptureWindow = Schema.Struct({ id: Schema.Int, bounds: Bounds });
const ScreenPoint = Schema.Struct({ x: Schema.Number, y: Schema.Number });
const ComputerElement = Schema.Struct({
  ref: Schema.Int,
  role: Schema.String,
  name: Schema.NullOr(Schema.String),
  value: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  editable: Schema.Boolean,
  actions: Schema.Array(Schema.String),
  bounds: Schema.NullOr(Bounds),
  description: Schema.NullOr(Schema.String),
  /** Notable states: focused, selected, checked, mixed, expanded, collapsed, offscreen. */
  states: Schema.Array(Schema.String),
  /** Nesting among returned elements; anonymous containers are not counted. */
  depth: Schema.Int,
  /** Names of the nearest named ancestors, outermost first, for query results. */
  context: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ElementTarget = Schema.Struct({
  ...ComputerElement.fields,
  path: Schema.Array(Schema.Int),
  stableId: Schema.NullOr(Schema.String),
  /** The window server's number of the app window it is in. */
  windowId: Schema.optionalKey(Schema.Int),
  /**
   * For a control with lookalikes: text shown by the row or group it belongs to, whose path is the
   * first `depth` steps of its own. `key` is the one that no lookalike's record shows.
   */
  record: Schema.optionalKey(
    Schema.Struct({
      depth: Schema.Int,
      text: Schema.Array(Schema.String),
      key: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The whole length of a value too long for one line, and its text when there is room for it. */
  valueLength: Schema.optionalKey(Schema.Int),
  fullValue: Schema.optionalKey(Schema.String),
});
export type ElementTarget = typeof ElementTarget.Type;

const SnapshotOptions = Schema.Struct({
  /** Case-insensitive words that must all appear in an element's name, value or description. */
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  roles: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(64)))),
  /** Walk only this element's subtree. */
  root: Schema.optionalKey(ElementTarget),
  offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000 })),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  includeOffscreen: Schema.Boolean,
});
export type SnapshotOptions = typeof SnapshotOptions.Type;

export const WorkerRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    app: Schema.String,
    /** The process a batch acted on, so its closing snapshot never shows a namesake. */
    pid: Schema.optionalKey(Schema.Int),
    includeImage: Schema.Boolean,
    imageFormat: Schema.optionalKey(ImageFormat),
    imageQuality: Schema.optionalKey(ImageQuality),
    maxImageSide: Schema.optionalKey(MaxImageSide),
    /** Skip AX tree walk and return window image only (used with snapshot: "none" + includeImage). */
    imageOnly: Schema.optionalKey(Schema.Boolean),
    /** Add a window image when accessibility shows too few controls to work with. */
    autoImage: Schema.optionalKey(Schema.Boolean),
    /** Add a window image because the batch worked by what the last one showed. */
    pointing: Schema.optionalKey(Schema.Boolean),
    /** Read text the app draws itself, where accessibility shows nothing. */
    seenText: Schema.optionalKey(Schema.Boolean),
    /** Wait for the app to react to a batch and hold still, comparing with the view before it. */
    settle: Schema.optionalKey(
      Schema.Struct({
        before: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
        patienceMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5_000 })),
      }),
    ),
    options: SnapshotOptions,
  }),
  Schema.Struct({
    kind: Schema.Literal("action"),
    app: Schema.String,
    pid: Schema.Int,
    target: Schema.NullOr(ElementTarget),
    /** Dynamic { name, role? } lookup against the live AX tree for intra-batch targets. */
    targetQuery: Schema.optionalKey(DynamicTargetQuery),
    /** How long to wait for the target to appear or become enabled. */
    waitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }))),
    action: ComputerAction,
    /** The batch's closing view: what it shows right before this step tells whether the app reacted. */
    markBefore: Schema.optionalKey(SnapshotOptions),
    /** The step before clicked a control of the same name, which may open a sheet with its own. */
    again: Schema.optionalKey(Schema.Boolean),
    /** Other apps agents work in now, which coming forward does not make the user's. */
    agentPids: Schema.optionalKey(Schema.Array(Schema.Int)),
    /** Where an element drag drops. */
    drop: Schema.optionalKey(ElementTarget),
    /** Dynamic { name, role? } drop lookup for intra-batch drags. */
    dropQuery: Schema.optionalKey(DynamicTargetQuery),
    /** Capture pixels mapped to screen points: `to` is where click_at, move_at or a drag ends. */
    screen: Schema.optionalKey(
      Schema.Struct({
        window: CaptureWindow,
        from: Schema.optionalKey(ScreenPoint),
        to: Schema.optionalKey(ScreenPoint),
      }),
    ),
  }),
  // One worker captures for all the others; see camera.ts.
  Schema.Struct({
    kind: Schema.Literal("pixels"),
    windowId: Schema.Int,
    image: Schema.optionalKey(
      Schema.Struct({
        format: ImageFormat,
        quality: ImageQuality,
        maxSide: MaxImageSide,
      }),
    ),
    /** Areas to read text in, in the unit square of the window from its top left. */
    text: Schema.optionalKey(Schema.Array(Bounds)),
  }),
  Schema.Struct({ kind: Schema.Literal("open"), app: Schema.String, activate: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("permissions"),
    includeWindows: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type WorkerRequest = typeof WorkerRequest.Type;

const EncodedImage = {
  data: Schema.String,
  mimeType: Schema.Literals(["image/png", "image/jpeg"]),
  width: Schema.Int,
  height: Schema.Int,
};
const NativeSnapshot = Schema.Struct({
  app: Schema.String,
  pid: Schema.Int,
  truncated: Schema.Boolean,
  /** Pass as offset to read the elements after this page. */
  nextOffset: Schema.optionalKey(Schema.Int),
  /** Elements skipped because they lie outside their window or scroll area. */
  offscreen: Schema.Int,
  /** Top-level menu bar titles, for menu actions. */
  menus: Schema.optionalKey(Schema.Array(Schema.String)),
  frontmost: Schema.Boolean,
  /** Equal marks mean two snapshots saw the same view, including what a filter left out. */
  mark: Schema.optionalKey(Schema.String),
  /** After a batch: whether the app reacted, or was still changing when time ran out. */
  settled: Schema.optionalKey(Schema.Literals(["changed", "unchanged", "changing"])),
  /** The image was added because accessibility shows few controls. */
  autoImage: Schema.optionalKey(Schema.Literal(true)),
  elements: Schema.Array(ElementTarget),
  image: Schema.optionalKey(
    Schema.Struct({
      ...EncodedImage,
      /** The captured window, so capture pixels can be mapped back to the screen. */
      window: CaptureWindow,
    }),
  ),
});
export type NativeSnapshot = typeof NativeSnapshot.Type;

export const FailureStage = Schema.Literals([
  "request",
  "load",
  "app_lookup",
  "element_tree",
  "action",
  "capture",
  "worker_start",
  "worker_exit",
  "worker_response",
]);
export type FailureStage = typeof FailureStage.Type;
export const FailureReason = Schema.Literals([
  "type_error",
  "invalid_argument",
  "timeout",
  "native_error",
  "unknown",
  "accessibility_permission",
  "screen_recording_permission",
  "command_failed",
  "target_missing",
  "target_disabled",
  "password_field",
  "not_focused",
  "not_visible",
  "target_ambiguous",
  "scroll_end",
  "scroll_limit",
]);
const FailureDetail = Schema.Struct({
  stage: FailureStage,
  reason: FailureReason,
  /** What a failed helper command printed, on one line without paths. */
  output: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
});

/** How an action was delivered. */
export const Via = Schema.Literals([
  "accessibility",
  "keyboard_event",
  "menu",
  "pointer_event",
  "pointer",
  "launch_services",
  "wait_for",
]);
export const WorkerErrorCode = Schema.Literals([
  "unavailable",
  "permissions",
  "app_not_running",
  "screen_locked",
  "target_changed",
  "unsupported_action",
  "capture_requires_foreground",
  "input_requires_foreground",
  "menu_not_found",
  "menu_item_disabled",
  "failed",
]);

/** Set when the target app came forward on its own and was sent back behind the user's app. */
const SentBack = { sentBack: Schema.optionalKey(Schema.Literal(true)) };
export const WorkerResponse = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    ...SentBack,
    snapshot: Schema.optionalKey(NativeSnapshot),
    permissions: Schema.optionalKey(
      Schema.Struct({ accessibility: Schema.Boolean, screenRecording: Schema.Boolean }),
    ),
    pixels: Schema.optionalKey(
      Schema.Struct({
        image: Schema.optionalKey(Schema.Struct(EncodedImage)),
        lines: Schema.optionalKey(
          Schema.Array(Schema.Struct({ text: Schema.String, box: Bounds })),
        ),
        /** The window server stopped answering this process, so captures take the slower way. */
        stalled: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
    /** Visible on-screen windows, returned when permissions request asks for includeWindows. */
    windows: Schema.optionalKey(Schema.Array(ListedWindowInfo)),
    /** Bounds of dynamically resolved or staged element/window, for telemetry & cursor sync. */
    targetBounds: Schema.optionalKey(Bounds),
    /** How an action was delivered. */
    via: Schema.optionalKey(Via),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    ...SentBack,
    code: WorkerErrorCode,
    detail: Schema.optionalKey(FailureDetail),
    /** Menu titles available where a menu path stopped matching. */
    available: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);
export type WorkerResponse = typeof WorkerResponse.Type;

/** Every capture name of one worker, so the driver can delete what a killed worker left. */
export const captureFilePrefix = (workerPid: number) => `t3-computer-${workerPid}-`;

export class ComputerUseError extends Schema.TaggedError<ComputerUseError>()("ComputerUseError", {
  code: Schema.Literals([
    "disabled",
    "app_denied",
    "capture_denied",
    "snapshot_expired",
    "invalid_ref",
    "invalid_input",
    "unavailable",
    "permissions",
    "app_not_running",
    "screen_locked",
    "target_changed",
    "unsupported_action",
    "capture_requires_foreground",
    "input_requires_foreground",
    "invalid_point",
    "menu_not_found",
    "menu_item_disabled",
    "invalid_key",
    "failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
  detail: Schema.optionalKey(FailureDetail),
  available: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What went wrong in terms of the agent's own request, where that is known. */
  explanation: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    if (this.explanation) return this.explanation;
    switch (this.code) {
      case "disabled":
        return "Computer use is off. Enable it in Settings → Devices → Computer use on the environment you want to control.";
      case "app_denied":
        return "This app is not allowed for computer use. Ask the user to enable Allow all computer apps or add it to Allowed computer apps in Settings → Devices → Computer use.";
      case "capture_denied":
        return "Screen capture is off. Ask the user to enable it in Settings → Devices → Computer use, or request a text-only snapshot.";
      case "snapshot_expired":
        return "Take a fresh computer_snapshot before acting. Snapshots expire after ten minutes or when another agent acts on the same app, and are replaced by the snapshot an action returns.";
      case "invalid_ref":
        return "That ref was not in the snapshot, a name matched no element or several (add role, or use a ref), or this action needs a target. Use the latest snapshot.";
      case "invalid_input":
        return "Invalid computer-use request. Check the tool's parameters.";
      case "permissions":
        if (this.detail?.reason === "screen_recording_permission")
          return "The native accessibility library requires macOS Screen & System Audio Recording permission even for text-only snapshots. Ask the user to grant it to the T3 host on that machine. T3's separate screenshot setting remains off unless enabled.";
        if (this.detail?.reason === "accessibility_permission")
          return "macOS has not granted Accessibility permission to the process running the T3 native helper. Ask the user to grant it to the T3 host on that machine.";
        return "The environment needs operating-system Accessibility or Screen Recording permission. Ask the user to grant it on that machine.";
      case "target_changed":
        return "The app, element or captured window changed. Take a fresh computer_snapshot before acting (with includeImage=true for steps at x, y).";
      case "app_not_running":
        return "No running app has exactly this name. computer_status with includeWindows=true lists the apps that have windows; computer_open launches one by its exact name.";
      case "screen_locked":
        return "This Mac is locked, and macOS hides every app's windows until someone unlocks it. Nothing was done. Ask the user to unlock it, then take a fresh snapshot.";
      case "unsupported_action":
        if (this.detail?.reason === "password_field")
          return "Typing stopped because the focus is in a password field, which computer use never fills. Anything before it was typed. Ask the user to enter the password.";
        if (this.detail?.reason === "not_focused")
          return "This element did not take the keyboard focus, so nothing was typed. Click it, then type or press without a target.";
        return "This element does not support that accessibility action. Use an action listed in a fresh snapshot.";
      case "capture_requires_foreground":
        return "The app has no visible window to capture. Open or unminimize one, or use includeImage=false.";
      case "input_requires_foreground":
        if (this.detail?.reason === "not_visible")
          return "No part of this element shows in its window, so nothing was clicked. Scroll it into view first, for example with a scroll step on its list and the text to reach.";
        return "This step needs the user's real pointer (foreground: true), and the target was not reachable: the app is not frontmost, has no window there, or another window covers the target. Prefer an accessibility step (click on an element listing press, type, press, menu, perform) or the same pointer step without foreground; those run in the background. Otherwise ask the user to bring the app forward, then take a fresh snapshot.";
      case "invalid_point":
        return "A step's x, y and a drag target's x, y are pixels of the app's latest window image and must lie inside it. Take computer_snapshot with includeImage=true and read coordinates from that image.";
      case "menu_not_found":
        return `No enabled menu item matched that path.${this.available?.length ? ` Available here: ${this.available.join(", ")}.` : ""} An app in the background can leave out items that act on its window.`;
      case "menu_item_disabled":
        return "That menu item is there but disabled right now. Some apps enable an item only while they are in front, as Finder does for New Folder; if the user is away or asks for it, use computer_open with activate=true and retry. Otherwise use another control for the same thing.";
      case "invalid_key":
        return "Unknown key. Use names like Return, Tab, Escape, Space, Delete, Up, Down, Left, Right, Home, End, PageUp, PageDown, F1-F12, or a character, optionally with cmd+, shift+, option+ or ctrl+ (for example cmd+shift+t). Use type for text.";
      case "unavailable":
        return "Native computer use is currently supported on macOS environments only.";
      default:
        return `Computer use did not complete${this.detail ? ` (${this.detail.stage}: ${this.detail.reason}${this.detail.output ? `: ${this.detail.output}` : ""})` : ""}. An action may already have happened; inspect a fresh snapshot before trying again.`;
    }
  }
}
