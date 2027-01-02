// Typed access to the workbooks open in Excel for Mac, over the helper's Apple Event bridge.
// Every call names its workbook and sheet; the bridge refuses one that is not open, because
// Excel itself would quietly use the active sheet instead.
import type { ExcelLiveBook, ExcelLiveSheet } from "@t3tools/contracts/excel";
import type { CellValue, NamedRange } from "./ExcelAnalysis.ts";
import {
  boxAddress,
  boxCells,
  boxOf,
  cellContent,
  overlap,
  parsePlace,
  WHOLE_SHEET,
  type Box,
  type CellGrid,
} from "./ExcelGrid.ts";
import { columnLetters, MAX_COLUMNS, MAX_ROWS } from "./ExcelFormula.ts";
import { array, externalDebugFailure, record, string } from "./ExternalDebugCDP.ts";

export type ExcelCall = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

// The bridge's own limit for one block.
const BLOCK_CELLS = 60_000;
const WRITE_BYTES = 4_000_000;
const tooLarge = (cause: unknown) =>
  cause instanceof Error && "reason" in cause && cause.reason === "too_large";

const scalar = (value: unknown): CellValue =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : null;
const flag = (value: unknown) => (typeof value === "boolean" ? value : null);

type Block = {
  readonly formulas: CellValue[][];
  readonly values: CellValue[][];
  readonly text: string[][];
};
export type Wire = string | number | boolean;
export type ExcelBooks = {
  readonly books: ReadonlyArray<ExcelLiveBook>;
  readonly activeBook: string | null;
  readonly manual: boolean;
};

export class ExcelBooksAccess {
  readonly call: ExcelCall;
  constructor(call: ExcelCall) {
    this.call = call;
  }

  async books(): Promise<ExcelBooks> {
    const value = await this.call("Excel.books");
    return {
      books: array(value.books).map((raw) => {
        const row = record(raw);
        return {
          name: string(row.name),
          path: string(row.path) || null,
          saved: flag(row.saved),
          readOnly: flag(row.readOnly),
        };
      }),
      activeBook: string(value.activeBook) || null,
      manual: value.manual === true,
    };
  }

  // An open workbook by name. A name may be left out only when one is open.
  async book(name: string | undefined): Promise<ExcelLiveBook & { readonly manual: boolean }> {
    const { books, manual } = await this.books();
    const list = books.map((book) => `"${book.name}"`).join(", ");
    if (books.length === 0)
      throw externalDebugFailure("target_missing", "No workbook is open in Excel.");
    if (name === undefined) {
      if (books.length === 1) return { ...books[0]!, manual };
      throw externalDebugFailure(
        "invalid_command",
        `Several workbooks are open. Pass book as one of: ${list}.`,
      );
    }
    const found = books.find((book) => book.name.toLowerCase() === name.toLowerCase());
    if (!found)
      throw externalDebugFailure(
        "target_missing",
        `"${name}" is not open in Excel. Open workbooks: ${list}.`,
      );
    return { ...found, manual };
  }

  async sheets(book: string): Promise<ExcelLiveSheet[]> {
    const value = await this.call("Excel.sheets", { book });
    return array(value.sheets).map((raw) => {
      const row = record(raw);
      return {
        name: string(row.name),
        used: string(row.used),
        visible: row.visible !== false,
        protected: row.protected === true,
      };
    });
  }

  async names(book: string): Promise<NamedRange[]> {
    const value = await this.call("Excel.names", { book });
    return array(value.names).flatMap((raw) => {
      const row = record(raw);
      const name = string(row.name);
      // Excel keeps names of its own for functions that this version does not know.
      return name.startsWith("_xl") ? [] : [{ name, refersTo: string(row.refersTo) }];
    });
  }

  async selection() {
    const value = await this.call("Excel.selection");
    const [book, sheet, address] = [string(value.book), string(value.sheet), string(value.address)];
    return book && sheet && address ? { book, sheet, address } : null;
  }

  // Reads any block, in as many passes as the bridge needs.
  async read(book: string, sheet: string, box: Box, withText = false): Promise<CellGrid> {
    const step = Math.max(1, Math.floor(BLOCK_CELLS / (box.column2 - box.column1 + 1)));
    const formulas: CellValue[][] = [];
    const values: CellValue[][] = [];
    const text: string[][] = [];
    for (let row = box.row1; row <= box.row2; row += step) {
      const part = { ...box, row1: row, row2: Math.min(row + step - 1, box.row2) };
      const block = await this.block(book, sheet, part, withText);
      for (const line of block.formulas) formulas.push(line);
      for (const line of block.values) values.push(line);
      for (const line of block.text) text.push(line);
    }
    return {
      name: sheet,
      row: box.row1,
      column: box.column1,
      formulas,
      values,
      ...(withText ? { text } : {}),
    };
  }

  private async block(book: string, sheet: string, box: Box, withText: boolean): Promise<Block> {
    const rows = box.row2 - box.row1 + 1;
    const columns = box.column2 - box.column1 + 1;
    let reply: Record<string, unknown>;
    try {
      reply = await this.call("Excel.read", {
        book,
        sheet,
        address: boxAddress(box),
        rows,
        columns,
        text: withText,
      });
    } catch (cause) {
      // Cells full of text can be too much for one reply long before they are too many, and a
      // cell at Excel's limit of 32,767 characters cannot be read together with others.
      if (!tooLarge(cause) || rows * columns === 1) throw cause;
      if (rows > 1) {
        const middle = box.row1 + Math.floor(rows / 2);
        const above = await this.block(book, sheet, { ...box, row2: middle - 1 }, withText);
        const below = await this.block(book, sheet, { ...box, row1: middle }, withText);
        return {
          formulas: [...above.formulas, ...below.formulas],
          values: [...above.values, ...below.values],
          text: [...above.text, ...below.text],
        };
      }
      const middle = box.column1 + Math.floor(columns / 2);
      const left = await this.block(book, sheet, { ...box, column2: middle - 1 }, withText);
      const right = await this.block(book, sheet, { ...box, column1: middle }, withText);
      return {
        formulas: [[...left.formulas[0]!, ...right.formulas[0]!]],
        values: [[...left.values[0]!, ...right.values[0]!]],
        text: withText ? [[...left.text[0]!, ...right.text[0]!]] : [],
      };
    }
    const body = reply.bytes instanceof Uint8Array ? parse(reply.bytes) : reply;
    const readValues = array(body.values);
    const formulas: CellValue[][] = [];
    const values: CellValue[][] = [];
    array(body.formulas).forEach((raw, r) => {
      const shown = array(readValues[r]);
      const line: CellValue[] = [];
      const evaluated: CellValue[] = [];
      array(raw).forEach((item, c) => {
        const formula = string(item);
        let value = scalar(shown[c]);
        // Names too long for Excel to evaluate leave only what the cell displays.
        if (body.displayed === true && formula !== "" && String(Number(formula)) === formula)
          value = Number(formula);
        line.push(cellContent(formula, value));
        evaluated.push(value);
      });
      formulas.push(line);
      values.push(evaluated);
    });
    return {
      formulas,
      values,
      text: withText ? array(body.text).map((line) => array(line).map(string)) : [],
    };
  }

  async write(book: string, sheet: string, box: Box, rows: ReadonlyArray<ReadonlyArray<Wire>>) {
    const columns = box.column2 - box.column1 + 1;
    const limit = Math.max(1, Math.floor(BLOCK_CELLS / columns));
    for (let at = 0; at < rows.length;) {
      let size = 0;
      let end = at;
      while (end < rows.length && end - at < limit && (end === at || size < WRITE_BYTES)) {
        for (const cell of rows[end]!)
          size += typeof cell === "string" ? Buffer.byteLength(JSON.stringify(cell)) + 1 : 20;
        end++;
      }
      await this.call("Excel.write", {
        book,
        sheet,
        address: boxAddress(boxOf(box.row1 + at, box.column1, end - at, columns)),
        rows: rows.slice(at, end),
      });
      at = end;
    }
  }

  // How cells look, one list per property, in row order. A property that would take too long to
  // read is missing.
  async style(
    book: string,
    sheet: string,
    box: Box,
    props: ReadonlyArray<string>,
    reads?: number,
  ): Promise<Record<string, ReadonlyArray<CellValue>>> {
    const reply = await this.call("Excel.style", {
      book,
      sheet,
      address: boxAddress(box),
      rows: box.row2 - box.row1 + 1,
      columns: box.column2 - box.column1 + 1,
      props,
      ...(reads === undefined ? {} : { reads }),
    });
    const found = reply.bytes instanceof Uint8Array ? parse(reply.bytes) : reply;
    return Object.fromEntries(
      props.flatMap((name) =>
        Array.isArray(found[name]) ? [[name, array(found[name]).map(scalar)]] : [],
      ),
    );
  }

  // How many cells show an error on each sheet, counted by Excel.
  async errors(book: string, sheets: ReadonlyArray<ExcelLiveSheet>): Promise<number | null> {
    const ranges = sheets
      .filter((sheet) => sheet.used !== "")
      .map((sheet) => ({ sheet: sheet.name, address: sheet.used }));
    if (ranges.length > 60) return null;
    const value = await this.call("Excel.errors", { book, ranges });
    const counts = array(value.counts);
    return counts.every((count) => typeof count === "number")
      ? counts.reduce((total: number, count) => total + Number(count), 0)
      : null;
  }
}

function parse(bytes: Uint8Array): Record<string, unknown> {
  return record(JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString()));
}

export const usedBox = (sheet: ExcelLiveSheet): Box | null => parsePlace(sheet.used)?.box ?? null;

export type Located = {
  readonly sheet: ExcelLiveSheet;
  readonly box: Box;
  readonly kind: "cells" | "columns" | "rows" | "sheet";
};

// Finds the range a caller wrote. It must name its sheet: nothing falls back to the active one.
export function locate(
  text: string,
  sheets: ReadonlyArray<ExcelLiveSheet>,
  names: ReadonlyArray<NamedRange>,
): Located {
  const trimmed = text.trim();
  const byName = (name: string) =>
    sheets.find((sheet) => sheet.name.toLowerCase() === name.toLowerCase());
  const whole = (name: string) => {
    const bare = name.startsWith("'") && name.endsWith("'") && name.length > 1;
    return byName(bare ? name.slice(1, -1).replaceAll("''", "'") : name);
  };
  // Excel wants quotes around a name such as Big Data. Here it is clear without them.
  const mark = trimmed.lastIndexOf("!");
  const own = mark > 0 ? whole(trimmed.slice(0, mark)) : undefined;
  const part = own ? parsePlace(trimmed.slice(mark + 1)) : null;
  const written = own && part?.sheet === null ? { ...part, sheet: own.name } : parsePlace(trimmed);
  // A sheet can be called Model!B2. The cell B2 of Model is still what that means.
  const cell = written !== null && written.sheet !== null && byName(written.sheet) !== undefined;
  const entire = cell ? undefined : whole(trimmed.endsWith("!*") ? trimmed.slice(0, -2) : trimmed);
  if (entire) return { sheet: entire, box: usedBox(entire) ?? boxOf(1, 1, 1, 1), kind: "sheet" };
  const named = names.find((item) => item.name.toLowerCase() === trimmed.toLowerCase());
  const place = named ? parsePlace(named.refersTo) : written;
  const list = () => sheets.map((sheet) => `"${sheet.name}"`).join(", ");
  if (!place)
    throw externalDebugFailure(
      "invalid_command",
      `"${trimmed.slice(0, 120)}" is not a range, sheet or defined name. Write Sheet1!A1:D20. Sheets: ${list()}.`.slice(
        0,
        1500,
      ),
    );
  const sheet =
    place.sheet === null ? (sheets.length === 1 ? sheets[0] : null) : byName(place.sheet);
  if (sheet === null)
    throw externalDebugFailure(
      "invalid_command",
      `Name the sheet, as in Sheet1!${trimmed.slice(0, 60)}. Sheets: ${list()}.`.slice(0, 1500),
    );
  if (sheet === undefined)
    throw externalDebugFailure(
      "target_missing",
      `There is no sheet "${place.sheet}". Sheets: ${list()}.`.slice(0, 1500),
    );
  return {
    sheet,
    box: place.box,
    kind: place.kind === "columns" || place.kind === "rows" ? place.kind : "cells",
  };
}

// The part of a range that can hold anything. Whole rows and columns become finite.
export function clipToUsed(located: Located): Box {
  const used = usedBox(located.sheet);
  if (located.kind === "cells" && boxCells(located.box) <= 1_000_000) {
    if (!used || boxCells(located.box) <= 2_000) return located.box;
  }
  const first = { ...located.box, row2: located.box.row1, column2: located.box.column1 };
  return used ? (overlap(located.box, used) ?? first) : first;
}

export const bandText = (sheet: string, axis: "rows" | "columns", box: Box) =>
  axis === "rows"
    ? `${sheet} rows ${box.row1}-${box.row2}`
    : `${sheet} columns ${columnLetters(box.column1)}-${columnLetters(box.column2)}`;
export const band = (axis: "rows" | "columns", box: Box): Box =>
  axis === "rows"
    ? { ...WHOLE_SHEET, row1: box.row1, row2: box.row2, column2: MAX_COLUMNS }
    : { ...WHOLE_SHEET, column1: box.column1, column2: box.column2, row2: MAX_ROWS };
