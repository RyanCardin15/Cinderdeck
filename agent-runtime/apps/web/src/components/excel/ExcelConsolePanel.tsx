import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProbeEvent } from "@t3tools/contracts/excel";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  MessageSquarePlusIcon,
  PauseIcon,
  PlayIcon,
  SendIcon,
  StethoscopeIcon,
  Trash2Icon,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { excelEnvironment, useExcelCanOperate } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { buildFixErrorPrompt, stageExcelAgentPrompt } from "./excelAgentPrompts";
import styles from "./excelStudio.module.css";
import { JsonTree } from "./JsonTree";
import {
  selectExcelStudioThread,
  useExcelStudioStore,
  type ReplEntry,
} from "./useExcelStudioStore";

type LogFilter = "all" | "errors" | "warnings" | "console" | "office";

const VISIBLE_WINDOW = 300;

const LOG_FILTERS: ReadonlyArray<readonly [LogFilter, string]> = [
  ["all", msg("All")],
  ["errors", msg("Errors")],
  ["warnings", msg("Warnings")],
  ["console", msg("Console")],
  ["office", msg("Office")],
];

const REPL_STARTERS: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly mode: "excel" | "expression";
  readonly code: string;
}> = [
  {
    id: "active-sheet",
    label: msg("Active sheet"),
    mode: "excel",
    code: 'const s = context.workbook.worksheets.getActiveWorksheet();\ns.load("name");\nawait context.sync();\nreturn s.name;',
  },
  {
    id: "selection",
    label: msg("Selection"),
    mode: "excel",
    code: 'const r = context.workbook.getSelectedRange();\nr.load("address,values");\nawait context.sync();\nreturn { address: r.address, values: r.values };',
  },
  {
    id: "tables",
    label: msg("Tables"),
    mode: "excel",
    code: 'const t = context.workbook.tables;\nt.load("items/name");\nawait context.sync();\nreturn t.items.map((x) => x.name);',
  },
  {
    id: "office-host",
    label: msg("Office host"),
    mode: "expression",
    code: "({ host: Office.context.host, platform: Office.context.platform })",
  },
];

let nextReplCounter = 0;

function nowMs(): number {
  return Date.now();
}

function nextReplEntryId(): string {
  nextReplCounter += 1;
  return `repl-${nowMs()}-${nextReplCounter}`;
}

function formatClock(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function eventLevel(event: ProbeEvent): "error" | "warning" | "info" {
  if (event.level) return event.level;
  if (event.kind === "error" || event.ok === false) return "error";
  return "info";
}

function eventSummary(event: ProbeEvent): string {
  if (event.debug?.message) return `${event.debug.code}: ${event.debug.message}`;
  if (event.kind === "console" || event.kind === "error") {
    const firstLine = (event.detail ?? event.name ?? "").split("\n")[0];
    return firstLine || event.kind;
  }
  const duration =
    event.end !== undefined ? ` (${Math.round(Math.max(0, event.end - event.start))} ms)` : "";
  if (event.kind === "sync") {
    const acts = event.actions ? ` · ${event.actions.total} actions` : "";
    return `context.sync${duration}${acts}${event.ok === false ? " · failed" : ""}`;
  }
  if (event.kind === "run") {
    const statusSuffix = event.ok === false ? " · failed" : "";
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Office.js API identifier
    return `Excel.run${duration}${statusSuffix}`;
  }
  return `${event.name ?? event.kind}${duration}`;
}

function matchesFilter(event: ProbeEvent, filter: LogFilter, search: string): boolean {
  const level = eventLevel(event);
  if (filter === "errors" && level !== "error") return false;
  if (filter === "warnings" && level !== "warning") return false;
  if (filter === "console" && event.kind !== "console" && event.kind !== "error") return false;
  if (filter === "office" && event.kind !== "run" && event.kind !== "sync" && !event.debug) {
    return false;
  }
  const query = search.trim().toLowerCase();
  if (!query) return true;
  const hay = [
    event.kind,
    event.name,
    event.detail,
    event.site,
    event.debug?.code,
    event.debug?.message,
    event.debug?.statement,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return hay.includes(query);
}

export function ExcelConsolePanel({
  threadRef,
  composerDraftTarget,
  visible,
  onOpenDoctor,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget?: ComposerThreadTarget | undefined;
  readonly visible: boolean;
  readonly onOpenDoctor: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const composerRef = useComposerHandleContext();
  const workbook = useAtomCommand(excelEnvironment.workbook, { reportFailure: false });
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const studio = useExcelStudioStore((state) => selectExcelStudioThread(state, threadRef));

  const [filter, setFilter] = useState<LogFilter>("all");
  const [search, setSearch] = useState("");
  const [paused, setPaused] = useState(false);
  const [clearState, setClearState] = useState<{ readonly epoch: number; readonly seq: number }>({
    epoch: 0,
    seq: 0,
  });
  const [showLimit, setShowLimit] = useState(VISIBLE_WINDOW);
  const [expandedSeqs, setExpandedSeqs] = useState<ReadonlySet<number>>(() => new Set());
  const [replMode, setReplMode] = useState<"excel" | "expression">("excel");
  const [code, setCode] = useState("");
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState("");
  const feedRef = useRef<HTMLDivElement | null>(null);
  const draftBeforeHistoryRef = useRef("");

  const draftTarget = composerDraftTarget ?? threadRef;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears unread console error badge in the external Studio store while the Console tab is visible
  useEffect(() => {
    if (visible && studio.unreadErrors > 0) {
      useExcelStudioStore.getState().clearUnreadErrors(threadRef);
    }
  }, [visible, studio.unreadErrors, threadRef]);

  const effectiveClearBeforeSeq = clearState.epoch === studio.resetEpoch ? clearState.seq : 0;

  const filtered = studio.events.filter(
    (event) => event.sequence >= effectiveClearBeforeSeq && matchesFilter(event, filter, search),
  );

  const hiddenCount = Math.max(0, filtered.length - showLimit);
  const visibleRows = hiddenCount > 0 ? filtered.slice(-showLimit) : filtered;
  const latestVisibleSeq = visibleRows.at(-1)?.sequence ?? -1;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the live console DOM scroll pinned to the newest row unless paused
  useEffect(() => {
    if (paused || !visible || !feedRef.current || latestVisibleSeq < 0) return;
    feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [latestVisibleSeq, paused, visible]);

  function toggleExpand(seq: number) {
    setExpandedSeqs((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }

  async function executeRepl(overrideCode?: string, overrideMode?: "excel" | "expression") {
    const snippet = (overrideCode ?? code).trim();
    const mode = overrideMode ?? replMode;
    if (!snippet || running || !canOperate) return;
    setRunning(true);
    setNotice("");
    const started = nowMs();
    const result = await workbook({
      environmentId: threadRef.environmentId,
      input: {
        action: "eval",
        code: snippet,
        mode,
        ...(studio.selectedClientId ? { clientId: studio.selectedClientId } : {}),
        threadId: threadRef.threadId,
      },
    });
    setRunning(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      const errorText =
        typeof err === "object" && err !== null && "message" in err
          ? String(err.message)
          : gt`Evaluation failed.`;
      useExcelStudioStore.getState().addReplEntry(threadRef, {
        id: nextReplEntryId(),
        at: nowMs(),
        mode,
        code: snippet,
        result: null,
        error: errorText,
        durationMs: nowMs() - started,
      });
    } else {
      const res = result.value;
      useExcelStudioStore.getState().addReplEntry(threadRef, {
        id: nextReplEntryId(),
        at: nowMs(),
        mode,
        code: snippet,
        result: res.evalResult ?? null,
        error: !res.ok
          ? (res.error?.message ?? res.evalResult?.errorMessage ?? gt`Evaluation failed.`)
          : res.evalResult?.isError
            ? (res.evalResult.errorMessage ?? res.evalResult.preview)
            : null,
        durationMs: res.evalResult?.durationMs ?? res.durationMs,
      });
    }
    if (!overrideCode) {
      setCode("");
      draftBeforeHistoryRef.current = "";
    }
    setHistoryIndex(-1);
  }

  function exportJson() {
    const serialized = JSON.stringify(filtered, null, 2);
    void navigator.clipboard?.writeText(serialized);
    setNotice(gt`Copied ${{ count: filtered.length }} log event(s) as JSON.`);
  }

  function handleReplKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void executeRepl();
      return;
    }
    const history = studio.replHistory;
    if (!history.length) return;
    const value = event.currentTarget.value;
    const onFirstLine = !value.slice(0, event.currentTarget.selectionStart).includes("\n");
    const onLastLine = !value.slice(event.currentTarget.selectionEnd).includes("\n");
    if (event.key === "ArrowUp" && onFirstLine) {
      event.preventDefault();
      if (historyIndex === -1) {
        draftBeforeHistoryRef.current = code;
      }
      const next = Math.min(history.length - 1, historyIndex + 1);
      setHistoryIndex(next);
      setCode(history[next] ?? "");
    } else if (event.key === "ArrowDown" && historyIndex >= 0 && onLastLine) {
      event.preventDefault();
      const next = historyIndex - 1;
      setHistoryIndex(next);
      setCode(next < 0 ? draftBeforeHistoryRef.current : (history[next] ?? ""));
    }
  }

  return (
    <div className={styles.studioPane} role="tabpanel" aria-label={gt`Add-in console and REPL`}>
      <div className={styles.consoleToolbar}>
        <div className="min-w-28 flex-1">
          <Input
            size="compact"
            aria-label={gt`Filter console events`}
            placeholder={gt`Filter logs, errors, Office.js...`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div className={styles.segmented} role="group" aria-label={gt`Log category`}>
          {LOG_FILTERS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {resolve(label)}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={styles.quickBtn}
          aria-label={paused ? gt`Resume autoscroll` : gt`Pause autoscroll`}
          onClick={() => setPaused((p) => !p)}
        >
          {paused ? <PlayIcon size={11} /> : <PauseIcon size={11} />}
        </button>
        <button
          type="button"
          className={styles.quickBtn}
          aria-label={gt`Clear console view`}
          onClick={() => {
            const latestSeq = studio.events.at(-1)?.sequence ?? -1;
            setClearState({ epoch: studio.resetEpoch, seq: latestSeq + 1 });
            useExcelStudioStore.getState().clearReplEntries(threadRef);
          }}
        >
          <Trash2Icon size={11} />
        </button>
        <button
          type="button"
          className={styles.quickBtn}
          aria-label={gt`Copy console JSON`}
          onClick={exportJson}
        >
          <DownloadIcon size={11} />
        </button>
      </div>

      {notice ? (
        <p
          role="status"
          aria-live="polite"
          className={styles.notice}
          style={{ margin: "6px 10px 0" }}
        >
          {notice}
        </p>
      ) : null}

      <div ref={feedRef} className={styles.consoleFeed} role="log" aria-label={gt`Console output`}>
        {hiddenCount > 0 ? (
          <div style={{ padding: "8px 10px", textAlign: "center" }}>
            <button
              type="button"
              className={styles.quickBtn}
              onClick={() => setShowLimit((n) => n + VISIBLE_WINDOW)}
            >
              <T>
                Show older (<Var>{hiddenCount}</Var> more)
              </T>
            </button>
          </div>
        ) : null}

        {visibleRows.length === 0 ? (
          <div style={{ padding: 14 }}>
            <div className={styles.emptyCard}>
              <h3>
                <T>No console events yet</T>
              </h3>
              <p>
                {studio.status?.armed ? (
                  <T>
                    Console output, uncaught errors, and Office.js events from your add-in stream
                    here live.
                  </T>
                ) : (
                  <T>
                    Arm the probe or run an Excel.run snippet below to inspect live add-in output.
                  </T>
                )}
              </p>
              <Button size="xs" variant="outline" onClick={onOpenDoctor}>
                <StethoscopeIcon /> <T>Setup Doctor</T>
              </Button>
            </div>
          </div>
        ) : (
          visibleRows.map((event) => {
            const level = eventLevel(event);
            const summary = eventSummary(event);
            const hasDetails = Boolean(
              (event.detail && event.detail.includes("\n")) ||
              event.debug ||
              event.actions ||
              (event.detail && event.detail !== summary),
            );
            const expanded = expandedSeqs.has(event.sequence);
            return (
              <div key={event.sequence} className={styles.logRow} data-level={level}>
                <div className={styles.logRowHead}>
                  {hasDetails ? (
                    <button
                      type="button"
                      className={styles.jsonToggle}
                      aria-label={gt`Toggle event details`}
                      aria-expanded={expanded}
                      onClick={() => toggleExpand(event.sequence)}
                    >
                      {expanded ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
                    </button>
                  ) : null}
                  <span className={styles.logTime}>{formatClock(event.start)}</span>
                  <span className={styles.logKind}>{event.kind}</span>
                  <span className={styles.logText}>{summary}</span>
                  {event.site ? <span className={styles.logSite}>{event.site}</span> : null}
                  {level === "error" ? (
                    <button
                      type="button"
                      className={styles.quickBtn}
                      onClick={() => {
                        stageExcelAgentPrompt(
                          draftTarget,
                          buildFixErrorPrompt({
                            message: summary,
                            site: event.site,
                            stack: event.detail,
                            debugInfo: event.debug,
                          }),
                        );
                        composerRef?.current?.focusAtEnd();
                        setNotice(gt`Staged error fix request in the message box.`);
                      }}
                    >
                      <MessageSquarePlusIcon size={10} /> <T>Ask agent to fix</T>
                    </button>
                  ) : null}
                </div>
                {expanded ? (
                  <div className={styles.logDetail}>
                    {event.detail ? <div>{event.detail}</div> : null}
                    {event.debug ? <JsonTree value={event.debug} showCopy /> : null}
                    {event.actions ? <JsonTree value={event.actions} /> : null}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      <div className={styles.replDock}>
        {studio.replEntries.length > 0 ? (
          <div className={styles.replResults} aria-label={gt`REPL results`}>
            {studio.replEntries.length > 8 ? (
              <p className={styles.notice}>
                <T>
                  Showing latest 8 of <Var>{studio.replEntries.length}</Var> REPL runs.
                </T>
              </p>
            ) : null}
            {studio.replEntries.slice(-8).map((entry: ReplEntry) => (
              <div key={entry.id} className={styles.replEntry}>
                <div className={styles.replEntryHead}>
                  <code>{entry.mode === "excel" ? "Excel.run>" : "JS>"}</code>
                  <span className={styles.tabular}>{entry.durationMs} ms</span>
                  {entry.error ? (
                    <button
                      type="button"
                      className={styles.quickBtn}
                      style={{ marginLeft: "auto" }}
                      onClick={() => {
                        stageExcelAgentPrompt(
                          draftTarget,
                          buildFixErrorPrompt({
                            message: entry.error!,
                            code: entry.code,
                            debugInfo: entry.result?.debugInfo,
                          }),
                        );
                        composerRef?.current?.focusAtEnd();
                        setNotice(gt`Staged REPL error in the message box.`);
                      }}
                    >
                      <MessageSquarePlusIcon size={10} /> <T>Ask agent to fix</T>
                    </button>
                  ) : null}
                </div>
                <div className={styles.replEntryCode}>{entry.code}</div>
                {entry.error ? (
                  <div className={styles.errorBox}>{entry.error}</div>
                ) : entry.result?.value !== undefined ? (
                  <JsonTree value={entry.result.value} showCopy />
                ) : entry.result ? (
                  <div>{entry.result.preview}</div>
                ) : null}
                {entry.result?.debugInfo ? <JsonTree value={entry.result.debugInfo} /> : null}
              </div>
            ))}
          </div>
        ) : null}

        <div className={styles.inlineActions}>
          <div
            className={styles.segmented}
            role="radiogroup"
            aria-label={gt`REPL mode`}
            onKeyDown={(event) => {
              if (
                event.key === "ArrowLeft" ||
                event.key === "ArrowRight" ||
                event.key === "ArrowUp" ||
                event.key === "ArrowDown"
              ) {
                event.preventDefault();
                const next = replMode === "excel" ? "expression" : "excel";
                setReplMode(next);
                const radios =
                  event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                radios[next === "excel" ? 0 : 1]?.focus();
              }
            }}
          >
            <button
              type="button"
              role="radio"
              aria-checked={replMode === "excel"}
              tabIndex={replMode === "excel" ? 0 : -1}
              onClick={() => setReplMode("excel")}
            >
              <code>Excel.run</code>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={replMode === "expression"}
              tabIndex={replMode === "expression" ? 0 : -1}
              onClick={() => setReplMode("expression")}
            >
              <T>Raw JS</T>
            </button>
          </div>
          <div className={styles.replChips}>
            {REPL_STARTERS.map((starter) => (
              <button
                key={starter.id}
                type="button"
                className={styles.replChip}
                onClick={() => {
                  setReplMode(starter.mode);
                  setCode(starter.code);
                }}
              >
                {resolve(starter.label)}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.replInputRow}>
          <textarea
            className={styles.replTextarea}
            aria-label={gt`REPL expression`}
            rows={2}
            disabled={!canOperate}
            placeholder={
              replMode === "excel"
                ? gt`Excel.run body (context available) · Enter to run, Shift+Enter for newline...`
                : gt`JavaScript expression in taskpane · Enter to run, ↑/↓ history...`
            }
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              if (historyIndex === -1) draftBeforeHistoryRef.current = event.target.value;
            }}
            onKeyDown={handleReplKeyDown}
          />
          <Button
            size="sm"
            disabled={running || !code.trim() || !canOperate}
            onClick={() => void executeRepl()}
            aria-label={gt`Run REPL code`}
          >
            <SendIcon /> {running ? <T>Running...</T> : <T>Run</T>}
          </Button>
        </div>
      </div>
    </div>
  );
}
