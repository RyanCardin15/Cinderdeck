import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ExcelChange, ExcelChangeBlock, ExcelLiveStatus } from "@t3tools/contracts/excel";
import { Plural, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  HistoryIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { excelEnvironment } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { diffChangeBlock, extractNotRevertedNotes, parseSheetAndAddress } from "./excelLiveLogic";
import styles from "./excelStudio.module.css";

interface LoadedChangeDetail {
  readonly blocks: ReadonlyArray<ExcelChangeBlock>;
  readonly loading: boolean;
  readonly error: string | null;
}

function formatChangeTime(at: number): string {
  const date = new Date(at);
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export interface ExcelChangesViewProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ExcelLiveStatus | null;
  readonly canOperate: boolean;
  readonly onJumpToPlace: (book: string, sheet: string, address: string) => void;
}

// One row each, and a change can hold forty blocks.
const MAX_DIFFS = 100;

export function ExcelChangesView({
  threadRef,
  status,
  canOperate,
  onJumpToPlace,
}: ExcelChangesViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const liveCmd = useAtomCommand(excelEnvironment.live, { reportFailure: false });

  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [detailsById, setDetailsById] = useState<Readonly<Record<string, LoadedChangeDetail>>>({});
  const [revertingId, setRevertingId] = useState<string | null>(null);
  const [revertErrorById, setRevertErrorById] = useState<Readonly<Record<string, string>>>({});
  const [revertResultById, setRevertResultById] = useState<Readonly<Record<string, ExcelChange>>>(
    {},
  );
  const abortRef = useRef<{ readonly key: string; readonly controller: AbortController } | null>(
    null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels in-flight change detail or revert requests on unmount or thread switch
  useEffect(() => {
    const entry = {
      key: `${threadRef.environmentId}:${threadRef.threadId}`,
      controller: new AbortController(),
    };
    abortRef.current = entry;
    return () => {
      entry.controller.abort();
      if (abortRef.current === entry) abortRef.current = null;
    };
  }, [threadRef.environmentId, threadRef.threadId]);

  const rawChanges = status?.changes ?? [];
  const changes = [...rawChanges].toSorted((a, b) => b.at - a.at);

  async function loadChangeDetail(changeId: string) {
    if (!canOperate) return;
    const signal = abortRef.current?.controller.signal;
    setDetailsById((prev) => ({
      ...prev,
      [changeId]: {
        blocks: prev[changeId]?.blocks ?? [],
        loading: true,
        error: null,
      },
    }));
    const result = await liveCmd(
      {
        environmentId: threadRef.environmentId,
        input: { action: "change", id: changeId, threadId: threadRef.threadId },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setDetailsById((prev) => ({
        ...prev,
        [changeId]: {
          blocks: prev[changeId]?.blocks ?? [],
          loading: false,
          error:
            (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
            gt`Could not load cell changes.`,
        },
      }));
      return;
    }
    setDetailsById((prev) => ({
      ...prev,
      [changeId]: {
        blocks: result.value.blocks ?? [],
        loading: false,
        error: null,
      },
    }));
  }

  function toggleExpand(changeId: string) {
    const isCurrentlyOpen = expandedIds.has(changeId);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(changeId)) next.delete(changeId);
      else next.add(changeId);
      return next;
    });
    if (!isCurrentlyOpen && canOperate && !detailsById[changeId]?.loading) {
      void loadChangeDetail(changeId);
    }
  }

  async function handleRevert(change: ExcelChange) {
    if (!canOperate || revertingId !== null) return;
    const signal = abortRef.current?.controller.signal;
    setRevertingId(change.id);
    setRevertErrorById((prev) => {
      if (!(change.id in prev)) return prev;
      return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== change.id));
    });
    const result = await liveCmd(
      {
        environmentId: threadRef.environmentId,
        input: { action: "revert", id: change.id, threadId: threadRef.threadId },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;
    setRevertingId(null);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setRevertErrorById((prev) => ({
        ...prev,
        [change.id]:
          (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Could not revert this change.`,
      }));
      return;
    }
    if (result.value.change) {
      const updated = result.value.change;
      setRevertResultById((prev) => ({ ...prev, [updated.id]: updated }));
    }
  }

  if (changes.length === 0) {
    return (
      <div className={styles.studioPane} role="tabpanel" aria-label={gt`Workbook changes`}>
        <div className={styles.studioScroll}>
          <div className={styles.emptyCard}>
            <h3>
              <HistoryIcon
                size={14}
                aria-hidden
                style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }}
              />
              <T>No agent changes yet</T>
            </h3>
            <p>
              <T>
                Every workbook edit an agent makes in this thread appears here with cell-level
                before and after diffs and one-click revert.
              </T>
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.studioPane} role="tabpanel" aria-label={gt`Workbook changes`}>
      <div className={styles.studioScroll}>
        {changes.map((streamChange) => {
          const change = revertResultById[streamChange.id] ?? streamChange;
          const isOpen = expandedIds.has(change.id);
          const detail = detailsById[change.id];
          const revertError = revertErrorById[change.id];
          const notRevertedNotes = extractNotRevertedNotes(change.notes);
          const regularNotes = change.notes.filter((note) => !note.startsWith("Not reverted"));
          const isReverted = change.state === "reverted";

          return (
            <article key={change.id} className={styles.card}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => toggleExpand(change.id)}
                  className="flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 text-left"
                >
                  {isOpen ? (
                    <ChevronDownIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRightIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="text-xs font-semibold text-foreground" dir="auto">
                        {change.label}
                      </strong>
                      {isReverted ? (
                        <Badge variant="secondary" size="sm">
                          <T>Reverted</T>
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                      <span dir="auto">{change.book}</span>
                      <span>·</span>
                      <span className={styles.tabular}>{formatChangeTime(change.at)}</span>
                      <span>·</span>
                      <span>
                        <T>
                          <Var>{change.cells}</Var>{" "}
                          <Plural n={change.cells} one="cell">
                            cells
                          </Plural>
                        </T>
                      </span>
                      {change.formulas > 0 ? (
                        <>
                          <span>·</span>
                          <span>
                            <T>
                              <Var>{change.formulas}</Var>{" "}
                              <Plural n={change.formulas} one="formula">
                                formulas
                              </Plural>
                            </T>
                          </span>
                        </>
                      ) : null}
                    </div>
                  </div>
                </button>

                {!isReverted ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canOperate || revertingId !== null}
                    onClick={() => void handleRevert(change)}
                  >
                    <RotateCcwIcon className="size-3" />
                    {revertingId === change.id ? <T>Reverting...</T> : <T>Revert</T>}
                  </Button>
                ) : null}
              </div>

              {/* Prominent risk indicators: formulas replaced by values & new errors */}
              {change.replacedFormulas > 0 || change.newErrors > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {change.replacedFormulas > 0 ? (
                    <Badge variant="warning" size="sm">
                      <AlertTriangleIcon className="size-3" />
                      <T>
                        <Var>{change.replacedFormulas}</Var>{" "}
                        <Plural n={change.replacedFormulas} one="formula">
                          formulas
                        </Plural>{" "}
                        replaced by values
                      </T>
                    </Badge>
                  ) : null}
                  {change.newErrors > 0 ? (
                    <Badge variant="error" size="sm">
                      <AlertTriangleIcon className="size-3" />
                      <T>
                        <Var>{change.newErrors}</Var>{" "}
                        <Plural n={change.newErrors} one="new error">
                          new errors
                        </Plural>
                      </T>
                    </Badge>
                  ) : null}
                </div>
              ) : null}

              {/* Touched places */}
              {change.places.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1">
                  {change.places.map((place) => {
                    const parsed = parseSheetAndAddress(place);
                    return parsed ? (
                      <button
                        key={`${change.id}-place-${place}`}
                        type="button"
                        dir="ltr"
                        onClick={() => onJumpToPlace(change.book, parsed.sheet, parsed.address)}
                        className="cursor-pointer rounded border border-border bg-background px-1.5 py-0.5 font-mono text-2xs text-foreground hover:bg-accent"
                      >
                        {place}
                      </button>
                    ) : (
                      <span
                        key={`${change.id}-place-${place}`}
                        dir="ltr"
                        className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
                      >
                        {place}
                      </span>
                    );
                  })}
                </div>
              ) : null}

              {/* Post-revert partial warnings ("Not reverted...") */}
              {notRevertedNotes.length > 0 ? (
                <Alert variant="warning" size="compact">
                  <AlertTriangleIcon className="size-3.5" />
                  <AlertTitle>
                    <T>Partially reverted</T>
                  </AlertTitle>
                  <AlertDescription>
                    <ul className="space-y-0.5">
                      {notRevertedNotes.map((note) => (
                        <li key={`${change.id}-not-rev-${note}`}>{note}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              ) : null}

              {regularNotes.length > 0 ? (
                <ul className="space-y-0.5 text-xs text-muted-foreground">
                  {regularNotes.map((note) => (
                    <li key={`${change.id}-note-${note}`}>{note}</li>
                  ))}
                </ul>
              ) : null}

              {revertError ? (
                <p role="alert" className={styles.errorBox}>
                  {revertError}
                </p>
              ) : null}

              {/* Expanded cell-by-cell before -> after diffs */}
              {isOpen ? (
                <div className="space-y-2 border-t border-border/70 pt-2">
                  {!canOperate ? (
                    <p className={styles.notice}>
                      <T>Operate permission is required to inspect cell-level diffs.</T>
                    </p>
                  ) : detail?.loading ? (
                    <p className={styles.notice}>
                      <T>Loading cell changes...</T>
                    </p>
                  ) : detail?.error ? (
                    <div className="space-y-2">
                      <p role="alert" className={styles.errorBox}>
                        {detail.error}
                      </p>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => void loadChangeDetail(change.id)}
                      >
                        <T>Retry</T>
                      </Button>
                    </div>
                  ) : !detail || detail.blocks.length === 0 ? (
                    <p className={styles.notice}>
                      <T>No cell content diffs recorded for this change.</T>
                    </p>
                  ) : (
                    detail.blocks.map((block) => {
                      const diffs = diffChangeBlock(block);
                      return (
                        <div
                          key={`${change.id}-${block.sheet}-${block.row}-${block.column}`}
                          className="space-y-1"
                        >
                          <div className="flex items-center justify-between gap-2 text-2xs font-medium text-muted-foreground">
                            <span dir="auto">{block.sheet}</span>
                            {block.clipped ? (
                              <Badge variant="secondary" size="sm">
                                <T>Clipped</T>
                              </Badge>
                            ) : null}
                          </div>
                          {diffs.length === 0 ? (
                            <p className={styles.notice}>
                              <T>Values unchanged in this block.</T>
                            </p>
                          ) : (
                            <div className="space-y-1">
                              {diffs.slice(0, MAX_DIFFS).map((entry) => (
                                <div
                                  key={`${block.sheet}-${entry.address}`}
                                  className={styles.liveDiffRow}
                                >
                                  <button
                                    type="button"
                                    dir="ltr"
                                    onClick={() =>
                                      onJumpToPlace(change.book, block.sheet, entry.address)
                                    }
                                    className="cursor-pointer font-semibold text-foreground hover:underline"
                                  >
                                    {entry.address}
                                  </button>
                                  <div className="flex flex-wrap items-baseline gap-1.5" dir="ltr">
                                    <span className={styles.liveDiffBefore}>
                                      {entry.before || <T>(blank)</T>}
                                    </span>
                                    <span aria-hidden className="text-muted-foreground">
                                      →
                                    </span>
                                    <span
                                      className={styles.liveDiffAfter}
                                      data-warn={entry.replacedFormula || undefined}
                                      data-error={entry.isNewError || undefined}
                                    >
                                      {entry.after || <T>(blank)</T>}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                          {block.clipped || diffs.length > MAX_DIFFS ? (
                            <p className={styles.notice}>
                              <T>Showing the first portion of a larger edited range.</T>
                            </p>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </div>
  );
}
