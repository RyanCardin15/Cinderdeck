import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  BenchmarkComparison,
  BenchmarkListing,
  BenchmarkReport,
  BenchmarkStep,
  DebugKey,
} from "@t3tools/contracts/excel";
import { type M, mSource, msg, T, useGT, useMessages } from "gt-react";
import {
  CopyIcon,
  MessageSquarePlusIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  TagIcon,
  Trash2Icon,
} from "lucide-react";
import { type FormEvent, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { excelEnvironment, useExcelCanOperate } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { formatBenchmarkMarkdown } from "./analyzeOfficeBatching";
import { buildBenchmarkOptimizePrompt, stageExcelAgentPrompt } from "./excelAgentPrompts";
import styles from "./excelStudio.module.css";
import { selectExcelStudioThread, useExcelStudioStore } from "./useExcelStudioStore";

const PRESETS: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly steps: ReadonlyArray<BenchmarkStep>;
}> = [
  {
    id: "recalc",
    label: msg("Recalc (F9)"),
    name: "Workbook Recalc (F9)",
    steps: [{ label: msg("Recalc"), action: "key", key: "F9" }],
  },
  {
    id: "taskpane-click",
    label: msg("Taskpane click"),
    name: "Taskpane Interaction",
    steps: [{ label: msg("Click taskpane"), action: "click", x: 0.85, y: 0.5 }],
  },
  {
    id: "scroll-grid",
    label: msg("Scroll grid"),
    name: "Worksheet Scroll",
    steps: [{ label: msg("Scroll sheet"), action: "scroll", x: 0.4, y: 0.5, deltaY: 320 }],
  },
];

const BENCHMARK_KEYS = ["F9", "Enter", "F2", "Tab", "Escape", "ArrowDown"] as const;

const failureText = (value: unknown, m: M = mSource) =>
  typeof value === "object" && value !== null && "message" in value
    ? String(value.message)
    : m(msg("Benchmark action failed."));

export function ExcelBenchmarkLauncher({
  threadRef,
  sessionId,
  reports,
  onStarted,
  onNotice,
  onError,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly sessionId?: string | undefined;
  readonly reports: ReadonlyArray<BenchmarkListing>;
  readonly onStarted: (report: BenchmarkReport | null) => void;
  readonly onNotice: (message: string) => void;
  readonly onError: (message: string) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const benchmark = useAtomCommand(excelEnvironment.benchmark, { reportFailure: false });
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("Workbook Recalc (F9)");
  const [stepLabel, setStepLabel] = useState("Recalc");
  const [stepAction, setStepAction] = useState<"key" | "click" | "type" | "scroll" | "wait">("key");
  const [stepKey, setStepKey] = useState<DebugKey>("F9");
  const [stepText, setStepText] = useState("");
  const [iterations, setIterations] = useState(5);
  const [warmup, setWarmup] = useState(1);
  const [baselineId, setBaselineId] = useState("");
  const [starting, setStarting] = useState(false);

  function applyPreset(preset: (typeof PRESETS)[number]) {
    setName(preset.name);
    const first = preset.steps[0];
    if (first) {
      setStepLabel(resolve(first.label));
      if (
        first.action === "key" ||
        first.action === "click" ||
        first.action === "type" ||
        first.action === "scroll" ||
        first.action === "wait"
      ) {
        setStepAction(first.action);
      }
      if (first.key) setStepKey(first.key);
    }
  }

  async function startBenchmark(event: FormEvent) {
    event.preventDefault();
    if (starting || !sessionId || !canOperate) return;
    setStarting(true);
    onError("");
    onNotice("");
    const trimmedLabel = stepLabel.trim();
    const defaultStepLabel = gt`Step 1`;
    const defaultWaitLabel = gt`Wait`;
    const step: BenchmarkStep =
      stepAction === "key"
        ? { label: trimmedLabel || defaultStepLabel, action: "key", key: stepKey }
        : stepAction === "type"
          ? { label: trimmedLabel || defaultStepLabel, action: "type", text: stepText || "100" }
          : stepAction === "click"
            ? { label: trimmedLabel || defaultStepLabel, action: "click", x: 0.85, y: 0.5 }
            : stepAction === "scroll"
              ? {
                  label: trimmedLabel || defaultStepLabel,
                  action: "scroll",
                  x: 0.4,
                  y: 0.5,
                  deltaY: 320,
                }
              : { label: trimmedLabel || defaultWaitLabel, action: "wait", waitMs: 500 };

    const result = await benchmark({
      environmentId: threadRef.environmentId,
      input: {
        action: "start",
        sessionId,
        name: name.trim() || "Excel benchmark",
        iterations: Math.max(1, Math.min(100, iterations)),
        warmup: Math.max(0, Math.min(20, warmup)),
        steps: [step],
        ...(baselineId ? { baselineId } : {}),
        threadId: threadRef.threadId,
      },
    });
    setStarting(false);
    if (result._tag === "Failure") {
      onError(failureText(squashAtomCommandFailure(result), resolve));
      return;
    }
    onStarted(result.value.report);
    setOpen(false);
    const startedName = result.value.report?.name ?? name;
    onNotice(gt`Started benchmark "${{ name: startedName }}".`);
  }

  const completedReports = reports.filter((r) => r.state === "completed");
  const actionLabel =
    stepAction === "key"
      ? gt`Key press`
      : stepAction === "click"
        ? gt`Click taskpane`
        : stepAction === "type"
          ? gt`Type text`
          : stepAction === "scroll"
            ? gt`Scroll sheet`
            : gt`Wait (500ms)`;

  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div className={styles.inlineActions}>
        <Button
          size="xs"
          variant={open ? "secondary" : "outline"}
          disabled={!canOperate}
          onClick={() => setOpen((v) => !v)}
        >
          <PlusIcon /> {open ? <T>Close launcher</T> : <T>New benchmark</T>}
        </Button>
      </div>
      {open ? (
        <form className={styles.runnerDrawer} onSubmit={(e) => void startBenchmark(e)}>
          <div className={styles.replChips}>
            {PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={styles.replChip}
                onClick={() => applyPreset(preset)}
              >
                {resolve(preset.label)}
              </button>
            ))}
          </div>
          <div className={styles.fieldGrid}>
            <label className={styles.fieldLabel}>
              <T>Benchmark name</T>
              <Input
                size="compact"
                aria-label={gt`Benchmark name`}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className={styles.fieldLabel}>
              <T>Step label</T>
              <Input
                size="compact"
                aria-label={gt`Step label`}
                value={stepLabel}
                onChange={(e) => setStepLabel(e.target.value)}
              />
            </label>
            <div className={styles.fieldLabel}>
              <span>
                <T>Action</T>
              </span>
              <Select
                value={stepAction}
                onValueChange={(value) => {
                  if (
                    value === "key" ||
                    value === "click" ||
                    value === "type" ||
                    value === "scroll" ||
                    value === "wait"
                  ) {
                    setStepAction(value);
                  }
                }}
              >
                <SelectTrigger size="compact" aria-label={gt`Step action`}>
                  <SelectValue>{actionLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="key">{gt`Key press`}</SelectItem>
                  <SelectItem value="click">{gt`Click taskpane`}</SelectItem>
                  <SelectItem value="type">{gt`Type text`}</SelectItem>
                  <SelectItem value="scroll">{gt`Scroll sheet`}</SelectItem>
                  <SelectItem value="wait">{gt`Wait (500ms)`}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
            {stepAction === "key" ? (
              <div className={styles.fieldLabel}>
                <span>
                  <T>Key</T>
                </span>
                <Select
                  value={stepKey}
                  onValueChange={(value) => {
                    if (value) setStepKey(value as DebugKey);
                  }}
                >
                  <SelectTrigger size="compact" aria-label={gt`Step key`}>
                    <SelectValue>{stepKey}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {BENCHMARK_KEYS.map((k) => (
                      <SelectItem key={k} value={k}>
                        {k}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : stepAction === "type" ? (
              <label className={styles.fieldLabel}>
                <T>Text</T>
                <Input
                  size="compact"
                  aria-label={gt`Step text`}
                  value={stepText}
                  placeholder="100"
                  onChange={(e) => setStepText(e.target.value)}
                />
              </label>
            ) : null}
            <label className={styles.fieldLabel}>
              <T>Iterations</T>
              <Input
                size="compact"
                type="number"
                aria-label={gt`Iterations`}
                min={1}
                max={100}
                value={iterations}
                onChange={(e) => setIterations(Number(e.target.value) || 1)}
              />
            </label>
            <label className={styles.fieldLabel}>
              <T>Warm-up</T>
              <Input
                size="compact"
                type="number"
                aria-label={gt`Warm-up iterations`}
                min={0}
                max={20}
                value={warmup}
                onChange={(e) => setWarmup(Number(e.target.value) || 0)}
              />
            </label>
            {completedReports.length > 0 ? (
              <div className={styles.fieldLabel}>
                <span>
                  <T>Baseline</T>
                </span>
                <Select value={baselineId} onValueChange={(value) => setBaselineId(value ?? "")}>
                  <SelectTrigger size="compact" aria-label={gt`Baseline report`}>
                    <SelectValue>
                      {baselineId
                        ? (completedReports.find((r) => r.id === baselineId)?.name ?? gt`None`)
                        : gt`None`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="">{gt`None`}</SelectItem>
                    {completedReports.map((r) => (
                      <SelectItem key={r.id} value={r.id}>
                        {r.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
          </div>
          <div className={styles.inlineActions}>
            <Button size="sm" type="submit" disabled={starting || !sessionId || !canOperate}>
              <PlayIcon /> {starting ? <T>Starting...</T> : <T>Run benchmark</T>}
            </Button>
            {!sessionId ? (
              <span className={styles.notice}>
                <T>Connect an Excel window to run benchmarks.</T>
              </span>
            ) : null}
          </div>
        </form>
      ) : null}
    </div>
  );
}

export function ExcelBenchmarkActions({
  threadRef,
  composerDraftTarget,
  report,
  effectiveComparison,
  onReportUpdated,
  onReportDeleted,
  onNotice,
  onError,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget?: ComposerThreadTarget | undefined;
  readonly report: BenchmarkReport;
  readonly effectiveComparison: BenchmarkComparison | null;
  readonly onReportUpdated: (report: BenchmarkReport) => void;
  readonly onReportDeleted: (id: string) => void;
  readonly onNotice: (message: string) => void;
  readonly onError: (message: string) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const composerRef = useComposerHandleContext();
  const benchmark = useAtomCommand(excelEnvironment.benchmark, { reportFailure: false });
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const studio = useExcelStudioStore((state) => selectExcelStudioThread(state, threadRef));
  const [busy, setBusy] = useState("");
  const [tagOpen, setTagOpen] = useState(false);
  const [tagInput, setTagInput] = useState("");

  const draftTarget = composerDraftTarget ?? threadRef;
  const isPinned = studio.pinnedBaselineId === report.id;

  async function cancelRun() {
    if (!canOperate) return;
    setBusy("cancel");
    const result = await benchmark({
      environmentId: threadRef.environmentId,
      input: { action: "cancel", runId: report.id, threadId: threadRef.threadId },
    });
    setBusy("");
    if (result._tag === "Failure") {
      onError(failureText(squashAtomCommandFailure(result), resolve));
      return;
    }
    if (result.value.report) onReportUpdated(result.value.report);
    onNotice(gt`Benchmark cancelled.`);
  }

  async function deleteRun() {
    if (!canOperate) return;
    setBusy("delete");
    const result = await benchmark({
      environmentId: threadRef.environmentId,
      input: { action: "delete", runId: report.id, threadId: threadRef.threadId },
    });
    setBusy("");
    if (result._tag === "Failure") {
      onError(failureText(squashAtomCommandFailure(result), resolve));
      return;
    }
    if (isPinned) useExcelStudioStore.getState().setPinnedBaselineId(threadRef, null);
    onReportDeleted(report.id);
    onNotice(gt`Deleted benchmark "${{ name: report.name }}".`);
  }

  async function exportRun(format: "markdown" | "json") {
    setBusy(format);
    const result = await benchmark({
      environmentId: threadRef.environmentId,
      input: { action: "export", runId: report.id, format, threadId: threadRef.threadId },
    });
    const text =
      result._tag === "Success" && result.value.exported?.text
        ? result.value.exported.text
        : format === "markdown"
          ? formatBenchmarkMarkdown(report, effectiveComparison)
          : JSON.stringify(report, null, 2);
    const copied = await navigator.clipboard?.writeText(text).then(
      () => true,
      (cause: unknown) => {
        onError(failureText(cause, resolve));
        return false;
      },
    );
    setBusy("");
    if (copied !== false) {
      onNotice(
        format === "markdown"
          ? gt`Copied Markdown report to clipboard.`
          : gt`Copied JSON report to clipboard.`,
      );
    }
  }

  async function addTag(event: FormEvent) {
    event.preventDefault();
    const tag = tagInput.trim();
    if (!tag || !canOperate) return;
    setBusy("tag");
    const result = await benchmark({
      environmentId: threadRef.environmentId,
      input: { action: "tag", runId: report.id, tag, threadId: threadRef.threadId },
    });
    setBusy("");
    if (result._tag === "Failure") {
      onError(failureText(squashAtomCommandFailure(result), resolve));
      return;
    }
    if (result.value.report) onReportUpdated(result.value.report);
    setTagInput("");
    setTagOpen(false);
    onNotice(gt`Tagged run as "${{ tag }}".`);
  }

  return (
    <div style={{ display: "grid", gap: 6 }}>
      {report.tags?.length ? (
        <div className={styles.inlineActions}>
          {report.tags.map((tag) => (
            <span key={tag} className={styles.badge} data-tone="info">
              <TagIcon size={10} /> {tag}
            </span>
          ))}
        </div>
      ) : null}
      <div className={styles.reportActionBar}>
        {report.state === "running" ? (
          <Button
            size="xs"
            variant="destructive"
            disabled={Boolean(busy) || !canOperate}
            onClick={() => void cancelRun()}
          >
            <SquareIcon /> <T>Cancel</T>
          </Button>
        ) : (
          <Button
            size="xs"
            variant={isPinned ? "secondary" : "outline"}
            onClick={() => {
              useExcelStudioStore
                .getState()
                .setPinnedBaselineId(threadRef, isPinned ? null : report.id);
              onNotice(
                isPinned
                  ? gt`Unpinned baseline.`
                  : gt`Pinned "${{ name: report.name }}" as comparison baseline.`,
              );
            }}
          >
            {isPinned ? <PinOffIcon /> : <PinIcon />}
            {isPinned ? <T>Unpin baseline</T> : <T>Pin as baseline</T>}
          </Button>
        )}
        <Button
          size="xs"
          variant="outline"
          disabled={Boolean(busy)}
          onClick={() => void exportRun("markdown")}
        >
          <CopyIcon /> Markdown
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={Boolean(busy)}
          onClick={() => void exportRun("json")}
        >
          <CopyIcon /> JSON
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={Boolean(busy) || report.state === "running" || !canOperate}
          onClick={() => setTagOpen((v) => !v)}
        >
          <TagIcon /> <T>Tag</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            stageExcelAgentPrompt(draftTarget, buildBenchmarkOptimizePrompt(report));
            composerRef?.current?.focusAtEnd();
            onNotice(gt`Added optimization request to the message box. Review and send.`);
          }}
        >
          <MessageSquarePlusIcon /> <T>Ask agent to optimize</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          aria-label={gt`Delete ${{ name: report.name }}`}
          disabled={Boolean(busy) || report.state === "running" || !canOperate}
          onClick={() => void deleteRun()}
        >
          <Trash2Icon />
        </Button>
      </div>
      {tagOpen ? (
        <form className={styles.inlineActions} onSubmit={(e) => void addTag(e)}>
          <div className="min-w-28 flex-1">
            <Input
              size="compact"
              aria-label={gt`Benchmark tag`}
              placeholder={gt`e.g. baseline-v1, before-batching`}
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
            />
          </div>
          <Button
            size="xs"
            type="submit"
            disabled={Boolean(busy) || !tagInput.trim() || !canOperate}
          >
            <T>Save tag</T>
          </Button>
        </form>
      ) : null}
    </div>
  );
}
