// Workbook analysis over formulas and values alone: patterns, dependencies and likely
// mistakes. It never evaluates a formula, and says so when a question was too large to finish.
import {
  cellAddress,
  columnLetters,
  formulaR1C1,
  MAX_COLUMNS,
  MAX_ROWS,
  quoteSheet,
  shiftFormula,
  tokenizeFormula,
  type FormulaReference,
  type FormulaToken,
} from "./ExcelFormula.ts";

export type CellValue = string | number | boolean | null;
// One sheet's used range. `row` and `column` are the 1-based position of its first cell;
// `formulas` holds "=..." for a formula and the constant otherwise.
export type SheetGrid = {
  readonly name: string;
  readonly row: number;
  readonly column: number;
  readonly formulas: ReadonlyArray<ReadonlyArray<CellValue>>;
  readonly values: ReadonlyArray<ReadonlyArray<CellValue>>;
};
export type NamedRange = { readonly name: string; readonly refersTo: string };

export type IssueKind =
  | "error"
  | "inconsistent-formula"
  | "overwritten-formula"
  | "hardcoded-number"
  | "number-as-text"
  | "circular"
  | "volatile"
  | "whole-column"
  | "external-link";
export type Issue = {
  readonly kind: IssueKind;
  readonly severity: "high" | "medium" | "low";
  readonly sheet: string;
  readonly address: string;
  readonly detail: string;
  // How many cells share this issue, and where it spreads when it is an error.
  readonly count: number;
  readonly affected?: number;
  // The first few cells it spreads to.
  readonly reaches?: ReadonlyArray<string>;
};
export type FormulaGroup = {
  readonly sheet: string;
  readonly address: string;
  readonly formula: string;
  readonly r1c1: string;
  readonly count: number;
};
export type TraceNode = {
  readonly sheet: string;
  readonly address: string;
  readonly depth: number;
  readonly formula?: string;
  readonly value?: CellValue;
  readonly via?: string;
  // Numbers typed among the formulas of a range.
  readonly typed?: string;
};

type Area = {
  readonly sheet: number;
  readonly row1: number;
  readonly column1: number;
  readonly row2: number;
  readonly column2: number;
};
type FormulaCell = {
  readonly sheet: number;
  readonly row: number;
  readonly column: number;
  readonly formula: string;
  readonly tokens: ReadonlyArray<FormulaToken>;
  readonly r1c1: string;
  readonly areas: ReadonlyArray<Area>;
};

const ERROR_VALUE =
  /^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|SPILL!|CALC!|FIELD!|BLOCKED!|CONNECT!|BUSY!|UNKNOWN!|PYTHON!|EXTERNAL!|TIMEOUT!)$/;
export const isErrorValue = (value: CellValue | undefined): value is string =>
  typeof value === "string" && ERROR_VALUE.test(value);
export const isFormula = (value: CellValue | undefined): value is string =>
  typeof value === "string" && value.length > 1 && value.startsWith("=");

const VOLATILE = new Set([
  "NOW",
  "TODAY",
  "RAND",
  "RANDBETWEEN",
  "RANDARRAY",
  "OFFSET",
  "INDIRECT",
]);
// Identities and unit conversions are not assumptions worth moving to a cell.
const ORDINARY_NUMBERS = new Set([0, 1, 2, 7, 10, 12, 24, 52, 60, 100, 360, 365, 1000, 1e6]);
const EDGE_BUDGET = 4_000_000;

const key = (sheet: number, row: number, column: number) =>
  (sheet * MAX_ROWS + (row - 1)) * MAX_COLUMNS + (column - 1);
const areaText = (area: Area) =>
  area.row1 === 1 && area.row2 === MAX_ROWS
    ? `${columnLetters(area.column1)}:${columnLetters(area.column2)}`
    : area.column1 === 1 && area.column2 === MAX_COLUMNS
      ? `${area.row1}:${area.row2}`
      : area.row1 === area.row2 && area.column1 === area.column2
        ? cellAddress(area.row1, area.column1)
        : `${cellAddress(area.row1, area.column1)}:${cellAddress(area.row2, area.column2)}`;
const contains = (area: Area, sheet: number, row: number, column: number) =>
  area.sheet === sheet &&
  row >= area.row1 &&
  row <= area.row2 &&
  column >= area.column1 &&
  column <= area.column2;

const LOCAL_NAMES = /(?:^|\.)(?:LET|LAMBDA)$/i;
const intersection = (a: Area, b: Area): Area[] => {
  const area = {
    sheet: a.sheet,
    row1: Math.max(a.row1, b.row1),
    row2: Math.min(a.row2, b.row2),
    column1: Math.max(a.column1, b.column1),
    column2: Math.min(a.column2, b.column2),
  };
  return a.sheet === b.sheet && area.row1 <= area.row2 && area.column1 <= area.column2
    ? [area]
    : [];
};

export class WorkbookModel {
  readonly sheets: ReadonlyArray<SheetGrid>;
  readonly formulas: ReadonlyArray<FormulaCell>;
  private readonly index = new Map<number, FormulaCell>();
  private readonly sheetIndex = new Map<string, number>();
  private readonly names = new Map<string, ReadonlyArray<Area>>();
  // Sorted formula rows per sheet column: which formulas a range covers, without a scan.
  private readonly columns = new Map<number, FormulaCell[]>();

  constructor(sheets: ReadonlyArray<SheetGrid>, names: ReadonlyArray<NamedRange> = []) {
    this.sheets = sheets;
    sheets.forEach((sheet, index) => this.sheetIndex.set(sheet.name.toLowerCase(), index));
    for (const item of names) {
      const areas: Area[] = [];
      for (const token of tokenizeFormula(item.refersTo))
        if (token.type === "reference") areas.push(...this.resolve(token.reference, 0));
      if (areas.length) this.names.set(item.name.toLowerCase(), areas);
    }
    const formulas: FormulaCell[] = [];
    sheets.forEach((sheet, sheetNumber) => {
      sheet.formulas.forEach((cells, r) => {
        cells.forEach((formula, c) => {
          if (!isFormula(formula)) return;
          const row = sheet.row + r;
          const column = sheet.column + c;
          const tokens = tokenizeFormula(formula);
          const areas = this.reads(tokens, sheetNumber);
          const cell: FormulaCell = {
            sheet: sheetNumber,
            row,
            column,
            formula,
            tokens,
            r1c1: formulaR1C1(tokens, row, column),
            areas,
          };
          formulas.push(cell);
          this.index.set(key(sheetNumber, row, column), cell);
          const columnKey = sheetNumber * MAX_COLUMNS + column;
          const list = this.columns.get(columnKey);
          if (list) list.push(cell);
          else this.columns.set(columnKey, [cell]);
        });
      });
    });
    this.formulas = formulas;
  }

  // The areas a formula reads. A name bound by LET or LAMBDA hides a workbook name, and two
  // areas with only a space between them mean the cells they share.
  private reads(tokens: ReadonlyArray<FormulaToken>, home: number): Area[] {
    const bound = new Set<string>();
    if (tokens.some((token) => token.type === "function" && LOCAL_NAMES.test(token.text)))
      tokens.forEach((token, i) => {
        if (token.type !== "name") return;
        const before = tokens.slice(0, i).findLast((item) => item.type !== "space")?.type;
        const after = tokens.slice(i + 1).find((item) => item.type !== "space")?.type;
        if ((before === "open" || before === "separator") && after === "separator")
          bound.add(token.text.toLowerCase());
      });
    const areas: Area[] = [];
    let previous: ReadonlyArray<Area> = [];
    let previousAt = -9;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      let found: ReadonlyArray<Area>;
      if (token.type === "reference") found = this.resolve(token.reference, home);
      else if (token.type === "name")
        found = bound.has(token.text.toLowerCase())
          ? []
          : (this.names.get(token.text.toLowerCase()) ?? []);
      else continue;
      if (previousAt === i - 2 && tokens[i - 1]!.type === "space") {
        areas.length -= previous.length;
        found = previous.flatMap((a) => found.flatMap((b) => intersection(a, b)));
      }
      areas.push(...found);
      previous = found;
      previousAt = i;
    }
    return areas;
  }

  private resolve(reference: FormulaReference, home: number): Area[] {
    if (reference.book !== null) return [];
    const first =
      reference.sheet === null ? home : this.sheetIndex.get(reference.sheet.toLowerCase());
    if (first === undefined) return [];
    const last =
      reference.sheetEnd === null
        ? first
        : (this.sheetIndex.get(reference.sheetEnd.toLowerCase()) ?? first);
    const areas: Area[] = [];
    for (let sheet = Math.min(first, last); sheet <= Math.max(first, last); sheet++)
      areas.push({
        sheet,
        row1: Math.min(reference.row1, reference.row2),
        row2: Math.max(reference.row1, reference.row2),
        column1: Math.min(reference.column1, reference.column2),
        column2: Math.max(reference.column1, reference.column2),
      });
    return areas;
  }

  value(sheet: number, row: number, column: number): CellValue {
    const grid = this.sheets[sheet];
    return grid?.values[row - grid.row]?.[column - grid.column] ?? null;
  }

  // The formula cells inside an area, by binary search within each of its columns.
  private *within(area: Area): Generator<FormulaCell> {
    const grid = this.sheets[area.sheet];
    if (!grid) return;
    const last = Math.min(area.column2, grid.column + (grid.formulas[0]?.length ?? 0) - 1);
    for (let column = Math.max(area.column1, grid.column); column <= last; column++) {
      const list = this.columns.get(area.sheet * MAX_COLUMNS + column);
      if (!list) continue;
      let low = 0;
      let high = list.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (list[middle]!.row < area.row1) low = middle + 1;
        else high = middle;
      }
      for (let i = low; i < list.length && list[i]!.row <= area.row2; i++) yield list[i]!;
    }
  }

  // Adjacent cells of a column with one pattern form a run; equal runs side by side merge.
  groups(): FormulaGroup[] {
    type Run = {
      sheet: number;
      column: number;
      end: number;
      row1: number;
      row2: number;
      cell: FormulaCell;
    };
    const open = new Map<string, Run>();
    const runs: Run[] = [];
    const ordered = [...this.columns.entries()].sort(([a], [b]) => a - b);
    for (const [, list] of ordered) {
      for (let i = 0; i < list.length;) {
        const cell = list[i]!;
        let end = i + 1;
        while (
          end < list.length &&
          list[end]!.row === list[end - 1]!.row + 1 &&
          list[end]!.r1c1 === cell.r1c1
        )
          end++;
        const row2 = list[end - 1]!.row;
        const id = `${cell.sheet}|${cell.row}|${row2}|${cell.r1c1}`;
        const left = open.get(id);
        if (left && left.end === cell.column - 1) left.end = cell.column;
        else {
          const run: Run = {
            sheet: cell.sheet,
            column: cell.column,
            end: cell.column,
            row1: cell.row,
            row2,
            cell,
          };
          runs.push(run);
          open.set(id, run);
        }
        i = end;
      }
    }
    return runs
      .sort((a, b) => a.sheet - b.sheet || a.row1 - b.row1 || a.column - b.column)
      .map((run) => ({
        sheet: this.sheets[run.sheet]!.name,
        address: areaText({
          sheet: run.sheet,
          row1: run.row1,
          row2: run.row2,
          column1: run.column,
          column2: run.end,
        }),
        formula: run.cell.formula,
        r1c1: run.cell.r1c1,
        count: (run.row2 - run.row1 + 1) * (run.end - run.column + 1),
      }));
  }

  // Where a reference to this cell or block leads. Each node follows the one it was found from.
  trace(
    sheetName: string,
    target: { row1: number; column1: number; row2: number; column2: number },
    direction: "precedents" | "dependents",
    options: { readonly depth: number; readonly limit: number },
  ): { readonly nodes: TraceNode[]; readonly truncated: boolean; readonly deeper: boolean } {
    const start = this.sheetIndex.get(sheetName.toLowerCase());
    if (start === undefined) return { nodes: [], truncated: false, deeper: false };
    type Found = { readonly node: TraceNode | null; readonly area: Area; readonly next: Found[] };
    const root: Found = { node: null, area: { sheet: start, ...target }, next: [] };
    const seen = new Set<string>();
    let frontier: Found[] = [root];
    let count = 0;
    let truncated = false;
    let deeper = false;
    // The last round only finds out whether there is more.
    for (let depth = 1; depth <= options.depth + 1 && frontier.length && !truncated; depth++) {
      const next: Found[] = [];
      const add = (from: Found, area: Area, node: () => TraceNode): void => {
        const id = `${area.sheet}!${areaText(area)}`;
        if (seen.has(id)) return;
        if (depth > options.depth) {
          deeper = true;
          return;
        }
        if (count >= options.limit) {
          truncated = true;
          return;
        }
        seen.add(id);
        count++;
        const found: Found = { node: node(), area, next: [] };
        from.next.push(found);
        next.push(found);
      };
      if (direction === "precedents") {
        for (const from of frontier)
          for (const cell of this.within(from.area)) {
            for (const source of cell.areas)
              add(from, source, () => this.sourceNode(source, depth, cell));
            if (truncated || deeper) break;
          }
      } else {
        // One pass over every formula per level answers for the whole frontier.
        for (const cell of this.formulas) {
          if (truncated || deeper) break;
          for (const from of frontier) {
            const hit = cell.areas.find((area) => intersection(area, from.area).length);
            if (!hit) continue;
            const area = {
              sheet: cell.sheet,
              row1: cell.row,
              row2: cell.row,
              column1: cell.column,
              column2: cell.column,
            };
            add(from, area, () => ({
              sheet: this.sheets[cell.sheet]!.name,
              address: cellAddress(cell.row, cell.column),
              depth,
              formula: cell.formula,
              value: this.value(cell.sheet, cell.row, cell.column),
              via: `${quoteSheet(this.sheets[hit.sheet]!.name)}!${areaText(hit)}`,
            }));
            break;
          }
        }
      }
      frontier = next;
    }
    const nodes: TraceNode[] = [];
    const stack = [...root.next].reverse();
    for (let found = stack.pop(); found; found = stack.pop()) {
      nodes.push(found.node!);
      for (let i = found.next.length - 1; i >= 0; i--) stack.push(found.next[i]!);
    }
    return { nodes, truncated, deeper: deeper && !truncated };
  }

  private sourceNode(source: Area, depth: number, reader: FormulaCell): TraceNode {
    const node = {
      sheet: this.sheets[source.sheet]!.name,
      address: areaText(source),
      depth,
      via: this.label(reader),
    };
    if (source.row1 === source.row2 && source.column1 === source.column2) {
      const formula = this.index.get(key(source.sheet, source.row1, source.column1))?.formula;
      return {
        ...node,
        ...(formula === undefined ? {} : { formula }),
        value: this.value(source.sheet, source.row1, source.column1),
      };
    }
    // A few numbers among formulas are often what went wrong, and lead nowhere themselves.
    const grid = this.sheets[source.sheet]!;
    const typed: string[] = [];
    let numbers = 0;
    let formulas = 0;
    const lastRow = Math.min(source.row2, grid.row + grid.formulas.length - 1);
    const lastColumn = Math.min(source.column2, grid.column + (grid.formulas[0]?.length ?? 0) - 1);
    for (let row = Math.max(source.row1, grid.row); row <= lastRow; row++)
      for (let column = Math.max(source.column1, grid.column); column <= lastColumn; column++) {
        const content = grid.formulas[row - grid.row]![column - grid.column];
        if (isFormula(content)) formulas++;
        else if (typeof content === "number" && ++numbers <= 5)
          typed.push(`${cellAddress(row, column)} ${content}`);
      }
    return numbers && numbers < formulas
      ? { ...node, typed: `${typed.join(", ")}${numbers > 5 ? ` and ${numbers - 5} more` : ""}` }
      : node;
  }

  // The formulas outside an area that read any part of it.
  readers(
    sheetName: string,
    area: { row1: number; column1: number; row2: number; column2: number },
  ): Array<{ sheet: string; row: number; column: number; formula: string }> {
    const sheet = this.sheetIndex.get(sheetName.toLowerCase());
    return this.formulas
      .filter(
        (cell) =>
          !contains({ ...area, sheet: sheet ?? -1 }, cell.sheet, cell.row, cell.column) &&
          cell.areas.some((source) => intersection(source, { ...area, sheet: sheet ?? -1 }).length),
      )
      .map((cell) => ({
        sheet: this.sheets[cell.sheet]!.name,
        row: cell.row,
        column: cell.column,
        formula: cell.formula,
      }));
  }

  // How many formulas on one sheet read another.
  flows(): Array<{ from: string; to: string; count: number }> {
    const counts = new Map<string, { from: string; to: string; count: number }>();
    for (const cell of this.formulas)
      for (const source of new Set(cell.areas.map((area) => area.sheet))) {
        if (source === cell.sheet) continue;
        const id = `${source}>${cell.sheet}`;
        const flow = counts.get(id);
        if (flow) flow.count++;
        else
          counts.set(id, {
            from: this.sheets[source]!.name,
            to: this.sheets[cell.sheet]!.name,
            count: 1,
          });
      }
    return [...counts.values()].sort((a, b) => b.count - a.count);
  }

  private label(cell: FormulaCell): string {
    return `${quoteSheet(this.sheets[cell.sheet]!.name)}!${cellAddress(cell.row, cell.column)}`;
  }

  issues(): { readonly issues: Issue[]; readonly unchecked: string[] } {
    const issues: Issue[] = [];
    const unchecked: string[] = [];
    this.errors(issues);
    this.patterns(issues);
    this.tokens(issues);
    this.textNumbers(issues);
    if (!this.cycles(issues)) unchecked.push("circular references");
    const rank = { high: 0, medium: 1, low: 2 };
    return {
      issues: issues.sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count),
      unchecked,
    };
  }

  // An error is a root when nothing it reads is already an error.
  private errors(issues: Issue[]): void {
    const errors: Array<{ sheet: number; row: number; column: number; value: string }> = [];
    this.sheets.forEach((grid, sheet) =>
      grid.values.forEach((cells, r) =>
        cells.forEach((value, c) => {
          if (isErrorValue(value))
            errors.push({ sheet, row: grid.row + r, column: grid.column + c, value });
        }),
      ),
    );
    if (!errors.length) return;
    const columns = new Map<number, number[]>();
    for (const error of errors) {
      const column = error.sheet * MAX_COLUMNS + error.column;
      const rows = columns.get(column);
      if (rows) rows.push(error.row);
      else columns.set(column, [error.row]);
    }
    // The first error inside an area.
    const sourced = (area: Area): number | null => {
      const grid = this.sheets[area.sheet]!;
      const last = Math.min(area.column2, grid.column + (grid.values[0]?.length ?? 0) - 1);
      for (let column = Math.max(area.column1, grid.column); column <= last; column++) {
        const rows = columns.get(area.sheet * MAX_COLUMNS + column);
        if (!rows) continue;
        let low = 0;
        let high = rows.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (rows[middle]! < area.row1) low = middle + 1;
          else high = middle;
        }
        if (low < rows.length && rows[low]! <= area.row2)
          return key(area.sheet, rows[low]!, column);
      }
      return null;
    };
    // Each error is charged to the root that its first bad input leads back to.
    const parents = new Map<number, number>();
    const roots = errors.filter((error) => {
      const id = key(error.sheet, error.row, error.column);
      for (const area of this.index.get(id)?.areas ?? []) {
        const source = sourced(area);
        if (source === null) continue;
        parents.set(id, source);
        return false;
      }
      return true;
    });
    const reached = new Map<number, number>();
    const spreads = new Map<number, string[]>();
    for (const start of parents.keys()) {
      const path = new Set<number>();
      let at = start;
      // Errors inside a circular reference lead back to no root.
      while (parents.has(at) && !path.has(at) && path.size < 10_000) {
        path.add(at);
        at = parents.get(at)!;
      }
      reached.set(at, (reached.get(at) ?? 0) + 1);
      const named = spreads.get(at) ?? [];
      const cell = this.index.get(start);
      if (cell && named.length < 3) spreads.set(at, [...named, this.label(cell)]);
    }
    // Identical roots, such as one broken formula filled down, are one finding.
    const grouped = new Map<
      string,
      { first: (typeof errors)[number]; count: number; affected: number }
    >();
    for (const root of roots) {
      const cell = this.index.get(key(root.sheet, root.row, root.column));
      const id = `${root.sheet}|${root.value}|${cell?.r1c1 ?? `constant${root.row}:${root.column}`}`;
      const spread = reached.get(key(root.sheet, root.row, root.column)) ?? 0;
      const group = grouped.get(id);
      if (group) {
        group.count++;
        group.affected += spread;
      } else grouped.set(id, { first: root, count: 1, affected: spread });
    }
    for (const { first, count, affected } of grouped.values()) {
      const cell = this.index.get(key(first.sheet, first.row, first.column));
      issues.push({
        kind: "error",
        severity: "high",
        sheet: this.sheets[first.sheet]!.name,
        address: cellAddress(first.row, first.column),
        detail: `${first.value} starts here: ${cell?.formula ?? "typed value"}`.slice(0, 500),
        count,
        affected,
        reaches: spreads.get(key(first.sheet, first.row, first.column)) ?? [],
      });
    }
  }

  // A cell that breaks the pattern around it: cells on both sides share a formula and it does
  // not, or a number ends a run that otherwise calculates.
  private patterns(issues: Issue[]): void {
    this.sheets.forEach((grid, sheet) => {
      const at = (row: number, column: number) => this.index.get(key(sheet, row, column));
      const content = (row: number, column: number) =>
        grid.formulas[row - grid.row]?.[column - grid.column] ?? null;
      grid.formulas.forEach((cells, r) =>
        cells.forEach((value, c) => {
          if (value === null || (typeof value === "string" && !isFormula(value))) return;
          const row = grid.row + r;
          const column = grid.column + c;
          const own = at(row, column)?.r1c1;
          // What a neighbour's formula would be in this cell.
          const expected = (cell: FormulaCell) =>
            shiftFormula(cell.formula, row - cell.row, column - cell.column).slice(0, 200);
          const axes = [
            { step: [1, 0], sides: "above and below" },
            { step: [0, 1], sides: "on both sides" },
          ] as const;
          // Agreeing with a neighbour along either axis makes the cell part of that pattern.
          if (
            own !== undefined &&
            axes.some(
              ({ step: [dr, dc] }) =>
                at(row - dr, column - dc)?.r1c1 === own || at(row + dr, column + dc)?.r1c1 === own,
            )
          )
            return;
          const note = (kind: IssueKind, severity: Issue["severity"], detail: string) =>
            issues.push({
              kind,
              severity,
              sheet: grid.name,
              address: cellAddress(row, column),
              detail,
              count: 1,
            });
          for (const { step, sides } of axes) {
            // The nearest formula each way, past other odd cells but not past a gap.
            const near = (sign: 1 | -1, test: (cell: FormulaCell) => boolean) => {
              for (let i = 1; i <= 3; i++) {
                const [y, x] = [row + sign * i * step[0], column + sign * i * step[1]];
                const cell = at(y, x);
                if (cell && cell.r1c1 !== own && test(cell)) return { cell, distance: i };
                if (content(y, x) === null) return null;
              }
              return null;
            };
            const before = near(-1, (cell) => {
              const after = near(1, (other) => other.r1c1 === cell.r1c1);
              return (
                after !== null &&
                Math.abs(cell.row - row) + Math.abs(cell.column - column) + after.distance <= 4
              );
            });
            if (!before) continue;
            if (own === undefined)
              note(
                "overwritten-formula",
                "high",
                `${String(value)} is typed over a formula; its neighbours suggest ${expected(before.cell)}`,
              );
            else
              note(
                "inconsistent-formula",
                "medium",
                `${String(value).slice(0, 200)} differs from the cells ${sides}, which suggest ${expected(before.cell)}`,
              );
            return;
          }
          if (typeof value !== "number") return;
          for (const { step } of axes)
            for (const sign of [1, -1] as const) {
              const cell = (i: number) =>
                [row + sign * i * step[0], column + sign * i * step[1]] as const;
              // One more typed number may stand between this one and the run.
              const first = at(...cell(1)) ? 1 : typeof content(...cell(1)) === "number" ? 2 : 0;
              const run = first === 0 ? undefined : at(...cell(first));
              if (
                !run ||
                at(...cell(first + 1))?.r1c1 !== run.r1c1 ||
                at(...cell(first + 2))?.r1c1 !== run.r1c1 ||
                // A run that starts from this number, as growth from a first year does, needs it.
                run.areas.some((area) => contains(area, sheet, row, column)) ||
                (first === 2 && run.areas.some((area) => contains(area, sheet, ...cell(1)))) ||
                // More numbers on the other side are data that the run continues from, and a
                // number that starts a column may be its heading.
                typeof content(...cell(-1)) === "number" ||
                (sign === 1 && typeof content(...cell(-1)) !== "string") ||
                // In a row, numbers above or below make a column of data such as years or ids.
                (step[1] === 1 &&
                  (typeof content(row - 1, column) === "number" ||
                    typeof content(row + 1, column) === "number"))
              )
                continue;
              note(
                "overwritten-formula",
                "medium",
                `${value} is typed where the cells beside it calculate; they suggest ${expected(run)}`,
              );
              return;
            }
        }),
      );
    });
  }

  private tokens(issues: Issue[]): void {
    const found = new Map<string, { issue: Issue; count: number }>();
    const note = (
      cell: FormulaCell,
      kind: IssueKind,
      severity: Issue["severity"],
      detail: string,
    ) => {
      const id = `${cell.sheet}|${kind}|${cell.r1c1}`;
      const existing = found.get(id);
      if (existing) existing.count++;
      else
        found.set(id, {
          count: 1,
          issue: {
            kind,
            severity,
            sheet: this.sheets[cell.sheet]!.name,
            address: cellAddress(cell.row, cell.column),
            detail,
            count: 1,
          },
        });
    };
    for (const cell of this.formulas) {
      const tokens = cell.tokens.filter((token) => token.type !== "space");
      const volatile = new Set<string>();
      const numbers = new Set<string>();
      tokens.forEach((token, i) => {
        if (token.type === "function") {
          const name = token.text.toUpperCase().replace(/^_XLFN\.(?:_XLWS\.)?/, "");
          if (VOLATILE.has(name)) volatile.add(name);
        } else if (token.type === "number" && !ORDINARY_NUMBERS.has(Number(token.text))) {
          // A bare argument such as ROUND(x, 3) is a setting; an operand is an assumption.
          const before = tokens[i - 1]?.type;
          const after = tokens[i + 1]?.type;
          if (before === "operator" || after === "operator") numbers.add(token.text);
        } else if (token.type === "reference") {
          if (token.reference.book !== null)
            note(
              cell,
              "external-link",
              "medium",
              `Reads another workbook: ${token.text}`.slice(0, 300),
            );
          else if (token.reference.kind === "columns")
            note(cell, "whole-column", "low", `Reads the whole column ${token.text}`);
        }
      });
      if (volatile.size)
        note(cell, "volatile", "low", `${[...volatile].join(", ")} recalculates on every change`);
      if (numbers.size)
        note(
          cell,
          "hardcoded-number",
          "low",
          `${[...numbers].slice(0, 5).join(", ")} is written inside ${cell.formula}`.slice(0, 300),
        );
    }
    for (const { issue, count } of found.values()) issues.push({ ...issue, count });
  }

  // Text that looks like a number in a column that is otherwise numeric: SUM skips it.
  private textNumbers(issues: Issue[]): void {
    for (const grid of this.sheets) {
      const width = grid.values[0]?.length ?? 0;
      for (let c = 0; c < width; c++) {
        let numeric = 0;
        let count = 0;
        let first = -1;
        for (let r = 0; r < grid.values.length; r++) {
          const value = grid.values[r]?.[c];
          if (typeof value === "number") numeric++;
          else if (typeof value === "string" && /^\s*-?\d[\d,]*(?:\.\d+)?\s*$/.test(value)) {
            count++;
            if (first < 0) first = r;
          }
        }
        if (count && numeric > count)
          issues.push({
            kind: "number-as-text",
            severity: "medium",
            sheet: grid.name,
            address: cellAddress(grid.row + first, grid.column + c),
            detail: `Text that looks like a number in a numeric column; SUM ignores it`,
            count,
          });
      }
    }
  }

  // Tarjan's components, without recursion. Returns false when the graph exceeded its budget.
  private cycles(issues: Issue[]): boolean {
    const order = new Map<FormulaCell, number>();
    const low = new Map<FormulaCell, number>();
    const active = new Set<FormulaCell>();
    const stack: FormulaCell[] = [];
    let counter = 0;
    let edges = 0;
    const within = (area: Area) => this.within(area);
    function* targets(cell: FormulaCell): Generator<FormulaCell> {
      for (const area of cell.areas) yield* within(area);
    }
    const open = (cell: FormulaCell) => {
      order.set(cell, counter);
      low.set(cell, counter++);
      stack.push(cell);
      active.add(cell);
      return { cell, edges: targets(cell) };
    };
    for (const root of this.formulas) {
      if (order.has(root)) continue;
      const work = [open(root)];
      while (work.length) {
        const top = work.at(-1)!;
        const step = top.edges.next();
        if (!step.done) {
          if (++edges > EDGE_BUDGET) return false;
          const target = step.value;
          if (!order.has(target)) work.push(open(target));
          else if (active.has(target))
            low.set(top.cell, Math.min(low.get(top.cell)!, order.get(target)!));
          continue;
        }
        work.pop();
        const parent = work.at(-1);
        if (parent) low.set(parent.cell, Math.min(low.get(parent.cell)!, low.get(top.cell)!));
        if (low.get(top.cell) !== order.get(top.cell)) continue;
        const members: FormulaCell[] = [];
        let member: FormulaCell;
        do {
          member = stack.pop()!;
          active.delete(member);
          members.push(member);
        } while (member !== top.cell);
        const self =
          members.length === 1 &&
          top.cell.areas.some((area) =>
            contains(area, top.cell.sheet, top.cell.row, top.cell.column),
          );
        if (members.length > 1 || self)
          issues.push({
            kind: "circular",
            severity: "high",
            sheet: this.sheets[top.cell.sheet]!.name,
            address: cellAddress(top.cell.row, top.cell.column),
            detail: `Circular: ${members
              .slice(0, 6)
              .map((item) => this.label(item))
              .join(" → ")}${members.length > 6 ? " → …" : ""}`,
            count: members.length,
          });
      }
    }
    return true;
  }
}
