import type {
  ExcelCell,
  ExcelChangeBlock,
  ExcelIssue,
  ExcelLiveBook,
  ExcelLiveRange,
  ExcelLiveSheet,
} from "@t3tools/contracts/excel";

export const MAX_SHEET_ROWS = 1_048_576;
export const MAX_SHEET_COLS = 16_384;
export const MAX_TILE_ROWS = 200;
export const MAX_TILE_COLS = 60;
export const TILE_ROWS = 100;
export const TILE_COLS = 30;
export const MIN_SHEET_ROWS = 40;
export const MIN_SHEET_COLS = 16;
export const SHEET_PADDING_ROWS = 10;
export const SHEET_PADDING_COLS = 6;

export interface CellBox {
  readonly row1: number;
  readonly column1: number;
  readonly row2: number;
  readonly column2: number;
}

export interface TileCoord {
  readonly key: string;
  readonly tileRow: number;
  readonly tileCol: number;
  readonly row: number;
  readonly column: number;
  readonly rows: number;
  readonly columns: number;
}

export interface SheetViewportMetrics {
  readonly scrollTop: number;
  readonly scrollLeft: number;
  readonly clientHeight: number;
  readonly clientWidth: number;
}

export interface SheetGridLayout {
  readonly totalRows: number;
  readonly totalCols: number;
  readonly rowHeight: number;
  readonly colWidth: number;
  readonly rowHeaderWidth: number;
  readonly colHeaderHeight: number;
}

export interface CellDiffEntry {
  readonly row: number;
  readonly column: number;
  readonly address: string;
  readonly before: string;
  readonly after: string;
  readonly replacedFormula: boolean;
  readonly isNewError: boolean;
}

const EXCEL_ERROR_RE =
  /^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|GETTING_DATA|SPILL!|CALC!|FIELD!|BLOCKED!|CONNECT!|BUSY!|UNKNOWN!|PYTHON!|EXTERNAL!|TIMEOUT!)$/i;

export function columnLetters(column: number): string {
  let text = "";
  for (let rest = Math.max(1, Math.floor(column)); rest > 0; rest = Math.floor((rest - 1) / 26)) {
    text = String.fromCharCode(65 + ((rest - 1) % 26)) + text;
  }
  return text;
}

export function columnNumber(letters: string): number {
  let value = 0;
  for (let i = 0; i < letters.length; i += 1) {
    value = value * 26 + (letters.charCodeAt(i) & 31);
  }
  return value;
}

export function quoteSheetName(name: string): string {
  return /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) &&
    !/^[A-Za-z]{1,3}\d+$/.test(name) &&
    !/^(?:[Rr]\d*)?(?:[Cc]\d*)?$/.test(name)
    ? name
    : `'${name.replaceAll("'", "''")}'`;
}

export function formatCellAddress(row: number, column: number): string {
  return `${columnLetters(column)}${row}`;
}

export function formatRangeAddress(box: CellBox): string {
  const topLeft = formatCellAddress(box.row1, box.column1);
  if (box.row1 === box.row2 && box.column1 === box.column2) return topLeft;
  return `${topLeft}:${formatCellAddress(box.row2, box.column2)}`;
}

export function formatComposerRangeRef(book: string, sheet: string, box: CellBox): string {
  return `${quoteSheetName(sheet)}!${formatRangeAddress(box)} in ${book}`;
}

export function normalizeBox(aRow: number, aCol: number, bRow: number, bCol: number): CellBox {
  return {
    row1: Math.max(1, Math.min(aRow, bRow)),
    column1: Math.max(1, Math.min(aCol, bCol)),
    row2: Math.min(MAX_SHEET_ROWS, Math.max(aRow, bRow)),
    column2: Math.min(MAX_SHEET_COLS, Math.max(aCol, bCol)),
  };
}

export function parseA1Box(
  raw: string,
  bounds?: { readonly rows?: number; readonly cols?: number },
): CellBox | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const firstArea = (trimmed.split(",")[0] ?? trimmed).trim();
  const afterBang = firstArea.includes("!")
    ? firstArea.slice(firstArea.lastIndexOf("!") + 1)
    : firstArea;
  const parts = afterBang.split(":").map((part) => part.replaceAll("$", "").trim());
  const start = parts[0] ?? "";
  const end = parts[1] ?? start;

  const startCell = /^([A-Za-z]{1,3})(\d{1,7})$/.exec(start);
  const endCell = /^([A-Za-z]{1,3})(\d{1,7})$/.exec(end);
  if (startCell?.[1] && startCell[2] && endCell?.[1] && endCell[2]) {
    const r1 = Number.parseInt(startCell[2], 10);
    const c1 = columnNumber(startCell[1]);
    const r2 = Number.parseInt(endCell[2], 10);
    const c2 = columnNumber(endCell[1]);
    if (r1 >= 1 && c1 >= 1 && r2 >= 1 && c2 >= 1) {
      return normalizeBox(r1, c1, r2, c2);
    }
  }

  const startCol = /^([A-Za-z]{1,3})$/.exec(start);
  const endCol = /^([A-Za-z]{1,3})$/.exec(end);
  if (startCol?.[1] && endCol?.[1]) {
    const c1 = columnNumber(startCol[1]);
    const c2 = columnNumber(endCol[1]);
    const maxRow = Math.max(1, bounds?.rows ?? MIN_SHEET_ROWS);
    return normalizeBox(1, c1, maxRow, c2);
  }

  const startRow = /^(\d{1,7})$/.exec(start);
  const endRow = /^(\d{1,7})$/.exec(end);
  if (startRow?.[1] && endRow?.[1]) {
    const r1 = Number.parseInt(startRow[1], 10);
    const r2 = Number.parseInt(endRow[1], 10);
    const maxCol = Math.max(1, bounds?.cols ?? MIN_SHEET_COLS);
    return normalizeBox(r1, 1, r2, maxCol);
  }

  return null;
}

export function parseSheetAndAddress(
  place: string,
  fallbackSheet: string | null = null,
): { readonly sheet: string; readonly address: string } | null {
  const trimmed = place.trim();
  const bang = trimmed.lastIndexOf("!");
  if (bang <= 0) {
    if (!fallbackSheet || !parseA1Box(trimmed)) return null;
    return { sheet: fallbackSheet, address: trimmed };
  }
  let sheet = trimmed.slice(0, bang).trim();
  if (sheet.startsWith("'") && sheet.endsWith("'") && sheet.length >= 2) {
    sheet = sheet.slice(1, -1).replaceAll("''", "'");
  }
  const address = trimmed.slice(bang + 1).trim();
  if (!sheet || !parseA1Box(address)) return null;
  return { sheet, address };
}

export function computeSheetDimensions(
  used: string,
  selection: CellBox | null,
): { readonly totalRows: number; readonly totalCols: number } {
  const usedBox = used ? parseA1Box(used) : null;
  const maxUsedRow = usedBox ? usedBox.row2 + SHEET_PADDING_ROWS : MIN_SHEET_ROWS;
  const maxUsedCol = usedBox ? usedBox.column2 + SHEET_PADDING_COLS : MIN_SHEET_COLS;
  const maxSelRow = selection ? selection.row2 + 5 : 0;
  const maxSelCol = selection ? selection.column2 + 3 : 0;
  return {
    totalRows: Math.min(MAX_SHEET_ROWS, Math.max(MIN_SHEET_ROWS, maxUsedRow, maxSelRow)),
    totalCols: Math.min(MAX_SHEET_COLS, Math.max(MIN_SHEET_COLS, maxUsedCol, maxSelCol)),
  };
}

export function tileKey(tileRow: number, tileCol: number): string {
  return `${tileRow}:${tileCol}`;
}

export function computeVisibleWindow(
  viewport: SheetViewportMetrics,
  layout: SheetGridLayout,
): {
  readonly rowStart: number;
  readonly rowEnd: number;
  readonly colStart: number;
  readonly colEnd: number;
} {
  const effectiveHeight = viewport.clientHeight > 0 ? viewport.clientHeight : 360;
  const effectiveWidth = viewport.clientWidth > 0 ? viewport.clientWidth : 480;
  const contentHeight = Math.max(layout.rowHeight, effectiveHeight - layout.colHeaderHeight);
  const contentWidth = Math.max(layout.colWidth, effectiveWidth - layout.rowHeaderWidth);

  const rawRowStart = Math.floor(Math.max(0, viewport.scrollTop) / layout.rowHeight) + 1;
  const rawRowEnd =
    Math.ceil((Math.max(0, viewport.scrollTop) + contentHeight) / layout.rowHeight) + 1;
  const rawColStart = Math.floor(Math.max(0, viewport.scrollLeft) / layout.colWidth) + 1;
  const rawColEnd =
    Math.ceil((Math.max(0, viewport.scrollLeft) + contentWidth) / layout.colWidth) + 1;

  return {
    rowStart: Math.max(1, Math.min(layout.totalRows, rawRowStart - 4)),
    rowEnd: Math.max(1, Math.min(layout.totalRows, rawRowEnd + 4)),
    colStart: Math.max(1, Math.min(layout.totalCols, rawColStart - 2)),
    colEnd: Math.max(1, Math.min(layout.totalCols, rawColEnd + 2)),
  };
}

export function computeVisibleTiles(
  viewport: SheetViewportMetrics,
  layout: SheetGridLayout,
  tileRows: number = TILE_ROWS,
  tileCols: number = TILE_COLS,
): ReadonlyArray<TileCoord> {
  if (layout.totalRows <= 0 || layout.totalCols <= 0) return [];
  const stepRows = Math.max(1, Math.min(MAX_TILE_ROWS, Math.floor(tileRows)));
  const stepCols = Math.max(1, Math.min(MAX_TILE_COLS, Math.floor(tileCols)));
  const win = computeVisibleWindow(viewport, layout);

  const firstTileRow = Math.floor((win.rowStart - 1) / stepRows);
  const lastTileRow = Math.floor((win.rowEnd - 1) / stepRows);
  const firstTileCol = Math.floor((win.colStart - 1) / stepCols);
  const lastTileCol = Math.floor((win.colEnd - 1) / stepCols);

  const tiles: TileCoord[] = [];
  for (let tr = firstTileRow; tr <= lastTileRow; tr += 1) {
    const row = tr * stepRows + 1;
    if (row > layout.totalRows) continue;
    const rows = Math.min(stepRows, MAX_TILE_ROWS, layout.totalRows - row + 1);
    if (rows <= 0) continue;
    for (let tc = firstTileCol; tc <= lastTileCol; tc += 1) {
      const column = tc * stepCols + 1;
      if (column > layout.totalCols) continue;
      const columns = Math.min(stepCols, MAX_TILE_COLS, layout.totalCols - column + 1);
      if (columns <= 0) continue;
      tiles.push({
        key: tileKey(tr, tc),
        tileRow: tr,
        tileCol: tc,
        row,
        column,
        rows,
        columns,
      });
    }
  }
  return tiles;
}

export function lookupCellInTiles(
  tiles: ReadonlyMap<string, ExcelLiveRange>,
  row: number,
  column: number,
  tileRows: number = TILE_ROWS,
  tileCols: number = TILE_COLS,
): {
  readonly stored: ExcelCell;
  readonly value: ExcelCell;
  readonly text: string;
  readonly loaded: boolean;
} {
  const tr = Math.floor((row - 1) / tileRows);
  const tc = Math.floor((column - 1) / tileCols);
  const tile = tiles.get(tileKey(tr, tc));
  if (!tile) {
    return { stored: null, value: null, text: "", loaded: false };
  }
  const r = row - tile.row;
  const c = column - tile.column;
  const stored = tile.cells[r]?.[c] ?? null;
  const value = tile.values[r]?.[c] ?? null;
  const text = tile.text[r]?.[c] ?? "";
  return { stored, value, text, loaded: true };
}

export function isFormulaCell(cell: ExcelCell): boolean {
  return typeof cell === "string" && cell.startsWith("=");
}

export function isErrorCell(value: ExcelCell, text?: string): boolean {
  if (typeof value === "string" && EXCEL_ERROR_RE.test(value.trim())) return true;
  if (typeof text === "string" && EXCEL_ERROR_RE.test(text.trim())) return true;
  return false;
}

export function formatStoredContent(cell: ExcelCell): string {
  if (cell === null) return "";
  if (typeof cell === "boolean") return cell ? "TRUE" : "FALSE";
  return String(cell);
}

export function formatDisplayCell(cell: ExcelCell, value: ExcelCell, text?: string): string {
  if (text !== undefined && text !== "") return text;
  if (value !== null) return formatStoredContent(value);
  return formatStoredContent(cell);
}

export function extractNotRevertedNotes(notes: ReadonlyArray<string>): ReadonlyArray<string> {
  return notes.filter((note) => note.startsWith("Not reverted"));
}

export function diffChangeBlock(block: ExcelChangeBlock): ReadonlyArray<CellDiffEntry> {
  const rowCount = Math.max(block.before.length, block.after.length);
  const diffs: CellDiffEntry[] = [];
  for (let r = 0; r < rowCount; r += 1) {
    const beforeRow = block.before[r] ?? [];
    const afterRow = block.after[r] ?? [];
    const colCount = Math.max(beforeRow.length, afterRow.length);
    for (let c = 0; c < colCount; c += 1) {
      const beforeVal = beforeRow[c] ?? null;
      const afterVal = afterRow[c] ?? null;
      const beforeStr = formatStoredContent(beforeVal);
      const afterStr = formatStoredContent(afterVal);
      if (beforeStr === afterStr) continue;
      const row = block.row + r;
      const column = block.column + c;
      diffs.push({
        row,
        column,
        address: formatCellAddress(row, column),
        before: beforeStr,
        after: afterStr,
        replacedFormula: isFormulaCell(beforeVal) && !isFormulaCell(afterVal),
        isNewError: !isErrorCell(beforeVal) && isErrorCell(afterVal),
      });
    }
  }
  return diffs;
}

export function groupIssuesBySeverity(issues: ReadonlyArray<ExcelIssue>): {
  readonly high: ReadonlyArray<ExcelIssue>;
  readonly medium: ReadonlyArray<ExcelIssue>;
  readonly low: ReadonlyArray<ExcelIssue>;
} {
  const high: ExcelIssue[] = [];
  const medium: ExcelIssue[] = [];
  const low: ExcelIssue[] = [];
  for (const issue of issues) {
    if (issue.severity === "high") high.push(issue);
    else if (issue.severity === "medium") medium.push(issue);
    else low.push(issue);
  }
  return { high, medium, low };
}

export function resolveLiveBook(
  books: ReadonlyArray<ExcelLiveBook>,
  selectedBook: string | null,
  selectionBook: string | null,
): ExcelLiveBook | null {
  if (selectedBook) {
    const match = books.find((book) => book.name === selectedBook);
    if (match) return match;
  }
  if (selectionBook) {
    const match = books.find((book) => book.name === selectionBook);
    if (match) return match;
  }
  return books[0] ?? null;
}

export function resolveActiveSheet(
  sheets: ReadonlyArray<ExcelLiveSheet>,
  selectedSheet: string | null,
  selectionSheet: string | null,
  following: boolean,
): ExcelLiveSheet | null {
  if (following && selectionSheet) {
    const match = sheets.find((sheet) => sheet.name === selectionSheet);
    if (match) return match;
  }
  if (selectedSheet) {
    const match = sheets.find((sheet) => sheet.name === selectedSheet);
    if (match) return match;
  }
  if (selectionSheet) {
    const match = sheets.find((sheet) => sheet.name === selectionSheet);
    if (match) return match;
  }
  return sheets[0] ?? null;
}
