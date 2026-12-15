// oxlint-disable effecttsgo/node-builtin-import -- This tests real CLI isolation without constructing an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import { expect, it } from "@effect/vitest";
import { makeFocusGuard } from "./focusGuard.ts";
import type { DirectAxElement, MenuItem } from "./macNative.ts";
import {
  agentMenuBar,
  agentMenuBarTitles,
  backgroundAction,
  clickNeedsPointer,
  directTargetMatches,
  expansionState,
  findShortcut,
  identityMatches,
  jpegSize,
  launchServicesApp,
  launchServicesPids,
  makeActivationLease,
  makeSessionCache,
  menuPathItem,
  nativeFailure,
  parseWorkerRequest,
  postText,
  relocationMatches,
  resolveAppByName,
  resolveByQuery,
  smoothScrollFrames,
  systemMenus,
  transitionDelayMs,
  tryDirectAction,
  typeTookEffect,
  waitForElement,
  walkElementTree,
} from "./nativeWorker.ts";
import { dragTransitions } from "./pointerEvents.ts";
import { ComputerUseError, type ElementTarget } from "./protocol.ts";

it.each([
  ["left click", { kind: "click", button: "left", count: 1 }, ["press", "focus"], "press"],
  ["right click", { kind: "click", button: "right", count: 1 }, ["show_menu"], "show_menu"],
  ["double click", { kind: "click", button: "left", count: 2 }, ["press"], undefined],
  ["click without press", { kind: "click", button: "left", count: 1 }, ["focus"], undefined],
  ["listed action", { kind: "perform", action: "raise" }, ["raise", "focus"], "raise"],
  ["unlisted action", { kind: "perform", action: "raise" }, ["focus"], undefined],
  [
    "wheel scroll down",
    { kind: "scroll", dx: 0, dy: 120 },
    ["scroll_down_by_page"],
    "scroll_down_by_page",
  ],
  [
    "wheel scroll left",
    { kind: "scroll", dx: -300, dy: 20 },
    ["scroll_left_by_page"],
    "scroll_left_by_page",
  ],
  [
    "wheel scroll without page actions",
    { kind: "scroll", dx: 0, dy: -120 },
    ["scroll_down_by_page"],
    undefined,
  ],
  ["hover", { kind: "move" }, ["press"], undefined],
] as const)(
  "runs %s in the background only through an advertised action",
  (_, action, available, expected) => {
    expect(backgroundAction(action, available)).toBe(expected);
  },
);

it.each([
  ["a web tree item", "tree_item", true, { kind: "click", button: "left", count: 1 }, true],
  ["a web row", "row", true, { kind: "click", button: "left", count: 1 }, true],
  ["a native tree item", "tree_item", false, { kind: "click", button: "left", count: 1 }, false],
  ["a web button", "button", true, { kind: "click", button: "left", count: 1 }, false],
  ["a right click", "tree_item", true, { kind: "click", button: "right", count: 1 }, false],
] as const)(
  "posts a pointer click on %s only where press would just select it",
  (_, role, inWebContent, action, expected) => {
    expect(clickNeedsPointer(action, role, inWebContent)).toBe(expected);
  },
);

// Trimmed `lsappinfo list` output from macOS 26.
const lsappinfoList = `
 2) "universalaccessd" ASN:0x0-0x8008: 
    bundleID=[ NULL ] 
    pid = 617 !signalled type="BackgroundOnly" flavor=3 Version=[ NULL ]  fileType="????" creator="????" Arch=ARM64 
 5) "Google Chrome" ASN:0x0-0x18018: 
    bundleID="com.google.Chrome"
    pid = 687 type="Foreground" flavor=3 Version="7977.77" fileType="APPL" creator="rimZ" Arch=ARM64 
29) "Google Chrome" ASN:0x0-0xb52b52: 
    bundleID="com.google.Chrome"
    pid = 44889 type="BackgroundOnly" flavor=2 Version="8010.36" fileType="APPL" creator="rimZ" Arch=ARM64 
62) "Rectangle" ASN:0x0-0x4809805: 
    pid = 30619 type="UIElement" flavor=3 Version="100" fileType="APPL" creator="????" Arch=ARM64 
179) "Calculator Helper" ASN:0x0-0x64043ff: 
    pid = 33090 type="UIElement" flavor=3 Version="225" fileType="APPL" Arch=ARM64 sandboxed 
180) "Calculator" ASN:0x0-0x64043fe: 
    bundleID="com.apple.calculator"
    pid = 33082 type="Foreground" flavor=3 Version="225" fileType="APPL" Arch=ARM64 sandboxed 
`;

it.each([
  ["Calculator", [33082]],
  ["Google Chrome", [687]],
  ["Rectangle", [30619]],
  ["universalaccessd", []],
  ["Calc", []],
])("resolves %s to GUI app pids without contacting other apps", (name, pids) => {
  expect(launchServicesPids(lsappinfoList, name)).toEqual(pids);
});

it.each([
  ['"pid"=35089\n"ApplicationType"="Foreground"\n', { pid: 35089, foreground: true }],
  ['"pid"=30619\n"ApplicationType"="UIElement"\n', { pid: 30619, foreground: false }],
  ['"pid"=29302\n"ApplicationType"="BackgroundOnly"\n', undefined],
  ["", undefined],
])("reads a GUI app's pid from lsappinfo info %#", (info, app) => {
  expect(launchServicesApp(info)).toEqual(app);
});

it.each([
  ["Accessibility", "accessibility_permission"],
  ["Screen Recording", "screen_recording_permission"],
])("unwraps the upstream provider initialization failure for %s", (permission, reason) => {
  const cause = new Error(
    `Platform error (-1): Permission denied: Enable ${permission} in System Settings; private app text`,
  );
  cause.name = "PlatformError";
  const response = nativeFailure(cause, "app_lookup");
  expect(response).toEqual({
    ok: false,
    code: "permissions",
    detail: { stage: "app_lookup", reason },
  });
  if (response.ok) throw new Error("Expected permission failure");
  expect(new ComputerUseError(response).message).not.toContain("private app text");
});

it.each(["PermissionDeniedError", "AccessibilityNotEnabledError"])(
  "reports %s as a permission blocker without exposing native app text",
  (name) => {
    const cause = new Error("private app text");
    cause.name = name;
    expect(nativeFailure(cause)).toEqual({ ok: false, code: "permissions" });
  },
);

it("does not pass unknown native failures or application text to the agent", () => {
  expect(nativeFailure(new Error("private app text"))).toEqual({ ok: false, code: "failed" });
  expect(nativeFailure("private app text")).toEqual({ ok: false, code: "failed" });
});

const failedCommand = (script: string, timeout = 5_000) =>
  NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, ["-e", script], {
    timeout,
  }).then(
    () => {
      throw new Error("Expected the command to fail");
    },
    (cause: unknown) => cause,
  );

it("reports what a failed screen capture printed, without file paths, instead of unknown", async () => {
  const cause = await failedCommand(
    `process.stderr.write("could not create image from window\\n/Users/max/T/t3-computer-1-2.png\\n"); process.exit(1)`,
  );
  const response = nativeFailure(cause, "capture");
  expect(response).toEqual({
    ok: false,
    code: "failed",
    detail: {
      stage: "capture",
      reason: "command_failed",
      output: "could not create image from window <path>",
    },
  });
  if (response.ok) throw new Error("Expected capture failure");
  const message = new ComputerUseError(response).message;
  expect(message).toContain("(capture: command_failed: could not create image from window <path>)");
  expect(message).not.toContain("/Users/max");
});

it.each(["XA11Y_PERMISSION_DENIED", "XA11Y_ACCESSIBILITY_NOT_ENABLED"])(
  "recognizes an unwrapped %s from a native property getter",
  (tag) => {
    expect(nativeFailure(new Error(`${tag}: private app text`))).toEqual({
      ok: false,
      code: "permissions",
    });
  },
);

// Exercises the real CLI dispatch and worker process without importing the
// native addon, reading applications, or requesting OS permissions.
it("rejects malformed worker input without echoing it", () => {
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)), "__computer-use", "--session"],
    {
      input: '{}\n{"private":"invalid-input"}\n',
      encoding: "utf8",
      timeout: 12_000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(
    result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([
    { ok: false, code: "failed", detail: { stage: "request", reason: "unknown" } },
    { ok: false, code: "failed", detail: { stage: "request", reason: "unknown" } },
  ]);
  expect(result.stderr).not.toContain("invalid-input");
});

const field: ElementTarget = {
  ref: 3,
  role: "text_field",
  name: "To",
  value: "a@b",
  enabled: true,
  editable: true,
  actions: [],
  bounds: { x: 10, y: 10, width: 200, height: 20 },
  description: null,
  states: [],
  depth: 1,
  path: [0, 2],
  stableId: null,
};
const row: ElementTarget = {
  ...field,
  role: "row",
  name: "Inbox",
  value: "3 unread",
  editable: false,
};

it("keeps a text field's identity while its value changes, but not a row's", () => {
  expect(identityMatches({ ...field, value: "a@b.com" }, field)).toBe(true);
  expect(identityMatches({ ...row, value: "4 unread" }, row)).toBe(false);
  expect(identityMatches({ ...field, bounds: { ...field.bounds!, y: 40 } }, field)).toBe(false);
});

it("relocates a named element that moved, never an unnamed one", () => {
  // Named elements may shift when content is inserted above them.
  expect(relocationMatches({ ...row, bounds: { ...row.bounds!, y: 90 } }, row)).toBe(true);
  const unnamed = { ...row, name: null };
  expect(relocationMatches({ ...unnamed, bounds: { ...row.bounds!, y: 90 } }, unnamed)).toBe(false);
  expect(relocationMatches(unnamed, unnamed)).toBe(true);
  expect(relocationMatches({ ...row, name: "Drafts" }, row)).toBe(false);
});

it.each([
  ["text that never reached an empty web field", "", "", "Max", false, false, null],
  ["inserted text", "", "Max", "Max", false, true, null],
  ["a value the app ignored", "old", "old", "new", true, false, null],
  ["a value the app reformatted", "", "(555) 010", "555010", true, true, null],
  ["a value that already matched", "new", "new", "new", true, true, null],
  ["an empty insert", "a", "a", "", false, true, null],
  ["a field that reports no value", null, null, "Max", false, true, null],
  ["keys that replaced a selection with the same text", "Max", "Max", "Max", false, true, "Max"],
] as const)(
  "decides whether a type step took effect for %s",
  (_, before, after, text, replace, took, selected) => {
    expect(typeTookEffect(before, after, text, replace, selected)).toBe(took);
  },
);

const menu = (
  title: string,
  children: MenuItem[] = [],
  shortcut: MenuItem["shortcut"] = null,
): MenuItem => ({
  title,
  enabled: true,
  shortcut,
  press: () => true,
  children: () => children,
  hasSubmenu: () => children.length > 0 || title === "Services",
});
// Services is filled only when it opens, so it reports a submenu with no items yet.
const menuBar = [
  menu("Apple", [menu("System Settings…"), menu("Log Out Max…", [], { character: "q", mask: 1 })]),
  menu("TextEdit", [
    menu("Settings…"),
    menu("Services"),
    menu("Quit TextEdit", [], { character: "q", mask: 0 }),
  ]),
  menu("File", [menu("New", [], { character: "n", mask: 0 })]),
];

it("finds a menu item written with straight quotes, and says when it is there but disabled", () => {
  const bar = agentMenuBar([
    ...menuBar.slice(0, 2),
    menu("File", [{ ...menu("New Folder"), enabled: false }, menu("Rename “draft.txt”…")]),
  ]);
  expect(menuPathItem(bar, ["File", 'Rename "draft.txt"...'])).toMatchObject({
    title: "Rename “draft.txt”…",
  });
  expect(menuPathItem(bar, ["File", "New Folder"])).toEqual({
    ok: false,
    code: "menu_item_disabled",
  });
  expect(menuPathItem(bar, ["File", "New Window"])).toEqual({
    ok: false,
    code: "menu_not_found",
    available: ["Rename “draft.txt”…"],
  });
});

it("keeps the Apple menu and Services out of an agent's menu bar and shortcuts", () => {
  const bar = agentMenuBar(menuBar);
  expect(bar.map((item) => item.title)).toEqual(["TextEdit", "File"]);
  expect(bar[0]?.children().map((item) => item.title)).toEqual(["Settings…", "Quit TextEdit"]);
  expect(findShortcut(bar, "q", 0)?.title).toBe("Quit TextEdit");
  expect(findShortcut(bar, "q", 1)).toBeUndefined();
  expect(findShortcut(systemMenus(menuBar), "q", 1)?.title).toBe("Log Out Max…");
  expect(systemMenus(menuBar).map((item) => item.title)).toEqual(["Apple", "Services"]);
});

it.each([
  ["tree_item", false, "collapsed"],
  ["button", true, "expanded"],
  ["static_text", false, undefined],
  ["group", false, undefined],
  ["image", true, undefined],
  ["tree_item", null, undefined],
] as const)("shows a %s with expanded=%s as %s", (role, expanded, state) => {
  expect(expansionState(role, expanded)).toBe(state);
});

it("computes adaptive drag transition counts from distance while honoring explicit steps", () => {
  const shortDrag = dragTransitions({ x: 0, y: 0 }, { x: 40, y: 0 });
  expect(shortDrag.filter((t) => t.kind === "drag")).toHaveLength(8);
  expect(shortDrag.at(-1)).toEqual({
    kind: "up",
    button: "left",
    clickState: 1,
    point: { x: 40, y: 0 },
  });

  const mediumDrag = dragTransitions({ x: 0, y: 0 }, { x: 240, y: 0 });
  expect(mediumDrag.filter((t) => t.kind === "drag")).toHaveLength(10);

  const longDrag = dragTransitions({ x: 0, y: 0 }, { x: 1000, y: 1000 });
  expect(longDrag.filter((t) => t.kind === "drag")).toHaveLength(25);

  const explicitDrag = dragTransitions({ x: 0, y: 0 }, { x: 500, y: 0 }, 4);
  expect(explicitDrag.filter((t) => t.kind === "drag")).toHaveLength(4);
});

it("paces drag, single-click, and double-click pointer transitions tightly", () => {
  const point = { x: 10, y: 20 };
  expect(transitionDelayMs({ kind: "drag", button: "left", clickState: 1, point })).toBe(8);
  expect(transitionDelayMs({ kind: "down", button: "left", clickState: 1, point })).toBe(10);
  expect(transitionDelayMs({ kind: "up", button: "left", clickState: 1, point })).toBe(10);
  expect(transitionDelayMs({ kind: "down", button: "left", clickState: 2, point })).toBe(20);
});

it("filters top-level menu bar titles without the Apple menu", () => {
  expect(agentMenuBarTitles(["Apple", "TextEdit", "File", null, "", "Edit"])).toEqual([
    "TextEdit",
    "File",
    "Edit",
  ]);
  expect(agentMenuBarTitles(["Apple"])).toEqual([]);
  expect(agentMenuBarTitles([])).toEqual([]);
});

const makeDirect = (overrides: Partial<DirectAxElement> = {}): DirectAxElement => ({
  axRole: "AXButton",
  axSubrole: null,
  title: "Submit",
  description: null,
  value: null,
  identifier: null,
  enabled: true,
  focused: false,
  selected: false,
  bounds: { x: 10, y: 10, width: 200, height: 20 },
  actions: () => ["AXPress"],
  readValue: () => null,
  setValue: () => true,
  focus: () => true,
  select: () => true,
  press: () => true,
  performAction: () => true,
  release: () => undefined,
  ...overrides,
});

it("conservatively validates direct AX targets and falls back on any mismatch or secure field", () => {
  const buttonTarget: ElementTarget = {
    ...row,
    role: "button",
    name: "Submit",
    value: null,
    editable: false,
    stableId: "submit-btn",
  };
  expect(directTargetMatches(makeDirect({ identifier: "submit-btn" }), buttonTarget)).toBe(true);
  // Mismatched identifier, bounds, disabled, title, secure role/subrole all fail closed.
  expect(directTargetMatches(makeDirect({ identifier: "other-btn" }), buttonTarget)).toBe(false);
  expect(
    directTargetMatches(
      makeDirect({ identifier: "submit-btn", bounds: { x: 10, y: 50, width: 200, height: 20 } }),
      buttonTarget,
    ),
  ).toBe(false);
  expect(
    directTargetMatches(makeDirect({ identifier: "submit-btn", enabled: false }), buttonTarget),
  ).toBe(false);
  expect(
    directTargetMatches(makeDirect({ identifier: "submit-btn", title: "Delete" }), buttonTarget),
  ).toBe(false);
  expect(
    directTargetMatches(
      makeDirect({ axRole: "AXTextField", axSubrole: "AXSecureTextField", title: null }),
      field,
    ),
  ).toBe(false);
  // Editable field keeps matching after its value changes when positively identified (placeholder/description/title/stableId),
  // rejects incompatible roles, and falls back when unverified (null title/description/placeholder/stableId).
  expect(
    directTargetMatches(
      makeDirect({ axRole: "AXTextField", title: null, placeholder: "To", value: "a@b.com" }),
      field,
    ),
  ).toBe(true);
  expect(
    directTargetMatches(
      makeDirect({ axRole: "AXTextField", title: null, value: "a@b.com" }),
      field,
    ),
  ).toBe(false);
  expect(directTargetMatches(makeDirect({ axRole: "AXButton", title: null }), field)).toBe(false);
  // Role mismatch fails closed even when title and bounds match.
  expect(
    directTargetMatches(
      makeDirect({ axRole: "AXCheckBox", identifier: "submit-btn" }),
      buttonTarget,
    ),
  ).toBe(false);
  // Missing description on live handle when target had a description fails closed.
  expect(
    directTargetMatches(
      makeDirect({ axRole: "AXButton", identifier: "submit-btn", description: null }),
      { ...buttonTarget, description: "Send form" },
    ),
  ).toBe(false);
  // Non-editable elements reject value changes.
  expect(
    directTargetMatches(makeDirect({ axRole: "AXRow", title: "Inbox", value: "4 unread" }), row),
  ).toBe(false);
  expect(
    directTargetMatches(makeDirect({ axRole: "AXRow", title: "Inbox", value: "3 unread" }), row),
  ).toBe(true);
});

it("executes direct press and replace-type fast paths and always releases the native handle", async () => {
  let releases = 0;
  let presses = 0;
  let setValues: string[] = [];
  let currentValue = "old";
  const buttonTarget: ElementTarget = {
    ...row,
    role: "button",
    name: "Submit",
    value: null,
    editable: false,
  };
  const lease = makeActivationLease(async () => undefined);
  const session = {
    keepLease: true,
    cache: makeSessionCache(),
    lease,
    markSettled: () => undefined,
  };
  const nativeStub = {
    frontmostPid: () => 999,
    windows: () => [{ id: 1, pid: 100, layer: 0, bounds: { x: 0, y: 0, width: 800, height: 600 } }],
    postActivation: () => undefined,
    postKeyWindowClick: () => undefined,
    postKey: () => undefined,
    focusedText: () => null,
    menuBar: () => [],
    directPathElement: (_pid: number, path: readonly number[]) => {
      if (path[1] === 2) {
        return makeDirect({
          axRole: "AXButton",
          title: "Submit",
          press: () => {
            presses++;
            return true;
          },
          release: () => {
            releases++;
          },
        });
      }
      return makeDirect({
        axRole: "AXTextField",
        title: null,
        placeholder: "To",
        value: currentValue,
        readValue: () => currentValue,
        setValue: (next) => {
          setValues.push(next);
          currentValue = next;
          return true;
        },
        release: () => {
          releases++;
        },
      });
    },
  };

  // Direct left-click on a button presses immediately without xa11y tree walk.
  const clickResult = await tryDirectAction(nativeStub, session, 100, {
    kind: "action",
    app: "Notes",
    pid: 100,
    target: buttonTarget,
    action: { kind: "click", button: "left", count: 1 },
  });
  expect(clickResult).toEqual({ kind: "done", response: { ok: true, via: "accessibility" } });
  expect(presses).toBe(1);
  expect(releases).toBe(1);

  // SELECTED_BY_PRESS role falls back cleanly and still releases.
  const rowClick = await tryDirectAction(nativeStub, session, 100, {
    kind: "action",
    app: "Notes",
    pid: 100,
    target: { ...row, role: "row", name: "Submit", value: null },
    action: { kind: "click", button: "left", count: 1 },
  });
  expect(rowClick).toEqual({ kind: "fallback" });
  expect(releases).toBe(2);

  // Direct replace typing verifies on first readValue() without polling.
  const typeResult = await tryDirectAction(nativeStub, session, 100, {
    kind: "action",
    app: "Notes",
    pid: 100,
    target: { ...field, path: [0, 3] },
    action: { kind: "type", text: "hello@example.com", replace: true },
  });
  expect(typeResult).toEqual({ kind: "done", response: { ok: true, via: "accessibility" } });
  expect(setValues).toEqual(["hello@example.com"]);
  expect(releases).toBe(3);

  // Non-unsupported AX error (-25204 kAXErrorCannotComplete) fails closed instead of replaying.
  const timeoutNative = {
    ...nativeStub,
    directPathElement: () =>
      makeDirect({
        axRole: "AXButton",
        title: "Submit",
        performActionCode: () => -25204,
        release: () => {
          releases++;
        },
      }),
  };
  const timeoutResult = await tryDirectAction(timeoutNative, session, 100, {
    kind: "action",
    app: "Notes",
    pid: 100,
    target: buttonTarget,
    action: { kind: "click", button: "left", count: 1 },
  });
  expect(timeoutResult).toEqual({
    kind: "done",
    response: {
      ok: false,
      code: "failed",
      detail: { stage: "action", reason: "native_error" },
    },
  });
  expect(releases).toBe(4);

  // Action-unsupported (-25206) and raw AXOpen fall back safely.
  const unsupportedNative = {
    ...nativeStub,
    directPathElement: () =>
      makeDirect({
        axRole: "AXButton",
        title: "Submit",
        performActionCode: () => -25206,
        release: () => {
          releases++;
        },
      }),
  };
  const unsupportedResult = await tryDirectAction(unsupportedNative, session, 100, {
    kind: "action",
    app: "Notes",
    pid: 100,
    target: buttonTarget,
    action: { kind: "click", button: "left", count: 1 },
  });
  expect(unsupportedResult).toEqual({ kind: "fallback" });
  expect(releases).toBe(5);

  const rawOpenResult = await tryDirectAction(nativeStub, session, 100, {
    kind: "action",
    app: "Notes",
    pid: 100,
    target: buttonTarget,
    action: { kind: "perform", action: "AXOpen" },
  });
  expect(rawOpenResult).toEqual({ kind: "fallback" });
});

it("reuses virtual activation lease across steps on the same window and cleans up cleanly", async () => {
  const events: string[] = [];
  const sleeps: number[] = [];
  let frontPid = 999;
  const native = {
    frontmostPid: () => frontPid,
    postActivation: (pid: number, win: { id: number }, active: boolean) => {
      events.push(`act:${pid}:${win.id}:${active}`);
    },
    postKeyWindowClick: (pid: number, win: { id: number }) => {
      events.push(`keyclick:${pid}:${win.id}`);
    },
  };
  const win1 = { id: 10, bounds: { x: 0, y: 0, width: 400, height: 300 } };
  const win2 = { id: 20, bounds: { x: 0, y: 0, width: 400, height: 300 } };
  const lease = makeActivationLease(async (ms) => {
    sleeps.push(ms);
  });

  // First acquire posts activation + keyWindowClick and waits 45ms.
  expect(await lease.acquire(native, 42, win1)).toBe(true);
  expect(events).toEqual(["act:42:10:true", "keyclick:42:10"]);
  expect(sleeps).toEqual([45]);

  // Same pid + window.id reuses lease with 0ms wait and zero extra events.
  expect(await lease.acquire(native, 42, win1)).toBe(false);
  expect(events).toEqual(["act:42:10:true", "keyclick:42:10"]);
  expect(sleeps).toEqual([45]);

  // Switching windows releases win1 (35ms + deactivate) then activates win2 (45ms).
  expect(await lease.acquire(native, 42, win2)).toBe(true);
  expect(events).toEqual([
    "act:42:10:true",
    "keyclick:42:10",
    "act:42:10:false",
    "act:42:20:true",
    "keyclick:42:20",
  ]);
  expect(sleeps).toEqual([45, 35, 45]);

  // Release deactivates cleanly and returns true (settled).
  expect(await lease.release()).toBe(true);
  expect(lease.current()).toBeUndefined();
  expect(events.at(-1)).toBe("act:42:20:false");
  expect(sleeps).toEqual([45, 35, 45, 35]);

  // Frontmost app is never told anything.
  frontPid = 42;
  expect(await lease.acquire(native, 42, win1)).toBe(false);
  expect(lease.current()).toBeUndefined();
  expect(await lease.release()).toBe(false);
});

it("resolves apps via pidCache -> pidsByWindowName -> lsappinfo fallback with invalidation", async () => {
  const pidCache = new Map<string, number>();
  const appCache = new Map<
    number,
    { name: string; pid: number; children: () => Promise<{ role: string }[]> }
  >();
  let byPidCalls = 0;
  let windowNameCalls = 0;
  let lsappinfoCalls = 0;
  let notesPid = 500;
  let notesAlive = true;

  const makeMockApp = (name: string, pid: number, hasWin: boolean) => ({
    name,
    pid,
    children: async () => {
      if (pid === 500 && !notesAlive) throw new Error("process exited");
      return hasWin ? [{ role: "window" }] : [];
    },
  });

  // 1. Cold lookup hits Tier 2 (pidsByWindowName) and skips lsappinfo completely.
  const first = await resolveAppByName({
    name: "Notes",
    pidCache,
    appCache,
    byPid: async (pid) => {
      byPidCalls++;
      return pid === notesPid ? makeMockApp("Notes", pid, true) : undefined;
    },
    pidsByWindowName: () => {
      windowNameCalls++;
      return [notesPid];
    },
    pidsNamed: async () => {
      lsappinfoCalls++;
      return [notesPid];
    },
  });
  expect(first?.pid).toBe(500);
  expect(windowNameCalls).toBe(1);
  expect(byPidCalls).toBe(1);
  expect(lsappinfoCalls).toBe(0);

  // 2. Warm lookup hits Tier 1 (pidCache + appCache) with 0 byPid / windowName / lsappinfo calls.
  const second = await resolveAppByName({
    name: "Notes",
    pidCache,
    appCache,
    byPid: async () => {
      byPidCalls++;
      return undefined;
    },
    pidsByWindowName: () => {
      windowNameCalls++;
      return [notesPid];
    },
    pidsNamed: async () => {
      lsappinfoCalls++;
      return [notesPid];
    },
  });
  expect(second).toBe(first);
  expect(byPidCalls).toBe(1);
  expect(windowNameCalls).toBe(1);
  expect(lsappinfoCalls).toBe(0);

  // 3. Stale cached handle is invalidated when the process exits, resolving the restarted pid.
  notesAlive = false;
  notesPid = 600;
  const restarted = await resolveAppByName({
    name: "Notes",
    pidCache,
    appCache,
    byPid: async (pid) => {
      byPidCalls++;
      if (pid === 500) {
        const err = new Error("gone");
        err.name = "SelectorNotMatchedError";
        throw err;
      }
      return pid === 600 ? makeMockApp("Notes", 600, true) : undefined;
    },
    pidsByWindowName: () => {
      windowNameCalls++;
      return [600];
    },
    pidsNamed: async () => {
      lsappinfoCalls++;
      return [600];
    },
  });
  expect(restarted?.pid).toBe(600);
  expect(pidCache.get("Notes")).toBe(600);
  expect(appCache.has(500)).toBe(false);
  expect(lsappinfoCalls).toBe(0);

  // 4. Windowless app falls back to Tier 3 (lsappinfo).
  const hidden = await resolveAppByName({
    name: "HiddenHelper",
    pidCache,
    appCache,
    byPid: async (pid) => makeMockApp("HiddenHelper", pid, false),
    pidsByWindowName: () => [],
    pidsNamed: async () => {
      lsappinfoCalls++;
      return [700];
    },
  });
  expect(hidden?.pid).toBe(700);
  expect(lsappinfoCalls).toBe(1);
});

it("walks AX trees concurrently in deterministic DFS order while bounding concurrency", async () => {
  type MockNode = {
    pid: number | null;
    role: string;
    raw: Record<string, unknown>;
    bounds: { x: number; y: number; width: number; height: number } | null;
    name: string | null;
    value: string | null;
    description: string | null;
    enabled: boolean;
    editable: boolean;
    actions: string[];
    focused: boolean;
    selected: boolean;
    checked: null;
    expanded: null;
    stableId: string | null;
    children: () => Promise<MockNode[]>;
  };

  let inFlight = 0;
  let maxInFlight = 0;
  let secureChildrenRead = false;
  let offscreenChildrenRead = false;

  const node = (
    name: string | null,
    role: string,
    opts: {
      waitFor?: Promise<void>;
      bounds?: { x: number; y: number; width: number; height: number } | null;
      raw?: Record<string, unknown>;
      reject?: boolean;
      kids?: MockNode[];
      onRead?: () => void;
    } = {},
  ): MockNode => ({
    pid: 1,
    role,
    raw: opts.raw ?? {},
    bounds: opts.bounds === undefined ? { x: 10, y: 10, width: 100, height: 20 } : opts.bounds,
    name,
    value: null,
    description: null,
    enabled: true,
    editable: false,
    actions: ["press"],
    focused: false,
    selected: false,
    checked: null,
    expanded: null,
    stableId: null,
    children: async () => {
      opts.onRead?.();
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (opts.waitFor) await opts.waitFor;
        if (opts.reject) throw new Error("vanished node");
        return opts.kids ?? [];
      } finally {
        inFlight--;
      }
    },
  });

  // Deliberately block sibling A until sibling B starts so concurrency and DFS order are deterministic.
  let releaseA!: () => void;
  const waitForB = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  const win = node("Main", "window", {
    bounds: { x: 0, y: 0, width: 500, height: 400 },
    raw: { ax_role: "AXWindow" },
    kids: [
      node("A", "group", {
        waitFor: waitForB,
        kids: [node("A1", "button"), node("A2", "button")],
      }),
      node("B", "group", {
        onRead: () => {
          releaseA();
        },
        kids: [node("B1", "button")],
      }),
      node("Secret", "text_field", {
        raw: { ax_role: "AXTextField", ax_subrole: "AXSecureTextField" },
        onRead: () => {
          secureChildrenRead = true;
        },
        kids: [node("NeverSeen", "static_text")],
      }),
      node("Offscreen", "group", {
        bounds: { x: 900, y: 900, width: 50, height: 20 },
        onRead: () => {
          offscreenChildrenRead = true;
        },
        kids: [node("OffscreenChild", "button")],
      }),
      node("Flaky", "group", { reject: true }),
      node("C", "button"),
    ],
  });
  const root = node("App", "application", { kids: [win] });

  const result = await walkElementTree({
    start: root,
    appPid: 1,
    startPath: [],
    startClip: null,
    options: { offset: 0, limit: 100, includeOffscreen: false },
    started: Number.MAX_SAFE_INTEGER,
    concurrency: 3,
  });

  expect(result.elements.map((el) => el.name)).toEqual([
    "Main",
    "A",
    "A1",
    "A2",
    "B",
    "B1",
    "Flaky",
    "C",
  ]);
  expect(result.truncated).toBe(true);
  expect(result.offscreen).toBe(1);
  expect(result.firstWindowBounds).toEqual({ x: 0, y: 0, width: 500, height: 400 });
  expect(secureChildrenRead).toBe(false);
  expect(offscreenChildrenRead).toBe(false);
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(3);
});

it("strictly validates worker requests with zero Effect Schema dependency", () => {
  const validRequests = [
    { kind: "permissions" },
    { kind: "permissions", includeWindows: true },
    { kind: "open", app: "Calculator", activate: false },
    {
      kind: "snapshot",
      app: "Calculator",
      includeImage: true,
      imageFormat: "jpeg",
      imageQuality: 0.8,
      maxImageSide: 1280,
      imageOnly: true,
      options: { offset: 0, limit: 100, includeOffscreen: false },
    },
    {
      kind: "action",
      app: "Notes",
      pid: 42,
      target: null,
      targetQuery: { name: "Save", role: "button" },
      action: { kind: "click", button: "left", count: 1 },
    },
    {
      kind: "action",
      app: "Notes",
      pid: 42,
      target: field,
      action: { kind: "type", text: "hello", replace: false, typingDelayMs: 35 },
    },
    {
      kind: "action",
      app: "Notes",
      pid: 42,
      target: field,
      action: { kind: "scroll", dx: 0, dy: 400, smooth: true },
    },
    {
      kind: "action",
      app: "Notes",
      pid: 42,
      target: null,
      action: { kind: "wait_for", name: "Confirm", role: "button", timeoutMs: 3000 },
    },
    {
      kind: "action",
      app: "Notes",
      pid: 42,
      target: null,
      action: { kind: "stage", width: 1280, height: 720, center: true },
    },
  ];
  for (const req of validRequests) {
    expect(parseWorkerRequest(JSON.stringify(req))).toEqual(req);
  }

  const invalidRequests = [
    "{not json",
    JSON.stringify({}),
    JSON.stringify({ kind: "unknown" }),
    JSON.stringify({ kind: "permissions", includeWindows: "yes" }),
    JSON.stringify({
      kind: "snapshot",
      app: "Calc",
      includeImage: true,
      imageFormat: "webp",
      options: { offset: 0, limit: 10, includeOffscreen: false },
    }),
    JSON.stringify({
      kind: "snapshot",
      app: "Calc",
      includeImage: true,
      imageQuality: 1.5,
      options: { offset: 0, limit: 10, includeOffscreen: false },
    }),
    JSON.stringify({
      kind: "snapshot",
      app: "Calc",
      includeImage: true,
      maxImageSide: 100,
      options: { offset: 0, limit: 10, includeOffscreen: false },
    }),
    JSON.stringify({
      kind: "action",
      app: "Notes",
      pid: 1.5,
      target: null,
      action: { kind: "wait", ms: 100 },
    }),
    JSON.stringify({
      kind: "action",
      app: "Notes",
      pid: 42,
      target: null,
      action: { kind: "type", text: "hi", replace: false, typingDelayMs: 250 },
    }),
    JSON.stringify({
      kind: "action",
      app: "Notes",
      pid: 42,
      target: null,
      action: { kind: "wait_for", name: "Ok", timeoutMs: 50 },
    }),
    JSON.stringify({
      kind: "action",
      app: "Notes",
      pid: 42,
      target: null,
      action: { kind: "stage", width: 50 },
    }),
  ];
  for (const raw of invalidRequests) {
    expect(() => parseWorkerRequest(raw)).toThrow("Invalid worker request");
  }
});

it("skips xa11y cached.children() on Tier-1 pidCache hit when hasNativeWindow confirms ownership", async () => {
  const pidCache = new Map<string, number>([["Notes", 500]]);
  let childrenCalls = 0;
  const cachedApp = {
    name: "Notes",
    pid: 500,
    children: async () => {
      childrenCalls++;
      return [{ role: "window" }];
    },
  };
  const appCache = new Map([[500, cachedApp]]);

  const hit = await resolveAppByName({
    name: "Notes",
    pidCache,
    appCache,
    byPid: async () => undefined,
    pidsByWindowName: () => [],
    pidsNamed: async () => [],
    isAlive: () => true,
    hasNativeWindow: (pid, name) => pid === 500 && name === "Notes",
  });
  expect(hit).toBe(cachedApp);
  expect(childrenCalls).toBe(0);
});

it("generates ease-out smooth scroll frames preserving exact pixel totals and human-paced typing", async () => {
  const frames = smoothScrollFrames(120, 480);
  expect(frames.length).toBeGreaterThanOrEqual(12);
  expect(frames.length).toBeLessThanOrEqual(16);
  expect(frames.reduce((sum, f) => sum + f.dx, 0)).toBe(120);
  expect(frames.reduce((sum, f) => sum + f.dy, 0)).toBe(480);
  // Ease-out: initial frames carry larger displacement than final frames.
  expect(Math.abs(frames[0]!.dy)).toBeGreaterThan(Math.abs(frames.at(-1)!.dy));
  expect(smoothScrollFrames(0, 0)).toEqual([]);

  const posted: string[] = [];
  const sleeps: number[] = [];
  const nativeStub = {
    postKey: (_pid: number, _code: number, down: boolean, _flags: number, text?: string) => {
      if (down && text) posted.push(text);
    },
  };
  // Zero delay posts immediately with zero sleeps.
  await postText(nativeStub, 42, "abc", 0, async (ms) => {
    sleeps.push(ms);
  });
  expect(posted).toEqual(["a", "b", "c"]);
  expect(sleeps).toEqual([]);

  // Positive typingDelayMs sleeps between characters with organic cadence.
  posted.length = 0;
  await postText(nativeStub, 42, "hello", 40, async (ms) => {
    sleeps.push(ms);
  });
  expect(posted).toEqual(["h", "e", "l", "l", "o"]);
  expect(sleeps).toHaveLength(4);
  for (const ms of sleeps) {
    expect(ms).toBeGreaterThanOrEqual(30);
    expect(ms).toBeLessThanOrEqual(50);
  }
});

it("polls waitForElement for appearance, disappearance, timeout, and resolves dynamic queries", async () => {
  type TestNode = {
    pid: number;
    role: string;
    raw: Record<string, unknown>;
    bounds: { x: number; y: number; width: number; height: number };
    name: string | null;
    value: string | null;
    description: string | null;
    enabled: boolean;
    editable: boolean;
    actions: string[];
    focused: boolean;
    selected: boolean;
    checked: null;
    expanded: null;
    stableId: null;
    children: () => Promise<TestNode[]>;
  };
  const makeNode = (
    name: string | null,
    role: string,
    kids: TestNode[] = [],
    opts: {
      enabled?: boolean;
      bounds?: { x: number; y: number; width: number; height: number };
    } = {},
  ): TestNode => ({
    pid: 42,
    role,
    raw: {},
    bounds: opts.bounds ?? { x: 10, y: 20, width: 80, height: 30 },
    name,
    value: null,
    description: null,
    enabled: opts.enabled ?? true,
    editable: false,
    actions: ["press"],
    focused: false,
    selected: false,
    checked: null,
    expanded: null,
    stableId: null,
    children: async () => kids,
  });

  // Appear after 2 polls.
  let poll = 0;
  let clock = 0;
  const appeared = await waitForElement({
    appPid: 42,
    criteria: { kind: "wait_for", name: "Confirm", role: "button", timeoutMs: 1000 },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    root: () => {
      poll++;
      return makeNode("App", "application", [
        makeNode("Main", "window", poll >= 3 ? [makeNode("Confirm", "button")] : []),
      ]);
    },
  });
  expect(appeared).toEqual({
    ok: true,
    via: "wait_for",
    targetBounds: { x: 10, y: 20, width: 80, height: 30 },
  });
  expect(poll).toBe(3);

  // Disappear after 1 poll.
  let gonePoll = 0;
  clock = 0;
  const disappeared = await waitForElement({
    appPid: 42,
    criteria: { kind: "wait_for", text: "loading", disappear: true, timeoutMs: 1000 },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    root: () => {
      gonePoll++;
      return makeNode("App", "application", [
        makeNode("Main", "window", gonePoll === 1 ? [makeNode("Loading...", "static_text")] : []),
      ]);
    },
  });
  expect(disappeared).toEqual({ ok: true, via: "wait_for" });

  // Timeout cleanly returns target_changed with timeout reason.
  clock = 0;
  const timedOut = await waitForElement({
    appPid: 42,
    criteria: { kind: "wait_for", name: "Never", timeoutMs: 250 },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    root: () => makeNode("App", "application", [makeNode("Main", "window", [])]),
  });
  expect(timedOut).toEqual({
    ok: false,
    code: "target_changed",
    detail: { stage: "action", reason: "timeout" },
  });

  // Dynamic resolveByQuery succeeds on unique match and rejects ambiguous matches.
  const saveBtn = makeNode("Save", "button", [], {
    bounds: { x: 50, y: 60, width: 70, height: 24 },
  });
  const mockApp = {
    pid: 42,
    children: async () => [
      makeNode("Sheet", "dialog", [
        saveBtn,
        makeNode("Cancel", "button"),
        makeNode("Cancel", "button"),
      ]),
    ],
  };
  const found = await resolveByQuery(mockApp, { name: "Save", role: "button" });
  expect(found?.target.name).toBe("Save");
  expect(found?.target.path).toEqual([0, 0]);
  expect(await resolveByQuery(mockApp, { name: "Cancel" })).toBeUndefined();
});

it("parses JPEG SOF dimensions and skips intermediate FocusGuard window-stack scans", () => {
  // Minimal synthetic JPEG with SOI + SOF0 marker (width=1280, height=720).
  const sof0 = Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0, // SOF0
    0x00,
    0x0b, // length = 11
    0x08, // precision
    0x02,
    0xd0, // height = 720
    0x05,
    0x00, // width = 1280
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
  expect(jpegSize(sof0)).toEqual({ width: 1280, height: 720 });
  expect(jpegSize(Buffer.from("not-a-jpeg"))).toBeUndefined();

  // FocusGuard finish({ intermediate: true }) skips full stack scan when target did not activate.
  let stackCalls = 0;
  const guard = makeFocusGuard({
    frontProcess: () => ({ pid: 10, psn: 10n }),
    stack: () => {
      stackCalls++;
      return [
        { id: 1, pid: 20, bounds: { x: 0, y: 0, width: 400, height: 300 } },
        { id: 2, pid: 10, bounds: { x: 0, y: 0, width: 400, height: 300 } },
      ];
    },
    bringToFront: () => true,
    secondsSinceUserClick: () => 60,
    pointer: () => ({ x: 50, y: 50 }),
    keyHeld: () => false,
  });
  try {
    guard.arm();
    guard.watch(20);
    guard.finish({ intermediate: true });
    expect(stackCalls).toBe(0);
    // Final finish() runs full uncover check once.
    guard.finish();
    expect(stackCalls).toBe(1);
  } finally {
    guard.disarm();
  }
});
