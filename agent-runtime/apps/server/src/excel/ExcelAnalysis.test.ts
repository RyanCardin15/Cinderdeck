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
  });

  it("reports where an error starts, not every cell it reaches", () => {
    const model = new WorkbookModel([
      sheet("S", [["=1/0"], ["=A1+1"], ["=SUM(A1:A2)"]], [["#DIV/0!"], ["#DIV/0!"], ["#DIV/0!"]]),
    ]);
    const errors = model.issues().issues.filter((issue) => issue.kind === "error");
    expect(errors).toMatchObject([{ address: "A1", count: 1, affected: 2 }]);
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
