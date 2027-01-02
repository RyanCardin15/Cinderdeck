import { expect, it } from "@effect/vitest";
import { makeAxTree, type AxPrimitives } from "./axTree.ts";
import type { MacNative } from "./macNative.ts";
import type { Camera } from "./camera.ts";
import { act, makeActivationLease, makeSessionCache, takeSnapshot } from "./nativeWorker.ts";
import type { ElementTarget, WorkerRequest } from "./protocol.ts";

const PID = 42;
type Value = string | boolean | readonly Fake[] | { readonly x: number; readonly y: number };
type Fake = {
  attributes: Record<string, Value>;
  actions?: string[];
  windowId?: number;
  /** What performing an action does; the number is the AXError it answers. */
  perform?: (action: string) => number;
};

const fake = (
  role: string,
  title: string,
  rest: Omit<Partial<Fake>, "attributes"> & {
    readonly at?: readonly [number, number, number, number];
    readonly children?: readonly Fake[];
    readonly attributes?: Record<string, Value>;
  } = {},
): Fake => {
  const { at = [10, 10, 80, 20], children = [], attributes, ...own } = rest;
  return {
    ...own,
    attributes: {
      AXRole: role,
      AXTitle: title,
      AXEnabled: true,
      AXPosition: { x: at[0], y: at[1] },
      AXSize: { x: at[2], y: at[3] },
      AXChildren: children,
      ...attributes,
    },
  };
};
const windowOf = (windowId: number, title: string, children: readonly Fake[]) =>
  fake("AXWindow", title, { windowId, children, at: [0, 0, 400, 300] });

/** An app's accessibility as plain objects, behind the calls the real tree makes. */
function world(windows: readonly Fake[]) {
  const app = fake("AXApplication", "Demo", { attributes: { AXWindows: windows } });
  const calls = { copies: 0, frees: 0, handles: 0 };
  type Box = { readonly value: Value | readonly (Box | null)[] };
  const box = (value: Value | readonly (Box | null)[] | undefined): Box | null =>
    value === undefined ? null : { value };
  const open = (ref: object | null) => (ref as Box | null)?.value;
  const isFake = (ref: object | null): ref is Fake => !!ref && "attributes" in ref;
  const point = (ref: object | null) => {
    const value = open(ref);
    return typeof value === "object" && "x" in value ? value : null;
  };
  const ax: AxPrimitives = {
    application: () => (calls.handles++, app),
    cfString: (value) => ({ value }),
    attributeList: (names) => ({ names }),
    copyMultiple: (element, attributes) => {
      calls.copies++;
      const { names } = attributes as { names: readonly string[] };
      return box(names.map((name) => box((element as Fake).attributes[name])));
    },
    copyOne: (element, attribute) => {
      const ref = box((element as Fake).attributes[String(open(attribute))]);
      if (ref) calls.copies++;
      return { ref, error: ref ? 0 : -25212 };
    },
    actionNames: (element) => (element as Fake).actions ?? [],
    perform: (element, action) => (element as Fake).perform?.(action) ?? 0,
    setBoolean: () => 0,
    setString: (element, _attribute, value) => {
      (element as Fake).attributes.AXValue = value;
      return 0;
    },
    settable: () => false,
    windowId: (element) => (element as Fake).windowId,
    equal: (a, b) => a === b,
    arrayCount: (ref) => {
      const value = open(ref);
      return Array.isArray(value) ? value.length : 0;
    },
    arrayItem: (ref, index) => (open(ref) as readonly object[])[index] ?? null,
    isElement: (ref): ref is object => isFake(ref),
    toText: (ref) => {
      const value = open(ref);
      return typeof value === "string" ? value : null;
    },
    toFlag: (ref) => {
      const value = open(ref);
      return typeof value === "boolean" ? value : null;
    },
    toNumber: () => null,
    toPoint: point,
    toSize: (ref) => {
      const size = point(ref);
      return size && { width: size.x, height: size.y };
    },
    release: (ref) => {
      if (ref) calls.frees++;
    },
  };
  return { tree: makeAxTree(ax), calls };
}

/** Runs one step against a fake app and reports the pointer events it posted. */
async function step(
  windows: readonly Fake[],
  request: Pick<Extract<WorkerRequest, { kind: "action" }>, "action"> &
    Partial<Extract<WorkerRequest, { kind: "action" }>>,
  { frontmost = PID, cache = makeSessionCache() } = {},
) {
  const { tree } = world(windows);
  const posted: number[] = [];
  const clicks: { readonly x: number; readonly y: number }[] = [];
  const wheels: { readonly x: number; readonly y: number }[] = [];
  const native = {
    tree,
    keyTarget: () => undefined,
    frontmostPid: () => frontmost,
    windows: () =>
      windows.map((window) => ({
        id: window.windowId!,
        pid: PID,
        layer: 0,
        bounds: { x: 0, y: 0, width: 400, height: 300 },
      })),
    pressAt: () => "none",
    postMouse: (_pid: number, window: { id: number }, point: (typeof clicks)[number]) => {
      posted.push(window.id);
      clicks.push(point);
    },
    postScroll: (_pid: number, _window: object, point: (typeof wheels)[number]) =>
      wheels.push(point),
    webAccessibilityEnabled: () => true,
  } as unknown as MacNative;
  const session = {
    keepLease: false,
    cache,
    lease: makeActivationLease(async () => undefined),
    markSettled: () => undefined,
    camera: async () => ({ ok: false, code: "failed" }) as const,
  };
  const response = await act(native, session, tree.app(PID, "Demo")!, {
    kind: "action",
    app: "Demo",
    pid: PID,
    target: null,
    ...request,
  });
  return { response, posted, clicks, wheels };
}
const click = { kind: "click", button: "left", count: 1 } as const;
const target = (overrides: Partial<ElementTarget>): ElementTarget => ({
  ref: 1,
  role: "button",
  name: "Delete",
  value: null,
  description: null,
  enabled: true,
  editable: false,
  actions: ["press"],
  states: [],
  depth: 1,
  path: [0, 0],
  stableId: null,
  bounds: { x: 10, y: 10, width: 80, height: 20 },
  ...overrides,
});
const button = (title: string, pressed: string[], code = 0, rest = {}) =>
  fake("AXButton", title, {
    actions: ["AXPress"],
    perform: () => {
      pressed.push(title);
      return code;
    },
    ...rest,
  });

it("presses a named control once, and never again when the app did not confirm", async () => {
  const pressed: string[] = [];
  const named = { action: click, targetQuery: { name: "send" } };
  expect(await step([windowOf(7, "Mail", [button("Send…", pressed)])], named)).toMatchObject({
    response: { ok: true, via: "accessibility" },
    posted: [],
  });
  // AXError -25204: the app may have pressed it and been too busy to answer.
  const busy = await step([windowOf(7, "Mail", [button("Send", pressed, -25204)])], named);
  expect(busy.response).toMatchObject({ ok: false });
  expect(busy.posted).toEqual([]);
  expect(pressed).toEqual(["Send…", "Send"]);
  // -25206: the app says it has no such action, so a posted click cannot repeat anything.
  const posted = await step([windowOf(7, "Mail", [button("Send", pressed, -25206)])], named);
  expect(posted.response).toMatchObject({ ok: true, via: "pointer_event" });
  expect(posted.posted.every((id) => id === 7)).toBe(true);
});

it("keeps a target in the window it was seen in after another comes to the front", async () => {
  const pressed: string[] = [];
  const draft = windowOf(1, "Draft", [button("Delete", pressed)]);
  const other = windowOf(2, "Invoices", [
    button("Delete", pressed, 0, { perform: () => pressed.push("wrong window") && 0 }),
  ]);
  const seen = target({ windowId: 1 });
  await step([other, draft], { action: click, target: seen });
  expect(pressed).toEqual(["Delete"]);
  const closed = await step([other], { action: click, target: seen });
  expect(closed.response).toMatchObject({ ok: false, detail: { reason: "target_missing" } });
  expect(pressed).toEqual(["Delete"]);
});

it("does not press a lookalike button that moved into the target's row", async () => {
  const pressed: string[] = [];
  const row = (name: string) =>
    fake("AXRow", "", {
      children: [fake("AXStaticText", "", { attributes: { AXValue: name } }), button("Delete", [])],
    });
  const rows = (...names: string[]) =>
    windowOf(1, "Files", [
      fake("AXTable", "Files", {
        children: names.map((name) => {
          const made = row(name);
          const remove = button("Delete", pressed, 0, { perform: () => pressed.push(name) && 0 });
          made.attributes.AXChildren = [(made.attributes.AXChildren as Fake[])[0]!, remove];
          return made;
        }),
      }),
    ]);
  const seen = target({
    windowId: 1,
    path: [0, 0, 1, 1],
    record: { depth: 3, text: ["draft.txt"] },
  });
  await step([rows("notes.txt", "draft.txt", "taxes.pdf")], { action: click, target: seen });
  expect(pressed).toEqual(["draft.txt"]);
  // draft.txt is gone and taxes.pdf has its place, position and button name.
  const gone = await step([rows("notes.txt", "taxes.pdf")], { action: click, target: seen });
  expect(gone.response).toMatchObject({ ok: false, detail: { reason: "target_missing" } });
  expect(pressed).toEqual(["draft.txt"]);
});

const inRows = (rows: readonly (readonly Fake[])[]) =>
  windowOf(1, "List", [
    fake("AXTable", "List", { children: rows.map((children) => fake("AXRow", "", { children })) }),
  ]);
const says = (value: string) => fake("AXStaticText", "", { attributes: { AXValue: value } });
const byName = (name: string, { elements }: { readonly elements: readonly ElementTarget[] }) =>
  elements.find((element) => element.name === name)!;

it("knows a row by the text only it shows, while its numbers move on", async () => {
  const pressed: string[] = [];
  const row = (title: string, done: number) => [
    says("Open"),
    says("Bug"),
    says(`${done}%`),
    says(title),
    button("Delete", pressed, 0, { perform: () => pressed.push(title) && 0 }),
  ];
  const first = byName("Delete", await look([inRows([row("Login", 10), row("Footer", 20)])]));
  expect(first.record).toEqual({ depth: 3, key: "Login", text: ["Login", "Open", "Bug"] });
  await step([inRows([row("Login", 12), row("Footer", 20)])], { action: click, target: first });
  await step([inRows([row("New", 0), row("Login", 15)])], { action: click, target: first });
  const gone = await step([inRows([row("Footer", 20)])], { action: click, target: first });
  expect(gone.response).toMatchObject({ detail: { reason: "target_missing" } });
  expect(pressed).toEqual(["Login", "Login"]);
});

it("knows a row that only a field names, also after typing there", async () => {
  const pressed: string[] = [];
  const field = (name: string) => fake("AXTextField", "", { attributes: { AXValue: name } });
  const row = (name: string) => [
    field(name),
    says("PDF"),
    button("Delete", pressed, 0, { perform: () => pressed.push(name) && 0 }),
  ];
  const remove = byName("Delete", await look([inRows([row("a.pdf"), row("b.pdf")])]));
  const request = { action: click, target: remove };
  const gone = await step([inRows([row("b.pdf")])], request);
  expect(gone.response).toMatchObject({ detail: { reason: "target_missing" } });
  const cache = makeSessionCache();
  cache.typed.set("a.pdf", "c.pdf");
  await step([inRows([row("c.pdf"), row("b.pdf")])], request, { cache });
  expect(pressed).toEqual(["c.pdf"]);
});

it("never takes a row that reads the same for one that scrolled away", async () => {
  const pressed: string[] = [];
  const rows = Array.from({ length: 70 }, (_, at) =>
    fake("AXRow", "", {
      children: [
        says(at === 10 || at === 60 ? "Draft" : `Mail ${at}`),
        button("Delete", pressed, 0, { perform: () => pressed.push(`${at}`) && 0 }),
      ],
    }),
  );
  const showing = (from: number, children: readonly Fake[] = rows) =>
    windowOf(1, "Mail", [
      fake("AXTable", "Mail", {
        children,
        attributes: { AXRows: rows, AXVisibleRows: rows.slice(from, from + 5) },
      }),
    ]);
  const { elements } = await look([showing(58)]);
  const seen = elements.find((each) => each.role === "button" && each.record?.key === "Draft")!;
  // Something above it went away since, so another row has its place.
  const request = { action: click, target: { ...seen, path: [0, 0, 61, 1] } };
  const response = (await step([showing(8)], request)).response;
  expect(response).toMatchObject({ detail: { reason: "target_missing" } });
  expect(pressed).toEqual([]);
  // A header between the rows means their places cannot be worked out, so all of them are read.
  const split = [...rows.slice(0, 66), says("Older"), ...rows.slice(66)];
  const { tree } = world([showing(64, split)]);
  const [window] = await tree.app(PID, "Demo")!.children();
  const [table] = await window!.children();
  const { nodes } = await table!.visibleChildren();
  expect(nodes.map(({ index }) => index)).toEqual(split.map((_, index) => index));
});

it("prefers a sheet or menu only over the window it belongs to", async () => {
  const pressed: string[] = [];
  const own = (tag: string) =>
    button("Delete", pressed, 0, { perform: () => pressed.push(tag) && 0 });
  const sheet = fake("AXSheet", "", { children: [own("sheet")] });
  const query = { action: click, targetQuery: { name: "Delete" } };
  await step([windowOf(1, "Draft", [own("window"), sheet])], query);
  expect(pressed).toEqual(["sheet"]);
  const ambiguous = { response: { ok: false, detail: { reason: "target_ambiguous" } } };
  const behind = [windowOf(1, "Front", [own("window")]), windowOf(2, "Back", [sheet])];
  expect(await step(behind, query)).toMatchObject(ambiguous);
  // A page's sidebar can be a menu that never closes.
  const page = fake("AXWebArea", "Mail", {
    children: [fake("AXMenu", "Folders", { children: [own("sidebar")] }), own("toolbar")],
  });
  expect(await step([windowOf(1, "Mail", [page])], query)).toMatchObject(ambiguous);
  // A modal dialog has to be answered before anything behind it can be used.
  const alert = windowOf(3, "Alert", [own("alert")]);
  alert.attributes.AXModal = true;
  await step([alert, windowOf(1, "Front", [own("window")])], query);
  expect(pressed).toEqual(["sheet", "alert"]);
});

it("waits for the sheet a click opens before clicking the same name again", async () => {
  const pressed: string[] = [];
  const own = (tag: string) =>
    button("Delete", pressed, 0, { perform: () => pressed.push(tag) && 0 });
  const sheet = fake("AXSheet", "", { children: [own("sheet")] });
  const window = windowOf(1, "Files", []);
  let looks = 0;
  Object.defineProperty(window.attributes, "AXChildren", {
    get: () => (++looks > 4 ? [own("toolbar"), sheet] : [own("toolbar")]),
  });
  const cache = makeSessionCache();
  // As if the click had only just been sent, however long the looks take.
  cache.inputAt = Number.POSITIVE_INFINITY;
  const request = { action: click, targetQuery: { name: "Delete" }, waitMs: 500, again: true };
  await step([window], request, { cache });
  expect(pressed).toEqual(["sheet"]);
});

it("waits for a named control to appear, but never for a snapshot's element", async () => {
  const pressed: string[] = [];
  const window = windowOf(1, "Setup", []);
  let looks = 0;
  Object.defineProperty(window.attributes, "AXChildren", {
    get: () => (++looks > 3 ? [button("Continue", pressed)] : []),
  });
  const waited = await step([window], {
    action: click,
    targetQuery: { name: "Continue" },
    waitMs: 1_000,
  });
  expect(waited.response).toMatchObject({ ok: true });
  expect(pressed).toEqual(["Continue"]);
  // An element a snapshot showed is gone for good, so another look would only cost time.
  looks = -10;
  const gone = await step([window], {
    action: click,
    target: target({ windowId: 1 }),
    waitMs: 1_000,
  });
  expect(gone.response).toMatchObject({ detail: { reason: "target_missing" } });
  expect(looks).toBeLessThan(0);
});

it("reads a long table through its visible rows and frees every value it copied", async () => {
  const rows = Array.from({ length: 5_000 }, (_, at) => fake("AXRow", `Row ${at}`));
  const visible = rows.slice(1_200, 1_220);
  const table = fake("AXTable", "Messages", {
    children: rows,
    attributes: { AXRows: rows, AXVisibleRows: visible },
  });
  const { tree, calls } = world([windowOf(1, "Inbox", [table])]);
  const app = tree.app(PID, "Demo")!;
  const window = (await app.children())[0]!;
  const [list] = await window.children();
  const { nodes, skipped } = await list!.visibleChildren();
  expect(nodes.map((node) => node.name)).toEqual(visible.map((row) => row.attributes.AXTitle));
  expect(nodes[0]!.index).toBe(1_200);
  expect(skipped).toBe(4_980);
  expect(calls.copies).toBeLessThan(40);
  tree.sweep();
  const lent = calls.handles;
  await app.children();
  expect(calls.handles).toBeGreaterThan(lent);
  tree.sweep();
  expect(calls.frees).toBe(calls.copies);
  await expect(window.children()).rejects.toThrow();
});

/** Takes a snapshot of a fake app whose window pixels hold `text`. */
async function look(
  windows: readonly Fake[],
  options: Partial<Extract<WorkerRequest, { kind: "snapshot" }>["options"]> = {},
  text: readonly string[] = [],
) {
  const { tree } = world(windows);
  const native = {
    tree,
    isElectron: () => false,
    webAccessibilityEnabled: () => true,
    canCaptureScreen: () => true,
    menuBarTitles: () => [],
    frontmostPid: () => 0,
    windows: () => [{ id: 1, pid: PID, layer: 0, bounds: { x: 0, y: 0, width: 400, height: 300 } }],
  } as unknown as MacNative;
  const box = { x: 0.5, y: 0.5, width: 0.1, height: 0.05 };
  let captures = 0;
  const camera: Camera = async (wanted) => {
    captures++;
    return {
      ok: true,
      pixels: {
        ...(wanted.text ? { lines: text.map((line) => ({ text: line, box })) } : {}),
        ...(wanted.image
          ? { image: { data: "AA==", mimeType: "image/jpeg", width: 400, height: 300 } }
          : {}),
      },
    };
  };
  const response = await takeSnapshot(
    native,
    camera,
    tree.app(PID, "Demo")!,
    {
      kind: "snapshot",
      app: "Demo",
      includeImage: false,
      autoImage: true,
      seenText: true,
      options: { offset: 0, limit: 100, includeOffscreen: false, ...options },
    },
    () => undefined,
  );
  if (!response.ok || !response.snapshot) throw new Error("No snapshot");
  return { ...response.snapshot, captures };
}

const files = (...names: string[]) =>
  windowOf(1, "Files", [
    fake("AXTable", "Files", {
      children: names.map((name) =>
        fake("AXRow", "", {
          children: [
            fake("AXStaticText", "", { attributes: { AXValue: name } }),
            button("Delete", []),
          ],
        }),
      ),
    }),
  ]);

it("knows which row a filtered snapshot's button is in, and what changed outside the filter", async () => {
  const before = await look([files("a.txt", "b.txt")], { query: "Delete" });
  expect(before.elements.map(({ name, record }) => [name, record?.text])).toEqual([
    ["Delete", ["a.txt"]],
    ["Delete", ["b.txt"]],
  ]);
  const same = await look([files("a.txt", "b.txt")], { query: "Delete" });
  expect(same.mark).toBe(before.mark);
  // Neither button changed, but the row beside one of them did.
  const renamed = await look([files("a.txt", "c.txt")], { query: "Delete" });
  expect(renamed.mark).not.toBe(before.mark);
});

it("adds an image and the drawn text of a window accessibility cannot read, but not its title", async () => {
  const canvas = await look([windowOf(1, "Arcade", [])], {}, ["Arcade", "New Game"]);
  expect(canvas.autoImage).toBe(true);
  // One capture serves the text and the image.
  expect(canvas.captures).toBe(1);
  expect(canvas.image?.window.id).toBe(1);
  expect(canvas.elements.map(({ role, name }) => [role, name])).toEqual([
    ["window", "Arcade"],
    ["seen_text", "New Game"],
  ]);
});

it("scrolls what shows of a page taller than its window, without AppKit's unreliable page action", async () => {
  const performed: string[] = [];
  const page = fake("AXWebArea", "Article", { at: [0, 20, 400, 9_000] });
  const scroller = fake("AXScrollArea", "", {
    at: [0, 20, 400, 280],
    children: [page],
    actions: ["AXScrollDownByPage"],
    perform: (action) => {
      performed.push(action);
      return -25205;
    },
  });
  const { response, wheels } = await step([windowOf(1, "Reader", [scroller])], {
    action: { kind: "scroll", dx: 0, dy: 400 },
    targetQuery: { name: "Article" },
  });
  expect(response).toMatchObject({ ok: true, via: "pointer_event" });
  expect(wheels).toEqual([{ x: 200, y: 160 }]);
  expect(performed).toEqual([]);
});

it("types into a background web page's field the way its engine accepts", async () => {
  const field = fake("AXTextField", "Email", { attributes: { AXValue: "ada@" } });
  const page = windowOf(1, "Sign in", [fake("AXWebArea", "Form", { children: [field] })]);
  const request = {
    action: { kind: "type", text: "example.com", replace: false },
    targetQuery: { name: "Email" },
  } as const;
  const { response } = await step([page], request, { frontmost: 0 });
  expect(response).toMatchObject({ ok: true, via: "accessibility" });
  expect(field.attributes.AXValue).toBe("ada@example.com");
});

it("looks through a table's hidden rows once while it waits for a control", async () => {
  const pressed: string[] = [];
  const rows = Array.from({ length: 200 }, (_, at) => fake("AXRow", `Row ${at}`));
  let scans = 0;
  Object.defineProperty(rows[150]!.attributes, "AXRole", { get: () => (scans++, "AXRow") });
  const table = fake("AXTable", "Log", {
    children: rows,
    attributes: { AXRows: rows, AXVisibleRows: rows.slice(0, 5) },
  });
  let looks = 0;
  const window = windowOf(1, "Log", []);
  Object.defineProperty(window.attributes, "AXChildren", {
    get: () => (++looks > 8 ? [table, button("Done", pressed)] : [table]),
  });
  const { response } = await step([window], {
    action: click,
    targetQuery: { name: "Done" },
    waitMs: 2_000,
  });
  expect(response).toMatchObject({ ok: true });
  expect(pressed).toEqual(["Done"]);
  expect(scans).toBe(1);
});

it("presses the button of the sheet in front, and waits for it rather than press its namesake", async () => {
  const pressed: string[] = [];
  const behind = button("Delete", pressed, 0, { perform: () => pressed.push("toolbar") && 0 });
  const sheet = (enabled: boolean) =>
    fake("AXSheet", "", {
      at: [50, 50, 200, 100],
      children: [
        button("Delete", pressed, 0, { at: [60, 60, 80, 20], attributes: { AXEnabled: enabled } }),
      ],
    });
  const named = { action: click, targetQuery: { name: "Delete" } };
  await step([windowOf(1, "Notes", [behind, sheet(true)])], named);
  expect(pressed).toEqual(["Delete"]);
  const greyed = await step([windowOf(1, "Notes", [behind, sheet(false)])], named);
  expect(greyed.response).toMatchObject({ detail: { reason: "target_disabled" } });
  const twins = await step([windowOf(1, "Notes", [behind, button("Delete", pressed)])], named);
  expect(twins.response).toMatchObject({ detail: { reason: "target_ambiguous" } });
  expect(pressed).toEqual(["Delete"]);
});

it("does not click a file that took the row of the one named by its text field", async () => {
  const row = (name: string) =>
    fake("AXRow", "", {
      children: [
        fake("AXTextField", "", { attributes: { AXValue: name } }),
        fake("AXStaticText", "", { attributes: { AXValue: "PDF document" } }),
      ],
    });
  const list = (...names: string[]) => [
    windowOf(1, "Files", [fake("AXTable", "", { children: names.map(row) })]),
  ];
  const seen = (await look(list("budget.pdf", "notes.pdf"))).elements.find(
    ({ value }) => value === "budget.pdf",
  )!;
  const taken = await step(list("new.pdf", "notes.pdf"), { action: click, target: seen });
  expect(taken.response).toMatchObject({ detail: { reason: "target_missing" } });
  const moved = await step(list("new.pdf", "budget.pdf"), { action: click, target: seen });
  expect(moved.response).toMatchObject({ ok: true });
});

it("clicks the part of a clipped row that shows, and nothing when none does", async () => {
  const at = (top: number) => [
    windowOf(1, "Mail", [
      fake("AXScrollArea", "", {
        at: [0, 0, 400, 200],
        children: [fake("AXGroup", "Row", { at: [0, top, 400, 40] })],
      }),
      button("Remove", []),
    ]),
  ];
  const named = { action: click, targetQuery: { name: "Row" } };
  const clipped = await step(at(190), named);
  expect(clipped.clicks.every(({ y }) => y > 190 && y < 200)).toBe(true);
  expect(clipped.clicks.length).toBeGreaterThan(0);
  const hidden = await step(at(230), named);
  expect(hidden.response).toMatchObject({ ok: false, code: "input_requires_foreground" });
  expect(hidden.clicks).toEqual([]);
});

it("reads past one very deep branch and one very long text", async () => {
  let deep = button("Too deep", []);
  for (let level = 0; level < 60; level++) deep = fake("AXGroup", "", { children: [deep] });
  const long = fake("AXStaticText", "", { attributes: { AXValue: "log ".repeat(8_000) } });
  const view = await look([windowOf(1, "Chat", [deep, long, button("Send", [])])]);
  expect(view.elements.map(({ name }) => name)).toContain("Send");
  expect(view.elements.every(({ name }) => (name?.length ?? 0) <= 500)).toBe(true);
  expect(view.truncated).toBe(true);
});

it("leaves out what a minimized window holds", async () => {
  const docked = { ...windowOf(2, "Old", [button("Save", [])]) };
  docked.attributes.AXMinimized = true;
  const pressed: string[] = [];
  const open = windowOf(1, "New", [button("Save", pressed)]);
  const view = await look([docked, open]);
  expect(view.elements.filter(({ name }) => name === "Save")).toHaveLength(1);
  expect(view.elements.find(({ name }) => name === "Old")?.states).toContain("minimized");
  await step([docked, open], { action: click, targetQuery: { name: "Save" } });
  expect(pressed).toEqual(["Save"]);
});

it("lists a long table's columns on either side of its visible rows", async () => {
  const rows = Array.from({ length: 200 }, (_, index) =>
    fake("AXRow", `Row ${index}`, { at: [0, index * 20, 100, 20] }),
  );
  const columns = ["Name", "Size"].map((title) => fake("AXColumn", title));
  const tableWith = (visible: readonly Fake[]) =>
    fake("AXTable", "Files", {
      at: [0, 0, 400, 300],
      children: [...columns, ...rows],
      attributes: { AXRows: rows, AXVisibleRows: visible },
    });
  const names = async (visible: readonly Fake[]) =>
    (await look([windowOf(1, "Files", [tableWith(visible)])])).elements
      .map(({ name }) => name)
      .slice(2);
  expect(await names(rows.slice(3, 5))).toEqual(["Name", "Size", "Row 3", "Row 4"]);
  expect(await names([])).toEqual(["Name", "Size"]);
});

it("scrolls to text in the area asked for, not to the same text beside it", async () => {
  const text = (value: string, y: number) =>
    fake("AXStaticText", "", { at: [0, y, 100, 20], attributes: { AXValue: value } });
  const list = fake("AXScrollArea", "", {
    at: [0, 40, 400, 200],
    children: [fake("AXTable", "Log", { at: [0, 40, 400, 200], children: [text("first", 50)] })],
  });
  const { response, wheels } = await step([windowOf(1, "App", [text("Footer", 5), list])], {
    action: { kind: "scroll", dx: 0, dy: 400, until: "Footer" },
    targetQuery: { name: "Log" },
  });
  expect(response).toMatchObject({ ok: false, detail: { reason: "scroll_end" } });
  expect(wheels).toHaveLength(1);
});
