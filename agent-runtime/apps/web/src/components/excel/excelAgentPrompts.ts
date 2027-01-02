import type {
  BenchmarkReport,
  DoctorResult,
  ExcelIssue,
  ProbeDebugInfo,
  ProbeFinding,
  WorkbookRangeData,
} from "@t3tools/contracts/excel";

import { type ComposerThreadTarget, useComposerDraftStore } from "~/composerDraftStore";

import { formatRangeCsv } from "./analyzeOfficeBatching";
import { quoteSheetName } from "./excelLiveLogic";

export const PROBE_SETUP_PROMPT =
  "Set up the Cinderdeck Excel performance probe in this add-in project: run cinderdeck_excel_probe setup for the project root, apply the dev-server proxy and loader edits it returns, then tell me to restart the dev server and reload the task pane.";

/**
 * Stages a prompt into the thread's chat composer without sending it,
 * preserving any existing user draft text and avoiding duplicate appends.
 */
export function stageExcelAgentPrompt(target: ComposerThreadTarget, prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return false;
  const store = useComposerDraftStore.getState();
  const existing = store.getComposerDraft(target)?.prompt.trim() ?? "";
  if (existing.includes(trimmed)) return false;
  store.setPrompt(target, existing ? `${existing}\n\n${trimmed}` : trimmed);
  return true;
}

/**
 * Inserts a short live workbook reference (such as `Model!B2:D9 in Budget.xlsx`) at the end
 * of the composer draft so the agent reads the range live without pasting cell data.
 */
export function insertExcelRangeReference(
  target: ComposerThreadTarget,
  reference: string,
): boolean {
  const trimmed = reference.trim();
  if (!trimmed) return false;
  const store = useComposerDraftStore.getState();
  const existing = store.getComposerDraft(target)?.prompt ?? "";
  if (existing.includes(trimmed)) return false;
  if (!existing.trim()) {
    store.setPrompt(target, trimmed);
    return true;
  }
  const separator = /\s$/.test(existing) ? "" : " ";
  store.setPrompt(target, `${existing}${separator}${trimmed}`);
  return true;
}

export function buildLiveIssueFixPrompt(book: string, issue: ExcelIssue): string {
  const place = `${quoteSheetName(issue.sheet)}!${issue.address}`;
  const countSuffix = issue.count > 1 ? ` (${issue.count} cells)` : "";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- agent prompt staged verbatim into chat
  return `Fix the ${issue.kind} issue at ${place}${countSuffix} in ${book}, which is open in Excel: ${issue.detail}`;
}

export function buildFixErrorPrompt(input: {
  readonly message: string;
  readonly site?: string | undefined;
  readonly stack?: string | undefined;
  readonly debugInfo?: ProbeDebugInfo | undefined;
  readonly code?: string | undefined;
}): string {
  const lines = [
    "Fix this Excel add-in error captured in Cinderdeck Excel Studio:",
    "",
    `Error: ${input.message}`,
  ];
  if (input.site) lines.push(`Location: ${input.site}`);
  if (input.debugInfo) {
    lines.push(`Office.js code: ${input.debugInfo.code}`);
    if (input.debugInfo.innerCode) lines.push(`Inner code: ${input.debugInfo.innerCode}`);
    if (input.debugInfo.location) lines.push(`Office location: ${input.debugInfo.location}`);
    if (input.debugInfo.statement) lines.push(`Failing statement: ${input.debugInfo.statement}`);
    if (input.debugInfo.surrounding?.length) {
      lines.push("Surrounding statements:");
      for (const stmt of input.debugInfo.surrounding) lines.push(`  ${stmt}`);
    }
  }
  if (input.code) {
    lines.push("", "Code executed:", "```js", input.code.slice(0, 1500), "```");
  }
  if (input.stack) {
    lines.push("", "Details / stack:", "```", input.stack.slice(0, 1500), "```");
  }
  lines.push(
    "",
    "Locate the root cause in this add-in repository, fix it cleanly, and explain how to verify it in Excel.",
  );
  return lines.join("\n");
}

export function buildBatchingPrompt(finding: ProbeFinding): string {
  const lines = [
    `Optimize this Office.js batching issue detected by Cinderdeck Excel Studio (${finding.rule}):`,
    "",
    `Issue: ${finding.title}`,
    `Severity: ${finding.severity} · Occurrences: ${finding.count} · Total time: ${Math.round(finding.totalMs)} ms`,
  ];
  if (finding.site) lines.push(`Caller site: ${finding.site}`);
  lines.push(`Detail: ${finding.detail}`);
  if (finding.hint) lines.push(`Suggested direction: ${finding.hint}`);
  lines.push(
    "",
    "Refactor the relevant Excel.run / context.sync code to minimize round trips and avoid redundant loads, then explain the improvement.",
  );
  return lines.join("\n");
}

export function buildRangeAnalysisPrompt(range: WorkbookRangeData, question?: string): string {
  const csv = formatRangeCsv(range, "values").slice(0, 2500);
  const formulasCsv = range.formulas?.length
    ? formatRangeCsv(range, "formulas").slice(0, 2000)
    : "";
  const lines = [
    question?.trim() ||
      `Analyze this Excel range (${range.address}, ${range.rowCount}×${range.columnCount}):`,
    "",
    "Values (CSV):",
    "```csv",
    csv,
    "```",
  ];
  if (formulasCsv && formulasCsv !== csv) {
    lines.push("", "Formulas (CSV):", "```csv", formulasCsv, "```");
  }
  if (range.truncated) {
    lines.push(
      `Note: preview truncated to ${range.rowCount}×${range.columnCount} of ${range.totalRows ?? "?"}×${range.totalColumns ?? "?"}.`,
    );
  }
  return lines.join("\n");
}

export function buildBenchmarkOptimizePrompt(report: BenchmarkReport): string {
  const lines = [
    `Optimize the Excel add-in performance for benchmark "${report.name}" (${report.iterations} iterations):`,
    "",
  ];
  for (const step of report.steps) {
    const syncPart = `${step.syncs.p50} syncs (${Math.round(step.syncTime.p50)} ms)`;
    const reqPart = `${step.requests.p50} requests (${Math.round(step.requestTime.p50)} ms)`;
    const stallPart = step.jankMax.p50 > 0 ? `, max stall ${Math.round(step.jankMax.p50)} ms` : "";
    lines.push(
      `- ${step.label}: p50 ${Math.round(step.duration.p50)} ms, p95 ${Math.round(step.duration.p95)} ms (${syncPart}, ${reqPart}${stallPart})`,
    );
  }
  if (report.comparison) {
    const regressions = report.comparison.steps.filter((s) => s.verdict === "regression");
    if (regressions.length) {
      lines.push(
        "",
        `Regressions vs ${report.comparison.baselineName}: ${regressions.map((r) => `${r.label} (+${r.deltaP50Percent}%)`).join(", ")}`,
      );
    }
  }
  lines.push(
    "",
    "Profile the slowest step in the codebase, reduce Office.js sync round trips or main-thread stalls, and verify with a follow-up benchmark.",
  );
  return lines.join("\n");
}

export function buildDoctorSetupPrompt(
  doctor: DoctorResult | null,
  workspaceRoot?: string | null,
): string {
  const failing = doctor?.checks.filter((c) => c.status === "error" || c.status === "warn") ?? [];
  const lines = [
    "Help finish setting up the Mac Excel add-in development environment in Cinderdeck:",
  ];
  if (workspaceRoot) lines.push(`Project root: ${workspaceRoot}`);
  if (failing.length) {
    lines.push("", "Current Excel Doctor warnings/errors:");
    for (const check of failing) {
      lines.push(`- [${check.status.toUpperCase()}] ${check.title}: ${check.summary}`);
    }
  }
  lines.push(
    "",
    "Check the add-in manifest, dev server proxy, and Cinderdeck Excel probe setup (`cinderdeck_excel_probe setup` / `cinderdeck_excel_doctor`), apply any safe project edits needed, and tell me any manual macOS steps remaining.",
  );
  return lines.join("\n");
}
