// oxlint-disable effecttsgo/global-date -- Workbook replies include wall-clock capture times and JSON values from an external page.
// Live workbook inspection through the add-in probe's command channel. Requests are
// validated before they reach the page; everything the page answers is untrusted and is
// rebuilt field by field, redacted and bounded before it is returned.
import * as Schema from "effect/Schema";
import {
  WorkbookResult,
  type DomSummaryData,
  type DomSummaryElement,
  type EvalResultData,
  type ProbeClient,
  type WorkbookCellValue,
  type WorkbookError,
  type WorkbookNamedItemInfo,
  type WorkbookRangeData,
  type WorkbookRequest,
  type WorkbookSheetInfo,
  type WorkbookSnapshotData,
  type WorkbookTableInfo,
} from "@t3tools/contracts/excel";
import { array, debugURL, number, record, string } from "./ExternalDebugCDP.ts";
import {
  normalizeProbeDebug,
  redactProbeText,
  type ProbeCommandOutcome,
  type ProbeCommandRequest,
} from "./ExcelProbe.ts";

export type WorkbookDeps = {
  readonly command: (request: ProbeCommandRequest) => Promise<ProbeCommandOutcome>;
  readonly clients: () => ReadonlyArray<ProbeClient>;
  // Records that an action ran, never what it read or evaluated.
  readonly audit: (text: string, level: "info" | "error") => void;
};

const MAX_RESULT_BYTES = 240_000;
const MAX_CELLS = 5000;
const CLIENT_ID = /^[a-zA-Z0-9-]{8,120}$/;
const SHEET = String.raw`(?:'(?:[^'\\/?*\[\]:]|'')+'|[A-Za-z0-9_.À-￿]+)`;
const CELL = String.raw`\$?[A-Za-z]{1,3}\$?[0-9]{1,7}`;
const COLUMN = String.raw`\$?[A-Za-z]{1,3}`;
const ROW = String.raw`\$?[0-9]{1,7}`;
// A1 references only: one cell, a block, whole columns or whole rows, with an optional sheet.
const A1 = new RegExp(
  `^(?:${SHEET}!)?(?:${CELL}(?::${CELL})?|${COLUMN}:${COLUMN}|${ROW}:${ROW})$`,
  "u",
);
const SHEET_NAME = /^[^\\/?*[\]:\p{Cc}]{1,31}$/u;
const DEFINED_NAME = /^[A-Za-z_\\À-￿][A-Za-z0-9_.\\À-￿]{0,239}$/u;
// The same guard the page applies. It catches accidental credential reads; the page's
// own gate, not this pattern, is what keeps evaluation to development builds.
const LEAK =
  /document\s*\.\s*cookie|\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b|\bgetAccessToken(?:Async)?\b|\bgetAuthContext\b/;

const COMMANDS = {
  snapshot: "workbookSnapshot",
  readRange: "readRange",
  domSummary: "domSummary",
  eval: "eval",
  reload: "reload",
} as const;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const clip = (value: unknown, limit = 500) => redactProbeText(string(value), limit);
const count = (value: unknown, maximum = 2 ** 31) =>
  Math.max(0, Math.min(maximum, Math.round(number(value))));
const present = (value: unknown) => value !== undefined && value !== null;
const cell = (value: unknown): WorkbookCellValue =>
  typeof value === "string"
    ? redactProbeText(value, 1000)
    : typeof value === "boolean"
      ? value
      : typeof value === "number" && Number.isFinite(value)
        ? value
        : null;
const cellText = (value: unknown) =>
  typeof value === "string"
    ? redactProbeText(value, 1000)
    : typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : "";

function rangeOf(raw: unknown): WorkbookRangeData | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = record(raw);
  const range: Mutable<WorkbookRangeData> = {
    address: clip(value.address),
    rowCount: count(value.rowCount),
    columnCount: count(value.columnCount),
  };
  if (present(value.sheetName)) range.sheetName = clip(value.sheetName);
  if (present(value.totalRows)) range.totalRows = count(value.totalRows);
  if (present(value.totalColumns)) range.totalColumns = count(value.totalColumns);
  if (typeof value.truncated === "boolean") range.truncated = value.truncated;
  const grid = <T>(input: unknown, convert: (value: unknown) => T): T[][] | undefined => {
    if (!Array.isArray(input)) return undefined;
    const columns = Math.min(
      100,
      input.reduce<number>((widest, row) => Math.max(widest, array(row).length), 0),
    );
    const rows = Math.min(500, Math.max(1, Math.floor(MAX_CELLS / Math.max(1, columns))));
    if (input.length > rows || input.some((row) => array(row).length > columns))
      range.truncated = true;
    return input.slice(0, rows).map((row) =>
      array(row)
        .slice(0, columns)
        .map((item) => {
          if (typeof item === "string" && item.length > 1000) range.truncated = true;
          return convert(item);
        }),
    );
  };
  const values = grid(value.values, cell);
  if (values) range.values = values;
  for (const field of ["formulas", "numberFormats", "valueTypes", "text"] as const) {
    const rows = grid(value[field], cellText);
    if (rows) range[field] = rows;
  }
  return range;
}

function snapshotOf(raw: unknown): WorkbookSnapshotData {
  const value = record(raw);
  const snapshot: Mutable<WorkbookSnapshotData> = {
    workbookName: clip(value.workbookName),
    host: clip(value.host),
    platform: clip(value.platform),
    activeSheet: clip(value.activeSheet),
    sheets: array(value.sheets)
      .slice(0, 100)
      .map((entry) => {
        const item = record(entry);
        const sheet: Mutable<WorkbookSheetInfo> = {
          name: clip(item.name),
          visibility: clip(item.visibility),
        };
        if (present(item.id)) sheet.id = clip(item.id);
        if (present(item.position)) sheet.position = count(item.position);
        if (item.usedRangeAddress !== undefined)
          sheet.usedRangeAddress =
            item.usedRangeAddress === null ? null : clip(item.usedRangeAddress);
        if (present(item.rowCount)) sheet.rowCount = count(item.rowCount);
        if (present(item.columnCount)) sheet.columnCount = count(item.columnCount);
        return sheet;
      }),
    tables: array(value.tables)
      .slice(0, 100)
      .map((entry) => {
        const item = record(entry);
        const table: Mutable<WorkbookTableInfo> = { name: clip(item.name) };
        if (present(item.id)) table.id = clip(item.id);
        if (present(item.sheetName)) table.sheetName = clip(item.sheetName);
        if (present(item.address)) table.address = clip(item.address);
        if (present(item.rowCount)) table.rowCount = count(item.rowCount);
        if (present(item.headerCount)) table.headerCount = count(item.headerCount);
        if (Array.isArray(item.columns))
          table.columns = item.columns.slice(0, 64).map((column) => clip(column));
        return table;
      }),
    namedItems: array(value.namedItems)
      .slice(0, 200)
      .map((entry) => {
        const item = record(entry);
        const named: Mutable<WorkbookNamedItemInfo> = { name: clip(item.name) };
        if (present(item.type)) named.type = clip(item.type);
        if (present(item.formula)) named.formula = clip(item.formula, 4000);
        if (present(item.value)) named.value = clip(item.value, 4000);
        if (present(item.scope)) named.scope = clip(item.scope);
        if (present(item.sheetName)) named.sheetName = clip(item.sheetName);
        return named;
      }),
    capturedAt: number(value.capturedAt) || Date.now(),
  };
  if (
    value.truncated === true ||
    array(value.sheets).length > 100 ||
    array(value.tables).length > 100 ||
    array(value.namedItems).length > 200 ||
    array(value.tables).some((table) => array(record(table).columns).length > 64)
  )
    snapshot.truncated = true;
  if (Array.isArray(value.warnings))
    snapshot.warnings = value.warnings.slice(0, 12).map((warning) => clip(warning));
  if (string(value.version)) snapshot.version = clip(value.version);
  if (string(value.excelApiVersion)) snapshot.excelApiVersion = clip(value.excelApiVersion);
  if (string(value.calculationMode)) snapshot.calculationMode = clip(value.calculationMode);
  if (value.selection !== undefined) snapshot.selection = rangeOf(value.selection);
  return snapshot;
}

// The page already strips these; a page is not trusted to have done so.
const stripMarkup = (html: string) =>
  html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/\s(?:value|srcdoc|on[a-z]+)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/<input\b[^>]*\btype\s*=\s*["']?password\b[^>]*>/gi, "");

function domOf(raw: unknown): DomSummaryData {
  const value = record(raw);
  const dom: Mutable<DomSummaryData> = {
    title: clip(value.title),
    url: debugURL(string(value.url)).slice(0, 4000),
    elementCount: count(value.elementCount),
    elements: array(value.elements)
      .slice(0, 150)
      .map((entry) => {
        const item = record(entry);
        const element: Mutable<DomSummaryElement> = { tag: clip(item.tag, 64) };
        if (string(item.id)) element.id = clip(item.id);
        if (string(item.classes)) element.classes = clip(item.classes);
        if (string(item.role)) element.role = clip(item.role, 64);
        if (string(item.text)) element.text = clip(item.text, 300);
        if (typeof item.rect === "object" && item.rect !== null) {
          const rect = record(item.rect);
          element.rect = {
            x: number(rect.x),
            y: number(rect.y),
            width: number(rect.width),
            height: number(rect.height),
          };
        }
        return element;
      }),
  };
  if (typeof value.viewport === "object" && value.viewport !== null) {
    const viewport = record(value.viewport);
    dom.viewport = { width: count(viewport.width), height: count(viewport.height) };
  }
  if (typeof value.html === "string")
    dom.html = redactProbeText(stripMarkup(value.html.slice(0, 48_000)), 24_000);
  return dom;
}

function sanitizeEvaluation(value: unknown, depth = 0): unknown {
  if (depth > 10) return "(nested value omitted)";
  if (typeof value === "string") return redactProbeText(value, 140000);
  if (Array.isArray(value))
    return value.slice(0, 1000).map((item) => sanitizeEvaluation(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 1000)
        .map(([name, item]) => [
          name,
          /^(?:(?:access|refresh|id|auth)[_-]?token|api[_-]?key|authorization|client[_-]?secret|password|cookie|token|secret)$/i.test(
            name,
          )
            ? "[redacted]"
            : sanitizeEvaluation(item, depth + 1),
        ]),
    );
  }
  return value;
}

function evalOf(raw: unknown): EvalResultData {
  const value = record(raw);
  const result: Mutable<EvalResultData> = {
    resultType: clip(value.resultType, 64) || "unknown",
    preview: clip(value.preview, 8000),
    durationMs: Math.max(0, number(value.durationMs)),
  };
  if (value.value !== undefined) {
    const sanitized = sanitizeEvaluation(value.value);
    result.value = sanitized;
    if (sanitized && typeof sanitized === "object")
      result.preview = JSON.stringify(sanitized).slice(0, 8000);
    else if (typeof sanitized === "string") result.preview = sanitized.slice(0, 8000);
  }
  if (value.isError === true) result.isError = true;
  if (string(value.errorMessage)) result.errorMessage = clip(value.errorMessage, 4000);
  const debug = normalizeProbeDebug(value.debugInfo);
  if (debug) result.debugInfo = debug;
  return result;
}

type Prepared = { readonly args: Record<string, unknown> } | { readonly error: WorkbookError };
const refuse = (code: string, message: string): Prepared => ({ error: { code, message } });
const accept = (args: Record<string, unknown>): Prepared => ({ args });
// Checks one request and builds the page command's arguments, or says what is wrong.
function prepare(input: WorkbookRequest): Prepared {
  if (input.clientId !== undefined && !CLIENT_ID.test(input.clientId))
    return refuse("invalid_request", "clientId is not a probe client id. List clients first.");
  if (input.sheetName !== undefined && !SHEET_NAME.test(input.sheetName))
    return refuse(
      "invalid_request",
      "sheetName must be 1 to 31 characters without \\ / ? * [ ] or :.",
    );
  switch (input.action) {
    case "snapshot":
      return accept({
        ...(input.previewRows === undefined ? {} : { previewRows: input.previewRows }),
        ...(input.previewColumns === undefined ? {} : { previewColumns: input.previewColumns }),
      });
    case "readRange": {
      if (input.address !== undefined && input.name !== undefined)
        return refuse("invalid_request", "Pass either address or name, not both.");
      if (input.address !== undefined && !A1.test(input.address))
        return refuse(
          "invalid_request",
          "address must be an A1 reference such as B2, A1:D20, Sheet1!A:C or 'My Sheet'!1:5.",
        );
      if (input.address?.includes("!") && input.sheetName !== undefined) {
        const qualifier = input.address
          .slice(0, input.address.lastIndexOf("!"))
          .replace(/^'|'$/g, "")
          .replaceAll("''", "'");
        if (qualifier.toLowerCase() !== input.sheetName.toLowerCase())
          return refuse("invalid_request", "The sheet in address must match sheetName.");
      }
      if (input.name !== undefined && !DEFINED_NAME.test(input.name))
        return refuse("invalid_request", "name is not a valid defined name.");
      return accept({
        ...(input.address === undefined ? {} : { address: input.address }),
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.sheetName === undefined ? {} : { sheetName: input.sheetName }),
        ...(input.previewRows === undefined ? {} : { previewRows: input.previewRows }),
        ...(input.previewColumns === undefined ? {} : { previewColumns: input.previewColumns }),
        include: input.include?.length ? [...new Set(input.include)] : ["values"],
      });
    }
    case "domSummary":
      if (input.selector !== undefined && /[\p{Cc}<>{}]/u.test(input.selector))
        return refuse("invalid_request", "selector must be a plain CSS selector.");
      return accept({
        ...(input.selector?.trim() ? { selector: input.selector.trim() } : {}),
        ...(input.html ? { html: true } : {}),
      });
    case "eval":
      if (!input.code?.trim()) return refuse("invalid_request", "eval needs code.");
      if (LEAK.test(input.code))
        return refuse(
          "blocked",
          "The development evaluator refuses code that reads cookies, web storage or access tokens.",
        );
      return accept({ code: input.code, mode: input.mode ?? "expression" });
    case "reload":
      return accept(input.force ? { force: true } : {});
    case "clients":
      return accept({});
  }
}

const isResult = Schema.is(WorkbookResult);

export async function runWorkbook(
  deps: WorkbookDeps,
  input: WorkbookRequest,
): Promise<WorkbookResult> {
  const started = Date.now();
  const base = (clientId: string | null) => ({
    clientId,
    durationMs: Math.max(0, Math.round(Date.now() - started)),
    clients: deps.clients().slice(0, 20),
  });
  const failed = (clientId: string | null, error: WorkbookError): WorkbookResult => {
    deps.audit(`workbook ${input.action} failed: ${error.code}`, "error");
    return {
      ok: false,
      ...base(clientId),
      error: {
        code: redactProbeText(error.code, 80) || "failed",
        message: redactProbeText(error.message, 4000),
      },
    };
  };
  const prepared = prepare(input);
  if ("error" in prepared) return failed(null, prepared.error);
  if (input.action === "clients") return { ok: true, ...base(null) };
  const outcome = await deps.command({
    name: COMMANDS[input.action],
    args: prepared.args,
    ...(input.clientId === undefined ? {} : { clientId: input.clientId }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  });
  if (!outcome.ok) return failed(outcome.clientId, outcome.error);
  let result: WorkbookResult;
  try {
    const shared = { ok: true, ...base(outcome.clientId) };
    result =
      input.action === "snapshot"
        ? { ...shared, snapshot: snapshotOf(outcome.value) }
        : input.action === "readRange"
          ? { ...shared, range: rangeOf(outcome.value) }
          : input.action === "domSummary"
            ? { ...shared, dom: domOf(outcome.value) }
            : input.action === "eval"
              ? { ...shared, evalResult: evalOf(outcome.value) }
              : { ...shared, reloaded: record(outcome.value).reloading === true };
  } catch {
    return failed(outcome.clientId, {
      code: "invalid_response",
      message: "The add-in page returned a result that could not be read.",
    });
  }
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(result));
  } catch {
    size = Infinity;
  }
  if (size > MAX_RESULT_BYTES)
    return failed(outcome.clientId, {
      code: "too_large",
      message: "The result exceeded the size limit. Narrow the range, selector or expression.",
    });
  if (!isResult(result))
    return failed(outcome.clientId, {
      code: "invalid_response",
      message: "The add-in page returned a result in an unexpected shape.",
    });
  deps.audit(`workbook ${input.action} completed`, "info");
  return result;
}
