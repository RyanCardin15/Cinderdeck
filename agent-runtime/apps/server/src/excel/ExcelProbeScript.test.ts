// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers -- The VM runs browser code against a real loopback channel with native fetch and timers.
// Runs the probe script as an add-in page would: in its own global scope with a document,
// Office.js and a dev server that forwards /__cinderdeck/ to the listener on this Mac.
import * as NodeCrypto from "node:crypto";
import * as NodeVM from "node:vm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { EXCEL_PROBE_CHANNEL_PATH, EXCEL_PROBE_EVENTS_PATH } from "@t3tools/contracts/excel";
import type { WorkbookRequest } from "@t3tools/contracts/excel";
import { ProbeHub } from "./ExcelProbe.ts";
import { EXCEL_PROBE_SCRIPT } from "./ExcelProbeScript.ts";
import { runWorkbook } from "./ExcelWorkbook.ts";

// The page under test runs on its own timers; this is the only view of when it has acted.
const until = (condition: () => boolean, timeout = 4000) =>
  expect.poll(condition, { timeout, interval: 5 }).toBe(true);

// Just enough of the DOM for the page summary: a tree with attributes, boxes and
// simple selectors (tag, #id, .class, [attribute] and [attribute=value]).
class El {
  parentNode: El | null = null;
  rect = { left: 0, top: 0, width: 0, height: 0 };
  readonly tagName: string;
  children: Array<El | string>;
  private readonly attrs: Map<string, string>;
  constructor(tagName: string, attrs: Record<string, string>, children: Array<El | string>) {
    this.tagName = tagName;
    this.children = children;
    this.attrs = new Map(Object.entries(attrs));
    for (const child of children) if (typeof child !== "string") child.parentNode = this;
  }
  get id() {
    return this.attrs.get("id") ?? "";
  }
  get className() {
    return this.attrs.get("class") ?? "";
  }
  get type() {
    return this.attrs.get("type") ?? "";
  }
  get attributes() {
    return [...this.attrs].map(([name, value]) => ({ name, value }));
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  get textContent(): string {
    return this.children
      .map((child) => (typeof child === "string" ? child : child.textContent))
      .join("");
  }
  set textContent(value: string) {
    this.children = value ? [value] : [];
  }
  get innerText() {
    return this.textContent;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  removeChild(child: El) {
    this.children = this.children.filter((candidate) => candidate !== child);
    child.parentNode = null;
  }
  cloneNode(): El {
    return new El(
      this.tagName,
      Object.fromEntries(this.attrs),
      this.children.map((child) => (typeof child === "string" ? child : child.cloneNode())),
    );
  }
  private descendants(): El[] {
    return this.children.flatMap((child) =>
      typeof child === "string" ? [] : [child, ...child.descendants()],
    );
  }
  querySelectorAll(selector: string): El[] {
    const tests = selector.split(",").map((part) => {
      const match =
        /^([a-z0-9]+|\*)?(?:#([\w-]+))?(?:\.([\w-]+))?(?:\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\])?$/i.exec(
          part.trim(),
        );
      if (!match?.[0]) throw new SyntaxError(`'${selector}' is not a valid selector.`);
      const [, tag, id, name, attribute, value] = match;
      return (element: El) =>
        (!tag || tag === "*" || element.tagName.toLowerCase() === tag.toLowerCase()) &&
        (!id || element.id === id) &&
        (!name || element.className.split(/\s+/).includes(name)) &&
        (!attribute ||
          (element.attrs.has(attribute) &&
            (value === undefined || element.attrs.get(attribute) === value)));
    });
    return this.descendants().filter((element) => tests.some((test) => test(element)));
  }
  get outerHTML(): string {
    const tag = this.tagName.toLowerCase();
    const attributes = [...this.attrs].map(([name, value]) => ` ${name}="${value}"`).join("");
    const inner = this.children
      .map((child) => (typeof child === "string" ? child : child.outerHTML))
      .join("");
    return `<${tag}${attributes}>${inner}</${tag}>`;
  }
}
const el = (
  tag: string,
  attrs: Record<string, string> = {},
  children: Array<El | string> = [],
  box?: readonly [number, number, number, number],
) => {
  const element = new El(tag.toUpperCase(), attrs, children);
  if (box) element.rect = { left: box[0], top: box[1], width: box[2], height: box[3] };
  return element;
};
const taskpane = () =>
  el("body", {}, [
    el("div", { id: "app", class: "ms-welcome  main", onclick: "track()" }, [
      el("h1", {}, ["Contoso Validation"], [16, 12, 288, 32]),
      el("button", { id: "run", class: "ms-Button" }, ["Run \n  validation"], [16.4, 60, 120, 32]),
      el(
        "input",
        { type: "text", name: "customer", placeholder: "Customer", value: "Jane Doe" },
        [],
        [16, 100, 200, 24],
      ),
      el("input", { type: "password", name: "pin", value: "1234" }, [], [16, 130, 200, 24]),
      el("a", { href: "javascript:steal()" }, ["Help"], [16, 160, 40, 16]),
      el("img", { alt: "Logo", src: "data:image/png;base64,AAAA" }, [], [16, 180, 32, 32]),
      el("p", { class: "note" }, ["Signed in with Bearer abc123 today"]),
      el("script", {}, ["var secret = 1;"]),
      el("textarea", { name: "notes" }, ["private notes"], [16, 220, 200, 60]),
    ]),
  ]);

// A workbook behind the Office.js surface the probe uses: proxy objects whose properties
// are readable after a sync, and errors that surface from sync with Office's debug info.
type Cell = string | number | boolean;
const DATA: Cell[][] = [
  ["Region", "Units", "Price", "Total"],
  ["North", 10, 2.5, 25],
  ["South", 4, 2.5, 10],
  ["East", 0, 2.5, 0],
  ["West", 7, 2.5, 17.5],
  ["All", 21, "", 52.5],
];
const FORMULAS: Cell[][] = DATA.map((row, index) =>
  index === 0 || index === 5 ? row : [row[0]!, row[1]!, row[2]!, `=B${index + 1}*C${index + 1}`],
);
const letter = (index: number) => String.fromCharCode(65 + index);
function block(
  sheet: string,
  top: number,
  left: number,
  values: Cell[][],
  formulas: Cell[][],
): any {
  const rows = values.length;
  const columns = values[0]?.length ?? 0;
  const corner = `${letter(left)}${top + 1}`;
  const cut = (grid: Cell[][], row: number, column: number, height: number, width: number) =>
    grid.slice(row, row + height).map((cells) => cells.slice(column, column + width));
  return {
    address: `${sheet}!${rows * columns === 1 ? corner : `${corner}:${letter(left + columns - 1)}${top + rows}`}`,
    rowCount: rows,
    columnCount: columns,
    isNullObject: false,
    values,
    formulas,
    numberFormat: values.map((row) =>
      row.map((cell) => (typeof cell === "number" ? "0.00" : "General")),
    ),
    valueTypes: values.map((row) =>
      row.map((cell) => (typeof cell === "number" ? "Double" : cell === "" ? "Empty" : "String")),
    ),
    text: values.map((row) => row.map(String)),
    load() {},
    getCell: (row: number, column: number) => ({
      getResizedRange: (down: number, across: number) =>
        block(
          sheet,
          top + row,
          left + column,
          cut(values, row, column, down + 1, across + 1),
          cut(formulas, row, column, down + 1, across + 1),
        ),
    }),
    slice(address: string) {
      const match = /^([A-Z])(\d+)(?::([A-Z])(\d+))?$/.exec(address);
      if (!match) return null;
      const startColumn = match[1]!.charCodeAt(0) - 65;
      const startRow = Number(match[2]) - 1;
      const height = Number(match[4] ?? match[2]) - startRow;
      const width = (match[3] ?? match[1]!).charCodeAt(0) - 65 - startColumn + 1;
      return block(
        sheet,
        startRow,
        startColumn,
        cut(values, startRow, startColumn, height, width),
        cut(formulas, startRow, startColumn, height, width),
      );
    },
  };
}
function officeHost(customize?: (workbook: any) => void) {
  const richError = (code: string, message: string, location: string, statement: string) =>
    Object.assign(new Error(message), {
      name: "RichApi.Error",
      code,
      debugInfo: {
        code,
        message,
        errorLocation: location,
        statement,
        surroundingStatements: [
          "var sheet = context.workbook.worksheets.getActiveWorksheet();",
          statement,
        ],
      },
    });
  class ClientRequestContext {
    // The request Office.js is building, in the private fields the probe reads.
    m_pendingRequest: { m_actions: unknown[] } | null = null;
    failure: Error | null = null;
    gate: Promise<void> | null = null;
    workbook: any;
    constructor() {
      const used = block("Summary", 0, 0, DATA, FORMULAS);
      const summary: any = {
        id: "{0001}",
        name: "Summary",
        visibility: "Visible",
        position: 0,
        load() {},
        getUsedRangeOrNullObject: () => used,
        getRange: (address: string) => {
          const range = used.slice(address);
          if (!range)
            this.failure = richError(
              "InvalidArgument",
              "The argument is invalid or missing or has an incorrect format.",
              "Worksheet.getRange",
              `var range = sheet.getRange("${address}");`,
            );
          return range ?? used;
        },
      };
      const empty = {
        id: "{0002}",
        name: "Empty",
        visibility: "Hidden",
        position: 1,
        load() {},
        getUsedRangeOrNullObject: () => ({ isNullObject: true, load() {} }),
      };
      const missing = (location: string, statement: string) =>
        richError("ItemNotFound", "The requested resource doesn't exist.", location, statement);
      this.workbook = {
        name: "Budget.xlsx",
        load() {},
        application: { calculationMode: "Automatic", load() {} },
        worksheets: {
          items: [summary, empty],
          load() {},
          getActiveWorksheet: () => summary,
          getItem: (name: string) => {
            if (name === "Summary") return summary;
            this.failure = missing(
              "WorksheetCollection.getItem",
              `var sheet = workbook.worksheets.getItem("${name}");`,
            );
            return summary;
          },
        },
        tables: {
          load() {},
          items: [
            {
              id: "1",
              name: "Sales",
              showHeaders: true,
              showTotals: true,
              worksheet: summary,
              getRange: () => used,
              columns: { load() {}, items: DATA[0]!.map((name) => ({ name })) },
            },
          ],
        },
        names: {
          load() {},
          items: [
            {
              name: "TaxRate",
              type: "Double",
              value: 0.2,
              formula: "=0.2",
              scope: "Workbook",
              worksheetOrNullObject: { isNullObject: true, load() {} },
            },
            {
              name: "Totals",
              type: "Range",
              value: "Summary!$D$2:$D$6",
              formula: "=Summary!$D$2:$D$6",
              scope: "Worksheet",
              worksheetOrNullObject: summary,
            },
          ],
          getItem: (name: string) => ({
            getRange: () => {
              if (name !== "Totals")
                this.failure = missing(
                  "NamedItemCollection.getItem",
                  `var item = workbook.names.getItem("${name}");`,
                );
              return used.slice("D2:D6");
            },
          }),
        },
        getSelectedRange: () => used,
      };
      customize?.(this.workbook);
    }
    queue(...actions: unknown[]) {
      (this.m_pendingRequest ??= { m_actions: [] }).m_actions.push(...actions);
    }
    async sync() {
      const failure = this.failure;
      this.failure = null;
      this.m_pendingRequest = null;
      if (this.gate) await this.gate;
      if (failure) throw failure;
    }
  }
  return {
    Office: {
      onReady: () => Promise.resolve({ host: "Excel", platform: "Mac" }),
      context: {
        diagnostics: { host: "Excel", platform: "Mac", version: "16.90" },
        requirements: {
          isSetSupported: (name: string, version: string) =>
            name === "ExcelApi" && Number(version.split(".")[1]) <= 17,
        },
      },
    },
    OfficeExtension: { config: { extendedErrorLogging: false }, ClientRequestContext },
    Excel: {
      // As Office.js does: one context per batch, and a final sync once the batch returns.
      run: async (batch: (context: ClientRequestContext) => unknown) => {
        const context = new ClientRequestContext();
        const value = await batch(context);
        await context.sync();
        return value;
      },
    },
  };
}
// Queued actions as Office.js records them.
const load = (...select: string[]) => ({
  actionInfo: { ActionType: 2, ...(select.length ? { QueryInfo: { Select: select } } : {}) },
});
const method = (name: string, operationType: number) => ({
  actionInfo: { ActionType: 3, Name: name },
  operationType,
});
const set = (name: string) => ({ actionInfo: { ActionType: 4, Name: name } });

type Post = { readonly path: string; readonly body: any };
const pages: Array<{ close(): void }> = [];
const hubs: ProbeHub[] = [];
afterEach(() => {
  for (const page of pages.splice(0)) page.close();
  for (const hub of hubs.splice(0)) hub.close();
});
async function listen(port = 0) {
  const hub = new ProbeHub(port);
  hubs.push(hub);
  await hub.ensureListening();
  return hub;
}
// Loads the probe into a new page. `server` is the port of a listener the page's dev
// server forwards to, or a function standing in for the listener itself.
function open(options: {
  server: number | ((post: Post & { index: number }) => unknown);
  href?: string;
  allow?: boolean;
  office?: boolean;
  customize?: (workbook: any) => void;
  xhr?: typeof EventTarget;
  failFetch?: boolean;
}) {
  const href = options.href ?? "https://localhost:3000/taskpane.html?user=jane#/home";
  const timeouts = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const requests = new Set<AbortController>();
  const posts: Post[] = [];
  const outside: Array<{ url: string; init: unknown }> = [];
  const logged: unknown[][] = [];
  const location = {
    href,
    hostname: new URL(href).hostname,
    reloads: 0,
    reload: () => void location.reloads++,
  };
  let closed = false;
  const office = options.office === false ? null : officeHost(options.customize);
  const body = taskpane();
  // The page's own fetch, before the probe wraps it.
  const pageFetch = async (input: unknown, init: any = {}) => {
    if (closed) throw new TypeError("Load failed");
    const url = new URL(String(input), href);
    if (!url.pathname.startsWith("/__cinderdeck/")) {
      outside.push({ url: String(input), init });
      return {
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name === "content-length" ? "1234" : null) },
      };
    }
    const post = { path: url.pathname, body: JSON.parse(init.body) };
    const index = posts.push(post) - 1;
    if (typeof options.server === "function") {
      const reply: any = await options.server({ ...post, index });
      return {
        ok: reply?.reset !== true,
        status: reply?.reset === true ? 409 : 200,
        json: async () => reply,
      };
    }
    const controller = new AbortController();
    requests.add(controller);
    try {
      return await fetch(`http://127.0.0.1:${options.server}${url.pathname}`, {
        method: init.method,
        body: init.body,
        headers: init.headers,
        signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
      });
    } finally {
      requests.delete(controller);
    }
  };
  const window: Record<string, any> = {
    URL,
    AbortController,
    performance: { timeOrigin: performance.timeOrigin, now: performance.now.bind(performance) },
    crypto: { randomUUID: () => NodeCrypto.randomUUID() },
    setTimeout: (task: () => void, delay: number) => {
      const handle = setTimeout(() => {
        timeouts.delete(handle);
        if (!closed) task();
      }, delay);
      timeouts.add(handle);
      return handle;
    },
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
      clearTimeout(handle);
      timeouts.delete(handle);
    },
    setInterval: (task: () => void, delay: number) => {
      const handle = setInterval(() => !closed && task(), delay);
      intervals.add(handle);
      return handle;
    },
    clearInterval: (handle: ReturnType<typeof setInterval>) => {
      clearInterval(handle);
      intervals.delete(handle);
    },
    console: Object.fromEntries(
      ["log", "info", "warn", "error", "debug"].map((level) => [
        level,
        (...values: unknown[]) => void logged.push([level, ...values]),
      ]),
    ),
    fetch: options.failFetch
      ? (input: unknown, init: any) => {
          if (input === "/sync-failure") throw new Error("synchronous fetch failure");
          return pageFetch(input, init);
        }
      : pageFetch,
    XMLHttpRequest: options.xhr,
    addEventListener: () => undefined,
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    innerWidth: 320,
    innerHeight: 900.4,
    location,
    document: {
      title: "Contoso",
      visibilityState: "visible",
      currentScript: {
        src: new URL("/__cinderdeck/excel-probe.js", href).href,
        getAttribute: (name: string) =>
          options.allow && name === "data-cinderdeck-commands" ? "allow" : null,
      },
      body,
      querySelectorAll: (selector: string) => body.querySelectorAll(selector),
      querySelector: (selector: string) => body.querySelectorAll(selector)[0] ?? null,
      addEventListener: () => undefined,
    },
    ...office,
  };
  const context = NodeVM.createContext(window);
  const load = () =>
    NodeVM.runInContext(EXCEL_PROBE_SCRIPT, context, { filename: "cinderdeck-excel-probe.js" });
  load();
  const page = {
    window,
    posts,
    outside,
    logged,
    location,
    load,
    events: () => posts.filter((post) => post.path === EXCEL_PROBE_EVENTS_PATH),
    channel: () => posts.filter((post) => post.path === EXCEL_PROBE_CHANNEL_PATH),
    close() {
      closed = true;
      for (const handle of timeouts) clearTimeout(handle);
      for (const handle of intervals) clearInterval(handle);
      for (const controller of requests) controller.abort();
    },
  };
  pages.push(page);
  return page;
}
const commandable = (hub: ProbeHub) =>
  until(() => hub.connectedClients().some((client) => client.connected && client.commands));

describe("Excel add-in probe script", () => {
  it("is one plain script that can be embedded and loaded twice", () => {
    // Served as a classic script and embedded in a template literal.
    expect(() => new Function(EXCEL_PROBE_SCRIPT)).not.toThrow();
    expect(EXCEL_PROBE_SCRIPT).not.toMatch(/`|\$\{|=>/);
    expect(EXCEL_PROBE_SCRIPT.length).toBeLessThan(100_000);
    const page = open({ server: () => new Promise(() => undefined) });
    const probe = page.window.__cinderdeckProbe;
    expect(probe).toMatchObject({ version: 2, clientId: expect.any(String) });
    const wrapped = page.window.fetch;
    page.load();
    expect(page.window.__cinderdeckProbe).toBe(probe);
    expect(page.window.fetch).toBe(wrapped);
    expect(page.posts).toHaveLength(1);
  });

  it("holds what it observes until armed, then reports Office.js, network and console activity", async () => {
    const hub = await listen();
    const page = open({ server: hub.listeningPort });
    await commandable(hub);
    const { Excel, OfficeExtension } = page.window;
    expect(hub.connectedClients()).toMatchObject([
      {
        page: "https://localhost:3000/taskpane.html",
        title: "Contoso",
        connected: true,
        visible: true,
        commands: true,
        probeVersion: 2,
      },
    ]);

    // Nothing leaves an idle page but its presence.
    page.window.console.log("early", { step: 1 });
    await hub.flush(1000);
    expect(page.posts.every((post) => (post.body.events ?? []).length === 0)).toBe(true);
    expect(OfficeExtension.config.extendedErrorLogging).toBe(false);

    hub.arm("thread");
    // Statement-level error detail is switched on only while collecting.
    await until(() => OfficeExtension.config.extendedErrorLogging === true);
    await Excel.run(async (context: any) => {
      context.queue(
        load("name"),
        load(),
        method("GetRange", 1),
        set("Values"),
        method("Delete", 0),
      );
      await context.sync();
      context.queue(load("values"));
      await context.sync();
    });
    const failed = Excel.run(async (context: any) => {
      context.queue(method("GetRange", 1));
      context.workbook.worksheets.getActiveWorksheet().getRange("ZZZZ1");
      await context.sync();
    });
    // The add-in still sees its own failure.
    await expect(failed).rejects.toMatchObject({ code: "InvalidArgument" });
    const init = { method: "post", headers: { authorization: "Bearer abc123" } };
    const response = await page.window.fetch("https://api.contoso.com/v1/orders?token=abc", init);
    expect(response.status).toBe(200);
    page.window.console.warn("Slow sync", { rows: 5000 });
    await hub.flush(1000);

    const { events } = hub.read("thread", 0, 500);
    const of = (kind: string) => events.filter((event) => event.kind === kind);
    expect(of("probe")).toHaveLength(1);
    expect(of("ready")).toMatchObject([{ detail: "Excel Mac 16.90" }]);
    expect(hub.status("thread").clients[0]).toMatchObject({ office: "Excel Mac 16.90" });
    expect(of("run")).toMatchObject([
      { name: "Excel run 1", run: 1, count: 3, ok: true },
      {
        name: "Excel run 2",
        run: 2,
        count: 1,
        ok: false,
        detail: "InvalidArgument at Worksheet.getRange",
      },
    ]);
    const syncs = of("sync");
    expect(syncs).toMatchObject([
      {
        name: "run 1",
        run: 1,
        ok: true,
        count: 5,
        actions: {
          total: 5,
          reads: 2,
          writes: 2,
          methods: 2,
          loadAll: 1,
          top: [
            { name: "load", count: 2 },
            { name: "delete", count: 1 },
            { name: "getRange", count: 1 },
            { name: "set values", count: 1 },
          ],
        },
      },
      {
        run: 1,
        ok: true,
        count: 1,
        actions: {
          total: 1,
          reads: 1,
          writes: 0,
          methods: 0,
          loadAll: 0,
          top: [{ name: "load", count: 1 }],
        },
      },
      { run: 1, ok: true, actions: { total: 0 } },
      {
        run: 2,
        ok: false,
        count: 1,
        detail: "InvalidArgument at Worksheet.getRange",
        debug: {
          code: "InvalidArgument",
          message: "The argument is invalid or missing or has an incorrect format.",
          location: "Worksheet.getRange",
          statement: 'var range = sheet.getRange("ZZZZ1");',
          surrounding: [
            "var sheet = context.workbook.worksheets.getActiveWorksheet();",
            'var range = sheet.getRange("ZZZZ1");',
          ],
        },
      },
    ]);
    // Each sync names the add-in's own line that issued it, not the probe's or Office's.
    for (const sync of syncs.filter((event) => event.count))
      expect(sync.site).toMatch(/ExcelProbeScript\.test\.ts:\d+:\d+$/);
    expect(syncs.every((event) => event.end! >= event.start)).toBe(true);

    // The request went out exactly as the add-in made it; only its address is reported.
    expect(page.outside).toEqual([{ url: "https://api.contoso.com/v1/orders?token=abc", init }]);
    expect(of("fetch")).toMatchObject([
      {
        name: "https://api.contoso.com/v1/orders",
        detail: "POST",
        status: 200,
        ok: true,
        bytes: 1234,
      },
    ]);
    expect(of("console")).toMatchObject([
      { level: "info", detail: 'early {"step":1}' },
      { level: "warning", detail: 'Slow sync {"rows":5000}' },
    ]);
    expect(page.logged).toEqual([
      ["log", "early", { step: 1 }],
      ["warn", "Slow sync", { rows: 5000 }],
    ]);
    expect(JSON.stringify(events)).not.toContain("abc123");

    // Disarmed, the page goes quiet again and Office.js is left as it was found.
    hub.disarm("thread");
    await until(() => OfficeExtension.config.extendedErrorLogging === false);
    const sent = page.posts.length;
    page.window.console.log("late");
    await hub.flush(1000);
    expect(page.posts.length).toBeGreaterThan(sent);
    expect(page.posts.slice(sent).every((post) => (post.body.events ?? []).length === 0)).toBe(
      true,
    );
  });

  it("retains the active sheet and local names, and isolates a broken named collection", async () => {
    const hub = await listen();
    let broken = false;
    open({
      server: hub.listeningPort,
      customize: (book) => {
        const sheets = book.worksheets;
        const summary = sheets.items[0];
        sheets.items = Array.from({ length: 100 }, (_, index) => ({
          ...sheets.items[1],
          name: "Empty" + index,
          position: index,
        }));
        summary.position = 100;
        sheets.items.push(summary);
        summary.names = {
          load() {},
          items: [{ name: "LocalRate", type: "Double", value: 11, formula: "=11" }],
        };
        if (broken)
          book.names.load = () => {
            throw new Error("Cannot load a defined name");
          };
      },
    });
    await commandable(hub);
    const first = await hub.command({ name: "workbookSnapshot" });
    expect(first).toMatchObject({
      ok: true,
      value: {
        activeSheet: "Summary",
        truncated: true,
        sheets: expect.arrayContaining([expect.objectContaining({ name: "Summary" })]),
        namedItems: expect.arrayContaining([
          expect.objectContaining({ sheetName: "Summary", scope: "Worksheet", name: "LocalRate" }),
        ]),
      },
    });
    broken = true;
    expect(await hub.command({ name: "workbookSnapshot" })).toMatchObject({
      ok: true,
      value: {
        warnings: expect.arrayContaining(["Defined names could not be loaded."]),
        truncated: true,
        selection: expect.objectContaining({ rowCount: 6 }),
      },
    });
  });

  it("does not touch logged getters and cleans up reused and failed XHR requests", async () => {
    class Xhr extends EventTarget {
      status = 200;
      open() {}
      send(fail = false) {
        if (fail) throw new Error("synchronous");
        this.dispatchEvent(new Event("loadend"));
      }
    }
    const hub = await listen();
    hub.arm("network");
    const page = open({ server: hub.listeningPort, xhr: Xhr, failFetch: true });
    await commandable(hub);
    let reads = 0;
    page.window.console.log({
      get message() {
        reads++;
        return "bad";
      },
      accessToken: "never-send",
    });
    expect(reads).toBe(0);
    expect(() => page.window.fetch("/sync-failure")).toThrow("synchronous fetch failure");
    const xhr = new page.window.XMLHttpRequest();
    for (let i = 0; i < 3; i++) {
      xhr.open("GET", "/test");
      xhr.send();
    }
    xhr.open("GET", "/fail");
    expect(() => xhr.send(true)).toThrow("synchronous");
    await hub.flush(1000);
    expect(hub.activity().pending).toBe(0);
    const events = hub.read("network", 0, 500).events;
    expect(
      events.filter((event) => event.kind === "xhr" && event.name?.endsWith("/test")),
    ).toHaveLength(3);
    expect(JSON.stringify(page.events())).not.toContain("never-send");
    const result = await hub.command({
      name: "eval",
      args: { code: '({accessToken:"never-send",password:"two words"})' },
    });
    expect(result).toMatchObject({
      ok: true,
      value: { value: { accessToken: "[redacted]", password: "[redacted]" } },
    });
    expect(JSON.stringify(result)).not.toContain("never-send");
  });

  it("answers workbook, page and evaluation commands", async () => {
    const hub = await listen();
    const page = open({ server: hub.listeningPort });
    await commandable(hub);
    const audit: string[] = [];
    const workbook = (input: WorkbookRequest) =>
      runWorkbook(
        {
          command: (request) => hub.command(request),
          clients: () => hub.connectedClients(),
          audit: (text) => void audit.push(text),
        },
        input,
      );
    const clientId = page.window.__cinderdeckProbe.clientId;

    expect(await hub.command({ name: "ping" })).toMatchObject({
      ok: true,
      clientId,
      value: { pong: true, version: 2, office: "Excel Mac 16.90", armed: false, pendingSyncs: 0 },
    });
    // Only the fixed set of commands exists, whatever name is asked for.
    for (const name of ["deleteEverything", "constructor", "toString", "__proto__"])
      expect(await hub.command({ name })).toMatchObject({
        ok: false,
        clientId,
        error: { code: "unsupported" },
      });

    const snapshot = await workbook({ action: "snapshot", previewRows: 2, previewColumns: 3 });
    expect(snapshot).toMatchObject({ ok: true, clientId });
    expect(snapshot.snapshot).toEqual({
      workbookName: "Budget.xlsx",
      host: "Excel",
      platform: "Mac",
      version: "16.90",
      excelApiVersion: "1.17",
      calculationMode: "Automatic",
      activeSheet: "Summary",
      sheets: [
        {
          id: "{0001}",
          name: "Summary",
          visibility: "Visible",
          position: 0,
          usedRangeAddress: "Summary!A1:D6",
          rowCount: 6,
          columnCount: 4,
        },
        { id: "{0002}", name: "Empty", visibility: "Hidden", position: 1, usedRangeAddress: null },
      ],
      selection: {
        address: "Summary!A1:C2",
        sheetName: "Summary",
        rowCount: 2,
        columnCount: 3,
        totalRows: 6,
        totalColumns: 4,
        truncated: true,
        values: [
          ["Region", "Units", "Price"],
          ["North", 10, 2.5],
        ],
        formulas: [
          ["Region", "Units", "Price"],
          ["North", "10", "2.5"],
        ],
      },
      tables: [
        {
          id: "1",
          name: "Sales",
          sheetName: "Summary",
          address: "Summary!A1:D6",
          rowCount: 4,
          headerCount: 1,
          columns: ["Region", "Units", "Price", "Total"],
        },
      ],
      namedItems: [
        { name: "TaxRate", type: "Double", scope: "Workbook", formula: "=0.2", value: "0.2" },
        {
          name: "Totals",
          type: "Range",
          scope: "Worksheet",
          formula: "=Summary!$D$2:$D$6",
          value: "Summary!$D$2:$D$6",
          sheetName: "Summary",
        },
      ],
      capturedAt: expect.any(Number),
    });

    const range = async (input: Omit<WorkbookRequest, "action">) =>
      (await workbook({ action: "readRange", ...input })).range;
    expect(
      await range({
        address: "Summary!A2:D3",
        include: ["values", "formulas", "numberFormats", "valueTypes", "text"],
      }),
    ).toEqual({
      address: "Summary!A2:D3",
      sheetName: "Summary",
      rowCount: 2,
      columnCount: 4,
      totalRows: 2,
      totalColumns: 4,
      truncated: false,
      values: [
        ["North", 10, 2.5, 25],
        ["South", 4, 2.5, 10],
      ],
      formulas: [
        ["North", "10", "2.5", "=B2*C2"],
        ["South", "4", "2.5", "=B3*C3"],
      ],
      numberFormats: [
        ["General", "0.00", "0.00", "0.00"],
        ["General", "0.00", "0.00", "0.00"],
      ],
      valueTypes: [
        ["String", "Double", "Double", "Double"],
        ["String", "Double", "Double", "Double"],
      ],
      text: [
        ["North", "10", "2.5", "25"],
        ["South", "4", "2.5", "10"],
      ],
    });
    expect(await range({ address: "A1", sheetName: "Summary" })).toMatchObject({
      address: "Summary!A1",
      values: [["Region"]],
    });
    expect(await range({ name: "Totals" })).toMatchObject({
      address: "Summary!D2:D6",
      values: [[25], [10], [0], [17.5], [52.5]],
    });
    // With no address, the current selection is read; only values unless more is asked.
    const selected = await range({});
    expect(selected).toMatchObject({ address: "Summary!A1:D6", rowCount: 6, values: DATA });
    expect(selected).not.toHaveProperty("formulas");
    // Excel's own error comes back with where it happened.
    expect(await workbook({ action: "readRange", address: "Missing!A1" })).toMatchObject({
      ok: false,
      clientId,
      error: {
        code: "ItemNotFound",
        message:
          "RichApi.Error: The requested resource doesn't exist. (ItemNotFound) at WorksheetCollection.getItem",
      },
    });

    const dom = (await workbook({ action: "domSummary", html: true })).dom!;
    expect(dom).toMatchObject({
      title: "Contoso",
      url: "https://localhost:3000/taskpane.html",
      viewport: { width: 320, height: 900 },
      elementCount: 8,
    });
    // What is on screen, described without field contents.
    expect(dom.elements).toEqual([
      { tag: "h1", text: "Contoso Validation", rect: { x: 16, y: 12, width: 288, height: 32 } },
      {
        tag: "button",
        id: "run",
        classes: "ms-Button",
        text: "Run validation",
        rect: { x: 16, y: 60, width: 120, height: 32 },
      },
      { tag: "input", text: "Customer", rect: { x: 16, y: 100, width: 200, height: 24 } },
      { tag: "input", rect: { x: 16, y: 130, width: 200, height: 24 } },
      { tag: "a", text: "Help", rect: { x: 16, y: 160, width: 40, height: 16 } },
      { tag: "img", text: "Logo", rect: { x: 16, y: 180, width: 32, height: 32 } },
      { tag: "textarea", text: "notes", rect: { x: 16, y: 220, width: 200, height: 60 } },
    ]);
    expect(dom.html).toContain("<h1>Contoso Validation</h1>");
    expect(dom.html).toContain('<a href="javascript:">Help</a>');
    expect(dom.html).toContain('src="data:"');
    expect(dom.html).toContain('<textarea name="notes"></textarea>');
    for (const secret of [
      "Jane Doe",
      "1234",
      "steal",
      "AAAA",
      "secret",
      "private notes",
      "track",
      "abc123",
      "password",
    ])
      expect(dom.html).not.toContain(secret);
    const buttons = (await workbook({ action: "domSummary", selector: "button" })).dom!;
    expect(buttons).toMatchObject({ elementCount: 1, elements: [{ tag: "button", id: "run" }] });
    expect(buttons).not.toHaveProperty("html");
    // An explicit selector also lists what is not on screen.
    expect((await workbook({ action: "domSummary", selector: ".note" })).dom?.elements).toEqual([
      {
        tag: "p",
        classes: "note",
        text: "Signed in with Bearer [redacted] today",
        rect: { x: 0, y: 0, width: 0, height: 0 },
      },
    ]);
    expect(await workbook({ action: "domSummary", selector: "button:has(" })).toMatchObject({
      ok: false,
      error: { code: "invalid_selector" },
    });

    const evaluate = async (code: string, mode?: "expression" | "excel") =>
      (await workbook({ action: "eval", code, ...(mode ? { mode } : {}) })).evalResult;
    expect(await evaluate("1 + 1")).toEqual({
      resultType: "number",
      preview: "2",
      value: 2,
      durationMs: expect.any(Number),
    });
    expect(await evaluate("document.title")).toMatchObject({
      resultType: "string",
      value: "Contoso",
    });
    // Statements work where an expression was expected, as in a console.
    expect(await evaluate("var a = 2; return a * 3;")).toMatchObject({ value: 6 });
    expect(await evaluate("undefined")).toEqual({
      resultType: "undefined",
      preview: "[undefined]",
      durationMs: expect.any(Number),
    });
    expect(
      await evaluate(
        "(function () { var a = { list: [1, 2], when: new Date(0) }; a.self = a; return a; })()",
      ),
    ).toMatchObject({
      resultType: "object",
      value: { list: [1, 2], when: "1970-01-01T00:00:00.000Z", self: "[Circular]" },
    });
    expect(
      await evaluate(
        'var sheet = context.workbook.worksheets.getActiveWorksheet(); sheet.load("name"); await context.sync(); return { name: sheet.name, cells: sheet.getRange("A1:B2").values };',
        "excel",
      ),
    ).toMatchObject({
      resultType: "object",
      value: {
        name: "Summary",
        cells: [
          ["Region", "Units"],
          ["North", 10],
        ],
      },
    });
    // A failure in the evaluated code is a result, with Office's detail when there is any.
    expect(await evaluate('throw new Error("boom")')).toMatchObject({
      resultType: "error",
      isError: true,
      errorMessage: "Error: boom",
    });
    expect((await evaluate("1 +"))?.errorMessage).toMatch(/^SyntaxError: /);
    expect(
      await evaluate(
        'context.workbook.worksheets.getItem("Missing").getRange("A1"); await context.sync();',
        "excel",
      ),
    ).toMatchObject({
      isError: true,
      debugInfo: { code: "ItemNotFound", location: "WorksheetCollection.getItem" },
    });
    // The page refuses credential reads itself, even when asked directly.
    for (const code of ["document.cookie", "localStorage.length", "Office.auth.getAccessToken()"])
      expect(await hub.command({ name: "eval", args: { code } })).toMatchObject({
        ok: false,
        error: { code: "blocked" },
      });
    expect(audit.every((text) => /^workbook \w+ (completed|failed: \w+)$/.test(text))).toBe(true);

    let unblock = () => {};
    const waiting = page.window.Excel.run(
      () =>
        new Promise<void>((resolve) => {
          unblock = resolve;
        }),
    );
    expect(await hub.command({ name: "reload" })).toMatchObject({
      ok: false,
      error: { code: "busy" },
    });
    unblock();
    await waiting;

    // A reload waits for Office.js work in flight, and is acknowledged before it happens.
    let release = () => {};
    const running = page.window.Excel.run((context: any) => {
      context.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return context.sync();
    });
    expect(await hub.command({ name: "reload" })).toMatchObject({
      ok: false,
      error: {
        code: "busy",
        message:
          "1 Office sync is still running. Retry when finished, or pass force to reload anyway.",
      },
    });
    expect(page.location.reloads).toBe(0);
    release();
    await running;
    expect(await workbook({ action: "reload" })).toMatchObject({ ok: true, reloaded: true });
    await until(() => page.location.reloads === 1);
  });

  it("runs commands only when served from this Mac or when its script tag opts in", async () => {
    const visit = async (allow: boolean) => {
      let asked = false;
      const page = open({
        href: "https://addin.contoso.com/taskpane.html?user=jane#/home",
        allow,
        server: ({ path }) => {
          if (path === EXCEL_PROBE_EVENTS_PATH)
            return { armed: false, channel: true, token: "a".repeat(32) };
          if (asked) return new Promise(() => undefined);
          asked = true;
          return {
            armed: false,
            channel: true,
            commands: [{ id: "c1", name: "ping", args: {}, timeoutMs: 1000 }],
          };
        },
      });
      await until(() => page.channel().length === 2);
      return page;
    };
    const remote = await visit(false);
    // The first contact says who the page is, without its query string or any event.
    expect(remote.events()[0]!.body).toMatchObject({
      v: 2,
      dropped: 0,
      events: [],
      client: {
        id: remote.window.__cinderdeckProbe.clientId,
        page: "https://addin.contoso.com/taskpane.html",
        title: "Contoso",
        pendingSyncs: 0,
        pendingRequests: 0,
        visible: true,
        commands: false,
        version: 2,
      },
    });
    expect(remote.events()[0]!.body).not.toHaveProperty("token");
    expect(remote.channel()[0]!.body).toMatchObject({
      token: "a".repeat(32),
      results: [],
      waitMs: 20000,
    });
    expect(remote.channel()[1]!.body.results).toMatchObject([
      { id: "c1", ok: false, error: { code: "commands_disabled" } },
    ]);

    const opted = await visit(true);
    expect(opted.events()[0]!.body.client.commands).toBe(true);
    expect(opted.channel()[1]!.body.results).toMatchObject([
      { id: "c1", ok: true, value: { pong: true, version: 2, armed: false } },
    ]);
  });

  it("starts over as a new client, losing nothing, when its token is no longer recognized", async () => {
    const page = open({
      server: ({ index }) =>
        index === 1
          ? { reset: true }
          : { armed: true, channel: false, token: (index === 0 ? "a" : "b").repeat(32) },
    });
    await until(() => page.posts.length >= 4);
    const [hello, refused, again, next] = page.posts.map((post) => post.body);
    expect(hello).not.toHaveProperty("token");
    expect(hello.events).toEqual([]);
    expect(refused).toMatchObject({ token: "a".repeat(32), client: { id: hello.client.id } });
    expect(refused.events.map((event: { k: string }) => event.k)).toContain("probe");
    // A new identity, no stale token, and the events that were refused.
    expect(again.client.id).not.toBe(hello.client.id);
    expect(again).not.toHaveProperty("token");
    expect(again.events).toEqual(refused.events);
    expect(next).toMatchObject({
      token: "b".repeat(32),
      client: { id: again.client.id },
      events: [],
    });
    expect(page.window.__cinderdeckProbe.clientId).toBe(again.client.id);
  });

  it("keeps a bounded buffer while idle and reports how much it dropped", async () => {
    let arm: (reply: unknown) => void = () => undefined;
    const page = open({
      office: false,
      server: ({ path, index }) =>
        path === EXCEL_PROBE_EVENTS_PATH
          ? { armed: index > 0, channel: true, ...(index ? {} : { token: "a".repeat(32) }) }
          : new Promise((resolve) => {
              arm = resolve;
            }),
    });
    await until(() => page.channel().length === 1);
    for (let index = 0; index < 2100; index++) page.window.console.log(`message ${index}`);
    expect(page.posts).toHaveLength(2);
    arm({ armed: true, channel: true, commands: [] });
    const delivered = () => page.events().flatMap((post) => post.body.events);
    await until(() => delivered().length >= 2000);
    // 2,101 events were observed (the load notice first); the oldest 101 are gone.
    const batches = page.events().slice(1);
    expect(batches.map((post) => [post.body.events.length, post.body.dropped])).toEqual([
      [500, 101],
      [500, 0],
      [500, 0],
      [500, 0],
    ]);
    expect(delivered()).toHaveLength(2000);
    expect(delivered()[0]).toMatchObject({ k: "console", l: "log", x: "message 100" });
    expect(delivered()[1999]).toMatchObject({ x: "message 2099" });
  });

  it("waits for a late evaluation to settle before restarting the command channel", async () => {
    const hub = await listen();
    const page = open({ server: hub.listeningPort });
    await commandable(hub);
    const evalResult = await hub.command({
      name: "eval",
      timeoutMs: 250,
      args: { code: "new Promise(function(resolve){globalThis.settleLater = resolve;})" },
    });
    expect(evalResult).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    expect(await hub.command({ name: "reload" })).toMatchObject({ error: { code: "busy" } });
    const ack = hub.waitForIngest(1000);
    page.window.settleLater(42);
    await ack;
    expect(await hub.command({ name: "ping", timeoutMs: 1000 })).toMatchObject({ ok: true });
  });

  it("reconnects its command channel after Cinderdeck restarts", async () => {
    const first = await listen();
    const page = open({ server: first.listeningPort });
    await commandable(first);
    const port = first.listeningPort;
    first.close();
    const second = await listen(port);
    await commandable(second);
    expect(await second.command({ name: "ping" })).toMatchObject({
      ok: true,
      clientId: page.window.__cinderdeckProbe.clientId,
      value: { pong: true },
    });
  });

  it("does not self-instrument workbookSnapshot or readRange and chunks >400 KB bursts", async () => {
    const hub = await listen();
    const page = open({ server: hub.listeningPort });
    await commandable(hub);
    hub.arm("self-check");
    await hub.flush(1000);
    const before = hub.read("self-check", 0, 500).cursor;

    const snap = await hub.command({
      name: "workbookSnapshot",
      args: { previewRows: 2, previewColumns: 2 },
    });
    expect(snap.ok).toBe(true);
    const range = await hub.command({
      name: "readRange",
      args: { address: "Summary!A1:B2", include: ["values"], previewRows: 2, previewColumns: 2 },
    });
    expect(range.ok).toBe(true);
    await hub.flush(1000);
    const afterEvents = hub.read("self-check", before, 500).events;
    expect(afterEvents.filter((event) => event.kind === "run" || event.kind === "sync")).toEqual(
      [],
    );

    // A single flush must acknowledge the entire multibyte burst, across several posts.
    const bigLine = "漢".repeat(1700);
    for (let i = 0; i < 350; i++) page.window.console.log(`burst-${i}-${bigLine}`);
    expect(await hub.command({ name: "flush", timeoutMs: 4000 })).toMatchObject({
      ok: true,
      value: { flushed: true },
    });
    expect(
      page.events().every((post) => Buffer.byteLength(JSON.stringify(post.body)) <= 512000),
    ).toBe(true);
    const consoleEvents = hub
      .read("self-check", before, 1000)
      .events.filter((e) => e.kind === "console");
    expect(consoleEvents.length).toBeGreaterThanOrEqual(350);
  });
});
