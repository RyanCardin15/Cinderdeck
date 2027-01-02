import { expect, it } from "@effect/vitest";
import type { ElementTarget, NativeSnapshot } from "./protocol.ts";
import {
  carryRefs,
  changeLines,
  childClip,
  formatChanges,
  formatElement,
  formatSnapshot,
  isAnonymousContainer,
  isOffscreen,
  matchesQuery,
  queryTerms,
  withRecords,
} from "./snapshotTree.ts";

const element = (
  fields: Partial<ElementTarget> & Pick<ElementTarget, "role" | "path" | "depth">,
): ElementTarget => ({
  ref: 0,
  name: null,
  value: null,
  enabled: true,
  editable: false,
  actions: [],
  bounds: null,
  description: null,
  states: [],
  stableId: null,
  ...fields,
});
const numbered = (elements: readonly ElementTarget[]) =>
  elements.map((item, index) => ({ ...item, ref: index + 1 }));
const view = (app: string, elements: readonly ElementTarget[]): NativeSnapshot => ({
  app,
  pid: 1,
  truncated: false,
  offscreen: 0,
  frontmost: false,
  elements,
});
const changes = (before: readonly ElementTarget[], after: readonly ElementTarget[]) =>
  formatChanges(view("Calculator", before), view("Calculator", after), "next").split("\n").slice(1);

// macOS Calculator in basic mode as the native worker walks it: the display in
// an Edit field group, then 20 keys. Its display text is the element's name.
const KEYS = [
  ["Delete", "Delete"],
  ["All Clear", "AllClear"],
  ["Percent", "Percent"],
  ["Divide", "Divide"],
  ["7", "Seven"],
  ["8", "Eight"],
  ["9", "Nine"],
  ["Multiply", "Multiply"],
  ["4", "Four"],
  ["5", "Five"],
  ["6", "Six"],
  ["Subtract", "Subtract"],
  ["1", "One"],
  ["2", "Two"],
  ["3", "Three"],
  ["Add", "Add"],
  ["Change Sign", "Negate"],
  ["0", "Zero"],
  ["Point", "Decimal"],
  ["Equals", "Equals"],
] as const;
const keypad = [0, 0, 0, 0, 0];
function calculator(
  display: { readonly text: string; readonly x: number; readonly width: number },
  state: { readonly entered?: boolean; readonly lastExpression?: string } = {},
) {
  // Pressing = inserts a Last Expression group first, shifting every key's tree path.
  const shift = state.lastExpression === undefined ? 0 : 1;
  return numbered([
    element({
      role: "window",
      name: "Calculator",
      stableId: "main",
      path: [0],
      depth: 1,
      actions: ["raise", "focus"],
      bounds: { x: 4890, y: 30, width: 230, height: 408 },
    }),
    element({
      role: "split_group",
      stableId: "main, SidebarNavigationSplitView",
      path: [0, 0, 0],
      depth: 2,
      actions: ["focus"],
      bounds: { x: 4890, y: 30, width: 230, height: 408 },
    }),
    ...(state.lastExpression === undefined
      ? []
      : [
          element({
            role: "group",
            name: "Last Expression",
            stableId: "StandardResultView",
            path: [...keypad, 0],
            depth: 3,
            bounds: { x: 4900, y: 88, width: 210, height: 29 },
          }),
          element({
            role: "static_text",
            name: state.lastExpression,
            value: state.lastExpression,
            path: [...keypad, 0, 0],
            depth: 4,
            bounds: { x: 5072, y: 89, width: 38, height: 26 },
          }),
        ]),
    element({
      role: "group",
      name: "Edit field",
      stableId: "StandardInputView",
      path: [...keypad, shift],
      depth: 3,
      bounds: { x: 4900, y: 116, width: 210, height: 42 },
    }),
    element({
      role: "static_text",
      name: display.text,
      value: display.text,
      path: [...keypad, shift, 0],
      depth: 4,
      bounds: { x: display.x, y: 119, width: display.width, height: 36 },
    }),
    ...KEYS.map(([name, stableId], index) => {
      // All Clear becomes Clear, a different element, once a number is entered.
      const clear = state.entered && name === "All Clear";
      return element({
        role: "button",
        name: clear ? "Clear" : name,
        stableId: clear ? "Clear" : stableId,
        path: [...keypad, shift + 1 + index],
        depth: 3,
        actions: ["press", "focus"],
        bounds: {
          x: 4900 + 54 * (index % 4),
          y: 163 + 54 * Math.floor(index / 4),
          width: 48,
          height: 48,
        },
      });
    }),
  ]);
}

it("reports only what each Calculator key changed and never reuses a ref", () => {
  const start = calculator({ text: "0", x: 5091, width: 19 });
  const seven = carryRefs(
    start,
    calculator({ text: "7", x: 5092, width: 18 }, { entered: true }),
    start.length + 1,
  );
  expect(changes(start, seven.elements)).toEqual([
    "Changes since the snapshot you acted on (~ changed, + new, moved: only position or size changed; other refs are unchanged):",
    '+         [25] static_text "7" @5092,119 18x36',
    '+       [26] button "Clear" {press} @4954,163 48x48',
    "removed: 4, 6",
  ]);
  const sum = carryRefs(
    seven.elements,
    calculator({ text: "7+8", x: 5055, width: 55 }, { entered: true }),
    seven.nextRef,
  );
  const equals = carryRefs(
    sum.elements,
    calculator({ text: "15", x: 5077, width: 33 }, { lastExpression: "7+8" }),
    sum.nextRef,
  );
  expect(changes(sum.elements, equals.elements)).toEqual([
    "Changes since the snapshot you acted on (~ changed, + new, moved: only position or size changed; other refs are unchanged):",
    '+       [28] group "Last Expression" @4900,88 210x29',
    '~         [27] static_text "7+8" @5072,89 38x26 (now under [28])',
    '+         [29] static_text "15" @5077,119 33x36',
    '+       [30] button "All Clear" {press} @4954,163 48x48',
    "removed: 26",
  ]);
  // Every key kept its ref although = moved it in the tree, and All Clear
  // came back as a new element rather than taking its old ref 6 again.
  const keys = (elements: readonly ElementTarget[]) =>
    elements.flatMap((item) => (item.role === "button" ? [`${item.name}=${item.ref}`] : []));
  expect(keys(equals.elements)).toEqual(
    keys(start).map((key) => (key === "All Clear=6" ? "All Clear=30" : key)),
  );
});

it("keeps refs of unnamed web text by position and shows its new value", () => {
  // Chromium's web text is unnamed; its words are the value.
  const page = (count: number, width: number) =>
    numbered([
      element({ role: "web_area", name: "Counter", path: [0, 1, 0], depth: 3 }),
      element({
        role: "button",
        name: "Increment",
        path: [0, 1, 0, 1, 0],
        depth: 4,
        actions: ["press"],
        states: ["focused"],
        bounds: { x: 1009, y: 267, width: 76, height: 22 },
      }),
      element({
        role: "static_text",
        name: "",
        value: `count: ${count}`,
        path: [0, 1, 0, 1, 1, 0],
        depth: 4,
        bounds: { x: 1088, y: 267, width, height: 19 },
      }),
      element({
        role: "static_text",
        name: "",
        value: "no canvas clicks",
        path: [0, 1, 0, 2, 1, 0],
        depth: 4,
        bounds: { x: 1314, y: 423, width: 113, height: 19 },
      }),
    ]);
  const before = page(7, 56);
  const after = carryRefs(before, page(8, 57), before.length + 1);
  expect(after.elements.map((item) => item.ref)).toEqual([1, 2, 3, 4]);
  expect(changes(before, after.elements).slice(1)).toEqual([
    '~         [3] static_text = "count: 8" @1088,267 57x19',
  ]);
  expect(changes(after.elements, after.elements)).toEqual([
    "No changes since the snapshot you acted on.",
  ]);
});

it("reports text that changed past the part a line shows", () => {
  const note = (value: string) =>
    numbered([
      element({
        role: "text_area",
        value,
        path: [0, 0],
        depth: 1,
        editable: true,
        bounds: { x: 0, y: 0, width: 400, height: 300 },
      }),
    ]);
  const long = "x".repeat(400);
  expect(changes(note(long), note(`${long} hello`))).not.toEqual([
    "No changes since the snapshot you acted on.",
  ]);
});

it("lists elements that only reflowed as moved instead of changed", () => {
  // Hovering reveals a button that makes its row 3 px taller, pushing
  // everything below down without changing it.
  const page = (revealed: boolean) =>
    [
      element({ role: "web_area", name: "Demo", path: [0], depth: 3 }),
      element({
        role: "static_text",
        name: "",
        value: "Hover here to reveal:",
        path: [0, 0, 0],
        depth: 4,
        bounds: { x: 1017, y: 421, width: 143, height: 19 },
      }),
      ...(revealed
        ? [
            element({
              role: "button",
              name: "Secret action",
              path: [0, 0, 1],
              depth: 4,
              actions: ["press"],
              bounds: { x: 1163, y: 419, width: 98, height: 22 },
            }),
          ]
        : []),
      element({
        role: "text_field",
        name: "Name",
        path: [0, 1, 0],
        depth: 4,
        editable: true,
        bounds: { x: 1053, y: revealed ? 478 : 475, width: 154, height: 22 },
      }),
      element({
        role: "static_text",
        name: "",
        value: "scrollTop 0",
        path: [0, 2, 0],
        depth: 4,
        bounds: { x: 1009, y: revealed ? 697 : 694, width: 76, height: 19 },
      }),
    ].map((item) => ({ ...item, ref: 0 }));
  const before = numbered(page(false));
  const after = carryRefs(before, page(true), before.length + 1);
  expect(changes(before, after.elements)).toEqual([
    "Changes since the snapshot you acted on (~ changed, + new, moved: only position or size changed; other refs are unchanged):",
    '+         [5] button "Secret action" {press} @1163,419 98x22',
    "moved: 3-4",
  ]);
});

it("does not carry a ref into a different parent's children", () => {
  // Rows with identical Delete buttons, and a new row inserted above them. A
  // button keeps its ref only under the row that kept its ref.
  const row = (index: number, label: string) => [
    element({ role: "row", name: label, path: [0, index], depth: 2 }),
    element({ role: "button", name: "Delete", path: [0, index, 0], depth: 3, actions: ["press"] }),
  ];
  const list = element({ role: "list", name: "Orders", path: [0], depth: 1 });
  const before = numbered([list, ...row(0, "Alpha"), ...row(1, "Beta")]);
  const after = carryRefs(
    before,
    [list, ...row(0, "New"), ...row(1, "Alpha"), ...row(2, "Beta")],
    before.length + 1,
  );
  expect(after.elements.map((item) => `${item.name}=${item.ref}`)).toEqual([
    "Orders=1",
    "New=6",
    "Delete=7",
    "Alpha=2",
    "Delete=3",
    "Beta=4",
    "Delete=5",
  ]);
});

const blank = { name: null, value: null, description: null };
it.each([
  [
    "Chromium layout div",
    { role: "group", ...blank, actions: ["show_menu", "scroll_to_visible"] },
    true,
  ],
  ["clickable div", { role: "group", ...blank, actions: ["press", "show_menu"] }, false],
  ["named group", { role: "group", ...blank, name: "Sidebar", actions: [] }, false],
  ["unnamed button", { role: "button", ...blank, actions: ["press"] }, false],
] as const)("collapses only anonymous layout containers: %s", (_, element, expected) => {
  expect(isAnonymousContainer(element)).toBe(expected);
});

it("clips children to scroll areas so rows scrolled out of view are skipped", () => {
  const window = { x: 0, y: 0, width: 800, height: 600 };
  const list = childClip(
    "AXScrollArea",
    { x: 0, y: 100, width: 300, height: 200 },
    childClip("AXWindow", window, null),
  );
  expect(list).toEqual({ x: 0, y: 100, width: 300, height: 200 });
  expect(isOffscreen({ x: 0, y: 290, width: 300, height: 20 }, list)).toBe(false);
  expect(isOffscreen({ x: 0, y: 320, width: 300, height: 20 }, list)).toBe(true);
  // Groups do not clip, and elements without bounds are never judged offscreen.
  expect(childClip("AXGroup", { x: 0, y: 0, width: 10, height: 10 }, list)).toBe(list);
  expect(isOffscreen(null, list)).toBe(false);
  expect(isOffscreen({ x: 0, y: 0, width: 0, height: 0 }, list)).toBe(false);
  // A scroll area wholly outside the window shows none of its rows.
  const away = childClip("AXScrollArea", { x: 900, y: 0, width: 200, height: 200 }, window);
  expect(isOffscreen({ x: 900, y: 10, width: 200, height: 20 }, away)).toBe(true);
});

it("reports an element that changed parent without moving on screen", () => {
  const today = element({ role: "group", name: "Today", path: [0], depth: 1 });
  const yesterday = element({ role: "group", name: "Yesterday", path: [1], depth: 1 });
  const report = (group: number) =>
    element({
      role: "button",
      name: "Report",
      path: [group, 0],
      depth: 2,
      actions: ["press"],
      bounds: { x: 0, y: 40, width: 100, height: 20 },
    });
  const before = numbered([today, report(0), yesterday]);
  const after = carryRefs(before, [today, yesterday, report(1)], before.length + 1);
  expect(changes(before, after.elements).slice(1)).toEqual([
    '~     [2] button "Report" {press} @0,40 100x20 (now under [3])',
  ]);
});

it("matches every query word against name, value and description", () => {
  const terms = queryTerms("  General   SETTINGS ");
  expect(matchesQuery(terms, { name: "General", value: null, description: "Open settings" })).toBe(
    true,
  );
  expect(matchesQuery(terms, { name: "General", value: null, description: null })).toBe(false);
});

it("renders one compact line per element", () => {
  const element: ElementTarget = {
    ref: 7,
    role: "text_field",
    name: "Search",
    value: "cats",
    enabled: true,
    editable: true,
    actions: ["focus", "scroll_to_visible", "press"],
    bounds: { x: 10.4, y: 20, width: 200, height: 24 },
    description: null,
    states: ["focused"],
    depth: 2,
    path: [0, 1],
    stableId: null,
    context: ["Toolbar"],
  };
  expect(formatElement(element)).toBe(
    '    [7] text_field "Search" = "cats" (focused, editable) {press} @10,20 200x24 in "Toolbar"',
  );
});

// Messages lists AppKit custom actions on every message.
const custom = (title: string) => `Name:${title}\nTarget:0x0\nSelector:(null)`;
const MESSAGE_ACTIONS = [
  "press",
  custom("Heart"),
  custom("Thumbs up"),
  custom("Reply…"),
  custom("Mark as Unread"),
  custom("🤣"),
];

it("names custom actions by title and writes a repeated action list once", () => {
  const messages = numbered([
    element({ role: "list", path: [0], depth: 0, name: "Messages" }),
    element({ role: "row", path: [0, 0], depth: 1, name: "hi", actions: MESSAGE_ACTIONS }),
    element({ role: "row", path: [0, 1], depth: 1, name: "lunch?", actions: MESSAGE_ACTIONS }),
    element({ role: "button", path: [1], depth: 0, name: "Send", actions: ["press"] }),
    element({ role: "button", path: [2], depth: 0, name: "Emoji", actions: ["press"] }),
  ]);
  const lines = formatSnapshot(view("Messages", messages), "s1").split("\n").slice(1);
  expect(lines).toEqual([
    '[1] list "Messages"',
    '  [2] row "hi" {press, "Heart", "Thumbs up", "Reply…", "Mark as Unread", "🤣"}',
    '  [3] row "lunch?" {actions of [2]}',
    '[4] button "Send" {press}',
    '[5] button "Emoji" {press}',
  ]);
  // Without that response's context, a line stays complete.
  expect(formatElement(messages[2]!)).toContain('"Mark as Unread"');
});

it("carries refs consistently with out-of-order elements and delimiter/null identities", () => {
  const before = numbered([
    element({ role: "group", name: null, stableId: "", path: [0], depth: 1 }),
    element({ role: "group", name: "", stableId: null, path: [1], depth: 1 }),
    element({ role: "group", name: "\x01", stableId: null, path: [2], depth: 1 }),
    element({ role: "button", name: "Keep", stableId: "a\0b", path: [0, 0], depth: 2 }),
  ]);
  // Reverse order for parent/child and keep distinct null vs empty vs control-char identities.
  const after = carryRefs(
    before,
    [
      element({ role: "group", name: "", stableId: null, path: [0], depth: 1 }),
      element({ role: "group", name: null, stableId: "", path: [1], depth: 1 }),
      element({ role: "group", name: "\x01", stableId: null, path: [3], depth: 1 }),
      element({ role: "button", name: "Keep", stableId: "a\0b", path: [1, 0], depth: 2 }),
    ],
    10,
  );
  // None of null / "" / "\x01" collide; the uniquely named "\x01" and "Keep" carry their refs.
  expect(after.elements.map((item) => item.ref)).toEqual([10, 11, 3, 4]);
  // Empty previous takes the direct renumbering path.
  const fresh = carryRefs([], before, 5);
  expect(fresh.elements.map((item) => item.ref)).toEqual([5, 6, 7, 8]);
  expect(fresh.nextRef).toBe(9);
});

it("matches reference carryRefs on both DFS-ordered and out-of-order trees", () => {
  const referenceCarryRefs = (
    previous: readonly ElementTarget[],
    next: readonly ElementTarget[],
    nextRef: number,
  ) => {
    const pk = (path: readonly number[]) => path.join(".");
    const idOf = (el: ElementTarget) => JSON.stringify([el.role, el.stableId, el.name]);
    const parentsOf = (els: readonly ElementTarget[]) => {
      const byPath = new Map(els.map((el) => [pk(el.path), el]));
      const parents = new Map<ElementTarget, ElementTarget>();
      for (const el of els)
        for (let len = el.path.length - 1; len > 0; len--) {
          const p = byPath.get(pk(el.path.slice(0, len)));
          if (p) {
            parents.set(el, p);
            break;
          }
        }
      return { byPath, parents };
    };
    const countsOf = (els: readonly ElementTarget[]) => {
      const counts = new Map<string, number>();
      for (const el of els) {
        const id = idOf(el);
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      return counts;
    };
    const before = parentsOf(previous);
    const after = parentsOf(next);
    const beforeCounts = countsOf(previous);
    const afterCounts = countsOf(next);
    const beforeById = new Map(previous.map((el) => [idOf(el), el]));
    const kept = new Map<ElementTarget, ElementTarget>();
    const taken = new Set<ElementTarget>();
    let fresh = nextRef;
    const elements = next.map((el) => {
      const id = idOf(el);
      const parent = after.parents.get(el);
      const prevParent = parent && kept.get(parent);
      let match: ElementTarget | undefined;
      if (!parent || prevParent) {
        const path =
          parent && prevParent
            ? [...prevParent.path, ...el.path.slice(parent.path.length)]
            : el.path;
        const cand = before.byPath.get(pk(path));
        if (cand && idOf(cand) === id && before.parents.get(cand) === prevParent) match = cand;
      }
      if (
        !match &&
        (el.name || el.stableId) &&
        beforeCounts.get(id) === 1 &&
        afterCounts.get(id) === 1
      )
        match = beforeById.get(id);
      if (match && taken.has(match)) match = undefined;
      if (!match) return { ...el, ref: fresh++ };
      kept.set(el, match);
      taken.add(match);
      return { ...el, ref: match.ref };
    });
    return { elements, nextRef: fresh };
  };

  let seed = 0xc0ffee11;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const makeTree = (insertAtTop: boolean, renameRow: number, shuffle: boolean) => {
    const shift = insertAtTop ? 1 : 0;
    const els: ElementTarget[] = [
      element({ role: "window", name: "App", stableId: "win", path: [0], depth: 1 }),
      element({ role: "list", name: "Items", stableId: "list", path: [0, 0, 1], depth: 2 }),
    ];
    if (insertAtTop) {
      els.push(
        element({ role: "row", name: "Inserted", stableId: "ins", path: [0, 0, 1, 0], depth: 3 }),
        element({
          role: "button",
          name: "Delete",
          stableId: null,
          path: [0, 0, 1, 0, 0],
          depth: 4,
        }),
      );
    }
    for (let r = 0; r < 8; r++) {
      const name = r === renameRow ? `Renamed ${r}` : r % 3 === 0 ? "Duplicate" : `Row ${r}`;
      const stableId = r === renameRow ? `ren-${r}` : r % 4 === 0 ? null : `id-${r}`;
      els.push(
        element({ role: "row", name, stableId, path: [0, 0, 1, r + shift], depth: 3 }),
        element({
          role: "button",
          name: "Delete",
          stableId: null,
          path: [0, 0, 1, r + shift, 0],
          depth: 4,
        }),
        element({
          role: "static_text",
          name: null,
          stableId: null,
          path: [0, 0, 1, r + shift, 1, 0],
          depth: 4,
        }),
      );
    }
    if (shuffle) {
      for (let i = els.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [els[i], els[j]] = [els[j]!, els[i]!];
      }
    }
    return els;
  };

  for (const shufflePrev of [false, true]) {
    for (const shuffleNext of [false, true]) {
      for (const insertAtTop of [false, true]) {
        for (const renameRow of [-1, 2]) {
          const prev = numbered(makeTree(false, -1, shufflePrev));
          const next = makeTree(insertAtTop, renameRow, shuffleNext);
          expect(carryRefs(prev, next, 100)).toEqual(referenceCarryRefs(prev, next, 100));
        }
      }
    }
  }
});

it("matches reference formatElement diffing across diverse element mutations", () => {
  // Reference implementation directly comparing formatElement outputs.
  const referenceChangeLines = (previous: NativeSnapshot, snapshot: NativeSnapshot): string[] => {
    const parentRefs = (elements: readonly ElementTarget[]) => {
      const parents = new Map<number, number | undefined>();
      const ancestors: ElementTarget[] = [];
      for (const el of elements) {
        while ((ancestors.at(-1)?.depth ?? -1) >= el.depth) ancestors.pop();
        parents.set(el.ref, ancestors.at(-1)?.ref);
        ancestors.push(el);
      }
      return parents;
    };
    const ranges = (refs: readonly number[]) => {
      const runs: [number, number][] = [];
      for (const ref of refs.toSorted((a, b) => a - b)) {
        const last = runs.at(-1);
        if (last && ref === last[1] + 1) last[1] = ref;
        else runs.push([ref, ref]);
      }
      return runs.map(([s, e]) => (s === e ? `${s}` : `${s}-${e}`)).join(", ");
    };
    const before = new Map(previous.elements.map((el) => [el.ref, el]));
    const parentsBefore = parentRefs(previous.elements);
    const parentsAfter = parentRefs(snapshot.elements);
    const lines: string[] = [];
    const moved: number[] = [];
    const shared = new Map<string, number>();
    for (const el of snapshot.elements) {
      const old = before.get(el.ref);
      before.delete(el.ref);
      const line = formatElement(el);
      const parent = parentsAfter.get(el.ref);
      const reparented = old !== undefined && parentsBefore.get(el.ref) !== parent;
      const sameText =
        old !== undefined &&
        old.name === el.name &&
        old.value === el.value &&
        old.description === el.description;
      if (old === undefined) lines.push(`+ ${formatElement(el, shared)}`);
      else if (sameText && formatElement(old) === line && !reparented) continue;
      else if (sameText && formatElement({ ...old, bounds: el.bounds }) === line && !reparented)
        moved.push(el.ref);
      else
        lines.push(
          `~ ${formatElement(el, shared)}${reparented ? (parent === undefined ? " (now top level)" : ` (now under [${parent}])`) : ""}`,
        );
    }
    if (before.size) lines.push(`removed: ${ranges([...before.keys()])}`);
    if (moved.length) lines.push(`moved: ${ranges(moved)}`);
    const menus = snapshot.menus?.join(" | ") ?? "";
    if (menus !== (previous.menus?.join(" | ") ?? "")) lines.unshift(`menus: ${menus || "none"}`);
    return lines;
  };

  // Deterministic PRNG for reproducible fuzz equivalence testing.
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;

  const roles = ["button", "row", "text_field", "static_text", "group"];
  const names = [null, "", "Save", "Cancel", "x".repeat(170)];
  const values = [null, "", "Save", "hello", "v".repeat(310)];
  const descs = [null, "", "Save", "hint", "d".repeat(130)];
  const statePool = [
    [],
    ["focused"],
    ["offscreen"],
    ["selected", "offscreen"],
    ["disabled"],
    ["focused", "editable"],
  ];
  const actionPool = [
    [],
    ["press"],
    ["press", "focus", "show_menu"],
    ["scroll_to_visible"],
    ["press", "scroll_to_visible"],
    MESSAGE_ACTIONS,
    ['"Heart"', "press"],
    [custom("Heart"), "press"],
  ];
  const boundsPool = [
    null,
    { x: 0, y: 0, width: 0, height: 0 },
    { x: 10.1, y: 20.4, width: 100.2, height: 30.3 },
    { x: 10.2, y: 20.1, width: 100.4, height: 29.8 },
    { x: 14, y: 25, width: 100, height: 30 },
    { x: Number.NaN, y: 0, width: 10, height: 10 },
  ];
  const contextPool = [
    undefined,
    [],
    ["Toolbar"],
    ["c".repeat(60)],
    ["c".repeat(65)],
    ["c".repeat(70)],
    ["Main", "Sidebar"],
  ];

  const randomElement = (ref: number): ElementTarget => {
    const context = pick(contextPool);
    return {
      ref,
      role: pick(roles),
      name: pick(names),
      value: pick(values),
      description: pick(descs),
      enabled: rand() > 0.3,
      editable: rand() > 0.7,
      actions: pick(actionPool),
      states: pick(statePool),
      depth: Math.floor(rand() * 16),
      path: [0, ref],
      stableId: null,
      bounds: pick(boundsPool),
      ...(context !== undefined ? { context } : {}),
    };
  };

  for (let trial = 0; trial < 40; trial++) {
    const prevEls = Array.from({ length: 25 }, (_, i) => randomElement(i + 1));
    const nextEls: ElementTarget[] = [];
    for (const el of prevEls) {
      const r = rand();
      if (r < 0.15) continue; // removed
      if (r < 0.45) {
        nextEls.push({ ...el }); // unchanged
      } else if (r < 0.7) {
        nextEls.push({ ...el, bounds: pick(boundsPool) }); // bounds-only change
      } else {
        // Random subset of fields mutated
        const mutated = randomElement(el.ref);
        nextEls.push({
          ...el,
          ...(rand() < 0.3 ? { role: mutated.role } : {}),
          ...(rand() < 0.3 ? { name: mutated.name } : {}),
          ...(rand() < 0.3 ? { value: mutated.value } : {}),
          ...(rand() < 0.3 ? { description: mutated.description } : {}),
          ...(rand() < 0.3 ? { enabled: mutated.enabled } : {}),
          ...(rand() < 0.3 ? { editable: mutated.editable } : {}),
          ...(rand() < 0.3 ? { states: mutated.states } : {}),
          ...(rand() < 0.4 ? { actions: mutated.actions } : {}),
          ...(rand() < 0.3 ? { depth: mutated.depth } : {}),
          ...(rand() < 0.4 ? { bounds: mutated.bounds } : {}),
          ...(rand() < 0.3
            ? mutated.context !== undefined
              ? { context: mutated.context }
              : {}
            : {}),
        });
      }
    }
    // Add a couple of new elements
    nextEls.push(randomElement(26), randomElement(27));
    const prevSnap: NativeSnapshot = {
      ...view("App", prevEls),
      ...(trial % 2 === 0 ? { menus: ["File", "Edit"] } : {}),
    };
    const nextSnap: NativeSnapshot = {
      ...view("App", nextEls),
      ...(trial % 3 === 0 ? { menus: ["File", "View"] } : {}),
    };
    expect(changeLines(prevSnap, nextSnap)).toEqual(referenceChangeLines(prevSnap, nextSnap));
  }
});

it("gives a control a new ref when another record took its row", () => {
  const rows = (...names: string[]) =>
    withRecords(
      names.flatMap((name, index) => [
        element({ role: "table_row", path: [0, index], depth: 1 }),
        element({ role: "static_text", name, value: name, path: [0, index, 0], depth: 2 }),
        element({ role: "button", name: "Delete", path: [0, index, 1], depth: 2 }),
      ]),
    );
  const before = numbered(rows("Alice", "Bob", "Carol"));
  const after = carryRefs(before, rows("Bob", "Carol"), 10).elements;
  const old = before.filter(({ role }) => role === "button");
  for (const now of after.filter(({ role }) => role === "button"))
    for (const was of old)
      if (now.ref === was.ref) expect(now.record?.text).toEqual(was.record?.text);
  // A filtered list has no rows around it, so each line says whose control it is.
  expect(formatElement({ ...before[2]!, context: ["People"] })).toContain('of "Alice" in "People"');
});

it("keeps every ref when a row is inserted above them or a time moves on", () => {
  const rows = (ago: number, ...names: string[]) =>
    withRecords(
      names.flatMap((name, index) => [
        element({ role: "table_row", path: [0, index], depth: 1 }),
        element({ role: "static_text", value: name, path: [0, index, 0], depth: 2 }),
        element({ role: "static_text", value: `${ago} min ago`, path: [0, index, 1], depth: 2 }),
        element({ role: "button", name: "Delete", path: [0, index, 2], depth: 2 }),
      ]),
    );
  const before = numbered(rows(1, "Alice", "Bob"));
  const after = carryRefs(before, rows(2, "New", "Alice", "Bob"), 20).elements;
  const buttons = (all: readonly ElementTarget[]) =>
    all.filter(({ role }) => role === "button").map(({ ref, record }) => [record?.key, ref]);
  expect(buttons(after).slice(1)).toEqual(buttons(before));
});

it("notices an edit past what a line shows of a long value", () => {
  const text = (end: string) =>
    numbered([
      element({
        role: "text_area",
        path: [0],
        depth: 0,
        value: "a".repeat(1_000),
        valueLength: 1_000 + end.length,
      }),
    ]);
  expect(changeLines(view("Notes", text("")), view("Notes", text("!")))).toHaveLength(1);
});
