// oxlint-disable effecttsgo/node-builtin-import -- This isolated CLI worker runs before an Effect runtime exists.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { type AxApp, type AxNode, AxActionError } from "./axTree.ts";
import { type FocusGuard, focusGuardFor, makeFocusGuard, OPEN_SETTLE_MS } from "./focusGuard.ts";
import { isShortcut, menuModifierMask, modifierKeyCode, parseKeyChord, textKey } from "./keys.ts";
import {
  loadMacNative,
  type MacNative,
  type MenuItem,
  type PointerWindow,
  type WindowImageFormat,
} from "./macNative.ts";
import {
  clickTransitions,
  dragTransitions,
  type Transition,
  wheelDeltas,
} from "./pointerEvents.ts";
import { pointerTarget, sameWindowBounds } from "./pointerTarget.ts";
import type {
  ComputerAction,
  DynamicTargetQuery,
  ElementTarget,
  FailureStage,
  NativeSnapshot,
  SnapshotOptions,
  WorkerRequest,
  WorkerResponse,
} from "./protocol.ts";
import {
  childClip,
  floats,
  intersect,
  isAnonymousContainer,
  isOffscreen,
  listedAction,
  matchesQuery,
  onlyControl,
  queryTerms,
  recordSeeker,
  recordText,
  sameName,
  SEEN_TEXT,
  SHOWN_VALUE,
  elementMarks,
  hashMarks,
  movingElements,
  viewMark,
  withRecords,
} from "./snapshotTree.ts";
import { type Camera, makeCamera, type OwnCamera, type PixelRequest } from "./camera.ts";
import { blindRegions, sameSeenText } from "./visionText.ts";

// Loaded only in a short-lived child. Native accessibility can block or crash;
// it must never load inside the server or Electron's main process.
// Zero Effect/Schema runtime imports keep worker cold-start fast.
const MAX_REQUEST_BYTES = 262_144;
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
type Xa11y = typeof import("@crowecawcaw/xa11y");
// A single-executable server resolves packages on disk only through `require`.
const requireNative = NodeModule.createRequire(import.meta.url);
type App = AxApp;
type Element = AxNode;
type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isIntBetween = (v: unknown, min: number, max: number): v is number =>
  isInt(v) && v >= min && v <= max;
const isNumBetween = (v: unknown, min: number, max: number): v is number =>
  isFiniteNum(v) && v >= min && v <= max;
const isStrLen = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" && v.length >= min && v.length <= max;
const isStrArray = (v: unknown, maxLen?: number): v is string[] => {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    if (typeof item !== "string" || (maxLen !== undefined && item.length > maxLen)) return false;
  }
  return true;
};
const isIntArray = (v: unknown): v is number[] => {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) if (!isInt(v[i])) return false;
  return true;
};
const isBoundsObj = (v: unknown): v is Rect =>
  isRecord(v) &&
  isFiniteNum(v.x) &&
  isFiniteNum(v.y) &&
  isFiniteNum(v.width) &&
  isFiniteNum(v.height);
const isImagePoint = (v: unknown): boolean =>
  isRecord(v) && isNumBetween(v.x, 0, 100_000) && isNumBetween(v.y, 0, 100_000);
const isScreenPoint = (v: unknown): boolean => isRecord(v) && isFiniteNum(v.x) && isFiniteNum(v.y);
const isDynamicQuery = (v: unknown): v is DynamicTargetQuery =>
  isRecord(v) &&
  isStrLen(v.name, 0, 500) &&
  (!("role" in v) || v.role === undefined || isStrLen(v.role, 0, 64));
const isElementRef = (v: unknown): boolean => isRecord(v) && (isInt(v.ref) || isDynamicQuery(v));
const isElementTargetObj = (v: unknown): v is ElementTarget => {
  if (!isRecord(v)) return false;
  if (
    !isInt(v.ref) ||
    typeof v.role !== "string" ||
    (v.name !== null && typeof v.name !== "string") ||
    (v.value !== null && typeof v.value !== "string") ||
    typeof v.enabled !== "boolean" ||
    typeof v.editable !== "boolean" ||
    !isStrArray(v.actions) ||
    (v.bounds !== null && !isBoundsObj(v.bounds)) ||
    (v.description !== null && typeof v.description !== "string") ||
    !isStrArray(v.states) ||
    !isInt(v.depth) ||
    !isIntArray(v.path) ||
    (v.stableId !== null && typeof v.stableId !== "string")
  ) {
    return false;
  }
  if ("context" in v && v.context !== undefined && !isStrArray(v.context)) return false;
  if (v.windowId !== undefined && !isInt(v.windowId)) return false;
  if (
    v.record !== undefined &&
    !(
      isRecord(v.record) &&
      isInt(v.record.depth) &&
      isStrArray(v.record.text) &&
      (v.record.key === undefined || typeof v.record.key === "string")
    )
  )
    return false;
  return true;
};
const isOptionalBool = (obj: Record<string, unknown>, key: string): boolean =>
  !(key in obj) || obj[key] === undefined || typeof obj[key] === "boolean";

function isComputerActionObj(v: unknown): v is ComputerAction {
  if (!isRecord(v) || typeof v.kind !== "string") return false;
  switch (v.kind) {
    case "press":
      return true;
    case "move":
      return isOptionalBool(v, "foreground");
    case "click":
      return (
        (v.button === "left" || v.button === "right") &&
        (v.count === 1 || v.count === 2) &&
        isOptionalBool(v, "foreground")
      );
    case "scroll":
      return (
        isNumBetween(v.dx, -2000, 2000) &&
        isNumBetween(v.dy, -2000, 2000) &&
        isOptionalBool(v, "smooth") &&
        (v.until === undefined || isStrLen(v.until, 0, 16_384)) &&
        (v.repeat === undefined || isIntBetween(v.repeat, 1, 50)) &&
        isOptionalBool(v, "foreground")
      );
    case "scroll_at":
      return (
        isImagePoint(v) &&
        isNumBetween(v.dx, -2000, 2000) &&
        isNumBetween(v.dy, -2000, 2000) &&
        isOptionalBool(v, "smooth")
      );
    case "type":
      return (
        isStrLen(v.text, 0, 16_384) &&
        typeof v.replace === "boolean" &&
        (!("typingDelayMs" in v) ||
          v.typingDelayMs === undefined ||
          isIntBetween(v.typingDelayMs, 0, 120))
      );
    case "perform":
      return isStrLen(v.action, 0, 1000);
    case "key":
      return (
        isStrLen(v.key, 1, 64) &&
        (!("repeat" in v) || v.repeat === undefined || isIntBetween(v.repeat, 1, 50))
      );
    case "menu":
      return (
        Array.isArray(v.path) &&
        v.path.length >= 1 &&
        v.path.length <= 6 &&
        v.path.every((p) => isStrLen(p, 1, 200))
      );
    case "wait":
      return isIntBetween(v.ms, 0, 5000);
    case "click_at":
      return (
        isImagePoint(v) &&
        (v.button === "left" || v.button === "right") &&
        (v.count === 1 || v.count === 2) &&
        isOptionalBool(v, "foreground")
      );
    case "move_at":
      return isImagePoint(v) && isOptionalBool(v, "foreground");
    case "drag":
      return (
        (!("from" in v) || v.from === undefined || isImagePoint(v.from)) &&
        (isImagePoint(v.to) || isElementRef(v.to)) &&
        isOptionalBool(v, "foreground")
      );
    case "wait_for":
      return (
        (!("name" in v) || v.name === undefined || isStrLen(v.name, 0, 500)) &&
        (!("role" in v) || v.role === undefined || isStrLen(v.role, 0, 64)) &&
        (!("text" in v) || v.text === undefined || isStrLen(v.text, 0, 16_384)) &&
        isOptionalBool(v, "disappear") &&
        isIntBetween(v.timeoutMs, 100, 10_000)
      );
    case "stage":
      return (
        (!("width" in v) || v.width === undefined || isIntBetween(v.width, 100, 10_000)) &&
        (!("height" in v) || v.height === undefined || isIntBetween(v.height, 100, 10_000)) &&
        (!("x" in v) || v.x === undefined || isNumBetween(v.x, -20_000, 100_000)) &&
        (!("y" in v) || v.y === undefined || isNumBetween(v.y, -20_000, 100_000)) &&
        isOptionalBool(v, "center")
      );
    default:
      return false;
  }
}

function isSnapshotOptionsObj(v: unknown): v is SnapshotOptions {
  if (!isRecord(v)) return false;
  if (
    !isIntBetween(v.offset, 0, 100_000) ||
    !isIntBetween(v.limit, 1, 1000) ||
    typeof v.includeOffscreen !== "boolean"
  ) {
    return false;
  }
  if ("query" in v && v.query !== undefined && !isStrLen(v.query, 0, 200)) return false;
  if ("roles" in v && v.roles !== undefined && !isStrArray(v.roles, 64)) return false;
  if ("root" in v && v.root !== undefined && !isElementTargetObj(v.root)) return false;
  return true;
}

/**
 * Strictly validates one JSON worker request line without importing `effect/Schema`,
 * keeping worker cold-start lean while never echoing malformed input.
 */
export function parseWorkerRequest(line: string): WorkerRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error("Invalid worker request");
  }
  if (!isRecord(parsed) || typeof parsed.kind !== "string") {
    throw new Error("Invalid worker request");
  }
  switch (parsed.kind) {
    case "permissions": {
      if (!isOptionalBool(parsed, "includeWindows")) throw new Error("Invalid worker request");
      return parsed.includeWindows !== undefined
        ? { kind: "permissions", includeWindows: parsed.includeWindows as boolean }
        : { kind: "permissions" };
    }
    case "open": {
      if (typeof parsed.app !== "string" || typeof parsed.activate !== "boolean") {
        throw new Error("Invalid worker request");
      }
      return { kind: "open", app: parsed.app, activate: parsed.activate };
    }
    case "snapshot": {
      if (
        typeof parsed.app !== "string" ||
        typeof parsed.includeImage !== "boolean" ||
        (parsed.pid !== undefined && !isInt(parsed.pid)) ||
        !isSnapshotOptionsObj(parsed.options)
      ) {
        throw new Error("Invalid worker request");
      }
      if (
        "imageFormat" in parsed &&
        parsed.imageFormat !== undefined &&
        parsed.imageFormat !== "png" &&
        parsed.imageFormat !== "jpeg"
      ) {
        throw new Error("Invalid worker request");
      }
      if (
        "imageQuality" in parsed &&
        parsed.imageQuality !== undefined &&
        !isNumBetween(parsed.imageQuality, 0.1, 1)
      ) {
        throw new Error("Invalid worker request");
      }
      if (
        "maxImageSide" in parsed &&
        parsed.maxImageSide !== undefined &&
        !isIntBetween(parsed.maxImageSide, 320, 2400)
      ) {
        throw new Error("Invalid worker request");
      }
      if (
        !isOptionalBool(parsed, "imageOnly") ||
        !isOptionalBool(parsed, "autoImage") ||
        !isOptionalBool(parsed, "seenText") ||
        (parsed.settle !== undefined &&
          !(
            isRecord(parsed.settle) &&
            isIntBetween(parsed.settle.patienceMs, 0, 5_000) &&
            (parsed.settle.before === undefined || isStrLen(parsed.settle.before, 0, 64))
          ))
      )
        throw new Error("Invalid worker request");
      return parsed as unknown as Extract<WorkerRequest, { kind: "snapshot" }>;
    }
    case "pixels": {
      const { image, text } = parsed;
      if (
        !isInt(parsed.windowId) ||
        (image !== undefined &&
          !(
            isRecord(image) &&
            (image.format === "png" || image.format === "jpeg") &&
            isNumBetween(image.quality, 0.1, 1) &&
            isIntBetween(image.maxSide, 320, 2400)
          )) ||
        (text !== undefined && !(Array.isArray(text) && text.every(isBoundsObj)))
      )
        throw new Error("Invalid worker request");
      return parsed as unknown as PixelRequest;
    }
    case "action": {
      if (
        typeof parsed.app !== "string" ||
        !isInt(parsed.pid) ||
        (parsed.target !== null && !isElementTargetObj(parsed.target)) ||
        !isComputerActionObj(parsed.action) ||
        !isOptionalBool(parsed, "again") ||
        (parsed.waitMs !== undefined && !isIntBetween(parsed.waitMs, 0, 10_000))
      ) {
        throw new Error("Invalid worker request");
      }
      if (
        "targetQuery" in parsed &&
        parsed.targetQuery !== undefined &&
        !isDynamicQuery(parsed.targetQuery)
      ) {
        throw new Error("Invalid worker request");
      }
      if ("drop" in parsed && parsed.drop !== undefined && !isElementTargetObj(parsed.drop)) {
        throw new Error("Invalid worker request");
      }
      if (
        "dropQuery" in parsed &&
        parsed.dropQuery !== undefined &&
        !isDynamicQuery(parsed.dropQuery)
      ) {
        throw new Error("Invalid worker request");
      }
      if ("screen" in parsed && parsed.screen !== undefined) {
        const s = parsed.screen;
        if (
          !isRecord(s) ||
          !isRecord(s.window) ||
          !isInt(s.window.id) ||
          !isBoundsObj(s.window.bounds) ||
          ("from" in s && s.from !== undefined && !isScreenPoint(s.from)) ||
          ("to" in s && s.to !== undefined && !isScreenPoint(s.to))
        ) {
          throw new Error("Invalid worker request");
        }
      }
      return parsed as unknown as Extract<WorkerRequest, { kind: "action" }>;
    }
    default:
      throw new Error("Invalid worker request");
  }
}

const MAX_TEXT = 24_000;
const MAX_VISITED = 6_000;
const MAX_DEPTH = 48;
/** A snapshot this small shows whole values, up to this length. */
const FULL_VALUE_ELEMENTS = 3;
const MAX_FULL_VALUE = 16_384;
// The driver kills the worker at 12 s; leave room for capture and the reply.
const WALK_BUDGET_MS = 6_500;
/** All walks of one request together; the driver ends it after 12 s. */
const WALKS_BUDGET_MS = 9_000;
// Electron's Chromium rebuilds its web trees asynchronously after AXManualAccessibility is set;
// retry-walk until web content populates up to this budget instead of sleeping blindly.
const ELECTRON_SETTLE_MS = 2_500;
const ELECTRON_POST_ENABLE_MS = 150;
const WEB_RETRY_MAX_MS = 400;
const WEB_RETRY_MIN_MS = 120;
const WEB_RETRY_POLL_MS = 40;
const MAX_IMAGE_SIDE = 1600;
const WAIT_POLL_MS = 50;
/** Leaves the app at least as much time to work as the last look at it took. */
const pollDelay = (lookMs: number) => Math.max(WAIT_POLL_MS, Math.round(lookMs));
// How long a type step waits for typed text to show in the field, and at most
// for it to stop changing; both well inside the driver's 12 s deadline.
const TYPE_SETTLE_MS = 1_500;
const TYPE_TIMEOUT_MS = 3_000;
/** How long a value that differs from the typed text holds still before it counts as final. */
const TYPE_STABLE_MS = 120;
const TYPE_POLL_MS = 15;
const WEB_VALUE_TRIES = 5;
const WEB_VALUE_MS = 50;
/** Lets a person see where the pointer lands before it acts. */
const POINTER_LEAD_MS = 60;
const FOCUS_SETTLE_MS = 15;
const FOCUS_TIMEOUT_MS = 150;
const POST_ACTION_SETTLE_MS = 20;
const SCROLL_POLL_MS = 25;
const SCROLL_MAX_MS = 150;
const OPEN_POLL_MS = 60;
const OPEN_MAX_ATTEMPTS = 160;
const OPEN_WINDOWLESS_ATTEMPT = 67;
const OPEN_EXISTING_SETTLE_MS = 250;
const MAX_CACHE_ENTRIES = 64;
/** Between two walks that must match before an app counts as settled. */
const SETTLE_STEP_MS = 60;
/** Between walks while nothing has changed yet. */
const SETTLE_WAIT_MS = 100;
const SETTLE_MAX_MS = 1_500;
/** Likewise for an app that draws its own content, where no change would show here anyway. */
const SHORT_PATIENCE_MS = 300;
const SCROLL_UNTIL_REPEAT = 20;
const SCROLL_UNTIL_MS = 10_000;
/** How long a scroll has to move something before the content counts as ended. */
const SCROLL_MOVED_MS = 300;
const MAX_SESSION_REQUESTS = 2_048;
/** How a line that answers this worker's own question starts. */
const ANSWER = '{"answer":';
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
/** The driver ends a request after 12 s. */
const ANSWER_WITHIN_MS = 9_500;
/** How long a snapshot may spend on pixels nobody asked for. */
const EXTRA_PIXELS_MS = 3_000;
const NO_PIXELS: WorkerResponse = {
  ok: false,
  code: "failed",
  detail: { stage: "capture", reason: "timeout" },
};

// xa11y reports a secure field's AX role as plain text_field, so read the raw role too.
const secure = (element: {
  readonly role: string;
  readonly raw: Readonly<Record<string, unknown>>;
}) =>
  /password|secure/i.test(
    `${element.role} ${String(element.raw.ax_role ?? "")} ${String(element.raw.ax_subrole ?? "")}`,
  );
// A top-level window with the AXDialog subrole, and every sheet, is a dialog.
const isWindow = (element: { readonly role: string }) =>
  element.role === "window" || element.role === "dialog";
/** Too small to be an app's main window, like the button macOS floats under a password field. */
const isTiny = (bounds: Rect | null) => !!bounds && (bounds.width < 100 || bounds.height < 100);
const clippedValue = (element: { readonly value: string | null }) =>
  element.value?.slice(0, 1000) ?? null;
const clippedName = (element: { readonly name: string | null }) =>
  element.name?.slice(0, 500) ?? null;
const sameBounds = (a: Rect | null, b: Rect | null) =>
  a === b ||
  (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);

type Identity = Pick<Element, "role" | "name" | "value" | "stableId" | "bounds">;
/**
 * Whether a live element looks like the one a snapshot described, wherever it
 * is now. Text inputs keep their identity while their value changes, so a
 * batch can type and then press Return in the same field.
 */
const sameIdentity = (element: Identity, target: ElementTarget) =>
  element.role === target.role &&
  clippedName(element) === target.name &&
  (target.stableId === null || element.stableId === target.stableId) &&
  (target.editable || clippedValue(element) === target.value);

/** Whether a live element is the one a snapshot described, in the same place. */
export function identityMatches(element: Identity, target: ElementTarget): boolean {
  return sameIdentity(element, target) && sameBounds(element.bounds, target.bounds);
}

/**
 * Whether a live element can stand in for a target whose tree position moved,
 * for example after a row was inserted above it. Layout may shift, so bounds
 * are only required for unnamed elements; the caller also requires uniqueness.
 */
export function relocationMatches(element: Identity, target: ElementTarget): boolean {
  return (
    sameIdentity(element, target) &&
    (target.name !== null ||
      target.stableId !== null ||
      // The text of its row names it as well.
      target.record?.key !== undefined ||
      sameBounds(element.bounds, target.bounds))
  );
}

/** The app was sent the input but did not confirm it. Never followed by a second attempt. */
const UNCONFIRMED: WorkerResponse = {
  ok: false,
  code: "failed",
  detail: { stage: "action", reason: "native_error" },
};

/**
 * The accessibility action that performs `action` without synthesized pointer
 * input. Accessibility actions reach background apps without focusing them or
 * moving the user's mouse. Undefined means only pointer input can do it.
 */
export function backgroundAction(
  action: Extract<ComputerAction, { kind: "press" | "move" | "click" | "scroll" | "perform" }>,
  available: readonly string[],
): string | undefined {
  const name =
    action.kind === "press"
      ? "press"
      : action.kind === "perform"
        ? action.action
        : action.kind === "click" && action.count === 1
          ? action.button === "left"
            ? "press"
            : "show_menu"
          : action.kind === "scroll"
            ? scrollPageAction(action.dx, action.dy)
            : undefined;
  return name !== undefined && available.includes(name) ? name : undefined;
}

// Chromium answers an accessibility press on these roles by selecting the item, where a click
// opens it: pressing a Slack sidebar channel highlights it and leaves the old channel open.
const SELECTED_BY_PRESS = new Set(["tree_item", "table_row", "table_cell"]);

/** Whether a click on `role` must be a posted click because pressing it would only select it. */
export function clickNeedsPointer(
  action: Extract<ComputerAction, { kind: "press" | "move" | "click" | "scroll" | "perform" }>,
  role: string,
  inWebContent: boolean,
): boolean {
  return (
    action.kind === "click" &&
    action.button === "left" &&
    action.count === 1 &&
    inWebContent &&
    SELECTED_BY_PRESS.has(role)
  );
}

// A native outline row (file dialogs, sidebars) is chosen by selecting it. Pressing the row or
// the text in it does nothing, and a posted click only focuses a background window's list.
const ROW_CONTENT = new Set(["table_cell", "text_field", "static_text", "image"]);

/** The outline row `element` is, or sits in as its text, cell or icon. */
async function outlineRow(element: Element): Promise<Element | undefined> {
  let current: Element | null = element;
  for (let level = 0; current && level < 4; level++) {
    // Disclosure triangles are tree_item too; only AXRow is a row.
    if (current.role === "tree_item" && current.raw.ax_role === "AXRow") return current;
    if (!ROW_CONTENT.has(current.role)) return undefined;
    current = await current.parent();
  }
  return undefined;
}

/** The unselected native outline row a left click on `element` should select, if any. */
async function rowToSelect(
  element: Element,
  elementInWeb: boolean | undefined,
): Promise<Element | undefined> {
  const row = await outlineRow(element);
  if (!row || row.selected) return undefined;
  const inWeb =
    row === element && elementInWeb !== undefined ? elementInWeb : await insideWebArea(row);
  return inWeb ? undefined : row;
}

const LIST_ROLES = new Set(["AXOutline", "AXTable", "AXBrowser", "AXScrollArea"]);

/** The file dialog's Open button, searched for outside its file lists and sidebar. */
async function dialogOpenButton(dialog: Element): Promise<Element | undefined> {
  const queue = [dialog];
  for (let visited = 0; queue.length && visited < 400; visited++) {
    const next = queue.shift()!;
    if (next.role === "button" && next.stableId === "OKButton") return next;
    if (!LIST_ROLES.has(String(next.raw.ax_role))) queue.push(...(await next.children()));
  }
  return undefined;
}

/**
 * Opens a file or folder in the macOS open dialog by selecting its row and pressing Open. Its
 * accessibility open action errors, often leaves the file unpicked and brings the app forward.
 * The dialog and its Open button carry identifiers that don't change with the language.
 */
async function openFromFileDialog(element: Element): Promise<WorkerResponse | undefined> {
  if (!element.actions.includes("open")) return undefined;
  const row = await outlineRow(element);
  const list = await row?.parent();
  if (!row || !list) return undefined;
  let dialog: Element | null = list;
  for (let level = 0; dialog && level < 16 && dialog.stableId !== "open-panel"; level++)
    dialog = await dialog.parent();
  if (dialog?.stableId !== "open-panel") return undefined;
  const found = await dialogOpenButton(dialog);
  const parent = await found?.parent();
  if (!found || !parent) return undefined;
  const othersSelected = async () =>
    (await list.children()).some(
      (e) => e.raw.ax_role === "AXRow" && e.selected && !sameBounds(e.bounds, row.bounds),
    );
  // Open is enabled with nothing selected only where the dialog chooses folders, and there it
  // picks the folder instead of going into it.
  if (found.enabled && !row.selected && !(await othersSelected())) return undefined;
  if (!row.selected) await row.select();
  // Where the dialog takes several files, Open would also send the ones already selected.
  if (await othersSelected()) return { ok: false, code: "failed" };
  // The dialog enables Open a moment after the selection changes.
  for (let waited = 0; waited <= 500; waited += 50) {
    const open = (await parent.children()).find((e) => e.stableId === "OKButton");
    if (open?.enabled) {
      await open.performAction("press");
      return { ok: true, via: "accessibility" };
    }
    await NodeTimersPromises.setTimeout(50);
  }
  return { ok: false, code: "failed" };
}

async function insideWebArea(element: Element): Promise<boolean> {
  let ancestor = await element.parent();
  for (let level = 0; ancestor && level < 64; level++) {
    if (ancestor.role === "web_area") return true;
    ancestor = await ancestor.parent();
  }
  return false;
}

/** Positive dy scrolls down, positive dx scrolls right. */
const scrollPageAction = (dx: number, dy: number) =>
  Math.abs(dy) >= Math.abs(dx)
    ? dy > 0
      ? "scroll_down_by_page"
      : "scroll_up_by_page"
    : dx > 0
      ? "scroll_right_by_page"
      : "scroll_left_by_page";

/**
 * Returns pids of running GUI apps whose LaunchServices name is `name`, taken
 * from `lsappinfo list` output. Regular apps come before menu-bar agents, and
 * background-only processes that share a name (Chrome shims) are skipped.
 */
export function launchServicesPids(listing: string, name: string): number[] {
  const matches: { pid: number; foreground: boolean }[] = [];
  for (const entry of listing.split(/^(?=\s*\d+\) ")/m)) {
    const fields = /\bpid = (\d+)[^\n]*?\btype="(Foreground|UIElement)"/.exec(entry);
    if (fields && /^\s*\d+\) "(.*)" ASN:/.exec(entry)?.[1] === name)
      matches.push({ pid: Number(fields[1]), foreground: fields[2] === "Foreground" });
  }
  return matches
    .toSorted((a, b) => Number(b.foreground) - Number(a.foreground))
    .map((match) => match.pid);
}

const lsappinfo = (args: string[]) =>
  execFile("/usr/bin/lsappinfo", args, { timeout: 3_000, maxBuffer: 8 * 1024 * 1024 }).then(
    (result) => result.stdout,
  );

/** The pid of one app from `lsappinfo info -only pid -only applicationtype`, when it is a GUI app. */
export function launchServicesApp(info: string): { pid: number; foreground: boolean } | undefined {
  const pid = /^"pid"=(\d+)$/m.exec(info)?.[1];
  const type = /^"ApplicationType"="(Foreground|UIElement)"$/m.exec(info)?.[1];
  return pid && type ? { pid: Number(pid), foreground: type === "Foreground" } : undefined;
}

/**
 * Pids of the GUI apps named `name`, foreground apps first. Asking LaunchServices
 * about one name takes a few milliseconds; `lsappinfo list` describes every
 * process and takes about 50, so it is only the fallback.
 */
async function pidsNamed(name: string): Promise<number[]> {
  const asns = (await lsappinfo(["find", `name=${name}`])).match(/ASN:0x[\da-f]+-0x[\da-f]+-/gi);
  if (!asns) return launchServicesPids(await lsappinfo(["list"]), name);
  const infos = await Promise.all(
    asns.map((asn) => lsappinfo(["info", "-only", "pid", "-only", "applicationtype", asn])),
  );
  return infos
    .flatMap((info) => launchServicesApp(info) ?? [])
    .toSorted((a, b) => Number(b.foreground) - Number(a.foreground))
    .map((app) => app.pid);
}

type KeyTarget = ReturnType<MacNative["keyTarget"]>;

export type SessionCache = {
  readonly pidCache: Map<string, number>;
  readonly appCache: Map<number, App & { pid: number }>;
  /** Names already looked for among controls scrolled away, until a step changes something. */
  readonly notHidden: Set<string>;
  /** What fields said before this batch typed in them, and what they say now. */
  readonly typed: Map<string, string>;
  /** When keys or a click were last sent, which can move the focus a moment later. */
  inputAt: number;
  /** Where the focus was just before that. */
  focusBefore?: KeyTarget;
  /** What the batch's closing view showed right before its last step. */
  mark?: BeforeMark | undefined;
};
/** A view to compare with; `first` when only that many of its elements were read in time. */
type BeforeMark = { readonly hash: string; readonly first?: number };

export function makeSessionCache(): SessionCache {
  return {
    pidCache: new Map(),
    appCache: new Map(),
    notHidden: new Set(),
    typed: new Map(),
    inputAt: Number.NEGATIVE_INFINITY,
  };
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_CACHE_ENTRIES): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function invalidatePid(cache: SessionCache, pid: number, name?: string): void {
  cache.appCache.delete(pid);
  if (name !== undefined && cache.pidCache.get(name) === pid) cache.pidCache.delete(name);
  for (const [cachedName, cachedPid] of cache.pidCache) {
    if (cachedPid === pid) cache.pidCache.delete(cachedName);
  }
}

const isPermissionError = (cause: unknown): boolean =>
  cause instanceof Error &&
  ((cause.name === "PlatformError" &&
    cause.message.startsWith("Platform error (-1): Permission denied: ")) ||
    cause.name === "PermissionDeniedError" ||
    cause.name === "AccessibilityNotEnabledError" ||
    /^XA11Y_(PERMISSION_DENIED|ACCESSIBILITY_NOT_ENABLED):/.test(cause.message));

type CachedAppHandle = {
  readonly name: string;
  readonly pid: number | null;
  children: () => Promise<readonly { readonly role: string }[]>;
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause: unknown) {
    return !(
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "ESRCH"
    );
  }
};

export async function resolveAppByName<A extends CachedAppHandle>(params: {
  readonly name: string;
  readonly pidCache: Map<string, number>;
  readonly appCache: Map<number, A & { pid: number }>;
  readonly byPid: (pid: number) => Promise<A | undefined>;
  readonly pidsByWindowName: (name: string) => readonly number[];
  readonly pidsNamed: (name: string) => Promise<readonly number[]>;
  readonly isAlive?: (pid: number) => boolean;
  readonly hasNativeWindow?: (pid: number, name: string) => boolean;
}): Promise<(A & { pid: number }) | undefined> {
  const {
    name,
    pidCache,
    appCache,
    byPid,
    pidsByWindowName,
    pidsNamed: lookupPidsNamed,
    isAlive,
    hasNativeWindow,
  } = params;
  const tried = new Set<number>();
  let first: (A & { pid: number }) | undefined;

  const forgetPid = (pid: number) => {
    appCache.delete(pid);
    for (const [cachedName, cachedPid] of pidCache) {
      if (cachedPid === pid) pidCache.delete(cachedName);
    }
  };

  const tryPid = async (
    pid: number,
  ): Promise<{ readonly app: A & { pid: number }; readonly hasWindow: boolean } | undefined> => {
    if (tried.has(pid)) return undefined;
    tried.add(pid);
    const cached = appCache.get(pid);
    if (cached) {
      if (cached.name === name && (!isAlive || isAlive(pid))) {
        if (hasNativeWindow && hasNativeWindow(pid, name)) {
          return { app: cached, hasWindow: true };
        }
        try {
          const hasWindow = (await cached.children()).some(isWindow);
          return { app: cached, hasWindow };
        } catch (cause: unknown) {
          if (isPermissionError(cause)) throw cause;
          forgetPid(pid);
        }
      } else {
        forgetPid(pid);
      }
    }
    const app = await byPid(pid).catch((cause: unknown) => {
      // The process exited or has no accessibility bridge; permission errors propagate.
      if (cause instanceof Error && cause.name === "SelectorNotMatchedError") {
        forgetPid(pid);
        return undefined;
      }
      throw cause;
    });
    if (!app || app.pid === null || app.name !== name) {
      forgetPid(pid);
      return undefined;
    }
    const attached = app as A & { pid: number };
    setBounded(appCache, pid, attached);
    const hasWindow = (await attached.children()).some(isWindow);
    return { app: attached, hasWindow };
  };

  // Tier 1: session pid cache (zero subprocesses, zero window-list scans).
  const cachedPid = pidCache.get(name);
  if (cachedPid !== undefined) {
    const hit = await tryPid(cachedPid);
    if (hit?.hasWindow) return hit.app;
    if (hit) first ??= hit.app;
    else if (pidCache.get(name) === cachedPid) pidCache.delete(name);
  }

  // Tier 2: in-process CGWindowList owner-name lookup (<0.5 ms).
  for (const pid of pidsByWindowName(name)) {
    const hit = await tryPid(pid);
    if (!hit) continue;
    if (hit.hasWindow) {
      setBounded(pidCache, name, hit.app.pid);
      return hit.app;
    }
    first ??= hit.app;
  }

  // Tier 3: LaunchServices fallback for windowless / minimized apps.
  for (const pid of await lookupPidsNamed(name)) {
    const hit = await tryPid(pid);
    if (!hit) continue;
    if (hit.hasWindow) {
      setBounded(pidCache, name, hit.app.pid);
      return hit.app;
    }
    first ??= hit.app;
  }

  if (first) setBounded(pidCache, name, first.pid);
  return first;
}

/**
 * Reads the app's role once, which is how macOS says whether it can be read at all.
 * A process that exited or has no accessibility yet is reported as not found.
 */
async function attach(native: MacNative, pid: number): Promise<App | undefined> {
  if (!native.isAccessibilityTrusted()) {
    const denied = new Error("Enable Accessibility in System Settings");
    denied.name = "AccessibilityNotEnabledError";
    throw denied;
  }
  const name = native.appName(pid);
  return name === undefined ? undefined : native.tree.app(pid, name);
}

// Asking every windowed app for its name stalls on one that hangs, so check the session cache and
// the in-process window list first, then LaunchServices for windowless or minimized apps.
async function appByName(
  native: MacNative,
  name: string,
  cache: SessionCache,
): Promise<App | undefined> {
  return resolveAppByName({
    name,
    pidCache: cache.pidCache,
    appCache: cache.appCache,
    byPid: (pid) => attach(native, pid),
    pidsByWindowName: (appName) => native.pidsByWindowName(appName),
    pidsNamed,
    isAlive: isPidAlive,
    hasNativeWindow: (pid, appName) => native.hasOnScreenWindow(pid, appName),
  });
}

async function appByPid(
  native: MacNative,
  pid: number,
  expectedName: string,
  cache: SessionCache,
): Promise<App | undefined> {
  const cached = cache.appCache.get(pid);
  if (cached) {
    if (cached.name === expectedName && isPidAlive(pid)) return cached;
    invalidatePid(cache, pid);
  }
  const app = await attach(native, pid);
  if (app?.name === expectedName) {
    setBounded(cache.appCache, pid, app);
    setBounded(cache.pidCache, expectedName, pid);
  }
  return app;
}

type Resolved<N = Element> = {
  readonly element: N;
  /** The window, sheet or dialog the element is in, innermost. */
  readonly window: N | undefined;
  /** Where the element is in the tree now. */
  readonly path: readonly number[];
};

/** Snapshots leave out plain containers, so this reaches past what they read of a record. */
const RECORD_TEXT_LIMIT = 1_000;

/** Whether `container` still shows the record `record` describes. */
export async function showsRecord(
  container: Pick<WalkableElement, "role" | "raw" | "name" | "value" | "editable" | "children">,
  record: NonNullable<ElementTarget["record"]>,
  typed?: ReadonlyMap<string, string>,
): Promise<boolean> {
  const shows = recordSeeker(record, typed);
  const stack = [container];
  for (let visited = 0; stack.length && visited < RECORD_TEXT_LIMIT; visited++) {
    const next = stack.pop()!;
    if (secure(next)) continue;
    const text = recordText(next);
    if (text !== undefined && shows(text)) return true;
    stack.push(...(await next.children()).toReversed());
  }
  return false;
}

/** Whether `element`, found at `path`, sits in the record its snapshot saw it in. */
async function inSameRecord(
  element: Element,
  path: readonly number[],
  target: ElementTarget,
  typed?: ReadonlyMap<string, string>,
): Promise<boolean> {
  if (!target.record) return true;
  // The field that names its row is still the same one while someone edits it.
  if (
    target.editable &&
    target.record.key !== undefined &&
    target.record.key === recordText(target) &&
    element.holdsFocus()
  )
    return true;
  let container: Element | null = element;
  for (let level = target.path.length; container && level > target.record.depth; level--)
    container = await container.parent();
  return !!container && path.length > 0 && showsRecord(container, target.record, typed);
}

/** The window a snapshot saw the target in. Windows change order, so its number decides. */
async function homeWindow(
  app: App,
  target: ElementTarget,
): Promise<readonly [number, Element] | undefined> {
  const windows = await app.children();
  if (target.windowId !== undefined) {
    const window = windows.find((candidate) => candidate.windowId === target.windowId);
    return window && [window.index, window];
  }
  const index = target.path[0] ?? -1;
  return windows[index] && [index, windows[index]];
}

/** The element at the target's place in its window, whatever is there now. */
async function atPath(app: App, target: ElementTarget, path = target.path) {
  const home = await homeWindow(app, target);
  if (!home) return undefined;
  let [, element] = home;
  let window: Element | undefined = isWindow(element) ? element : undefined;
  for (const index of path.slice(1)) {
    if (secure(element)) return undefined;
    const child: Element | undefined = (await element.children())[index];
    if (!child) return undefined;
    element = child;
    if (isWindow(element)) window = element;
  }
  return { element, window, path: [home[0], ...path.slice(1)] };
}

const RELOCATION_VISIT_LIMIT = 3_000;

/** Finds a snapshot's element again: by tree path first, then by unique identity in its window. */
async function resolve(
  app: App,
  target: ElementTarget,
  typed?: ReadonlyMap<string, string>,
): Promise<Resolved | undefined> {
  const found = await atPath(app, target);
  if (
    found &&
    !secure(found.element) &&
    identityMatches(found.element, target) &&
    (await inSameRecord(found.element, found.path, target, typed))
  )
    return found;
  const home = await homeWindow(app, target);
  if (!home) return undefined;
  const deadline = performance.now() + RELOCATION_MS;
  let skipped = 0;
  const search = async (onScreen: boolean): Promise<Resolved[] | undefined> => {
    const matches: Resolved[] = [];
    const queue: Resolved[] = [{ element: home[1], window: home[1], path: [home[0]] }];
    for (let at = 0; at < queue.length && matches.length < 2; at++) {
      // An unfinished search cannot show that a single match is the only one.
      if (at >= RELOCATION_VISIT_LIMIT || performance.now() > deadline) return undefined;
      const next = queue[at]!;
      if (secure(next.element)) continue;
      const window = isWindow(next.element) ? next.element : next.window;
      if (
        relocationMatches(next.element, target) &&
        (await inSameRecord(next.element, next.path, target, typed))
      )
        matches.push({ ...next, window });
      const children = await readChildren(next.element, onScreen);
      if (onScreen) skipped += children.skipped;
      for (const child of children.nodes as readonly Element[])
        queue.push({ element: child, window, path: [...next.path, child.index] });
    }
    return matches;
  };
  // A long table's rows out of sight would use up the whole search.
  let matches = target.states.includes("offscreen") ? [] : await search(true);
  const only = matches?.length === 1 ? matches[0]! : undefined;
  // The row that was meant may have scrolled away, and one that reads the same scrolled in.
  const unsure = only && skipped > 0 && target.record;
  if ((matches?.length === 0 && (skipped > 0 || target.states.includes("offscreen"))) || unsure)
    matches = await search(false);
  return matches?.length === 1 ? matches[0] : undefined;
}
const RELOCATION_MS = 1_500;

/** What looking for a named control found. Only "found" can be acted on. */
type Lookup<N> =
  | {
      readonly status: "found";
      readonly resolved: Resolved<N>;
      readonly target: ElementTarget;
      /** In a sheet, popover, menu or modal dialog. */
      readonly inFront?: boolean;
    }
  | { readonly status: "target_missing" | "target_disabled" | "target_ambiguous" };

const targetOf = (element: WalkableElement, path: readonly number[]): ElementTarget => ({
  ref: 0,
  role: element.role,
  name: clippedName(element),
  value: clippedValue(element),
  enabled: element.enabled,
  editable: element.editable,
  actions: [...element.actions],
  bounds: element.bounds,
  description: element.description?.slice(0, 500) ?? null,
  states: elementStates(element),
  depth: path.length,
  path: [...path],
  stableId: element.stableId,
});

const VISIBLE_SEARCH_MS = 4_000;
/** How long to look for a control among the ones scrolled away; a long table has thousands. */
const HIDDEN_SEARCH_MS = 400;

/**
 * Finds the one control a `{ name, role? }` target means in the app's windows as they are now.
 * What is on screen decides first; controls scrolled away count only when nothing visible matches,
 * and with `hidden` false not at all. A sheet, popover or menu is in front of the window it came
 * from, so its "Delete" is meant rather than the one that opened it. So is a modal dialog's.
 */
export async function resolveByQuery<N extends WalkableElement>(
  app: { readonly pid: number; readonly children: () => Promise<readonly N[]> },
  query: DynamicTargetQuery,
  hidden = true,
): Promise<Lookup<N>> {
  /** Whether the search of what is on screen left anything for a second one. */
  let hiding = false;
  const search = async (onScreen: boolean): Promise<Lookup<N>> => {
    type Place = Resolved<N> & {
      readonly clip: Rect | null;
      /** How many sheets, popovers and menus of its window it is in. */
      readonly front: number;
      readonly modal: boolean;
      readonly inWeb: boolean;
    };
    const exact: Place[] = [];
    const loose: Place[] = [];
    const stack: Place[] = (await app.children())
      .map((element, index) => ({
        element,
        window: element,
        path: [element.index ?? index],
        clip: null,
        front: 0,
        modal: index === 0 && element.modal === true,
        inWeb: false,
      }))
      .toReversed();
    const deadline = performance.now() + (onScreen ? VISIBLE_SEARCH_MS : HIDDEN_SEARCH_MS);
    for (let visited = 0; stack.length; visited++) {
      // An unfinished search cannot show that a single match is the only one.
      if (performance.now() > deadline || visited >= RELOCATION_VISIT_LIMIT)
        return { status: exact.length + loose.length ? "target_ambiguous" : "target_missing" };
      const next = stack.pop()!;
      const { element, path } = next;
      if ((element.pid !== null && element.pid !== app.pid) || element.role === "application")
        continue;
      if (secure(element) || element.chrome) continue;
      const axRole = String(element.raw.ax_role ?? "");
      if (onScreen && !floats(axRole) && isOffscreen(element.bounds, next.clip)) {
        hiding = true;
        continue;
      }
      const window = isWindow(element) ? element : next.window;
      const name = clippedName(element);
      const inWeb = next.inWeb || axRole === "AXWebArea";
      // Pages keep menus open for good, as sidebars.
      const front = next.front + (floats(axRole) && !inWeb ? 1 : 0);
      if (query.role === undefined || element.role === query.role) {
        if (name === query.name) exact.push({ ...next, window, front });
        else if (sameName(name, query.name)) loose.push({ ...next, window, front });
      }
      if (onScreen && element.minimized) {
        hiding = true;
        continue;
      }
      if (path.length >= MAX_DEPTH) continue;
      const clip = childClip(axRole, element.bounds, next.clip);
      const children = await readChildren(element, onScreen).catch(() => undefined);
      if (children?.skipped) hiding = true;
      for (const [index, child] of (children?.nodes ?? []).entries().toArray().toReversed())
        stack.push({
          element: child as N,
          window,
          path: [...path, child.index ?? index],
          clip,
          front,
          modal: next.modal,
          inWeb,
        });
    }
    const named = exact.length ? exact : loose;
    if (named.length === 0) return { status: "target_missing" };
    const inModal = named.filter((match) => match.modal);
    const reachable = inModal.length ? inModal : named;
    const front = reachable.filter((match) =>
      reachable.every((other) => other.path[0] !== match.path[0] || other.front <= match.front),
    );
    // Which one is meant comes first: an enabled namesake must not stand in for a greyed out one.
    const hit = onlyControl(front, (match) => match.element);
    return hit
      ? !hit.element.enabled
        ? { status: "target_disabled" }
        : {
            status: "found",
            resolved: { element: hit.element, window: hit.window, path: hit.path },
            target: targetOf(hit.element, hit.path),
            inFront: hit.front > 0 || hit.modal,
          }
      : { status: "target_ambiguous" };
  };
  const visible = await search(true);
  return visible.status === "target_missing" && hidden && hiding ? search(false) : visible;
}

/**
 * Early-exit bounded poll over the live AX tree until an element matching `criteria`
 * appears (or disappears when `criteria.disappear` is true).
 */
export async function waitForElement(params: {
  readonly root: () => WalkableElement;
  readonly appPid: number;
  readonly criteria: Extract<ComputerAction, { kind: "wait_for" }>;
  /** Frees what a look read, before the next one. */
  readonly sweep?: () => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<WorkerResponse> {
  const {
    root,
    appPid,
    criteria,
    now = () => performance.now(),
    sleep = (ms) => NodeTimersPromises.setTimeout(ms),
  } = params;
  const terms = queryTerms(criteria.text);
  const deadline = now() + criteria.timeoutMs;
  const wantDisappear = criteria.disappear === true;

  // "absent" needs a finished search: a slow or unreadable app must not look like one whose
  // element went away.
  const findFirst = async (): Promise<WalkableElement | "absent" | "unfinished"> => {
    let unread = false;
    const stack: Array<{ readonly node: WalkableElement; readonly depth: number }> = [
      { node: root(), depth: 0 },
    ];
    let visited = 0;
    while (stack.length > 0) {
      if (visited >= MAX_VISITED || now() >= deadline) return "unfinished";
      const { node, depth } = stack.pop()!;
      visited++;
      if (node.readable === false) {
        unread = true;
        continue;
      }
      if (node.pid !== null && node.pid !== appPid) continue;
      if (depth > 0 && node.role === "application") continue;
      if (secure(node)) continue;
      if (depth > 0) {
        const roleOk = criteria.role === undefined || node.role === criteria.role;
        const nameOk =
          criteria.name === undefined ||
          node.name === criteria.name ||
          sameName(node.name, criteria.name);
        const textOk =
          terms.length === 0 ||
          matchesQuery(terms, {
            name: node.name,
            value: clippedValue(node),
            description: node.description?.slice(0, 500) ?? null,
          });
        if (roleOk && nameOk && textOk) return node;
      }
      // No snapshot reads there either, so nothing an agent waits for is down there.
      if (depth >= MAX_DEPTH || node.minimized) continue;
      const kids = await readChildren(node, true).catch(() => undefined);
      if (!kids) unread = true;
      for (const child of kids?.nodes.toReversed() ?? [])
        stack.push({ node: child, depth: depth + 1 });
    }
    return unread ? "unfinished" : "absent";
  };

  while (true) {
    const searched = now();
    const match = await findFirst();
    if (!wantDisappear && typeof match !== "string") {
      return {
        ok: true,
        via: "wait_for",
        ...(match.bounds ? { targetBounds: match.bounds } : {}),
      };
    }
    if (wantDisappear && match === "absent") {
      return { ok: true, via: "wait_for" };
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      return {
        ok: false,
        code: "target_changed",
        detail: { stage: "action", reason: "timeout" },
      };
    }
    params.sweep?.();
    await sleep(Math.min(pollDelay(now() - searched), Math.max(10, Math.round(remaining))));
  }
}

/** Roles that open and close. */
const EXPANDABLE_ROLES = new Set([
  "tree_item",
  "row",
  "table_row",
  "list_item",
  "button",
  "combo_box",
  "pop_up_button",
  "menu_button",
  "menu_item",
  "disclosure_triangle",
  "link",
]);

/**
 * An element's open or closed state, on roles that can have one. Chromium apps (Slack, Notion,
 * Discord) report nearly every node as collapsed, static text and images included.
 */
export function expansionState(role: string, expanded: boolean | null) {
  if (expanded === null || !EXPANDABLE_ROLES.has(role)) return undefined;
  return expanded ? "expanded" : "collapsed";
}

/** The parts of an accessibility element that searches and snapshots read. */
type WalkableElement = {
  readonly pid: number | null;
  readonly role: string;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly bounds: Rect | null;
  readonly name: string | null;
  readonly value: string | null;
  readonly description: string | null;
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly actions: readonly string[];
  readonly focused: boolean;
  readonly selected: boolean;
  readonly checked: "on" | "off" | "mixed" | null;
  readonly expanded: boolean | null;
  readonly stableId: string | null;
  readonly index?: number;
  readonly readable?: boolean;
  readonly chrome?: boolean;
  readonly minimized?: boolean;
  readonly modal?: boolean;
  readonly windowId?: number | undefined;
  readonly children: () => Promise<readonly WalkableElement[]>;
  readonly visibleChildren?: () => Promise<{
    readonly nodes: readonly WalkableElement[];
    readonly skipped: number;
  }>;
};

/** An element's children; `onScreen` lets long tables answer with their visible rows only. */
const readChildren = async (element: WalkableElement, onScreen: boolean) =>
  onScreen && element.visibleChildren
    ? element.visibleChildren()
    : { nodes: await element.children(), skipped: 0 };

const elementStates = (
  element: Pick<
    WalkableElement,
    "focused" | "selected" | "checked" | "role" | "expanded" | "minimized"
  >,
) =>
  [
    element.focused && "focused",
    element.selected && "selected",
    element.checked === "on" && "checked",
    element.checked === "off" && "unchecked",
    element.checked === "mixed" && "mixed",
    expansionState(element.role, element.expanded),
    element.minimized && "minimized",
  ].filter((state): state is string => typeof state === "string");

export async function walkElementTree(params: {
  readonly start: WalkableElement;
  readonly appPid: number;
  readonly startPath: number[];
  readonly startClip: Rect | null;
  readonly options: Pick<
    Extract<WorkerRequest, { kind: "snapshot" }>["options"],
    "query" | "roles" | "offset" | "limit" | "includeOffscreen"
  >;
  readonly started: number;
  /** False only fills `all`, which no page size then cuts short. */
  readonly pick?: boolean;
  /** The window `start` is in, when it is not the app itself. */
  readonly windowId?: number | undefined;
}): Promise<{
  readonly elements: ElementTarget[];
  /** Everything visited, for comparing two walks and telling lookalikes apart. */
  readonly all: readonly ElementTarget[];
  /** Where each of `elements` is in `all`. */
  readonly picked: readonly number[];
  /** Cut short, so it can miss anything; `clipped` only misses what is nested too deep. */
  readonly truncated: boolean;
  readonly clipped: boolean;
  /** An element did not say what it holds. */
  readonly unread: boolean;
  readonly more: boolean;
  readonly offscreen: number;
  readonly sawWebContent: boolean;
  readonly sawWebPress: boolean;
  /** The app's front window, or null when it has none. */
  readonly firstWindow: WindowFrame | null;
  /** Where password fields are. Nothing read from there may reach the agent. */
  readonly secureBounds: readonly Rect[];
}> {
  const { start, appPid, startPath, startClip, options, started, pick = true } = params;
  const terms = queryTerms(options.query);
  const roles = options.roles?.length ? new Set(options.roles) : undefined;
  const filtering = terms.length > 0 || roles !== undefined;

  // Every element an unfiltered snapshot would list, and which of them this one returns.
  const all: ElementTarget[] = [];
  const picked: number[] = [];
  const elements: ElementTarget[] = [];
  const fullValues: string[] = [];
  let textSize = 0;
  let visited = 0;
  let matched = 0;
  let offscreen = 0;
  let truncated = false;
  let unread = false;
  let clipped = false;
  let more = false;
  let sawWebContent = false;
  let sawWebPress = false;
  let firstWindow: WindowFrame | null = null;
  const secureBounds: Rect[] = [];

  const visit = async (
    element: WalkableElement,
    path: number[],
    depth: number,
    walkDepth: number,
    clip: Rect | null,
    context: readonly string[],
    inWeb: boolean,
    windowId: number | undefined,
  ): Promise<void> => {
    if (more || truncated) return;
    if (walkDepth > MAX_DEPTH) {
      clipped = true;
      return;
    }
    if (visited >= MAX_VISITED || performance.now() - started > WALK_BUDGET_MS) {
      truncated = true;
      return;
    }
    visited++;
    if (element.readable === false || element.chrome) return;
    if (element.pid !== null && element.pid !== appPid) return;
    // macOS can list an application as its own child when it has no windows
    // (for example while the screen is locked); never walk into that cycle.
    if (walkDepth > 0 && element.role === "application") return;
    // Never return password values, names, or descendants to the agent.
    const bounds = element.bounds;
    if (secure(element)) {
      if (bounds) secureBounds.push(bounds);
      return;
    }
    if (walkDepth === 1 && startPath.length === 0) {
      windowId = element.windowId;
      if (isWindow(element) && !element.minimized && (!firstWindow || isTiny(firstWindow.bounds)))
        if (!firstWindow || !isTiny(bounds)) firstWindow = { id: windowId, bounds };
    }
    if (element.role === "web_area") sawWebContent = true;
    const axRole = String(element.raw.ax_role ?? "");
    const hidden = !floats(axRole) && isOffscreen(bounds, clip);
    if (hidden && !options.includeOffscreen) {
      offscreen++;
      return;
    }
    const value = clippedValue(element);
    const description = element.description?.slice(0, 500) ?? null;
    const fits =
      (roles === undefined || roles.has(element.role)) &&
      matchesQuery(terms, { name: element.name, value, description });
    // Plain text has no actions worth a separate call to the app, except in web pages.
    const actions =
      element.role === "static_text" && (!inWeb || (sawWebPress && filtering && !fits))
        ? []
        : element.actions;
    if (inWeb && actions.includes("press")) sawWebPress = true;
    const name = clippedName(element);
    const anonymous =
      element.role !== "application" &&
      isAnonymousContainer({ role: element.role, name, value, description, actions });
    const listable = !anonymous && element.role !== "application";
    const wanted = listable && pick && (!filtering || fits);
    const length = element.value?.length ?? 0;
    const target: ElementTarget = {
      ref: 0,
      role: element.role,
      name,
      value,
      description,
      enabled: element.enabled,
      editable: element.editable,
      actions: [...actions],
      states: hidden ? [...elementStates(element), "offscreen"] : elementStates(element),
      depth: filtering ? 0 : depth,
      path,
      stableId: element.stableId,
      bounds,
      ...(windowId === undefined ? {} : { windowId }),
      ...(length > SHOWN_VALUE ? { valueLength: length } : {}),
    };
    if (listable) all.push(target);
    if (wanted && matched++ >= options.offset) {
      if (elements.length >= options.limit) {
        more = true;
        return;
      }
      textSize += (name?.length ?? 0) + (value?.length ?? 0) + (description?.length ?? 0);
      if (textSize > MAX_TEXT) {
        // The next page starts at this element; one too big alone can only be cut.
        if (elements.length) more = true;
        else truncated = true;
        return;
      }
      if (elements.length < FULL_VALUE_ELEMENTS && element.value !== null)
        fullValues[elements.length] = element.value.slice(0, MAX_FULL_VALUE);
      picked.push(all.length - 1);
      elements.push({
        ...target,
        ref: elements.length + 1,
        ...(filtering && context.length ? { context: context.slice(-2) } : {}),
      });
    }
    // Nothing in a minimized window can be seen or pointed at until it is restored.
    if (element.minimized && !options.includeOffscreen) return;
    const nextContext =
      name && element.role !== "static_text" && element.role !== "application"
        ? [...context, name.slice(0, 60)]
        : context;
    const nextClip = childClip(axRole, bounds, clip);
    const nextDepth = wanted || (!filtering && !anonymous) ? depth + 1 : depth;
    const nextInWeb = inWeb || element.role === "web_area";
    let children: Awaited<ReturnType<typeof readChildren>>;
    try {
      children = await readChildren(element, !options.includeOffscreen);
    } catch (cause) {
      if (walkDepth === 0 || isPermissionError(cause)) throw cause;
      unread = true;
      return;
    }
    offscreen += children.skipped;
    for (const [index, child] of children.nodes.entries()) {
      if (more || truncated) break;
      await visit(
        child,
        [...path, child.index ?? index],
        nextDepth,
        walkDepth + 1,
        nextClip,
        nextContext,
        nextInWeb,
        windowId,
      );
    }
  };

  await visit(start, startPath, 0, 0, startClip, [], false, params.windowId);
  return {
    // A snapshot of a control or two can afford its whole text.
    elements:
      elements.length <= FULL_VALUE_ELEMENTS
        ? elements.map((element, index) =>
            element.valueLength !== undefined && fullValues[index] !== undefined
              ? { ...element, fullValue: fullValues[index] }
              : element,
          )
        : elements,
    all,
    picked,
    truncated,
    clipped,
    unread,
    more,
    offscreen,
    sawWebContent,
    sawWebPress,
    firstWindow,
    secureBounds,
  };
}

/**
 * Top-level menu bar titles visible to an agent, skipping the leading Apple menu
 * just like `agentMenuBar`.
 */
export function agentMenuBarTitles(titles: readonly (string | null)[]): string[] {
  const [, application, ...rest] = titles;
  if (application === undefined) return [];
  return [application, ...rest].filter((title): title is string => Boolean(title));
}

type CaptureOptions = {
  readonly format: WindowImageFormat;
  readonly quality: number;
  readonly maxSide: number;
};

type Walk = Awaited<ReturnType<typeof walkElementTree>>;

/**
 * Walks until the app has reacted and holds still. An app takes its time to answer a click, and a
 * snapshot taken before it does looks exactly like a click that did nothing.
 */
export async function settledWalk(params: {
  readonly walk: () => Promise<Walk>;
  /** The view the batch started from, when this walk shows the same view. */
  readonly before?: BeforeMark | undefined;
  /** How long to wait for the first change. */
  readonly patienceMs: number;
  /** Whether the steps pointed at drawn content, whose changes accessibility does not show. */
  readonly drawn?: boolean;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<{
  readonly walk: Walk;
  /** Missing when nothing moved but the view before is not fully known. */
  readonly outcome?: "changed" | "unchanged" | "changing";
}> {
  const { before, patienceMs } = params;
  const now = params.now ?? (() => performance.now());
  const sleep = params.sleep ?? ((ms: number) => NodeTimersPromises.setTimeout(ms));
  const started = now();
  let walk = await params.walk();
  let marks = elementMarks(walk.all);
  let lastMoving: string | undefined;
  let reacted = false;
  let lookMs = (now() - started) / 4;
  const sameAsBefore = () =>
    before !== undefined && hashMarks(marks.slice(0, before.first)) === before.hash;
  while (true) {
    if (walk.truncated || now() - started >= SETTLE_MAX_MS) return { walk, outcome: "changing" };
    const waiting = sameAsBefore();
    await sleep(Math.max(waiting ? SETTLE_WAIT_MS : SETTLE_STEP_MS, Math.min(lookMs, 250)));
    const walkStarted = now();
    const next = await params.walk();
    // A walk cut short says less than the one before it.
    if (next.truncated || (next.unread && !walk.unread)) return { walk, outcome: "changing" };
    lookMs = (now() - walkStarted) / 4;
    const nextMarks = elementMarks(next.all);
    const moving = movingElements(marks, nextMarks);
    walk = next;
    marks = nextMarks;
    const elapsed = now() - started;
    reacted ||= moving !== "";
    const patience =
      params.drawn || walk.all.filter(isControl).length < FEW_CONTROLS
        ? Math.min(patienceMs, SHORT_PATIENCE_MS)
        : patienceMs;
    if (moving === "") {
      const known = before !== undefined && before.first === undefined;
      // Where the view before is not fully known, a change seen here also shows the app reacted.
      if ((before && !sameAsBefore()) || (!known && reacted)) return { walk, outcome: "changed" };
      if (elapsed >= patience) return known ? { walk, outcome: "unchanged" } : { walk };
    } else if (moving !== undefined && moving === lastMoving) {
      // The same few elements keep changing, as a clock or a playing video does.
      return { walk, outcome: "changed" };
    }
    lastMoving = moving;
  }
}

/**
 * Marks the batch's closing view right before its last step acts, so the closing snapshot can tell
 * that step's effect from what earlier steps or the app itself changed.
 */
async function markView(cache: SessionCache, app: App, options: SnapshotOptions) {
  const resolved = options.root ? await atPath(app, options.root) : undefined;
  if (options.root && !(resolved && identityMatches(resolved.element, options.root))) return;
  const walk = await walkElementTree({
    start: resolved?.element ?? app.asElement(),
    appPid: app.pid,
    startPath: [...(resolved?.path ?? [])],
    startClip: resolved?.window?.bounds ?? null,
    windowId: options.root?.windowId,
    options,
    started: performance.now() - WALK_BUDGET_MS + MARK_BUDGET_MS,
  });
  if (walk.unread || !walk.all.length) return;
  cache.mark = {
    hash: viewMark(walk.all),
    ...(walk.truncated ? { first: walk.all.length } : {}),
  };
}
/** An app answers slowly while it animates, and then it is changing anyway. */
const MARK_BUDGET_MS = 200;

/** Controls enough to work with; below this a picture says more than the tree. */
const FEW_CONTROLS = 4;
const isControl = (element: ElementTarget) =>
  element.editable || element.actions.includes("press") || element.role === "menu_item";

/** Reads an app as an agent sees it. */
export async function takeSnapshot(
  native: MacNative,
  camera: Camera,
  app: App,
  request: Extract<WorkerRequest, { kind: "snapshot" }>,
  stage: (value: FailureStage) => void,
  /** This view right before the batch's last step. */
  before?: BeforeMark,
): Promise<WorkerResponse> {
  const { options } = request;
  const captureOpts: CaptureOptions = {
    format: request.imageFormat ?? (request.autoImage ? "jpeg" : "png"),
    quality: request.imageQuality ?? 0.82,
    maxSide: request.maxImageSide ?? MAX_IMAGE_SIDE,
  };
  // Image-only fast path (e.g. computer_action with snapshot: "none" and includeImage: true):
  // skips the entire AX tree walk and menu enumeration.
  if (request.imageOnly && request.includeImage) {
    stage("capture");
    const frontmost = native.frontmostPid() === app.pid;
    const captured = await captureWindow(native, camera, app, undefined, captureOpts);
    if ("ok" in captured) return captured;
    return {
      ok: true,
      snapshot: {
        app: app.name,
        pid: app.pid,
        elements: [],
        truncated: false,
        offscreen: 0,
        frontmost,
        image: captured,
      },
    };
  }
  // The wait below counts against the walk budget, so the reply stays in time.
  const started = performance.now();
  // Electron web elements list press before this, so the check after the walk
  // never fires for them, yet pressing them does nothing until it is enabled.
  let justEnabledElectron = false;
  let electronDeadline = 0;
  if (native.isElectron(app.pid) && !native.webAccessibilityEnabled(app.pid)) {
    justEnabledElectron = true;
    electronDeadline = performance.now() + ELECTRON_SETTLE_MS;
    native.enableWebAccessibility(app.pid);
    await NodeTimersPromises.setTimeout(ELECTRON_POST_ENABLE_MS);
  }
  let window: WindowFrame | undefined;
  const walkOnce = async (): Promise<Walk> => {
    native.tree.sweep();
    const resolved = options.root ? await resolve(app, options.root) : undefined;
    if (options.root && !resolved) throw new RootGone();
    window = resolved?.window && { id: resolved.window.windowId, bounds: resolved.window.bounds };
    return walkElementTree({
      start: resolved?.element ?? app.asElement(),
      appPid: app.pid,
      startPath: [...(resolved?.path ?? [])],
      startClip: resolved?.window?.bounds ?? null,
      windowId: options.root?.windowId,
      options,
      // Each walk gets its own time, but the last one must still leave room for the reply.
      started: Math.min(performance.now(), started + WALKS_BUDGET_MS - WALK_BUDGET_MS),
    });
  };
  const wantsImage = request.includeImage && native.canCaptureScreen();
  const beginCapture = (frame: WindowFrame | undefined) => {
    const target = findWindow(native, app.pid, frame);
    return (
      target && {
        target,
        image: camera({ kind: "pixels", windowId: target.id, image: captureOpts }),
      }
    );
  };
  // Overlap the capture with the walk; a batch's closing capture waits until the app holds still.
  let capture =
    wantsImage && !options.root && !request.settle ? beginCapture(undefined) : undefined;
  let walk: Walk;
  let settled: NativeSnapshot["settled"];
  try {
    if (request.settle) {
      const { patienceMs, before: hash } = request.settle;
      const result = await settledWalk({
        walk: walkOnce,
        patienceMs,
        drawn: request.pointing === true,
        before: before ?? (hash === undefined ? undefined : { hash }),
      });
      walk = result.walk;
      settled = result.outcome;
    } else walk = await walkOnce();
    // Electron reflects AXEnhancedUserInterface=true before Chromium finishes rebuilding its
    // background web AX tree (~1-2 s). If web content hasn't populated yet, retry-walk until it does.
    while (
      justEnabledElectron &&
      (!walk.sawWebContent || !walk.sawWebPress) &&
      !walk.truncated &&
      !walk.more &&
      performance.now() < electronDeadline
    ) {
      capture = undefined;
      await NodeTimersPromises.setTimeout(ELECTRON_POST_ENABLE_MS);
      walk = await walkOnce();
    }
    // Chromium and WebKit list press and the other actions of web elements only
    // for an assistive app that asked for their enhanced interface. Ask once,
    // poll until enabled, then walk again.
    if (
      !justEnabledElectron &&
      walk.sawWebContent &&
      !walk.sawWebPress &&
      !walk.truncated &&
      !walk.more &&
      !native.webAccessibilityEnabled(app.pid)
    ) {
      capture = undefined;
      native.enableWebAccessibility(app.pid);
      const retryStarted = performance.now();
      const retryDeadline = retryStarted + WEB_RETRY_MAX_MS;
      while (performance.now() < retryDeadline) {
        await NodeTimersPromises.setTimeout(WEB_RETRY_POLL_MS);
        if (
          performance.now() - retryStarted >= WEB_RETRY_MIN_MS &&
          native.webAccessibilityEnabled(app.pid)
        )
          break;
      }
      walk = await walkOnce();
    }
  } catch (cause) {
    if (cause instanceof RootGone) return { ok: false, code: "target_changed" };
    throw cause;
  }
  // macOS can hold back every window of an app from a process that may not record the screen.
  if (
    !walk.firstWindow &&
    !options.root &&
    !native.canCaptureScreen() &&
    native.hasOnScreenWindow(app.pid)
  )
    throw Object.assign(new Error("Enable Screen Recording in System Settings"), {
      name: "PermissionDeniedError",
    });
  const menus = options.root ? undefined : agentMenuBarTitles(native.menuBarTitles(app.pid));
  const frontmost = native.frontmostPid() === app.pid;
  const frame = options.root ? window : (walk.firstWindow ?? undefined);
  const inFrame = (element: ElementTarget) =>
    frame?.id === undefined || element.windowId === undefined || element.windowId === frame.id;
  const controls = walk.all.filter((element) => isControl(element) && inFrame(element)).length;
  const late = NodeTimersPromises.setTimeout(EXTRA_PIXELS_MS, NO_PIXELS, { ref: false });
  const extraCamera: Camera = (wanted) => Promise.race([camera(wanted), late]);
  const wholeView =
    !options.root && !options.query && !options.roles?.length && options.offset === 0;
  const fewControls = wholeView && !walk.more && controls < FEW_CONTROLS;
  const pictureNeeded =
    frame !== undefined &&
    native.canCaptureScreen() &&
    (request.pointing === true || (request.autoImage === true && fewControls));
  let seen: readonly ElementTarget[] = [];
  if (
    request.seenText &&
    wholeView &&
    !walk.more &&
    !walk.truncated &&
    !walk.unread &&
    native.canCaptureScreen()
  ) {
    // One capture serves both the text and an image nothing has started on yet.
    const both = !capture && (request.includeImage || pictureNeeded) ? captureOpts : undefined;
    // An image that was asked for is worth waiting for, and brings the text along.
    const reader = both && request.includeImage ? camera : extraCamera;
    const read = await seenTextIn(native, reader, app.pid, frame, walk, both);
    seen = read.elements;
    if (both) capture = read.capture;
  }
  let image: NativeSnapshot["image"];
  if (request.includeImage || pictureNeeded) {
    stage("capture");
    const captured = await captureWindow(
      native,
      request.includeImage ? camera : extraCamera,
      app,
      { frame, exact: options.root !== undefined, started: capture },
      captureOpts,
    );
    // An image nobody asked for must not cost the agent its snapshot.
    if (!("ok" in captured)) image = captured;
    else if (request.includeImage) return captured;
  }
  return {
    ok: true,
    snapshot: {
      app: app.name,
      pid: app.pid,
      elements: [
        ...withWalkRecords(walk),
        ...seen.map((element, index) => ({
          ...element,
          ref: walk.elements.length + index + 1,
          path: [SEEN_TEXT_PATH + index],
        })),
      ],
      truncated: walk.truncated || walk.clipped || walk.unread,
      offscreen: walk.offscreen,
      frontmost,
      ...(walk.more ? { nextOffset: options.offset + walk.elements.length } : {}),
      ...(menus?.length ? { menus } : {}),
      ...(image ? { image } : {}),
      ...(image && !request.includeImage && fewControls ? { autoImage: true as const } : {}),
      mark: viewMark(walk.all),
      // Where accessibility shows next to nothing, no change there says nothing either.
      ...(settled && (settled !== "unchanged" || (controls >= FEW_CONTROLS && !request.pointing))
        ? { settled }
        : {}),
    },
  };
}

/** The walk's elements, where lookalikes name the record they belong to even if a filter left it out. */
function withWalkRecords({ elements, all, picked }: Walk): ElementTarget[] {
  const noted = withRecords(all);
  return elements.map((element, index) => {
    const record = noted[picked[index] ?? -1]?.record;
    return record ? { ...element, record } : element;
  });
}

/** The element a snapshot was asked to start from is no longer there. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- Never leaves takeSnapshot.
class RootGone extends Error {}

/** A window as accessibility describes it; `id` is missing where macOS would not say. */
type WindowFrame = { readonly id: number | undefined; readonly bounds: Rect | null };

/**
 * The on-screen window `frame` describes, by number. Two windows can share one frame, so without a
 * number a shared frame names neither. No frame means the app's front window.
 */
export function findWindow(
  native: Pick<MacNative, "windows">,
  pid: number,
  frame: WindowFrame | undefined,
): PointerWindow | undefined {
  const windows = native.windows(pid);
  if (frame?.id !== undefined) return windows.find((window) => window.id === frame.id);
  const normal = windows.filter((window) => window.layer === 0);
  const { bounds } = frame ?? { bounds: null };
  if (bounds) {
    const same = normal.filter((window) => sameWindowBounds(window.bounds, bounds));
    return same.length === 1 ? same[0] : undefined;
  }
  return normal.find((window) => !isTiny(window.bounds)) ?? normal[0];
}

// Roles that frame content or show it as pixels; an area only they cover may hold drawn text.
const FRAMES = new Set([
  "window",
  "dialog",
  "group",
  "generic",
  "unknown",
  "web_area",
  "split_group",
  "list",
  "table",
  "image",
  "tab_group",
]);

/** Reads text an app draws itself from the parts of its window that accessibility leaves empty. */
async function seenTextIn(
  native: MacNative,
  camera: Camera,
  pid: number,
  frame: WindowFrame | undefined,
  walk: Walk,
  image: CaptureOptions | undefined,
): Promise<{
  readonly elements: ElementTarget[];
  readonly capture?: { readonly target: PointerWindow; readonly image: Promise<WorkerResponse> };
}> {
  const window = frame && findWindow(native, pid, frame);
  if (!window) return { elements: [] };
  // What another window shows covers nothing in this one.
  const covered = walk.elements.flatMap((element) =>
    element.bounds &&
    !FRAMES.has(element.role) &&
    (element.windowId === undefined || element.windowId === window.id)
      ? [element.bounds]
      : [],
  );
  const regions = blindRegions(window.bounds, covered);
  if (regions.length === 0) return { elements: [] };
  const { lines, reply } = await readWindowText(camera, window, regions, image);
  const hidden = [...covered, ...walk.secureBounds];
  // The title bar shows the name the window is already listed by.
  const titles = walk.elements.flatMap(({ role, name }) =>
    role === "window" && name ? [name] : [],
  );
  const elements = lines
    .filter(
      (line) =>
        !hidden.some((rect) => within(centre(line.bounds), rect)) &&
        !titles.some((title) => sameSeenText(line.text, title)),
    )
    .slice(0, MAX_SEEN_TEXT)
    .map(({ text, bounds }) => ({
      ref: 0,
      role: SEEN_TEXT,
      name: text.slice(0, 200),
      value: null,
      description: null,
      enabled: true,
      editable: false,
      actions: [],
      states: [],
      depth: 1,
      path: [],
      stableId: null,
      bounds,
      windowId: window.id,
    }));
  return {
    elements,
    ...(image && reply.ok ? { capture: { target: window, image: Promise.resolve(reply) } } : {}),
  };
}
const MAX_SEEN_TEXT = 150;
/** Recognized text is in no tree, so it is listed after every window. */
const SEEN_TEXT_PATH = 100_000;

/** Recognizes the text of `regions`, given and returned in screen points. */
async function readWindowText(
  camera: Camera,
  window: PointerWindow,
  regions: readonly Rect[],
  image?: CaptureOptions,
): Promise<{
  readonly lines: Array<{ readonly text: string; readonly bounds: Rect }>;
  readonly reply: WorkerResponse;
}> {
  const { bounds } = window;
  const reply = await camera({
    kind: "pixels",
    windowId: window.id,
    ...(image ? { image } : {}),
    text: regions.map((region) => ({
      x: (region.x - bounds.x) / bounds.width,
      y: (region.y - bounds.y) / bounds.height,
      width: region.width / bounds.width,
      height: region.height / bounds.height,
    })),
  });
  const lines = ((reply.ok && reply.pixels?.lines) || []).map(({ text, box }) => ({
    text,
    bounds: {
      x: Math.round(bounds.x + box.x * bounds.width),
      y: Math.round(bounds.y + box.y * bounds.height),
      width: Math.max(1, Math.round(box.width * bounds.width)),
      height: Math.max(1, Math.round(box.height * bounds.height)),
    },
  }));
  return { lines, reply };
}

/**
 * Where recognized text is now. It has no element to check, so it is read again just before use
 * and must still be in its window with no other window of the app on top of it.
 */
async function findSeenText(
  native: MacNative,
  camera: Camera,
  pid: number,
  target: ElementTarget,
): Promise<
  { readonly window: PointerWindow; readonly point: Point; readonly bounds: Rect } | undefined
> {
  const window = native.windows(pid).find((candidate) => candidate.id === target.windowId);
  const { bounds, name } = target;
  if (!window || !bounds || !name || !native.canCaptureScreen()) return undefined;
  const reach = 24;
  const left = Math.max(window.bounds.x, bounds.x - reach);
  const top = Math.max(window.bounds.y, bounds.y - reach);
  const right = Math.min(window.bounds.x + window.bounds.width, bounds.x + bounds.width + reach);
  const bottom = Math.min(window.bounds.y + window.bounds.height, bounds.y + bounds.height + reach);
  if (right <= left || bottom <= top) return undefined;
  const { lines } = await readWindowText(camera, window, [
    { x: left, y: top, width: right - left, height: bottom - top },
  ]);
  const same = lines.filter((line) => sameSeenText(line.text, name));
  if (same.length !== 1) return undefined;
  const point = centre(same[0]!.bounds);
  const top_ = native.windows(pid).find((candidate) => within(point, candidate.bounds));
  return top_?.id === window.id ? { window, point, bounds: same[0]!.bounds } : undefined;
}

const centre = (rect: Rect): Point => ({
  x: rect.x + rect.width / 2,
  y: rect.y + rect.height / 2,
});

/**
 * Captures one window by its window-server id. This works while the window is
 * behind other apps' windows and never includes them.
 */
async function captureWindow(
  native: MacNative,
  camera: Camera,
  app: App,
  wanted:
    | {
        readonly frame: WindowFrame | undefined;
        /** A rooted snapshot's pixels must show the root's own window, never another one. */
        readonly exact: boolean;
        readonly started?:
          | {
              readonly target: PointerWindow;
              readonly image: Promise<WorkerResponse>;
            }
          | undefined;
      }
    | undefined,
  captureOpts: CaptureOptions,
): Promise<NonNullable<NativeSnapshot["image"]> | WorkerResponse> {
  if (!native.canCaptureScreen())
    return {
      ok: false,
      code: "permissions",
      detail: { stage: "capture", reason: "screen_recording_permission" },
    };
  let frame = wanted?.frame;
  if (!wanted) {
    const windows = (await app.children()).filter(isWindow);
    const first = windows.find(({ bounds }) => !isTiny(bounds)) ?? windows[0];
    frame = first && { id: first.windowId, bounds: first.bounds };
  }
  const match =
    findWindow(native, app.pid, frame) ??
    (wanted?.exact ? undefined : findWindow(native, app.pid, undefined));
  if (!match) return { ok: false, code: "capture_requires_foreground" };
  const early = wanted?.started;
  const taken =
    early && early.target.id === match.id && sameWindowBounds(early.target.bounds, match.bounds)
      ? await early.image
      : await camera({ kind: "pixels", windowId: match.id, image: captureOpts });
  if (!taken.ok) return taken;
  const image = taken.pixels?.image;
  if (!image) return { ok: false, code: "failed", detail: { stage: "capture", reason: "unknown" } };
  return { ...image, window: { id: match.id, bounds: match.bounds } };
}

// Agents write menu titles with straight quotes and spaces; macOS menus use typographic ones.
const menuTitle = (title: string | null) =>
  (title ?? "")
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(\.\.\.|…)$/, "")
    .trim()
    .toLowerCase();

/**
 * The menu bar an agent may use. The Apple menu runs system commands (System
 * Settings, Force Quit, Log Out, Lock Screen) and the application menu's
 * submenus (Services) run other apps, so neither is reachable from an
 * allowlisted app. AppKit always puts those two menus first.
 */
export function agentMenuBar(bar: readonly MenuItem[]): MenuItem[] {
  const [, application, ...rest] = bar;
  if (!application) return [];
  return [
    {
      ...application,
      children: () => application.children().filter((item) => !item.hasSubmenu()),
    },
    ...rest,
  ];
}

/** The menus agentMenuBar withholds, whose shortcuts must not be sent as keys either. */
export function systemMenus(bar: readonly MenuItem[]): MenuItem[] {
  const [apple, application] = bar;
  return [
    ...(apple ? [apple] : []),
    ...(application ? application.children().filter((item) => item.hasSubmenu()) : []),
  ];
}

/**
 * The enabled item within two levels below `items` whose key equivalent is `chord` with `mask`.
 * A chord on a key without a character, such as Escape, matches by virtual key code.
 */
export function findShortcut(
  items: readonly MenuItem[],
  chord: { readonly character: string | null; readonly keyCode: number },
  mask: number,
  depth = 0,
): MenuItem | undefined {
  for (const item of items) {
    const { shortcut } = item;
    if (
      item.enabled &&
      shortcut?.mask === mask &&
      (chord.character !== null
        ? shortcut.character === chord.character
        : shortcut.keyCode === chord.keyCode)
    )
      return item;
    if (depth < 2) {
      const found = findShortcut(item.children(), chord, mask, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

/** The item at `path` in an agent's menu bar, or why the path stopped. */
export function menuPathItem(
  bar: readonly MenuItem[],
  path: readonly string[],
): MenuItem | Extract<WorkerResponse, { ok: false }> {
  let items = bar;
  for (const [index, title] of path.entries()) {
    const item = items.find((candidate) => menuTitle(candidate.title) === menuTitle(title));
    if (index === path.length - 1 && item && !item.enabled)
      return { ok: false, code: "menu_item_disabled" };
    if (!item)
      return {
        ok: false,
        code: "menu_not_found",
        available: items
          .flatMap((candidate) =>
            candidate.title && candidate.enabled ? [candidate.title.slice(0, 80)] : [],
          )
          .slice(0, 40),
      };
    if (index === path.length - 1) return item;
    items = item.children();
  }
  return { ok: false, code: "menu_not_found" };
}

function pressMenuPath(native: MacNative, pid: number, path: readonly string[]): WorkerResponse {
  const item = menuPathItem(agentMenuBar(native.menuBar(pid)), path);
  if ("ok" in item) return item;
  return item.press() ? { ok: true, via: "menu" } : { ok: false, code: "failed" };
}

/** Whether a key only writes a character, rather than moving the focus or operating a control. */
const typesText = (key: string) => {
  const chord = parseKeyChord(key);
  return !!chord?.character && chord.character !== " " && !isShortcut(chord);
};

async function pressKey(
  native: Pick<MacNative, "menuBar" | "frontmostPid" | "postKey" | "keyTarget" | "layoutKeyCode">,
  pid: number,
  action: Extract<ComputerAction, { kind: "key" }>,
  input: ReturnType<typeof lastInput> = { sinceMs: Infinity, before: undefined },
): Promise<WorkerResponse> {
  const parsed = parseKeyChord(action.key);
  if (!parsed) return { ok: false, code: "unsupported_action" };
  const chord = {
    ...parsed,
    keyCode: (parsed.character && native.layoutKeyCode(parsed.character)) || parsed.keyCode,
  };
  // A bare character is text, which must not reach a password field any more than `type` does.
  if (!isShortcut(chord) && chord.character && (await passwordFocused(native, pid, input)))
    return PASSWORD_FIELD;
  if (isShortcut(chord)) {
    const bar = native.menuBar(pid);
    const mask = menuModifierMask(chord);
    // Posted keys still reach the Apple and Services menus (shift+cmd+q logs out).
    if (findShortcut(systemMenus(bar), chord, mask))
      return { ok: false, code: "unsupported_action" };
    // Background AppKit apps ignore posted command shortcuts, but their menu
    // items still run through accessibility. Shortcuts with no menu item fall
    // through to key events, which web and Electron content does handle.
    if (native.frontmostPid() !== pid) {
      const item = findShortcut(agentMenuBar(bar), chord, mask);
      if (item) {
        for (let index = 0; index < (action.repeat ?? 1); index++)
          if (!item.press()) return { ok: false, code: "failed" };
        return { ok: true, via: "menu" };
      }
    }
  }
  let flags = 0;
  for (const modifier of chord.modifiers) {
    flags |= parseKeyChord(`${modifier}+a`)!.flags;
    native.postKey(pid, modifierKeyCode(modifier), true, flags);
  }
  const repeat = action.repeat ?? 1;
  for (let index = 0; index < repeat; index++) {
    if (index > 0) await NodeTimersPromises.setTimeout(4);
    native.postKey(pid, chord.keyCode, true, chord.flags);
    native.postKey(pid, chord.keyCode, false, chord.flags);
  }
  for (const modifier of chord.modifiers.toReversed()) {
    flags &= ~parseKeyChord(`${modifier}+a`)!.flags;
    native.postKey(pid, modifierKeyCode(modifier), false, flags);
  }
  return { ok: true, via: "keyboard_event" };
}

const within = (point: Point, rect: Rect) =>
  point.x >= rect.x &&
  point.y >= rect.y &&
  point.x < rect.x + rect.width &&
  point.y < rect.y + rect.height;

// How long a background app gets to process a posted activation before input,
// and how long it settles before deactivation.
const ACTIVATION_SETTLE_MS = 45;
const DEACTIVATION_SETTLE_MS = 35;

export type ActiveLease = {
  readonly pid: number;
  readonly window: PointerWindow;
};

type LeaseNative = Pick<
  MacNative,
  "frontmostPid" | "postActivation" | "postKeyWindowClick" | "windows"
>;
/** The window level of open menus. */
const MENU_LAYER = 101;
const MENU_OPEN_MS = 200;
const hasOpenMenu = (native: Pick<MacNative, "windows">, pid: number) =>
  native.windows(pid).some((window) => window.layer === MENU_LAYER);

/**
 * Session-scoped virtual activation lease: keeps a background app's window
 * virtually active across consecutive steps of a batch so multi-step pointer
 * and keyboard sequences pay the activation/deactivation settle cost once
 * instead of on every step. The real front app is never told anything.
 */
export function makeActivationLease(
  sleep: (ms: number) => Promise<void> = (ms) => NodeTimersPromises.setTimeout(ms),
) {
  let held:
    | {
        readonly native: LeaseNative;
        readonly pid: number;
        window: PointerWindow;
      }
    | undefined;

  // Still to be told it is no longer active, in case this process is stopped meanwhile.
  let leaving: typeof held;
  const release = async (): Promise<boolean> => {
    const current = held;
    if (!current) return false;
    held = undefined;
    try {
      // Never deactivate an app that is currently the real frontmost app.
      if (current.native.frontmostPid() === current.pid) return false;
      leaving = current;
      await sleep(DEACTIVATION_SETTLE_MS);
      // Deactivating closes an open menu, which the next call is about to use.
      if (hasOpenMenu(current.native, current.pid)) return false;
      if (current.native.frontmostPid() !== current.pid) {
        current.native.postActivation(current.pid, current.window, false);
      }
      return true;
    } catch {
      return false;
    } finally {
      leaving = undefined;
    }
  };

  const acquire = async (
    native: LeaseNative,
    pid: number,
    window: PointerWindow | undefined,
  ): Promise<boolean> => {
    if (window === undefined) return false;
    if (native.frontmostPid() === pid) {
      if (held?.pid === pid) held = undefined;
      return false;
    }
    if (held && held.pid === pid && held.window.id === window.id) {
      held.window = window;
      return false;
    }
    if (held) await release();
    // Re-check after deactivation settle: the user may have brought `pid` forward meanwhile.
    if (native.frontmostPid() === pid) return false;
    native.postActivation(pid, window, true);
    native.postKeyWindowClick(pid, window);
    held = { native, pid, window };
    await sleep(ACTIVATION_SETTLE_MS);
    return true;
  };

  const invalidate = () => {
    held = undefined;
  };

  /** Releases the mouse button a gesture holds down. */
  let letGo: (() => void) | undefined;
  const pressing = (release: (() => void) | undefined) => {
    letGo = release;
  };

  /** Releases the button and deactivates at once, for a worker about to exit. */
  const abandon = () => {
    const release = letGo;
    letGo = undefined;
    release?.();
    const current = held ?? leaving;
    held = undefined;
    if (current && current.native.frontmostPid() !== current.pid)
      current.native.postActivation(current.pid, current.window, false);
  };

  return {
    current: (): ActiveLease | undefined =>
      held ? { pid: held.pid, window: held.window } : undefined,
    acquire,
    release,
    invalidate,
    pressing,
    abandon,
  };
}
export type ActivationLease = ReturnType<typeof makeActivationLease>;

type WorkerSession = {
  readonly keepLease: boolean;
  readonly cache: SessionCache;
  readonly lease: ActivationLease;
  readonly markSettled: () => void;
  readonly camera: Camera;
};

/**
 * Runs `post` under a virtual background activation lease so target windows accept
 * posted mouse/key input without raising. The front app is never notified.
 */
async function whileActive<A>(
  session: Pick<WorkerSession, "keepLease" | "lease" | "markSettled">,
  native: LeaseNative,
  pid: number,
  window: PointerWindow | undefined,
  post: () => Promise<A>,
): Promise<A> {
  await session.lease.acquire(native, pid, window);
  try {
    return await post();
  } finally {
    if (!session.keepLease) {
      const released = await session.lease.release();
      if (released) session.markSettled();
    }
  }
}

/** Spacing before posting `transition` (after index 0). */
export function transitionDelayMs(transition: Transition): number {
  if (transition.kind === "drag") return 8;
  if (transition.kind === "down" && transition.clickState > 1) return 20;
  return 10;
}

/** Posts pointer transitions to the app one by one, paced smoothly. */
export const postTransitions = (
  session: Pick<WorkerSession, "keepLease" | "lease" | "markSettled">,
  native: LeaseNative & Pick<MacNative, "postMouse">,
  pid: number,
  window: PointerWindow,
  transitions: readonly Transition[],
) =>
  whileActive(session, native, pid, window, async () => {
    for (const [index, transition] of transitions.entries()) {
      if (index > 0) await NodeTimersPromises.setTimeout(transitionDelayMs(transition));
      native.postMouse(pid, window, transition.point, transition);
      const { kind, point } = transition;
      if (kind === "up") session.lease.pressing(undefined);
      else if (kind !== "move")
        session.lease.pressing(() =>
          native.postMouse(pid, window, point, { ...transition, kind: "up" }),
        );
    }
    // A context menu opens a moment later and must still find its app active.
    if (transitions.at(-1)?.button === "right")
      for (let waited = 0; waited < MENU_OPEN_MS && !hasOpenMenu(native, pid); waited += 20)
        await NodeTimersPromises.setTimeout(20);
  });

/**
 * The window to make key before posting keys to an element of `window`, or
 * undefined when the app already sends keys there. Making a window key takes
 * a click, which would also close a popover or menu the app has open.
 */
const keyWindowFor = (
  native: MacNative,
  pid: number,
  window: Element | undefined,
  lease: ActivationLease,
): PointerWindow | undefined => {
  if (!window || native.frontmostPid() === pid) return undefined;
  const target = findWindow(native, pid, { id: window.windowId, bounds: window.bounds });
  const held = lease.current();
  // While the lease lasts the app calls this window active, which ends with the lease.
  if (held && held.pid === pid && held.window.id === target?.id) return target;
  return window.active ? undefined : target;
};

/**
 * Breaks a scroll delta into 12–16 ease-out cubic 60Hz micro-wheel frames (~190–256 ms)
 * whose integer deltas sum exactly to `(Math.round(dx), Math.round(dy))`.
 */
export function smoothScrollFrames(
  dx: number,
  dy: number,
): ReadonlyArray<{ readonly dx: number; readonly dy: number; readonly delayMs: number }> {
  const totalX = Math.round(dx);
  const totalY = Math.round(dy);
  if (totalX === 0 && totalY === 0) return [];
  const mag = Math.hypot(totalX, totalY);
  const steps = Math.max(12, Math.min(16, Math.round(11 + mag / 180)));
  const frameDelayMs = 16;
  const frames: Array<{ readonly dx: number; readonly dy: number; readonly delayMs: number }> = [];
  let prevX = 0;
  let prevY = 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = 1 - (1 - t) * (1 - t) * (1 - t);
    const nextX = i === steps ? totalX : Math.round(totalX * eased);
    const nextY = i === steps ? totalY : Math.round(totalY * eased);
    const stepX = nextX - prevX;
    const stepY = nextY - prevY;
    prevX = nextX;
    prevY = nextY;
    if (stepX !== 0 || stepY !== 0) {
      frames.push({ dx: stepX, dy: stepY, delayMs: frameDelayMs });
    }
  }
  return frames;
}

/**
 * Picks the app's key window for untargeted keyboard input (such as untargeted `type`),
 * reusing any active lease first so background apps never drop keystrokes.
 */
function keyWindowForApp(
  native: Pick<MacNative, "frontmostPid" | "windows"> & {
    readonly focusedWindowBounds?: (pid: number) => Rect | null;
  },
  pid: number,
  lease: ActivationLease,
): PointerWindow | undefined {
  if (native.frontmostPid() === pid) return undefined;
  const current = lease.current();
  if (current && current.pid === pid) return current.window;
  const windows = native.windows(pid).filter((item) => item.layer === 0);
  if (windows.length === 0) return undefined;
  const focusedBounds = native.focusedWindowBounds?.(pid);
  if (focusedBounds) {
    const matched = windows.find((item) => sameWindowBounds(item.bounds, focusedBounds));
    if (matched) return { id: matched.id, bounds: matched.bounds };
  }
  const top = windows[0]!;
  return { id: top.id, bounds: top.bounds };
}

/**
 * Delivers a pointer-only step on an element to the app in the background:
 * through the pressable element at the point for a single left click, else as
 * pointer events posted to the app and addressed to `window`. The app stays
 * where it is and the user's pointer never moves.
 */
async function postPointer(
  session: WorkerSession,
  native: MacNative,
  pid: number,
  window: PointerWindow,
  point: Point,
  action:
    | { readonly kind: "move" }
    | { readonly kind: "click"; readonly button: "left" | "right"; readonly count: 1 | 2 }
    | {
        readonly kind: "scroll";
        readonly dx: number;
        readonly dy: number;
        readonly smooth?: boolean;
      },
  pressFirst = true,
): Promise<WorkerResponse> {
  if (pressFirst && action.kind === "click" && action.button === "left" && action.count === 1) {
    const pressed = native.pressAt(pid, point, window);
    if (pressed === "pressed") return { ok: true, via: "accessibility" };
    if (pressed === "uncertain") return UNCONFIRMED;
  }
  if (action.kind === "scroll") {
    if (action.smooth) {
      const frames = smoothScrollFrames(action.dx, action.dy);
      await whileActive(session, native, pid, window, async () => {
        native.postMouse(pid, window, point, { kind: "move", button: "left", clickState: 0 });
        for (let i = 0; i < frames.length; i++) {
          if (i > 0) await NodeTimersPromises.setTimeout(frames[i]!.delayMs);
          native.postScroll(pid, window, point, wheelDeltas(frames[i]!.dx, frames[i]!.dy));
        }
      });
      session.markSettled();
      return { ok: true, via: "pointer_event" };
    }
    native.postMouse(pid, window, point, { kind: "move", button: "left", clickState: 0 });
    native.postScroll(pid, window, point, wheelDeltas(action.dx, action.dy));
    return { ok: true, via: "pointer_event" };
  }
  await postTransitions(
    session,
    native,
    pid,
    window,
    action.kind === "click"
      ? clickTransitions(point, action.button, action.count)
      : [{ kind: "move", button: "left", clickState: 0, point }],
  );
  return { ok: true, via: "pointer_event" };
}

/**
 * Runs real pointer input at `points` only when the app is already frontmost
 * and owns every target point.
 */
async function runPointer(
  native: MacNative,
  session: WorkerSession,
  request: Extract<WorkerRequest, { kind: "action" }>,
  points: readonly Point[],
  gesture: (input: ReturnType<Xa11y["inputSim"]>) => Promise<void>,
): Promise<WorkerResponse> {
  await session.lease.release();
  const lead = points[0];
  const owned = () => points.every((point) => native.pidAt([point.x, point.y]) === request.pid);
  if (!lead || native.frontmostPid() !== request.pid || !owned())
    return { ok: false, code: "input_requires_foreground" };
  // Real pointer input is the one thing still done through xa11y, loaded only when it is asked for.
  const input = (requireNative("@crowecawcaw/xa11y") as Xa11y).inputSim();
  await input.moveTo([lead.x, lead.y]);
  await NodeTimersPromises.setTimeout(POINTER_LEAD_MS);
  if (native.frontmostPid() !== request.pid || !owned())
    return { ok: false, code: "input_requires_foreground" };
  const action = request.action;
  const release =
    action.kind === "click" || action.kind === "click_at"
      ? { button: action.button, count: action.count }
      : action.kind === "drag"
        ? { button: "left" as const, count: 1 }
        : undefined;
  const before = release && native.pointerReleaseCount(release.button);
  await gesture(input);
  // xa11y resolves after posting events, before macOS delivers them; wait for mouse-up.
  if (release && before !== undefined) {
    const deadline = performance.now() + 1_000;
    while ((native.pointerReleaseCount(release.button) - before) >>> 0 < release.count) {
      if (performance.now() >= deadline) throw new Error("Pointer release was not delivered");
      await NodeTimersPromises.setTimeout(10);
    }
    session.markSettled();
  }
  return { ok: true, via: "pointer" };
}

const NOT_VISIBLE: WorkerResponse = {
  ok: false,
  code: "input_requires_foreground",
  detail: { stage: "action", reason: "not_visible" },
};

/** Where a pointer gesture starts or ends, and the window that gets it. */
type Spot = { readonly window: PointerWindow; readonly point: Point };

const REST_POLL_MS = 30;
const REST_MAX_MS = 600;
/**
 * A popover once it is on screen and has stopped growing. Its elements report their final places
 * from the start, while macOS scales the window, so an earlier click lands on something else.
 */
export async function windowAtRest(
  native: Pick<MacNative, "windows">,
  pid: number,
  id: number,
  sleep: (ms: number) => Promise<unknown> = NodeTimersPromises.setTimeout,
): Promise<PointerWindow | undefined> {
  const read = () => native.windows(pid).find((window) => window.id === id);
  const near = (a: number, b: number) => Math.abs(a - b) <= 2;
  let last = read();
  for (let waited = 0; waited < REST_MAX_MS; waited += REST_POLL_MS) {
    await sleep(REST_POLL_MS);
    const now = read();
    if (
      last &&
      now &&
      near(now.bounds.x, last.bounds.x) &&
      near(now.bounds.y, last.bounds.y) &&
      near(now.bounds.width, last.bounds.width) &&
      near(now.bounds.height, last.bounds.height)
    )
      return now;
    last = now;
  }
  return last;
}

/** The centre of what shows of an element, as a page or list can be far taller than its window. */
async function visibleSpotOn(
  native: MacNative,
  pid: number,
  place: Resolved,
): Promise<Spot | undefined> {
  const { element, window } = place;
  // A popover is part of its window's tree but is drawn, and takes events, in a window of its own.
  const own = element.windowId;
  const target =
    own !== undefined && own !== window?.windowId
      ? await windowAtRest(native, pid, own)
      : window && findWindow(native, pid, { id: window.windowId, bounds: window.bounds });
  const frame = target?.id === own ? target?.bounds : window?.bounds;
  let shown = element.bounds && frame ? intersect(element.bounds, frame) : null;
  let ancestor = await element.parent();
  for (let level = 0; shown && ancestor && level < MAX_DEPTH; level++) {
    // A sheet or popover reaches past what it came from.
    if (isWindow(ancestor) || floats(String(ancestor.raw.ax_role ?? ""))) break;
    if (ancestor.raw.ax_role === "AXScrollArea" && ancestor.bounds)
      shown = intersect(shown, ancestor.bounds);
    ancestor = await ancestor.parent();
  }
  return target && shown ? { window: target, point: centre(shown) } : undefined;
}

/** Pointer gestures at capture pixels, on recognized text, and drags between any of these. */
async function pointerGesture(
  native: MacNative,
  session: WorkerSession,
  app: App,
  request: Extract<WorkerRequest, { kind: "action" }>,
  source: Spot | undefined,
): Promise<WorkerResponse> {
  const { action, screen } = request;
  let captured: PointerWindow | undefined;
  if (screen) {
    // Capture pixels are only meaningful while the window has not moved or resized.
    const live = native.windows(app.pid).find((item) => item.id === screen.window.id);
    if (!live || !sameWindowBounds(live.bounds, screen.window.bounds))
      return { ok: false, code: "target_changed" };
    for (const point of [screen.from, screen.to])
      if (point && !within(point, live.bounds)) return { ok: false, code: "target_changed" };
    captured = { id: live.id, bounds: live.bounds };
  }
  const pixel = (point: Point | undefined): Spot | undefined =>
    point && captured && { window: captured, point };
  const foreground = "foreground" in action && action.foreground === true;
  if (action.kind !== "drag") {
    const spot = source ?? pixel(screen?.to);
    if (!spot) return { ok: false, code: "unsupported_action" };
    const { window, point } = spot;
    switch (action.kind) {
      case "click":
      case "click_at":
        if (foreground)
          return runPointer(native, session, request, [point], async (input) => {
            await input.click([point.x, point.y], { button: action.button, count: action.count });
          });
        // Never an accessibility press: it would land at the element's centre, not the point.
        await postTransitions(
          session,
          native,
          app.pid,
          window,
          clickTransitions(point, action.button, action.count),
        );
        return { ok: true, via: "pointer_event" };
      case "move":
      case "move_at":
        if (foreground) return runPointer(native, session, request, [point], async () => undefined);
        await postTransitions(session, native, app.pid, window, [
          { kind: "move", button: "left", clickState: 0, point },
        ]);
        return { ok: true, via: "pointer_event" };
      case "scroll":
      case "scroll_at":
        return postPointer(session, native, app.pid, window, point, { ...action, kind: "scroll" });
      default:
        return { ok: false, code: "unsupported_action" };
    }
  }
  const from = source ?? pixel(screen?.from);
  let to = pixel(screen?.to);
  if (request.drop?.role === SEEN_TEXT)
    to = await findSeenText(native, session.camera, app.pid, request.drop);
  else if (request.drop || request.dropQuery) {
    const drop = await locate(app, request.drop ?? null, request.dropQuery);
    if (drop.status !== "found") return missing(drop.status);
    to = await visibleSpotOn(native, app.pid, drop.resolved);
  }
  if (!from || !to) return { ok: false, code: "input_requires_foreground" };
  if (!foreground) {
    // Posted events are all addressed to one window, so a drag into another needs real input.
    if (to.window.id !== from.window.id) return { ok: false, code: "input_requires_foreground" };
    await postTransitions(
      session,
      native,
      app.pid,
      from.window,
      dragTransitions(from.point, to.point),
    );
    return { ok: true, via: "pointer_event" };
  }
  const end = to.point;
  return runPointer(native, session, request, [from.point, end], async () => {
    const steps = Math.max(
      8,
      Math.min(25, Math.ceil(Math.hypot(end.x - from.point.x, end.y - from.point.y) / 24)),
    );
    let at = from.point;
    native.postDrag(at, "down");
    session.lease.pressing(() => native.postDrag(at, "up"));
    try {
      for (let step = 1; step <= steps; step++) {
        await NodeTimersPromises.setTimeout(8);
        at = {
          x: from.point.x + ((end.x - from.point.x) * step) / steps,
          y: from.point.y + ((end.y - from.point.y) * step) / steps,
        };
        native.postDrag(at, "move");
      }
    } finally {
      session.lease.pressing(undefined);
      native.postDrag(at, "up");
    }
  });
}

const encloses = (outer: Rect, inner: Rect) =>
  inner.x >= outer.x - 1 &&
  inner.y >= outer.y - 1 &&
  inner.x + inner.width <= outer.x + outer.width + 1 &&
  inner.y + inner.height <= outer.y + outer.height + 1;

/**
 * Whether keys posted now would reach the element at `bounds`. Apps can accept a focus request and
 * keep the caret in another field, and some put it in an inner field of the target. An app that
 * reports no focused element at all gets the benefit of the doubt.
 */
export const keysReach = (
  focused: { readonly bounds: Rect | null; readonly secure: boolean } | undefined,
  bounds: Rect | null,
): boolean =>
  focused === undefined ||
  (!focused.secure && (!focused.bounds || !bounds || encloses(bounds, focused.bounds)));

/** Waits briefly for the app to move focus to the element at `bounds`. */
async function focusArrived(
  native: Pick<MacNative, "keyTarget">,
  pid: number,
  bounds: Rect | null,
): Promise<boolean> {
  const deadline = performance.now() + FOCUS_TIMEOUT_MS;
  while (true) {
    if (keysReach(native.keyTarget(pid), bounds)) return true;
    if (performance.now() >= deadline) return false;
    await NodeTimersPromises.setTimeout(FOCUS_SETTLE_MS);
  }
}

/** Focuses `element` before keys are posted. False stops the step so keys never reach another field. */
async function focusElement(
  native: Pick<MacNative, "keyTarget">,
  pid: number,
  element: Element,
): Promise<boolean> {
  if (element.holdsFocus()) return true;
  await element.focus();
  await NodeTimersPromises.setTimeout(FOCUS_SETTLE_MS);
  return element.holdsFocus() || focusArrived(native, pid, element.bounds);
}

/**
 * Whether a type step changed a field that read `before` and now reads
 * `after`. A value the app does not report cannot be checked, so it counts.
 * Keys that replace `selected` with the same text leave the value as it was.
 */
export function typeTookEffect(
  before: string | null,
  after: string | null,
  text: string,
  replace: boolean,
  selected: string | null = null,
): boolean {
  if (after === null) return true;
  if (replace ? after === text : text === "" || selected === text) return true;
  return after !== before;
}

/**
 * The field's value once typed input has fully arrived. Apps take posted keys at their own pace,
 * so a prefix of the expected text is still arriving however long it holds still, while a value
 * the app reformatted (a phone number, a capital) counts once it stops changing.
 * `complete` is false when time ran out with the text still on its way.
 */
export async function settledValue(params: {
  readonly read: () => string | null | Promise<string | null>;
  readonly before: string | null;
  readonly text: string;
  readonly replace: boolean;
  readonly selected: string | null;
  readonly pollMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<{
  readonly value: string | null;
  readonly waited: boolean;
  readonly complete: boolean;
}> {
  const { read, before, text, replace, selected, pollMs } = params;
  const sleep = params.sleep ?? ((ms: number) => NodeTimersPromises.setTimeout(ms));
  const expected = replace
    ? text
    : before !== null && (selected === null || selected === "")
      ? before + text
      : null;
  let value = await read();
  if (value === expected && expected !== null) return { value, waited: false, complete: true };
  if (!replace && text === "") return { value, waited: false, complete: true };
  if (replace && before === null && value === null) return { value, waited: false, complete: true };
  // Inserted in the middle of a field, the text never matches before + text, so compare length too.
  const arriving = (now: string | null) =>
    now !== null &&
    !replace &&
    before !== null &&
    now.length > before.length &&
    now.length < before.length + text.length - (selected?.length ?? 0) &&
    (expected === null || expected.startsWith(now));
  let waited = 0;
  let still = 0;
  while (waited < (value === before ? TYPE_SETTLE_MS : TYPE_TIMEOUT_MS)) {
    const started = performance.now();
    await sleep(pollMs);
    const next = await read();
    // A slow app takes longer to answer than to wait for.
    waited += Math.max(pollMs, performance.now() - started);
    if (expected !== null && next === expected)
      return { value: next, waited: true, complete: true };
    still = next === value ? still + pollMs : 0;
    value = next;
    if (value !== before && still >= TYPE_STABLE_MS && !arriving(value))
      return { value, waited: true, complete: true };
  }
  return { value, waited: true, complete: !arriving(value) };
}

const PASSWORD_FIELD: WorkerResponse = {
  ok: false,
  code: "unsupported_action",
  detail: { stage: "action", reason: "password_field" },
};
/**
 * How long the focus must hold still once a key or click moved it. One that has not moved yet may
 * still do so until `FOCUS_STILL_MAX_MS` after the input.
 */
const FOCUS_STILL_MS = 90;
const FOCUS_STILL_MAX_MS = 400;

/**
 * Whether keys posted now go to a password field. A Tab or click sent just before is still on its
 * way to the app, so this waits until the focus has stopped moving.
 */
export async function passwordFocused(
  native: Pick<MacNative, "keyTarget">,
  pid: number,
  input: { readonly sinceMs: number; readonly before: KeyTarget },
  sleep: (ms: number) => Promise<void> = (ms) => NodeTimersPromises.setTimeout(ms),
): Promise<boolean> {
  let target = native.keyTarget(pid);
  let still = 0;
  for (let since = input.sinceMs; since < FOCUS_STILL_MAX_MS; since += FOCUS_SETTLE_MS) {
    if (target?.secure) return true;
    if (still >= FOCUS_STILL_MS && input.before && !sameKeyTarget(target, input.before)) break;
    await sleep(FOCUS_SETTLE_MS);
    const next = native.keyTarget(pid);
    still = sameKeyTarget(next, target) ? still + FOCUS_SETTLE_MS : 0;
    target = next;
  }
  return target?.secure === true;
}
const sameKeyTarget = (a: KeyTarget, b: KeyTarget) =>
  a?.secure === b?.secure && sameBounds(a?.bounds ?? null, b?.bounds ?? null);
/** What the last input of the batch can still do to the focus. */
const lastInput = (cache: SessionCache) => ({
  sinceMs: performance.now() - cache.inputAt,
  before: cache.focusBefore,
});

const MOVES_FOCUS = /[\t\r\n]/;

/**
 * Posts `text` to the app's focused element as one key press per character. False when a Tab or
 * Return in it moved the focus to a password field, where the rest must not go.
 * When `typingDelayMs > 0`, paces characters naturally with slight organic cadence;
 * when `0` (default), posts in an instant burst with zero awaits.
 */
export async function postText(
  native: Pick<MacNative, "postKey" | "keyTarget">,
  pid: number,
  text: string,
  typingDelayMs = 0,
  sleep: (ms: number) => Promise<void> = (ms) => NodeTimersPromises.setTimeout(ms),
): Promise<boolean> {
  let index = 0;
  let previous = "";
  let from: KeyTarget;
  // Keys that left the focus in place once, as Return does in a text area, need no more waiting.
  const staying = new Set<string>();
  for (const character of text) {
    if (index > 0 && typingDelayMs > 0) {
      const jitter = (((index * 17) % 7) - 3) * 0.05;
      await sleep(Math.max(1, Math.round(typingDelayMs * (1 + jitter))));
    }
    if (MOVES_FOCUS.test(previous)) {
      const sinceMs = staying.has(previous) ? Infinity : 0;
      if (await passwordFocused(native, pid, { sinceMs, before: from }, sleep)) return false;
      const bounds = native.keyTarget(pid)?.bounds;
      if (bounds && from?.bounds && sameBounds(bounds, from.bounds)) staying.add(previous);
      else staying.delete(previous);
    }
    if (MOVES_FOCUS.test(character)) from = native.keyTarget(pid);
    const key = textKey(character);
    native.postKey(pid, key.keyCode, true, 0, key.text);
    native.postKey(pid, key.keyCode, false, 0, key.text);
    previous = character;
    index++;
  }
  return true;
}

/**
 * Replacing sets the value through accessibility. Inserting types real keys, which web apps need
 * to see. Keys already posted may still be queued in the app, so text that does not show up is
 * reported, never inserted a second time.
 */
async function typeText(
  session: WorkerSession,
  native: MacNative,
  pid: number,
  { element, window }: Resolved,
  action: Extract<ComputerAction, { kind: "type" }>,
): Promise<WorkerResponse> {
  const before = element.readValue();
  const took = async (selected: string | null = null) => {
    const { value, waited, complete } = await settledValue({
      read: () => element.readValue(),
      before,
      text: action.text,
      replace: action.replace,
      selected,
      pollMs: TYPE_POLL_MS,
    });
    if (waited) session.markSettled();
    return complete && typeTookEffect(before, value, action.text, action.replace, selected);
  };
  const webKit = !element.chromium && (await insideWebArea(element));
  const put = async (text: string) => {
    if (webKit) await element.focus().catch(() => undefined);
    await element.setValue(text);
    // WebKit takes a value only once the field has the focus, which comes a moment later.
    for (let tries = 0; webKit && text !== before && tries < WEB_VALUE_TRIES; tries++) {
      await NodeTimersPromises.setTimeout(WEB_VALUE_MS);
      if (element.readValue() !== before) return;
      await element.setValue(text);
    }
  };
  if (action.replace) {
    await put(action.text);
    return (await took()) ? { ok: true, via: "accessibility" } : UNCONFIRMED;
  }
  // WebKit drops keys posted to an app in the background; Chromium and AppKit take them.
  if (before !== null && webKit && native.frontmostPid() !== pid) {
    await put(before + action.text);
    return (await took("")) ? { ok: true, via: "accessibility" } : UNCONFIRMED;
  }
  const keyWindow = keyWindowFor(native, pid, window, session.lease);
  return whileActive(session, native, pid, keyWindow, async () => {
    if (!(await focusElement(native, pid, element).catch(() => false))) {
      // No key was posted, so inserting through accessibility cannot repeat anything.
      await element.typeText(action.text);
      return (await took()) ? { ok: true, via: "accessibility" } : UNCONFIRMED;
    }
    // Focus can stay on another field, so trust a selection only where the target's value is.
    const focus = native.focusedText(pid);
    const selected = focus?.value === before ? focus.selected : null;
    if (!(await postText(native, pid, action.text, action.typingDelayMs ?? 0)))
      return PASSWORD_FIELD;
    if (action.typingDelayMs && action.typingDelayMs > 0 && action.text.length > 0)
      session.markSettled();
    return (await took(selected)) ? { ok: true, via: "keyboard_event" } : UNCONFIRMED;
  });
}

/** Keys would have gone to another element, so none were posted. */
const NOT_FOCUSED: WorkerResponse = {
  ok: false,
  code: "unsupported_action",
  detail: { stage: "action", reason: "not_focused" },
};

const missing = (reason: Exclude<Lookup<Element>["status"], "found">): WorkerResponse => ({
  ok: false,
  code: "target_changed",
  detail: { stage: "action", reason },
});

/** The live element a step means: the one its snapshot showed, or the one with that name now. */
async function locate(
  app: App,
  target: ElementTarget | null,
  query: DynamicTargetQuery | undefined,
  hidden = true,
  typed?: ReadonlyMap<string, string>,
): Promise<Lookup<Element>> {
  if (target) {
    const resolved = await resolve(app, target, typed);
    if (resolved)
      return resolved.element.enabled
        ? { status: "found", resolved, target }
        : { status: "target_disabled" };
    // The name alone could mean another row's control.
    if (target.record) return { status: "target_missing" };
  }
  return query ? resolveByQuery(app, query, hidden) : { status: "target_missing" };
}

const SHEET_OPENS_MS = 500;
/**
 * Keeps looking for up to `waitMs` while a named control is not there yet or is greyed out.
 * A snapshot's element that is gone stays gone.
 */
async function locateWithin(
  native: MacNative,
  { notHidden, typed, inputAt }: SessionCache,
  app: App,
  request: Extract<WorkerRequest, { kind: "action" }>,
): Promise<Lookup<Element>> {
  const deadline = performance.now() + (request.waitMs ?? 0);
  const { targetQuery } = request;
  const name = targetQuery && JSON.stringify([targetQuery.name, targetQuery.role]);
  while (true) {
    const started = performance.now();
    const hidden = name !== undefined && !notHidden.has(name);
    const found = await locate(app, request.target, targetQuery, hidden, typed);
    if (hidden && found.status === "target_missing") notHidden.add(name);
    const waited = performance.now() - inputAt;
    if (request.again && found.status === "found" && !found.inFront && waited < SHEET_OPENS_MS) {
      native.tree.sweep();
      await NodeTimersPromises.setTimeout(pollDelay(performance.now() - started));
      continue;
    }
    const worthWaiting =
      found.status === "target_disabled" ||
      (found.status === "target_missing" && request.targetQuery && !request.target?.record);
    const pause = pollDelay(performance.now() - started);
    if (!worthWaiting || performance.now() + pause > deadline) return found;
    native.tree.sweep();
    await NodeTimersPromises.setTimeout(pause);
  }
}

/** Runs one step of a batch. */
export async function act(
  native: MacNative,
  session: WorkerSession,
  app: App,
  request: Extract<WorkerRequest, { kind: "action" }>,
): Promise<WorkerResponse> {
  const { action, markBefore } = request;
  const { cache } = session;
  const aboutToAct = async () => {
    if (markBefore) await markView(cache, app, markBefore);
  };
  switch (action.kind) {
    case "wait":
      session.markSettled();
      return { ok: true };
    case "wait_for": {
      const result = await waitForElement({
        root: () => app.asElement(),
        appPid: app.pid,
        criteria: action,
        sweep: () => native.tree.sweep(),
      });
      if (result.ok) session.markSettled();
      return result;
    }
    case "stage": {
      await aboutToAct();
      const staged = native.stageWindow(app.pid, action);
      if (!staged) return { ok: false, code: "target_changed" };
      session.markSettled();
      return { ok: true, via: "accessibility", targetBounds: staged.bounds };
    }
    case "menu":
      await aboutToAct();
      return pressMenuPath(native, app.pid, action.path);
    case "click_at":
    case "move_at":
    case "scroll_at":
      await aboutToAct();
      return pointerGesture(native, session, app, request, undefined);
  }
  if (action.kind === "scroll" && action.until !== undefined)
    return scrollUntil(native, session, app, request, action);
  if (request.target?.role === SEEN_TEXT) {
    await aboutToAct();
    const seen = await findSeenText(native, session.camera, app.pid, request.target);
    if (!seen) return missing("target_missing");
    const response = await pointerGesture(native, session, app, request, seen);
    return response.ok ? { ...response, targetBounds: seen.bounds } : response;
  }
  if (!request.target && !request.targetQuery) {
    await aboutToAct();
    if (action.kind === "key") return pressKey(native, app.pid, action, lastInput(session.cache));
    if (action.kind === "drag") return pointerGesture(native, session, app, request, undefined);
    // Like press: keys go to whatever has focus, inside whileActive so background apps
    // never drop keystrokes. A value can only be replaced on a target.
    if (action.kind !== "type" || action.replace) return { ok: false, code: "unsupported_action" };
    return whileActive(
      session,
      native,
      app.pid,
      keyWindowForApp(native, app.pid, session.lease),
      async () => {
        // Tab or a click can have moved focus to a password field, which agents never fill.
        if (await passwordFocused(native, app.pid, lastInput(session.cache))) return PASSWORD_FIELD;
        if (!(await postText(native, app.pid, action.text, action.typingDelayMs ?? 0)))
          return PASSWORD_FIELD;
        if (action.typingDelayMs) session.markSettled();
        return { ok: true, via: "keyboard_event" };
      },
    );
  }
  let found = await locateWithin(native, session.cache, app, request);
  if (found.status === "found" && markBefore) {
    await aboutToAct();
    // The app may have changed while its view was read.
    found = await locate(app, found.target, request.targetQuery, true, cache.typed);
  }
  if (found.status !== "found") return missing(found.status);
  const said = action.kind === "type" ? recordText(found.resolved.element) : undefined;
  const response = await actOn(native, session, app, request, found.resolved, found.target);
  if (said !== undefined && response.ok) {
    const says = found.resolved.element.readValue()?.slice(0, 80) ?? "";
    for (const [first, last] of cache.typed) if (last === said) cache.typed.set(first, says);
    cache.typed.set(said, says);
  }
  const { bounds } = found.resolved.element;
  return response.ok && !request.target && bounds && !response.targetBounds
    ? { ...response, targetBounds: bounds }
    : response;
}

/** Runs one step on the live element it was planned for. */
async function actOn(
  native: MacNative,
  session: WorkerSession,
  app: App,
  request: Extract<WorkerRequest, { kind: "action" }>,
  resolved: Resolved,
  target: ElementTarget,
): Promise<WorkerResponse> {
  const { action } = request;
  const { element, window } = resolved;
  const keyWindow = () => keyWindowFor(native, app.pid, window, session.lease);
  if (action.kind === "drag") {
    const from = await visibleSpotOn(native, app.pid, resolved);
    return from
      ? pointerGesture(native, session, app, request, from)
      : { ok: false, code: "input_requires_foreground" };
  }
  if (action.kind === "key")
    return whileActive(session, native, app.pid, keyWindow(), async () =>
      (await focusElement(native, app.pid, element))
        ? pressKey(native, app.pid, action)
        : NOT_FOCUSED,
    );
  if (action.kind === "type") {
    if (element.editable) return typeText(session, native, app.pid, resolved, action);
    if (action.replace) return { ok: false, code: "unsupported_action" };
    // Some fields, such as Slack's search box, take keys but not accessibility text.
    return whileActive(session, native, app.pid, keyWindow(), async () => {
      if (!(await focusElement(native, app.pid, element))) return NOT_FOCUSED;
      if (!(await postText(native, app.pid, action.text, action.typingDelayMs ?? 0)))
        return PASSWORD_FIELD;
      if (action.typingDelayMs) session.markSettled();
      return { ok: true, via: "keyboard_event" };
    });
  }
  if (
    action.kind !== "press" &&
    action.kind !== "click" &&
    action.kind !== "move" &&
    action.kind !== "scroll" &&
    action.kind !== "perform"
  )
    return { ok: false, code: "unsupported_action" };
  // A custom action's display title is known only once a named element is found.
  const step =
    action.kind === "perform"
      ? { ...action, action: listedAction(element.actions, action.action) ?? action.action }
      : action;
  // foreground: true asks for the real pointer, so it skips accessibility shortcuts.
  const foreground = "foreground" in step && step.foreground === true;
  const smoothScroll = step.kind === "scroll" && step.smooth === true;
  const inWeb = clickNeedsPointer(step, element.role, true)
    ? await insideWebArea(element)
    : undefined;
  const pointerOnly = inWeb === true || smoothScroll;
  if (
    step.kind === "click" &&
    step.button === "left" &&
    step.count === 1 &&
    !foreground &&
    !pointerOnly
  ) {
    const row = await rowToSelect(element, inWeb);
    if (row) {
      try {
        await row.select();
        return { ok: true, via: "accessibility" };
      } catch {
        // A row that cannot be selected still gets the press or posted click below.
      }
    }
  }
  if (step.kind === "perform" && step.action === "open") {
    const opened = await openFromFileDialog(element);
    if (opened) return opened;
  }
  if (step.kind === "scroll" && !foreground) {
    // A posted wheel moves exactly as far as asked. AppKit's page actions can move the other way
    // and then report an error, so they are only for what has no visible place to point at.
    const spot = await visibleSpotOn(native, app.pid, resolved);
    if (spot) return postPointer(session, native, app.pid, spot.window, spot.point, step);
  }
  const background =
    foreground || pointerOnly ? undefined : backgroundAction(step, element.actions);
  if (background) {
    try {
      await element.performAction(background);
      return { ok: true, via: "accessibility" };
    } catch (cause) {
      // Only an action the app says it does not have may be tried another way; any other
      // failure can have happened already.
      if (!(cause instanceof AxActionError) || !cause.unsupported) return UNCONFIRMED;
    }
  }
  if (step.kind === "scroll" && !foreground && !smoothScroll) {
    // Scroll views usually own the page actions; walk up from the element.
    const name = scrollPageAction(step.dx, step.dy);
    let ancestor = await element.parent();
    for (let level = 0; ancestor && level < 8; level++) {
      if (ancestor.actions.includes(name)) {
        try {
          await ancestor.performAction(name);
          return { ok: true, via: "accessibility" };
        } catch (cause) {
          if (!(cause instanceof AxActionError) || !cause.unsupported) return UNCONFIRMED;
        }
      }
      ancestor = await ancestor.parent();
    }
  }
  if (step.kind === "press" || step.kind === "perform") {
    if (step.kind === "press" || !WINDOW_ACTIONS.has(step.action))
      return { ok: false, code: "unsupported_action" };
    await element.performAction(step.action);
    return { ok: true, via: "accessibility" };
  }
  // A posted click needs a part of the item that shows; sidebars clip or scroll away most of theirs.
  let spot = await visibleSpotOn(native, app.pid, resolved);
  if (
    (!spot || (element.bounds?.height ?? 0) < 8) &&
    element.actions.includes("scroll_to_visible")
  ) {
    const shown = await scrolledIntoView(app, resolved, target);
    if (!shown) return { ok: false, code: "target_changed" };
    spot = await visibleSpotOn(native, app.pid, shown);
  }
  if (!spot) return NOT_VISIBLE;
  const { point } = spot;
  if (!foreground)
    return postPointer(session, native, app.pid, spot.window, point, step, !pointerOnly);
  // Real pointer input moves the user's cursor and lands on whatever window is
  // on top, so it runs only when the app is frontmost and owns the target point.
  return runPointer(native, session, request, [point], async (input) => {
    if (step.kind === "click")
      await input.click([point.x, point.y], { button: step.button, count: step.count });
    else if (step.kind === "scroll") {
      const frames = step.smooth
        ? smoothScrollFrames(step.dx, step.dy)
        : [{ dx: step.dx, dy: step.dy, delayMs: 0 }];
      for (const [index, frame] of frames.entries()) {
        if (index > 0) await NodeTimersPromises.setTimeout(frame.delayMs);
        await input.scroll([point.x, point.y], frame.dx, frame.dy);
      }
      session.markSettled();
    }
  });
}

/** Window verbs the tree offers through attributes rather than accessibility actions. */
const WINDOW_ACTIONS = new Set([
  "minimize",
  "restore",
  "enter_fullscreen",
  "close",
  "expand",
  "collapse",
  "focus",
  "toggle",
]);

/** Scrolls the element into view and returns it once it is there, or wherever it came to rest. */
async function scrolledIntoView(
  app: App,
  resolved: Resolved,
  target: ElementTarget,
): Promise<Resolved | undefined> {
  const { element } = resolved;
  await element.performAction("scroll_to_visible");
  let live: Resolved | undefined;
  for (let waited = 0; waited <= SCROLL_MAX_MS; waited += SCROLL_POLL_MS) {
    if (waited > 0) await NodeTimersPromises.setTimeout(SCROLL_POLL_MS);
    const now = await atPath(app, target, resolved.path);
    live = now && sameIdentity(now.element, target) ? now : undefined;
    if (
      live &&
      !sameBounds(live.element.bounds, element.bounds) &&
      (live.element.bounds?.height ?? 0) >= 8 &&
      pointerTarget(live.element.bounds, live.window?.bounds ?? null) !== undefined
    )
      break;
  }
  return live ?? resolve(app, target);
}

/** Scrolls step by step until the text shows, the content ends, or `repeat` runs out. */
async function scrollUntil(
  native: MacNative,
  session: WorkerSession,
  app: App,
  request: Extract<WorkerRequest, { kind: "action" }>,
  action: Extract<ComputerAction, { kind: "scroll" }>,
): Promise<WorkerResponse> {
  const { until, repeat = SCROLL_UNTIL_REPEAT, ...once } = action;
  const { markBefore, targetQuery: _query, ...step } = request;
  const deadline = performance.now() + SCROLL_UNTIL_MS;
  const options = { offset: 0, limit: 1, includeOffscreen: false };
  // Only what is scrolled counts: the text may also be in a tab title or the search field.
  let { target } = request;
  let area: readonly number[] = [];
  if (target?.role !== SEEN_TEXT) {
    const found = await locateWithin(native, session.cache, app, request);
    if (found.status !== "found") return missing(found.status);
    target = found.target;
    const { element, path } = found.resolved;
    let up: Element | null = element;
    for (let depth = path.length; up && depth > 1; depth--) {
      if (up.role === "web_area" || up.raw.ax_role === "AXScrollArea") {
        area = path.slice(0, depth);
        break;
      }
      up = await up.parent();
    }
  }
  const look = async () => {
    native.tree.sweep();
    const now = performance.now();
    const walk = await walkElementTree({
      start: app.asElement(),
      appPid: app.pid,
      startPath: [],
      startClip: null,
      options,
      pick: false,
      started: Math.min(now, deadline + SCROLL_MOVED_MS - WALK_BUDGET_MS),
    });
    return walk.all.filter(({ path }) => area.every((index, at) => path[at] === index));
  };
  const terms = queryTerms(until);
  // Scrolling moves the scrolled page itself, so its last known place would no longer match.
  const follow = async () => {
    const now = target && (await atPath(app, target));
    if (target && now && sameIdentity(now.element, target))
      target = { ...target, bounds: now.element.bounds };
  };
  if (markBefore) await markView(session.cache, app, markBefore);
  let view = await look();
  for (let scrolled = 0; ; scrolled++) {
    const hit = view.find((element) => element.role !== "window" && matchesQuery(terms, element));
    if (hit) {
      session.markSettled();
      return { ok: true, via: "wait_for", ...(hit.bounds ? { targetBounds: hit.bounds } : {}) };
    }
    if (scrolled >= repeat || performance.now() > deadline)
      return {
        ok: false,
        code: "target_changed",
        detail: { stage: "action", reason: "scroll_limit" },
      };
    native.tree.sweep();
    const moved = await act(native, session, app, { ...step, target, action: once });
    if (!moved.ok) return moved;
    const before = viewMark(view);
    const scrolledAt = performance.now();
    let still = true;
    while (still && performance.now() - scrolledAt < SCROLL_MOVED_MS) {
      await NodeTimersPromises.setTimeout(WAIT_POLL_MS);
      view = await look();
      still = viewMark(view) === before;
    }
    await follow();
    if (still)
      return {
        ok: false,
        code: "target_changed",
        detail: { stage: "action", reason: "scroll_end" },
      };
  }
}

async function watchByName(
  focus: FocusGuard,
  native: MacNative,
  name: string,
  cache: SessionCache,
): Promise<void> {
  const pid =
    cache.pidCache.get(name) ?? native.pidsByWindowName(name)[0] ?? (await pidsNamed(name))[0];
  if (pid !== undefined) focus.watch(pid);
}

async function openApp(
  native: MacNative,
  request: Extract<WorkerRequest, { kind: "open" }>,
  focus: FocusGuard,
  cache: SessionCache,
): Promise<WorkerResponse> {
  const existingWindowPids = native.pidsByWindowName(request.app);
  const alreadyWindowed = existingWindowPids.some((pid) =>
    native.windows(pid).some((window) => window.layer === 0),
  );
  // A running app may come forward as soon as it gets the reopen event.
  if (!request.activate) {
    if (existingWindowPids[0] !== undefined) focus.watch(existingWindowPids[0]);
    else await watchByName(focus, native, request.app, cache);
  }
  // -g asks LaunchServices not to bring the app forward. Some apps still
  // activate themselves when they finish launching; the focus guard sends
  // them back.
  const launched = await execFile(
    "/usr/bin/open",
    request.activate ? ["-a", request.app] : ["-g", "-a", request.app],
    { timeout: 10_000 },
  ).then(
    () => true,
    () => false,
  );
  if (!launched) return { ok: false, code: "app_not_running" };
  if (!request.activate) await watchByName(focus, native, request.app, cache);
  const settleMs = alreadyWindowed ? OPEN_EXISTING_SETTLE_MS : OPEN_SETTLE_MS;
  for (let attempt = 0; attempt < OPEN_MAX_ATTEMPTS; attempt++) {
    const app = await appByName(native, request.app, cache);
    if (app) focus.watch(app.pid);
    // A launching app is listed before its first window exists.
    if (app && (attempt >= OPEN_WINDOWLESS_ATTEMPT || (await app.children()).length > 0)) {
      await focus.settle(settleMs);
      return { ok: true, via: "launch_services" };
    }
    await NodeTimersPromises.setTimeout(OPEN_POLL_MS);
  }
  return { ok: false, code: "app_not_running" };
}

let nativeLibrary: Promise<MacNative> | undefined;
let ownCamera: OwnCamera | undefined;

async function execute(
  request: WorkerRequest,
  stage: (value: FailureStage) => void,
  focusGuard: (native: MacNative) => FocusGuard,
  session: WorkerSession,
): Promise<WorkerResponse> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This isolated CLI worker runs before an Effect runtime exists.
  if (process.platform !== "darwin") return { ok: false, code: "unavailable" };
  stage("load");
  const native = await (nativeLibrary ??= loadMacNative());
  if (request.kind === "permissions")
    return {
      ok: true,
      permissions: {
        accessibility: native.isAccessibilityTrusted(),
        screenRecording: native.canCaptureScreen(),
      },
      ...(request.includeWindows ? { windows: native.listWindows() } : {}),
    };
  if (request.kind === "pixels") {
    stage("capture");
    return await (ownCamera ??= makeCamera(native)).take(request);
  }
  const focus = focusGuard(native);
  const guarding = focusGuardFor(request);
  if (guarding === "disarm") focus.disarm();
  if (guarding === "arm") focus.arm();
  let failedOutcome = false;
  try {
    stage("app_lookup");
    if (request.kind === "open") return await openApp(native, request, focus, session.cache);
    const app =
      request.pid === undefined
        ? await appByName(native, request.app, session.cache)
        : await appByPid(native, request.pid, request.app, session.cache);
    if (!app) {
      failedOutcome = true;
      return { ok: false, code: "app_not_running" };
    }
    if (app.name !== request.app) {
      failedOutcome = true;
      if (request.kind === "action") invalidatePid(session.cache, request.pid, request.app);
      return { ok: false, code: "target_changed" };
    }
    if (native.screenLocked()) {
      failedOutcome = true;
      return { ok: false, code: "screen_locked" };
    }
    focus.watch(app.pid, request.kind === "action" ? request.agentPids : undefined);
    if (request.kind === "action") {
      stage("action");
      const { action } = request;
      const movesFocus =
        action.kind === "type"
          ? /[\t\r\n]$/.test(action.text)
          : action.kind === "key"
            ? !typesText(action.key)
            : !["wait", "wait_for", "scroll", "scroll_at", "stage"].includes(action.kind);
      const focusBefore = movesFocus ? native.keyTarget(app.pid) : undefined;
      const result = await act(native, session, app, request);
      if (movesFocus) Object.assign(session.cache, { inputAt: performance.now(), focusBefore });
      if (result.ok) session.cache.notHidden.clear();
      else failedOutcome = true;
      return result;
    }
    stage("element_tree");
    return await takeSnapshot(native, session.camera, app, request, stage, session.cache.mark);
  } catch (cause) {
    failedOutcome = true;
    throw cause;
  } finally {
    native.tree.sweep();
    const intermediate =
      session.keepLease &&
      request.kind === "action" &&
      !failedOutcome &&
      !(request.action.kind === "perform" && request.action.action === "raise");
    focus.finish({ intermediate });
  }
}

/**
 * Why a helper command such as screencapture failed, with its stderr on one
 * line, paths replaced and truncated. Only these commands' own output is
 * relayed; native accessibility errors can carry app text.
 */
function commandFailure(cause: unknown) {
  if (
    !(cause instanceof Error) ||
    !("cmd" in cause) ||
    !("stderr" in cause) ||
    typeof cause.stderr !== "string"
  )
    return undefined;
  const output = cause.stderr
    .replace(/\S*\/\S*/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return {
    reason:
      "killed" in cause && cause.killed === true
        ? ("timeout" as const)
        : ("command_failed" as const),
    ...(output ? { output } : {}),
  };
}

export function nativeFailure(cause: unknown, stage?: FailureStage): WorkerResponse {
  // xa11y stores provider initialization errors as strings, then wraps them
  // in PlatformError. Match only its fixed permission prefix, never relay it.
  const wrappedPermission =
    cause instanceof Error &&
    cause.name === "PlatformError" &&
    cause.message.startsWith("Platform error (-1): Permission denied: ");
  return {
    ok: false,
    code:
      cause instanceof Error &&
      (wrappedPermission ||
        cause.name === "PermissionDeniedError" ||
        cause.name === "AccessibilityNotEnabledError" ||
        // xa11y wraps methods, but native property getters can still throw tags.
        /^XA11Y_(PERMISSION_DENIED|ACCESSIBILITY_NOT_ENABLED):/.test(cause.message))
        ? "permissions"
        : "failed",
    ...(stage
      ? {
          detail: {
            stage,
            reason:
              cause instanceof Error &&
              cause.message.includes("Enable Screen Recording in System Settings")
                ? ("screen_recording_permission" as const)
                : cause instanceof Error &&
                    cause.message.includes("Enable Accessibility in System Settings")
                  ? ("accessibility_permission" as const)
                  : cause instanceof TypeError
                    ? ("type_error" as const)
                    : cause instanceof Error && "code" in cause && cause.code === "InvalidArg"
                      ? ("invalid_argument" as const)
                      : cause instanceof Error && cause.name === "TimeoutError"
                        ? ("timeout" as const)
                        : cause instanceof Error &&
                            /^(XA11yError|PlatformError|SelectorNotMatchedError)$/.test(cause.name)
                          ? ("native_error" as const)
                          : ("unknown" as const),
            ...commandFailure(cause),
          },
        }
      : {}),
  };
}

/** Loads the native libraries while a started worker waits for its first request. */
function preload() {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This isolated CLI worker runs before an Effect runtime exists.
  if (process.platform !== "darwin") return;
  // A failed load fails the first request instead, as it would without the preload.
  (nativeLibrary ??= loadMacNative()).catch(() => undefined);
}

export async function runComputerUseWorker(session = false): Promise<void> {
  if (session) preload();
  let previousWasAction = false;
  let previousActionSettled = false;
  const cache = makeSessionCache();
  const lease = makeActivationLease();
  // One guard per session, so it keeps watching between the steps of a batch.
  let guard: FocusGuard | undefined;
  const focusGuard = (native: MacNative) => (guard ??= makeFocusGuard(native));
  // Replies to what this worker asked the driver while running a request.
  const answers = new Map<number, (reply: WorkerResponse) => void>();
  let asked = 0;
  let requestStarted = 0;
  let inputClosed = false;
  const askDriver: Camera = (wanted) => {
    if (inputClosed) return Promise.resolve(NO_PIXELS);
    const id = ++asked;
    const reply = new Promise<WorkerResponse>((resolve) => answers.set(id, resolve));
    process.stdout.write(`${JSON.stringify({ ask: id, pixels: wanted })}\n`);
    // Give up in time to still answer the request itself.
    const left = Math.max(0, requestStarted + ANSWER_WITHIN_MS - performance.now());
    const late = NodeTimersPromises.setTimeout(left, NO_PIXELS, { ref: false });
    return Promise.race([reply, late]).finally(() => answers.delete(id));
  };
  const closeInput = () => {
    inputClosed = true;
    ownCamera?.stop();
    for (const resolve of answers.values()) resolve(NO_PIXELS);
  };
  const answer = (line: string) => {
    const { answer: id, reply } = JSON.parse(line) as { answer: number; reply: WorkerResponse };
    answers.get(id)?.(reply);
  };
  const respond = async (raw: string) => {
    let response: WorkerResponse;
    let stage: FailureStage = "request";
    let request: WorkerRequest | undefined;
    let actionSettled = false;
    requestStarted = performance.now();
    const workerSession: WorkerSession = {
      keepLease: session,
      cache,
      lease,
      camera: session
        ? askDriver
        : async (wanted) => (ownCamera ??= makeCamera(await nativeLibrary!)).take(wanted),
      markSettled: () => {
        actionSettled = true;
      },
    };
    try {
      request = parseWorkerRequest(raw);
      // Release any active virtual activation lease before non-action requests.
      const releasedWithSettle = request.kind !== "action" ? await lease.release() : false;
      // AX writes can return before the app handles its events. Yield briefly before the
      // closing observation only when the previous action did not already wait/settle.
      if (
        previousWasAction &&
        request.kind === "snapshot" &&
        !request.settle &&
        !previousActionSettled &&
        !releasedWithSettle
      ) {
        await NodeTimersPromises.setTimeout(POST_ACTION_SETTLE_MS);
      }
      response = await execute(
        request,
        (value) => {
          stage = value;
        },
        focusGuard,
        workerSession,
      );
      if (!response.ok) {
        await lease.release();
        if (request.kind === "action") invalidatePid(cache, request.pid, request.app);
      }
    } catch (cause) {
      await lease.release();
      if (request?.kind === "action") invalidatePid(cache, request.pid, request.app);
      response = nativeFailure(cause, stage);
    } finally {
      if (!session) await lease.release();
      previousWasAction = request?.kind === "action";
      previousActionSettled = request?.kind === "action" && actionSettled;
    }
    if (guard?.takeSentBack()) {
      // FocusGuard restored the user's app, so macOS deactivated the target app.
      lease.invalidate();
      response = { ...response, sentBack: true };
    }
    process.stdout.write(JSON.stringify(response) + (session ? "\n" : ""));
  };
  // The driver stops a request that runs over time; tell the app it is no longer active first.
  process.once("SIGTERM", () => {
    lease.abandon();
    ownCamera?.stop();
    process.exit(0);
  });
  process.stdin.setEncoding("utf8");
  try {
    let raw = "";
    let requests = 0;
    let running = Promise.resolve();
    // Reads on while a request runs, because its answers arrive the same way.
    for await (const chunk of process.stdin) {
      raw += String(chunk);
      if (session) {
        let newline: number;
        while ((newline = raw.indexOf("\n")) !== -1) {
          const line = raw.slice(0, newline);
          raw = raw.slice(newline + 1);
          if (line.startsWith(ANSWER)) {
            answer(line);
            continue;
          }
          if (Buffer.byteLength(line) > MAX_REQUEST_BYTES || ++requests > MAX_SESSION_REQUESTS) {
            closeInput();
            return await running;
          }
          running = running.then(() => respond(line));
        }
      }
      if (
        Buffer.byteLength(raw) > (raw.startsWith(ANSWER) ? MAX_ANSWER_BYTES : MAX_REQUEST_BYTES)
      ) {
        closeInput();
        await running;
        await respond("");
        return;
      }
    }
    closeInput();
    await running;
    if (!session) await respond(raw);
  } finally {
    await lease.release();
    guard?.finish();
    guard?.disarm();
  }
}
