/* oxlint-disable effecttsgo/node-builtin-import -- the change journal is files in a temporary folder */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ExcelEditOp, ExcelLiveStatus } from "@t3tools/contracts/excel";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { locate } from "./ExcelBook.ts";
import { cellContent, sameContent, showCell, wireValue } from "./ExcelGrid.ts";
import { LiveWorkbooks } from "./ExcelLive.ts";
import { externalDebugFailure } from "./ExternalDebugCDP.ts";
import { fakeExcel } from "./ExcelLive.testkit.ts";

const MODEL = {
  Inputs: [
    ["Price", 10],
    ["Units", 3],
  ],
  Model: [
    ["Revenue", "=Inputs!B1*Inputs!B2"],
    ["Twice", "=B1*2"],
    ["Total", "=SUM(B1:B2)"],
  ],
};
const folders: string[] = [];
const start = (directory: string | null = null) => {
  const excel = fakeExcel(MODEL);
  return { excel, live: new LiveWorkbooks(excel.call, directory) };
};
const apply = (live: LiveWorkbooks, ops: ReadonlyArray<ExcelEditOp>, actor = "a") =>
  live.edit(actor, null, { action: "apply", ops });
const idOf = (reply: string) => /x[0-9a-f]{8}/.exec(reply)![0];

afterEach(async () => {
  for (const folder of folders.splice(0)) await NodeFSP.rm(folder, { recursive: true });
});

describe("LiveWorkbooks", () => {
  it("reports what Excel calculated, and puts everything back on revert", async () => {
    const { excel, live } = start();
    const before = excel.cells("Model");
    await live.cells("a", { action: "read", ranges: ["Model"] });
    const reply = await apply(live, [
      { op: "set", range: "Model!B2", rows: [["=B1*3"]] },
      { op: "addSheet", sheet: "Notes" },
      { op: "set", range: "Notes!A1", rows: [["Checked", true, 4.5]] },
      { op: "name", name: "Price", refersTo: "Inputs!$B$1" },
    ]);
    expect(reply).toContain("Model!B2 = 90");
    expect(excel.cells("Notes")).toEqual({ "1,1": "Checked", "1,2": true, "1,3": 4.5 });

    await live.edit("a", null, { action: "revert", change: idOf(reply) });
    expect(excel.cells("Model")).toEqual(before);
    expect(excel.sheets()).toEqual(["Inputs", "Model"]);
  });

  it("does not overwrite cells the agent has not seen, or that changed since", async () => {
    const { excel, live } = start();
    const edit: ExcelEditOp[] = [{ op: "set", range: "Inputs!B1", rows: [[12]] }];
    await expect(apply(live, edit)).rejects.toThrow(/have not read.*10/);
    expect(excel.cells("Inputs")["1,2"]).toBe(10);
    // The refusal showed the cell, but the user edits it before the next try.
    excel.type("Inputs", 1, 2, 11);
    await expect(apply(live, edit)).rejects.toThrow(/B1 11/);
    await apply(live, edit);
    expect(excel.cells("Inputs")["1,2"]).toBe(12);
    excel.type("Inputs", 1, 2, 13);
    await expect(apply(live, edit)).rejects.toThrow(/changed since you read it: B1 was 12, now 13/);
    // What one thread has read says nothing about another.
    await expect(
      apply(live, [{ op: "set", range: "Inputs!B2", rows: [[1]] }], "b"),
    ).rejects.toThrow(/have not read/);
  });

  it("takes back the whole edit when Excel silently drops a formula", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs", "Model"] });
    const before = [excel.cells("Inputs"), excel.cells("Model")];
    await expect(
      apply(live, [
        { op: "set", range: "Inputs!B1", rows: [[99]] },
        { op: "set", range: "Model!B1", rows: [["=REFUSED(1)"], [7]] },
      ]),
    ).rejects.toThrow(/Nothing was changed/);
    expect([excel.cells("Inputs"), excel.cells("Model")]).toEqual(before);
  });

  it("does not claim a clean rollback when Excel stops answering", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    let writes = 0;
    excel.failWhen((method) => method === "Excel.write" && ++writes > 1);
    await expect(
      apply(live, [
        { op: "set", range: "Inputs!B1", rows: [[99]] },
        { op: "set", range: "Inputs!B2", rows: [[98]] },
      ]),
    ).rejects.toThrow(/could NOT be taken back.*recorded as x/is);
  });

  it("keeps text as text where Excel would turn it into a date or number", async () => {
    const { excel, live } = start();
    await apply(live, [{ op: "set", range: "Inputs!D1", rows: [["May 5", "007", "Q1 2026"]] }]);
    expect(excel.cells("Inputs")).toMatchObject({ "1,4": "May 5", "1,5": "007", "1,6": "Q1 2026" });
  });

  it("leaves a cell alone on revert when the user has changed it since", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const id = idOf(await apply(live, [{ op: "set", range: "Inputs!B1", rows: [[20], [21]] }]));
    excel.type("Inputs", 1, 2, 500);
    const reply = await live.edit("a", null, { action: "revert", change: id });
    expect(reply).toMatch(/Not reverted.*B1/);
    expect(excel.cells("Inputs")).toMatchObject({ "1,2": 500, "2,2": 3 });
  });

  it("lets an edit that was refused once go through, after an insert in the same edit", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const ops: ExcelEditOp[] = [
      { op: "insert", range: "Inputs!2:2" },
      // Known from the read, though the insert moved it from B2.
      { op: "set", range: "Inputs!B3", rows: [[4]] },
      { op: "set", range: "Model!B3", rows: [["=B1"]] },
    ];
    const before = excel.cells("Inputs");
    await expect(apply(live, ops)).rejects.toThrow(/have not read: B3 =SUM/);
    expect(excel.cells("Inputs")).toEqual(before);
    await expect(apply(live, ops)).resolves.toContain("Applied");
    expect(excel.cells("Inputs")).toMatchObject({ "1,2": 10, "3,2": 4 });
  });

  it("keeps what a failed rollback left behind, so that it can still be taken back", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const before = excel.cells("Inputs");
    let writes = 0;
    excel.failWhen((method) => method === "Excel.write" && ++writes > 1);
    const failure = await apply(live, [
      { op: "set", range: "Inputs!B1", rows: [[99]] },
      { op: "set", range: "Inputs!B2", rows: [[98]] },
    ]).catch((error: Error) => error.message);
    expect(excel.cells("Inputs")["1,2"]).toBe(99);
    const id = idOf(String(failure));
    // Excel is still not answering: nothing is claimed, and the change can be tried again.
    await expect(live.request("a", { action: "revert", id })).rejects.toThrow(/was not reverted/);
    excel.failWhen(null);
    await live.request("a", { action: "revert", id });
    expect(excel.cells("Inputs")).toEqual(before);
  });

  it("takes back a deletion that Excel carried out without answering", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const before = excel.cells("Inputs");
    excel.lateWhen((method) => method === "Excel.shift");
    const edit = apply(live, [{ op: "delete", range: "Inputs!1:1" }]);
    const id = idOf(String(await edit.catch((error: Error) => error.message)));
    excel.lateWhen(null);
    await live.request("a", { action: "revert", id });
    expect(excel.cells("Inputs")).toEqual(before);
  });

  it("deletes rows that many formulas read, and restores all of them", async () => {
    const row = Array.from({ length: 20 }, (_, c) => String.fromCharCode(65 + c));
    const excel = fakeExcel({
      Data: [
        row.map(() => 1),
        row.map(() => 2),
        row.map((column) => `=SUM(${column}1:${column}2)`),
      ],
    });
    const live = new LiveWorkbooks(excel.call, null);
    await live.cells("a", { action: "read", ranges: ["Data"] });
    const before = excel.cells("Data");
    const id = idOf(await apply(live, [{ op: "delete", range: "Data!1:1" }]));
    expect(excel.cells("Data")["2,1"]).toBe("=SUM(A1:A1)");
    await live.request("a", { action: "revert", id });
    expect(excel.cells("Data")).toEqual(before);
  });

  it("does not put deleted rows back into a workbook that still has them", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const before = excel.cells("Inputs");
    const id = idOf(await apply(live, [{ op: "delete", range: "Inputs!1:1" }]));
    excel.reopen("Inputs", before);
    await live.request("a", { action: "revert", id });
    expect(excel.cells("Inputs")).toEqual(before);
  });

  it("refuses to revert a block the user has since pushed down", async () => {
    const excel = fakeExcel({ Data: [["Plan"], ...[1, 2, 3, 4].map((value) => [value])] });
    const live = new LiveWorkbooks(excel.call, null);
    await live.cells("a", { action: "read", ranges: ["Data"] });
    const before = excel.cells("Data");
    const id = idOf(await apply(live, [{ op: "fill", range: "Data!A2:A5", value: 7 }]));
    await excel.rows("Data", "insert", "A3:A3");
    const moved = excel.cells("Data");
    await expect(live.request("a", { action: "revert", id })).rejects.toThrow(
      /inserted or deleted/,
    );
    expect(excel.cells("Data")).toEqual(moved);
    await excel.rows("Data", "delete", "A3:A3");
    await live.request("a", { action: "revert", id });
    expect(excel.cells("Data")).toEqual(before);
  });

  it("writes a change of case inside text, and a number exactly four years of days away", async () => {
    const excel = fakeExcel({ Data: [['=IF(B1,"Pass")', 2000]] });
    const live = new LiveWorkbooks(excel.call, null);
    await live.cells("a", { action: "read", ranges: ["Data"] });
    await apply(live, [{ op: "set", range: "Data!A1", rows: [['=IF(B1,"PASS")', 3462]] }]);
    expect(excel.cells("Data")).toEqual({ "1,1": '=IF(B1,"PASS")', "1,2": 3462 });
  });

  it("says when a rollback leaves formatting behind", async () => {
    const { live } = start();
    await expect(
      apply(live, [
        { op: "format", range: "Inputs!A1:E9", bold: true },
        { op: "set", range: "Inputs!F1", rows: [["=REFUSED(1)"]] },
      ]),
    ).rejects.toThrow(/could NOT be taken back: the earlier bold of Inputs!A1:E9/);
  });

  it("reads cells in smaller blocks when they hold too much text for one reply", async () => {
    const excel = fakeExcel({
      Notes: [
        ["one", 1],
        ["two", 2],
        ["three", 3],
      ],
    });
    const live = new LiveWorkbooks(async (method, params) => {
      if (method === "Excel.read" && Number(params?.rows) * Number(params?.columns) > 1)
        throw externalDebugFailure("too_large");
      return excel.call(method, params);
    }, null);
    const text = await live.cells("a", { action: "read", ranges: ["Notes"] });
    expect(text).toMatch(/1\tone\t1\n2\ttwo\t2\n3\tthree\t3/);
  });

  it("reports results as they are once every op has run", async () => {
    const { live } = start();
    const reply = await apply(live, [
      { op: "set", range: "Inputs!D1", rows: [["=D2*2"]] },
      { op: "set", range: "Inputs!D2", rows: [[21]] },
      { op: "insert", range: "Inputs!1:1" },
    ]);
    expect(reply).toContain("Inputs!D2 = 42");
    expect(reply).not.toContain("Inputs!D1 =");
  });

  it("does not read the trial values of a what-if", async () => {
    const { live } = start();
    const trial = live.edit("a", null, {
      action: "whatIf",
      inputs: ["Inputs!B1"],
      cases: [[1000], [2000]],
      outputs: ["Model!B1"],
    });
    const read = await live.cells("b", { action: "read", ranges: ["Inputs!B1"] });
    await trial;
    expect(read).toMatch(/^1\t10$/m);
  });

  it("warns when an edit breaks formulas elsewhere", async () => {
    const { live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const reply = await apply(live, [{ op: "set", range: "Inputs!B1", rows: [["n/a"]] }]);
    expect(reply).toMatch(/3 cells now show an error/);
  });

  it("changes nothing on a dry run, and restores the inputs of a what-if", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const before = excel.cells("Inputs");
    await live.edit("a", null, {
      action: "apply",
      dryRun: true,
      ops: [{ op: "set", range: "Inputs!B1", rows: [[1]] }],
    });
    expect(excel.cells("Inputs")).toEqual(before);
    const table = await live.edit("a", null, {
      action: "whatIf",
      inputs: ["Inputs!B1"],
      cases: [[20], [30]],
      outputs: ["Model!B3"],
    });
    expect(table.split("\n").slice(1, 4)).toEqual(["10\t90\tas it is now", "20\t180", "30\t270"]);
    expect(excel.cells("Inputs")).toEqual(before);
  });

  it("keeps a later value that equals an intermediate one of the change being reverted", async () => {
    const excel = fakeExcel({ Data: [["Plan"], [1], [5]] });
    const live = new LiveWorkbooks(excel.call, null);
    await live.cells("a", { action: "read", ranges: ["Data"] });
    const id = idOf(
      await apply(live, [
        { op: "set", range: "Data!A2", rows: [[2], [6]] },
        { op: "insert", range: "Data!1:1" },
        { op: "set", range: "Data!A3", rows: [[3], [7]] },
      ]),
    );
    excel.type("Data", 3, 1, 2);
    const { change } = await live.request("a", { action: "revert", id });
    expect(change!.notes.join()).toMatch(/Not reverted: Data!A2 changed since/);
    expect(excel.cells("Data")).toEqual({ "1,1": "Plan", "2,1": 2, "3,1": 5 });
  });

  it("does not take a cell the edit skipped for one the agent has seen", async () => {
    const { live } = start();
    await apply(live, [{ op: "set", range: "Inputs!C1", rows: [[1, null, 2]] }]);
    await live.cells("a", { action: "read", ranges: ["Model"], detail: "none" });
    for (const [range, text] of [
      ["Inputs!B1", /have not read: B1 10/],
      ["Model!A1", /have not read: A1 Revenue/],
    ] as const)
      await expect(apply(live, [{ op: "set", range, rows: [[1]] }])).rejects.toThrow(text);
    const filled = start();
    filled.excel.type("Inputs", 1, 4, "hers");
    await apply(filled.live, [{ op: "set", range: "Inputs!C1", rows: [[1, null, 2]] }]);
    await expect(
      apply(filled.live, [{ op: "set", range: "Inputs!D1", rows: [[1]] }]),
    ).rejects.toThrow(/have not read: D1 hers/);
  });

  it("notices a refused formula where Excel keeps the one that was there", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Model"] });
    const before = excel.cells("Model");
    await expect(
      apply(live, [
        { op: "set", range: "Model!D1", rows: [[1]] },
        { op: "set", range: "Model!B2", rows: [["=REFUSED(1)"]] },
      ]),
    ).rejects.toThrow(/refused the formula.*Nothing was changed/);
    expect(excel.cells("Model")).toEqual(before);
  });

  it("leaves a name and a format alone on revert when they were changed since", async () => {
    const { excel, live } = start();
    const first = idOf(
      await apply(live, [
        { op: "format", range: "Inputs!B1", numberFormat: "0%" },
        { op: "format", range: "Inputs!B2", numberFormat: "0%" },
        { op: "name", name: "Rate", refersTo: "Inputs!$B$1" },
      ]),
    );
    await apply(live, [
      { op: "format", range: "Inputs!B1", numberFormat: "0.00" },
      { op: "name", name: "Rate", refersTo: "Inputs!$B$2" },
    ]);
    const { change } = await live.request("a", { action: "revert", id: first });
    expect(change!.notes.join()).toMatch(/name Rate changed since.*numberFormat of Inputs!B1/);
    expect(excel.formats("Inputs")).toEqual({ "1,2": "0.00" });
    expect(excel.names()).toEqual({ Rate: "=Inputs!$B$2" });
  });

  it("restores names that a deletion shortened, and the number formats it took", async () => {
    const excel = fakeExcel({ Data: [[1], [2], [3]] });
    const live = new LiveWorkbooks(excel.call, null);
    await apply(live, [
      { op: "name", name: "Band", refersTo: "Data!$A$1:$A$3" },
      { op: "format", range: "Data!A3", numberFormat: "0%" },
    ]);
    await live.cells("a", { action: "read", ranges: ["Data"] });
    const id = idOf(await apply(live, [{ op: "delete", range: "Data!3:3" }]));
    expect(excel.names()).toEqual({ Band: "=Data!$A$1:$A$2" });
    await live.request("a", { action: "revert", id });
    expect(excel.names()).toEqual({ Band: "=Data!$A$1:$A$3" });
    expect(excel.formats("Data")).toEqual({ "3,1": "0%" });
  });

  it("does not write into a spilled result, but replaces the formula with all of it", async () => {
    const excel = fakeExcel({ Data: [["=SPILL(3)"]] });
    const live = new LiveWorkbooks(excel.call, null);
    await live.cells("a", { action: "read", ranges: ["Data!A1:A3"] });
    await expect(apply(live, [{ op: "set", range: "Data!A2", rows: [[9]] }])).rejects.toThrow(
      /Data!A2 shows a result that spills/,
    );
    const id = idOf(await apply(live, [{ op: "set", range: "Data!A1", rows: [[7], [8], [9]] }]));
    await live.request("a", { action: "revert", id });
    expect(excel.cells("Data")).toEqual({ "1,1": "=SPILL(3)" });
  });

  it("takes back the number format Excel adds to a date, also after a what-if", async () => {
    const { excel, live } = start();
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const ops: ExcelEditOp[] = [
      { op: "set", range: "Inputs!B1", rows: [["2026-05-05"], ["=DATE(2026,1,1)"]] },
    ];
    const id = idOf(await apply(live, ops));
    expect(excel.formats("Inputs")).toEqual({ "1,2": "m/d/yy", "2,2": "m/d/yy" });
    await live.request("a", { action: "revert", id });
    expect(excel.formats("Inputs")).toEqual({});
    await live.edit("a", null, {
      action: "whatIf",
      inputs: ["Inputs!B1"],
      cases: [["2026-05-05"]],
      outputs: ["Model!B1"],
    });
    expect(excel.formats("Inputs")).toEqual({});
  });

  it("says which what-if cases Excel refused, instead of repeating the last result", async () => {
    const { live } = start();
    const table = await live.edit("a", null, {
      action: "whatIf",
      inputs: ["Inputs!B1"],
      cases: [["=2*4"], ["=REFUSED(1)"]],
      outputs: ["Model!B1"],
    });
    expect(table.split("\n").slice(2, 4)).toEqual([
      "=2*4\t24",
      "=REFUSED(1)\tnot tried: Excel refused =REFUSED(1)",
    ]);
  });

  it("tells apart addresses and contents that only look alike", () => {
    const sheets = ["Probe", "Probe!A1"].map((name) => ({
      name,
      used: "A1:B2",
      visible: true,
      protected: false,
    }));
    expect(locate("Probe!A1", sheets, []).sheet.name).toBe("Probe");
    expect(locate("'Probe!A1'", sheets, []).sheet.name).toBe("Probe!A1");
    expect(locate("Probe!A1!B2", sheets, [])).toMatchObject({
      sheet: { name: "Probe!A1" },
      box: { row1: 2, column1: 2 },
    });
    expect(sameContent(1_000_000_000_000, 1_000_000_000_001)).toBe(false);
    expect(sameContent(0.1 + 0.2, 0.3)).toBe(true);
    expect(sameContent("#N/A", "'#N/A")).toBe(false);
    expect(wireValue(cellContent("'#N/A", "#N/A"))).toBe("'#N/A");
    // Neither has a formula to report: a spilled number, and text too long to be one.
    expect(cellContent("", 5)).toBe(null);
    expect(cellContent("", "y".repeat(9_000))).toHaveLength(9_000);
    expect([1, 59, 60, 61].map((serial) => showCell(serial, "1/1/00"))).toEqual([
      "1900-01-01",
      "1900-02-28",
      "1900-02-29",
      "1900-03-01",
    ]);
  });

  it("stops agents from editing while the user has paused them", async () => {
    const { live } = start();
    await live.request("a", { action: "pause", paused: true });
    const edit: ExcelEditOp[] = [{ op: "set", range: "Inputs!D9", rows: [[1]] }];
    await expect(apply(live, edit)).rejects.toThrow(/paused/);
    await live.request("a", { action: "pause", paused: false });
    await expect(apply(live, edit)).resolves.toContain("Applied");
  });

  it("can revert after a restart, and only for the thread that made the change", async () => {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "excel-changes-"));
    folders.push(folder);
    const { excel, live } = start(folder);
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const id = idOf(await apply(live, [{ op: "set", range: "Inputs!B1", rows: [[42]] }]));
    const [file] = await NodeFSP.readdir(folder);
    expect((await NodeFSP.stat(NodePath.join(folder, file!))).mode & 0o777).toBe(0o600);

    const restarted = new LiveWorkbooks(excel.call, folder);
    await expect(restarted.request("b", { action: "revert", id })).rejects.toThrow(/no change/);
    await restarted.request("a", { action: "revert", id });
    expect(excel.cells("Inputs")["1,2"]).toBe(10);
  });

  it("can take back an edit that was running when the server stopped", async () => {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "excel-changes-"));
    folders.push(folder);
    const { excel, live } = start(folder);
    await live.cells("a", { action: "read", ranges: ["Inputs"] });
    const before = excel.cells("Inputs");
    // The second write never returns, and neither does the server it was made by.
    let writes = 0;
    let stopped = () => {};
    const stop = new Promise<void>((resolve) => (stopped = resolve));
    const dying = new LiveWorkbooks(async (method, params) => {
      if (method === "Excel.write" && ++writes > 1) {
        stopped();
        return new Promise(() => {});
      }
      return excel.call(method, params);
    }, folder);
    await dying.cells("a", { action: "read", ranges: ["Inputs"] });
    void apply(dying, [
      { op: "insert", range: "Inputs!1:1" },
      { op: "set", range: "Inputs!B2", rows: [[99]] },
      { op: "set", range: "Inputs!B3", rows: [[98]] },
    ]);
    await stop;
    expect(excel.cells("Inputs")["2,2"]).toBe(99);

    const restarted = new LiveWorkbooks(excel.call, folder);
    const changes = await restarted.analyze("a", { action: "changes" });
    expect(changes).toContain("Unfinished");
    await restarted.request("a", { action: "revert", id: idOf(changes) });
    expect(excel.cells("Inputs")).toEqual(before);
    expect((await NodeFSP.readdir(folder)).filter((file) => file.endsWith(".part"))).toEqual([]);
  });

  it("is still paused after a restart", async () => {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "excel-changes-"));
    folders.push(folder);
    const { excel, live } = start(folder);
    await live.request("a", { action: "pause", paused: true });
    await expect(
      apply(new LiveWorkbooks(excel.call, folder), [
        { op: "set", range: "Inputs!D9", rows: [[1]] },
      ]),
    ).rejects.toThrow(/paused/);
  });

  it("tells a subscriber about changes, and asks Excel nothing once nobody listens", async () => {
    const { excel, live } = start();
    const seen: ExcelLiveStatus[] = [];
    let arrived = () => {};
    const first = new Promise<void>((resolve) => (arrived = resolve));
    const stop = live.subscribe("a", (status) => {
      seen.push(status);
      if (status.books.length) arrived();
    });
    await first;
    await apply(live, [{ op: "set", range: "Inputs!D1", rows: [[1]] }]);
    expect(seen.at(-1)!.changes).toMatchObject([{ state: "applied", book: "Model.xlsx" }]);
    stop();
    const asked = excel.calls.length;
    await live.request("a", { action: "pause", paused: false });
    expect(excel.calls.length).toBe(asked);
    live.close();
  });
});
