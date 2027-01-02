// A workbook that misbehaves the way Excel for Mac does over Apple Events: it retypes text that
// looks like a date or number, formats cells to match, lets =SPILL(3) fill the cells below it, drops a formula it does not accept without an error, and loses the
// rest of that write.
import { boxCells, dateSerial, parsePlace } from "./ExcelGrid.ts";
import { externalDebugFailure } from "./ExternalDebugCDP.ts";
import type { ExcelCall } from "./ExcelBook.ts";

type Cell = string | number | boolean;
type Sheet = Map<string, Cell>;

const key = (row: number, column: number) => `${row},${column}`;

export function fakeExcel(content: Readonly<Record<string, ReadonlyArray<ReadonlyArray<Cell>>>>) {
  const book = "Model.xlsx";
  const sheets = new Map<string, Sheet>();
  const formats = new Map<string, Map<string, string>>();
  const formatsOf = (name: unknown) => {
    const found = formats.get(String(name)) ?? new Map<string, string>();
    formats.set(String(name), found);
    return found;
  };
  const calls: string[] = [];
  let names: Array<{ name: string; refersTo: string }> = [];
  let manual = false;
  let late: ((method: string) => boolean) | null = null;
  let fail: ((method: string) => boolean) | null = null;
  for (const [name, rows] of Object.entries(content)) {
    const sheet: Sheet = new Map();
    rows.forEach((row, r) =>
      row.forEach((cell, c) => void (cell !== "" && sheet.set(key(r + 1, c + 1), cell))),
    );
    sheets.set(name, sheet);
  }

  const find = (name: unknown): Sheet => {
    const sheet = sheets.get(String(name));
    if (!sheet) throw externalDebugFailure("target_missing", `No sheet "${String(name)}".`);
    return sheet;
  };
  const used = (sheet: Sheet) => {
    const at = [...sheet.keys()].map((item) => item.split(",").map(Number) as [number, number]);
    if (!at.length) return "";
    const letter = (column: number) => String.fromCharCode(64 + column);
    const [rows, columns] = [at.map(([row]) => row), at.map(([, column]) => column)];
    return `$${letter(Math.min(...columns))}$${Math.min(...rows)}:$${letter(Math.max(...columns))}$${Math.max(...rows)}`;
  };

  // Sums, products and single references: enough to see a result follow its inputs.
  const evaluate = (sheet: Sheet, cell: Cell | undefined, depth = 0): Cell | null => {
    if (cell === undefined) return null;
    if (typeof cell !== "string" || !cell.startsWith("=")) return cell;
    if (depth > 20) return "#NUM!";
    if (cell.startsWith("=SPILL(")) return 1;
    if (cell === "=DATE(2026,1,1)") return 46_023;
    const number = (text: string): number | string => {
      const literal = Number(text);
      if (!Number.isNaN(literal)) return literal;
      const place = parsePlace(text);
      if (!place) return "#NAME?";
      const from = place.sheet === null ? sheet : (sheets.get(place.sheet) ?? new Map());
      const value = evaluate(from, from.get(key(place.box.row1, place.box.column1)), depth + 1);
      if (typeof value === "string") return value.startsWith("#") ? value : "#VALUE!";
      return Number(value ?? 0);
    };
    const sum = /^=SUM\(([^)]+)\)$/.exec(cell);
    if (sum) {
      const box = parsePlace(sum[1]!)?.box;
      if (!box) return "#NAME?";
      let total = 0;
      for (let row = box.row1; row <= box.row2; row++)
        for (let column = box.column1; column <= box.column2; column++) {
          const value = evaluate(sheet, sheet.get(key(row, column)), depth + 1);
          if (typeof value === "string" && value.startsWith("#")) return value;
          if (typeof value === "number") total += value;
        }
      return total;
    }
    const [left, right] = cell.slice(1).split(/[*/]/);
    const a = number(left!);
    if (typeof a === "string" || right === undefined) return a;
    const b = number(right);
    if (typeof b === "string") return b;
    if (!cell.includes("/")) return a * b;
    return b === 0 ? "#DIV/0!" : a / b;
  };

  const enter = (value: Cell): Cell => {
    if (typeof value !== "string" || value.startsWith("=")) return value;
    if (value.startsWith("'")) return value.slice(1);
    if (value === "May 5") return 46_147;
    const date = dateSerial(value);
    if (date !== null) return date;
    return value.trim() !== "" && !Number.isNaN(Number(value)) ? Number(value) : value;
  };

  // The helper's broker refuses a seventeenth question while sixteen are open.
  let open = 0;
  const call: ExcelCall = async (method, params = {}) => {
    calls.push(method);
    if (fail?.(method)) throw externalDebugFailure("timeout", "Excel did not answer.");
    if (open >= 16) throw externalDebugFailure("busy");
    open++;
    await Promise.resolve();
    open--;
    const reply = await answer(method, params);
    if (late?.(method)) throw externalDebugFailure("timeout", "Excel did not answer.");
    return reply;
  };
  const answer: ExcelCall = async (method, params = {}) => {
    const box = typeof params.address === "string" ? parsePlace(params.address)?.box : undefined;
    switch (method) {
      case "Excel.permission":
        return { running: true, automation: "granted" };
      case "Excel.books":
        return {
          books: [{ name: book, path: `/tmp/${book}`, saved: false, readOnly: false }],
          activeBook: book,
          manual,
        };
      case "Excel.sheets":
        return {
          sheets: [...sheets].map(([name, sheet]) => ({
            name,
            used: used(sheet),
            visible: true,
            protected: false,
          })),
        };
      case "Excel.names":
        return { names };
      case "Excel.name": {
        names = names.filter((item) => item.name !== params.name);
        if (typeof params.refersTo === "string")
          names.push({ name: String(params.name), refersTo: params.refersTo });
        return {};
      }
      case "Excel.selection":
        return { book, sheet: [...sheets.keys()][0], address: "$A$1" };
      case "Excel.read": {
        const sheet = find(params.sheet);
        const rows = <A>(map: (cell: Cell | undefined) => A) =>
          Array.from({ length: box!.row2 - box!.row1 + 1 }, (_, r) =>
            Array.from({ length: box!.column2 - box!.column1 + 1 }, (__, c) =>
              map(sheet.get(key(box!.row1 + r, box!.column1 + c))),
            ),
          );
        const values = rows((cell) => evaluate(sheet, cell));
        for (const [at, cell] of sheet) {
          const size = /^=SPILL\((\d)\)$/.exec(String(cell));
          const [row, column] = at.split(",").map(Number) as [number, number];
          for (let down = 1; down < Number(size?.[1] ?? 0); down++) {
            const line = values[row + down - box!.row1];
            if (line && column >= box!.column1 && column <= box!.column2)
              line[column - box!.column1] ??= down + 1;
          }
        }
        return {
          formulas: rows((cell) =>
            typeof cell === "boolean" ? String(cell).toUpperCase() : String(cell ?? ""),
          ),
          values,
          text: rows((cell) => String(evaluate(sheet, cell) ?? "")),
        };
      }
      case "Excel.write": {
        const sheet = find(params.sheet);
        const rows = params.rows as ReadonlyArray<ReadonlyArray<Cell>>;
        for (const [r, row] of rows.entries())
          for (const [c, value] of row.entries()) {
            const refused =
              typeof value === "string" &&
              value.startsWith("=") &&
              (value.split("(").length !== value.split(")").length || value.includes("REFUSED"));
            if (refused) return {};
            const at = key(box!.row1 + r, box!.column1 + c);
            if (value === "") sheet.delete(at);
            else sheet.set(at, enter(value));
            const styles = formatsOf(params.sheet);
            if (!styles.has(at) && typeof value === "string")
              if (dateSerial(value) !== null || value.startsWith("=DATE")) styles.set(at, "m/d/yy");
          }
        return {};
      }
      // Nothing is bold, and more than four cells are too many to tell.
      case "Excel.style": {
        const cells = Array.from({ length: boxCells(box!) }, (_, index) => {
          const columns = box!.column2 - box!.column1 + 1;
          const at = key(box!.row1 + Math.floor(index / columns), box!.column1 + (index % columns));
          return formatsOf(params.sheet).get(at) ?? "General";
        });
        return {
          ...(cells.length > 4 ? {} : { bold: cells.map(() => false) }),
          ...((params.props as string[]).includes("numberFormat") ? { numberFormat: cells } : {}),
        };
      }
      case "Excel.format": {
        const styles = formatsOf(params.sheet);
        if (typeof params.numberFormat === "string")
          for (let row = box!.row1; row <= box!.row2; row++)
            for (let column = box!.column1; column <= box!.column2; column++)
              if (params.numberFormat === "General") styles.delete(key(row, column));
              else styles.set(key(row, column), params.numberFormat);
        return {};
      }
      case "Excel.chart":
        return { charts: [] };
      // Whole rows only, and only names and references within the sheet follow them.
      case "Excel.shift": {
        const sheet = find(params.sheet);
        const count = (box!.row2 - box!.row1 + 1) * (params.operation === "insert" ? 1 : -1);
        const moved = (row: number) =>
          row < box!.row1 ? row : count < 0 && row <= box!.row2 ? box!.row1 : row + count;
        const cells = [...sheet].flatMap(([at, cell]): Array<[string, Cell]> => {
          const [row, column] = at.split(",").map(Number) as [number, number];
          if (count < 0 && row >= box!.row1 && row <= box!.row2) return [];
          const content =
            typeof cell === "string" && cell.startsWith("=")
              ? cell.replace(
                  /(?<![!A-Z])([A-Z])(\d+)/g,
                  (_, letter: string, digits: string) => `${letter}${moved(Number(digits))}`,
                )
              : cell;
          return [[key(moved(row), column), content]];
        });
        sheet.clear();
        for (const [at, cell] of cells) sheet.set(at, cell);
        const styles = [...formatsOf(params.sheet)].flatMap(([at, style]) => {
          const [row, column] = at.split(",").map(Number) as [number, number];
          const gone = count < 0 && row >= box!.row1 && row <= box!.row2;
          return gone ? [] : [[key(moved(row), column), style] as const];
        });
        formats.set(String(params.sheet), new Map(styles));
        const last = (row: number) =>
          count < 0 && row >= box!.row1 && row <= box!.row2 ? box!.row1 - 1 : moved(row);
        names = names.map((item) => {
          const place = parsePlace(item.refersTo);
          if (place?.sheet !== params.sheet) return item;
          const [from, to] = [moved(place!.box.row1), last(place!.box.row2)];
          return {
            ...item,
            refersTo:
              to < from
                ? `=${place!.sheet}!#REF!`
                : item.refersTo.replace(/\d+(:\$[A-Z]+\$)?\d*$/, (_, middle?: string) =>
                    middle ? `${from}${middle}${to}` : String(from),
                  ),
          };
        });
        return {};
      }
      case "Excel.errors":
        return {
          counts: (params.ranges as ReadonlyArray<{ sheet: string }>).map(({ sheet }) => {
            const cells = find(sheet);
            return [...cells.values()].filter((cell) =>
              String(evaluate(cells, cell)).startsWith("#"),
            ).length;
          }),
        };
      case "Excel.sheet": {
        if (params.operation === "add") sheets.set(String(params.name), new Map());
        if (params.operation === "delete") sheets.delete(String(params.sheet));
        if (params.operation === "rename") {
          const sheet = find(params.sheet);
          sheets.delete(String(params.sheet));
          sheets.set(String(params.name), sheet);
        }
        return {};
      }
      default:
        throw externalDebugFailure("invalid_command", `The fake has no ${method}.`);
    }
  };

  return {
    call,
    calls,
    // What the user would type into a cell, outside the agent's edits.
    type: (sheet: string, row: number, column: number, cell: Cell) =>
      void find(sheet).set(key(row, column), cell),
    // What the user does to whole rows, by hand.
    rows: (sheet: string, operation: "insert" | "delete", rows: string) =>
      call("Excel.shift", { sheet, operation, axis: "rows", address: rows }),
    // Opens the workbook as it was at some earlier time.
    reopen: (sheet: string, cells: Readonly<Record<string, Cell>>) =>
      void sheets.set(sheet, new Map(Object.entries(cells))),
    setManual: (value: boolean) => {
      manual = value;
    },
    cells: (sheet: string) => Object.fromEntries(find(sheet)),
    formats: (sheet: string) => Object.fromEntries(formatsOf(sheet)),
    names: () => Object.fromEntries(names.map((item) => [item.name, item.refersTo])),
    sheets: () => [...sheets.keys()],
    // Excel does what it was asked, and its answer comes too late.
    lateWhen: (test: ((method: string) => boolean) | null) => {
      late = test;
    },
    failWhen: (test: ((method: string) => boolean) | null) => {
      fail = test;
    },
  };
}
