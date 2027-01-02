import { describe, expect, it } from "vite-plus/test";
import { WorkbookModel, type CellValue, type SheetGrid } from "./ExcelAnalysis.ts";

const sheet = (name: string, rows: CellValue[][], values: CellValue[][] = rows): SheetGrid => ({
  name,
  row: 1,
  column: 1,
  formulas: rows,
  values,
});
const kinds = (model: WorkbookModel) =>
  model.issues().issues.map((i) => `${i.kind}@${i.address}x${i.count}`);

describe("workbook analysis", () => {
  it("merges a filled block into one group", () => {
    const model = new WorkbookModel([
      sheet("S", [
        [1, 2, "=A1*2", "=B1*2"],
        [3, 4, "=A2*2", "=B2*2"],
      ]),
    ]);
    expect(model.groups()).toEqual([
      { sheet: "S", address: "C1:D2", formula: "=A1*2", r1c1: "=RC[-2]*2", count: 4 },
    ]);
  });

  it("finds the cell that breaks a pattern and the number typed over a formula", () => {
    const model = new WorkbookModel([
      sheet("S", [
        [1, "=A1*3"],
        [2, "=A2*3"],
        [3, "=A3*4"],
        [4, "=A4*3"],
        [5, 99],
        [6, "=A6*3"],
        ["Total", "=SUM(B1:B6)"],
      ]),
    ]);
    const found = kinds(model);
    expect(found).toContain("inconsistent-formula@B3x1");
    expect(found).toContain("overwritten-formula@B5x1");
    expect(found.filter((item) => item.includes("B7"))).toEqual([]);
    expect(model.issues().issues.find((issue) => issue.address === "B5")?.detail).toContain(
      "=A5*3",
    );
  });

  it("finds numbers typed at the ends of a run and side by side, but not its starting value", () => {
    const column = (cells: CellValue[]) =>
      kinds(
        new WorkbookModel([
          sheet(
            "S",
            cells.map((cell) => ["x", cell]),
          ),
        ]),
      ).filter((item) => item.startsWith("overwritten"));
    const sum = (row: number) => `=D${row}+E${row}`;
    expect(column(["Total", 9, sum(3), sum(4), sum(5)])).toEqual(["overwritten-formula@B2x1"]);
    expect(column(["Total", sum(2), sum(3), sum(4), 9, "=SUM(B2:B5)"])).toEqual([
      "overwritten-formula@B5x1",
    ]);
    expect(column(["Total", sum(2), 8, 9, sum(5)])).toHaveLength(2);
    expect(column(["Revenue", 100, "=B2*1.1", "=B3*1.1", "=B4*1.1"])).toEqual([]);
    expect(column([2024, sum(2), sum(3), sum(4)])).toEqual([]);
    expect(column(["Actual", 1, 2, 3, sum(5), sum(6), sum(7)])).toEqual([]);
  });

  it("reports where an error starts, not every cell it reaches", () => {
    const model = new WorkbookModel([
      sheet("S", [["=1/0"], ["=A1+1"], ["=SUM(A1:A2)"]], [["#DIV/0!"], ["#DIV/0!"], ["#DIV/0!"]]),
    ]);
    const errors = model.issues().issues.filter((issue) => issue.kind === "error");
    expect(errors).toMatchObject([{ address: "A1", count: 1, affected: 2 }]);
  });

  it("charges each error to its own root", () => {
    const bad = "#DIV/0!";
    const model = new WorkbookModel([
      sheet(
        "S",
        [
          ["=1/0", "=A1", "=B1"],
          ["=2/0", 1, 1],
        ],
        [
          [bad, bad, bad],
          [bad, 1, 1],
        ],
      ),
    ]);
    const errors = model.issues().issues.filter((issue) => issue.kind === "error");
    expect(errors.map((e) => [e.address, e.affected])).toEqual([
      ["A1", 2],
      ["A2", 0],
    ]);
  });

  it("reads only what a LET name or an intersection really refers to", () => {
    const names = [{ name: "rate", refersTo: "=S!$A$1" }];
    expect(
      kinds(new WorkbookModel([sheet("S", [["=LET(rate,2,rate*3)"]])], names)).join(),
    ).not.toContain("circular");
    const crossed = new WorkbookModel([
      sheet("S", [
        ["=SUM(A1:A2 A2:B2)", 1],
        [3, 4],
      ]),
    ]);
    expect(kinds(crossed).join()).not.toContain("circular");
  });

  it("finds circular references through a range and another sheet", () => {
    const model = new WorkbookModel([
      sheet("A", [["=SUM(B!A1:A2)"]]),
      sheet("B", [[1], ["=A!A1"]]),
    ]);
    expect(kinds(model)).toContain("circular@A1x2");
    expect(kinds(new WorkbookModel([sheet("A", [["=B1"], ["=A1"]])])).join()).not.toContain(
      "circular",
    );
  });

  it("traces both directions through names and sheets", () => {
    const model = new WorkbookModel(
      [sheet("In", [[0.2, 100]]), sheet("Out", [["=Rate*In!B1"], ["=A1*2"]])],
      [{ name: "Rate", refersTo: "=In!$A$1" }],
    );
    const at = (row: number, column: number) => ({
      row1: row,
      row2: row,
      column1: column,
      column2: column,
    });
    expect(
      model
        .trace("In", at(1, 1), "dependents", { depth: 5, limit: 50 })
        .nodes.map((n) => `${n.sheet}!${n.address}@${n.depth}`),
    ).toEqual(["Out!A1@1", "Out!A2@2"]);
    expect(
      model
        .trace("Out", at(2, 1), "precedents", { depth: 5, limit: 50 })
        .nodes.map((n) => `${n.sheet}!${n.address}@${n.depth}`),
    ).toEqual(["Out!A1@1", "In!A1@2", "In!B1@2"]);
    expect(model.trace("Out", at(2, 1), "precedents", { depth: 5, limit: 1 }).truncated).toBe(true);
    expect(model.trace("Out", at(2, 1), "precedents", { depth: 1, limit: 50 }).deeper).toBe(true);
    expect(model.trace("Out", at(2, 1), "precedents", { depth: 2, limit: 50 }).deeper).toBe(false);
  });

  it("names the number typed into a range that a total reads, and nests what it finds", () => {
    const model = new WorkbookModel([
      sheet("S", [
        [1, "=A1*2"],
        [2, 999],
        [3, "=A3*2"],
        [null, "=SUM(B1:B3)"],
      ]),
    ]);
    const { nodes } = model.trace("S", { row1: 4, row2: 4, column1: 2, column2: 2 }, "precedents", {
      depth: 3,
      limit: 50,
    });
    expect(nodes.map((node) => [node.address, node.depth, node.typed])).toEqual([
      ["B1:B3", 1, "B2 999"],
      ["A1", 2, undefined],
      ["A3", 2, undefined],
    ]);
  });

  it("separates assumptions from settings and flags text in a numeric column", () => {
    const model = new WorkbookModel([
      sheet("S", [
        [1, "=ROUND(A1,3)", "=A1*1.07"],
        [2, "=NOW()", "=SUM(A:A)"],
        ["3", null, null],
        [4, null, null],
      ]),
    ]);
    const found = kinds(model);
    expect(found).toContain("hardcoded-number@C1x1");
    expect(found.join()).not.toContain("hardcoded-number@B1");
    expect(found).toEqual(
      expect.arrayContaining(["volatile@B2x1", "whole-column@C2x1", "number-as-text@A3x1"]),
    );
  });

  it("analyses 100,000 formulas completely, within its edge budget", () => {
    const rows = Array.from({ length: 20_000 }, (_, i): CellValue[] => [
      i,
      `=A${i + 1}*2`,
      `=B${i + 1}+A${i + 1}`,
      `=SUM(A${i + 1}:C${i + 1})`,
      `=D${i + 1}/$A$1`,
      i ? `=F${i}+E${i + 1}` : "=E1",
    ]);
    const model = new WorkbookModel([sheet("Big", rows)]);
    const groups = model.groups();
    const { issues, unchecked } = model.issues();
    expect(groups.length).toBe(6);
    expect(issues).toEqual([]);
    expect(unchecked).toEqual([]);
  });
});
