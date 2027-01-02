// Edits to an open workbook that can be trusted and taken back. Excel silently drops a
// formula it cannot parse, and its own Undo does not cover scripted edits, so every step
// keeps what was there, reads back what was stored, and reverses itself when they differ.
import type { ExcelEditOp, ExcelLiveSheet } from "@t3tools/contracts/excel";
import {
  isErrorValue,
  isFormula,
  WorkbookModel,
  type CellValue,
  type NamedRange,
} from "./ExcelAnalysis.ts";
import {
  band,
  bandText,
  clipToUsed,
  locate,
  usedBox,
  type ExcelBooksAccess,
  type Located,
  type Wire,
} from "./ExcelBook.ts";
import { quoteSheet, sameShape, shiftFormula, tokenizeFormula } from "./ExcelFormula.ts";
import {
  boxAddress,
  boxCells,
  boxOf,
  converts,
  enteredCell,
  overlap,
  parsePlace,
  placeText,
  sameContent,
  shiftGrid,
  showContent,
  wireValue,
  type Box,
  type CellGrid,
} from "./ExcelGrid.ts";
import { array, externalDebugFailure } from "./ExternalDebugCDP.ts";

export const MAX_EDIT_CELLS = 200_000;
const MAX_WRITES = 1_000;

type Cells = ReadonlyArray<ReadonlyArray<CellValue>>;
// One property of each cell in a block, in row order, or a single value when all have the same.
type PerCell = ReadonlyArray<CellValue>;
type Formats = { readonly before: PerCell; readonly after?: PerCell };
type Moved = {
  readonly sheet: string;
  readonly row: number;
  readonly column: number;
  readonly before: CellValue;
  readonly after: CellValue;
};
// One finished step, holding what it takes to reverse it.
export type DoneStep =
  | {
      readonly kind: "cells";
      readonly sheet: string;
      readonly row: number;
      readonly column: number;
      readonly before: Cells;
      readonly after: Cells;
      // The used range once this was written, which tells whether rows were inserted since.
      readonly used?: string;
      // Put `before` back whatever the cells hold now.
      readonly force?: boolean;
      // Excel gives an unformatted cell a number format to go with a date or formula. Without
      // `after`, it is not known what became of these.
      readonly formats?: Formats;
      // Undoing this was tried before, or it may have been written only in part.
      readonly tried?: boolean;
    }
  | {
      readonly kind: "format";
      readonly sheet: string;
      readonly box: Box;
      readonly before: Readonly<Record<string, PerCell>>;
      readonly after?: Readonly<Record<string, PerCell>>;
      // Properties whose earlier values could not be recorded.
      readonly lost?: ReadonlyArray<string>;
    }
  | {
      readonly kind: "shift";
      readonly operation: "insert" | "delete";
      readonly sheet: string;
      readonly axis: "rows" | "columns";
      readonly box: Box;
      readonly removed: {
        readonly row: number;
        readonly column: number;
        readonly cells: Cells;
        readonly formats?: PerCell;
      } | null;
      // Formulas elsewhere that lost part of what they read, as they were and as they became.
      readonly moved: ReadonlyArray<Moved>;
      // Names it changed, as they were and as they became.
      readonly names: ReadonlyArray<NamedRange & { readonly after?: string | null }>;
      // The used range before the shift.
      readonly used?: string;
      // Excel was asked for this, and it is not known whether it happened.
      readonly unsure?: boolean;
      // What moved up, or left, to where the deleted cells were.
      readonly next?: {
        readonly row: number;
        readonly column: number;
        readonly cells: Cells;
      } | null;
    }
  | { readonly kind: "addSheet"; readonly sheet: string }
  | { readonly kind: "renameSheet"; readonly from: string; readonly to: string }
  | {
      readonly kind: "name";
      readonly name: string;
      readonly before: string | null;
      // Left out when it is not known what Excel made of it.
      readonly after?: string | null;
    }
  | { readonly kind: "chart"; readonly sheet: string; readonly name: string };

export type EditSummary = {
  readonly places: string[];
  readonly notes: string[];
  cells: number;
  formulas: number;
  replacedFormulas: number;
  clearedFormulas: number;
};

const invalid = (detail: string) => externalDebugFailure("invalid_command", detail.slice(0, 1500));
// Excel did not say what became of the request. Asking it more would only wait again.
const unanswered = (cause: unknown) =>
  cause instanceof Error &&
  "reason" in cause &&
  ["timeout", "disconnected", "app_missing"].includes(String(cause.reason));
const ONLINE = /^(?:_XL(?:FN|WS|UDF)\.)*(?:IMAGE|WEBSERVICE|STOCKHISTORY|RTD|CUBE\w*)$/i;

// Covers the marked cells with as few rectangles as stacking equal runs allows.
export function rectangles(
  rows: number,
  columns: number,
  marked: (row: number, column: number) => boolean,
): Box[] {
  const done: Box[] = [];
  let open: Box[] = [];
  for (let row = 0; row < rows; row++) {
    const next: Box[] = [];
    for (let column = 0; column < columns; column++) {
      if (!marked(row, column)) continue;
      const column1 = column;
      while (column + 1 < columns && marked(row, column + 1)) column++;
      const above = open.find((box) => box.column1 === column1 && box.column2 === column);
      next.push(
        above ? { ...above, row2: row } : { row1: row, row2: row, column1, column2: column },
      );
    }
    done.push(
      ...open.filter(
        (box) =>
          !next.some(
            (item) =>
              item.row1 === box.row1 &&
              item.column1 === box.column1 &&
              item.column2 === box.column2,
          ),
      ),
    );
    open = next;
  }
  return [...done, ...open];
}

export type EditGuard = {
  // Throws when the caller would overwrite cells it has not seen as they are now.
  readonly check: (
    sheet: string,
    before: CellGrid,
    marked: (r: number, c: number) => boolean,
  ) => void;
  readonly wrote: (after: CellGrid, written: (r: number, c: number) => boolean) => void;
  readonly moved: (change: Moving) => void;
};
// An op after which cells are somewhere else.
export type Moving =
  | {
      readonly kind: "shift";
      readonly sheet: string;
      readonly axis: "rows" | "columns";
      readonly box: Box;
      readonly operation: "insert" | "delete";
    }
  | { readonly kind: "rename"; readonly from: string; readonly to: string };

// Called with a step and its place in the edit, before it is made and when more is known.
export type RecordStep = (index: number, step: DoneStep) => Promise<void>;

// Applies one list of operations to one workbook, in order, all or nothing.
export class ExcelEdit {
  readonly done: DoneStep[] = [];
  readonly summary: EditSummary = {
    places: [],
    notes: [],
    cells: 0,
    formulas: 0,
    replacedFormulas: 0,
    clearedFormulas: 0,
  };
  // Steps that could neither be completed nor taken back. They stay revertible.
  stuck: ReadonlyArray<DoneStep> = [];
  // Whether a dry run passed an op after which cells would be somewhere else.
  private displaced = false;
  private sheets: ExcelLiveSheet[] = [];
  private names: NamedRange[] = [];
  private readonly access: ExcelBooksAccess;
  private readonly book: string;
  private readonly guard: EditGuard;
  private readonly dryRun: boolean;
  private readonly record: RecordStep;

  constructor(
    access: ExcelBooksAccess,
    book: string,
    guard: EditGuard,
    dryRun: boolean,
    record: RecordStep = async () => {},
  ) {
    this.access = access;
    this.book = book;
    this.guard = guard;
    this.dryRun = dryRun;
    this.record = record;
  }

  // Changes the workbook. What reverses the change is recorded before it is made, so a server
  // that stops in the middle leaves something to revert.
  private async perform(step: DoneStep, change: () => Promise<unknown>, partly = false) {
    await this.record(this.done.length, step);
    if (partly) this.done.push(step);
    try {
      await change();
    } catch (cause) {
      if (!partly && unanswered(cause)) this.done.push(step);
      throw cause;
    }
    if (!partly) this.done.push(step);
  }

  async run(ops: ReadonlyArray<ExcelEditOp>, sheets: ReadonlyArray<ExcelLiveSheet>): Promise<void> {
    this.sheets = [...sheets];
    this.names = await this.access.names(this.book);
    this.validate(ops);
    await this.requireOpen();
    try {
      for (const [index, op] of ops.entries()) {
        try {
          await this.step(op);
        } catch (cause) {
          if (ops.length === 1 || !(cause instanceof Error) || !("reason" in cause)) throw cause;
          throw externalDebugFailure(
            (cause as ReturnType<typeof externalDebugFailure>).reason,
            `Op ${index + 1} (${op.op}): ${cause.message}`.slice(0, 2000),
          );
        }
      }
      if (ops.length > 1) await this.settle();
    } catch (cause) {
      if (this.done.length === 0) throw cause;
      const { left, failed } = await undoSteps(this.access, this.book, this.done, true);
      this.stuck = failed;
      const reason = cause instanceof Error ? cause.message : "The edit failed.";
      const timedOut = cause instanceof Error && "reason" in cause && cause.reason === "timeout";
      throw externalDebugFailure(
        "invalid_command",
        left.length
          ? `${reason} Part of the edit could NOT be taken back: ${left.slice(0, 10).join("; ")}.`.slice(
              0,
              3000,
            )
          : `${reason} ${timedOut ? "Every other step was taken back." : "Nothing was changed."}`,
      );
    }
  }

  // Reads what was written once more, now that every op has run: later ops change the results of
  // earlier ones, and move them.
  private async settle() {
    for (const [index, item] of this.written.entries()) {
      const { row, column, formulas } = item.after;
      const box = boxOf(row, column, formulas.length, formulas[0]?.length ?? 0);
      const after = await this.access.read(this.book, item.sheet, box);
      this.written[index] = { ...item, after };
    }
  }
  private moved(change: Moving) {
    this.guard.moved(change);
    this.written.splice(
      0,
      this.written.length,
      ...this.written.flatMap((item) => {
        if (change.kind === "rename")
          return [item.sheet === change.from ? { ...item, sheet: change.to } : item];
        if (item.sheet !== change.sheet) return [item];
        const parts = (grid: CellGrid) =>
          shiftGrid(grid, change.axis, change.box, change.operation);
        const after = parts(item.after);
        return parts(item.before).map((before, i) => ({
          sheet: item.sheet,
          before,
          after: after[i]!,
        }));
      }),
    );
  }

  // Excel answers a reference to a workbook it does not have open by asking for the file.
  private async requireOpen() {
    if (!this.external.size) return;
    const { books } = await this.access.books();
    for (const name of this.external)
      if (!books.some((book) => book.name.toLowerCase() === name.toLowerCase()))
        throw invalid(`A formula reads "${name}", which is not open. Ask the user to open it.`);
  }
  private readonly external = new Set<string>();

  // Everything that can be wrong without asking Excel, before the first write.
  private validate(ops: ReadonlyArray<ExcelEditOp>) {
    const known = new Set(this.sheets.map((sheet) => sheet.name.toLowerCase()));
    const online = new Set<string>();
    const formula = (value: CellValue, where: string) => {
      if (!isFormula(value)) return;
      let depth = 0;
      for (const token of tokenizeFormula(value)) {
        if (token.type === "open") depth++;
        else if (token.type === "close") depth--;
        else if (
          token.type === "unknown" ||
          (token.type === "string" && !/"$/.test(token.text.slice(1)))
        )
          throw invalid(
            `${where}: ${value.slice(0, 200)} is not a formula Excel can read, at ${token.text.slice(0, 20)}.`,
          );
        else if (token.type === "function" && ONLINE.test(token.text))
          online.add(token.text.replace(/^.*\./, "").toUpperCase());
        else if (token.type === "reference" && token.reference.book !== null)
          this.external.add(token.reference.book.replace(/^.*\[|\]$/g, ""));
        else if (token.type === "reference")
          for (const name of [token.reference.sheet, token.reference.sheetEnd])
            if (name !== null && !known.has(name.toLowerCase()))
              throw invalid(
                `${where}: ${value.slice(0, 200)} names a sheet that does not exist, "${name}".`,
              );
        if (depth < 0) break;
      }
      if (depth !== 0)
        throw invalid(`${where}: ${value.slice(0, 200)} has unbalanced parentheses.`);
    };
    let cells = 0;
    for (const op of ops) {
      if (op.op === "addSheet") known.add(op.sheet.toLowerCase());
      else if (op.op === "renameSheet") {
        known.delete(op.sheet.toLowerCase());
        known.add(op.to.toLowerCase());
      } else if (op.op === "set") {
        const width = op.rows[0]?.length ?? 0;
        if (width === 0 || op.rows.some((row) => row.length !== width))
          throw invalid(
            "rows must hold at least one cell, and every row the same number of cells.",
          );
        cells += width * op.rows.length;
        for (const row of op.rows) for (const cell of row) formula(cell, op.range);
      } else if (op.op === "fill") formula(op.value, op.range);
    }
    if (online.size)
      this.summary.notes.push(
        `Goes online whenever Excel calculates it: ${[...online].join(", ")}.`,
      );
    if (cells > MAX_EDIT_CELLS)
      throw externalDebugFailure("too_large", `Change at most ${MAX_EDIT_CELLS} cells at a time.`);
  }

  private find(range: string): Located {
    const located = locate(range, this.sheets, this.names);
    if (located.sheet.protected)
      throw invalid(`"${located.sheet.name}" is protected. Ask the user to unprotect it.`);
    return located;
  }
  private target(range: string): { readonly sheet: string; readonly box: Box } {
    const located = this.find(range);
    const box = located.kind === "cells" ? located.box : clipToUsed(located);
    if (boxCells(box) > MAX_EDIT_CELLS)
      throw externalDebugFailure("too_large", `Change at most ${MAX_EDIT_CELLS} cells at a time.`);
    return { sheet: located.sheet.name, box };
  }
  private async current(sheet: string, box: Box): Promise<CellGrid> {
    // A dry run has neither added nor renamed the sheets it talks about.
    if (this.dryRun && this.added.has(sheet)) return blank(sheet, box);
    const real = this.dryRun ? (this.renamed.get(sheet) ?? sheet) : sheet;
    return { ...(await this.access.read(this.book, real, box)), name: sheet };
  }
  private readonly added = new Set<string>();
  private readonly renamed = new Map<string, string>();

  private async step(op: ExcelEditOp): Promise<void> {
    switch (op.op) {
      case "set": {
        const { sheet, box } = this.target(op.range);
        const rows = op.rows.length;
        const columns = op.rows[0]!.length;
        const given = boxOf(box.row1, box.column1, rows, columns);
        if (boxCells(box) > 1 && (box.row2 !== given.row2 || box.column2 !== given.column2))
          throw invalid(
            `rows is ${rows} x ${columns}, but ${op.range} is ${box.row2 - box.row1 + 1} x ${box.column2 - box.column1 + 1}. Give the top-left cell alone to use the size of rows.`,
          );
        return this.write(sheet, given, (r, c) => {
          const value = op.rows[r]![c]!;
          return value === null ? null : enteredCell(value);
        });
      }
      case "fill": {
        const { sheet, box } = this.target(op.range);
        const value = op.value;
        if (isFormula(value))
          return this.write(sheet, box, (r, c) => {
            const formula = shiftFormula(value, r, c);
            return { content: formula, wire: formula };
          });
        const cell = enteredCell(value);
        return this.write(sheet, box, () => cell);
      }
      case "clear": {
        const { sheet, box } = this.target(op.range);
        return this.write(sheet, box, () => ({ content: null, wire: "" }));
      }
      case "copy": {
        const from = this.target(op.from);
        const to = this.target(op.to);
        const source = await this.current(from.sheet, from.box);
        const height = source.formulas.length;
        const width = source.formulas[0]?.length ?? 0;
        const box =
          boxCells(to.box) === 1 ? boxOf(to.box.row1, to.box.column1, height, width) : to.box;
        return this.write(to.sheet, box, (r, c) => {
          const fromRow = r % height;
          const fromColumn = c % width;
          // A spilled result has no formula of its own, so its value is what there is to copy.
          const content =
            source.formulas[fromRow]![fromColumn] ?? source.values[fromRow]![fromColumn] ?? null;
          if (!isFormula(content)) return { content, wire: wireValue(content) };
          const formula = shiftFormula(
            content,
            box.row1 + r - (from.box.row1 + fromRow),
            box.column1 + c - (from.box.column1 + fromColumn),
          );
          return { content: formula, wire: formula };
        });
      }
      case "format":
        return this.format(op);
      case "insert":
      case "delete":
        return this.shift(op);
      case "addSheet": {
        this.requireFree(op.sheet);
        if (!this.dryRun)
          await this.perform({ kind: "addSheet", sheet: op.sheet }, () =>
            this.access.call("Excel.sheet", { book: this.book, operation: "add", name: op.sheet }),
          );
        this.added.add(op.sheet);
        this.sheets.push({ name: op.sheet, used: "", visible: true, protected: false });
        this.summary.places.push(`new sheet ${quoteSheet(op.sheet)}`);
        return;
      }
      case "renameSheet": {
        const sheet = this.sheets.find(
          (item) => item.name.toLowerCase() === op.sheet.toLowerCase(),
        );
        if (!sheet)
          throw externalDebugFailure("target_missing", `There is no sheet "${op.sheet}".`);
        if (sheet.name.toLowerCase() !== op.to.toLowerCase()) this.requireFree(op.to);
        if (!this.dryRun) {
          await this.perform({ kind: "renameSheet", from: sheet.name, to: op.to }, () =>
            this.access.call("Excel.sheet", {
              book: this.book,
              operation: "rename",
              sheet: sheet.name,
              name: op.to,
            }),
          );
          this.moved({ kind: "rename", from: sheet.name, to: op.to });
        }
        this.renamed.set(op.to, this.renamed.get(sheet.name) ?? sheet.name);
        this.sheets = this.sheets.map((item) => (item === sheet ? { ...item, name: op.to } : item));
        this.names = await this.access.names(this.book);
        this.summary.places.push(`${quoteSheet(sheet.name)} renamed ${quoteSheet(op.to)}`);
        return;
      }
      case "name": {
        const before = this.names.find((item) => item.name.toLowerCase() === op.name.toLowerCase());
        const refersTo =
          op.refersTo === null || op.refersTo.startsWith("=") ? op.refersTo : `=${op.refersTo}`;
        if (refersTo !== null) {
          const reference = tokenizeFormula(refersTo)[0];
          if (reference?.type === "reference" && reference.reference.sheet === null)
            throw invalid(`refersTo must name its sheet, as in Sheet1!$B$2.`);
        }
        if (!this.dryRun) {
          const step = { kind: "name" as const, name: op.name, before: before?.refersTo ?? null };
          await this.perform(step, () =>
            this.access.call("Excel.name", { book: this.book, name: op.name, refersTo }),
          );
          this.names = await this.access.names(this.book);
          this.done[this.done.length - 1] = { ...step, after: refersToOf(this.names, op.name) };
        }
        this.summary.places.push(refersTo === null ? `name ${op.name} deleted` : `name ${op.name}`);
        return;
      }
      case "chart": {
        const data = this.target(op.range);
        const at = op.at === undefined ? null : this.target(op.at);
        const sheet = at?.sheet ?? data.sheet;
        const anchor = at?.box ?? boxOf(data.box.row1, data.box.column2 + 2, 1, 1);
        if (!this.dryRun) {
          if ((await chartsOn(this.access, this.book, sheet)).includes(op.name))
            throw invalid(`A chart named "${op.name}" already exists on ${quoteSheet(sheet)}.`);
          await this.perform({ kind: "chart", sheet, name: op.name }, () =>
            this.access.call("Excel.chart", {
              book: this.book,
              sheet,
              operation: "create",
              name: op.name,
              type: op.type,
              sourceSheet: data.sheet,
              source: placeText("S", data.box).slice(2),
              at: placeText("S", anchor).slice(2),
              ...(op.title === undefined ? {} : { title: op.title }),
            }),
          );
        }
        this.summary.places.push(`chart ${op.name} on ${quoteSheet(sheet)}`);
        return;
      }
    }
  }

  private requireFree(name: string) {
    if (this.sheets.some((sheet) => sheet.name.toLowerCase() === name.toLowerCase()))
      throw invalid(`A sheet named "${name}" already exists.`);
  }

  private async write(
    sheet: string,
    box: Box,
    cell: (row: number, column: number) => { content: CellValue; wire: Wire } | null,
  ): Promise<void> {
    const rows = box.row2 - box.row1 + 1;
    const columns = box.column2 - box.column1 + 1;
    const before = await this.current(sheet, box);
    const want = before.formulas.map((line, r) =>
      line.map((old, c) => cell(r, c) ?? { content: old, wire: null }),
    );
    const written = (r: number, c: number) => want[r]![c]!.wire !== null;
    const changes = (r: number, c: number) =>
      written(r, c) && !sameContent(want[r]![c]!.content, before.formulas[r]![c]!);
    if (!this.displaced) this.guard.check(sheet, before, changes);
    // Writing into a spilled result breaks the formula it comes from, which is not in this cell.
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < columns; c++)
        if (
          changes(r, c) &&
          before.formulas[r]![c] === null &&
          before.values[r]![c] !== null &&
          !before.formulas
            .slice(0, r + 1)
            .some((line, y) =>
              line.slice(0, c + 1).some((old, x) => isFormula(old) && changes(y, x)),
            )
        )
          throw invalid(
            `${placeText(sheet, boxOf(box.row1 + r, box.column1 + c, 1, 1))} shows a result that spills from a formula above or to the left of it. Change or clear that formula first.`,
          );

    let changed = 0;
    let numberlike: string | null = null;
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < columns; c++) {
        if (!changes(r, c)) continue;
        changed++;
        const next = want[r]![c]!.content;
        if (isFormula(next)) this.summary.formulas++;
        else if (isFormula(before.formulas[r]![c]))
          this.summary[next === null ? "clearedFormulas" : "replacedFormulas"]++;
        if (typeof next === "string" && !isFormula(next) && converts(next))
          numberlike ??= `${JSON.stringify(String(next).slice(0, 40))} in ${placeText(sheet, boxOf(box.row1 + r, box.column1 + c, 1, 1))}`;
      }
    if (numberlike !== null)
      this.summary.notes.push(
        `Stored as text: ${numberlike}. For a value Excel can calculate with, send a number (0.1 for 10%) and set its numberFormat.`,
      );
    this.summary.cells += changed;
    this.summary.places.push(placeText(sheet, box));
    if (this.dryRun || changed === 0) return;

    const blocks = rectangles(rows, columns, changes);
    if (blocks.length > MAX_WRITES)
      throw invalid("That changes too many scattered cells at once. Write whole blocks instead.");
    const send = async (part: Box, value: (r: number, c: number) => Wire) =>
      this.access.write(
        this.book,
        sheet,
        boxOf(
          box.row1 + part.row1,
          box.column1 + part.column1,
          part.row2 - part.row1 + 1,
          part.column2 - part.column1 + 1,
        ),
        Array.from({ length: part.row2 - part.row1 + 1 }, (_, r) =>
          Array.from({ length: part.column2 - part.column1 + 1 }, (_, c) =>
            value(part.row1 + r, part.column1 + c),
          ),
        ),
      );
    // Text is the only thing here that Excel never gives a number format of its own.
    const formatted = want.some((line, r) =>
      line.some(
        (item, c) =>
          changes(r, c) &&
          (isFormula(item.content) ||
            isFormula(before.formulas[r]![c]) ||
            (typeof item.content === "number" && typeof item.wire === "string")),
      ),
    );
    const formats = formatted ? await numberFormats(this.access, this.book, sheet, box) : undefined;
    const step = {
      kind: "cells" as const,
      sheet,
      row: box.row1,
      column: box.column1,
      before: before.formulas,
      after: want.map((line) => line.map((item) => item.content)),
      ...(formats === undefined ? {} : { formats: { before: formats } }),
    };
    await this.perform(
      step,
      async () => {
        for (const part of blocks) await send(part, (r, c) => want[r]![c]!.wire as Wire);
      },
      true,
    );

    let after = await this.access.read(this.book, sheet, box);
    // Text Excel still turned into a number or date is sent again, marked as text.
    const converted = (r: number, c: number) => {
      const [sent, got] = [want[r]![c]!.content, after.formulas[r]![c]!];
      return (
        changes(r, c) &&
        typeof sent === "string" &&
        !isFormula(sent) &&
        typeof got !== "string" &&
        got !== null
      );
    };
    const again = rectangles(rows, columns, converted);
    if (again.length) {
      for (const part of again)
        await send(part, (r, c) => `'${String(want[r]![c]!.content).replace(/^'/, "")}`);
      after = await this.access.read(this.book, sheet, box);
    }
    let respelled = 0;
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < columns; c++) {
        if (!changes(r, c)) continue;
        const sent = want[r]![c]!.content;
        const got = after.formulas[r]![c]!;
        if (sameContent(sent, got)) continue;
        // A date goes in as text, and the 1904 calendar counts the same day 1,462 lower.
        if (
          typeof sent === "number" &&
          typeof want[r]![c]!.wire === "string" &&
          typeof got === "number" &&
          Math.abs(sent - got - 1462) < 1e-6
        )
          continue;
        // Excel drops a formula it cannot parse, and the one that was there stays.
        if (isFormula(sent) && isFormula(got) && !sameContent(got, before.formulas[r]![c]!)) {
          respelled++;
          continue;
        }
        const where = placeText(sheet, boxOf(box.row1 + r, box.column1 + c, 1, 1));
        const why = !isFormula(sent)
          ? "It may be part of a merged cell or a spilled range."
          : typeof got === "string" && got.startsWith("'=")
            ? "The cell is formatted as Text; set its numberFormat to General first."
            : "Excel refused the formula. Check its syntax and function names.";
        throw invalid(
          `Excel did not store ${showContent(sent).slice(0, 300) || "a blank"} in ${where}; it holds ${showContent(got).slice(0, 200) || "nothing"}. ${why}`,
        );
      }
    if (respelled)
      this.summary.notes.push(`Excel rewrote ${respelled} formulas in its own spelling.`);
    this.guard.wrote(after, written);
    this.written.push({ sheet, before, after });
    this.sheets = this.sheets.map((item) => {
      if (item.name !== sheet) return item;
      const used = usedBox(item) ?? box;
      const grown = {
        row1: Math.min(used.row1, box.row1),
        column1: Math.min(used.column1, box.column1),
        row2: Math.max(used.row2, box.row2),
        column2: Math.max(used.column2, box.column2),
      };
      return { ...item, used: placeText("S", grown).slice(2) };
    });
    const became = formats && (await numberFormats(this.access, this.book, sheet, box));
    this.done[this.done.length - 1] = {
      ...step,
      after: after.formulas,
      ...(formats && became ? { formats: { before: formats, after: became } } : {}),
      used: this.sheets.find((item) => item.name === sheet)?.used ?? "",
    };
  }
  // What each write left behind, for the report.
  readonly written: Array<{ sheet: string; before: CellGrid; after: CellGrid }> = [];

  private async format(op: Extract<ExcelEditOp, { op: "format" }>): Promise<void> {
    const { sheet, box } = this.target(op.range);
    const { op: _, range: __, columnWidth, ...style } = op;
    const props = [
      ...Object.keys(style).filter((name) => style[name as keyof typeof style] !== undefined),
      ...(columnWidth === undefined ? [] : ["columnWidth"]),
    ];
    if (props.length === 0) throw invalid("format needs at least one property to set.");
    this.summary.places.push(`${placeText(sheet, box)} format`);
    if (this.dryRun) return;
    const fresh = this.added.has(sheet);
    const before = fresh ? {} : compact(await this.access.style(this.book, sheet, box, props));
    const lost = fresh ? [] : props.filter((name) => !(name in before));
    if (lost.length)
      this.summary.notes.push(
        `Reverting will not restore the earlier ${lost.join(", ")} of ${placeText(sheet, box)}: too many cells to record.`,
      );
    const step = { kind: "format" as const, sheet, box, before, lost };
    await this.perform(
      step,
      () =>
        this.access.call("Excel.format", {
          book: this.book,
          sheet,
          address: boxAddress(box),
          ...style,
          ...(columnWidth === "auto"
            ? { autofit: true }
            : columnWidth === undefined
              ? {}
              : { columnWidth }),
        }),
      true,
    );
    const kept = Object.keys(before);
    if (!kept.length) return;
    // Every cell has the same now, so one tells what Excel made of it. Widths can differ.
    const one = boxOf(box.row1, box.column1, 1, 1);
    const same = kept.filter((name) => name !== "columnWidth");
    const after = {
      ...(same.length ? await this.access.style(this.book, sheet, one, same) : {}),
      ...("columnWidth" in before
        ? compact(await this.access.style(this.book, sheet, box, ["columnWidth"]))
        : {}),
    };
    this.done[this.done.length - 1] = { ...step, after };
  }

  private async shift(op: Extract<ExcelEditOp, { op: "insert" | "delete" }>): Promise<void> {
    const located = this.find(op.range);
    if (located.kind !== "rows" && located.kind !== "columns")
      throw invalid(
        "Insert and delete take whole rows (Sheet1!5:7) or whole columns (Sheet1!C:D).",
      );
    const axis = located.kind;
    const sheet = located.sheet.name;
    const used = usedBox(located.sheet);
    const lost = used && op.op === "delete" ? overlap(used, located.box) : null;
    this.summary.places.push(
      `${bandText(quoteSheet(sheet), axis, located.box)} ${op.op === "insert" ? "inserted" : "deleted"}`,
    );
    let removed: CellGrid | null = null;
    let formats: PerCell | undefined;
    let readers: Moved[] = [];
    if (op.op === "delete") {
      if (lost) {
        if (boxCells(lost) > MAX_EDIT_CELLS)
          throw externalDebugFailure(
            "too_large",
            `Delete at most ${MAX_EDIT_CELLS} used cells at a time.`,
          );
        removed = await this.current(sheet, lost);
        if (!this.displaced) this.guard.check(sheet, removed, () => true);
        this.summary.cells += removed.formulas.flat().filter((cell) => cell !== null).length;
        if (!this.dryRun) formats = await numberFormats(this.access, this.book, sheet, lost, 300);
      }
      readers = await this.readersOf(sheet, located.box);
      if (!this.dryRun)
        this.summary.notes.push(
          `Reverting restores the deleted cells and the formulas that read them, but not their ${lost && !formats ? "formatting" : "fonts, fills, sizes"}, charts or comments.`,
        );
      if (readers.length)
        this.summary.notes.push(`${readers.length} formulas elsewhere read the deleted cells.`);
    }
    if (this.dryRun) {
      if (!this.displaced)
        this.summary.notes.push(
          "A dry run moves nothing, so what it says of later ops assumes that cells are still where they are now.",
        );
      this.displaced = true;
      return;
    }
    const names = this.names;
    const step = {
      kind: "shift" as const,
      operation: op.op,
      sheet,
      axis,
      box: located.box,
      removed: removed && {
        row: removed.row,
        column: removed.column,
        cells: removed.formulas,
        ...(formats === undefined ? {} : { formats }),
      },
      moved: readers,
      names: op.op === "delete" ? intact(names) : [],
      used: located.sheet.used,
    };
    await this.perform({ ...step, unsure: true }, () =>
      this.access.call("Excel.shift", {
        book: this.book,
        sheet,
        address: placeText(
          "S",
          axis === "rows"
            ? { ...located.box, column1: 1, column2: 1 }
            : { ...located.box, row1: 1, row2: 1 },
        ).slice(2),
        operation: op.op,
        axis,
      }),
    );
    this.done[this.done.length - 1] = step;
    this.moved({ kind: "shift", sheet, axis, box: located.box, operation: op.op });
    this.names = await this.access.names(this.book);
    this.sheets = await this.access.sheets(this.book);
    const moved: Moved[] = [];
    // One at a time: a hundred questions at once would be refused, with the cells already gone.
    for (const cell of readers) {
      const at = afterDelete(cell, sheet, axis, located.box);
      const now = await this.access.read(this.book, cell.sheet, boxOf(at.row, at.column, 1, 1));
      moved.push({ ...cell, after: now.formulas[0]?.[0] ?? null });
    }
    const line = op.op === "delete" ? lineAt(axis, located.box, this.sheets, sheet) : null;
    const next = line && (await this.access.read(this.book, sheet, line));
    const settled: DoneStep = {
      ...step,
      moved,
      names: step.names.flatMap((name) => {
        const now = refersToOf(this.names, name.name);
        return now === name.refersTo ? [] : [{ ...name, after: now }];
      }),
      next: next && { row: next.row, column: next.column, cells: next.formulas },
    };
    this.done[this.done.length - 1] = settled;
    await this.record(this.done.length - 1, settled);
  }

  // Formulas outside the band that read any of it: deleting the band changes what they say.
  private async readersOf(sheet: string, box: Box): Promise<Moved[]> {
    const grids: CellGrid[] = [];
    let cells = 0;
    for (const item of this.sheets) {
      const used = usedBox(item);
      if (!used || (this.dryRun && this.added.has(item.name))) continue;
      cells += boxCells(used);
      if (cells > 500_000)
        throw externalDebugFailure(
          "too_large",
          "This workbook is too large to record what a deletion would break. Clear the cells instead, or ask the user to delete them in Excel.",
        );
      grids.push(await this.current(item.name, used));
    }
    const found = new WorkbookModel(grids, this.names).readers(sheet, box);
    if (found.length > 400)
      throw invalid(
        `${found.length} formulas read those cells. Repoint them first, or clear the cells instead.`,
      );
    return found.map((cell) => ({ ...cell, before: cell.formula, after: null }));
  }
}

const blank = (sheet: string, box: Box): CellGrid => {
  const rows = Array.from({ length: box.row2 - box.row1 + 1 }, () =>
    Array.from({ length: box.column2 - box.column1 + 1 }, (): CellValue => null),
  );
  return { name: sheet, row: box.row1, column: box.column1, formulas: rows, values: rows };
};

const intact = (names: ReadonlyArray<NamedRange>) =>
  names.filter((name) => !name.refersTo.includes("#REF!"));

const refersToOf = (names: ReadonlyArray<NamedRange>, name: string) =>
  names.find((item) => item.name.toLowerCase() === name.toLowerCase())?.refersTo ?? null;

const FORMAT_READS = 60;
const at = (values: PerCell, index: number) =>
  values.length === 1 ? values[0]! : (values[index] ?? null);
const compact = (found: Readonly<Record<string, PerCell>>): Record<string, PerCell> =>
  Object.fromEntries(
    Object.entries(found).map(([name, values]) => [
      name,
      values.every((value) => value === values[0]) ? values.slice(0, 1) : values,
    ]),
  );
// Undefined when they vary too much to read.
export const numberFormats = async (
  access: ExcelBooksAccess,
  book: string,
  sheet: string,
  box: Box,
  reads = FORMAT_READS,
): Promise<PerCell | undefined> =>
  compact(await access.style(book, sheet, box, ["numberFormat"], reads)).numberFormat;

const chartsOn = async (access: ExcelBooksAccess, book: string, sheet: string) =>
  array((await access.call("Excel.chart", { book, sheet, operation: "list" })).charts);

// The first row, or column, of a band, as far as the sheet is used. Enough to recognise it by.
function lineAt(
  axis: "rows" | "columns",
  box: Box,
  sheets: ReadonlyArray<ExcelLiveSheet>,
  name: string,
): Box | null {
  const sheet = sheets.find((item) => item.name === name);
  const used = sheet ? usedBox(sheet) : null;
  const line = used && overlap(used, { ...band(axis, box), ...first(axis, box) });
  return (
    line && {
      ...line,
      row2: Math.min(line.row2, line.row1 + 199),
      column2: Math.min(line.column2, line.column1 + 199),
    }
  );
}
const first = (axis: "rows" | "columns", box: Box) =>
  axis === "rows" ? { row2: box.row1 } : { column2: box.column1 };

const afterDelete = (
  cell: { readonly sheet: string; readonly row: number; readonly column: number },
  sheet: string,
  axis: "rows" | "columns",
  box: Box,
) => {
  const same = cell.sheet === sheet;
  return {
    row:
      same && axis === "rows" && cell.row > box.row2
        ? cell.row - (box.row2 - box.row1 + 1)
        : cell.row,
    column:
      same && axis === "columns" && cell.column > box.column2
        ? cell.column - (box.column2 - box.column1 + 1)
        : cell.column,
  };
};

// Whether rows or columns were inserted or deleted since a step was written, so that its cells
// are no longer at their addresses: the used range changed size, and from the first cell that
// differs on, the contents are found that many rows or columns further.
async function displaced(
  access: ExcelBooksAccess,
  book: string,
  step: Extract<DoneStep, { kind: "cells" }>,
  changed: ReadonlyArray<readonly [number, number]>,
  conflicts: ReadonlyArray<readonly [number, number]>,
): Promise<boolean> {
  const was = parsePlace(step.used ?? "")?.box;
  const sheet = was && (await access.sheets(book)).find((item) => item.name === step.sheet);
  const is = sheet && usedBox(sheet);
  if (!was || !is) return false;
  for (const [axis, by] of [
    [0, is.row2 - was.row2],
    [1, is.column2 - was.column2],
  ] as const) {
    if (by === 0) continue;
    const start = conflicts.reduce((least, cell) => Math.min(least, cell[axis]), Infinity);
    const from = by > 0 ? start : start - by;
    const tail = changed.filter((cell) => cell[axis] >= from);
    if (tail.length < 2) continue;
    const rows = step.after.length;
    const columns = step.after[0]!.length;
    const area =
      axis === 0
        ? boxOf(step.row + from + by, step.column, rows - from, columns)
        : boxOf(step.row, step.column + from + by, rows, columns - from);
    const now = await access.read(book, step.sheet, area);
    const found = tail.every(([r, c]) => {
      const sent = step.after[r]![c]!;
      const got = now.formulas[axis === 0 ? r - from : r]?.[axis === 1 ? c - from : c] ?? null;
      return sameContent(sent, got) || (isFormula(sent) && isFormula(got) && sameShape(sent, got));
    });
    if (found && tail.some(([r, c]) => step.after[r]![c] !== null)) return true;
  }
  return false;
}

// Cells that were changed since, by the user or another edit, and that no step may overwrite.
// Undoing an insert, a deletion or a renamed sheet moves them.
class Kept {
  private cells: Array<{ sheet: string; row: number; column: number; told: boolean }> = [];
  find(sheet: string, row: number, column: number) {
    return this.cells.find(
      (cell) => cell.sheet === sheet && cell.row === row && cell.column === column,
    );
  }
  add(sheet: string, row: number, column: number, told: boolean) {
    this.cells.push({ sheet, row, column, told });
  }
  renamed(from: string, to: string) {
    for (const cell of this.cells) if (cell.sheet === from) cell.sheet = to;
  }
  shifted(sheet: string, axis: "rows" | "columns", box: Box, operation: "insert" | "delete") {
    const [first, last] = axis === "rows" ? [box.row1, box.row2] : [box.column1, box.column2];
    const key = axis === "rows" ? "row" : "column";
    for (const cell of this.cells)
      if (cell.sheet === sheet && cell[key] >= first)
        cell[key] += operation === "insert" ? last - first + 1 : first - last - 1;
  }
}

const writeFormats = async (
  access: ExcelBooksAccess,
  book: string,
  sheet: string,
  box: Box,
  name: string,
  wanted: (row: number, column: number) => CellValue,
) => {
  const rows = box.row2 - box.row1 + 1;
  const columns = box.column2 - box.column1 + 1;
  const distinct = new Set<CellValue>();
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) distinct.add(wanted(r, c));
  distinct.delete(null);
  for (const value of distinct)
    for (const part of rectangles(rows, columns, (r, c) => wanted(r, c) === value))
      await access.call("Excel.format", {
        book,
        sheet,
        address: placeText("S", inside(box, part)).slice(2),
        [name]: value,
      });
};
const inside = (box: Box, part: Box) =>
  boxOf(
    box.row1 + part.row1,
    box.column1 + part.column1,
    part.row2 - part.row1 + 1,
    part.column2 - part.column1 + 1,
  );

const someOf = (sheet: string, box: Box, cells: ReadonlyArray<readonly [number, number]>) =>
  `${cells
    .slice(0, 5)
    .map(([r, c]) => placeText(sheet, boxOf(box.row1 + r, box.column1 + c, 1, 1)))
    .join(", ")}${cells.length > 5 ? ` and ${cells.length - 5} more` : ""}`;

// Puts `before` back wherever the workbook still holds `after`. Anything else was changed
// since, and is reported instead of overwritten.
async function restoreCells(
  access: ExcelBooksAccess,
  book: string,
  step: Extract<DoneStep, { kind: "cells" }>,
  partial: boolean,
  left: string[],
  kept: Kept,
) {
  const rows = step.before.length;
  const columns = step.before[0]?.length ?? 0;
  const box = boxOf(step.row, step.column, rows, columns);
  const now = await access.read(book, step.sheet, box);
  const conflicts: Array<readonly [number, number]> = [];
  const changed: Array<readonly [number, number]> = [];
  // What a cell already held before this step, though this step changed it.
  const early: Array<readonly [number, number]> = [];
  const mine = (r: number, c: number) => {
    const [before, after, current] = [
      step.before[r]![c]!,
      step.after[r]![c]!,
      now.formulas[r]![c]!,
    ];
    if (sameContent(before, after) && !step.force) return false;
    const other = partial ? undefined : kept.find(step.sheet, step.row + r, step.column + c);
    if (other) {
      if (!other.told && !sameContent(before, current)) {
        other.told = true;
        conflicts.push([r, c]);
      }
      return false;
    }
    changed.push([r, c]);
    if (sameContent(before, current)) {
      if (!partial && !step.tried && !step.force) early.push([r, c]);
      return false;
    }
    // A write that broke off halfway leaves cells in forms nobody asked for.
    if (sameContent(after, current) || partial || step.force) return true;
    conflicts.push([r, c]);
    return false;
  };
  const blocks = rectangles(rows, columns, mine);
  if (conflicts.length && (await displaced(access, book, step, changed, conflicts)))
    throw invalid(
      "rows or columns were inserted or deleted there since, so these cells are somewhere else now. Undo that in Excel first",
    );
  for (const [r, c] of conflicts)
    if (!kept.find(step.sheet, step.row + r, step.column + c))
      kept.add(step.sheet, step.row + r, step.column + c, true);
  for (const [r, c] of early) kept.add(step.sheet, step.row + r, step.column + c, false);

  const restored = new Set<number>();
  for (const part of blocks)
    for (let r = part.row1; r <= part.row2; r++)
      for (let c = part.column1; c <= part.column2; c++) restored.add(r * columns + c);
  // Formulas bring a number format with them when they go back, too.
  const everywhere = step.formats !== undefined && step.formats.after === undefined;
  const formulas = [...restored].some((index) =>
    isFormula(step.before[Math.floor(index / columns)]![index % columns]),
  );
  const styled = everywhere || (restored.size > 0 && (step.formats !== undefined || formulas));
  const were = styled ? await numberFormats(access, book, step.sheet, box) : undefined;
  for (const part of blocks)
    await access.write(
      book,
      step.sheet,
      inside(box, part),
      Array.from({ length: part.row2 - part.row1 + 1 }, (_, r) =>
        Array.from({ length: part.column2 - part.column1 + 1 }, (_, c) =>
          wireValue(step.before[part.row1 + r]![part.column1 + c]!),
        ),
      ),
    );
  if (styled) {
    const are = await numberFormats(access, book, step.sheet, box);
    const { before, after } = step.formats ?? {};
    await writeFormats(access, book, step.sheet, box, "numberFormat", (r, c) => {
      const index = r * columns + c;
      if (!everywhere && !restored.has(index)) return null;
      const was = were ? at(were, index) : null;
      const untouched = partial || after === undefined || was === null || was === at(after, index);
      const wanted = before && untouched ? at(before, index) : was;
      return are && at(are, index) === wanted ? null : wanted;
    });
  }
  if (conflicts.length)
    left.push(
      `${someOf(step.sheet, box, conflicts)} changed since and ${conflicts.length === 1 ? "was" : "were"} left alone`,
    );
  if (!blocks.length) return;
  const check = await access.read(book, step.sheet, box);
  const wrong = blocks.find((part) => {
    for (let r = part.row1; r <= part.row2; r++)
      for (let c = part.column1; c <= part.column2; c++)
        if (!sameContent(step.before[r]![c]!, check.formulas[r]![c]!)) return true;
    return false;
  });
  if (wrong)
    left.push(
      `${placeText(step.sheet, inside(box, wrong))} did not take ${boxCells(wrong) === 1 ? "its" : "their"} earlier contents`,
    );
}

// Puts earlier formatting back where the cells still look the way this step left them.
async function restoreFormats(
  access: ExcelBooksAccess,
  book: string,
  step: Extract<DoneStep, { kind: "format" }>,
  partial: boolean,
  left: string[],
) {
  const { sheet, box } = step;
  const columns = box.column2 - box.column1 + 1;
  const names = Object.keys(step.before);
  const now =
    partial || !step.after || !names.length ? {} : await access.style(book, sheet, box, names);
  const changed: string[] = [];
  for (const name of names) {
    const line = name === "columnWidth" ? { ...box, row2: box.row1 } : box;
    const [before, after, are] = [step.before[name]!, step.after?.[name], now[name]];
    let others = false;
    await writeFormats(access, book, sheet, line, name, (r, c) => {
      const index = r * columns + c;
      const [was, is] = [at(before, index), are ? at(are, index) : null];
      if (is !== null && is === was) return null;
      if (after && is !== null && is !== at(after, index)) {
        others = true;
        return null;
      }
      return was;
    });
    if (others) changed.push(name);
  }
  if (changed.length)
    left.push(
      `the ${changed.join(", ")} of ${placeText(sheet, box)} changed since, and was left alone where it did`,
    );
  if (step.lost?.length)
    left.push(
      `the earlier ${step.lost.join(", ")} of ${placeText(sheet, box)} was too much to record`,
    );
}

// Reverses steps, newest first. Returns what could not be put back, in words, and the steps
// that failed outright and can be tried again. A `partial` edit has just failed, and nobody else
// can have touched its cells.
export async function undoSteps(
  access: ExcelBooksAccess,
  book: string,
  steps: ReadonlyArray<DoneStep>,
  partial = false,
  kept = new Kept(),
): Promise<{ readonly left: string[]; readonly failed: DoneStep[] }> {
  const left: string[] = [];
  const failed: DoneStep[] = [];
  for (const [index, step] of [...steps.entries()].toReversed()) {
    try {
      switch (step.kind) {
        case "cells":
          await restoreCells(access, book, step, partial, left, kept);
          break;
        case "format":
          await restoreFormats(access, book, step, partial, left);
          break;
        case "shift": {
          // Once the rows are back, what is left to do is ordinary steps of its own.
          const more = await undoShift(access, book, step, left, kept);
          const rest = await undoSteps(access, book, more, false, kept);
          left.push(...rest.left);
          if (!rest.failed.length) break;
          return { left, failed: [...steps.slice(0, index), ...rest.failed, ...failed] };
        }
        // A sheet or chart that is already gone needs no undoing.
        case "addSheet":
          if ((await access.sheets(book)).some((item) => item.name === step.sheet))
            await access.call("Excel.sheet", { book, operation: "delete", sheet: step.sheet });
          break;
        case "renameSheet":
          if ((await access.sheets(book)).some((item) => item.name === step.to))
            await access.call("Excel.sheet", {
              book,
              operation: "rename",
              sheet: step.to,
              name: step.from,
            });
          kept.renamed(step.to, step.from);
          break;
        case "name": {
          const current = refersToOf(await access.names(book), step.name);
          if (current === step.before) break;
          if (!partial && step.after !== undefined && current !== step.after)
            left.push(`the name ${step.name} changed since and was left alone`);
          else await access.call("Excel.name", { book, name: step.name, refersTo: step.before });
          break;
        }
        case "chart":
          if ((await chartsOn(access, book, step.sheet)).includes(step.name))
            await access.call("Excel.chart", {
              book,
              sheet: step.sheet,
              operation: "delete",
              name: step.name,
            });
          break;
      }
    } catch (cause) {
      const what =
        step.kind === "name" ? step.name : step.kind === "renameSheet" ? step.to : step.sheet;
      const why = cause instanceof Error ? cause.message.replace(/\.$/, "") : "failed";
      left.push(`${step.kind} on ${what}: ${why}`);
      const again = step.kind === "cells" ? { ...step, tried: true } : step;
      // Older steps hold addresses from before this one, so they have to wait for it.
      if (step.kind === "shift" || step.kind === "renameSheet" || unanswered(cause)) {
        failed.unshift(...steps.slice(0, index), again);
        break;
      }
      failed.unshift(again);
    }
  }
  return { left, failed };
}

// Takes an insert or a delete back, and returns the steps that put the contents right.
async function undoShift(
  access: ExcelBooksAccess,
  book: string,
  step: Extract<DoneStep, { kind: "shift" }>,
  left: string[],
  kept: Kept,
): Promise<DoneStep[]> {
  const { sheet, axis, box } = step;
  const where = bandText(quoteSheet(sheet), axis, box);
  const address = placeText(
    "S",
    axis === "rows" ? { ...box, column1: 1, column2: 1 } : { ...box, row1: 1, row2: 1 },
  ).slice(2);
  const now = (await access.sheets(book)).find((item) => item.name === sheet);
  const used = now ? usedBox(now) : null;
  const was = parsePlace(step.used ?? "")?.box ?? null;
  const sameSize =
    used !== null &&
    was !== null &&
    boxAddress(used) === boxAddress(was) &&
    !!overlap(was, band(axis, box));
  // It was asked for and never happened.
  if (step.unsure && sameSize) return [];

  if (step.operation === "insert") {
    const inside = used && overlap(used, band(axis, box));
    if (inside) {
      const cells = await access.read(book, sheet, inside);
      if (cells.formulas.some((row) => row.some((cell) => cell !== null))) {
        // An earlier try took them out, though Excel did not say so.
        if (sameSize) return [];
        throw invalid(`${where} now hold data. Clear them first`);
      }
    }
    await access.call("Excel.shift", { book, sheet, address, operation: "delete", axis });
    kept.shifted(sheet, axis, box, "delete");
    return [];
  }

  // Whether an earlier try already made room, though Excel did not say so.
  let open = false;
  const end = axis === "rows" ? "row2" : "column2";
  if (step.removed && used && was && used[end] === was[end]) {
    const { row, column, cells } = step.removed;
    const there = await access.read(
      book,
      sheet,
      boxOf(row, column, cells.length, cells[0]?.length ?? 0),
    );
    const every = (test: (was: CellValue, is: CellValue) => boolean) =>
      cells.every((line, r) => line.every((cell, c) => test(cell, there.formulas[r]![c]!)));
    // A workbook closed without saving and opened again still has the rows.
    if (every(sameContent) && !every((was) => was === null)) return [];
    open = every((_, is) => is === null);
  }
  if (step.next && !open) {
    const { row, column, cells } = step.next;
    const there = await access.read(
      book,
      sheet,
      boxOf(row, column, cells.length, cells[0]?.length ?? 0),
    );
    const filled = cells.flatMap((line, r) =>
      line.flatMap((cell, c) => (cell === null ? [] : [[cell, there.formulas[r]![c]!] as const])),
    );
    const same = filled.filter(
      ([a, b]) => sameContent(a, b) || (isFormula(a) && isFormula(b) && sameShape(a, b)),
    );
    if (same.length * 2 < filled.length)
      throw invalid(
        `what followed ${where} is no longer there, so the deleted cells would come back in the wrong place. Undo later inserts and deletions first`,
      );
  }

  // Formulas are compared before the rows return, while their addresses still match.
  const rest: DoneStep[] = [];
  const cells = (
    of: string,
    row: number,
    column: number,
    before: Cells,
    force: boolean,
    formats?: PerCell,
  ) =>
    rest.push({
      kind: "cells",
      sheet: of,
      row,
      column,
      before,
      after: before.map((line) => line.map(() => null)),
      force,
      tried: true,
      ...(formats === undefined ? {} : { formats: { before: formats } }),
    });
  for (const cell of step.moved) {
    const at = afterDelete(cell, sheet, axis, box);
    const found = await access.read(book, cell.sheet, boxOf(at.row, at.column, 1, 1));
    // Without an `after`, the deletion was never looked at again.
    if (cell.after === null || sameContent(found.formulas[0]?.[0] ?? null, cell.after))
      cells(cell.sheet, cell.row, cell.column, [[cell.before]], true);
    else
      left.push(
        `${placeText(cell.sheet, boxOf(at.row, at.column, 1, 1))} changed since and was left alone`,
      );
  }
  const names = step.names.length ? await access.names(book) : [];
  for (const { name, refersTo, after } of step.names)
    if (after === undefined || open || refersToOf(names, name) === after)
      rest.push({ kind: "name", name, before: refersTo });
    else left.push(`the name ${name} changed since and was left alone`);
  if (!open) await access.call("Excel.shift", { book, sheet, address, operation: "insert", axis });
  kept.shifted(sheet, axis, box, "insert");
  // Steps are undone last to first, and the formulas read these cells.
  if (step.removed) {
    const { row, column, cells: removed, formats } = step.removed;
    cells(sheet, row, column, removed, false, formats);
  }
  return rest;
}

export const countNewErrors = (written: ExcelEdit["written"]) => {
  // A cell written twice counts once, against what it held at first.
  const cells = new Map<string, { readonly was: CellValue; readonly is: CellValue }>();
  for (const { sheet, before, after } of written)
    after.values.forEach((row, r) =>
      row.forEach((is, c) => {
        const was = before.values[r]?.[c] ?? null;
        if (!isErrorValue(is) && !isErrorValue(was)) return;
        const at = placeText(sheet, boxOf(after.row + r, after.column + c, 1, 1));
        cells.set(at, { was: cells.has(at) ? cells.get(at)!.was : was, is });
      }),
    );
  const broken = [...cells].filter(([, { was, is }]) => isErrorValue(is) && !isErrorValue(was));
  return { count: broken.length, first: broken.slice(0, 5).map(([at, { is }]) => `${at} ${is}`) };
};
