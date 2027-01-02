import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { WorkbookCellValue, WorkbookRangeData } from "@t3tools/contracts/excel";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon, MessageSquarePlusIcon } from "lucide-react";
import { useState } from "react";

import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";

import { formatRangeCsv, isExcelErrorValue } from "./analyzeOfficeBatching";
import { buildRangeAnalysisPrompt, stageExcelAgentPrompt } from "./excelAgentPrompts";
import styles from "./excelStudio.module.css";

type GridDisplayMode = "values" | "formulas" | "both";

const DISPLAY_MODES: ReadonlyArray<readonly [GridDisplayMode, string]> = [
  ["values", msg("Values")],
  ["formulas", msg("Formulas")],
  ["both", msg("Both")],
];

function columnLettersToIndex(letters: string): number {
  let result = 0;
  for (const ch of letters.toUpperCase()) {
    result = result * 26 + (ch.charCodeAt(0) - 64);
  }
  return result - 1;
}

function indexToColumnLetters(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function parseRangeOrigin(address: string): {
  readonly startCol: number;
  readonly startRow: number;
} {
  const firstArea = address.split(",")[0] ?? address;
  const afterBang = firstArea.includes("!")
    ? firstArea.slice(firstArea.lastIndexOf("!") + 1)
    : firstArea;
  const firstCell = (afterBang.split(":")[0] ?? "").replaceAll("$", "").trim();
  const cellMatch = /^([A-Za-z]+)(\d+)$/.exec(firstCell);
  if (cellMatch?.[1] && cellMatch[2]) {
    return {
      startCol: columnLettersToIndex(cellMatch[1]),
      startRow: Math.max(1, Number.parseInt(cellMatch[2], 10)),
    };
  }
  const colMatch = /^([A-Za-z]+)$/.exec(firstCell);
  if (colMatch?.[1]) {
    return {
      startCol: columnLettersToIndex(colMatch[1]),
      startRow: 1,
    };
  }
  const rowMatch = /^(\d+)$/.exec(firstCell);
  if (rowMatch?.[1]) {
    return {
      startCol: 0,
      startRow: Math.max(1, Number.parseInt(rowMatch[1], 10)),
    };
  }
  return { startCol: 0, startRow: 1 };
}

function displayCellValue(value: WorkbookCellValue | undefined, text: string | undefined): string {
  if (text !== undefined && text !== "") return text;
  if (value === null || value === undefined) return "";
  return String(value);
}

export function ExcelRangeGrid({
  threadRef,
  composerDraftTarget,
  range,
  onNotice,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget?: ComposerThreadTarget | undefined;
  readonly range: WorkbookRangeData;
  readonly onNotice?: (message: string) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const composerRef = useComposerHandleContext();
  const [mode, setMode] = useState<GridDisplayMode>("values");
  const [copiedKind, setCopiedKind] = useState<"" | "json" | "csv">("");

  const draftTarget = composerDraftTarget ?? threadRef;
  const hasFormulas = Boolean(range.formulas?.length);
  const effectiveMode: GridDisplayMode = !hasFormulas && mode !== "values" ? "values" : mode;
  const { startCol, startRow } = parseRangeOrigin(range.address);

  const rowCount = Math.max(
    range.values?.length ?? 0,
    range.formulas?.length ?? 0,
    range.text?.length ?? 0,
  );
  const colCount = Math.max(
    range.columnCount,
    range.values?.[0]?.length ?? 0,
    range.formulas?.[0]?.length ?? 0,
  );

  const columns = Array.from({ length: colCount }, (_, offset) => ({
    offset,
    letter: indexToColumnLetters(startCol + offset),
  }));
  const rows = Array.from({ length: rowCount }, (_, offset) => ({
    offset,
    rowNum: startRow + offset,
  }));

  function copy(kind: "json" | "csv") {
    const payload =
      kind === "csv"
        ? formatRangeCsv(range, effectiveMode === "formulas" ? "formulas" : "values")
        : JSON.stringify(range, null, 2);
    void navigator.clipboard?.writeText(payload);
    setCopiedKind(kind);
    const formatLabel = kind.toUpperCase();
    onNotice?.(gt`Copied ${{ address: range.address }} as ${{ format: formatLabel }}.`);
    setTimeout(() => setCopiedKind(""), 1400);
  }

  return (
    <div className={styles.gridShell}>
      <div className={styles.gridToolbar}>
        <span className={styles.gridAddress} dir="ltr">
          {range.address}
        </span>
        {range.truncated ? (
          <span className={styles.badge} data-tone="warn">
            <T>
              <Var>{range.rowCount}</Var>×<Var>{range.columnCount}</Var> of{" "}
              <Var>{range.totalRows ?? "?"}</Var>×<Var>{range.totalColumns ?? "?"}</Var>
            </T>
          </span>
        ) : (
          <span className={styles.badge}>
            {range.rowCount}×{range.columnCount}
          </span>
        )}
        {hasFormulas ? (
          <div className={styles.segmented} role="group" aria-label={gt`Cell display mode`}>
            {DISPLAY_MODES.map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={effectiveMode === key}
                onClick={() => setMode(key)}
              >
                {resolve(label)}
              </button>
            ))}
          </div>
        ) : null}
        <button type="button" className={styles.quickBtn} onClick={() => copy("csv")}>
          {copiedKind === "csv" ? <CheckIcon size={11} /> : <CopyIcon size={11} />} CSV
        </button>
        <button type="button" className={styles.quickBtn} onClick={() => copy("json")}>
          {copiedKind === "json" ? <CheckIcon size={11} /> : <CopyIcon size={11} />} JSON
        </button>
        <button
          type="button"
          className={styles.quickBtn}
          onClick={() => {
            stageExcelAgentPrompt(draftTarget, buildRangeAnalysisPrompt(range));
            composerRef?.current?.focusAtEnd();
            onNotice?.(
              gt`Added ${{ address: range.address }} to the message box. Review and send.`,
            );
          }}
        >
          <MessageSquarePlusIcon size={11} /> <T>Send to agent</T>
        </button>
      </div>

      {rowCount > 0 && colCount > 0 ? (
        <div className={styles.gridScroll}>
          <table className={styles.gridTable} aria-label={gt`Range ${{ address: range.address }}`}>
            <thead>
              <tr>
                <th scope="col" aria-label={gt`Row`} />
                {columns.map((col) => (
                  <th key={col.letter} scope="col">
                    {col.letter}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.rowNum}>
                  <th scope="row">{row.rowNum}</th>
                  {columns.map((col) => {
                    const rawVal = range.values?.[row.offset]?.[col.offset];
                    const formattedText = range.text?.[row.offset]?.[col.offset];
                    const formula = range.formulas?.[row.offset]?.[col.offset];
                    const valText = displayCellValue(rawVal, formattedText);
                    const isError =
                      isExcelErrorValue(rawVal) ||
                      isExcelErrorValue(formattedText) ||
                      range.valueTypes?.[row.offset]?.[col.offset]?.toLowerCase() === "error";
                    const isFormula = typeof formula === "string" && formula.startsWith("=");
                    const isNumeric = typeof rawVal === "number";

                    const cellClass = isError
                      ? styles.gridCellError
                      : effectiveMode === "formulas" && isFormula
                        ? styles.gridCellFormula
                        : isNumeric
                          ? styles.gridCellNumber
                          : undefined;

                    return (
                      <td
                        key={`${col.letter}${row.rowNum}`}
                        className={cellClass}
                        data-formula={isFormula ? formula : undefined}
                        dir={effectiveMode === "formulas" && isFormula ? "ltr" : "auto"}
                      >
                        {effectiveMode === "formulas" ? (
                          isFormula ? (
                            formula
                          ) : (
                            valText
                          )
                        ) : effectiveMode === "both" ? (
                          <>
                            <span>{valText}</span>
                            {isFormula ? (
                              <span className={styles.gridCellSub}>{formula}</span>
                            ) : null}
                          </>
                        ) : (
                          valText
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className={styles.notice} style={{ margin: 10 }}>
          <T>
            Range <Var>{range.address}</Var> has no cell values.
          </T>
        </p>
      )}
    </div>
  );
}
