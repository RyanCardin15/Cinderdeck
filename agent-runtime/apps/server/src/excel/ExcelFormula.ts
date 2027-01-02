// Excel formula lexer and reference resolver. It reads en-US A1 formulas, the form Excel
// stores and reports whatever the user's locale, and never evaluates anything.
export const MAX_ROWS = 1_048_576;
export const MAX_COLUMNS = 16_384;

export type FormulaReference = {
  // Null for the formula's own sheet.
  readonly sheet: string | null;
  // The last sheet of a 3D reference such as Jan:Dec!A1.
  readonly sheetEnd: string | null;
  readonly book: string | null;
  readonly row1: number;
  readonly column1: number;
  readonly row2: number;
  readonly column2: number;
  readonly rowAbsolute1: boolean;
  readonly columnAbsolute1: boolean;
  readonly rowAbsolute2: boolean;
  readonly columnAbsolute2: boolean;
  readonly kind: "cell" | "range" | "columns" | "rows";
  readonly spill: boolean;
};

export type FormulaToken =
  | { readonly type: "reference"; readonly text: string; readonly reference: FormulaReference }
  | {
      readonly type:
        | "function"
        | "name"
        | "table"
        | "number"
        | "string"
        | "boolean"
        | "error"
        | "operator"
        | "open"
        | "close"
        | "separator"
        | "space"
        | "unknown";
      readonly text: string;
    };

const SPACE = /[ \t\r\n\u00a0]+/y;
const STRING = /"(?:[^"]|"")*"/y;
const ERROR =
  /#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|GETTING_DATA|SPILL!|CALC!|FIELD!|BLOCKED!|CONNECT!|BUSY!|UNKNOWN!|PYTHON!|EXTERNAL!|TIMEOUT!)/iy;
const QUOTED_SHEET = /'((?:[^']|'')+)'!/y;
const PLAIN_SHEET =
  /((?:\[[^\]]+\])?[\p{L}_\\][\p{L}\p{N}_.\\]*(?::[\p{L}_\\][\p{L}\p{N}_.\\]*)?|\[[^\]]+\][\p{L}\p{N}_.]*)!/uy;
const AREA =
  /(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?::(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7}))?(?![\p{L}\p{N}_.(!\\])/uy;
const COLUMN_AREA = /(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![\p{L}\p{N}_.(!\\])/uy;
const ROW_AREA = /(\$?)(\d{1,7}):(\$?)(\d{1,7})(?![\p{L}\p{N}_.(!\\])/uy;
const NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const IDENTIFIER = /[\p{L}_\\][\p{L}\p{N}_.\\?]*/uy;
const OPERATOR = /<>|<=|>=|[-+*/^&=<>%@:]/y;

const match = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

export function columnNumber(letters: string): number {
  let value = 0;
  for (let i = 0; i < letters.length; i++) value = value * 26 + (letters.charCodeAt(i) & 31);
  return value;
}

export function columnLetters(column: number): string {
  let text = "";
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26))
    text = String.fromCharCode(65 + ((rest - 1) % 26)) + text;
  return text;
}

export const cellAddress = (row: number, column: number) => `${columnLetters(column)}${row}`;

export function quoteSheet(name: string): string {
  return /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) &&
    !/^[A-Za-z]{1,3}\d+$/.test(name) &&
    !/^(?:[Rr]\d*)?(?:[Cc]\d*)?$/.test(name)
    ? name
    : `'${name.replaceAll("'", "''")}'`;
}

type Qualifier = Pick<FormulaReference, "sheet" | "sheetEnd" | "book">;
const LOCAL: Qualifier = { sheet: null, sheetEnd: null, book: null };

function qualifier(raw: string): Qualifier {
  const open = raw.lastIndexOf("[");
  const close = raw.indexOf("]", open);
  const book = open >= 0 && close > open ? raw.slice(0, close + 1) : null;
  const names = book === null ? raw : raw.slice(close + 1);
  const colon = names.indexOf(":");
  return {
    book,
    sheet: colon > 0 ? names.slice(0, colon) : names,
    sheetEnd: colon > 0 ? names.slice(colon + 1) : null,
  };
}

function areaAt(
  text: string,
  at: number,
  where: Qualifier,
): { readonly reference: FormulaReference; readonly end: number } | null {
  let found = match(AREA, text, at);
  if (found) {
    const column1 = columnNumber(found[2]!);
    const row1 = Number(found[4]);
    const ranged = found[6] !== undefined;
    const column2 = ranged ? columnNumber(found[6]!) : column1;
    const row2 = ranged ? Number(found[8]) : row1;
    if (
      column1 <= MAX_COLUMNS &&
      column2 <= MAX_COLUMNS &&
      row1 >= 1 &&
      row2 >= 1 &&
      row1 <= MAX_ROWS &&
      row2 <= MAX_ROWS
    ) {
      const end = at + found[0].length;
      const spill = text[end] === "#";
      return {
        end: spill ? end + 1 : end,
        reference: {
          ...where,
          row1,
          column1,
          row2,
          column2,
          columnAbsolute1: found[1] === "$",
          rowAbsolute1: found[3] === "$",
          columnAbsolute2: ranged ? found[5] === "$" : found[1] === "$",
          rowAbsolute2: ranged ? found[7] === "$" : found[3] === "$",
          kind: ranged ? "range" : "cell",
          spill,
        },
      };
    }
  }
  found = match(COLUMN_AREA, text, at);
  if (found) {
    const column1 = columnNumber(found[2]!);
    const column2 = columnNumber(found[4]!);
    if (column1 <= MAX_COLUMNS && column2 <= MAX_COLUMNS)
      return {
        end: at + found[0].length,
        reference: {
          ...where,
          row1: 1,
          row2: MAX_ROWS,
          column1,
          column2,
          rowAbsolute1: true,
          rowAbsolute2: true,
          columnAbsolute1: found[1] === "$",
          columnAbsolute2: found[3] === "$",
          kind: "columns",
          spill: false,
        },
      };
  }
  found = match(ROW_AREA, text, at);
  if (found) {
    const row1 = Number(found[2]);
    const row2 = Number(found[4]);
    if (row1 >= 1 && row2 >= 1 && row1 <= MAX_ROWS && row2 <= MAX_ROWS)
      return {
        end: at + found[0].length,
        reference: {
          ...where,
          row1,
          row2,
          column1: 1,
          column2: MAX_COLUMNS,
          rowAbsolute1: found[1] === "$",
          rowAbsolute2: found[3] === "$",
          columnAbsolute1: true,
          columnAbsolute2: true,
          kind: "rows",
          spill: false,
        },
      };
  }
  return null;
}

// The end of a structured reference's bracketed part; ' escapes the next character.
function bracketEnd(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const character = text[i];
    if (character === "'") i++;
    else if (character === "[") depth++;
    else if (character === "]" && --depth === 0) return i + 1;
  }
  return text.length;
}

export function tokenizeFormula(formula: string): FormulaToken[] {
  const tokens: FormulaToken[] = [];
  let at = formula.startsWith("=") ? 1 : 0;
  const take = (type: Exclude<FormulaToken["type"], "reference">, length: number) => {
    tokens.push({ type, text: formula.slice(at, at + length) });
    at += length;
  };
  const reference = (start: number, where: Qualifier): boolean => {
    const area = areaAt(formula, start, where);
    if (!area) return false;
    tokens.push({
      type: "reference",
      text: formula.slice(at, area.end),
      reference: area.reference,
    });
    at = area.end;
    return true;
  };
  while (at < formula.length) {
    const character = formula[at]!;
    let found = match(SPACE, formula, at);
    if (found) {
      take("space", found[0].length);
      continue;
    }
    if (character === '"') {
      found = match(STRING, formula, at);
      take("string", found ? found[0].length : formula.length - at);
      continue;
    }
    if (character === "#") {
      found = match(ERROR, formula, at);
      take(found ? "error" : "operator", found ? found[0].length : 1);
      continue;
    }
    if (character === "'") {
      found = match(QUOTED_SHEET, formula, at);
      if (found) {
        const start = at + found[0].length;
        if (reference(start, qualifier(found[1]!.replaceAll("''", "'")))) continue;
        // A sheet-scoped name, or a deleted reference such as 'Sheet 1'!#REF!.
        const broken = match(ERROR, formula, start) ?? match(IDENTIFIER, formula, start);
        take(
          formula[start] === "#" ? "error" : "name",
          found[0].length + (broken ? broken[0].length : 0),
        );
        continue;
      }
      take("unknown", 1);
      continue;
    }
    found = match(PLAIN_SHEET, formula, at);
    if (found) {
      const start = at + found[0].length;
      if (reference(start, qualifier(found[1]!))) continue;
      const broken = match(ERROR, formula, start) ?? match(IDENTIFIER, formula, start);
      take(
        formula[start] === "#" ? "error" : "name",
        found[0].length + (broken ? broken[0].length : 0),
      );
      continue;
    }
    if (reference(at, LOCAL)) continue;
    found = match(NUMBER, formula, at);
    if (found) {
      take("number", found[0].length);
      continue;
    }
    found = match(IDENTIFIER, formula, at);
    if (found) {
      const end = at + found[0].length;
      const next = formula[end];
      if (next === "(") take("function", found[0].length);
      else if (next === "[") take("table", bracketEnd(formula, end) - at);
      else take(/^(?:TRUE|FALSE)$/i.test(found[0]) ? "boolean" : "name", found[0].length);
      continue;
    }
    if (character === "[") {
      take("table", bracketEnd(formula, at) - at);
      continue;
    }
    if (character === "(") take("open", 1);
    else if (character === ")") take("close", 1);
    else if (character === "," || character === ";" || character === "{" || character === "}")
      take("separator", 1);
    else {
      found = match(OPERATOR, formula, at);
      take(found ? "operator" : "unknown", found ? found[0].length : 1);
    }
  }
  return tokens;
}

const relative = (letter: "R" | "C", value: number, absolute: boolean, origin: number) =>
  absolute ? `${letter}${value}` : value === origin ? letter : `${letter}[${value - origin}]`;

function referenceR1C1(reference: FormulaReference, row: number, column: number): string {
  const prefix =
    reference.sheet === null
      ? ""
      : `${quoteSheet(
          `${reference.book ?? ""}${reference.sheet}${reference.sheetEnd === null ? "" : `:${reference.sheetEnd}`}`,
        )}!`;
  const r1 = relative("R", reference.row1, reference.rowAbsolute1, row);
  const c1 = relative("C", reference.column1, reference.columnAbsolute1, column);
  const r2 = relative("R", reference.row2, reference.rowAbsolute2, row);
  const c2 = relative("C", reference.column2, reference.columnAbsolute2, column);
  const body =
    reference.kind === "cell"
      ? r1 + c1
      : reference.kind === "columns"
        ? `${c1}:${c2}`
        : reference.kind === "rows"
          ? `${r1}:${r2}`
          : `${r1}${c1}:${r2}${c2}`;
  return prefix + body + (reference.spill ? "#" : "");
}

const endsOperand = (token: FormulaToken | undefined) =>
  token !== undefined && ["reference", "name", "table", "close"].includes(token.type);
const startsOperand = (token: FormulaToken | undefined) =>
  token !== undefined && ["reference", "name", "table", "function", "open"].includes(token.type);

// Two cells filled from one another have the same R1C1 text, which is what makes a formula
// block one pattern and an odd cell inside it visible.
export function formulaR1C1(
  tokens: ReadonlyArray<FormulaToken>,
  row: number,
  column: number,
): string {
  let text = "=";
  tokens.forEach((token, index) => {
    if (token.type === "reference") text += referenceR1C1(token.reference, row, column);
    else if (token.type === "function") text += token.text.toUpperCase();
    else if (token.type !== "space") text += token.text;
    // Spacing is cosmetic, except between two operands, where it is the intersection operator.
    else if (endsOperand(tokens[index - 1]) && startsOperand(tokens[index + 1])) text += " ";
  });
  return text;
}

const dollar = (text: string | number, absolute: boolean) => (absolute ? `$${text}` : `${text}`);

// The formula as Excel would fill it that many rows and columns away.
export function shiftFormula(formula: string, rows: number, columns: number): string {
  if (rows === 0 && columns === 0) return formula;
  let text = "=";
  for (const token of tokenizeFormula(formula)) {
    if (token.type !== "reference") {
      text += token.text;
      continue;
    }
    const it = token.reference;
    const row1 = it.rowAbsolute1 ? it.row1 : it.row1 + rows;
    const row2 = it.rowAbsolute2 ? it.row2 : it.row2 + rows;
    const column1 = it.columnAbsolute1 ? it.column1 : it.column1 + columns;
    const column2 = it.columnAbsolute2 ? it.column2 : it.column2 + columns;
    text += token.text.slice(0, token.text.lastIndexOf("!") + 1);
    if (
      Math.min(row1, row2, column1, column2) < 1 ||
      Math.max(row1, row2) > MAX_ROWS ||
      Math.max(column1, column2) > MAX_COLUMNS
    ) {
      text += "#REF!";
      continue;
    }
    const r1 = dollar(row1, it.rowAbsolute1);
    const r2 = dollar(row2, it.rowAbsolute2);
    const c1 = dollar(columnLetters(column1), it.columnAbsolute1);
    const c2 = dollar(columnLetters(column2), it.columnAbsolute2);
    if (it.kind === "cell") text += c1 + r1;
    else if (it.kind === "range") text += `${c1}${r1}:${c2}${r2}`;
    else text += it.kind === "columns" ? `${c1}:${c2}` : `${r1}:${r2}`;
    if (it.spill) text += "#";
  }
  return text;
}

// Upper case and without Excel's function prefixes, except inside text, where both count.
const bare = (formula: string) =>
  formula.replaceAll(/"(?:[^"]|"")*"|'(?:[^']|'')*'|[^"']+/g, (part) =>
    part.startsWith('"') ? part : part.replaceAll(/_xl(?:fn|ws|udf)\./gi, "").toUpperCase(),
  );

// Whether two formulas mean the same: Excel respells case, spacing, sheet quotes and prefixes.
export function sameFormula(a: string, b: string): boolean {
  const plain = (formula: string) =>
    bare(
      formulaR1C1(
        tokenizeFormula(formula).filter((token) => token.text !== "@"),
        1,
        1,
      ),
    );
  return a === b || plain(a) === plain(b);
}

// Whether two formulas differ in nothing but where they point. Inserting, deleting or renaming
// elsewhere rewrites references and leaves the rest of a formula alone.
export function sameShape(a: string, b: string): boolean {
  const shape = (formula: string) =>
    tokenizeFormula(formula)
      .filter((token) => token.type !== "space")
      .map((token) =>
        token.type === "reference" || token.text.toUpperCase() === "#REF!" ? "@" : bare(token.text),
      )
      .join(" ");
  return shape(a) === shape(b);
}
