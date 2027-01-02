import { describe, expect, it } from "vite-plus/test";
import {
  columnLetters,
  columnNumber,
  formulaR1C1,
  quoteSheet,
  tokenizeFormula,
} from "./ExcelFormula.ts";

const shape = (formula: string) =>
  tokenizeFormula(formula)
    .filter((token) => token.type !== "space")
    .map((token) => `${token.type}:${token.text}`);
const r1c1 = (formula: string, row: number, column: number) =>
  formulaR1C1(tokenizeFormula(formula), row, column);

describe("formula lexer", () => {
  it("converts columns both ways across the letter boundaries", () => {
    for (const [letters, number] of [
      ["A", 1],
      ["Z", 26],
      ["AA", 27],
      ["ZZ", 702],
      ["AAA", 703],
      ["XFD", 16384],
    ] as const) {
      expect(columnNumber(letters)).toBe(number);
      expect(columnLetters(number)).toBe(letters);
    }
  });

  it("tells references from functions, names and text that look like them", () => {
    expect(shape('=LOG10(A1)+TAX_2024*XFE1&"B2"')).toEqual([
      "function:LOG10",
      "open:(",
      "reference:A1",
      "close:)",
      "operator:+",
      "name:TAX_2024",
      "operator:*",
      "name:XFE1",
      "operator:&",
      'string:"B2"',
    ]);
    expect(shape("=IF(TRUE,1.5E-3,#N/A)")).toEqual([
      "function:IF",
      "open:(",
      "boolean:TRUE",
      "separator:,",
      "number:1.5E-3",
      "separator:,",
      "error:#N/A",
      "close:)",
    ]);
  });

  it("reads quoted, 3D, external, whole-column and spill references", () => {
    const references = (formula: string) =>
      tokenizeFormula(formula).flatMap((token) =>
        token.type === "reference" ? [token.reference] : [],
      );
    expect(references("='It''s odd'!$B$2")[0]).toMatchObject({
      sheet: "It's odd",
      row1: 2,
      column1: 2,
      rowAbsolute1: true,
    });
    expect(references("=SUM(Jan:Dec!A1)")[0]).toMatchObject({ sheet: "Jan", sheetEnd: "Dec" });
    expect(references("='C:\\x\\[Book 1.xlsx]Data'!A1")[0]).toMatchObject({ sheet: "Data" });
    expect(references("=[Book.xlsx]Data!A1")[0]?.book).toBe("[Book.xlsx]");
    expect(references("=SUM(A:$C)")[0]).toMatchObject({
      kind: "columns",
      column2: 3,
      row2: 1048576,
    });
    expect(references("=SUM(3:5)")[0]).toMatchObject({ kind: "rows", row1: 3, row2: 5 });
    expect(references("=D2#")[0]).toMatchObject({ spill: true });
  });

  it("keeps a structured reference whole, with escaped brackets", () => {
    expect(shape("=SUM(Sales[[#This Row],[Net '[USD']]])*[@Qty]")).toEqual([
      "function:SUM",
      "open:(",
      "table:Sales[[#This Row],[Net '[USD']]]",
      "close:)",
      "operator:*",
      "table:[@Qty]",
    ]);
  });

  it("gives filled cells one R1C1 form, whatever their spacing", () => {
    expect(r1c1("=B2+$D$1", 2, 4)).toBe("=RC[-2]+R1C4");
    expect(r1c1("=B9 + $D$1", 9, 4)).toBe(r1c1("=B2+$D$1", 2, 4));
    expect(r1c1("=A1:C3 B2:D4", 1, 1)).toContain(" ");
  });

  it("quotes only the sheet names that need it", () => {
    expect(quoteSheet("Data")).toBe("Data");
    expect(quoteSheet("It's odd")).toBe("'It''s odd'");
    expect(quoteSheet("AB12")).toBe("'AB12'");
  });
});
