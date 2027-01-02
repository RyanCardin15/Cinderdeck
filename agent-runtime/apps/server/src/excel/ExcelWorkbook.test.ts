import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type { ProbeClient } from "@t3tools/contracts/excel";
import { WorkbookResult, type WorkbookRequest } from "@t3tools/contracts/excel";
import type { ProbeCommandOutcome, ProbeCommandRequest } from "./ExcelProbe.ts";
import { runWorkbook, type WorkbookDeps } from "./ExcelWorkbook.ts";

const isResult = Schema.is(WorkbookResult);
const CLIENT = "client-0001-page";
const client: ProbeClient = {
  id: CLIENT,
  page: "https://localhost:3000/taskpane.html",
  title: "Contoso",
  office: "Excel Mac 16.90",
  connected: true,
  firstSeen: 1000,
  lastSeen: 2000,
  pendingSyncs: 0,
  pendingRequests: 0,
  loadedAfterMs: null,
  droppedEvents: 0,
  commands: true,
};
// An add-in page that answers every command with the given value, or fails with an error.
function page(answer: { value?: unknown; error?: { code: string; message: string } } = {}) {
  const requests: ProbeCommandRequest[] = [];
  const log: Array<[string, string]> = [];
  const deps: WorkbookDeps = {
    command: async (request): Promise<ProbeCommandOutcome> => {
      requests.push(request);
      return answer.error
        ? { ok: false, clientId: null, error: answer.error, durationMs: 2 }
        : { ok: true, clientId: CLIENT, value: answer.value, durationMs: 2 };
    },
    clients: () => [client],
    audit: (text, level) => log.push([level, text]),
  };
  const run = async (input: WorkbookRequest) => {
    const result = await runWorkbook(deps, input);
    expect(isResult(result)).toBe(true);
    return result;
  };
  return { requests, log, run };
}

describe("live workbook inspection", () => {
  it("refuses a malformed request before anything reaches the page", async () => {
    const { requests, log, run } = page();
    const invalid: WorkbookRequest[] = [
      { action: "snapshot", clientId: "short" },
      { action: "snapshot", clientId: "client 0001 page" },
      { action: "readRange", sheetName: "Q1/Q2" },
      { action: "readRange", sheetName: "Totals[1]" },
      { action: "readRange", sheetName: "s".repeat(32) },
      { action: "readRange", address: "A1", name: "Totals" },
      { action: "readRange", address: "Summary!A1", sheetName: "Other" },
      { action: "readRange", name: "1Total" },
      { action: "readRange", name: "My Name" },
      { action: "readRange", name: "Total!A1" },
      { action: "domSummary", selector: "<script>" },
      { action: "domSummary", selector: "div{color:red}" },
      { action: "domSummary", selector: "a\nb" },
      { action: "eval" },
      { action: "eval", code: "   " },
      ...[
        "",
        "=SUM(A1)",
        "A1,B2",
        "A1;B2",
        "A1 ",
        "A1:B",
        "A:1",
        "AAAA1",
        "A12345678",
        "Sheet1!A1!B2",
        "'Sheet'!",
        'INDIRECT("A1")',
        "[Book2.xlsx]Sheet1!A1",
        "Sheet 1!A1",
      ].map((address): WorkbookRequest => ({ action: "readRange", address })),
    ];
    for (const input of invalid) {
      const result = await run(input);
      expect(result).toMatchObject({
        ok: false,
        clientId: null,
        clients: [client],
        error: { code: "invalid_request" },
      });
      expect(result.error?.message).not.toBe("");
    }
    expect(requests).toEqual([]);
    expect(log).toHaveLength(invalid.length);
    expect(log[0]).toEqual(["error", "workbook snapshot failed: invalid_request"]);

    // Every A1 form Excel accepts for one area goes through unchanged.
    const addresses = [
      "B2",
      "A1:D20",
      "$A$1:$D$20",
      "XFD1048576",
      "A:C",
      "1:5",
      "Sheet1!A:C",
      "'My Sheet'!1:5",
      "'It''s'!A1",
      "Données!B2",
    ];
    for (const address of addresses)
      expect((await run({ action: "readRange", address })).ok).toBe(true);
    expect(requests.map((request) => (request.args as { address: string }).address)).toEqual(
      addresses,
    );
  });

  it("refuses to evaluate code that reads cookies, storage or tokens", async () => {
    const { requests, log, run } = page();
    const leaks = [
      "document.cookie",
      "document . cookie.split(';')",
      'localStorage.getItem("token")',
      "window.sessionStorage.length",
      'indexedDB.open("auth")',
      "Office.auth.getAccessToken()",
      "OfficeRuntime.auth.getAccessTokenAsync(function () {})",
      "Office.context.auth.getAuthContext()",
    ];
    for (const code of leaks)
      expect(await run({ action: "eval", code, mode: "excel" })).toMatchObject({
        ok: false,
        clientId: null,
        error: {
          code: "blocked",
          message:
            "The development evaluator refuses code that reads cookies, web storage or access tokens.",
        },
      });
    expect(requests).toEqual([]);
    // The record of what ran names the action and outcome, never the code.
    expect(new Set(log.map(([, text]) => text))).toEqual(
      new Set(["workbook eval failed: blocked"]),
    );

    const code = "context.workbook.worksheets.getActiveWorksheet().load('name')";
    await run({ action: "eval", code, mode: "excel", timeoutMs: 5000 });
    await run({ action: "eval", code: "document.title" });
    expect(requests).toEqual([
      { name: "eval", args: { code, mode: "excel" }, timeoutMs: 5000 },
      { name: "eval", args: { code: "document.title", mode: "expression" } },
    ]);
    expect(log.slice(-2)).toEqual([
      ["info", "workbook eval completed"],
      ["info", "workbook eval completed"],
    ]);
  });

  it("sends each action as one page command", async () => {
    const { requests, log, run } = page({ value: { reloading: true } });
    await run({ action: "snapshot" });
    await run({
      action: "snapshot",
      clientId: CLIENT,
      previewRows: 5,
      previewColumns: 4,
      timeoutMs: 2000,
    });
    await run({ action: "readRange" });
    await run({
      action: "readRange",
      name: "Sales_2026",
      sheetName: "Q1 Totals",
      include: ["values", "formulas", "values"],
    });
    await run({ action: "domSummary" });
    await run({ action: "domSummary", selector: "  #app .ms-Button  ", html: true });
    await run({ action: "domSummary", selector: "   ", html: false });
    expect((await run({ action: "reload" })).reloaded).toBe(true);
    await run({ action: "reload", force: true });
    expect(requests).toEqual([
      { name: "workbookSnapshot", args: {} },
      {
        name: "workbookSnapshot",
        args: { previewRows: 5, previewColumns: 4 },
        clientId: CLIENT,
        timeoutMs: 2000,
      },
      { name: "readRange", args: { include: ["values"] } },
      {
        name: "readRange",
        args: { name: "Sales_2026", sheetName: "Q1 Totals", include: ["values", "formulas"] },
      },
      { name: "domSummary", args: {} },
      { name: "domSummary", args: { selector: "#app .ms-Button", html: true } },
      { name: "domSummary", args: {} },
      { name: "reload", args: {} },
      { name: "reload", args: { force: true } },
    ]);

    // Listing the connected pages asks the page nothing.
    const quiet = page();
    expect(await quiet.run({ action: "clients" })).toEqual({
      ok: true,
      clientId: null,
      durationMs: expect.any(Number),
      clients: [client],
    });
    expect(quiet.requests).toEqual([]);
    // A page that did not say it is reloading has not been reloaded.
    expect((await page({ value: {} }).run({ action: "reload" })).reloaded).toBe(false);
    expect(log.every(([level, text]) => level === "info" && text.endsWith(" completed"))).toBe(
      true,
    );
  });

  it("rebuilds a workbook snapshot field by field", async () => {
    const answer = {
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
          usedRangeAddress: "Summary!A1:D20",
          rowCount: 20,
          columnCount: 4,
          internal: "dropped",
        },
        {
          name: "Empty",
          visibility: "Hidden",
          position: -3,
          usedRangeAddress: null,
          rowCount: "many",
        },
      ],
      selection: {
        address: "Summary!B2:C3",
        rowCount: 2,
        columnCount: 2,
        values: [
          [1, 2],
          [3, 4],
        ],
      },
      tables: [
        {
          id: "1",
          name: "Sales",
          sheetName: "Summary",
          address: "Summary!A1:D20",
          rowCount: 19,
          headerCount: 1,
          columns: ["Region", "Total", 7],
        },
      ],
      namedItems: [
        { name: "TaxRate", type: "Double", formula: "=0.2", value: "0.2", scope: "Workbook" },
        { name: "ApiKey", value: "Bearer abc123.def" },
      ],
      capturedAt: 1_765_000_000_000,
      extra: "dropped",
    };
    expect(await page({ value: answer }).run({ action: "snapshot" })).toEqual({
      ok: true,
      clientId: CLIENT,
      durationMs: expect.any(Number),
      clients: [client],
      snapshot: {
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
            usedRangeAddress: "Summary!A1:D20",
            rowCount: 20,
            columnCount: 4,
          },
          { name: "Empty", visibility: "Hidden", position: 0, usedRangeAddress: null, rowCount: 0 },
        ],
        selection: {
          address: "Summary!B2:C3",
          rowCount: 2,
          columnCount: 2,
          values: [
            [1, 2],
            [3, 4],
          ],
        },
        tables: [
          {
            id: "1",
            name: "Sales",
            sheetName: "Summary",
            address: "Summary!A1:D20",
            rowCount: 19,
            headerCount: 1,
            columns: ["Region", "Total", ""],
          },
        ],
        namedItems: [
          { name: "TaxRate", type: "Double", formula: "=0.2", value: "0.2", scope: "Workbook" },
          { name: "ApiKey", value: "Bearer [redacted]" },
        ],
        capturedAt: 1_765_000_000_000,
      },
    });

    // An oversized or empty answer is cut down or filled in, never passed through.
    const many = await page({
      value: {
        workbookName: "w".repeat(900),
        sheets: Array.from({ length: 150 }, (_, index) => ({ name: `Sheet${index}` })),
        tables: Array.from({ length: 150 }, () => ({ name: "T", columns: Array(90).fill("c") })),
        namedItems: Array.from({ length: 250 }, (_, index) => ({
          name: "N",
          formula: index ? "=1" : "f".repeat(9000),
        })),
        selection: "A1",
      },
    }).run({ action: "snapshot" });
    expect(many.snapshot).toMatchObject({ workbookName: "w".repeat(500), selection: null });
    expect(many.snapshot?.sheets).toHaveLength(100);
    expect(many.snapshot?.sheets[99]).toEqual({ name: "Sheet99", visibility: "" });
    expect(many.snapshot?.tables).toHaveLength(100);
    expect(many.snapshot?.tables[0]?.columns).toHaveLength(64);
    expect(many.snapshot?.namedItems).toHaveLength(200);
    expect(many.snapshot?.namedItems[0]?.formula).toHaveLength(4000);
    const empty = await page({ value: undefined }).run({ action: "snapshot" });
    expect(empty.snapshot).toMatchObject({
      workbookName: "",
      activeSheet: "",
      sheets: [],
      tables: [],
      namedItems: [],
    });
    expect(empty.snapshot).not.toHaveProperty("selection");
    // A page that reports no capture time gets the time its answer arrived.
    expect(empty.snapshot!.capturedAt).toBeGreaterThan(1_765_000_000_000);
  });

  it("returns range cells as plain values, redacted and bounded", async () => {
    const read = async (value: unknown) =>
      (await page({ value }).run({ action: "readRange", address: "A1:D3" })).range;
    expect(
      await read({
        address: "Summary!A1:D3",
        sheetName: "Summary",
        rowCount: 3,
        columnCount: 4,
        totalRows: 3,
        totalColumns: 4,
        truncated: false,
        values: [
          ["Name", 12.5, true, null],
          [undefined, { nested: 1 }, Number.NaN, Number.POSITIVE_INFINITY],
          ["https://contoso.com/report?sig=secret#top", "Bearer abc123", 0, ""],
        ],
        formulas: [["=SUM(A1:A3)", 5, true, null]],
        numberFormats: [["General", "0.00"]],
        valueTypes: [["String", "Double", "Boolean", "Empty"]],
        text: [["Name", "12.50", "TRUE", ""]],
        comments: [["dropped"]],
      }),
    ).toEqual({
      address: "Summary!A1:D3",
      sheetName: "Summary",
      rowCount: 3,
      columnCount: 4,
      totalRows: 3,
      totalColumns: 4,
      truncated: false,
      values: [
        ["Name", 12.5, true, null],
        [null, null, null, null],
        ["https://contoso.com/report", "Bearer [redacted]", 0, ""],
      ],
      formulas: [["=SUM(A1:A3)", "5", "true", ""]],
      numberFormats: [["General", "0.00"]],
      valueTypes: [["String", "Double", "Boolean", "Empty"]],
      text: [["Name", "12.50", "TRUE", ""]],
    });
    // Only what the page sent is present, and counts are whole and non-negative.
    expect(await read({ address: "A1", rowCount: 1.4, columnCount: -2 })).toEqual({
      address: "A1",
      rowCount: 1,
      columnCount: 0,
    });
    expect(await read("A1")).toBeNull();
    expect(await read(null)).toBeNull();

    // At most 500 rows, 100 columns and 5000 cells come back, and the cut is flagged.
    const tall = await read({
      address: "A1:C600",
      rowCount: 600,
      columnCount: 3,
      values: Array.from({ length: 600 }, (_, row) => [row, "x", true]),
    });
    expect(tall).toMatchObject({ truncated: true, rowCount: 600 });
    expect(tall?.values).toHaveLength(500);
    expect(tall?.values?.[499]).toEqual([499, "x", true]);
    const wide = await read({
      address: "A1:DP60",
      rowCount: 60,
      columnCount: 120,
      truncated: false,
      values: Array.from({ length: 60 }, () => Array(120).fill(1)),
      text: Array.from({ length: 60 }, () => Array(120).fill("1")),
    });
    expect(wide?.truncated).toBe(true);
    expect(wide?.values).toHaveLength(50);
    expect(wide?.values?.every((row) => row.length === 100)).toBe(true);
    expect(wide?.text).toHaveLength(50);
    const long = await read({
      address: "A1",
      rowCount: 1,
      columnCount: 1,
      values: [["v".repeat(5000)]],
    });
    expect(long?.values?.[0]?.[0]).toHaveLength(1000);
    expect(long?.truncated).toBe(true);
  });

  it("summarizes the page without scripts, field values or handlers", async () => {
    const dom = (
      await page({
        value: {
          title: "Contoso",
          url: "https://localhost:3000/taskpane.html?token=abc#state",
          viewport: { width: 320.4, height: 900 },
          elementCount: 2000,
          elements: Array.from({ length: 200 }, (_, index) => ({
            tag: "button",
            id: `run-${index}`,
            classes: "ms-Button primary",
            role: "button",
            text: "Run",
            rect: { x: 1, y: 2.5, width: 80, height: 32 },
            onclick: "track()",
          })),
          html: '<div id="app" onclick="track()"><script>var token = "abc";</script><style>.a{}</style><input type="text" value="4111 1111"><input type="password" name="p"><p data-x="1">Total</p><iframe srcdoc="<b>x</b>"></iframe></div><script>unclosed()',
        },
      }).run({ action: "domSummary", html: true })
    ).dom;
    expect(dom).toMatchObject({
      title: "Contoso",
      url: "https://localhost:3000/taskpane.html",
      viewport: { width: 320, height: 900 },
      elementCount: 2000,
      html: '<div id="app"><input type="text"><p data-x="1">Total</p><iframe></iframe></div>',
    });
    expect(dom?.elements).toHaveLength(150);
    expect(dom?.elements[149]).toEqual({
      tag: "button",
      id: "run-149",
      classes: "ms-Button primary",
      role: "button",
      text: "Run",
      rect: { x: 1, y: 2.5, width: 80, height: 32 },
    });
    // Markup is returned only when the page sent some.
    const bare = (
      await page({ value: { title: "Bare", elements: [{ tag: "main" }] } }).run({
        action: "domSummary",
      })
    ).dom;
    expect(bare).toEqual({ title: "Bare", url: "", elementCount: 0, elements: [{ tag: "main" }] });
  });

  it("returns evaluation results with secrets removed", async () => {
    const result = await page({
      value: {
        resultType: "object",
        preview: "p".repeat(9000),
        value: {
          name: "Summary",
          password: "hunter2",
          accessToken: "secret-value",
          apiKey: "secret-key",
          nested: { access_token: "abc", url: "https://contoso.com/a?sig=1", rows: [1, "two"] },
        },
        durationMs: 12.5,
        isError: true,
        errorMessage: "The argument is invalid or missing.",
        debugInfo: {
          code: "InvalidArgument",
          message: "The argument is invalid or missing.",
          location: "Worksheet.getRange",
          statement: 'var range = sheet.getRange("ZZZZ1");',
          surrounding: ["var sheet = context.workbook.worksheets.getActiveWorksheet();", 5, ""],
          stack: "dropped",
        },
      },
    }).run({ action: "eval", code: "sheet.getRange('ZZZZ1')", mode: "excel" });
    expect(result.evalResult).toEqual({
      resultType: "object",
      preview: expect.stringContaining('"accessToken":"[redacted]"'),
      value: {
        name: "Summary",
        password: "[redacted]",
        accessToken: "[redacted]",
        apiKey: "[redacted]",
        nested: { access_token: "[redacted]", url: "https://contoso.com/a", rows: [1, "two"] },
      },
      durationMs: 12.5,
      isError: true,
      errorMessage: "The argument is invalid or missing.",
      debugInfo: {
        code: "InvalidArgument",
        message: "The argument is invalid or missing.",
        location: "Worksheet.getRange",
        statement: 'var range = sheet.getRange("ZZZZ1");',
        surrounding: ["var sheet = context.workbook.worksheets.getActiveWorksheet();"],
      },
    });
    expect(
      (
        await page({ value: { durationMs: -4, isError: "yes", debugInfo: {} } }).run({
          action: "eval",
          code: "1",
        })
      ).evalResult,
    ).toEqual({ resultType: "unknown", preview: "", durationMs: 0 });
  });

  it("reports page failures, unreadable answers and oversized results", async () => {
    const missing = page({
      error: { code: "no_client", message: "No add-in page is connected." },
    });
    expect(await missing.run({ action: "snapshot" })).toEqual({
      ok: false,
      clientId: null,
      durationMs: expect.any(Number),
      clients: [client],
      error: { code: "no_client", message: "No add-in page is connected." },
    });
    expect(missing.log).toEqual([["error", "workbook snapshot failed: no_client"]]);
    // What a page says went wrong is untrusted text too.
    const leaky = page({
      error: { code: "", message: "GET https://contoso.com/api?key=abc failed: Bearer abc123" },
    });
    expect((await leaky.run({ action: "readRange" })).error).toEqual({
      code: "failed",
      message: "GET https://contoso.com/api failed: Bearer [redacted]",
    });

    const huge = page({ value: { value: Array.from({ length: 1000 }, () => "x".repeat(300)) } });
    expect(await huge.run({ action: "eval", code: "rows" })).toMatchObject({
      ok: false,
      clientId: CLIENT,
      error: {
        code: "too_large",
        message: "The result exceeded the size limit. Narrow the range, selector or expression.",
      },
    });
    expect(huge.log).toEqual([["error", "workbook eval failed: too_large"]]);
    const hostile = page({
      value: {
        get workbookName() {
          throw new Error("trap");
        },
      },
    });
    const unreadable = await hostile.run({ action: "snapshot" });
    expect(unreadable).toMatchObject({
      ok: false,
      clientId: CLIENT,
      error: { code: "invalid_response" },
    });
    expect(unreadable).not.toHaveProperty("snapshot");
  });
});
