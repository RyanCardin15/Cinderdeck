/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- a promise-based core around one native helper, like the other Excel services; Effect starts at the service below. */
// Live workbooks for agents and the Excel panel: any workbook open in Excel for Mac, with no
// add-in. Reads name their sheet, edits are checked, verified and recorded, and every change
// can be taken back from here because Excel's own Undo does not cover it.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ExcelChange,
  ExternalDebugError,
  type ExcelAnalyzeRequest,
  type ExcelCellsRequest,
  type ExcelEditRequest,
  type ExcelLiveRequest,
  type ExcelLiveResult,
  type ExcelLiveStatus,
} from "@t3tools/contracts/excel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import {
  isFormula,
  WorkbookModel,
  type CellValue,
  type Issue,
  type NamedRange,
} from "./ExcelAnalysis.ts";
import {
  clipToUsed,
  ExcelBooksAccess,
  locate,
  usedBox,
  type ExcelCall,
  type Located,
} from "./ExcelBook.ts";
import {
  countNewErrors,
  ExcelEdit,
  numberFormats,
  rectangles,
  undoSteps,
  type DoneStep,
  type EditGuard,
  type RecordStep,
} from "./ExcelEdits.ts";
import { columnLetters, quoteSheet, sameShape } from "./ExcelFormula.ts";
import {
  boxAddress,
  boxCells,
  boxOf,
  enteredCell,
  parsePlace,
  placeText,
  renderGrid,
  sameContent,
  shiftGrid,
  showCell,
  showContent,
  wireValue,
  type Box,
  type CellGrid,
} from "./ExcelGrid.ts";
import { externalDebugFailure } from "./ExternalDebugCDP.ts";
import { callExcel } from "./ExternalDebugMac.ts";

const SCAN_CELLS = 500_000;
const SCAN_MS = 15_000;
const SEEN_CELLS = 600_000;
const READ_CELLS = 120_000;
const SUMMARY_CELLS = 2_000;
const KEPT_CHANGES = 200;
// Changes hold what cells contained, so they are not kept for longer than they are of use.
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const KEPT_READERS = 8;
const invalid = (detail: string) => externalDebugFailure("invalid_command", detail.slice(0, 2000));

type Scan = {
  readonly at: number;
  readonly grids: ReadonlyArray<CellGrid>;
  readonly names: ReadonlyArray<NamedRange>;
  readonly skipped: ReadonlyArray<string>;
  model: WorkbookModel | null;
};
type Stored = {
  readonly change: ExcelChange;
  readonly actor: string;
  readonly path: string | null;
  readonly steps: ReadonlyArray<DoneStep>;
};
// What a caller was shown. `moved` marks a block whose references an edit has since rewritten.
type Seen = CellGrid & { readonly moved?: boolean };
type Checkpoint = {
  readonly id: string;
  readonly actor: string;
  readonly book: string;
  readonly scan: Scan;
};

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

export class LiveWorkbooks {
  private readonly access: ExcelBooksAccess;
  private readonly call: ExcelCall;
  private readonly directory: string | null;
  // Edits, and anything else that must see a still workbook, run one at a time.
  private tail: Promise<unknown> = Promise.resolve();
  // What each caller was last shown, newest first: it may overwrite only that, or blanks.
  private readonly seen = new Map<string, Seen[]>();
  // Cells a refusal has shown, which the same edit may overwrite when it is sent again.
  private readonly told = new Map<string, Set<string>>();
  private readonly scans = new Map<string, Scan>();
  private readonly checkpoints: Checkpoint[] = [];
  private changes: Stored[] = [];
  private loaded: Promise<void> | null = null;
  private paused = false;
  private readonly listeners = new Map<(status: ExcelLiveStatus) => void, string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private status: Omit<ExcelLiveStatus, "changes" | "paused"> | null = null;
  private polls = 0;
  private closed = false;

  constructor(call: ExcelCall, directory: string | null) {
    this.call = call;
    this.access = new ExcelBooksAccess(call);
    this.directory = directory;
  }

  private exclusive<A>(run: () => Promise<A>): Promise<A> {
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => undefined);
    return next;
  }

  // MARK: reading

  private note(actor: string, book: string, grid: CellGrid) {
    const id = `${actor}|${book.toLowerCase()}`;
    const kept = [grid, ...(this.seen.get(id) ?? [])];
    let cells = 0;
    this.seen.delete(id);
    for (const old of [...this.seen.keys()].slice(0, 1 - KEPT_READERS)) this.seen.delete(old);
    this.seen.set(
      id,
      kept.filter(
        (item) =>
          (cells += item.formulas.length * (item.formulas[0]?.length ?? 0)) <= SEEN_CELLS ||
          item === grid,
      ),
    );
  }

  private async open(name: string | undefined) {
    const book = (await this.access.book(name)).name;
    return { book, sheets: await this.access.sheets(book), names: await this.access.names(book) };
  }

  private async scan(book: string, fresh = false): Promise<Scan> {
    const known = this.scans.get(book);
    if (known && !fresh && Date.now() - known.at < SCAN_MS) return known;
    const sheets = await this.access.sheets(book);
    const names = await this.access.names(book);
    const grids: CellGrid[] = [];
    const skipped: string[] = [];
    let cells = 0;
    for (const sheet of sheets) {
      const used = usedBox(sheet);
      if (!used) {
        grids.push({ name: sheet.name, row: 1, column: 1, formulas: [], values: [] });
        continue;
      }
      if (cells + boxCells(used) > SCAN_CELLS) {
        skipped.push(sheet.name);
        continue;
      }
      cells += boxCells(used);
      grids.push(await this.access.read(book, sheet.name, used));
    }
    const scan: Scan = { at: Date.now(), grids, names, skipped, model: null };
    this.scans.delete(book);
    // Two are enough to go back and forth, and each can hold half a million cells.
    for (const name of [...this.scans.keys()].slice(0, -1)) this.scans.delete(name);
    this.scans.set(book, scan);
    return scan;
  }
  private model(scan: Scan): WorkbookModel {
    return (scan.model ??= new WorkbookModel(scan.grids, scan.names));
  }

  // Reads wait for a running edit: a what-if has trial values in the workbook while it works.
  async cells(actor: string, input: ExcelCellsRequest): Promise<string> {
    return input.action === "books" ? this.books() : this.exclusive(() => this.look(actor, input));
  }

  private async books(): Promise<string> {
    const { books, activeBook, manual } = await this.access.books();
    const selection = await this.access.selection();
    if (!books.length) return "Excel is running with no workbook open.";
    return [
      ...books.map((book) =>
        [
          book.name,
          book.saved === false ? "unsaved changes" : "",
          book.readOnly ? "read-only" : "",
          book.name === activeBook ? "in front" : "",
          book.path ?? "",
        ]
          .filter(Boolean)
          .join("\t"),
      ),
      ...(selection
        ? [
            `The user has ${placeText(selection.sheet, parsePlace(selection.address)?.box ?? boxOf(1, 1, 1, 1))} selected in ${selection.book}.`,
          ]
        : []),
      ...(manual ? ["Calculation is manual: values may be out of date."] : []),
      ...(books.some((book) => /^https?:/i.test(book.path ?? ""))
        ? ["A workbook stored online may save and share each edit by itself (AutoSave)."]
        : []),
    ].join("\n");
  }

  private async look(actor: string, input: ExcelCellsRequest): Promise<string> {
    if (input.action === "map") return this.map(input);
    if (input.action === "find") return this.find(input);

    const { book, sheets, names } = await this.open(input.book);
    const wanted = input.ranges ?? [];
    if (!wanted.length)
      throw invalid('read needs ranges, such as ["Sheet1!A1:F40"] or ["Sheet1"].');
    const detail = input.detail ?? "all";
    if (detail === "formats") {
      const parts: string[] = [];
      for (const range of wanted)
        parts.push(await this.formats(book, locate(range, sheets, names)));
      return parts.join("\n\n");
    }
    const maximum = Math.floor((input.maxChars ?? 24_000) / wanted.length);
    const parts: string[] = [];
    for (const range of wanted) {
      const located =
        range.trim().toLowerCase() === "selection"
          ? await this.selected(book, sheets)
          : locate(range, sheets, names);
      const box = clipToUsed(located);
      const columns = box.column2 - box.column1 + 1;
      if (detail === "none" && boxCells(box) > 1_000_000)
        throw externalDebugFailure("too_large", "Summarise at most 1,000,000 cells at a time.");
      // No reply shows more rows than this, so there is no reason to fetch them.
      const rows =
        detail === "none"
          ? box.row2 - box.row1 + 1
          : Math.min(box.row2 - box.row1 + 1, Math.max(1, Math.floor(READ_CELLS / columns)));
      const grid = await this.access.read(
        book,
        located.sheet.name,
        boxOf(box.row1, box.column1, rows, columns),
        true,
      );
      const shown = renderGrid(grid, detail, maximum, box.row2);
      // A summary stands in for the cells only where there are too many to show.
      if (detail !== "none" || boxCells(box) > SUMMARY_CELLS)
        this.note(actor, book, cut(grid, shown.shown));
      parts.push(shown.text);
    }
    return parts.join("\n\n");
  }

  // How cells look, one line per block that looks the same. Defaults are left out.
  private async formats(book: string, located: Located): Promise<string> {
    const box = clipToUsed(located);
    const rows = box.row2 - box.row1 + 1;
    const columns = box.column2 - box.column1 + 1;
    // Fonts and fills can only be asked for one cell at a time.
    const props = [
      "numberFormat",
      "align",
      "columnWidth",
      ...(rows * columns <= 120 ? ["bold", "italic", "wrap", "color", "fill"] : []),
    ];
    const found = await this.access.style(book, located.sheet.name, box, props);
    const plain = new Set<unknown>(["General", "general", "none", "#000000", false, null]);
    const lines: string[] = [];
    const missing: string[] = [];
    for (const name of props) {
      const values = found[name];
      if (!values) {
        missing.push(name);
        continue;
      }
      const height = name === "columnWidth" ? 1 : rows;
      for (const value of new Set(values))
        if (!plain.has(value))
          lines.push(
            `${name}\t${String(value)}\t${rectangles(
              height,
              columns,
              (r, c) => values[r * columns + c] === value,
            )
              .map((part) =>
                name === "columnWidth"
                  ? `${columnLetters(box.column1 + part.column1)}:${columnLetters(box.column1 + part.column2)}`
                  : boxAddress({
                      row1: box.row1 + part.row1,
                      row2: box.row1 + part.row2,
                      column1: box.column1 + part.column1,
                      column2: box.column1 + part.column2,
                    }),
              )
              .slice(0, 30)
              .join(", ")}`,
          );
    }
    return [
      `${placeText(located.sheet.name, box)}  formats that are not the default`,
      ...(lines.length ? lines : ["(none)"]),
      ...(missing.length ? [`Too varied to read at once: ${missing.join(", ")}`] : []),
      ...(rows * columns > 120
        ? ["Bold, italic, wrap, color and fill are read for up to 120 cells at a time."]
        : []),
    ].join("\n");
  }

  private async selected(book: string, sheets: Parameters<typeof locate>[1]): Promise<Located> {
    const selection = await this.access.selection();
    if (!selection || selection.book.toLowerCase() !== book.toLowerCase())
      throw invalid(`Nothing is selected in "${book}".`);
    return locate(`${quoteSheet(selection.sheet)}!${selection.address}`, sheets, []);
  }

  private async map(input: ExcelCellsRequest): Promise<string> {
    const { name: book } = await this.access.book(input.book);
    const scan = await this.scan(book);
    const model = this.model(scan);
    const groups = model.groups();
    const sheets = await this.access.sheets(book);
    const lines = [`${book}: ${plural(sheets.length, "sheet")}`];
    for (const sheet of sheets.slice(0, 80)) {
      const grid = scan.grids.find((item) => item.name === sheet.name);
      const flags = [sheet.visible ? "" : "hidden", sheet.protected ? "protected" : ""].filter(
        Boolean,
      );
      if (!grid || !sheet.used) {
        lines.push(
          `\n${quoteSheet(sheet.name)}  ${sheet.used || "empty"}${flags.length ? `  ${flags.join(", ")}` : ""}${sheet.used ? "  too large to scan; read it with detail none" : ""}`,
        );
        continue;
      }
      const filled = grid.values.flat().filter((value) => value !== null).length;
      const formulas = grid.formulas.flat().filter(isFormula).length;
      const own = groups.filter((group) => group.sheet === sheet.name);
      lines.push(
        `\n${quoteSheet(sheet.name)}  ${sheet.used}  ${plural(filled, "filled cell")}, ${plural(formulas, "formula")} in ${plural(own.length, "pattern")}${flags.length ? `  ${flags.join(", ")}` : ""}`,
      );
      const head = headerRow(grid);
      if (head) lines.push(`  header row ${head.row}: ${head.text}`);
      for (const group of own.sort((a, b) => b.count - a.count).slice(0, 5))
        lines.push(`  ${group.address}  ${group.formula.slice(0, 160)}`);
      if (own.length > 5) lines.push(`  … ${own.length - 5} more patterns`);
      const { charts } = await this.access
        .call("Excel.chart", { book, sheet: sheet.name, operation: "list" })
        .catch(() => ({ charts: [] }));
      if (Array.isArray(charts) && charts.length)
        lines.push(`  charts: ${charts.slice(0, 20).map(String).join(", ")}`);
    }
    const flows = model.flows();
    if (flows.length)
      lines.push(
        "\nsheets that read other sheets",
        ...flows
          .slice(0, 40)
          .map(
            (flow) =>
              `  ${quoteSheet(flow.to)} reads ${quoteSheet(flow.from)} (${plural(flow.count, "formula")})`,
          ),
      );
    if (scan.names.length)
      lines.push(
        "\nnames",
        ...scan.names.slice(0, 60).map((name) => `  ${name.name} ${name.refersTo}`),
      );
    return lines.join("\n");
  }

  private async find(input: ExcelCellsRequest): Promise<string> {
    const text = input.text?.toLowerCase();
    if (!text) throw invalid("find needs text.");
    const { name: book } = await this.access.book(input.book);
    const scan = await this.scan(book);
    const hits: string[] = [];
    let count = 0;
    for (const grid of scan.grids)
      grid.formulas.forEach((row, r) =>
        row.forEach((content, c) => {
          const value = grid.values[r]![c]!;
          if (content === null && value === null) return;
          const matches =
            String(content ?? "")
              .toLowerCase()
              .includes(text) ||
            String(value ?? "")
              .toLowerCase()
              .includes(text);
          if (!matches || ++count > 100) return;
          hits.push(
            [
              placeText(grid.name, boxOf(grid.row + r, grid.column + c, 1, 1)),
              showCell(value).slice(0, 200),
              isFormula(content) ? content.slice(0, 300) : "",
              labelOf(grid, r, c, typeof value !== "string"),
            ]
              .filter(Boolean)
              .join("\t"),
          );
        }),
      );
    return [
      `${plural(count, "match", "matches")} for "${input.text}" in ${book}${count > 100 ? ", first 100 shown" : ""}`,
      ...hits,
      ...(scan.skipped.length ? [`Not searched, too large: ${scan.skipped.join(", ")}`] : []),
    ].join("\n");
  }

  // MARK: editing

  private guard(actor: string, book: string): EditGuard {
    const id = `${actor}|${book.toLowerCase()}`;
    return {
      check: (sheet, before, marked) => {
        const blocks = (this.seen.get(id) ?? []).filter((grid) => grid.name === sheet);
        const unseen: Array<{ readonly line: string; readonly token: string }> = [];
        const stale: typeof unseen = [];
        const told = this.told.get(id);
        before.formulas.forEach((row, r) =>
          row.forEach((now, c) => {
            if (now === null || !marked(r, c)) return;
            const at = [before.row + r, before.column + c] as const;
            const grid = blocks.find(
              (item) => item.formulas[at[0] - item.row]?.[at[1] - item.column] !== undefined,
            );
            const known = grid?.formulas[at[0] - grid.row]?.[at[1] - grid.column] ?? null;
            if (grid && sameContent(known, now)) return;
            if (grid?.moved && isFormula(known) && isFormula(now) && sameShape(known, now)) return;
            const address = boxAddress(boxOf(at[0], at[1], 1, 1));
            const token = `${sheet}!${address}=${String(now)}`;
            if (told?.has(token)) return;
            const line = `${address} ${grid ? `was ${showContent(known).slice(0, 80) || "blank"}, now ` : ""}${showContent(now).slice(0, 120)}`;
            (grid ? stale : unseen).push({ line, token });
          }),
        );
        if (!unseen.length && !stale.length) return;
        const list = stale.length ? stale : unseen;
        const shown = list
          .slice(0, 20)
          .map((cell) => cell.line)
          .join("; ");
        // A refusal that shows all the cells it refused over lets the next try proceed.
        const short = list.length <= 20 && shown.length <= 1_600;
        if (short)
          this.told.set(
            id,
            new Set([...(told ?? []), ...list.map((cell) => cell.token)].slice(-200)),
          );
        throw invalid(
          stale.length
            ? `${plural(stale.length, "cell")} on ${quoteSheet(sheet)} changed since you read ${stale.length === 1 ? "it" : "them"}: ${shown.slice(0, 1_600)}. Decide whether the edit still applies, then ${short ? "send it again" : "read the range again"}.`
            : `The edit would overwrite ${plural(unseen.length, "filled cell")} on ${quoteSheet(sheet)} that you have not read: ${shown.slice(0, 1_600)}${short ? "" : "; …"}. ${short ? "If that is intended, send the edit again." : "Read the range first."}`,
        );
      },
      // Cells in between that the edit left out were not shown to anyone.
      wrote: (after, written) =>
        this.note(actor, book, {
          ...after,
          formulas: after.formulas.map((row, r) =>
            row.map((cell, c) => (written(r, c) ? cell : (undefined as unknown as CellValue))),
          ),
          values: [],
        }),
      moved: (change) => {
        const kept = (this.seen.get(id) ?? []).flatMap((grid): Seen[] => {
          if (change.kind === "rename")
            return [
              { ...grid, name: grid.name === change.from ? change.to : grid.name, moved: true },
            ];
          if (grid.name !== change.sheet) return [{ ...grid, moved: true }];
          return shiftGrid(grid, change.axis, change.box, change.operation).map((part) => ({
            ...part,
            moved: true,
          }));
        });
        this.seen.set(id, kept);
      },
    };
  }

  private blocked() {
    if (this.paused)
      throw externalDebugFailure(
        "busy",
        "The user has paused agent edits in the Excel panel. Tell them what you want to change and wait for them to resume.",
      );
  }

  edit(actor: string, threadId: string | null, input: ExcelEditRequest): Promise<string> {
    return this.exclusive(async () => {
      await this.load();
      if (input.action === "revert") {
        this.blocked();
        const change = await this.revert(actor, input.change ?? "");
        return [
          `Reverted ${change.id} (${change.label}) in ${change.book}.`,
          ...change.notes.filter((note) => note.startsWith("Not reverted")),
        ].join("\n");
      }
      if (input.action === "whatIf") return this.whatIf(actor, threadId, input);
      const ops = input.ops ?? [];
      if (!ops.length) throw invalid("apply needs at least one op.");
      const dryRun = input.dryRun === true;
      if (!dryRun) this.blocked();
      const book = await this.access.book(input.book);
      const sheets = await this.access.sheets(book.name);
      const errorsBefore = dryRun
        ? null
        : await this.access.errors(book.name, sheets).catch(() => null);
      const change = newId();
      const draft = this.draft(change, actor, threadId, book, input.label ?? "an edit");
      const edit = new ExcelEdit(
        this.access,
        book.name,
        this.guard(actor, book.name),
        dryRun,
        draft.record,
      );
      const id = `${actor}|${book.name.toLowerCase()}`;
      const seen = this.seen.get(id);
      try {
        await edit.run(ops, sheets);
        if (!dryRun) this.told.delete(id);
      } catch (cause) {
        // Everything is back where it was, and so is what the caller knows of it.
        if (seen) this.seen.set(id, seen);
        else this.seen.delete(id);
        if (!edit.stuck.length) {
          await draft.end();
          throw cause;
        }
        const label = `Left over: ${input.label ?? "a failed edit"}`;
        await this.keep({
          change: this.describe(change, edit, book.name, threadId, label),
          actor,
          path: book.path,
          steps: edit.stuck,
        });
        await draft.end();
        throw externalDebugFailure(
          "invalid_command",
          `${cause instanceof Error ? cause.message : "The edit failed."} What is left of it is recorded as ${change}; revert that to take it back.`,
        );
      } finally {
        this.scans.delete(book.name);
      }
      const { summary } = edit;
      const counts = [
        plural(summary.cells, "cell"),
        summary.formulas ? plural(summary.formulas, "formula") : "",
        summary.replacedFormulas
          ? `${plural(summary.replacedFormulas, "formula")} replaced by ${summary.replacedFormulas === 1 ? "a value" : "values"}`
          : "",
        summary.clearedFormulas ? `${plural(summary.clearedFormulas, "formula")} cleared` : "",
      ].filter(Boolean);
      if (dryRun)
        return [
          `Dry run on ${book.name}; nothing was changed.`,
          ...summary.places.slice(0, 40),
          counts.join(", "),
          ...summary.notes,
        ].join("\n");

      const written = countNewErrors(edit.written);
      const errorsAfter =
        errorsBefore === null
          ? null
          : await this.access
              .sheets(book.name)
              .then((now) => this.access.errors(book.name, now))
              .catch(() => null);
      const newErrors = Math.max(
        written.count,
        errorsAfter === null ? 0 : errorsAfter - errorsBefore!,
      );
      const made = this.describe(change, edit, book.name, threadId, input.label, newErrors);
      if (edit.done.length)
        await this.keep({ change: made, actor, path: book.path, steps: edit.done });
      await draft.end();
      return [
        edit.done.length
          ? `Applied ${change} to ${book.name} and read it back.`
          : `${book.name} already holds exactly that; nothing was written.`,
        ...made.places.slice(0, 40),
        counts.join(", "),
        book.manual ? "Calculation is manual, so results below may be out of date." : "",
        newErrors
          ? `${plural(newErrors, "cell")} now show${newErrors === 1 ? "s" : ""} an error${written.first.length ? `: ${written.first.join(", ")}` : " outside the edited range. Run cinderdeck_excel_analyze issues."}`
          : errorsBefore === null
            ? ""
            : "No new error values in the workbook.",
        ...resultLines(edit),
        ...made.notes,
      ]
        .filter(Boolean)
        .join("\n");
    });
  }

  private describe(
    id: string,
    { summary }: ExcelEdit,
    book: string,
    threadId: string | null,
    label: string | undefined,
    newErrors = 0,
  ): ExcelChange {
    return {
      id,
      at: Date.now(),
      threadId: threadId === null ? null : ThreadId.make(threadId),
      book,
      label: (label?.trim() || summary.places[0] || "Edit").slice(0, 200),
      state: "applied",
      places: summary.places.slice(0, 50).map((place) => place.slice(0, 400)),
      cells: summary.cells,
      formulas: summary.formulas,
      replacedFormulas: summary.replacedFormulas,
      newErrors,
      notes: summary.notes.slice(0, 20).map((text) => text.slice(0, 1000)),
    };
  }

  private async revert(actor: string | null, id: string): Promise<ExcelChange> {
    await this.load();
    const stored = this.changes.find(
      (item) => item.change.id === id && (actor === null || item.actor === actor),
    );
    if (!stored) throw invalid(`There is no change "${id}" to revert.`);
    if (stored.change.state === "reverted") throw invalid(`${id} was already reverted.`);
    const same = (item: Stored) =>
      item.change.book === stored.change.book && item.path === stored.path;
    const later = this.changes.find(
      (item) =>
        same(item) &&
        item.change.at > stored.change.at &&
        item.change.state === "applied" &&
        item.steps.some((step) => step.kind === "shift" || step.kind === "renameSheet"),
    );
    if (later)
      throw invalid(
        later.actor === stored.actor
          ? `${later.change.id} (${later.change.label}) moved cells or renamed a sheet after ${id}. Revert it first.`
          : `Another thread moved cells or renamed a sheet after ${id} (${later.change.label}). Ask the user to revert that there first.`,
      );
    const book = await this.access.book(stored.change.book);
    if (stored.path !== null && book.path !== stored.path)
      throw externalDebugFailure(
        "target_missing",
        `"${stored.change.book}" is open from another folder than the one ${id} changed.`,
      );
    const { left, failed } = await undoSteps(this.access, book.name, stored.steps).finally(() => {
      this.scans.delete(book.name);
      for (const key of this.seen.keys())
        if (key.endsWith(`|${book.name.toLowerCase()}`)) this.seen.delete(key);
    });
    if (failed.length) {
      // What did come back is done; the rest can be tried again.
      await this.keep({ ...stored, steps: failed });
      throw externalDebugFailure(
        "unavailable",
        `${id} ${failed.length === stored.steps.length ? "was not" : "is only partly"} reverted: ${left.slice(0, 10).join("; ")}. Then revert it again.`.slice(
          0,
          2000,
        ),
      );
    }
    const change: ExcelChange = {
      ...stored.change,
      state: "reverted",
      notes: [
        ...stored.change.notes,
        ...left.map((text) => `Not reverted: ${text}`.slice(0, 1000)),
      ].slice(-20),
    };
    await this.keep({ ...stored, change });
    return change;
  }

  // Tries inputs, lets Excel calculate, and puts the inputs back.
  private async whatIf(
    actor: string,
    threadId: string | null,
    input: ExcelEditRequest,
  ): Promise<string> {
    this.blocked();
    const open = await this.access.book(input.book);
    const { book, sheets, names } = await this.open(open.name);
    const { manual } = open;
    const cases = input.cases ?? [];
    const one = (range: string) => {
      const located = locate(range, sheets, names);
      if (located.kind !== "cells" || boxCells(located.box) !== 1)
        throw invalid(`whatIf inputs and outputs are single cells; "${range}" is not.`);
      if (located.sheet.protected) throw invalid(`"${located.sheet.name}" is protected.`);
      return { range, sheet: located.sheet.name, box: located.box };
    };
    const inputs = (input.inputs ?? []).map(one);
    const outputs = (input.outputs ?? []).map(one);
    if (!inputs.length || !outputs.length || !cases.length)
      throw invalid("whatIf needs inputs, outputs and cases.");
    if (cases.some((values) => values.length !== inputs.length))
      throw invalid(`Every case needs ${plural(inputs.length, "value")}, one per input.`);
    if (cases.length * (inputs.length + outputs.length) > 400)
      throw externalDebugFailure(
        "too_large",
        "Use fewer cases, inputs or outputs: at most 400 cells in total.",
      );
    const read = async (cell: (typeof inputs)[number]) =>
      this.access.read(book, cell.sheet, cell.box);
    const before: CellValue[] = [];
    for (const cell of inputs) before.push((await read(cell)).formulas[0]?.[0] ?? null);
    const lines = [[...inputs, ...outputs].map((cell) => cell.range).join("\t")];
    const row = async () => {
      if (manual) await this.access.call("Excel.calculate");
      const found: string[] = [];
      for (const cell of outputs) found.push(showCell((await read(cell)).values[0]?.[0] ?? null));
      return found.join("\t");
    };
    lines.push(
      `${before.map((value) => showContent(value)).join("\t")}\t${await row()}\tas it is now`,
    );
    const id = newId();
    const draft = this.draft(id, actor, threadId, open, "trial values");
    const steps = new Map<number, DoneStep>();
    // Dates and formulas change how an unformatted input looks, also when they are put back.
    const formats: Array<ReadonlyArray<CellValue> | undefined> = [];
    for (const [index, cell] of inputs.entries())
      formats.push(
        isFormula(before[index]) || cases.some((values) => typeof values[index] === "string")
          ? await numberFormats(this.access, book, cell.sheet, cell.box)
          : undefined,
      );
    const wrong: string[] = [];
    const stuck: DoneStep[] = [];
    try {
      const held = [...before];
      for (const values of cases) {
        const refused: string[] = [];
        for (const [index, cell] of inputs.entries()) {
          const { content, wire } = enteredCell(values[index]!);
          const step: DoneStep = {
            kind: "cells",
            sheet: cell.sheet,
            row: cell.box.row1,
            column: cell.box.column1,
            before: [[before[index]!]],
            after: [[content]],
            ...(formats[index] ? { formats: { before: formats[index] } } : {}),
          };
          await draft.record(index, step);
          steps.set(index, step);
          await this.access.write(book, cell.sheet, cell.box, [[wire]]);
          if (!isFormula(content)) {
            held[index] = content;
            continue;
          }
          // Excel drops a formula it cannot parse, and would calculate the last case again.
          const got = (await read(cell)).formulas[0]?.[0] ?? null;
          if (!sameContent(got, content) && (!isFormula(got) || sameContent(got, held[index]!)))
            refused.push(content.slice(0, 200));
          held[index] = got;
        }
        const shown = values.map((value) => showContent(value)).join("\t");
        lines.push(
          refused.length
            ? `${shown}\tnot tried: Excel refused ${refused.join(" and ")}`
            : `${shown}\t${await row()}`,
        );
      }
    } finally {
      for (const [index, step] of steps) {
        const cell = inputs[index]!;
        try {
          await this.access.write(book, cell.sheet, cell.box, [[wireValue(before[index]!)]]);
          const look = formats[index]?.[0];
          if (typeof look === "string")
            await this.access.call("Excel.format", {
              book,
              sheet: cell.sheet,
              address: boxAddress(cell.box),
              numberFormat: look,
            });
          if (sameContent((await read(cell)).formulas[0]?.[0] ?? null, before[index]!)) continue;
        } catch {
          // Recorded below, so that it can be tried again.
        }
        wrong.push(`${cell.range}, which held ${showContent(before[index]!) || "nothing"}`);
        stuck.push(step);
      }
      if (manual) await this.access.call("Excel.calculate").catch(() => undefined);
      if (stuck.length)
        await this.keep({
          change: interrupted(id, threadId, book, "trial values"),
          actor,
          path: open.path,
          steps: stuck,
        });
      await draft.end();
    }
    if (wrong.length)
      throw externalDebugFailure(
        "unavailable",
        `Could not put back ${wrong.join("; ")}. Revert ${id} to try again.\n${lines.join("\n")}`.slice(
          0,
          3000,
        ),
      );
    return [...lines, "Every input is back as it was."].join("\n");
  }

  // MARK: analysis

  analyze(actor: string, input: ExcelAnalyzeRequest): Promise<string> {
    return this.exclusive(() => this.examine(actor, input));
  }

  private async examine(actor: string, input: ExcelAnalyzeRequest): Promise<string> {
    await this.load();
    if (input.action === "changes") {
      const own = this.changes.filter((item) => item.actor === actor);
      return own.length
        ? own
            .slice(-50)
            .toReversed()
            .map(
              ({ change }) =>
                `${change.id}\t${change.state}\t${change.book}\t${change.label}\t${change.places.slice(0, 4).join("; ")}`,
            )
            .join("\n")
        : "This thread has not changed a workbook.";
    }
    const { name: book } = await this.access.book(input.book);
    if (input.action === "checkpoint") {
      const scan = await this.scan(book, true);
      const id = `k${NodeCrypto.randomUUID().slice(0, 8)}`;
      // Without the model, which is several times the size of the cells.
      this.checkpoints.push({ id, actor, book, scan: { ...scan, model: null } });
      const own = this.checkpoints.filter((item) => item.actor === actor);
      for (const old of own.slice(0, -3).concat(this.checkpoints.slice(0, -12)))
        if (this.checkpoints.includes(old))
          this.checkpoints.splice(this.checkpoints.indexOf(old), 1);
      return `Checkpoint ${id} of ${book}. Pass it as since to diff.${scan.skipped.length ? ` Not included, too large: ${scan.skipped.join(", ")}.` : ""}`;
    }
    if (input.action === "diff") return this.diff(actor, book, input.since);
    const scan = await this.scan(book);
    const model = this.model(scan);
    const skipped = scan.skipped.length
      ? [`Not scanned, too large: ${scan.skipped.join(", ")}`]
      : [];
    if (input.action === "issues") {
      const { issues, unchecked } = model.issues();
      return [
        issues.length
          ? `${plural(issues.length, "finding")} in ${book}`
          : `None found in ${book}. Checked for error values, cells that break the pattern around them, numbers stored as text, hard-coded numbers, circular, volatile, whole-column and external references.`,
        ...issues.slice(0, 80).map((issue) => this.issueLine(scan, issue)),
        ...(issues.length > 80 ? [`… ${issues.length - 80} more`] : []),
        ...(unchecked.length ? [`Too large to check: ${unchecked.join(", ")}`] : []),
        ...skipped,
      ].join("\n");
    }
    if (!input.range) throw invalid(`${input.action} needs range, such as Sheet1!F12.`);
    const located = locate(input.range, await this.access.sheets(book), scan.names);
    const depth = input.depth ?? 3;
    const { nodes, truncated, deeper } = model.trace(
      located.sheet.name,
      clipToUsed(located),
      input.action,
      {
        depth,
        limit: 120,
      },
    );
    const own = scan.grids.find((grid) => grid.name === located.sheet.name);
    const start =
      own?.formulas[located.box.row1 - own.row]?.[located.box.column1 - own.column] ?? null;
    return [
      `${placeText(located.sheet.name, located.box)}  ${showContent(start).slice(0, 500)}`,
      nodes.length
        ? ""
        : input.action === "precedents"
          ? "It reads no other cells."
          : "No formula in the workbook reads it.",
      ...nodes.map((node) => {
        const grid = scan.grids.find((item) => item.name === node.sheet);
        const at = parsePlace(node.address)?.box;
        return [
          `${"  ".repeat(node.depth)}${quoteSheet(node.sheet)}!${node.address}`,
          node.value === undefined ? "" : showCell(node.value).slice(0, 120) || "blank",
          node.formula?.slice(0, 300) ?? "",
          node.typed ? `typed among its formulas: ${node.typed}` : "",
          grid && at ? labelOf(grid, at.row1 - grid.row, at.column1 - grid.column) : "",
        ]
          .filter(Boolean)
          .join("\t");
      }),
      deeper ? `Stopped at depth ${depth}; there is more below. Pass a larger depth to go on.` : "",
      truncated ? "… more; use a smaller depth or trace one of these cells" : "",
      "INDIRECT, OFFSET and table references are not followed.",
      ...skipped,
    ]
      .filter(Boolean)
      .join("\n");
  }

  private issueLine(scan: Scan, issue: Issue): string {
    const grid = scan.grids.find((item) => item.name === issue.sheet);
    const at = parsePlace(issue.address)?.box;
    return [
      issue.severity,
      issue.kind,
      `${quoteSheet(issue.sheet)}!${issue.address}${issue.count > 1 ? ` and ${issue.count - 1} like it` : ""}`,
      issue.detail,
      issue.affected
        ? `${plural(issue.affected, "other cell")} ${issue.affected === 1 ? "fails" : "fail"} because of it: ${issue.reaches?.join(", ")}${issue.affected > (issue.reaches?.length ?? 0) ? ", …" : ""}`
        : "",
      grid && at ? labelOf(grid, at.row1 - grid.row, at.column1 - grid.column) : "",
    ]
      .filter(Boolean)
      .join("\t");
  }

  private async diff(actor: string, book: string, since: string | undefined): Promise<string> {
    const checkpoint = this.checkpoints.findLast(
      (item) =>
        item.actor === actor && item.book === book && (since === undefined || item.id === since),
    );
    if (!checkpoint)
      throw invalid("There is no such checkpoint. Make one with checkpoint before the change.");
    const now = await this.scan(book, true);
    const lines: string[] = [];
    let changed = 0;
    let recalculated = 0;
    for (const grid of now.grids) {
      const old = checkpoint.scan.grids.find((item) => item.name === grid.name);
      if (!old) {
        lines.push(`new sheet ${quoteSheet(grid.name)}`);
        continue;
      }
      const at = (source: CellGrid, kind: "formulas" | "values", row: number, column: number) =>
        source[kind][row - source.row]?.[column - source.column] ?? null;
      const last = (source: CellGrid) => ({
        row: source.row + source.formulas.length - 1,
        column: source.column + (source.formulas[0]?.length ?? 0) - 1,
      });
      const [a, b] = [last(old), last(grid)];
      for (let row = Math.min(old.row, grid.row); row <= Math.max(a.row, b.row); row++)
        for (
          let column = Math.min(old.column, grid.column);
          column <= Math.max(a.column, b.column);
          column++
        ) {
          const [was, is] = [at(old, "formulas", row, column), at(grid, "formulas", row, column)];
          if (sameContent(was, is)) {
            if (
              isFormula(is) &&
              !sameContent(at(old, "values", row, column), at(grid, "values", row, column))
            )
              recalculated++;
            continue;
          }
          if (++changed <= 150)
            lines.push(
              `${placeText(grid.name, boxOf(row, column, 1, 1))}\t${showContent(was).slice(0, 150) || "blank"}\t->\t${showContent(is).slice(0, 150) || "blank"}`,
            );
        }
    }
    const refers = (scan: Scan, name: string) =>
      scan.names.find((item) => item.name === name)?.refersTo;
    for (const name of new Set([...checkpoint.scan.names, ...now.names].map((item) => item.name))) {
      const [was, is] = [refers(checkpoint.scan, name), refers(now, name)];
      if (was !== is) lines.push(`name ${name}\t${was ?? "none"}\t->\t${is ?? "none"}`);
    }
    const shifts = this.changes.filter(
      ({ change, steps }) =>
        change.book === book &&
        change.at > checkpoint.scan.at &&
        steps.some((step) => step.kind === "shift"),
    );
    for (const old of checkpoint.scan.grids)
      if (!now.grids.some((grid) => grid.name === old.name) && !now.skipped.includes(old.name))
        lines.push(`sheet ${quoteSheet(old.name)} is gone`);
    return [
      `${plural(changed, "cell")} changed in ${book} since ${checkpoint.id}${changed > 150 ? ", first 150 shown" : ""}; ${plural(recalculated, "unchanged formula")} ${recalculated === 1 ? "has" : "have"} a new result.`,
      ...(shifts.length
        ? [
            `Rows or columns were inserted or deleted by ${shifts.map(({ change }) => change.id).join(", ")}. Cells are compared by address, so those that moved are listed too.`,
          ]
        : []),
      ...lines,
      "Formats and charts are not compared.",
      ...(now.skipped.length ? [`Not compared, too large: ${now.skipped.join(", ")}`] : []),
    ].join("\n");
  }

  // MARK: the panel

  async request(actor: string, input: ExcelLiveRequest): Promise<ExcelLiveResult> {
    switch (input.action) {
      case "allow":
        await this.call("Excel.permission", { prompt: true });
        void this.refresh(true);
        return {};
      case "sheets":
        return this.exclusive(async () => ({ sheets: await this.access.sheets(input.book) }));
      case "range": {
        const grid = await this.exclusive(() =>
          this.access.read(
            input.book,
            input.sheet,
            boxOf(input.row, input.column, input.rows, input.columns),
            true,
          ),
        );
        return {
          range: {
            book: input.book,
            sheet: input.sheet,
            address: boxAddress(boxOf(input.row, input.column, input.rows, input.columns)),
            row: input.row,
            column: input.column,
            cells: grid.formulas,
            values: grid.values,
            text: grid.text ?? [],
          },
        };
      }
      case "show":
        await this.call("Excel.select", {
          book: input.book,
          sheet: input.sheet,
          address: input.address,
        });
        return {};
      case "issues": {
        const scan = await this.exclusive(() => this.scan(input.book, true));
        const { issues, unchecked } = this.model(scan).issues();
        return {
          issues: issues
            .slice(0, 300)
            .map(({ reaches: _, ...issue }) => ({ ...issue, detail: issue.detail.slice(0, 1000) })),
          truncated: issues.length > 300,
          unchecked: [...unchecked, ...scan.skipped],
        };
      }
      case "trace": {
        const scan = await this.exclusive(() => this.scan(input.book));
        const box = parsePlace(input.address)?.box;
        if (!box) throw invalid("That is not a range.");
        const { nodes, truncated } = this.model(scan).trace(input.sheet, box, input.direction, {
          depth: 4,
          limit: 200,
        });
        return { trace: nodes, truncated, unchecked: [...scan.skipped] };
      }
      case "change": {
        await this.load();
        const stored = this.changes.find(
          (item) => item.change.id === input.id && item.actor === actor,
        );
        if (!stored) throw invalid("That change is no longer recorded.");
        return { change: stored.change, blocks: changeBlocks(stored.steps) ?? [] };
      }
      case "revert":
        return this.exclusive(async () => ({ change: await this.revert(actor, input.id) }));
      case "pause":
        await this.load();
        this.paused = input.paused;
        this.publish();
        // A restart must not set agents loose on a workbook the user closed to them.
        if (this.directory !== null) {
          const file = NodePath.join(this.directory, "paused");
          if (input.paused) {
            await NodeFSP.mkdir(this.directory, { recursive: true, mode: 0o700 });
            await NodeFSP.writeFile(file, "", { mode: 0o600 });
          } else await NodeFSP.rm(file, { force: true });
        }
        return {};
    }
  }

  subscribe(actor: string, listener: (status: ExcelLiveStatus) => void): () => void {
    this.listeners.set(listener, actor);
    void this.load().then(() => {
      if (this.status && this.listeners.has(listener)) listener(this.view(actor));
    });
    if (this.listeners.size === 1) void this.refresh(true);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) clearTimeout(this.timer);
    };
  }

  private view(actor: string): ExcelLiveStatus {
    const status = this.status ?? {
      running: false,
      automation: "unknown" as const,
      books: [],
      selection: null,
      problem: null,
    };
    return {
      ...status,
      paused: this.paused,
      changes: this.changes
        .filter((item) => item.actor === actor)
        .slice(-100)
        .toReversed()
        .map((item) => item.change),
    };
  }
  private publish() {
    for (const [listener, actor] of this.listeners) listener(this.view(actor));
  }

  // Follows the selection while someone is looking, and the list of workbooks less often.
  private async refresh(full = false): Promise<void> {
    clearTimeout(this.timer);
    if (this.closed || this.listeners.size === 0) return;
    const before = JSON.stringify(this.status);
    let wait = 1_200;
    try {
      const known = this.status;
      const granted = known?.automation === "granted" && known.running && known.problem === null;
      const state = granted && !full ? null : await this.call("Excel.permission", {});
      const running = state === null || state.running === true;
      const automation =
        state === null
          ? ("granted" as const)
          : state.automation === "granted" ||
              state.automation === "denied" ||
              state.automation === "undetermined"
            ? state.automation
            : ("unknown" as const);
      if (!running || automation !== "granted") {
        this.status = { running, automation, books: [], selection: null, problem: null };
        wait = 3_000;
      } else {
        const selection = await this.access.selection();
        const stale =
          full ||
          known === null ||
          this.polls++ % 6 === 0 ||
          !known.books.some((book) => book.name === selection?.book);
        const books = stale ? (await this.access.books()).books : known.books;
        this.status = { running, automation, books: [...books], selection, problem: null };
      }
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : "Excel did not answer.";
      const gone = isDebugError(cause) && ["app_missing", "disconnected"].includes(cause.reason);
      const denied = isDebugError(cause) && cause.reason === "automation_permission";
      this.status = {
        running: !gone,
        automation: denied ? "denied" : (this.status?.automation ?? "unknown"),
        books: gone || denied ? [] : (this.status?.books ?? []),
        selection: null,
        problem: gone || denied ? null : reason,
      };
      wait = 4_000;
    }
    if (JSON.stringify(this.status) !== before) this.publish();
    if (this.closed || this.listeners.size === 0) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), wait);
    this.timer.unref();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.listeners.clear();
  }

  // MARK: the journal

  private load(): Promise<void> {
    return (this.loaded ??= (async () => {
      if (this.directory === null) return;
      const files = await NodeFSP.readdir(this.directory).catch((): string[] => []);
      if (files.includes("paused")) this.paused = true;
      const found: Stored[] = [];
      const unfinished: Stored[] = [];
      for (const file of files) {
        const [, id, kind] = /^(x[0-9a-f]{8})\.(json|part)$/.exec(file) ?? [];
        if (!id) continue;
        const path = NodePath.join(this.directory, file);
        const text = await NodeFSP.readFile(path, "utf8").catch(() => "");
        const stored = kind === "json" ? parseStored(text) : parseDraft(text);
        // Whatever is not a change this wrote, such as a file cut short, cannot be reverted.
        const usable = stored?.change.id === id && stored.steps.length > 0 ? stored : null;
        if (kind === "json" && usable && usable.change.at > Date.now() - KEPT_MS)
          found.push(usable);
        else if (kind === "part" && usable && !files.includes(`${id}.json`))
          unfinished.push(usable);
        else if (kind === "part" || usable) await NodeFSP.rm(path, { force: true });
      }
      this.changes = [...found, ...unfinished, ...this.changes].sort(
        (a, b) => a.change.at - b.change.at,
      );
      for (const stored of unfinished) {
        await this.store(stored);
        await NodeFSP.rm(NodePath.join(this.directory, `${stored.change.id}.part`), {
          force: true,
        });
      }
    })());
  }

  // What an edit has done so far, on disk while it runs. If the server stops before the edit is
  // finished, the next one finds this and can still take it back.
  private draft(
    id: string,
    actor: string,
    threadId: string | null,
    book: { readonly name: string; readonly path: string | null },
    label: string,
  ): { readonly record: RecordStep; readonly end: () => Promise<void> } {
    const file = this.directory === null ? null : NodePath.join(this.directory, `${id}.part`);
    let begun = false;
    return {
      record: async (index, step) => {
        if (file === null) return;
        const head = {
          change: interrupted(id, threadId, book.name, label),
          actor,
          path: book.path,
        };
        try {
          if (!begun) await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
          await NodeFSP.appendFile(
            file,
            `${begun ? "" : `${JSON.stringify(head)}\n`}${JSON.stringify({ index, step })}\n`,
            { mode: 0o600 },
          );
          begun = true;
        } catch {
          // The edit can still be taken back for as long as this server runs.
        }
      },
      end: async () => {
        if (file !== null && begun) await NodeFSP.rm(file, { force: true }).catch(() => undefined);
      },
    };
  }

  private async keep(stored: Stored): Promise<void> {
    await this.load();
    const at = this.changes.findIndex((item) => item.change.id === stored.change.id);
    if (at >= 0) this.changes[at] = stored;
    else this.changes.push(stored);
    const dropped = this.changes.splice(0, Math.max(0, this.changes.length - KEPT_CHANGES));
    this.publish();
    await this.store(stored, dropped);
  }

  private async store(stored: Stored, dropped: ReadonlyArray<Stored> = []): Promise<void> {
    if (this.directory === null) return;
    const file = (id: string) => NodePath.join(this.directory!, `${id}.json`);
    try {
      await NodeFSP.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const temporary = `${file(stored.change.id)}.tmp`;
      await NodeFSP.writeFile(temporary, JSON.stringify(stored), { mode: 0o600 });
      await NodeFSP.rename(temporary, file(stored.change.id));
      for (const old of dropped) await NodeFSP.rm(file(old.change.id), { force: true });
    } catch {
      // The edit itself succeeded and can still be reverted until the server restarts.
    }
  }
}

const newId = () => `x${NodeCrypto.randomUUID().slice(0, 8)}`;

const interrupted = (
  id: string,
  threadId: string | null,
  book: string,
  label: string,
): ExcelChange => ({
  id,
  at: Date.now(),
  threadId: threadId === null ? null : ThreadId.make(threadId),
  book,
  label: `Unfinished: ${label}`.slice(0, 200),
  state: "applied",
  places: [],
  cells: 0,
  formulas: 0,
  replacedFormulas: 0,
  newErrors: 0,
  notes: ["This stopped halfway. Revert it to take back what it had done."],
});

const isChange = Schema.is(ExcelChange);
const STEPS = new Set(["cells", "format", "shift", "addSheet", "renameSheet", "name", "chart"]);
function parseStored(text: string): Stored | null {
  try {
    const value = JSON.parse(text) as Stored;
    return isChange(value.change) &&
      typeof value.actor === "string" &&
      (value.path === null || typeof value.path === "string") &&
      value.steps.every((step) => STEPS.has(step.kind))
      ? value
      : null;
  } catch {
    return null;
  }
}
function parseDraft(text: string): Stored | null {
  const [head, ...lines] = text.split("\n");
  const steps: DoneStep[] = [];
  for (const line of lines)
    try {
      const { index, step } = JSON.parse(line) as { index: number; step: DoneStep };
      steps[index] = step;
    } catch {
      // The last line, if the server stopped while writing it: that step was never begun.
    }
  // How far the last step got is not known.
  const last = steps.at(-1);
  if (last?.kind === "cells") steps[steps.length - 1] = { ...last, tried: true };
  try {
    return parseStored(
      JSON.stringify({ ...(JSON.parse(head!) as object), steps: steps.filter(Boolean) }),
    );
  } catch {
    return null;
  }
}

const cut = (grid: CellGrid, box: Box): CellGrid => ({
  ...grid,
  formulas: grid.formulas.slice(0, box.row2 - grid.row + 1),
  values: [],
});

// The nearest text to the left and above: what a person would call this cell.
function labelOf(grid: CellGrid, r: number, c: number, heading = true): string {
  const words = (value: CellValue | undefined) =>
    typeof value === "string" && value.trim() !== "" && !value.startsWith("#")
      ? value.trim().slice(0, 60)
      : null;
  let left: string | null = null;
  for (let column = c - 1; column >= 0 && !left; column--) left = words(grid.values[r]?.[column]);
  let above: string | null = null;
  for (let row = Math.min(r, grid.values.length) - 1; heading && row >= 0 && !above; row--)
    above = words(grid.values[row]?.[c]);
  return left || above ? `[${[left, above].filter(Boolean).join(" / ")}]` : "";
}

function headerRow(grid: CellGrid): { readonly row: number; readonly text: string } | null {
  for (let r = 0; r < Math.min(20, grid.values.length); r++) {
    const cells = grid.values[r]!;
    if (cells.filter((value) => typeof value === "string" && value !== "").length < 2) continue;
    return {
      row: grid.row + r,
      text: cells
        .map((value, c) =>
          value === null ? "" : `${columnLetters(grid.column + c)} ${showCell(value).slice(0, 30)}`,
        )
        .filter(Boolean)
        .slice(0, 16)
        .join(" | "),
    };
  }
  return null;
}

// The values Excel computed for a small edit, so nobody has to read them again.
function resultLines(edit: ExcelEdit): string[] {
  const lines = new Map<string, string>();
  for (const { sheet, after } of edit.written)
    after.formulas.forEach((row, r) =>
      row.forEach((content, c) => {
        if (!isFormula(content)) return;
        const at = placeText(sheet, boxOf(after.row + r, after.column + c, 1, 1));
        lines.set(at, `${at} = ${showCell(after.values[r]![c]!).slice(0, 120) || "blank"}`);
      }),
    );
  const shown = [...lines.values()].slice(0, 25);
  return lines.size > shown.length
    ? [...shown, `… ${lines.size - shown.length} more results`]
    : shown;
}

const BLOCK_ROWS = 60;
const BLOCK_COLUMNS = 20;
function changeBlocks(steps: ReadonlyArray<DoneStep>): ExcelLiveResult["blocks"] {
  return steps.slice(0, 40).flatMap((step) => {
    const block =
      step.kind === "cells"
        ? { ...step, before: step.before, after: step.after }
        : step.kind === "shift" && step.removed
          ? {
              ...step.removed,
              sheet: step.sheet,
              before: step.removed.cells,
              after: step.removed.cells.map((row) => row.map(() => null)),
            }
          : null;
    if (!block) return [];
    const clip = (rows: ReadonlyArray<ReadonlyArray<CellValue>>) =>
      rows.slice(0, BLOCK_ROWS).map((row) => row.slice(0, BLOCK_COLUMNS));
    return [
      {
        sheet: block.sheet,
        row: block.row,
        column: block.column,
        before: clip(block.before),
        after: clip(block.after),
        clipped: block.before.length > BLOCK_ROWS || (block.before[0]?.length ?? 0) > BLOCK_COLUMNS,
      },
    ];
  });
}

// MARK: service

const isDebugError = Schema.is(ExternalDebugError);
type Result<A> = Effect.Effect<A, ExternalDebugError>;

// How to reach Excel; tests stand in a workbook of their own.
export class ExcelTransport extends Context.Service<ExcelTransport, { readonly call: ExcelCall }>()(
  "t3/excel/ExcelLive/ExcelTransport",
) {}

export class ExcelLive extends Context.Service<
  ExcelLive,
  {
    readonly cells: (actor: string, input: ExcelCellsRequest) => Result<string>;
    readonly edit: (
      actor: string,
      threadId: string | null,
      input: ExcelEditRequest,
    ) => Result<string>;
    readonly analyze: (actor: string, input: ExcelAnalyzeRequest) => Result<string>;
    readonly request: (actor: string, input: ExcelLiveRequest) => Result<ExcelLiveResult>;
    readonly subscribe: (actor: string) => Stream.Stream<ExcelLiveStatus>;
  }
>()("t3/excel/ExcelLive") {}

const make = Effect.gen(function* () {
  const transport = yield* ExcelTransport;
  const config = yield* Effect.serviceOption(ServerConfig);
  const live = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new LiveWorkbooks(
          transport.call,
          Option.match(config, {
            onNone: () => null,
            onSome: (value) => NodePath.join(value.stateDir, "excel-changes"),
          }),
        ),
    ),
    (value) => Effect.sync(() => value.close()),
  );
  const attempt = <A>(run: () => Promise<A>): Result<A> =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        isDebugError(cause)
          ? cause
          : externalDebugFailure(
              "unavailable",
              cause instanceof Error ? cause.message : "Excel could not be reached.",
              cause,
            ),
    });
  return ExcelLive.of({
    cells: Effect.fn("ExcelLive.cells")((actor, input) => attempt(() => live.cells(actor, input))),
    edit: Effect.fn("ExcelLive.edit")((actor, threadId, input) =>
      // An edit that has started finishes or is taken back even if its caller goes away: the
      // promise does not know about interruption, and nobody has to wait for it.
      attempt(() => live.edit(actor, threadId, input)),
    ),
    analyze: Effect.fn("ExcelLive.analyze")((actor, input) =>
      attempt(() => live.analyze(actor, input)),
    ),
    request: Effect.fn("ExcelLive.request")((actor, input) =>
      attempt(() => live.request(actor, input)),
    ),
    subscribe: (actor) =>
      Stream.callback<ExcelLiveStatus>(
        (mailbox) =>
          Effect.gen(function* () {
            const stop = live.subscribe(actor, (status) => {
              Queue.offerUnsafe(mailbox, status);
            });
            yield* Effect.addFinalizer(() => Effect.sync(stop));
          }),
        { bufferSize: 4, strategy: "sliding" },
      ),
  });
});

export const layer = Layer.effect(ExcelLive, make);
export const layerLive = layer.pipe(
  Layer.provide(Layer.succeed(ExcelTransport, { call: callExcel })),
);
