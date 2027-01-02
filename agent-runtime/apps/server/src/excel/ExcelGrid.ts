/* oxlint-disable effecttsgo/global-date -- calendar arithmetic on Excel serials, no clock. */
// Cells as agents read and write them. One grammar both ways: numbers, booleans, "=..." for a
// formula, and text, with a leading apostrophe only where text would otherwise read as a formula.
import {
  isErrorValue,
  isFormula,
  WorkbookModel,
  type CellValue,
  type SheetGrid,
} from "./ExcelAnalysis.ts";
import {
  cellAddress,
  columnLetters,
  MAX_COLUMNS,
  MAX_ROWS,
  quoteSheet,
  sameFormula,
  tokenizeFormula,
} from "./ExcelFormula.ts";

// `text` is what each cell displays, kept only where a reader needs it.
export type CellGrid = SheetGrid & { readonly text?: ReadonlyArray<ReadonlyArray<string>> };
export type Box = {
  readonly row1: number;
  readonly column1: number;
  readonly row2: number;
  readonly column2: number;
};

export const boxOf = (row: number, column: number, rows: number, columns: number): Box => ({
  row1: row,
  column1: column,
  row2: row + rows - 1,
  column2: column + columns - 1,
});
export const boxCells = (box: Box) => (box.row2 - box.row1 + 1) * (box.column2 - box.column1 + 1);
export const boxAddress = (box: Box) =>
  box.row1 === box.row2 && box.column1 === box.column2
    ? cellAddress(box.row1, box.column1)
    : `${cellAddress(box.row1, box.column1)}:${cellAddress(box.row2, box.column2)}`;
export const placeText = (sheet: string, box: Box) => `${quoteSheet(sheet)}!${boxAddress(box)}`;
export const overlap = (a: Box, b: Box): Box | null => {
  const box = {
    row1: Math.max(a.row1, b.row1),
    row2: Math.min(a.row2, b.row2),
    column1: Math.max(a.column1, b.column1),
    column2: Math.min(a.column2, b.column2),
  };
  return box.row1 <= box.row2 && box.column1 <= box.column2 ? box : null;
};

// One A1 range, with its sheet when it names one. Null for anything else.
export function parsePlace(
  text: string,
): { readonly sheet: string | null; readonly box: Box; readonly kind: string } | null {
  const tokens = tokenizeFormula(text.trim());
  const token = tokens[0];
  if (tokens.length !== 1 || token?.type !== "reference") return null;
  const { reference } = token;
  if (reference.book !== null || reference.sheetEnd !== null || reference.spill) return null;
  return {
    sheet: reference.sheet,
    kind: reference.kind,
    box: {
      row1: Math.min(reference.row1, reference.row2),
      row2: Math.max(reference.row1, reference.row2),
      column1: Math.min(reference.column1, reference.column2),
      column2: Math.max(reference.column1, reference.column2),
    },
  };
}

const MONTH = "(?:jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec)[a-z]*";
const DATE_WORDS = new RegExp(`(?:^|[^a-z])${MONTH}[^a-z]*\\d|\\d[^a-z]*${MONTH}(?:[^a-z]|$)`, "i");
const NUMBERLIKE = /^[\s\d.,:/\-+%()$€£¥]*\d[\s\d.,:/\-+%()$€£¥]*(?:e[+-]?\d+|[ap]m?)?\s*$/i;
// Text Excel would turn into a number, date or boolean if it were typed.
export const converts = (text: string) =>
  NUMBERLIKE.test(text) || DATE_WORDS.test(text) || /^\s*(?:true|false)\s*$/i.test(text);
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const DAY = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);

export function dateSerial(text: string): number | null {
  const found = ISO_DATE.exec(text);
  if (!found) return null;
  const [year, month, day, hour, minute, second] = found.slice(1).map((part) => Number(part ?? 0));
  const time = Date.UTC(year!, month! - 1, day, hour, minute, second);
  // Excel's calendar has a false leap day before March 1900.
  if (new Date(time).getUTCDate() !== day || time < Date.UTC(1900, 2, 1)) return null;
  return (time - EPOCH) / DAY;
}

const isDateText = (text: string) =>
  /\d{1,4}([/.-])\d{1,2}\1\d{1,4}/.test(text) || DATE_WORDS.test(text);
const pad = (value: number) => String(value).padStart(2, "0");
function serialDate(serial: number): string {
  // Before its false leap day, 60, Excel counts one day fewer.
  const date = new Date(EPOCH + Math.round((serial < 60 ? serial + 1 : serial) * 86_400) * 1000);
  const day =
    Math.floor(serial) === 60
      ? "1900-02-29"
      : `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  return Number.isInteger(serial)
    ? day
    : `${day} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

const MAX_FORMULA = 8_192;
// What the helper reported for a cell, as content that can be written back unchanged.
export function cellContent(formula: string, value: CellValue): CellValue {
  if (isFormula(formula)) return formula;
  // A result that spilled here from a formula elsewhere: nothing is stored in this cell. Excel
  // reports no formula either for stored text that is longer than a formula can be.
  if (formula === "" && !(typeof value === "string" && value.length > MAX_FORMULA)) return null;
  if (typeof value !== "string") return value;
  if (value.startsWith("=") || value.startsWith("'")) return `'${value}`;
  // Text that only looks like an error, which the helper marks with the apostrophe it needs.
  return isErrorValue(value) && formula === `'${value}` ? formula : value;
}

const plainText = (content: string) => (content.startsWith("'") ? content.slice(1) : content);

// What to hand Excel so that it stores this content and nothing else. Text that Excel would
// reinterpret carries an apostrophe, which Excel keeps out of the value.
export function wireValue(content: CellValue): string | number | boolean {
  if (content === null) return "";
  if (typeof content !== "string" || isFormula(content) || isErrorValue(content)) return content;
  const text = plainText(content);
  return converts(text) || isErrorValue(text) || /^[=+\-@']/.test(text) ? `'${text}` : text;
}

// How an agent's cell is stored: an ISO date becomes a date, other text stays text.
export function enteredCell(value: CellValue): {
  readonly content: CellValue;
  readonly wire: string | number | boolean;
} {
  if (typeof value === "string") {
    const serial = dateSerial(value);
    if (serial !== null) return { content: serial, wire: value.replace("T", " ") };
    if (value === "") return { content: null, wire: "" };
  }
  return { content: value, wire: wireValue(value) };
}

export function sameContent(a: CellValue, b: CellValue): boolean {
  const left = a === "" ? null : a;
  const right = b === "" ? null : b;
  if (left === right) return true;
  if (typeof left === "number" && typeof right === "number")
    return (
      !(Number.isInteger(left) && Number.isInteger(right)) &&
      Math.abs(left - right) <= Math.abs(left) * 1e-12
    );
  if (isFormula(left) || isFormula(right))
    return isFormula(left) && isFormula(right) && sameFormula(left, right);
  // The text '#N/A is not the error #N/A.
  return typeof left === "string" &&
    typeof right === "string" &&
    isErrorValue(left) === isErrorValue(right)
    ? plainText(left) === plainText(right)
    : false;
}

const TEXT_LIMIT = 500;
// One cell for a reader. Text is quoted only where it could be taken for something else.
export function showCell(value: CellValue, displayed?: string): string {
  if (value === null || value === "") return "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number")
    return displayed !== undefined && value >= 1 && value < 2_958_466 && isDateText(displayed)
      ? serialDate(value)
      : String(Number(value.toPrecision(15)));
  const text =
    value.length > TEXT_LIMIT
      ? `${value.slice(0, TEXT_LIMIT)}…(+${value.length - TEXT_LIMIT})`
      : value;
  if (isErrorValue(text)) return text;
  return converts(text) || /^[='"\s]|[\t\r\n]|\s$/.test(text) ? JSON.stringify(text) : text;
}

// What a cell stores, where a formula is the point rather than something to guard against.
export const showContent = (content: CellValue) =>
  isFormula(content) ? content.slice(0, TEXT_LIMIT) : showCell(content);

const gridBox = (grid: SheetGrid): Box =>
  boxOf(grid.row, grid.column, grid.formulas.length, grid.formulas[0]?.length ?? 0);

// A block after rows or columns were inserted or deleted on its sheet: in two parts when the
// band runs through it, and without the cells that went with the band.
export function shiftGrid(
  grid: CellGrid,
  axis: "rows" | "columns",
  box: Box,
  operation: "insert" | "delete",
): CellGrid[] {
  const [first, last] = axis === "rows" ? [box.row1, box.row2] : [box.column1, box.column2];
  const count = last - first + 1;
  const start = axis === "rows" ? grid.row : grid.column;
  const length = axis === "rows" ? grid.formulas.length : (grid.formulas[0]?.length ?? 0);
  const clamp = (at: number) => Math.min(length, Math.max(0, at - start));
  const part = (from: number, to: number, by: number): CellGrid[] => {
    if (to <= from) return [];
    const cut = (rows: ReadonlyArray<ReadonlyArray<CellValue>>) =>
      axis === "rows" ? rows.slice(from, to) : rows.map((row) => row.slice(from, to));
    return [
      {
        name: grid.name,
        row: axis === "rows" ? grid.row + from + by : grid.row,
        column: axis === "columns" ? grid.column + from + by : grid.column,
        formulas: cut(grid.formulas),
        values: cut(grid.values),
      },
    ];
  };
  return operation === "insert"
    ? [...part(0, clamp(first), 0), ...part(clamp(first), length, count)]
    : [...part(0, clamp(first), 0), ...part(clamp(last + 1), length, -count)];
}

const MAX_FORMULA_LINES = 150;
// Every formula in the grid, one line per block that Excel would treat as one fill.
function formulaLines(grid: SheetGrid, end: number): string[] {
  const last = grid.row + grid.formulas.length - 1;
  const groups = new WorkbookModel([grid]).groups();
  return groups.length === 0
    ? []
    : [
        last < end ? `formulas in rows ${grid.row}-${last}` : "formulas",
        ...groups
          .slice(0, MAX_FORMULA_LINES)
          .map((group) => `${group.address}\t${group.formula.slice(0, 1000)}`),
        ...(groups.length > MAX_FORMULA_LINES
          ? [`… ${groups.length - MAX_FORMULA_LINES} more blocks; read a smaller range`]
          : []),
      ];
}

function columnLine(grid: CellGrid, column: number): string | null {
  let numbers = 0;
  let texts = 0;
  let booleans = 0;
  let errors = 0;
  let formulas = 0;
  let sum = 0;
  let low = Infinity;
  let high = -Infinity;
  let dates = 0;
  const seen = new Set<string>();
  const samples: string[] = [];
  grid.values.forEach((row, r) => {
    const value = row[column] ?? null;
    if (value === null || value === "") return;
    if (isFormula(grid.formulas[r]?.[column])) formulas++;
    if (typeof value === "number") {
      numbers++;
      sum += value;
      low = Math.min(low, value);
      high = Math.max(high, value);
      if (isDateText(grid.text?.[r]?.[column] ?? "")) dates++;
    } else if (typeof value === "boolean") booleans++;
    else if (isErrorValue(value)) errors++;
    else texts++;
    const shown = showCell(value, grid.text?.[r]?.[column]).slice(0, 60);
    if (seen.size < 10_000) seen.add(shown);
    if (samples.length < 4 && !samples.includes(shown)) samples.push(shown);
  });
  const filled = numbers + texts + booleans + errors;
  if (filled === 0) return null;
  const asDate = dates > numbers / 2;
  const number = (value: number) => (asDate ? serialDate(value) : showCell(value));
  return [
    columnLetters(grid.column + column),
    [
      numbers ? `${numbers} ${asDate ? "dates" : "numbers"}` : "",
      texts ? `${texts} text` : "",
      booleans ? `${booleans} true/false` : "",
      errors ? `${errors} errors` : "",
    ]
      .filter(Boolean)
      .join(", "),
    `${grid.values.length - filled} blank`,
    formulas ? `${formulas} from formulas` : "",
    numbers ? `${number(low)} to ${number(high)}${asDate ? "" : `, sum ${showCell(sum)}`}` : "",
    `${seen.size}${seen.size >= 10_000 ? "+" : ""} distinct: ${samples.join(" | ")}`,
  ]
    .filter(Boolean)
    .join("\t");
}

export type GridDetail = "all" | "inputs" | "none";

// A range as text: where it is, the formulas in it, then its rows or a summary per column.
// `shown` is the part a reader has now seen.
export function renderGrid(
  grid: CellGrid,
  detail: GridDetail,
  maximum: number,
  end = grid.row + grid.formulas.length - 1,
): { readonly text: string; readonly shown: Box } {
  // The grid may hold only the first rows of what was asked for.
  const box = { ...gridBox(grid), row2: end };
  const title = (more: string) =>
    `${placeText(grid.name, box)}  ${box.row2 - box.row1 + 1} rows x ${box.column2 - box.column1 + 1} columns${more}`;
  const formulas = formulaLines(grid, end);
  if (detail === "none") {
    const columns = (grid.formulas[0] ?? [])
      .map((_, column) => columnLine(grid, column))
      .filter((line) => line !== null);
    return {
      text: [title(""), ...formulas, "columns", ...(columns.length ? columns : ["(empty)"])].join(
        "\n",
      ),
      shown: box,
    };
  }
  const width = grid.formulas[0]?.length ?? 0;
  const rows = [
    `\t${Array.from({ length: width }, (_, column) => columnLetters(grid.column + column)).join("\t")}`,
  ];
  let size = formulas.reduce((total, line) => total + line.length + 1, rows[0]!.length + 100);
  let last = grid.row + grid.values.length - 1;
  for (let r = 0; r < grid.values.length; r++) {
    const cells = grid.values[r]!.map((value, c) => {
      const formula = isFormula(grid.formulas[r]?.[c]);
      return formula && detail === "inputs" ? "" : showCell(value, grid.text?.[r]?.[c]);
    });
    while (cells.length && cells.at(-1) === "") cells.pop();
    if (!cells.length) continue;
    const line = `${grid.row + r}\t${cells.join("\t")}`;
    size += line.length + 1;
    if (size > maximum && rows.length > 1) {
      last = grid.row + r - 1;
      break;
    }
    rows.push(line);
  }
  const more =
    last < box.row2
      ? `  shown to row ${last}; continue with ${placeText(grid.name, { ...box, row1: last + 1 })}`
      : "";
  return {
    text: [title(more), ...formulas, "values", ...(rows.length > 1 ? rows : ["(empty)"])].join(
      "\n",
    ),
    shown: { ...box, row2: last },
  };
}

export const WHOLE_SHEET: Box = { row1: 1, column1: 1, row2: MAX_ROWS, column2: MAX_COLUMNS };
