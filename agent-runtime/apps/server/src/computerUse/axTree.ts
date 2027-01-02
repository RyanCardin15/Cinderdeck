// oxlint-disable effecttsgo/node-builtin-import -- Loaded only by the isolated native worker.
/**
 * A live view of an app's accessibility tree that reads an element only when it is looked at.
 * Apps answer accessibility calls one at a time, so the fewest calls win: one batched read returns
 * an element's attributes together with its children, and a page limit stops before the rest.
 */
import * as NodeTimersPromises from "node:timers/promises";

type Rect = { x: number; y: number; width: number; height: number };
type Ref = object;

/** The CoreFoundation and accessibility calls the tree is built on; see macNative.ts. */
export type AxPrimitives = {
  readonly application: (pid: number) => Ref | null;
  readonly cfString: (value: string) => Ref;
  readonly attributeList: (names: readonly string[]) => Ref;
  readonly copyMultiple: (element: Ref, attributes: Ref) => Ref | null;
  /** The value, owned by the caller, or the AXError that came instead. */
  readonly copyOne: (element: Ref, attribute: Ref) => { ref: Ref | null; error: number };
  readonly actionNames: (element: Ref) => string[];
  readonly perform: (element: Ref, action: string) => number;
  readonly setBoolean: (element: Ref, attribute: Ref, value: boolean) => number;
  readonly setString: (element: Ref, attribute: Ref, value: string) => number;
  readonly settable: (element: Ref, attribute: Ref) => boolean;
  readonly windowId: (element: Ref) => number | undefined;
  readonly equal: (a: Ref, b: Ref) => boolean;
  readonly arrayCount: (ref: Ref | null) => number;
  readonly arrayItem: (array: Ref, index: number) => Ref | null;
  readonly isElement: (ref: Ref | null) => ref is Ref;
  readonly toText: (ref: Ref | null) => string | null;
  readonly toFlag: (ref: Ref | null) => boolean | null;
  readonly toNumber: (ref: Ref | null) => number | null;
  readonly toPoint: (ref: Ref | null) => { x: number; y: number } | null;
  readonly toSize: (ref: Ref | null) => { width: number; height: number } | null;
  readonly release: (ref: Ref | null) => void;
};

const ATTRIBUTES = [
  "AXRole",
  "AXSubrole",
  "AXTitle",
  "AXDescription",
  "AXHelp",
  "AXValue",
  "AXEnabled",
  "AXFocused",
  "AXSelected",
  "AXExpanded",
  "AXPosition",
  "AXSize",
  "AXIdentifier",
  "AXPlaceholderValue",
  "AXTitleUIElement",
  "AXChildren",
] as const;
type Attribute = (typeof ATTRIBUTES)[number];
const AT = Object.fromEntries(ATTRIBUTES.map((name, index) => [name, index])) as Record<
  Attribute,
  number
>;

const AX_INVALID_ELEMENT = -25202;
const AX_CANNOT_COMPLETE = -25204;
const AX_ACTION_UNSUPPORTED = -25206;
/** AppKit scroll views answer this to page actions they list but do not have. */
const AX_ATTRIBUTE_UNSUPPORTED = -25205;
/** How long reading may hold the JS thread before the focus guard gets a turn. */
const YIELD_MS = 12;
/** Tables longer than this are read through their visible rows. */
const LONG_TABLE = 60;

const SUBROLES: Readonly<Record<string, string>> = {
  AXDialog: "dialog",
  AXApplicationAlert: "alert",
  AXSystemAlert: "alert",
  AXTabButton: "tab",
  AXOutlineRow: "tree_item",
  AXHeading: "heading",
  AXSwitch: "switch",
  AXLandmarkNavigation: "navigation",
};
const ROLES: Readonly<Record<string, string>> = {
  AXApplication: "application",
  AXWindow: "window",
  AXDrawer: "window",
  AXSheet: "dialog",
  AXDialog: "dialog",
  AXButton: "button",
  AXSortButton: "button",
  AXDockItem: "button",
  AXRadioButton: "radio_button",
  AXCheckBox: "check_box",
  AXTextField: "text_field",
  AXSecureTextField: "text_field",
  AXTextArea: "text_area",
  AXStaticText: "static_text",
  AXComboBox: "combo_box",
  AXPopUpButton: "combo_box",
  AXMenuButton: "combo_box",
  AXList: "list",
  AXOutline: "list",
  AXTable: "table",
  AXGrid: "table",
  AXRow: "table_row",
  AXCell: "table_cell",
  AXMenu: "menu",
  AXMenuItem: "menu_item",
  AXMenuBarItem: "menu_item",
  AXMenuBar: "menu_bar",
  AXMenuBarExtra: "menu_bar",
  AXTabGroup: "tab_group",
  AXToolbar: "toolbar",
  AXScrollBar: "scroll_bar",
  AXSlider: "slider",
  AXImage: "image",
  AXLink: "link",
  AXGroup: "group",
  AXScrollArea: "group",
  AXLayoutArea: "group",
  AXRadioGroup: "group",
  AXBrowser: "group",
  AXColumn: "group",
  AXPopover: "group",
  AXProgressIndicator: "progress_bar",
  AXBusyIndicator: "progress_bar",
  AXLevelIndicator: "progress_bar",
  AXDisclosureTriangle: "tree_item",
  AXHeading: "heading",
  Heading: "heading",
  AXSplitGroup: "split_group",
  AXSplitter: "separator",
  AXWebArea: "web_area",
  AXIncrementor: "spin_button",
  AXToolTip: "tooltip",
  AXHelpTag: "tooltip",
  AXStatusBar: "status",
  AXValueIndicator: "scroll_thumb",
  AXGrowArea: "scroll_thumb",
};

/** The role agents see. The names are xa11y's, which snapshots, skills and recordings already use. */
export function axRole(role: string, subrole: string | null): string {
  const special = subrole === null ? undefined : SUBROLES[subrole];
  if (special) return special;
  if (role === "AXButton" && subrole === "AXDisclosureTriangle") return "tree_item";
  if (role === "AXMenuButton" && subrole === "AXSegment") return "button";
  return ROLES[role] ?? "unknown";
}

/** `AXShowMenu` as `show_menu`; an app's own actions (`Name:Mark as Unread\n…`) stay as they are. */
export const agentAction = (action: string) =>
  action.startsWith("AX")
    ? action
        .slice(2)
        .replace(/[A-Z]/g, (letter, at: number) => `${at ? "_" : ""}${letter.toLowerCase()}`)
    : action;

const TITLE_BAR_BUTTONS = new Set([
  "AXCloseButton",
  "AXMinimizeButton",
  "AXFullScreenButton",
  "AXZoomButton",
]);
const TOGGLES = new Set(["check_box", "radio_button", "switch"]);
const EDITABLE = new Set(["text_field", "text_area"]);
/** Roles worth naming after the label an app points at, such as "Email:" beside a field. */
const LABELLED = new Set(["text_field", "text_area", "combo_box", "slider", "spin_button"]);
const TABLES = new Set(["AXTable", "AXOutline"]);

// Apps add direction marks for layout; they break exact names.
const plain = (text: string | null) =>
  text === null ? null : text.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "");

type Loaded = {
  readonly readable: boolean;
  readonly role: string;
  readonly raw: { readonly ax_role: string; readonly ax_subrole: string | null };
  readonly name: string | null;
  readonly value: string | null;
  readonly description: string | null;
  readonly bounds: Rect | null;
  readonly enabled: boolean;
  readonly focused: boolean;
  readonly focusable: boolean;
  readonly selected: boolean | null;
  readonly expanded: boolean | null;
  readonly checked: "on" | "off" | "mixed" | null;
  readonly stableId: string | null;
};
const UNREADABLE: Loaded = {
  readable: false,
  role: "unknown",
  raw: { ax_role: "", ax_subrole: null },
  name: null,
  value: null,
  description: null,
  bounds: null,
  enabled: false,
  focused: false,
  focusable: false,
  selected: null,
  expanded: null,
  checked: null,
  stableId: null,
};

// oxlint-disable effecttsgo/extends-native-error -- The worker has no Effect runtime to fail through.
/** An accessibility write the app refused or did not confirm. */
export class AxActionError extends Error {
  override readonly name = "PlatformError";
  readonly unsupported: boolean;
  constructor(action: string, code: number) {
    super(`${action} failed (AXError ${code})`);
    this.unsupported = code === AX_ACTION_UNSUPPORTED || code === AX_ATTRIBUTE_UNSUPPORTED;
  }
}
/** The app did not answer, so what it holds is unknown rather than absent. */
export class AxUnansweredError extends Error {
  override readonly name = "PlatformError";
}

// oxlint-enable effecttsgo/extends-native-error

export type AxApp = {
  readonly pid: number;
  readonly name: string;
  /** The app's windows, front to back. */
  readonly children: () => Promise<readonly AxNode[]>;
  readonly asElement: () => AxNode;
};

export class AxNode {
  /** Position among the parent's accessibility children, or the app's windows. */
  readonly index: number;
  private readonly tree: Tree;
  private readonly ref: Ref;
  private readonly container: AxNode | null;
  private loaded: Loaded | undefined;
  private children0: Ref | null | undefined;
  private listedActions: readonly string[] | undefined;
  private shownActions: readonly string[] | undefined;
  private inDock: boolean | undefined;
  private windowNumber: number | null | undefined;
  private containerSelection: readonly Ref[] | null | undefined;

  constructor(tree: Tree, ref: Ref, container: AxNode | null, index: number) {
    this.tree = tree;
    this.ref = ref;
    this.container = container;
    this.index = index;
  }

  private load(): Loaded {
    return (this.loaded ??= this.read());
  }

  private read(): Loaded {
    this.tree.assertCurrent();
    const { ax, attributes } = this.tree;
    const values = this.tree.own(ax.copyMultiple(this.ref, attributes));
    let get: (name: Attribute) => Ref | null;
    if (values) get = (name) => ax.arrayItem(values, AT[name]);
    else {
      // Some elements refuse the batched read but answer one attribute at a time.
      const role = ax.copyOne(this.ref, ax.cfString("AXRole"));
      this.tree.own(role.ref);
      if (!role.ref) return UNREADABLE;
      get = (name) => this.tree.own(ax.copyOne(this.ref, ax.cfString(name)).ref);
    }
    const text = (name: Attribute) => plain(ax.toText(get(name))) || null;
    const axRoleName = ax.toText(get("AXRole")) ?? "";
    const subrole = ax.toText(get("AXSubrole"));
    const role = axRole(axRoleName, subrole);
    this.children0 = get("AXChildren");
    const rawValue = get("AXValue");
    const number = ax.toNumber(rawValue);
    const value = plain(ax.toText(rawValue)) ?? (number === null ? null : String(number));
    const described = text("AXDescription");
    const placeholder = text("AXPlaceholderValue");
    const label = () => {
      const element = LABELLED.has(role) ? get("AXTitleUIElement") : null;
      if (!ax.isElement(element)) return null;
      for (const name of ["AXValue", "AXTitle"]) {
        const ref = ax.copyOne(element, ax.cfString(name)).ref;
        const title = plain(ax.toText(ref))?.trim();
        ax.release(ref);
        if (title) return title.slice(0, 200);
      }
      return null;
    };
    const name =
      text("AXTitle") ??
      (role === "static_text" ? value || described : (described ?? label() ?? placeholder));
    const description =
      text("AXHelp") ??
      (described !== name ? described : null) ??
      (placeholder !== name ? placeholder : null);
    const flag = ax.toFlag(rawValue);
    const on = number ?? (flag === null ? 0 : Number(flag));
    const position = ax.toPoint(get("AXPosition"));
    const size = ax.toSize(get("AXSize"));
    const focused = ax.toFlag(get("AXFocused"));
    return {
      readable: true,
      role,
      raw: { ax_role: axRoleName, ax_subrole: subrole },
      name,
      value: TOGGLES.has(role) ? null : value,
      description,
      // Whole points, so an element read twice compares equal.
      bounds:
        position && size && (size.width > 0 || size.height > 0)
          ? {
              x: Math.trunc(position.x),
              y: Math.trunc(position.y),
              width: Math.max(0, Math.trunc(size.width)),
              height: Math.max(0, Math.trunc(size.height)),
            }
          : null,
      enabled: ax.toFlag(get("AXEnabled")) ?? true,
      focused: focused ?? false,
      focusable: focused !== null,
      selected: ax.toFlag(get("AXSelected")),
      expanded: ax.toFlag(get("AXExpanded")),
      checked: !TOGGLES.has(role) ? null : on === 1 ? "on" : on === 2 ? "mixed" : "off",
      stableId: ax.toText(get("AXIdentifier")),
    };
  }

  /** False when the app would not say what this element is. */
  get readable() {
    return this.load().readable;
  }
  get pid() {
    return this.tree.pid;
  }
  get role() {
    return this.load().role;
  }
  get raw() {
    return this.load().raw;
  }
  get name() {
    return this.load().name;
  }
  get value() {
    return this.load().value;
  }
  get description() {
    return this.load().description;
  }
  get bounds() {
    return this.load().bounds;
  }
  get enabled() {
    return this.load().enabled;
  }
  get focused() {
    return this.load().focused;
  }
  get expanded() {
    return this.load().expanded;
  }
  get checked() {
    return this.load().checked;
  }
  get stableId() {
    return this.load().stableId;
  }
  get editable() {
    return EDITABLE.has(this.role);
  }
  get selected(): boolean {
    const own = this.load().selected;
    if (own !== null) return own;
    if (this.role !== "table_row" && this.role !== "table_cell") return false;
    // Some toolkits keep the selection on the table instead of its rows.
    for (let level = 0, up = this.container; up && level < 2; level++, up = up.container) {
      if (up.role === "table_row") continue;
      const chosen = up.selectedChildren();
      if (chosen) return chosen.some((ref) => this.tree.ax.equal(ref, this.ref));
    }
    return false;
  }
  /** The children a table or list says are selected. */
  selectedChildren(): readonly Ref[] | null {
    if (this.containerSelection !== undefined) return this.containerSelection;
    const list = this.tree.own(
      this.tree.ax.copyOne(this.ref, this.tree.ax.cfString("AXSelectedChildren")).ref,
    );
    return (this.containerSelection = list ? this.tree.items(list) : null);
  }

  /** Whether a Chromium engine drew this, as only it numbers its accessibility nodes. */
  get chromium(): boolean {
    const { ax } = this.tree;
    const id = ax.copyOne(this.ref, ax.cfString("ChromeAXNodeId")).ref;
    ax.release(id);
    return id !== null;
  }

  /** Window chrome: the title bar's buttons and the title text repeated below it. */
  get chrome(): boolean {
    const window = this.container;
    if (!window || window.role !== "window") return false;
    const { ax_role, ax_subrole } = this.raw;
    if (ax_subrole !== null && TITLE_BAR_BUTTONS.has(ax_subrole)) return true;
    return (
      ax_role === "AXStaticText" &&
      (!ax_subrole || ax_subrole === "AXUnknown") &&
      this.value !== null &&
      this.value === window.name
    );
  }

  /** Whether this is a window in the Dock. */
  get minimized(): boolean {
    if (this.role !== "window" && this.role !== "dialog") return false;
    return (this.inDock ??= this.readFlag("AXMinimized") === true);
  }
  /** Whether this window keeps the app's others from being used until it is answered. */
  get modal(): boolean {
    return this.readFlag("AXModal") === true;
  }
  /** A flag, or whether the attribute holds an element. */
  private readFlag(name: string): boolean | null {
    const { ax } = this.tree;
    const ref = ax.copyOne(this.ref, ax.cfString(name)).ref;
    const value = ax.isElement(ref) ? true : ax.toFlag(ref);
    ax.release(ref);
    return value;
  }

  /** The window server's number for a window, sheet or dialog. */
  get windowId(): number | undefined {
    return (this.windowNumber ??= this.tree.ax.windowId(this.ref) ?? null) ?? undefined;
  }

  /** Whether this window gets the app's keyboard input. */
  get active(): boolean {
    const { ax } = this.tree;
    const app = ax.application(this.tree.pid);
    const focused = app && ax.copyOne(app, ax.cfString("AXFocusedWindow")).ref;
    if (!focused) return false;
    const same = ax.equal(focused, this.ref);
    ax.release(focused);
    return same;
  }

  private rawActions(): readonly string[] {
    return (this.listedActions ??= this.readable ? this.tree.ax.actionNames(this.ref) : []);
  }

  get actions(): readonly string[] {
    return (this.shownActions ??= this.readActions());
  }
  private readActions(): readonly string[] {
    const actions = new Set(this.rawActions().map(agentAction));
    const { role } = this;
    if (this.load().focusable) actions.add("focus");
    if (this.editable || role === "slider") actions.add("set_value");
    if (TOGGLES.has(role) && actions.has("press")) actions.add("toggle");
    if (role === "window" || role === "dialog") {
      const minimized = this.readFlag("AXMinimized");
      const fullscreen = this.readFlag("AXFullScreen");
      if (minimized === false) actions.add("minimize");
      if (fullscreen === false) actions.add("enter_fullscreen");
      if (minimized || fullscreen) actions.add("restore");
      if (this.readFlag("AXCloseButton")) actions.add("close");
    }
    return [...actions];
  }

  private async childRefs(): Promise<Ref | null> {
    await this.tree.breathe();
    this.tree.assertCurrent();
    // The batched read already holds the children once; later calls ask the app again.
    if (!this.loaded) this.load();
    const batched = this.children0;
    this.children0 = undefined;
    if (batched !== undefined && this.container) return batched;
    const { ax } = this.tree;
    const { ref, error } = ax.copyOne(
      this.ref,
      ax.cfString(this.container ? "AXChildren" : "AXWindows"),
    );
    this.tree.own(ref);
    if (error === AX_CANNOT_COMPLETE || (error === AX_INVALID_ELEMENT && !this.container))
      throw new AxUnansweredError("The app did not answer");
    return ref;
  }

  async children(): Promise<readonly AxNode[]> {
    const list = await this.childRefs();
    return list
      ? this.tree.items(list).map((ref, index) => new AxNode(this.tree, ref, this, index))
      : [];
  }

  /**
   * The children a person can see. A long table answers with its visible rows, so a list of ten
   * thousand messages costs as much as its twenty on screen; `skipped` counts the rest.
   */
  async visibleChildren(): Promise<{
    readonly nodes: readonly AxNode[];
    readonly skipped: number;
  }> {
    const list = await this.childRefs();
    if (!list) return { nodes: [], skipped: 0 };
    const all = this.tree.items(list);
    const node = (index: number) => new AxNode(this.tree, all[index]!, this, index);
    const rows =
      all.length > LONG_TABLE && TABLES.has(this.raw.ax_role) ? this.visibleRows(all) : undefined;
    return rows
      ? { nodes: rows.map(node), skipped: all.length - rows.length }
      : { nodes: all.map((_, index) => node(index)), skipped: 0 };
  }

  /** Indexes of the visible rows, and of the columns and headers listed around all rows. */
  private visibleRows(all: readonly Ref[]): number[] | undefined {
    const { ax } = this.tree;
    const read = (name: string) => {
      const ref = this.tree.own(ax.copyOne(this.ref, ax.cfString(name)).ref);
      return ref && this.tree.items(ref);
    };
    const visible = read("AXVisibleRows");
    const rows = read("AXRows");
    if (!visible || !rows?.length || visible.length >= rows.length) return undefined;
    const others = all.length - rows.length;
    const first = all.findIndex((ref, index) => index <= others && ax.equal(ref, rows[0]!));
    const end = first + rows.length;
    // A header between the rows leaves them no run of their own.
    if (first < 0 || !ax.equal(all[end - 1]!, rows.at(-1)!)) return undefined;
    const indexes = Array.from({ length: first }, (_, index) => index);
    // Visible rows follow one another, so only the first needs a search.
    let at = visible.length
      ? all.findIndex((ref, index) => index >= first && ax.equal(ref, visible[0]!))
      : first;
    if (at < 0 || at + visible.length > end) return undefined;
    for (const row of visible) {
      if (!ax.equal(all[at]!, row)) return undefined;
      indexes.push(at++);
    }
    for (let index = end; index < all.length; index++) indexes.push(index);
    return indexes;
  }

  async parent(): Promise<AxNode | null> {
    return this.container;
  }

  /** The value as the app reports it now. */
  readValue(): string | null {
    const { ax } = this.tree;
    const ref = ax.copyOne(this.ref, ax.cfString("AXValue")).ref;
    const number = ax.toNumber(ref);
    const value = plain(ax.toText(ref)) ?? (number === null ? null : String(number));
    ax.release(ref);
    return value;
  }

  /** Whether the app says keys go to this very element now. */
  holdsFocus(): boolean {
    const { ax } = this.tree;
    const app = ax.application(this.tree.pid);
    const focused = app && ax.copyOne(app, ax.cfString("AXFocusedUIElement")).ref;
    if (!focused) return false;
    const same = ax.equal(focused, this.ref);
    ax.release(focused);
    return same;
  }

  private check(action: string, code: number) {
    if (code !== 0) throw new AxActionError(action, code);
  }
  private set(attribute: string, value: boolean, action: string) {
    const { ax } = this.tree;
    this.check(action, ax.setBoolean(this.ref, ax.cfString(attribute), value));
  }
  async focus() {
    this.set("AXFocused", true, "focus");
  }
  async select() {
    this.set("AXSelected", true, "select");
  }
  async setValue(text: string) {
    const { ax } = this.tree;
    this.check("set_value", ax.setString(this.ref, ax.cfString("AXValue"), text));
  }
  /** Inserts at the cursor through accessibility. */
  async typeText(text: string) {
    const { ax } = this.tree;
    this.check("type", ax.setString(this.ref, ax.cfString("AXSelectedText"), text));
  }

  async performAction(action: string): Promise<void> {
    const { ax } = this.tree;
    const listed = this.rawActions().find((raw) => agentAction(raw) === action);
    if (listed) return this.check(action, ax.perform(this.ref, listed));
    switch (action) {
      case "toggle":
        return this.performAction("press");
      case "focus":
        return this.focus();
      case "expand":
      case "collapse":
        // Apps accept this on elements that cannot expand and then do nothing.
        if (!ax.settable(this.ref, ax.cfString("AXExpanded"))) break;
        return this.set("AXExpanded", action === "expand", action);
      case "minimize":
        return this.set("AXMinimized", true, action);
      case "enter_fullscreen":
        return this.set("AXFullScreen", true, action);
      case "restore": {
        const fullscreen = ax.copyOne(this.ref, ax.cfString("AXFullScreen")).ref;
        const leave = ax.toFlag(fullscreen);
        ax.release(fullscreen);
        return this.set(leave ? "AXFullScreen" : "AXMinimized", false, action);
      }
      case "close": {
        const button = this.tree.own(ax.copyOne(this.ref, ax.cfString("AXCloseButton")).ref);
        if (ax.isElement(button)) return this.check(action, ax.perform(button, "AXPress"));
      }
    }
    throw new AxActionError(action, AX_ACTION_UNSUPPORTED);
  }
}

type Tree = {
  readonly ax: AxPrimitives;
  readonly pid: number;
  readonly attributes: Ref;
  /** Keeps a copied value alive until the request ends. */
  readonly own: (ref: Ref | null) => Ref | null;
  /** The accessibility elements in an array. */
  readonly items: (array: Ref) => Ref[];
  readonly breathe: () => Promise<void>;
  /** Throws once the values behind this tree's elements are freed. */
  readonly assertCurrent: () => void;
};

export function makeAxTree(ax: AxPrimitives) {
  const attributes = ax.attributeList(ATTRIBUTES);
  let owned: Ref[] = [];
  let heldSince = performance.now();
  let generation = 0;
  const shared = {
    ax,
    attributes,
    own: (ref: Ref | null) => {
      if (ref) owned.push(ref);
      return ref;
    },
    items: (array: Ref) => {
      const count = ax.arrayCount(array);
      const items: Ref[] = [];
      for (let index = 0; index < count; index++) {
        const item = ax.arrayItem(array, index);
        if (ax.isElement(item)) items.push(item);
      }
      return items;
    },
    breathe: async () => {
      if (performance.now() - heldSince < YIELD_MS) return;
      await NodeTimersPromises.setImmediate();
      heldSince = performance.now();
    },
  };
  return {
    app(pid: number, name: string): AxApp | undefined {
      if (!ax.application(pid)) return undefined;
      const asElement = () => {
        // The handle is lent: it is freed once enough other apps were read, while an app lives on.
        const ref = ax.application(pid);
        if (!ref) throw new AxUnansweredError("The app did not answer");
        const born = generation;
        const assertCurrent = () => {
          if (born !== generation) throw new Error("Accessibility element used after its request");
        };
        return new AxNode({ ...shared, pid, assertCurrent }, ref, null, 0);
      };
      return { pid, name, asElement, children: () => asElement().children() };
    },
    /** Frees everything read since the last sweep. Elements read before it must not be used again. */
    sweep() {
      generation++;
      for (const ref of owned) ax.release(ref);
      owned = [];
      heldSince = performance.now();
    },
  };
}
