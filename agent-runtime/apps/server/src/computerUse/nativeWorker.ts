// @effect-diagnostics nodeBuiltinImport:off -- This isolated CLI worker runs before an Effect runtime exists.
import type { Element } from "@crowecawcaw/xa11y";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { type FocusGuard, focusGuardFor, makeFocusGuard, OPEN_SETTLE_MS } from "./focusGuard.ts";
import { isShortcut, menuModifierMask, modifierKeyCode, parseKeyChord, textKey } from "./keys.ts";
import {
  type DirectAxElement,
  loadMacNative,
  type MacNative,
  type MenuItem,
  type PointerWindow,
} from "./macNative.ts";
import {
  clickTransitions,
  dragTransitions,
  type Transition,
  wheelDeltas,
  windowFor,
} from "./pointerEvents.ts";
import { pointerTarget, sameWindowBounds } from "./pointerTarget.ts";
import {
  captureFileName,
  MAX_REQUEST_BYTES,
  type ComputerAction,
  type NativeSnapshot,
  WorkerRequest,
  type ElementTarget,
  type WorkerResponse,
  type FailureStage,
} from "./protocol.ts";
import {
  childClip,
  isAnonymousContainer,
  isOffscreen,
  matchesQuery,
  queryTerms,
} from "./snapshotTree.ts";

// Loaded only in a short-lived child. Native accessibility can block or crash;
// it must never load inside the server or Electron's main process.
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(WorkerRequest));
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
type Xa11y = typeof import("@crowecawcaw/xa11y");
// A single-executable server resolves packages on disk only through `require`.
const requireNative = NodeModule.createRequire(import.meta.url);
type App = import("@crowecawcaw/xa11y").App;
type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

type WindowPngBufferResult = {
  readonly data: Buffer;
  readonly width: number;
  readonly height: number;
};

const MAX_TEXT = 24_000;
const MAX_VISITED = 6_000;
const MAX_DEPTH = 48;
const WALK_CONCURRENCY = 6;
// The driver kills the worker at 12 s; leave room for capture and the reply.
const WALK_BUDGET_MS = 6_500;
// Electron's Chromium rebuilds its web trees asynchronously after AXManualAccessibility is set;
// retry-walk until web content populates up to this budget instead of sleeping blindly.
const ELECTRON_SETTLE_MS = 2_500;
const ELECTRON_POST_ENABLE_MS = 150;
const WEB_RETRY_MAX_MS = 400;
const WEB_RETRY_MIN_MS = 120;
const WEB_RETRY_POLL_MS = 40;
const MAX_IMAGE_SIDE = 1600;
/**
 * How long an in-process window capture may take before screencapture takes over. A good one
 * takes 8-130 ms in a fresh process; a stalled one never returns, while screencapture still
 * answers in about 300 ms.
 */
const NATIVE_CAPTURE_TIMEOUT_MS = 500;
// How long a type step waits for typed text to show in the field, and at most
// for it to stop changing; both well inside the driver's 12 s deadline.
const TYPE_SETTLE_MS = 500;
const TYPE_TIMEOUT_MS = 3_000;
const DIRECT_TYPE_POLL_MS = 15;
const FALLBACK_TYPE_POLL_MS = 20;
/** Lets a person see where the pointer lands before it acts. */
const POINTER_LEAD_MS = 60;
const FOCUS_SETTLE_MS = 15;
const POST_ACTION_SETTLE_MS = 20;
const SCROLL_POLL_MS = 25;
const SCROLL_MAX_MS = 150;
const OPEN_POLL_MS = 60;
const OPEN_MAX_ATTEMPTS = 160;
const OPEN_WINDOWLESS_ATTEMPT = 67;
const OPEN_EXISTING_SETTLE_MS = 250;
const MAX_CACHE_ENTRIES = 64;
const MAX_SESSION_REQUESTS = 512;

// xa11y reports a secure field's AX role as plain text_field, so read the raw role too.
const secure = (element: Pick<Element, "role" | "raw">) =>
  /password|secure/i.test(
    `${element.role} ${String(element.raw.ax_role ?? "")} ${String(element.raw.ax_subrole ?? "")}`,
  );
// xa11y names a top-level window with the AXDialog subrole a dialog.
const isWindow = (element: { readonly role: string }) =>
  element.role === "window" || element.role === "dialog";
const clippedValue = (element: { readonly value: string | null }) =>
  element.value?.slice(0, 1000) ?? null;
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
  element.name === target.name &&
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
    (target.name !== null || target.stableId !== null || sameBounds(element.bounds, target.bounds))
  );
}

/**
 * Strict mapping from xa11y normalized roles to allowed macOS AXRole values.
 * Unmapped roles fall back to xa11y resolution so direct targeting never confuses element types.
 */
const DIRECT_ROLE_MAP: Readonly<Record<string, ReadonlySet<string>>> = {
  button: new Set(["AXButton"]),
  text_field: new Set(["AXTextField", "AXComboBox", "AXSearchField"]),
  text_area: new Set(["AXTextArea"]),
  search_field: new Set(["AXSearchField", "AXTextField"]),
  combo_box: new Set(["AXComboBox"]),
  check_box: new Set(["AXCheckBox"]),
  switch: new Set(["AXCheckBox", "AXSwitch"]),
  radio_button: new Set(["AXRadioButton"]),
  link: new Set(["AXLink"]),
  tab: new Set(["AXRadioButton", "AXTab", "AXButton"]),
  menu_item: new Set(["AXMenuItem", "AXMenuBarItem"]),
  menu_bar_item: new Set(["AXMenuBarItem"]),
  pop_up_button: new Set(["AXPopUpButton"]),
  menu_button: new Set(["AXMenuButton"]),
  disclosure_triangle: new Set(["AXDisclosureTriangle"]),
  slider: new Set(["AXSlider"]),
  static_text: new Set(["AXStaticText"]),
  row: new Set(["AXRow"]),
  tree_item: new Set(["AXRow", "AXOutlineRow", "AXDisclosureTriangle"]),
  cell: new Set(["AXCell"]),
  table_cell: new Set(["AXCell"]),
  list_item: new Set(["AXRow", "AXCell", "AXGroup", "AXStaticText"]),
  group: new Set(["AXGroup"]),
  window: new Set(["AXWindow"]),
  dialog: new Set(["AXWindow", "AXSheet", "AXDialog"]),
  toolbar: new Set(["AXToolbar"]),
  scroll_area: new Set(["AXScrollArea"]),
  web_area: new Set(["AXWebArea"]),
  image: new Set(["AXImage"]),
};

const AX_ERROR_ACTION_UNSUPPORTED = -25206;
const AX_ERROR_CANNOT_COMPLETE = -25204;

export function directTargetMatches(direct: DirectAxElement, target: ElementTarget): boolean {
  if (target.path.length === 0) return false;
  if (/password|secure/i.test(`${target.role} ${direct.axRole ?? ""} ${direct.axSubrole ?? ""}`))
    return false;
  if (direct.enabled === false) return false;
  if (direct.axRole === null) return false;
  const allowedRoles = DIRECT_ROLE_MAP[target.role];
  if (!allowedRoles || !allowedRoles.has(direct.axRole)) return false;
  if (target.bounds === null && target.stableId === null) return false;
  if (!sameBounds(direct.bounds, target.bounds)) return false;
  if (target.stableId !== null && direct.identifier !== target.stableId) return false;

  const directValue = direct.value?.slice(0, 1000) ?? null;
  if (!target.editable) {
    if (target.value !== null && directValue !== target.value) return false;
    if (target.value === null && directValue !== null && directValue !== "") return false;
  }

  if (target.name !== null && target.name !== "") {
    const directPlaceholder = direct.placeholder ?? null;
    if (
      direct.title &&
      direct.title !== target.name &&
      direct.description !== target.name &&
      directPlaceholder !== target.name
    )
      return false;
    if (
      !direct.title &&
      direct.description &&
      direct.description !== target.name &&
      directPlaceholder !== target.name
    )
      return false;
    const positiveNameMatch =
      direct.title === target.name ||
      direct.description === target.name ||
      directPlaceholder === target.name ||
      (!target.editable && directValue === target.name);
    if (!positiveNameMatch && target.stableId === null) return false;
  } else {
    // Both `null` and `""` mean an unnamed element: never match a titled element.
    if (direct.title !== null && direct.title !== "") return false;
    if (
      direct.description !== null &&
      direct.description !== "" &&
      direct.description.slice(0, 500) !== target.description
    )
      return false;
  }

  if (target.description !== null) {
    if (direct.description === null) return false;
    if (direct.description.slice(0, 500) !== target.description) return false;
  }

  return true;
}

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
const SELECTED_BY_PRESS = new Set(["tree_item", "row", "cell", "list_item"]);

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
    // xa11y also names disclosure triangles tree_item; only AXRow is a row.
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

export type SessionCache = {
  readonly pidCache: Map<string, number>;
  readonly appCache: Map<number, App & { pid: number }>;
};

export function makeSessionCache(): SessionCache {
  return {
    pidCache: new Map(),
    appCache: new Map(),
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
}): Promise<(A & { pid: number }) | undefined> {
  const {
    name,
    pidCache,
    appCache,
    byPid,
    pidsByWindowName,
    pidsNamed: lookupPidsNamed,
    isAlive,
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

// xa11y's App.byName and App.foreground query every windowed app, so one unresponsive app stalls
// them for a full AX timeout (a minute). Check the session cache and in-process window list first,
// then fall back to LaunchServices for windowless/minimized apps. A match with windows wins.
async function appByName(
  App: Xa11y["App"],
  native: MacNative,
  name: string,
  cache: SessionCache,
): Promise<(App & { pid: number }) | undefined> {
  return resolveAppByName({
    name,
    pidCache: cache.pidCache,
    appCache: cache.appCache,
    byPid: (pid) => App.byPid(pid, { timeout: 0 }),
    pidsByWindowName: (appName) => native.pidsByWindowName(appName),
    pidsNamed,
    isAlive: isPidAlive,
  });
}

async function appByPid(
  App: Xa11y["App"],
  pid: number,
  expectedName: string,
  cache: SessionCache,
): Promise<App | undefined> {
  const cached = cache.appCache.get(pid);
  if (cached) {
    if (cached.name === expectedName && isPidAlive(pid)) return cached;
    invalidatePid(cache, pid);
  }
  let app: App;
  try {
    app = await App.byPid(pid, { timeout: 0 });
  } catch (cause: unknown) {
    invalidatePid(cache, pid, expectedName);
    throw cause;
  }
  if (app.pid !== null && app.name === expectedName) {
    const attached = app as App & { pid: number };
    setBounded(cache.appCache, pid, attached);
    setBounded(cache.pidCache, expectedName, pid);
    return attached;
  }
  return app;
}

type Resolved = {
  readonly element: Element;
  readonly window: Element | undefined;
  /** Where the element is in the tree now. */
  readonly path: readonly number[];
};
/** The element at `path` as it is now, when it still has the target's identity. */
async function reread(
  app: App,
  target: ElementTarget,
  path: readonly number[],
): Promise<Resolved | undefined> {
  let element = app.asElement();
  let window: Element | undefined;
  for (const index of path) {
    const child = (await element.children())[index];
    if (!child) return undefined;
    element = child;
    if (isWindow(element)) window ??= element;
  }
  return sameIdentity(element, target) ? { element, window, path } : undefined;
}

const RELOCATION_VISIT_LIMIT = 3_000;

/** Finds a snapshot's element again: by tree path first, then by unique identity in its window. */
async function resolve(app: App, target: ElementTarget): Promise<Resolved | undefined> {
  let element = app.asElement();
  let window: Element | undefined;
  let found = true;
  for (const index of target.path) {
    if (secure(element)) return undefined;
    const child = (await element.children())[index];
    if (!child) {
      found = false;
      break;
    }
    element = child;
    if (isWindow(element)) window ??= element;
  }
  if (found && identityMatches(element, target)) return { element, window, path: target.path };
  const children = await app.children();
  const home = children[target.path[0] ?? -1];
  const scopes =
    home && isWindow(home)
      ? [{ element: home, path: [target.path[0]!] }]
      : children.flatMap((child, index) =>
          isWindow(child) ? [{ element: child, path: [index] }] : [],
        );
  const matches: Resolved[] = [];
  let visited = 0;
  for (const scope of scopes) {
    const queue = [scope];
    while (queue.length && matches.length < 2) {
      // An unfinished search cannot show that a single match is the only one.
      if (visited >= RELOCATION_VISIT_LIMIT) return undefined;
      const next = queue.shift()!;
      visited++;
      if (secure(next.element) || (next.element.pid !== null && next.element.pid !== app.pid))
        continue;
      if (relocationMatches(next.element, target))
        matches.push({ element: next.element, window: scope.element, path: next.path });
      for (const [index, child] of (await next.element.children()).entries())
        queue.push({ element: child, path: [...next.path, index] });
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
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

type WalkableElement = Pick<
  Element,
  | "pid"
  | "role"
  | "raw"
  | "bounds"
  | "name"
  | "value"
  | "description"
  | "enabled"
  | "editable"
  | "actions"
  | "focused"
  | "selected"
  | "checked"
  | "expanded"
  | "stableId"
> & {
  children: () => Promise<readonly WalkableElement[]>;
};

const elementStates = (
  element: Pick<Element, "focused" | "selected" | "checked" | "role" | "expanded">,
) =>
  [
    element.focused && "focused",
    element.selected && "selected",
    element.checked === "on" && "checked",
    element.checked === "off" && "unchecked",
    element.checked === "mixed" && "mixed",
    expansionState(element.role, element.expanded),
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
  readonly concurrency?: number;
}): Promise<{
  readonly elements: ElementTarget[];
  readonly truncated: boolean;
  readonly more: boolean;
  readonly offscreen: number;
  readonly sawWebContent: boolean;
  readonly sawWebPress: boolean;
  readonly firstWindowBounds: Rect | null | undefined;
}> {
  const { start, appPid, startPath, startClip, options, started } = params;
  const concurrency = Math.max(1, params.concurrency ?? WALK_CONCURRENCY);
  const terms = queryTerms(options.query);
  const roles = options.roles?.length ? new Set(options.roles) : undefined;
  const filtering = terms.length > 0 || roles !== undefined;

  const elements: ElementTarget[] = [];
  let textSize = 0;
  let visited = 0;
  let matched = 0;
  let offscreen = 0;
  let truncated = false;
  let partialFailure = false;
  let more = false;
  let sawWebContent = false;
  let sawWebPress = false;
  let sawFirstWindow = false;
  let firstWindowBounds: Rect | null | undefined;

  let active = 0;
  const queue: Array<() => void> = [];
  const drain = () => {
    while (active < concurrency && queue.length > 0) {
      // LIFO favors deeper DFS nodes over distant siblings so traversal never stalls on wide levels.
      const next = queue.pop()!;
      active++;
      next();
    }
  };
  type PrefetchResult =
    | { readonly ok: true; readonly children: readonly WalkableElement[] }
    | { readonly ok: false; readonly cause: unknown };
  const prefetchChildren = (element: WalkableElement): Promise<PrefetchResult | undefined> => {
    if (more || truncated) return Promise.resolve(undefined);
    return new Promise<PrefetchResult | undefined>((resolve) => {
      const run = () => {
        if (more || truncated) {
          active--;
          drain();
          resolve(undefined);
          return;
        }
        Promise.resolve()
          .then(() => element.children())
          .then(
            (children) => resolve({ ok: true, children }),
            (cause: unknown) => resolve({ ok: false, cause }),
          )
          .finally(() => {
            active--;
            drain();
          });
      };
      if (active < concurrency) {
        active++;
        run();
      } else {
        queue.push(run);
      }
    });
  };

  const visit = async (
    element: WalkableElement,
    path: number[],
    depth: number,
    walkDepth: number,
    clip: Rect | null,
    context: readonly string[],
    inWeb: boolean,
    prefetched?: Promise<PrefetchResult | undefined>,
  ): Promise<void> => {
    if (more || truncated) return;
    if (
      visited >= MAX_VISITED ||
      walkDepth > MAX_DEPTH ||
      performance.now() - started > WALK_BUDGET_MS
    ) {
      truncated = true;
      return;
    }
    visited++;
    if (element.pid !== null && element.pid !== appPid) return;
    // xa11y lists the application as its own child when it has no windows
    // (for example while the screen is locked); never walk into that cycle.
    if (walkDepth > 0 && element.role === "application") return;
    // Never return password values, names, or descendants to the agent.
    if (secure(element)) return;
    if (walkDepth === 1 && !sawFirstWindow && isWindow(element)) {
      sawFirstWindow = true;
      firstWindowBounds = element.bounds;
    }
    if (element.role === "web_area") sawWebContent = true;
    if (inWeb && element.actions.includes("press")) sawWebPress = true;
    const bounds = element.bounds;
    const hidden = isOffscreen(bounds, clip);
    if (hidden && !options.includeOffscreen) {
      offscreen++;
      return;
    }
    const name = element.name;
    const value = clippedValue(element);
    const description = element.description?.slice(0, 500) ?? null;
    const anonymous =
      element.role !== "application" &&
      isAnonymousContainer({
        role: element.role,
        name,
        value,
        description,
        actions: element.actions,
      });
    const wanted =
      !anonymous &&
      element.role !== "application" &&
      (!filtering ||
        ((roles === undefined || roles.has(element.role)) &&
          matchesQuery(terms, { name, value, description })));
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
      elements.push({
        ref: elements.length + 1,
        role: element.role,
        name,
        value,
        description,
        enabled: element.enabled,
        editable: element.editable,
        actions: element.actions,
        states: hidden ? [...elementStates(element), "offscreen"] : elementStates(element),
        depth: filtering ? 0 : depth,
        path,
        stableId: element.stableId,
        bounds,
        ...(filtering && context.length ? { context: context.slice(-2) } : {}),
      });
    }
    const nextClip = childClip(String(element.raw.ax_role ?? ""), bounds, clip);
    const nextContext =
      name && element.role !== "static_text" && element.role !== "application"
        ? [...context, name.slice(0, 60)]
        : context;
    let children: readonly WalkableElement[];
    const prefetchedResult = prefetched ? await prefetched : undefined;
    if (prefetchedResult !== undefined) {
      if (!prefetchedResult.ok) {
        if (isPermissionError(prefetchedResult.cause)) throw prefetchedResult.cause;
        partialFailure = true;
        return;
      }
      children = prefetchedResult.children;
    } else {
      children = await element.children();
    }
    if (walkDepth === 0 && !sawFirstWindow) {
      const firstWin = children.find(isWindow);
      firstWindowBounds = firstWin?.bounds ?? null;
      sawFirstWindow = true;
    }
    if (more || truncated || children.length === 0) return;

    const nextWalkDepth = walkDepth + 1;
    const canPrefetch = (child: WalkableElement) =>
      nextWalkDepth <= MAX_DEPTH &&
      !(child.pid !== null && child.pid !== appPid) &&
      child.role !== "application" &&
      !secure(child) &&
      (options.includeOffscreen || !isOffscreen(child.bounds, nextClip));

    const childPrefetches = new Map<number, Promise<PrefetchResult | undefined>>();
    let prefetchCursor = 0;
    const fillPrefetch = (fromIndex: number) => {
      if (
        more ||
        truncated ||
        visited >= MAX_VISITED ||
        performance.now() - started > WALK_BUDGET_MS
      )
        return;
      const targetEnd = Math.min(children.length, fromIndex + concurrency);
      while (prefetchCursor < targetEnd) {
        const idx = prefetchCursor++;
        const child = children[idx]!;
        if (canPrefetch(child)) childPrefetches.set(idx, prefetchChildren(child));
      }
    };
    fillPrefetch(0);
    const nextDepth = wanted || (!filtering && !anonymous) ? depth + 1 : depth;
    const nextInWeb = inWeb || element.role === "web_area";
    for (const [index, child] of children.entries()) {
      if (more || truncated) break;
      fillPrefetch(index + 1);
      const childPromise = childPrefetches.get(index);
      childPrefetches.delete(index);
      await visit(
        child,
        [...path, index],
        nextDepth,
        nextWalkDepth,
        nextClip,
        nextContext,
        nextInWeb,
        childPromise,
      );
    }
  };

  await visit(start, startPath, 0, 0, startClip, [], false);
  return {
    elements,
    truncated: truncated || partialFailure,
    more,
    offscreen,
    sawWebContent,
    sawWebPress,
    firstWindowBounds,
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

async function takeSnapshot(
  native: MacNative,
  app: App & { pid: number },
  request: Extract<WorkerRequest, { kind: "snapshot" }>,
  stage: (value: FailureStage) => void,
): Promise<WorkerResponse> {
  const { options } = request;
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
  let start = app.asElement();
  let startClip: Rect | null = null;
  let window: Element | undefined;
  let startPath: number[] = [];
  if (options.root) {
    const resolved = await resolve(app, options.root);
    if (!resolved) return { ok: false, code: "target_changed" };
    start = resolved.element;
    window = resolved.window;
    startClip = window?.bounds ?? null;
    startPath = [...resolved.path];
  }
  // Overlap in-memory window capture with the AX tree walk for unrooted image snapshots.
  let prefetchedCapture:
    | {
        readonly windowId: number;
        readonly bounds: Rect;
        readonly startedAt: number;
        readonly promise: Promise<WindowPngBufferResult | undefined>;
      }
    | undefined;
  if (request.includeImage && !options.root && native.canCaptureScreen()) {
    const preWindows = native.windows(app.pid).filter((item) => item.layer === 0);
    const candidate =
      preWindows.find((item) => item.bounds.width >= 100 && item.bounds.height >= 100) ??
      preWindows[0];
    if (candidate) {
      prefetchedCapture = {
        windowId: candidate.id,
        bounds: candidate.bounds,
        startedAt: performance.now(),
        promise: native
          .windowPngBuffer(candidate.id, MAX_IMAGE_SIDE, NATIVE_CAPTURE_TIMEOUT_MS)
          .catch(() => undefined),
      };
    }
  }
  let walk = await walkElementTree({
    start,
    appPid: app.pid,
    startPath,
    startClip,
    options,
    started,
  });
  // Electron reflects AXEnhancedUserInterface=true before Chromium finishes rebuilding its
  // background web AX tree (~1-2 s). If web content hasn't populated yet, retry-walk until it does.
  while (
    justEnabledElectron &&
    (!walk.sawWebContent || !walk.sawWebPress) &&
    !walk.truncated &&
    !walk.more &&
    performance.now() < electronDeadline
  ) {
    prefetchedCapture = undefined;
    await NodeTimersPromises.setTimeout(ELECTRON_POST_ENABLE_MS);
    walk = await walkElementTree({
      start,
      appPid: app.pid,
      startPath,
      startClip,
      options,
      started,
    });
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
    prefetchedCapture = undefined;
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
    walk = await walkElementTree({
      start,
      appPid: app.pid,
      startPath,
      startClip,
      options,
      started,
    });
  }
  const menus = options.root ? undefined : agentMenuBarTitles(native.menuBarTitles(app.pid));
  const frontmost = native.frontmostPid() === app.pid;
  let image: NativeSnapshot["image"];
  if (request.includeImage) {
    stage("capture");
    const captured = await captureWindow(
      native,
      app,
      window,
      options.root !== undefined,
      options.root ? undefined : walk.firstWindowBounds,
      prefetchedCapture,
    );
    if ("ok" in captured) return captured;
    image = captured;
  }
  return {
    ok: true,
    snapshot: {
      app: app.name,
      pid: app.pid,
      elements: walk.elements,
      truncated: walk.truncated,
      offscreen: walk.offscreen,
      frontmost,
      ...(walk.more ? { nextOffset: options.offset + walk.elements.length } : {}),
      ...(menus?.length ? { menus } : {}),
      ...(image ? { image } : {}),
    },
  };
}

/** PNG dimensions from its IHDR chunk. */
const pngSize = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

/**
 * Captures one window by its window-server id. This works while the window is
 * behind other apps' windows and never includes them.
 */
async function captureWindow(
  native: MacNative,
  app: App & { pid: number },
  window: Element | undefined,
  rooted: boolean,
  firstWindowBounds?: Rect | null,
  prefetched?: {
    readonly windowId: number;
    readonly bounds: Rect;
    readonly startedAt: number;
    readonly promise: Promise<WindowPngBufferResult | undefined>;
  },
): Promise<NonNullable<NativeSnapshot["image"]> | WorkerResponse> {
  if (!native.canCaptureScreen())
    return {
      ok: false,
      code: "permissions",
      detail: { stage: "capture", reason: "screen_recording_permission" },
    };
  // A rooted snapshot's pixels must show the root's own window, never another one.
  const target = rooted
    ? (window?.bounds ?? null)
    : (window?.bounds ??
      (firstWindowBounds !== undefined
        ? firstWindowBounds
        : ((await app.children()).find(isWindow)?.bounds ?? null)));
  const windows = native.windows(app.pid).filter((item) => item.layer === 0);
  const match =
    (target &&
      windows.find(
        (item) =>
          Math.abs(item.bounds.x - target.x) < 2 &&
          Math.abs(item.bounds.y - target.y) < 2 &&
          Math.abs(item.bounds.width - target.width) < 2 &&
          Math.abs(item.bounds.height - target.height) < 2,
      )) ||
    (rooted || window
      ? undefined
      : windows.find((item) => item.bounds.width >= 100 && item.bounds.height >= 100));
  if (!match) return { ok: false, code: "capture_requires_foreground" };
  const inMemory =
    prefetched &&
    prefetched.windowId === match.id &&
    sameWindowBounds(prefetched.bounds, match.bounds) &&
    performance.now() - prefetched.startedAt <= 500
      ? await prefetched.promise.catch(() => undefined)
      : await native
          .windowPngBuffer(match.id, MAX_IMAGE_SIDE, NATIVE_CAPTURE_TIMEOUT_MS)
          .catch(() => undefined);
  if (inMemory) {
    if (inMemory.data.length > 8 * 1024 * 1024) return { ok: false, code: "failed" };
    return {
      data: inMemory.data.toString("base64"),
      mimeType: "image/png",
      width: inMemory.width,
      height: inMemory.height,
      window: { id: match.id, bounds: match.bounds },
    };
  }
  const file = NodePath.join(NodeOS.tmpdir(), captureFileName(process.pid, match.id));
  try {
    // Fallback to screencapture + sips only when in-memory window capture returned undefined.
    await execFile("/usr/sbin/screencapture", ["-x", "-o", "-t", "png", `-l${match.id}`, file], {
      timeout: 5_000,
    });
    let png = await NodeFSP.readFile(file);
    let size = pngSize(png);
    if (Math.max(size.width, size.height) > MAX_IMAGE_SIDE) {
      await execFile("/usr/bin/sips", ["-Z", String(MAX_IMAGE_SIDE), file], { timeout: 5_000 });
      png = await NodeFSP.readFile(file);
      size = pngSize(png);
    }
    if (png.length > 8 * 1024 * 1024) return { ok: false, code: "failed" };
    return {
      data: png.toString("base64"),
      mimeType: "image/png",
      ...size,
      window: { id: match.id, bounds: match.bounds },
    };
  } finally {
    await NodeFSP.rm(file, { force: true });
  }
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

/** The enabled item within two levels below `items` whose key equivalent is `character` with `mask`. */
export function findShortcut(
  items: readonly MenuItem[],
  character: string,
  mask: number,
  depth = 0,
): MenuItem | undefined {
  for (const item of items) {
    if (item.enabled && item.shortcut?.character === character && item.shortcut.mask === mask)
      return item;
    if (depth < 2) {
      const found = findShortcut(item.children(), character, mask, depth + 1);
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

async function pressKey(
  native: Pick<MacNative, "menuBar" | "frontmostPid" | "postKey">,
  pid: number,
  action: Extract<ComputerAction, { kind: "key" }>,
): Promise<WorkerResponse> {
  const chord = parseKeyChord(action.key);
  if (!chord) return { ok: false, code: "unsupported_action" };
  if (isShortcut(chord) && chord.character) {
    const bar = native.menuBar(pid);
    const mask = menuModifierMask(chord);
    // Posted keys still reach the Apple and Services menus (shift+cmd+q logs out).
    if (findShortcut(systemMenus(bar), chord.character, mask))
      return { ok: false, code: "unsupported_action" };
    // Background AppKit apps ignore posted command shortcuts, but their menu
    // items still run through accessibility. Shortcuts with no menu item fall
    // through to key events, which web and Electron content does handle.
    if (native.frontmostPid() !== pid) {
      const item = findShortcut(agentMenuBar(bar), chord.character, mask);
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
const asPoint = (tuple: readonly [number, number] | undefined): Point | undefined =>
  tuple && { x: tuple[0], y: tuple[1] };

// How long a background app gets to process a posted activation before input,
// and how long it settles before deactivation.
const ACTIVATION_SETTLE_MS = 45;
const DEACTIVATION_SETTLE_MS = 35;

export type ActiveLease = {
  readonly pid: number;
  readonly window: PointerWindow;
};

type LeaseNative = Pick<MacNative, "frontmostPid" | "postActivation" | "postKeyWindowClick">;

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

  const release = async (): Promise<boolean> => {
    const current = held;
    if (!current) return false;
    held = undefined;
    try {
      // Never deactivate an app that is currently the real frontmost app.
      if (current.native.frontmostPid() === current.pid) return false;
      await sleep(DEACTIVATION_SETTLE_MS);
      if (current.native.frontmostPid() !== current.pid) {
        current.native.postActivation(current.pid, current.window, false);
      }
      return true;
    } catch {
      return false;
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

  return {
    current: (): ActiveLease | undefined =>
      held ? { pid: held.pid, window: held.window } : undefined,
    acquire,
    release,
    invalidate,
  };
}
export type ActivationLease = ReturnType<typeof makeActivationLease>;

type WorkerSession = {
  readonly keepLease: boolean;
  readonly cache: SessionCache;
  readonly lease: ActivationLease;
  readonly markSettled: () => void;
};

/**
 * Runs `post` while a background app believes it is active with `window` as key:
 * a press to a believed-inactive app raises its window, Chromium drops mouse
 * moves unless its window is key, and keys go to the key window even when
 * accessibility focused an element in another. In session mode the virtual
 * activation lease stays held across steps and is released before snapshots,
 * failures, non-action requests, or session end. The front app is never told anything.
 */
async function whileActive<A>(
  session: WorkerSession,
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
const postTransitions = (
  session: WorkerSession,
  native: MacNative,
  pid: number,
  window: PointerWindow,
  transitions: readonly Transition[],
) =>
  whileActive(session, native, pid, window, async () => {
    for (const [index, transition] of transitions.entries()) {
      if (index > 0) await NodeTimersPromises.setTimeout(transitionDelayMs(transition));
      native.postMouse(pid, window, transition.point, transition);
    }
  });

/**
 * The window to make key before posting keys to an element of `window`, or
 * undefined when the app already sends keys there. Making a window key takes
 * a click, which would also close a popover or menu the app has open.
 */
const keyWindowFor = (native: MacNative, pid: number, window: Element | undefined) => {
  const bounds = window?.bounds;
  if (!bounds || window.active) return undefined;
  const centre = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  return windowFor(native.windows(pid), bounds, centre);
};

/**
 * Window to make key when acting through a direct AX handle without a full
 * xa11y window object. Reuses any held lease for the same window in 0 ms.
 */
function keyWindowForDirect(
  native: Pick<MacNative, "frontmostPid" | "windows" | "directPathElement"> & {
    readonly focusedWindowBounds?: (pid: number) => Rect | null;
  },
  pid: number,
  target: ElementTarget,
  direct: DirectAxElement,
  lease: ActivationLease,
): PointerWindow | undefined {
  if (native.frontmostPid() === pid) return undefined;
  const centre = direct.bounds
    ? {
        x: direct.bounds.x + direct.bounds.width / 2,
        y: direct.bounds.y + direct.bounds.height / 2,
      }
    : undefined;
  const current = lease.current();
  if (current && current.pid === pid && centre && within(centre, current.window.bounds)) {
    return current.window;
  }
  const windows = native.windows(pid);
  const normal = windows.filter((item) => item.layer === 0);
  if (normal.length === 0) return undefined;
  let targetWindow: PointerWindow | undefined;
  if (target.path.length >= 2) {
    const winDirect = native.directPathElement(pid, [target.path[0]!]);
    if (winDirect) {
      try {
        const isWinRole =
          winDirect.axRole === "AXWindow" ||
          winDirect.axRole === "AXDialog" ||
          winDirect.axRole === "AXSheet";
        if (isWinRole) {
          if (winDirect.focused === true) return undefined;
          if (winDirect.bounds) {
            const winCentre = {
              x: winDirect.bounds.x + winDirect.bounds.width / 2,
              y: winDirect.bounds.y + winDirect.bounds.height / 2,
            };
            targetWindow = windowFor(windows, winDirect.bounds, winCentre);
          }
        }
      } finally {
        winDirect.release();
      }
    }
  }
  if (!targetWindow && centre) {
    targetWindow = windowFor(windows, null, centre);
  }
  if (!targetWindow) return undefined;
  // Mirror xa11y's window.active check: skip virtual activation only when this window is
  // actually reported as the app's focused/key window.
  const focusedBounds = native.focusedWindowBounds?.(pid);
  if (focusedBounds && sameWindowBounds(focusedBounds, targetWindow.bounds)) {
    return current?.pid === pid && current.window.id === targetWindow.id
      ? current.window
      : undefined;
  }
  return targetWindow;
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
    | { readonly kind: "scroll"; readonly dx: number; readonly dy: number },
  pressFirst = true,
): Promise<WorkerResponse> {
  if (
    pressFirst &&
    action.kind === "click" &&
    action.button === "left" &&
    action.count === 1 &&
    native.pressAt(pid, point)
  )
    return { ok: true, via: "accessibility" };
  if (action.kind === "scroll") {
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
  xa11y: Xa11y,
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
  const input = xa11y.inputSim();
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

/** click_at, move_at and drag: pointer gestures between capture pixels and elements. */
async function pointerGesture(
  xa11y: Xa11y,
  native: MacNative,
  session: WorkerSession,
  app: App & { pid: number },
  request: Extract<WorkerRequest, { kind: "action" }>,
  source: Resolved | undefined,
): Promise<WorkerResponse> {
  const { action, screen } = request;
  if (action.kind !== "click_at" && action.kind !== "move_at" && action.kind !== "drag")
    return { ok: false, code: "unsupported_action" };
  let window = source?.window;
  let captured: PointerWindow | undefined;
  if (screen) {
    // Capture pixels are only meaningful while the window has not moved or resized.
    const live = native.windows(app.pid).find((item) => item.id === screen.window.id);
    if (!live || !sameWindowBounds(live.bounds, screen.window.bounds))
      return { ok: false, code: "target_changed" };
    for (const point of [screen.from, screen.to])
      if (point && !within(point, live.bounds)) return { ok: false, code: "target_changed" };
    captured = { id: live.id, bounds: live.bounds };
    window ??= (await app.children()).find(
      (item) => isWindow(item) && !!item.bounds && sameWindowBounds(item.bounds, live.bounds),
    );
  }
  if (action.kind !== "drag") {
    const at = screen?.to;
    if (!at) return { ok: false, code: "unsupported_action" };
    if (!action.foreground) {
      const target = captured ?? windowFor(native.windows(app.pid), window?.bounds ?? null, at);
      if (!target) return { ok: false, code: "input_requires_foreground" };
      // Never an accessibility press: it would land at the element's centre, not the point.
      await postTransitions(
        session,
        native,
        app.pid,
        target,
        action.kind === "click_at"
          ? clickTransitions(at, action.button, action.count)
          : [{ kind: "move", button: "left", clickState: 0, point: at }],
      );
      return { ok: true, via: "pointer_event" };
    }
    return runPointer(xa11y, native, session, request, [at], async (input) => {
      if (action.kind === "click_at")
        await input.click([at.x, at.y], { button: action.button, count: action.count });
    });
  }
  const from = source
    ? asPoint(pointerTarget(source.element.bounds, source.window?.bounds ?? null))
    : screen?.from;
  let to = screen?.to;
  let dropWindow: Element | undefined;
  if (request.drop) {
    const drop = await resolve(app, request.drop);
    if (
      !drop ||
      secure(drop.element) ||
      (drop.element.pid !== null && drop.element.pid !== app.pid)
    )
      return { ok: false, code: "target_changed" };
    to = asPoint(pointerTarget(drop.element.bounds, drop.window?.bounds ?? null));
    dropWindow = drop.window;
  }
  if (!from || !to) return { ok: false, code: "input_requires_foreground" };
  if (!action.foreground) {
    const windows = native.windows(app.pid);
    const target = captured ?? windowFor(windows, window?.bounds ?? null, from);
    // Posted events are all addressed to one window, so a drag that starts or drops in
    // another needs real input.
    if (
      !target ||
      !within(from, target.bounds) ||
      (source && windowFor(windows, source.window?.bounds ?? null, from)?.id !== target.id) ||
      (request.drop && windowFor(windows, dropWindow?.bounds ?? null, to)?.id !== target.id)
    )
      return { ok: false, code: "input_requires_foreground" };
    await postTransitions(session, native, app.pid, target, dragTransitions(from, to));
    return { ok: true, via: "pointer_event" };
  }
  return runPointer(xa11y, native, session, request, [from, to], async () => {
    const steps = Math.max(
      8,
      Math.min(25, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 24)),
    );
    let at = from;
    native.postDrag(at, "down");
    try {
      for (let step = 1; step <= steps; step++) {
        await NodeTimersPromises.setTimeout(8);
        at = {
          x: from.x + ((to.x - from.x) * step) / steps,
          y: from.y + ((to.y - from.y) * step) / steps,
        };
        native.postDrag(at, "move");
      }
    } finally {
      native.postDrag(at, "up");
    }
  });
}

/** Focuses `element` before keys are posted; a failure stops the step so keys never reach another field. */
async function focusElement(element: Element): Promise<void> {
  if (element.focused) return;
  await element.focus();
  await NodeTimersPromises.setTimeout(FOCUS_SETTLE_MS);
}

/** Focuses a direct AX handle before keys are posted; returns false so caller can fall back safely. */
async function focusDirectElement(direct: DirectAxElement): Promise<boolean> {
  if (direct.focused === true) return true;
  if (!direct.focus()) return false;
  await NodeTimersPromises.setTimeout(FOCUS_SETTLE_MS);
  return true;
}

/**
 * A text element's value as the app reports it now. Element getters keep what
 * was read when the element was found; only navigating reads the app again.
 */
async function liveValue(element: Element, target: ElementTarget): Promise<string | null> {
  const parent = await element.parent().catch(() => null);
  const siblings = parent ? await parent.children().catch(() => []) : [];
  // The field may have been found somewhere new, so match its bounds as found.
  const found = { ...target, bounds: element.bounds };
  return siblings.find((sibling) => identityMatches(sibling, found))?.value ?? null;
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
 * Polls `direct.readValue()` directly (no sibling enumeration!) every 15 ms,
 * returning immediately once the expected text has arrived or stabilized.
 */
async function directValueAfterTyping(
  direct: DirectAxElement,
  before: string | null,
  text: string,
  replace: boolean,
  selected: string | null = null,
): Promise<{ readonly value: string | null; readonly waited: boolean }> {
  const expected = replace
    ? text
    : before !== null && (selected === null || selected === "")
      ? before + text
      : null;
  let value = direct.readValue();
  if (replace && value === text) return { value, waited: false };
  if (!replace && text === "") return { value, waited: false };
  if (!replace && expected !== null && value === expected) return { value, waited: false };
  if (replace && before === null && value === null) return { value, waited: false };
  let waited = 0;
  while (waited < (value === before ? TYPE_SETTLE_MS : TYPE_TIMEOUT_MS)) {
    await NodeTimersPromises.setTimeout(DIRECT_TYPE_POLL_MS);
    waited += DIRECT_TYPE_POLL_MS;
    const next = direct.readValue();
    if (replace && next === text) return { value: next, waited: true };
    if (!replace && expected !== null && next === expected) return { value: next, waited: true };
    if (next === value && next !== before) return { value: next, waited: true };
    value = next;
  }
  return { value, waited: waited > 0 };
}

/**
 * The field's value once typed input has shown up and held still for a poll.
 * Apps take posted keys at their own pace, so long text keeps arriving after
 * the first change.
 */
async function valueAfterTyping(
  element: Element,
  target: ElementTarget,
  before: string | null,
  action: Extract<ComputerAction, { kind: "type" }>,
  selected: string | null = null,
): Promise<{ readonly value: string | null; readonly waited: boolean }> {
  const expected = action.replace
    ? action.text
    : before !== null && (selected === null || selected === "")
      ? before + action.text
      : null;
  let value = await liveValue(element, target);
  if (action.replace && value === action.text) return { value, waited: false };
  if (!action.replace && action.text === "") return { value, waited: false };
  if (!action.replace && expected !== null && value === expected) return { value, waited: false };
  let waited = 0;
  while (waited < (value === before ? TYPE_SETTLE_MS : TYPE_TIMEOUT_MS)) {
    await NodeTimersPromises.setTimeout(FALLBACK_TYPE_POLL_MS);
    waited += FALLBACK_TYPE_POLL_MS;
    const next = await liveValue(element, target);
    if (action.replace && next === action.text) return { value: next, waited: true };
    if (!action.replace && expected !== null && next === expected)
      return { value: next, waited: true };
    if (next === value && next !== before) return { value: next, waited: true };
    value = next;
  }
  return { value, waited: waited > 0 };
}

/** Posts `text` to the app's focused element as one key press per character. */
function postText(native: Pick<MacNative, "postKey">, pid: number, text: string) {
  for (const character of text) {
    const key = textKey(character);
    native.postKey(pid, key.keyCode, true, 0, key.text);
    native.postKey(pid, key.keyCode, false, 0, key.text);
  }
}

/**
 * Replacing sets the value through accessibility. Inserting types real keys,
 * which web apps need to see, and falls back to inserting through
 * accessibility when the app ignores them. Text that never arrived fails.
 */
async function typeText(
  session: WorkerSession,
  native: MacNative,
  pid: number,
  { element, window }: Resolved,
  target: ElementTarget,
  action: Extract<ComputerAction, { kind: "type" }>,
): Promise<WorkerResponse> {
  const before = element.value;
  const took = async (selected: string | null = null) => {
    const { value, waited } = await valueAfterTyping(element, target, before, action, selected);
    if (waited) session.markSettled();
    return typeTookEffect(before, value, action.text, action.replace, selected);
  };
  if (action.replace) {
    await element.setValue(action.text);
    return (await took()) ? { ok: true, via: "accessibility" } : { ok: false, code: "failed" };
  }
  const keyed = await whileActive(
    session,
    native,
    pid,
    keyWindowFor(native, pid, window),
    async () => {
      await focusElement(element);
      // Focus can stay on another field, so trust a selection only where the target's value is.
      const focus = native.focusedText(pid);
      const selected = focus?.value === before ? focus.selected : null;
      postText(native, pid, action.text);
      return took(selected);
    },
  );
  if (keyed) return { ok: true, via: "keyboard_event" };
  await element.typeText(action.text);
  return (await took()) ? { ok: true, via: "accessibility" } : { ok: false, code: "failed" };
}

const XA11Y_TO_AX_ACTION: Readonly<Record<string, string>> = {
  press: "AXPress",
  show_menu: "AXShowMenu",
  raise: "AXRaise",
  confirm: "AXConfirm",
  cancel: "AXCancel",
  pick: "AXPick",
  increment: "AXIncrement",
  decrement: "AXDecrement",
  scroll_to_visible: "AXScrollToVisible",
  show_alternate_ui: "AXShowAlternateUI",
  show_default_ui: "AXShowDefaultUI",
};

type DirectActionOutcome =
  | { readonly kind: "done"; readonly response: WorkerResponse }
  | { readonly kind: "accessibility_insert"; readonly before: string | null }
  | { readonly kind: "fallback" };

/**
 * O(depth) direct AX fast path for press, background click, perform, type, and
 * targeted key actions. Always releases the native AX element in `finally` and
 * conservatively returns `{ kind: "fallback" }` on any ambiguity.
 */
export async function tryDirectAction(
  native: Pick<
    MacNative,
    | "directPathElement"
    | "frontmostPid"
    | "windows"
    | "postActivation"
    | "postKeyWindowClick"
    | "postKey"
    | "focusedText"
    | "menuBar"
  > & { readonly focusedWindowBounds?: (pid: number) => Rect | null },
  session: WorkerSession,
  pid: number,
  request: Extract<WorkerRequest, { kind: "action" }>,
): Promise<DirectActionOutcome> {
  const { target, action } = request;
  if (!target) return { kind: "fallback" };
  const foreground = "foreground" in action && action.foreground === true;
  if (foreground) return { kind: "fallback" };
  if (
    action.kind !== "press" &&
    action.kind !== "click" &&
    action.kind !== "perform" &&
    action.kind !== "type" &&
    action.kind !== "key"
  )
    return { kind: "fallback" };
  if (action.kind === "click" && action.count !== 1) return { kind: "fallback" };
  if (action.kind === "perform" && (action.action === "open" || action.action === "AXOpen"))
    return { kind: "fallback" };

  const direct = native.directPathElement(pid, target.path);
  if (!direct) return { kind: "fallback" };
  const dispatchDirectAxAction = (axName: string): DirectActionOutcome => {
    const code = direct.performActionCode
      ? direct.performActionCode(axName)
      : (axName === "AXPress" ? direct.press() : direct.performAction(axName))
        ? 0
        : AX_ERROR_CANNOT_COMPLETE;
    if (code === 0) return { kind: "done", response: { ok: true, via: "accessibility" } };
    // Never replay uncertain side-effecting writes: only fall back when the action is unsupported.
    if (code === AX_ERROR_ACTION_UNSUPPORTED) return { kind: "fallback" };
    return {
      kind: "done",
      response: {
        ok: false,
        code: "failed",
        detail: { stage: "action", reason: "native_error" },
      },
    };
  };
  try {
    if (!directTargetMatches(direct, target)) return { kind: "fallback" };

    if (action.kind === "press") {
      if (direct.actions().includes("AXPress")) return dispatchDirectAxAction("AXPress");
      return { kind: "fallback" };
    }

    if (action.kind === "click") {
      if (action.button === "left") {
        if (
          SELECTED_BY_PRESS.has(target.role) ||
          ROW_CONTENT.has(target.role) ||
          direct.axRole === "AXRow"
        )
          return { kind: "fallback" };
        if (direct.actions().includes("AXPress")) return dispatchDirectAxAction("AXPress");
        return { kind: "fallback" };
      }
      if (direct.actions().includes("AXShowMenu")) return dispatchDirectAxAction("AXShowMenu");
      return { kind: "fallback" };
    }

    if (action.kind === "perform") {
      // Only dispatch normalized xa11y actions or AppKit custom actions (`name:...`); never raw AX*.
      const axName =
        XA11Y_TO_AX_ACTION[action.action] ??
        (action.action.startsWith("name:") ? action.action : undefined);
      if (!axName) return { kind: "fallback" };
      if (direct.actions().includes(axName)) return dispatchDirectAxAction(axName);
      return { kind: "fallback" };
    }

    if (action.kind === "key") {
      const keyWin = keyWindowForDirect(native, pid, target, direct, session.lease);
      return await whileActive(session, native, pid, keyWin, async () => {
        if (!(await focusDirectElement(direct))) return { kind: "fallback" } as const;
        return { kind: "done", response: await pressKey(native, pid, action) } as const;
      });
    }

    // action.kind === "type"
    if (action.replace) {
      if (!target.editable) return { kind: "fallback" };
      const before = direct.value;
      if (!direct.setValue(action.text)) return { kind: "fallback" };
      const { value, waited } = await directValueAfterTyping(direct, before, action.text, true);
      if (waited) session.markSettled();
      return {
        kind: "done",
        response: typeTookEffect(before, value, action.text, true)
          ? { ok: true, via: "accessibility" }
          : { ok: false, code: "failed" },
      };
    }

    const keyWin = keyWindowForDirect(native, pid, target, direct, session.lease);
    if (!target.editable) {
      return await whileActive(session, native, pid, keyWin, async () => {
        if (!(await focusDirectElement(direct))) return { kind: "fallback" } as const;
        postText(native, pid, action.text);
        return { kind: "done", response: { ok: true, via: "keyboard_event" } } as const;
      });
    }

    const before = direct.value;
    return await whileActive(session, native, pid, keyWin, async () => {
      if (!(await focusDirectElement(direct))) return { kind: "fallback" } as const;
      const focus = native.focusedText(pid);
      const selected = focus?.value === before ? focus.selected : null;
      postText(native, pid, action.text);
      const { value, waited } = await directValueAfterTyping(
        direct,
        before,
        action.text,
        false,
        selected,
      );
      if (waited) session.markSettled();
      if (typeTookEffect(before, value, action.text, false, selected)) {
        return { kind: "done", response: { ok: true, via: "keyboard_event" } } as const;
      }
      return { kind: "accessibility_insert", before } as const;
    });
  } finally {
    direct.release();
  }
}

async function act(
  xa11y: Xa11y,
  native: MacNative,
  session: WorkerSession,
  app: App & { pid: number },
  request: Extract<WorkerRequest, { kind: "action" }>,
): Promise<WorkerResponse> {
  const { action } = request;
  if (action.kind === "wait") {
    session.markSettled();
    return { ok: true };
  }
  if (action.kind === "menu") return pressMenuPath(native, app.pid, action.path);

  const directOutcome = await tryDirectAction(native, session, app.pid, request);
  if (directOutcome.kind === "done") return directOutcome.response;

  let resolved: Resolved | undefined;
  if (request.target) {
    resolved = await resolve(app, request.target);
    if (
      !resolved ||
      secure(resolved.element) ||
      !resolved.element.enabled ||
      (resolved.element.pid !== null && resolved.element.pid !== app.pid)
    )
      return { ok: false, code: "target_changed" };
  }
  if (directOutcome.kind === "accessibility_insert" && action.kind === "type" && request.target) {
    if (!resolved) return { ok: false, code: "target_changed" };
    if (!resolved.element.editable) return { ok: false, code: "unsupported_action" };
    await resolved.element.typeText(action.text);
    const { value, waited } = await valueAfterTyping(
      resolved.element,
      request.target,
      directOutcome.before,
      action,
    );
    if (waited) session.markSettled();
    return typeTookEffect(directOutcome.before, value, action.text, false)
      ? { ok: true, via: "accessibility" }
      : { ok: false, code: "failed" };
  }
  if (action.kind === "key") {
    const target = resolved;
    if (!target) return pressKey(native, app.pid, action);
    return whileActive(
      session,
      native,
      app.pid,
      keyWindowFor(native, app.pid, target.window),
      async () => {
        await focusElement(target.element);
        return pressKey(native, app.pid, action);
      },
    );
  }
  if (action.kind === "type" && !request.target) {
    // Like press: keys go to whatever has focus. A value can only be replaced on a target.
    if (action.replace) return { ok: false, code: "unsupported_action" };
    postText(native, app.pid, action.text);
    return { ok: true, via: "keyboard_event" };
  }
  if (action.kind === "click_at" || action.kind === "move_at" || action.kind === "drag")
    return pointerGesture(xa11y, native, session, app, request, resolved);
  if (!resolved) return { ok: false, code: "target_changed" };
  const { element, window } = resolved;
  if (action.kind === "type") {
    if (!request.target || (action.replace && !element.editable))
      return { ok: false, code: "unsupported_action" };
    if (!element.editable) {
      // Some fields, such as Slack's search box, take keys but not accessibility text.
      await whileActive(
        session,
        native,
        app.pid,
        keyWindowFor(native, app.pid, window),
        async () => {
          await focusElement(element);
          postText(native, app.pid, action.text);
        },
      );
      return { ok: true, via: "keyboard_event" };
    }
    return typeText(session, native, app.pid, resolved, request.target, action);
  }
  // foreground: true asks for the real pointer, so it skips accessibility shortcuts.
  const foreground = "foreground" in action && action.foreground === true;
  const inWeb = clickNeedsPointer(action, element.role, true)
    ? await insideWebArea(element)
    : undefined;
  const pointerOnly = inWeb === true;
  if (
    action.kind === "click" &&
    action.button === "left" &&
    action.count === 1 &&
    !foreground &&
    !pointerOnly
  ) {
    const row = await rowToSelect(element, inWeb);
    if (row) {
      try {
        await row.select();
        return { ok: true, via: "accessibility" };
      } catch {
        // A row xa11y cannot select still gets the press or posted click below.
      }
    }
  }
  if (action.kind === "perform" && action.action === "open") {
    const opened = await openFromFileDialog(element);
    if (opened) return opened;
  }
  const background =
    foreground || pointerOnly ? undefined : backgroundAction(action, element.actions);
  if (background) {
    await element.performAction(background);
    return { ok: true, via: "accessibility" };
  }
  if (action.kind === "scroll" && !foreground) {
    // Scroll views usually own the page actions; walk up from the element.
    const name = scrollPageAction(action.dx, action.dy);
    let ancestor = await element.parent();
    for (let level = 0; ancestor && level < 8; level++) {
      if (ancestor.actions.includes(name)) {
        await ancestor.performAction(name);
        return { ok: true, via: "accessibility" };
      }
      ancestor = await ancestor.parent();
    }
  }
  if (action.kind === "press" || action.kind === "perform")
    return { ok: false, code: "unsupported_action" };
  // A posted click needs the item on screen; sidebars clip or scroll away most of theirs.
  // Element properties are a snapshot, so poll until the item moves into view.
  let shown = resolved;
  if (
    request.target &&
    ((element.bounds?.height ?? 0) < 8 || request.target.states.includes("offscreen")) &&
    element.actions.includes("scroll_to_visible")
  ) {
    await element.performAction("scroll_to_visible");
    const initialBounds = element.bounds;
    const windowBounds = resolved.window?.bounds ?? null;
    let live: Resolved | undefined;
    for (let waited = 0; waited <= SCROLL_MAX_MS; waited += SCROLL_POLL_MS) {
      if (waited > 0) await NodeTimersPromises.setTimeout(SCROLL_POLL_MS);
      if (waited < SCROLL_MAX_MS) {
        const probe = native.directPathElement(app.pid, resolved.path);
        if (probe) {
          let movedIntoView = false;
          try {
            movedIntoView =
              !sameBounds(probe.bounds, initialBounds) &&
              (probe.bounds?.height ?? 0) >= 8 &&
              pointerTarget(probe.bounds, windowBounds) !== undefined;
          } finally {
            probe.release();
          }
          if (!movedIntoView) continue;
        }
      }
      live = await reread(app, request.target, resolved.path);
      if (
        live &&
        !sameBounds(live.element.bounds, initialBounds) &&
        (live.element.bounds?.height ?? 0) >= 8 &&
        pointerTarget(live.element.bounds, live.window?.bounds ?? null) !== undefined
      )
        break;
    }
    live ??=
      (await reread(app, request.target, resolved.path)) ?? (await resolve(app, request.target));
    if (!live) return { ok: false, code: "target_changed" };
    shown = live;
  }
  const point = pointerTarget(shown.element.bounds, shown.window?.bounds ?? null);
  if (!point) return { ok: false, code: "input_requires_foreground" };
  if (!action.foreground) {
    const at = { x: point[0], y: point[1] };
    const target = windowFor(native.windows(app.pid), shown.window?.bounds ?? null, at);
    if (!target) return { ok: false, code: "input_requires_foreground" };
    return postPointer(session, native, app.pid, target, at, action, !pointerOnly);
  }
  // Real pointer input moves the user's cursor and lands on whatever window is
  // on top, so it runs only when the app is frontmost and owns the target point.
  return runPointer(
    xa11y,
    native,
    session,
    request,
    [{ x: point[0], y: point[1] }],
    async (input) => {
      if (action.kind === "click")
        await input.click(point, { button: action.button, count: action.count });
      else if (action.kind === "scroll") await input.scroll(point, action.dx, action.dy);
    },
  );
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
  App: Xa11y["App"],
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
    const app = await appByName(App, native, request.app, cache);
    if (app && app.pid !== null) focus.watch(app.pid);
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

async function execute(
  request: WorkerRequest,
  stage: (value: FailureStage) => void,
  focusGuard: (native: MacNative) => FocusGuard,
  session: WorkerSession,
): Promise<WorkerResponse> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This isolated CLI worker runs before an Effect runtime exists.
  if (process.platform !== "darwin") return { ok: false, code: "unavailable" };
  stage("load");
  const xa11y = requireNative("@crowecawcaw/xa11y") as Xa11y;
  const { App } = xa11y;
  const native = await (nativeLibrary ??= loadMacNative());
  if (request.kind === "permissions")
    return {
      ok: true,
      permissions: {
        accessibility: native.isAccessibilityTrusted(),
        screenRecording: native.canCaptureScreen(),
      },
    };
  const focus = focusGuard(native);
  const guarding = focusGuardFor(request);
  if (guarding === "disarm") focus.disarm();
  if (guarding === "arm") focus.arm();
  try {
    stage("app_lookup");
    if (request.kind === "open") return await openApp(App, native, request, focus, session.cache);
    const app =
      request.kind === "snapshot"
        ? await appByName(App, native, request.app, session.cache)
        : await appByPid(App, request.pid, request.app, session.cache);
    if (!app) return { ok: false, code: "app_not_running" };
    if (app.name !== request.app || app.pid === null) {
      if (request.kind === "action") invalidatePid(session.cache, request.pid, request.app);
      return { ok: false, code: "target_changed" };
    }
    const attached = app as App & { pid: number };
    focus.watch(attached.pid);
    if (request.kind === "action") {
      stage("action");
      return await act(xa11y, native, session, attached, request);
    }
    stage("element_tree");
    return await takeSnapshot(native, attached, request, stage);
  } finally {
    focus.finish();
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

/**
 * Loads the native libraries while a started worker waits for its first request, then reads
 * the Dock's application element once: xa11y's first read of any app costs 60-80 ms, and the
 * Dock always answers and holds no user data.
 */
function preload() {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This isolated CLI worker runs before an Effect runtime exists.
  if (process.platform !== "darwin") return;
  // A failed load fails the first request instead, as it would without the preload.
  const nativePromise = (nativeLibrary ??= loadMacNative());
  Promise.all([
    Promise.resolve().then(() => requireNative("@crowecawcaw/xa11y") as Xa11y),
    nativePromise.catch(() => undefined),
  ])
    .then(async ([xa11y, native]) => {
      let dock = native?.pidsByWindowName("Dock")[0];
      if (dock === undefined) {
        const { stdout } = await execFile("/usr/bin/pgrep", [
          "-x",
          "-U",
          String(process.getuid?.() ?? ""),
          "Dock",
        ]);
        const parsed = Number.parseInt(stdout, 10);
        if (Number.isInteger(parsed)) dock = parsed;
      }
      return dock !== undefined ? xa11y.App.byPid(dock, { timeout: 0 }) : undefined;
    })
    .catch(() => undefined);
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
  const respond = async (raw: string) => {
    let response: WorkerResponse;
    let stage: FailureStage = "request";
    let request: WorkerRequest | undefined;
    let actionSettled = false;
    const workerSession: WorkerSession = {
      keepLease: session,
      cache,
      lease,
      markSettled: () => {
        actionSettled = true;
      },
    };
    try {
      request = decodeRequest(raw);
      // Release any active virtual activation lease before non-action requests.
      const releasedWithSettle = request.kind !== "action" ? await lease.release() : false;
      // AX writes can return before the app handles its events. Yield briefly before the
      // closing observation only when the previous action did not already wait/settle.
      if (
        previousWasAction &&
        request.kind === "snapshot" &&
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
  process.stdin.setEncoding("utf8");
  try {
    let raw = "";
    let requests = 0;
    for await (const chunk of process.stdin) {
      raw += String(chunk);
      if (session) {
        let newline: number;
        while ((newline = raw.indexOf("\n")) !== -1) {
          if (
            Buffer.byteLength(raw.slice(0, newline)) > MAX_REQUEST_BYTES ||
            ++requests > MAX_SESSION_REQUESTS
          )
            return;
          await respond(raw.slice(0, newline));
          raw = raw.slice(newline + 1);
        }
      }
      if (Buffer.byteLength(raw) > MAX_REQUEST_BYTES) {
        await respond("");
        return;
      }
    }
    if (!session) await respond(raw);
  } finally {
    await lease.release();
    guard?.disarm();
  }
}
