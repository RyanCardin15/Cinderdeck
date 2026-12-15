import type { ElementTarget, NativeSnapshot } from "./protocol.ts";

type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

const CONTAINER_ROLES = new Set(["group", "generic", "unknown", "section", "layout_area", "pane"]);
// Every Chromium node advertises these, so they say nothing about a container.
const PASSIVE_ACTIONS = new Set(["show_menu", "scroll_to_visible", "scroll_into_view", "focus"]);

/** Unnamed layout containers. They are walked through but not returned. */
export function isAnonymousContainer(element: {
  readonly role: string;
  readonly name: string | null;
  readonly value: string | null;
  readonly description: string | null;
  readonly actions: readonly string[];
}): boolean {
  return (
    CONTAINER_ROLES.has(element.role) &&
    !element.name &&
    !element.value &&
    !element.description &&
    element.actions.every((action) => PASSIVE_ACTIONS.has(action))
  );
}

const CUSTOM_ACTION = /^name:(.*?)\n_target:/su;
const ACTION_LABEL_CACHE_MAX = 1024;
const actionLabelCache = new Map<string, string>();

/**
 * How an agent sees an action. xa11y lists an AppKit custom action as its snake-cased
 * description, `name:_mark as _unread\n_target:0x0\n_selector:(null)`; agents see its title in
 * quotes, "Mark as Unread", and perform takes that title.
 */
function actionLabel(action: string): string {
  // Fast path: standard accessibility actions never carry the AppKit custom-action prefix.
  if (!action.startsWith("name:")) return action;
  const cached = actionLabelCache.get(action);
  if (cached !== undefined) return cached;
  const title = CUSTOM_ACTION.exec(action)?.[1];
  const label =
    title === undefined
      ? action
      : JSON.stringify(
          title.replace(/_(\p{Ll})/gu, (_match, letter: string) => letter.toUpperCase()),
        );
  if (actionLabelCache.size >= ACTION_LABEL_CACHE_MAX) actionLabelCache.clear();
  actionLabelCache.set(action, label);
  return label;
}

/** The listed action an agent named, by its action name or a custom action's title. */
export function listedAction(actions: readonly string[], requested: string): string | undefined {
  if (actions.includes(requested)) return requested;
  const quoted = requested.startsWith('"') ? requested : JSON.stringify(requested);
  return actions.find((action) => action !== requested && actionLabel(action) === quoted);
}

/** Action lists this long are written once per response, then named by the first ref listing them. */
const SHARED_ACTIONS_LENGTH = 40;

const hasArea = (rect: Rect | null | undefined): rect is Rect =>
  !!rect &&
  Number.isFinite(rect.x) &&
  Number.isFinite(rect.y) &&
  Number.isFinite(rect.width) &&
  Number.isFinite(rect.height) &&
  rect.width > 0 &&
  rect.height > 0;

/** The visible part of `rect` within `clip`, or null when they do not overlap. */
function intersect(rect: Rect, clip: Rect): Rect | null {
  const x = Math.max(rect.x, clip.x);
  const y = Math.max(rect.y, clip.y);
  const right = Math.min(rect.x + rect.width, clip.x + clip.width);
  const bottom = Math.min(rect.y + rect.height, clip.y + clip.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

/**
 * Whether an element lies entirely outside the visible area of its window or
 * scroll area. Elements without usable bounds are kept: containers often
 * report none while their children are on screen.
 */
export const isOffscreen = (bounds: Rect | null, clip: Rect | null) =>
  hasArea(bounds) && clip !== null && intersect(bounds, clip) === null;

/** The clip for an element's children. Windows and scroll areas clip their content. */
export function childClip(axRole: string, bounds: Rect | null, clip: Rect | null): Rect | null {
  if ((axRole !== "AXWindow" && axRole !== "AXScrollArea") || !hasArea(bounds)) return clip;
  // A scroll area wholly outside its clip shows none of its content.
  return clip
    ? (intersect(bounds, clip) ?? { x: bounds.x, y: bounds.y, width: 0, height: 0 })
    : bounds;
}

/** Lowercased words of a query; an element matches when it contains all of them. */
export const queryTerms = (query: string | undefined) =>
  (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);

export const matchesQuery = (
  terms: readonly string[],
  element: {
    readonly name: string | null;
    readonly value: string | null;
    readonly description: string | null;
  },
) => {
  const text =
    `${element.name ?? ""} ${element.value ?? ""} ${element.description ?? ""}`.toLowerCase();
  return terms.every((term) => text.includes(term));
};

const quote = (text: string, max: number) =>
  JSON.stringify(text.length > max ? `${text.slice(0, max)}…` : text);

const INDENTS = Array.from({ length: 13 }, (_, depth) => "  ".repeat(depth));

function isVisibleAction(action: string, offscreen: boolean): boolean {
  return !PASSIVE_ACTIONS.has(action) || (offscreen && action === "scroll_to_visible");
}

/**
 * One element per line, indented by depth: `[ref] role "name" = "value" (states) {actions} @x,y wxh`.
 * With `shared`, a long action list already written in the same response is written as
 * `{actions of [ref]}`: Messages lists the same twenty tapback and reply actions on every message.
 */
export function formatElement(element: ElementTarget, shared?: Map<string, number>): string {
  const indent = INDENTS[Math.min(Math.max(element.depth, 0), 12)] ?? "";
  const parts = [`${indent}[${element.ref}] ${element.role}`];
  if (element.name) parts.push(quote(element.name, 160));
  if (element.value !== null && element.value !== "" && element.value !== element.name)
    parts.push(`= ${quote(element.value, 300)}`);
  if (element.description && element.description !== element.name)
    parts.push(`- ${quote(element.description, 120)}`);
  if (element.states.length || !element.enabled || element.editable) {
    let statesText = element.states.join(", ");
    let hasState = element.states.length > 0;
    if (!element.enabled) {
      statesText = hasState ? `${statesText}, disabled` : "disabled";
      hasState = true;
    }
    if (element.editable) {
      statesText = hasState ? `${statesText}, editable` : "editable";
    }
    parts.push(`(${statesText})`);
  }
  if (element.actions.length) {
    const offscreen = element.states.length > 0 && element.states.includes("offscreen");
    let listed = "";
    let visibleCount = 0;
    for (let i = 0; i < element.actions.length; i++) {
      const action = element.actions[i]!;
      if (!isVisibleAction(action, offscreen)) continue;
      const label = actionLabel(action);
      listed = visibleCount++ === 0 ? label : `${listed}, ${label}`;
    }
    if (listed) {
      const first = listed.length >= SHARED_ACTIONS_LENGTH ? shared?.get(listed) : undefined;
      if (first !== undefined) parts.push(`{actions of [${first}]}`);
      else {
        if (listed.length >= SHARED_ACTIONS_LENGTH) shared?.set(listed, element.ref);
        parts.push(`{${listed}}`);
      }
    }
  }
  const bounds = element.bounds;
  if (hasArea(bounds))
    parts.push(
      `@${Math.round(bounds.x)},${Math.round(bounds.y)} ${Math.round(bounds.width)}x${Math.round(bounds.height)}`,
    );
  if (element.context?.length)
    parts.push(`in ${element.context.map((name) => quote(name, 60)).join(" > ")}`);
  return parts.join(" ");
}

const identityKey = (element: ElementTarget) =>
  `${element.role.length}:${element.role}\0${element.stableId === null ? "n" : `${element.stableId.length}:${element.stableId}`}\0${element.name === null ? "n" : `s${element.name}`}`;

const sameIdentityFields = (a: ElementTarget, b: ElementTarget) =>
  a.role === b.role && a.stableId === b.stableId && a.name === b.name;

function isLexLess(a: readonly number[], b: readonly number[]): boolean {
  const min = Math.min(a.length, b.length);
  for (let i = 0; i < min; i++) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]!;
  }
  return a.length < b.length;
}

function isStrictPathPrefix(prefix: readonly number[], path: readonly number[]): boolean {
  const len = prefix.length;
  if (len === 0 || len >= path.length) return false;
  for (let i = 0; i < len; i++) {
    if (prefix[i]! !== path[i]!) return false;
  }
  return true;
}

/** Each element's nearest ancestor among the returned elements, by tree path. */
function returnedParents(elements: readonly ElementTarget[], buildByPath: boolean) {
  const count = elements.length;
  const pathKeys = new Array<string>(count);
  let ordered = true;
  for (let i = 0; i < count; i++) {
    const path = elements[i]!.path;
    pathKeys[i] = path.join(".");
    if (ordered && i > 0 && !isLexLess(elements[i - 1]!.path, path)) ordered = false;
  }
  const byPath = buildByPath || !ordered ? new Map<string, number>() : undefined;
  if (byPath) {
    for (let i = 0; i < count; i++) byPath.set(pathKeys[i]!, i);
  }
  const parentIndex = new Int32Array(count).fill(-1);
  if (ordered) {
    const stack: number[] = [];
    for (let i = 0; i < count; i++) {
      const path = elements[i]!.path;
      while (
        stack.length > 0 &&
        !isStrictPathPrefix(elements[stack[stack.length - 1]!]!.path, path)
      ) {
        stack.pop();
      }
      if (stack.length > 0) parentIndex[i] = stack[stack.length - 1]!;
      if (path.length > 0) stack.push(i);
    }
  } else {
    for (let i = 0; i < count; i++) {
      const key = pathKeys[i]!;
      let dot = key.lastIndexOf(".");
      while (dot > 0) {
        const parent = byPath!.get(key.slice(0, dot));
        if (parent !== undefined) {
          parentIndex[i] = parent;
          break;
        }
        dot = key.lastIndexOf(".", dot - 1);
      }
    }
  }
  return { pathKeys, byPath, parentIndex };
}

/**
 * Renumbers a fresh walk so elements of `previous` still there keep their refs: same role, name and
 * identifier, at the same place under the same kept ancestor, or an identity unique in both walks
 * (it moved). Every other element, renamed ones too, gets a ref from `nextRef` up, so a ref that
 * left the tree is never handed to another element.
 */
export function carryRefs(
  previous: readonly ElementTarget[],
  next: readonly ElementTarget[],
  nextRef: number,
): { readonly elements: ElementTarget[]; readonly nextRef: number } {
  const nextCount = next.length;
  let fresh = nextRef;
  if (previous.length === 0) {
    const elements = new Array<ElementTarget>(nextCount);
    for (let i = 0; i < nextCount; i++) elements[i] = { ...next[i]!, ref: fresh++ };
    return { elements, nextRef: fresh };
  }
  const prevCount = previous.length;
  const before = returnedParents(previous, true);
  const after = returnedParents(next, false);
  // Build identity uniqueness maps lazily only when an element misses its path match.
  let beforeUnique: Map<string, number> | undefined;
  let afterCounts: Map<string, number> | undefined;
  const ensureIdentityMaps = () => {
    if (beforeUnique !== undefined) return;
    beforeUnique = new Map<string, number>();
    for (let i = 0; i < prevCount; i++) {
      const id = identityKey(previous[i]!);
      beforeUnique.set(id, beforeUnique.has(id) ? -2 : i);
    }
    afterCounts = new Map<string, number>();
    for (let i = 0; i < nextCount; i++) {
      const id = identityKey(next[i]!);
      afterCounts.set(id, (afterCounts.get(id) ?? 0) + 1);
    }
  };
  const keptPrevIndex = new Int32Array(nextCount).fill(-1);
  const taken = new Uint8Array(prevCount);
  const elements = new Array<ElementTarget>(nextCount);
  for (let i = 0; i < nextCount; i++) {
    const element = next[i]!;
    const parentIdx = after.parentIndex[i]!;
    const prevParentIdx = parentIdx !== -1 ? keptPrevIndex[parentIdx]! : -1;
    let matchIdx = -1;
    if (parentIdx === -1 || prevParentIdx !== -1) {
      let targetPathKey: string;
      if (parentIdx !== -1 && prevParentIdx !== -1) {
        const prevParentKey = before.pathKeys[prevParentIdx]!;
        const afterParentKey = after.pathKeys[parentIdx]!;
        if (prevParentKey === afterParentKey) {
          targetPathKey = after.pathKeys[i]!;
        } else {
          const suffix = after.pathKeys[i]!.slice(afterParentKey.length + 1);
          targetPathKey = prevParentKey ? `${prevParentKey}.${suffix}` : suffix;
        }
      } else {
        targetPathKey = after.pathKeys[i]!;
      }
      const candIdx = before.byPath!.get(targetPathKey);
      if (
        candIdx !== undefined &&
        before.parentIndex[candIdx] === prevParentIdx &&
        sameIdentityFields(previous[candIdx]!, element)
      ) {
        matchIdx = candIdx;
      }
    }
    if (matchIdx === -1 && (element.name || element.stableId)) {
      ensureIdentityMaps();
      const id = identityKey(element);
      if (afterCounts!.get(id) === 1) {
        const uniquePrevIdx = beforeUnique!.get(id);
        if (uniquePrevIdx !== undefined && uniquePrevIdx >= 0) matchIdx = uniquePrevIdx;
      }
    }
    if (matchIdx !== -1 && taken[matchIdx] === 1) matchIdx = -1;
    if (matchIdx === -1) {
      elements[i] = { ...element, ref: fresh++ };
    } else {
      keptPrevIndex[i] = matchIdx;
      taken[matchIdx] = 1;
      elements[i] = { ...element, ref: previous[matchIdx]!.ref };
    }
  }
  return { elements, nextRef: fresh };
}

function header(snapshot: NativeSnapshot, snapshotId: string) {
  const notes = [
    `${snapshot.elements.length} elements`,
    snapshot.frontmost ? "app is frontmost" : "app is in the background",
    ...(snapshot.offscreen
      ? [`${snapshot.offscreen} offscreen skipped (includeOffscreen=true shows them)`]
      : []),
    ...(snapshot.nextOffset !== undefined ? [`more: pass offset=${snapshot.nextOffset}`] : []),
    ...(snapshot.truncated ? ["truncated: narrow with query, roles or root"] : []),
  ];
  return `${snapshot.app} snapshotId=${snapshotId} (${notes.join("; ")})`;
}

/** The text an agent reads for a snapshot. */
export function formatSnapshot(snapshot: NativeSnapshot, snapshotId: string): string {
  const shared = new Map<string, number>();
  return [
    header(snapshot, snapshotId),
    ...(snapshot.menus?.length ? [`menus: ${snapshot.menus.join(" | ")}`] : []),
    ...snapshot.elements.map((element) => formatElement(element, shared)),
  ].join("\n");
}

/** Sorted refs as runs, such as `4, 9-12`. */
function refRanges(refs: readonly number[]) {
  const runs: [number, number][] = [];
  for (const ref of refs.toSorted((a, b) => a - b)) {
    const last = runs.at(-1);
    if (last && ref === last[1] + 1) last[1] = ref;
    else runs.push([ref, ref]);
  }
  return runs.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(", ");
}

function stateAt(element: ElementTarget, index: number): string | undefined {
  const len = element.states.length;
  if (index < len) return element.states[index];
  let extra = index - len;
  if (!element.enabled) {
    if (extra === 0) return "disabled";
    extra--;
  }
  if (element.editable && extra === 0) return "editable";
  return undefined;
}

function sameRenderedStates(a: ElementTarget, b: ElementTarget): boolean {
  const aCount = a.states.length + (a.enabled ? 0 : 1) + (a.editable ? 1 : 0);
  const bCount = b.states.length + (b.enabled ? 0 : 1) + (b.editable ? 1 : 0);
  if (aCount !== bCount) return false;
  if (aCount === 0) return true;
  if (a.enabled === b.enabled && a.editable === b.editable) {
    const len = a.states.length;
    for (let i = 0; i < len; i++) {
      if (a.states[i] !== b.states[i]) return false;
    }
    return true;
  }
  for (let i = 0; i < aCount; i++) {
    if (stateAt(a, i) !== stateAt(b, i)) return false;
  }
  return true;
}

function sameRenderedActions(
  a: readonly string[],
  b: readonly string[],
  offscreen: boolean,
): boolean {
  if (a === b) return true;
  let i = 0;
  let j = 0;
  const aLen = a.length;
  const bLen = b.length;
  while (true) {
    while (i < aLen && !isVisibleAction(a[i]!, offscreen)) i++;
    while (j < bLen && !isVisibleAction(b[j]!, offscreen)) j++;
    if (i === aLen || j === bLen) return i === aLen && j === bLen;
    const aAct = a[i++]!;
    const bAct = b[j++]!;
    if (aAct !== bAct && actionLabel(aAct) !== actionLabel(bAct)) return false;
  }
}

function sameRenderedContext(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  const aLen = a?.length ?? 0;
  const bLen = b?.length ?? 0;
  if (aLen !== bLen) return false;
  for (let i = 0; i < aLen; i++) {
    const ca = a![i]!;
    const cb = b![i]!;
    if (ca === cb) continue;
    if (ca.length <= 60 || cb.length <= 60 || ca.slice(0, 60) !== cb.slice(0, 60)) return false;
  }
  return true;
}

function sameRenderedBounds(a: Rect | null, b: Rect | null): boolean {
  if (a === b) return true;
  const aValid = hasArea(a);
  const bValid = hasArea(b);
  if (!aValid && !bValid) return true;
  if (!aValid || !bValid) return false;
  return (
    Math.round(a.x) === Math.round(b.x) &&
    Math.round(a.y) === Math.round(b.y) &&
    Math.round(a.width) === Math.round(b.width) &&
    Math.round(a.height) === Math.round(b.height)
  );
}

/**
 * Compares two same-ref elements without formatting either line, matching `formatElement`
 * plus full-text checks so unchanged and moved-only elements allocate zero strings.
 */
function compareElements(old: ElementTarget, element: ElementTarget): "same" | "moved" | "changed" {
  if (old === element) return "same";
  if (
    old.name !== element.name ||
    old.value !== element.value ||
    old.description !== element.description ||
    old.role !== element.role ||
    Math.min(Math.max(old.depth, 0), 12) !== Math.min(Math.max(element.depth, 0), 12) ||
    !sameRenderedStates(old, element) ||
    !sameRenderedActions(
      old.actions,
      element.actions,
      element.states.length > 0 && element.states.includes("offscreen"),
    ) ||
    !sameRenderedContext(old.context, element.context)
  ) {
    return "changed";
  }
  return sameRenderedBounds(old.bounds, element.bounds) ? "same" : "moved";
}

/**
 * What changed between two carried-over snapshots of one view: `~` changed lines and `+` new
 * elements in tree order, then the refs that are gone, then refs that only moved or resized under
 * the same parent, so content reflowing a few pixels doesn't turn everything below into `~` lines.
 */
export function changeLines(previous: NativeSnapshot, snapshot: NativeSnapshot): string[] {
  const before = new Map<number, ElementTarget>();
  const parentsBefore = new Map<number, number | undefined>();
  const prevAncestors: ElementTarget[] = [];
  for (let i = 0; i < previous.elements.length; i++) {
    const element = previous.elements[i]!;
    before.set(element.ref, element);
    while (
      prevAncestors.length > 0 &&
      prevAncestors[prevAncestors.length - 1]!.depth >= element.depth
    ) {
      prevAncestors.pop();
    }
    parentsBefore.set(
      element.ref,
      prevAncestors.length > 0 ? prevAncestors[prevAncestors.length - 1]!.ref : undefined,
    );
    prevAncestors.push(element);
  }
  const ancestors: ElementTarget[] = [];
  const lines: string[] = [];
  const moved: number[] = [];
  const shared = new Map<string, number>();
  for (let i = 0; i < snapshot.elements.length; i++) {
    const element = snapshot.elements[i]!;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1]!.depth >= element.depth) {
      ancestors.pop();
    }
    const parent = ancestors.length > 0 ? ancestors[ancestors.length - 1]!.ref : undefined;
    ancestors.push(element);
    const old = before.get(element.ref);
    if (old === undefined) {
      lines.push(`+ ${formatElement(element, shared)}`);
      continue;
    }
    before.delete(element.ref);
    const reparented = parentsBefore.get(element.ref) !== parent;
    if (!reparented) {
      const diff = compareElements(old, element);
      if (diff === "same") continue;
      if (diff === "moved") {
        moved.push(element.ref);
        continue;
      }
    }
    lines.push(
      `~ ${formatElement(element, shared)}${reparented ? (parent === undefined ? " (now top level)" : ` (now under [${parent}])`) : ""}`,
    );
  }
  if (before.size) lines.push(`removed: ${refRanges([...before.keys()])}`);
  if (moved.length) lines.push(`moved: ${refRanges(moved)}`);
  const menus = snapshot.menus?.join(" | ") ?? "";
  if (menus !== (previous.menus?.join(" | ") ?? "")) lines.unshift(`menus: ${menus || "none"}`);
  return lines;
}

export function formatChanges(
  previous: NativeSnapshot,
  snapshot: NativeSnapshot,
  snapshotId: string,
  precomputedLines?: readonly string[],
): string {
  const lines = precomputedLines ?? changeLines(previous, snapshot);
  return [
    header(snapshot, snapshotId),
    lines.length
      ? "Changes since the snapshot you acted on (~ changed, + new, moved: only position or size changed; other refs are unchanged):"
      : "No changes since the snapshot you acted on.",
    ...lines,
  ].join("\n");
}
