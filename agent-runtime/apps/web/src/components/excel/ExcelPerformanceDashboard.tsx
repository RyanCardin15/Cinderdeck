import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  excelProbeSnippets,
  type BenchmarkComparison,
  type BenchmarkListing,
  type BenchmarkReport,
  type BenchmarkVerdict,
  type ProbeEventLevel,
  type ProbeSnippetTarget,
  type ProbeStatus,
} from "@t3tools/contracts/excel";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Gauge,
  Globe,
  Pin,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Timer,
  Trash2,
  Wrench,
  XCircle,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { excelEnvironment, useExcelCanOperate } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { analyzeOfficeDiagnostics, compareBenchmarks } from "./analyzeOfficeBatching";
import { ExcelBenchmarkActions, ExcelBenchmarkLauncher } from "./ExcelBenchmarkRunner";
import {
  filterProbeEvents,
  formatBytes,
  formatDeltaPercent,
  formatDurationMs,
  formatPercent,
  type ProbeEventCategory,
} from "./excelHelpers";
import studioStyles from "./excelStudio.module.css";
import { Sparkline } from "./Sparkline";
import { selectExcelStudioThread, useExcelStudioStore } from "./useExcelStudioStore";

const LEVEL_FILTERS: ReadonlyArray<{
  readonly id: "all" | ProbeEventLevel;
  readonly label: string;
}> = [
  { id: "all", label: msg("All") },
  { id: "info", label: msg("Info") },
  { id: "warning", label: msg("Warning") },
  { id: "error", label: msg("Error") },
];

const CATEGORY_FILTERS: ReadonlyArray<{ readonly id: ProbeEventCategory; readonly label: string }> =
  [
    { id: "all", label: msg("All") },
    { id: "office", label: msg("Office") },
    { id: "network", label: msg("Network") },
    { id: "measures", label: msg("Measures") },
    { id: "console", label: msg("Console") },
    { id: "jank", label: msg("Jank") },
  ];

const BUNDLER_TARGETS: ReadonlyArray<{ readonly id: ProbeSnippetTarget; readonly label: string }> =
  [
    { id: "webpack", label: "webpack" },
    // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
    { id: "vite", label: "Vite" },
    // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
    { id: "next", label: "Next.js" },
    // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
    { id: "parcel", label: "Parcel" },
    { id: "esbuild", label: "esbuild" },
    { id: "html", label: "HTML" },
  ];

const MAX_DISPLAY_EVENTS = 160;
const MAX_REPORT_CACHE_ENTRIES = 10;

function putCachedReport(
  cache: Readonly<Record<string, BenchmarkReport>>,
  report: BenchmarkReport,
  keepIds: ReadonlyArray<string | null | undefined>,
): Readonly<Record<string, BenchmarkReport>> {
  const entries = Object.entries(cache).filter(([id]) => id !== report.id);
  entries.push([report.id, report]);
  if (entries.length <= MAX_REPORT_CACHE_ENTRIES) {
    return Object.fromEntries(entries);
  }
  const pinned = new Set(keepIds.filter((id): id is string => Boolean(id)));
  pinned.add(report.id);
  const kept: Array<[string, BenchmarkReport]> = [];
  let excess = entries.length - MAX_REPORT_CACHE_ENTRIES;
  for (const entry of entries) {
    if (excess > 0 && !pinned.has(entry[0])) {
      excess -= 1;
      continue;
    }
    kept.push(entry);
  }
  return Object.fromEntries(kept);
}

function resolveProbeStateLabel(status: ProbeStatus | null): {
  readonly label: string;
  readonly variant: "secondary" | "info" | "warning" | "success" | "error";
} {
  if (!status || status.unavailable) {
    return { label: msg("Disconnected"), variant: "secondary" };
  }
  const hasConnectedClient = status.clients.some((client) => client.connected);
  if (status.armed && hasConnectedClient) {
    return { label: msg("Collecting"), variant: "success" };
  }
  if (status.armed) {
    return { label: msg("Armed"), variant: "info" };
  }
  if (status.listening) {
    return { label: msg("Listening"), variant: "warning" };
  }
  return { label: msg("Disconnected"), variant: "secondary" };
}

function verdictBadgeVariant(verdict: BenchmarkVerdict): "error" | "success" | "secondary" {
  if (verdict === "regression") return "error";
  if (verdict === "improvement") return "success";
  return "secondary";
}

function benchmarkStateMessage(state: BenchmarkListing["state"]): string {
  if (state === "running") return msg("Running");
  if (state === "failed") return msg("Failed");
  if (state === "cancelled") return msg("Cancelled");
  return msg("Completed");
}

function verdictMessage(verdict: BenchmarkVerdict): string {
  if (verdict === "regression") return msg("Regression");
  if (verdict === "improvement") return msg("Improvement");
  return msg("Unchanged");
}

function formatRunDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatEventTimestamp(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime()) || ms < 1_000_000_000_000) {
    return `${ms.toFixed(0)} ms`;
  }
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export interface ExcelPerformanceDashboardProps {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly onOpenSetup: () => void;
  readonly composerDraftTarget?: ComposerThreadTarget | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | null | undefined;
}

export function ExcelPerformanceDashboard(props: ExcelPerformanceDashboardProps) {
  const { threadRef, visible, onOpenSetup, composerDraftTarget, sessionId } = props;
  const gt = useGT();
  const resolve = useMessages();
  const view = useOwnerWindow();
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const studio = useExcelStudioStore((state) => selectExcelStudioThread(state, threadRef));
  const probeCommand = useAtomCommand(excelEnvironment.probe, { reportFailure: false });
  const benchmarkCommand = useAtomCommand(excelEnvironment.benchmark, { reportFailure: false });

  const status = studio.status;
  const events = studio.events;
  const streamError = studio.streamError;

  const [probeBusy, setProbeBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [levelFilter, setLevelFilter] = useState<"all" | ProbeEventLevel>("all");
  const [categoryFilter, setCategoryFilter] = useState<ProbeEventCategory>("all");

  const [benchmarks, setBenchmarks] = useState<ReadonlyArray<BenchmarkListing>>([]);
  const [benchmarksLoading, setBenchmarksLoading] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedReport, setSelectedReport] = useState<BenchmarkReport | null>(null);
  const [reportCache, setReportCache] = useState<Readonly<Record<string, BenchmarkReport>>>({});
  const [baselineRunId, setBaselineRunId] = useState<string>("");
  const [reportLoading, setReportLoading] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [showQuickSnippets, setShowQuickSnippets] = useState(false);
  const [snippetBundler, setSnippetBundler] = useState<ProbeSnippetTarget>("webpack");
  const [copiedSnippet, setCopiedSnippet] = useState<"" | "proxy" | "loader">("");
  const fetchingBaselineRef = useRef<string | null>(null);

  const pinnedBaselineId = studio.pinnedBaselineId;

  const invokeListBenchmarks = useEffectEvent(
    (
      environmentId: ScopedThreadRef["environmentId"],
      threadId: ScopedThreadRef["threadId"],
      signal?: AbortSignal,
    ) =>
      benchmarkCommand(
        {
          environmentId,
          input: {
            action: "list",
            threadId,
          },
        },
        signal ? { signal } : undefined,
      ),
  );

  const invokeGetBenchmark = useEffectEvent(
    (runId: string, baselineId?: string, signal?: AbortSignal) =>
      benchmarkCommand(
        {
          environmentId: threadRef.environmentId,
          input: {
            action: "get",
            runId,
            ...(baselineId ? { baselineId } : {}),
            threadId: threadRef.threadId,
          },
        },
        signal ? { signal } : undefined,
      ),
  );

  const loadBenchmarkReport = useEffectEvent(async (runId: string, baselineId?: string) => {
    setReportLoading(true);
    setReportError(null);
    const result = await invokeGetBenchmark(runId, baselineId);
    setReportLoading(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setSelectedReport(null);
      setReportError(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Could not load benchmark report.`,
      );
      return;
    }
    setSelectedReport(result.value.report);
    if (result.value.report) {
      const rep = result.value.report;
      setReportCache((prev) => putCachedReport(prev, rep, [runId, pinnedBaselineId]));
    } else {
      setReportError(gt`Benchmark report is no longer available.`);
    }
    if (result.value.reports.length > 0) {
      setBenchmarks(result.value.reports);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches saved benchmark runs when the dashboard becomes visible
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void invokeListBenchmarks(threadRef.environmentId, threadRef.threadId, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setBenchmarksLoading(false);
        if (result._tag === "Success") {
          setBenchmarks(result.value.reports);
        }
      },
    );
    return () => controller.abort();
  }, [visible, threadRef.environmentId, threadRef.threadId]);

  // Poll active running benchmark progress while selected, visible, and document is visible.
  const selectedIsRunning = selectedReport?.state === "running";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls a running benchmark report for progress updates until completion while document is visible
  useEffect(() => {
    if (!visible || !selectedRunId || !selectedIsRunning) return;
    const ownerDoc = view.document ?? (typeof document !== "undefined" ? document : undefined);
    const controller = new AbortController();
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      if (disposed || controller.signal.aborted) return;
      if (ownerDoc && ownerDoc.visibilityState !== "visible") return;
      timer = setTimeout(() => {
        void pollOnce();
      }, 1500);
    };

    const pollOnce = async () => {
      if (disposed || controller.signal.aborted) return;
      if (ownerDoc && ownerDoc.visibilityState !== "visible") return;
      const result = await invokeGetBenchmark(selectedRunId, undefined, controller.signal);
      if (disposed || controller.signal.aborted) return;
      if (result._tag === "Success") {
        if (result.value.report) {
          const rep = result.value.report;
          setSelectedReport(rep);
          setReportCache((prev) => putCachedReport(prev, rep, [selectedRunId, pinnedBaselineId]));
          if (rep.state !== "running") return;
        }
        if (result.value.reports.length > 0) {
          setBenchmarks(result.value.reports);
        }
      }
      schedule();
    };

    const onVisibilityChange = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (!ownerDoc || ownerDoc.visibilityState === "visible") {
        void pollOnce();
      }
    };

    ownerDoc?.addEventListener("visibilitychange", onVisibilityChange);
    schedule();
    return () => {
      disposed = true;
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      ownerDoc?.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [visible, selectedRunId, selectedIsRunning, pinnedBaselineId, view]);

  // Cache pinned baseline full report when comparing against another selected report.
  const hasCachedPinnedBaseline = Boolean(pinnedBaselineId && reportCache[pinnedBaselineId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the full pinned baseline report on demand so live delta comparisons have all percentiles
  useEffect(() => {
    if (
      !visible ||
      !pinnedBaselineId ||
      !selectedRunId ||
      pinnedBaselineId === selectedRunId ||
      hasCachedPinnedBaseline ||
      fetchingBaselineRef.current === pinnedBaselineId
    ) {
      return;
    }
    const controller = new AbortController();
    fetchingBaselineRef.current = pinnedBaselineId;
    void invokeGetBenchmark(pinnedBaselineId, undefined, controller.signal).then((result) => {
      if (fetchingBaselineRef.current === pinnedBaselineId) {
        fetchingBaselineRef.current = null;
      }
      if (!controller.signal.aborted && result._tag === "Success" && result.value.report) {
        const rep = result.value.report;
        setReportCache((prev) => putCachedReport(prev, rep, [selectedRunId, pinnedBaselineId]));
      }
    });
    return () => {
      controller.abort();
      if (fetchingBaselineRef.current === pinnedBaselineId) {
        fetchingBaselineRef.current = null;
      }
    };
  }, [visible, pinnedBaselineId, selectedRunId, hasCachedPinnedBaseline]);

  const handleRefreshBenchmarks = () => {
    setBenchmarksLoading(true);
    void invokeListBenchmarks(threadRef.environmentId, threadRef.threadId).then((result) => {
      setBenchmarksLoading(false);
      if (result._tag === "Success") {
        setBenchmarks(result.value.reports);
      }
    });
  };

  const runProbeAction = async (action: "arm" | "disarm" | "reset") => {
    if (!canOperate) return;
    setProbeBusy(true);
    setActionError(null);
    setActionNotice(null);
    const result = await probeCommand({
      environmentId: threadRef.environmentId,
      input: { action, threadId: threadRef.threadId },
    });
    setProbeBusy(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setActionError(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Probe ${{ action }} request failed.`,
      );
      return;
    }
    const store = useExcelStudioStore.getState();
    if (action === "reset" || action === "disarm") {
      store.resetProbeData(threadRef);
    }
    store.setProbeStatus(threadRef, result.value.status, result.value.diagnostics ?? undefined);
  };

  const handleSelectRun = (runId: string) => {
    setSelectedRunId(runId);
    setSelectedReport(reportCache[runId] ?? null);
    setReportError(null);
    setBaselineRunId("");
    void loadBenchmarkReport(runId);
  };

  const handleBaselineChange = (nextBaselineId: string) => {
    setBaselineRunId(nextBaselineId);
    if (selectedRunId) {
      void loadBenchmarkReport(selectedRunId, nextBaselineId || undefined);
    }
  };

  const handleCancelBenchmark = async (runId: string) => {
    if (!canOperate) return;
    setActionError(null);
    const result = await benchmarkCommand({
      environmentId: threadRef.environmentId,
      input: { action: "cancel", runId, threadId: threadRef.threadId },
    });
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setActionError(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Failed to cancel benchmark.`,
      );
      return;
    }
    setBenchmarks(result.value.reports);
    if (selectedRunId === runId && result.value.report) {
      const rep = result.value.report;
      setSelectedReport(rep);
      setReportCache((prev) => putCachedReport(prev, rep, [selectedRunId, pinnedBaselineId]));
    }
  };

  const handleDeleteBenchmark = async (runId: string) => {
    if (!canOperate) return;
    setActionError(null);
    const result = await benchmarkCommand({
      environmentId: threadRef.environmentId,
      input: { action: "delete", runId, threadId: threadRef.threadId },
    });
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setActionError(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Failed to delete benchmark.`,
      );
      return;
    }
    if (pinnedBaselineId === runId) {
      useExcelStudioStore.getState().setPinnedBaselineId(threadRef, null);
    }
    setBenchmarks(result.value.reports);
    if (selectedRunId === runId) {
      setSelectedRunId(null);
      setSelectedReport(null);
      setReportError(null);
      setBaselineRunId("");
    }
  };

  const probeBadge = resolveProbeStateLabel(status);
  const connectedClient =
    status?.clients.find((client) => client.connected) ?? status?.clients[0] ?? null;
  const summary = status?.summary ?? null;
  const diagnostics = analyzeOfficeDiagnostics(events, studio.diagnostics, resolve);
  const filteredEvents = filterProbeEvents(events, levelFilter, categoryFilter);
  const visibleEvents = filteredEvents.slice(-MAX_DISPLAY_EVENTS).toReversed();

  const baselineCandidates = benchmarks.filter((run) => run.id !== selectedRunId);
  const chosenBaselineListing = baselineRunId
    ? (benchmarks.find((run) => run.id === baselineRunId) ?? null)
    : null;
  const pinnedBaselineReport =
    pinnedBaselineId && selectedReport && pinnedBaselineId !== selectedReport.id
      ? (reportCache[pinnedBaselineId] ?? null)
      : null;

  let activeComparison: BenchmarkComparison | null = selectedReport?.comparison ?? null;
  if (
    selectedReport &&
    chosenBaselineListing &&
    (!activeComparison || activeComparison.baselineId !== chosenBaselineListing.id)
  ) {
    activeComparison = compareBenchmarks(selectedReport, chosenBaselineListing);
  } else if (selectedReport && !baselineRunId && pinnedBaselineReport) {
    activeComparison = compareBenchmarks(selectedReport, pinnedBaselineReport);
  }

  const quickSnippets = excelProbeSnippets(snippetBundler, status?.port);
  const progressPct =
    selectedReport?.state === "running" && selectedReport.progress.iterations > 0
      ? Math.min(
          100,
          Math.round(
            ((selectedReport.progress.iteration + 1) / selectedReport.progress.iterations) * 100,
          ),
        )
      : 0;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3.5 text-sm">
      <div className="flex flex-col gap-3.5">
        {/* Top status & action bar */}
        <div className="flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge variant={probeBadge.variant} size="default">
                <Activity className="size-3" />
                {resolve(probeBadge.label)}
              </Badge>
              {status ? (
                <Badge variant="outline" size="sm">
                  127.0.0.1:{status.port}
                </Badge>
              ) : null}
              {connectedClient ? (
                <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="truncate font-medium text-foreground">
                    {connectedClient.title || connectedClient.page}
                  </span>
                  {connectedClient.office ? (
                    <Badge variant="secondary" size="sm">
                      {connectedClient.office}
                    </Badge>
                  ) : null}
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">
                  <T>No add-in page connected</T>
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {status?.armed ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={probeBusy || !canOperate}
                  onClick={() => void runProbeAction("disarm")}
                >
                  <Square className="size-3" />
                  <T>Stop</T>
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant="default"
                  disabled={probeBusy || !canOperate}
                  onClick={() => void runProbeAction("arm")}
                >
                  <Play className="size-3" />
                  <T>Arm &amp; Collect</T>
                </Button>
              )}
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={probeBusy || !canOperate}
                onClick={() => void runProbeAction("reset")}
              >
                <RotateCcw className="size-3" />
                <T>Reset</T>
              </Button>
              <Button size="xs" variant="outline" onClick={onOpenSetup}>
                <Wrench className="size-3" />
                <T>Setup</T>
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
            <button
              type="button"
              aria-expanded={showQuickSnippets}
              onClick={() => setShowQuickSnippets((value) => !value)}
              className="inline-flex cursor-pointer items-center gap-1 text-2xs font-medium text-muted-foreground hover:text-foreground"
            >
              {showQuickSnippets ? (
                <ChevronDown className="size-3" />
              ) : (
                <ChevronRight className="size-3" />
              )}
              <T>Probe setup</T>
            </button>
            {status?.summary.resources ? (
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                <T>
                  <Var>{status.summary.resources}</Var> resources
                </T>
              </span>
            ) : null}
          </div>

          {showQuickSnippets ? (
            <div className="space-y-2 border-t border-border/50 pt-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  role="radiogroup"
                  aria-label={gt`Dev server`}
                  className="inline-flex flex-wrap items-center rounded-md border border-border bg-muted/40 p-0.5"
                  onKeyDown={(event) => {
                    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                    const idx = BUNDLER_TARGETS.findIndex((entry) => entry.id === snippetBundler);
                    const nextIdx =
                      event.key === "ArrowRight" || event.key === "ArrowDown"
                        ? (idx + 1) % BUNDLER_TARGETS.length
                        : event.key === "ArrowLeft" || event.key === "ArrowUp"
                          ? (idx + BUNDLER_TARGETS.length - 1) % BUNDLER_TARGETS.length
                          : event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? BUNDLER_TARGETS.length - 1
                              : -1;
                    if (nextIdx < 0) return;
                    event.preventDefault();
                    const nextTarget = BUNDLER_TARGETS[nextIdx];
                    if (nextTarget) setSnippetBundler(nextTarget.id);
                    const radios =
                      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                    radios[nextIdx]?.focus();
                  }}
                >
                  {BUNDLER_TARGETS.map((entry) => {
                    const active = snippetBundler === entry.id;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        tabIndex={active ? 0 : -1}
                        onClick={() => setSnippetBundler(entry.id)}
                        className={cn(
                          "cursor-pointer rounded-sm px-1.5 py-0.5 text-2xs font-medium transition-colors",
                          active
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {entry.label}
                      </button>
                    );
                  })}
                </div>
                <Button size="micro" variant="ghost-muted" onClick={onOpenSetup}>
                  <T>Open full wizard</T>
                </Button>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-2xs text-muted-foreground">
                  <span>
                    <T>Dev-server proxy</T>
                  </span>
                  <button
                    type="button"
                    className={studioStyles.quickBtn}
                    onClick={() => {
                      void navigator.clipboard?.writeText(quickSnippets.proxySnippet);
                      setCopiedSnippet("proxy");
                      setTimeout(() => setCopiedSnippet(""), 1400);
                    }}
                  >
                    {copiedSnippet === "proxy" ? (
                      <Check className="size-3" />
                    ) : (
                      <Copy className="size-3" />
                    )}
                    {copiedSnippet === "proxy" ? <T>Copied</T> : <T>Copy</T>}
                  </button>
                </div>
                <pre className={studioStyles.codeBlock}>{quickSnippets.proxySnippet}</pre>
                <div className="flex items-center justify-between text-2xs text-muted-foreground">
                  <span>
                    <T>Task pane entry</T>
                  </span>
                  <button
                    type="button"
                    className={studioStyles.quickBtn}
                    onClick={() => {
                      void navigator.clipboard?.writeText(quickSnippets.loaderSnippet);
                      setCopiedSnippet("loader");
                      setTimeout(() => setCopiedSnippet(""), 1400);
                    }}
                  >
                    {copiedSnippet === "loader" ? (
                      <Check className="size-3" />
                    ) : (
                      <Copy className="size-3" />
                    )}
                    {copiedSnippet === "loader" ? <T>Copied</T> : <T>Copy</T>}
                  </button>
                </div>
                <pre className={studioStyles.codeBlock}>{quickSnippets.loaderSnippet}</pre>
              </div>
            </div>
          ) : null}
        </div>

        {streamError || actionError || status?.unavailable ? (
          <Alert variant="warning" size="compact">
            <AlertTriangle className="size-4" />
            <AlertTitle>
              <T>Probe notice</T>
            </AlertTitle>
            <AlertDescription>{actionError ?? status?.unavailable ?? streamError}</AlertDescription>
          </Alert>
        ) : null}

        {actionNotice ? (
          <p role="status" aria-live="polite" className={studioStyles.notice}>
            {actionNotice}
          </p>
        ) : null}

        {/* 5 KPI Tiles with live Sparklines */}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(148px,1fr))] gap-2.5">
          {/* 1. Office Syncs */}
          <div className="min-w-0 rounded-xl border border-border bg-card p-3">
            <div className="flex items-center justify-between gap-1.5 text-2xs font-medium text-muted-foreground">
              <span className="truncate">
                <T>Office Syncs</T>
              </span>
              {studio.sparklines.runP50.length >= 2 ? (
                <Sparkline values={studio.sparklines.runP50} width={52} height={16} />
              ) : (
                <Activity className="size-3.5 shrink-0" />
              )}
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold text-foreground tabular-nums">
                {summary?.syncs.count ?? 0}
              </span>
              {(summary?.syncFailures ?? 0) > 0 ? (
                <Badge variant="error" size="sm">
                  <T>
                    <Var>{summary?.syncFailures ?? 0}</Var> failed
                  </T>
                </Badge>
              ) : (
                <Badge variant="success" size="sm">
                  <T>0 failed</T>
                </Badge>
              )}
            </div>
            <div className="mt-1 text-2xs text-muted-foreground">
              <T>
                <Var>{summary?.runs.count ?? 0}</Var> Excel.run calls
              </T>
            </div>
          </div>

          {/* 2. Sync Latency */}
          <div className="min-w-0 rounded-xl border border-border bg-card p-3">
            <div className="flex items-center justify-between gap-1.5 text-2xs font-medium text-muted-foreground">
              <span className="truncate">
                <T>Sync Latency</T>
              </span>
              {studio.sparklines.syncP50.length >= 2 ? (
                <Sparkline
                  values={studio.sparklines.syncP50}
                  width={52}
                  height={16}
                  tone={(summary?.syncFailures ?? 0) > 0 ? "danger" : "success"}
                />
              ) : (
                <Timer className="size-3.5 shrink-0" />
              )}
            </div>
            <div className="mt-1.5 font-mono text-lg font-semibold text-foreground tabular-nums">
              {summary && summary.syncs.count > 0 ? formatDurationMs(summary.syncs.p50) : "-"}
            </div>
            <div className="mt-1 flex flex-wrap gap-x-2 font-mono text-2xs text-muted-foreground tabular-nums">
              <span>
                p95 {summary && summary.syncs.count > 0 ? formatDurationMs(summary.syncs.p95) : "-"}
              </span>
              <span>
                p99 {summary && summary.syncs.count > 0 ? formatDurationMs(summary.syncs.p99) : "-"}
              </span>
            </div>
          </div>

          {/* 3. Network Calls */}
          <div className="min-w-0 rounded-xl border border-border bg-card p-3">
            <div className="flex items-center justify-between gap-1.5 text-2xs font-medium text-muted-foreground">
              <span className="truncate">
                <T>Network Calls</T>
              </span>
              {studio.sparklines.reqP50.length >= 2 ? (
                <Sparkline
                  values={studio.sparklines.reqP50}
                  width={52}
                  height={16}
                  tone={(summary?.requestFailures ?? 0) > 0 ? "danger" : "default"}
                />
              ) : (
                <Globe className="size-3.5 shrink-0" />
              )}
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold text-foreground tabular-nums">
                {summary?.requests.count ?? 0}
              </span>
              {(summary?.requestFailures ?? 0) > 0 ? (
                <Badge variant="error" size="sm">
                  <T>
                    <Var>{summary?.requestFailures ?? 0}</Var> err
                  </T>
                </Badge>
              ) : null}
            </div>
            <div className="mt-1 truncate font-mono text-2xs text-muted-foreground tabular-nums">
              <T>
                <Var>{formatBytes(summary?.transferBytes ?? 0)}</Var> transferred
              </T>
            </div>
          </div>

          {/* 4. Long Tasks / Jank */}
          <div className="min-w-0 rounded-xl border border-border bg-card p-3">
            <div className="flex items-center justify-between gap-1.5 text-2xs font-medium text-muted-foreground">
              <span className="truncate">
                <T>Long Tasks / Jank</T>
              </span>
              {studio.sparklines.jankMax.length >= 2 ? (
                <Sparkline
                  values={studio.sparklines.jankMax}
                  width={52}
                  height={16}
                  tone={(summary?.jank.max ?? 0) >= 200 ? "warning" : "default"}
                />
              ) : (
                <Gauge className="size-3.5 shrink-0" />
              )}
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold text-foreground tabular-nums">
                {summary?.jank.count ?? 0}
              </span>
              {(summary?.jank.max ?? 0) > 100 ? (
                <Badge variant="warning" size="sm">
                  <T>stall</T>
                </Badge>
              ) : null}
            </div>
            <div className="mt-1 truncate font-mono text-2xs text-muted-foreground tabular-nums">
              <T>
                Max stall{" "}
                <Var>
                  {summary && summary.jank.count > 0 ? formatDurationMs(summary.jank.max) : "-"}
                </Var>
              </T>
            </div>
          </div>

          {/* 5. Excel & WebKit Process */}
          <div className="min-w-0 rounded-xl border border-border bg-card p-3">
            <div className="flex items-center justify-between gap-1.5 text-2xs font-medium text-muted-foreground">
              <span className="truncate">
                <T>Excel &amp; WebKit</T>
              </span>
              <Cpu className="size-3.5 shrink-0" />
            </div>
            <div className="mt-1.5 font-mono text-lg font-semibold text-foreground tabular-nums">
              {summary?.process ? formatPercent(summary.process.cpuPercent) : "-"}
            </div>
            <div className="mt-1 font-mono text-2xs text-muted-foreground tabular-nums">
              {summary?.process ? (
                <T>
                  <Var>{Math.round(summary.process.memoryMb)}</Var> MB ·{" "}
                  <Var>{summary.process.processCount}</Var> proc
                </T>
              ) : (
                <T>Awaiting process sample</T>
              )}
            </div>
          </div>
        </div>

        {/* Office.js Batching Health Summary */}
        {diagnostics.grade || diagnostics.findings.length > 0 ? (
          <div className={studioStyles.healthCard} aria-label={gt`Office.js batching health`}>
            <div className={studioStyles.gradeBadge} data-grade={diagnostics.grade ?? undefined}>
              {diagnostics.grade ?? "-"}
            </div>
            <div className={studioStyles.healthMetrics}>
              <strong>
                <T>Batching health</T>
                {diagnostics.score !== null ? ` · ${diagnostics.score}/100` : ""}
              </strong>
              <div className={studioStyles.healthStatRow}>
                <span>
                  <T>
                    <Var>{diagnostics.roundTrips}</Var> round trips
                  </T>
                </span>
                <span>
                  <T>
                    <Var>{diagnostics.wastedRoundTrips}</Var> wasted
                  </T>
                </span>
                {diagnostics.estimatedSavingsMs > 0 ? (
                  <span>
                    <T>
                      ~<Var>{formatDurationMs(diagnostics.estimatedSavingsMs)}</Var> savable
                    </T>
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {/* Live Event Stream */}
        <section className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
            <div className="flex items-center gap-2">
              <h4 className="text-xs font-semibold text-foreground">
                <T>Live Telemetry Stream</T>
              </h4>
              <Badge variant="secondary" size="sm">
                {filteredEvents.length}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {/* Level chips */}
              <div
                role="group"
                aria-label={gt`Filter events by level`}
                className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
              >
                {LEVEL_FILTERS.map((chip) => {
                  const active = levelFilter === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setLevelFilter(chip.id)}
                      className={cn(
                        "cursor-pointer rounded-sm px-1.5 py-0.5 text-2xs font-medium transition-colors",
                        active
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {resolve(chip.label)}
                    </button>
                  );
                })}
              </div>

              {/* Category chips */}
              <div
                role="group"
                aria-label={gt`Filter events by kind`}
                className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
              >
                {CATEGORY_FILTERS.map((chip) => {
                  const active = categoryFilter === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setCategoryFilter(chip.id)}
                      className={cn(
                        "cursor-pointer rounded-sm px-1.5 py-0.5 text-2xs font-medium transition-colors",
                        active
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {resolve(chip.label)}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="max-h-56 divide-y divide-border/50 overflow-y-auto">
            {visibleEvents.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                {status?.armed ? (
                  <T>Waiting for Office.js syncs, network calls, or performance measures...</T>
                ) : (
                  <T>
                    Click Arm &amp; Collect to start receiving live telemetry from your Excel
                    add-in.
                  </T>
                )}
              </div>
            ) : (
              visibleEvents.map((event) => {
                const level = event.level ?? (event.ok === false ? "error" : "info");
                const badgeVariant =
                  level === "error"
                    ? "error"
                    : level === "warning"
                      ? "warning"
                      : event.kind === "sync" || event.kind === "run"
                        ? "info"
                        : "secondary";
                return (
                  <div
                    key={event.sequence}
                    className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-2xs"
                  >
                    <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                      {formatEventTimestamp(event.start)}
                    </span>
                    <Badge variant={badgeVariant} size="sm">
                      {event.kind}
                    </Badge>
                    {event.duration !== undefined ? (
                      <span className="shrink-0 font-mono font-medium text-foreground tabular-nums">
                        {formatDurationMs(event.duration)}
                      </span>
                    ) : null}
                    {event.status !== undefined ? (
                      <Badge variant={event.status >= 400 ? "error" : "outline"} size="sm">
                        HTTP {event.status}
                      </Badge>
                    ) : null}
                    {event.bytes !== undefined && event.bytes > 0 ? (
                      <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                        {formatBytes(event.bytes)}
                      </span>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                      {event.name ?? event.detail ?? event.kind}
                      {event.name && event.detail ? `: ${event.detail}` : ""}
                    </span>
                  </div>
                );
              })
            )}
            {filteredEvents.length > MAX_DISPLAY_EVENTS ? (
              <div className="px-3 py-1.5 text-center text-2xs text-muted-foreground">
                <T>
                  Showing newest <Var>{MAX_DISPLAY_EVENTS}</Var> of{" "}
                  <Var>{filteredEvents.length}</Var> matching events.
                </T>
              </div>
            ) : null}
          </div>
        </section>

        {/* Named performance.measure Breakdown */}
        <section className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border/70 px-3 py-2">
            <h4 className="text-xs font-semibold text-foreground">
              <T>
                Named <code className="font-mono">performance.measure</code> Breakdown
              </T>
            </h4>
            <Badge variant="secondary" size="sm">
              {summary?.measures.length ?? 0}
            </Badge>
          </div>
          {!summary || summary.measures.length === 0 ? (
            <p className="px-3 py-4 text-center text-xs text-muted-foreground">
              <T>
                No <code className="font-mono">performance.measure</code> entries recorded yet.
              </T>
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border/60 bg-muted/30 text-2xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-1.5 font-medium">
                      <T>Measure</T>
                    </th>
                    <th className="px-2 py-1.5 text-right font-medium">
                      <T>Count</T>
                    </th>
                    <th className="px-2 py-1.5 text-right font-medium">p50</th>
                    <th className="px-2 py-1.5 text-right font-medium">p95</th>
                    <th className="px-2 py-1.5 text-right font-medium">p99</th>
                    <th className="px-3 py-1.5 text-right font-medium">
                      <T>Max</T>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50 font-mono tabular-nums">
                  {summary.measures.map((measure) => (
                    <tr key={measure.name} className="hover:bg-muted/20">
                      <td className="max-w-52 truncate px-3 py-1.5 font-sans font-medium text-foreground">
                        {measure.name}
                      </td>
                      <td className="px-2 py-1.5 text-right text-muted-foreground">
                        {measure.count}
                      </td>
                      <td className="px-2 py-1.5 text-right text-foreground">
                        {formatDurationMs(measure.p50)}
                      </td>
                      <td className="px-2 py-1.5 text-right text-foreground">
                        {formatDurationMs(measure.p95)}
                      </td>
                      <td className="px-2 py-1.5 text-right text-foreground">
                        {formatDurationMs(measure.p99)}
                      </td>
                      <td className="px-3 py-1.5 text-right text-muted-foreground">
                        {formatDurationMs(measure.max)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Saved Benchmark Runs, Interactive Launcher & Baseline Diffing */}
        <section className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
            <div className="flex items-center gap-2">
              <h4 className="text-xs font-semibold text-foreground">
                <T>Saved Benchmark Runs</T>
              </h4>
              <Badge variant="secondary" size="sm">
                {benchmarks.length}
              </Badge>
            </div>
            <Button
              size="micro"
              variant="ghost-muted"
              disabled={benchmarksLoading}
              onClick={handleRefreshBenchmarks}
            >
              <RefreshCw className={cn("size-3", benchmarksLoading && "animate-spin")} />
              <T>Refresh</T>
            </Button>
          </div>

          <div className="border-b border-border/50 p-3">
            <ExcelBenchmarkLauncher
              threadRef={threadRef}
              sessionId={sessionId}
              reports={benchmarks}
              onStarted={(report) => {
                if (report) {
                  setSelectedRunId(report.id);
                  setSelectedReport(report);
                  setReportError(null);
                  setReportCache((prev) =>
                    putCachedReport(prev, report, [report.id, pinnedBaselineId]),
                  );
                  handleRefreshBenchmarks();
                }
              }}
              onNotice={(message) => setActionNotice(message || null)}
              onError={(message) => setActionError(message || null)}
            />
          </div>

          {benchmarks.length === 0 ? (
            <p className="px-3 py-5 text-center text-xs text-muted-foreground">
              <T>
                No saved benchmark runs yet. Launch one above or ask an agent to run{" "}
                <code className="font-mono text-foreground">cinderdeck_excel_benchmark</code> to
                record repeatable workflow timings.
              </T>
            </p>
          ) : (
            <div className="divide-y divide-border/50">
              {benchmarks.map((run) => {
                const isSelected = run.id === selectedRunId;
                const verdict: BenchmarkVerdict =
                  run.regressions > 0
                    ? "regression"
                    : run.improvements > 0
                      ? "improvement"
                      : "unchanged";
                return (
                  <div
                    key={run.id}
                    className={cn(
                      "flex flex-wrap items-center justify-between gap-2 px-3 py-2 transition-colors",
                      isSelected ? "bg-accent/50" : "hover:bg-muted/25",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectRun(run.id)}
                      className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {run.name}
                        </span>
                        {pinnedBaselineId === run.id ? (
                          <Pin
                            className="size-3 shrink-0 text-primary"
                            aria-label={gt`Pinned baseline`}
                          />
                        ) : null}
                        <Badge
                          variant={
                            run.state === "running"
                              ? "info"
                              : run.state === "failed"
                                ? "error"
                                : run.state === "cancelled"
                                  ? "warning"
                                  : "secondary"
                          }
                          size="sm"
                        >
                          {resolve(benchmarkStateMessage(run.state))}
                        </Badge>
                        {run.state === "completed" ? (
                          <Badge variant={verdictBadgeVariant(verdict)} size="sm">
                            {run.regressions > 0 ? (
                              <T>
                                <Var>{run.regressions}</Var> Regression
                              </T>
                            ) : run.improvements > 0 ? (
                              <T>
                                <Var>{run.improvements}</Var> Improvement
                              </T>
                            ) : (
                              <T>Unchanged</T>
                            )}
                          </Badge>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
                        <span>{formatRunDate(run.createdAt)}</span>
                        <span>
                          <T>
                            · <Var>{run.iterations}</Var> iters
                          </T>
                        </span>
                        {run.steps.slice(0, 3).map((step) => (
                          <span key={step.label} className="font-mono tabular-nums">
                            · {step.label}: p50 {formatDurationMs(step.p50)} / p95{" "}
                            {formatDurationMs(step.p95)}
                          </span>
                        ))}
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      {run.state === "running" ? (
                        <Button
                          size="micro"
                          variant="warning-outline"
                          disabled={!canOperate}
                          onClick={() => void handleCancelBenchmark(run.id)}
                        >
                          <XCircle className="size-3" />
                          <T>Cancel</T>
                        </Button>
                      ) : (
                        <Button
                          size="icon-micro"
                          variant="ghost-destructive"
                          disabled={!canOperate}
                          aria-label={gt`Delete benchmark ${{ name: run.name }}`}
                          onClick={() => void handleDeleteBenchmark(run.id)}
                        >
                          <Trash2 className="size-3" />
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Selected benchmark detail, actions & baseline diff */}
          {selectedRunId ? (
            <div className="space-y-2.5 border-t border-border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-medium text-foreground">
                  {selectedReport?.name ??
                    benchmarks.find((run) => run.id === selectedRunId)?.name ??
                    (reportLoading ? <T>Loading benchmark report...</T> : <T>Benchmark report</T>)}
                </div>
                {baselineCandidates.length > 0 ? (
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span>
                      <T>Compare against baseline:</T>
                    </span>
                    <div className="min-w-44">
                      <Select
                        value={baselineRunId}
                        onValueChange={(value) => handleBaselineChange(value ?? "")}
                      >
                        <SelectTrigger size="compact" aria-label={gt`Compare against baseline run`}>
                          <SelectValue>
                            {baselineRunId
                              ? (baselineCandidates.find((c) => c.id === baselineRunId)?.name ??
                                gt`Baseline`)
                              : pinnedBaselineReport
                                ? gt`Pinned (${{ name: pinnedBaselineReport.name }})`
                                : selectedReport?.comparison
                                  ? gt`Saved baseline (${{ name: selectedReport.comparison.baselineName }})`
                                  : gt`Select baseline run`}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="">
                            {pinnedBaselineReport
                              ? gt`Pinned (${{ name: pinnedBaselineReport.name }})`
                              : selectedReport?.comparison
                                ? gt`Saved baseline (${{ name: selectedReport.comparison.baselineName }})`
                                : gt`None`}
                          </SelectItem>
                          {baselineCandidates.map((candidate) => (
                            <SelectItem key={candidate.id} value={candidate.id}>
                              {candidate.name} ({formatRunDate(candidate.createdAt)})
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>
                ) : null}
              </div>

              {selectedReport ? (
                <ExcelBenchmarkActions
                  threadRef={threadRef}
                  composerDraftTarget={composerDraftTarget}
                  report={selectedReport}
                  effectiveComparison={activeComparison}
                  onReportUpdated={(updated) => {
                    setSelectedReport(updated);
                    setReportCache((prev) =>
                      putCachedReport(prev, updated, [selectedRunId, pinnedBaselineId]),
                    );
                    handleRefreshBenchmarks();
                  }}
                  onReportDeleted={(deletedId) => {
                    setBenchmarks((prev) => prev.filter((item) => item.id !== deletedId));
                    if (selectedRunId === deletedId) {
                      setSelectedRunId(null);
                      setSelectedReport(null);
                      setReportError(null);
                      setBaselineRunId("");
                    }
                  }}
                  onNotice={(message) => setActionNotice(message || null)}
                  onError={(message) => setActionError(message || null)}
                />
              ) : null}

              {selectedReport?.state === "running" ? (
                <div className="space-y-1">
                  <p className="text-2xs text-muted-foreground">
                    <T>
                      Iteration <Var>{selectedReport.progress.iteration + 1}</Var> of{" "}
                      <Var>{selectedReport.progress.iterations}</Var>
                    </T>
                    {selectedReport.progress.step ? ` · ${selectedReport.progress.step}` : ""}
                  </p>
                  <div className={studioStyles.waterfallBarTrack} aria-hidden>
                    <div
                      className={studioStyles.waterfallBarFill}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                </div>
              ) : null}

              {reportLoading ? (
                <p className="text-xs text-muted-foreground">
                  <T>Loading benchmark details...</T>
                </p>
              ) : reportError ? (
                <Alert variant="error" size="compact">
                  <AlertTriangle className="size-4" />
                  <AlertTitle>
                    <T>Could not load benchmark report</T>
                  </AlertTitle>
                  <AlertDescription>{reportError}</AlertDescription>
                  <AlertAction>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void loadBenchmarkReport(selectedRunId, baselineRunId || undefined)
                      }
                    >
                      <RefreshCw className="size-3" />
                      <T>Retry</T>
                    </Button>
                  </AlertAction>
                </Alert>
              ) : selectedReport ? (
                <div className="overflow-x-auto rounded-lg border border-border bg-card">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border/60 bg-muted/30 text-2xs text-muted-foreground">
                      <tr>
                        <th className="px-2.5 py-1.5 font-medium">
                          <T>Step</T>
                        </th>
                        <th className="px-2 py-1.5 text-right font-medium">p50</th>
                        <th className="px-2 py-1.5 text-right font-medium">p95</th>
                        <th className="px-2 py-1.5 text-right font-medium">p99</th>
                        {activeComparison ? (
                          <>
                            <th className="px-2 py-1.5 text-right font-medium">Δ p50</th>
                            <th className="px-2 py-1.5 text-right font-medium">Δ p95</th>
                            <th className="px-2.5 py-1.5 text-right font-medium">
                              <T>Verdict</T>
                            </th>
                          </>
                        ) : null}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50 font-mono tabular-nums">
                      {selectedReport.steps.map((step) => {
                        const diff = activeComparison?.steps.find(
                          (candidate) => candidate.label === step.label,
                        );
                        return (
                          <tr key={step.label}>
                            <td className="px-2.5 py-1.5 font-sans font-medium text-foreground">
                              {step.label}
                            </td>
                            <td className="px-2 py-1.5 text-right text-foreground">
                              {formatDurationMs(step.duration.p50)}
                            </td>
                            <td className="px-2 py-1.5 text-right text-foreground">
                              {formatDurationMs(step.duration.p95)}
                            </td>
                            <td className="px-2 py-1.5 text-right text-foreground">
                              {formatDurationMs(step.duration.p99)}
                            </td>
                            {activeComparison ? (
                              <>
                                <td
                                  className={cn(
                                    "px-2 py-1.5 text-right",
                                    diff && diff.deltaP50Percent >= 10
                                      ? "text-destructive"
                                      : diff && diff.deltaP50Percent <= -10
                                        ? "text-success"
                                        : "text-muted-foreground",
                                  )}
                                >
                                  {diff ? formatDeltaPercent(diff.deltaP50Percent) : "-"}
                                </td>
                                <td
                                  className={cn(
                                    "px-2 py-1.5 text-right",
                                    diff && diff.deltaP95Percent >= 10
                                      ? "text-destructive"
                                      : diff && diff.deltaP95Percent <= -10
                                        ? "text-success"
                                        : "text-muted-foreground",
                                  )}
                                >
                                  {diff ? formatDeltaPercent(diff.deltaP95Percent) : "-"}
                                </td>
                                <td className="px-2.5 py-1.5 text-right font-sans">
                                  {diff ? (
                                    <Badge variant={verdictBadgeVariant(diff.verdict)} size="sm">
                                      {resolve(verdictMessage(diff.verdict))}
                                    </Badge>
                                  ) : (
                                    "-"
                                  )}
                                </td>
                              </>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
