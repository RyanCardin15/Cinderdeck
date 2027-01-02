import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ExcelIssue, ExcelLiveBook } from "@t3tools/contracts/excel";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  MessageSquarePlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { excelEnvironment } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { buildLiveIssueFixPrompt, stageExcelAgentPrompt } from "./excelAgentPrompts";
import { groupIssuesBySeverity, quoteSheetName } from "./excelLiveLogic";
import styles from "./excelStudio.module.css";

const ISSUE_KIND_LABELS: Readonly<Record<ExcelIssue["kind"], string>> = {
  error: msg("Formula error"),
  "inconsistent-formula": msg("Inconsistent formula"),
  "overwritten-formula": msg("Overwritten formula"),
  "hardcoded-number": msg("Hardcoded number"),
  "number-as-text": msg("Number stored as text"),
  circular: msg("Circular reference"),
  volatile: msg("Volatile formula"),
  "whole-column": msg("Whole-column reference"),
  "external-link": msg("External link"),
};

const SEVERITY_SECTIONS: ReadonlyArray<{
  readonly key: ExcelIssue["severity"];
  readonly label: string;
  readonly variant: "error" | "warning" | "secondary";
}> = [
  { key: "high", label: msg("High"), variant: "error" },
  { key: "medium", label: msg("Medium"), variant: "warning" },
  { key: "low", label: msg("Low"), variant: "secondary" },
];

export interface ExcelIssuesViewProps {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly visible: boolean;
  readonly book: ExcelLiveBook | null;
  readonly canOperate: boolean;
  readonly onJumpToPlace: (book: string, sheet: string, address: string) => void;
  readonly onIssueCountChange?: (count: number | null) => void;
}

export function ExcelIssuesView({
  threadRef,
  composerDraftTarget,
  visible,
  book,
  canOperate,
  onJumpToPlace,
  onIssueCountChange,
}: ExcelIssuesViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const composerRef = useComposerHandleContext();
  const liveCmd = useAtomCommand(excelEnvironment.live, { reportFailure: false });

  const [issues, setIssues] = useState<ReadonlyArray<ExcelIssue>>([]);
  const [truncated, setTruncated] = useState(false);
  const [unchecked, setUnchecked] = useState<ReadonlyArray<string>>([]);
  const [scannedBook, setScannedBook] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const bookName = book?.name ?? null;
  const [prevBookName, setPrevBookName] = useState<string | null>(bookName);
  if (prevBookName !== bookName) {
    setPrevBookName(bookName);
    setIssues([]);
    setTruncated(false);
    setUnchecked([]);
    setScannedBook(null);
    setError(null);
    setNotice(null);
  }

  const abortRef = useRef<AbortController | null>(null);

  const invokeIssues = useEffectEvent((targetBook: string, signal?: AbortSignal) =>
    liveCmd(
      {
        environmentId: threadRef.environmentId,
        input: { action: "issues", book: targetBook, threadId: threadRef.threadId },
      },
      signal ? { signal } : undefined,
    ),
  );

  const applyScanResult = useEffectEvent(
    (targetBook: string, result: Awaited<ReturnType<typeof liveCmd>>) => {
      setLoading(false);
      if (result._tag === "Failure") {
        const err = squashAtomCommandFailure(result);
        setError(
          (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
            gt`Could not scan workbook for issues.`,
        );
        return;
      }
      const found = result.value.issues ?? [];
      setError(null);
      setIssues(found);
      setTruncated(result.value.truncated === true);
      setUnchecked(result.value.unchecked ?? []);
      setScannedBook(targetBook);
      onIssueCountChange?.(found.length);
    },
  );

  // Automatically scan when the Issues tab opens for a workbook.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scans the active workbook for formula issues when the Issues tab becomes visible
  useEffect(() => {
    if (!visible || !canOperate || !bookName) return;
    if (scannedBook === bookName) return;
    const controller = new AbortController();
    abortRef.current = controller;
    void invokeIssues(bookName, controller.signal).then((result) => {
      if (!controller.signal.aborted) applyScanResult(bookName, result);
    });
    return () => {
      controller.abort();
      if (abortRef.current === controller) abortRef.current = null;
    };
  }, [visible, canOperate, bookName, scannedBook]);

  const handleManualScan = () => {
    if (!bookName || !canOperate || loading) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    void invokeIssues(bookName, controller.signal).then((result) => {
      if (!controller.signal.aborted) applyScanResult(bookName, result);
    });
  };

  const isScanning =
    loading || (visible && canOperate && bookName !== null && scannedBook !== bookName && !error);
  const grouped = groupIssuesBySeverity(issues);

  if (!bookName) {
    return (
      <div className={styles.studioPane} role="tabpanel" aria-label={gt`Workbook issues`}>
        <div className={styles.studioScroll}>
          <div className={styles.emptyCard}>
            <h3>
              <T>No workbook selected</T>
            </h3>
            <p>
              <T>
                Open a workbook in Microsoft Excel to scan for formula errors and inconsistencies.
              </T>
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.studioPane} role="tabpanel" aria-label={gt`Workbook issues`}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate text-xs font-semibold text-foreground" dir="auto">
            {bookName}
          </span>
          {scannedBook === bookName ? (
            <Badge variant={issues.length > 0 ? "warning" : "success"} size="sm">
              <T>
                <Var>{issues.length}</Var> issue(s)
              </T>
            </Badge>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={isScanning || !canOperate}
          onClick={handleManualScan}
        >
          <RefreshCwIcon className="size-3" />
          {isScanning ? <T>Scanning...</T> : <T>Scan</T>}
        </Button>
      </div>

      <div className={styles.studioScroll}>
        {!canOperate ? (
          <p className={styles.notice} role="status">
            <T>Operate permission is required to scan workbook formulas.</T>
          </p>
        ) : null}

        {error ? (
          <Alert variant="error" size="compact">
            <AlertTriangleIcon className="size-4" />
            <AlertTitle>
              <T>Issue scan failed</T>
            </AlertTitle>
            <AlertDescription>{error}</AlertDescription>
            {canOperate ? (
              <AlertAction>
                <Button size="xs" variant="outline" onClick={handleManualScan}>
                  <T>Retry</T>
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        ) : null}

        {notice ? (
          <p role="status" aria-live="polite" className={styles.notice}>
            {notice}
          </p>
        ) : null}

        {truncated ? (
          <p className={styles.notice}>
            <T>Showing the first 300 issues found in this workbook.</T>
          </p>
        ) : null}

        {unchecked.length > 0 ? (
          <p className={styles.notice}>
            <T>
              Skipped sheets too large to scan: <Var>{unchecked.join(", ")}</Var>
            </T>
          </p>
        ) : null}

        {isScanning && scannedBook !== bookName ? (
          <p className={styles.notice} role="status">
            <T>
              Scanning <Var>{bookName}</Var> for formula errors and inconsistencies...
            </T>
          </p>
        ) : scannedBook === bookName && issues.length === 0 ? (
          <div className={styles.emptyCard}>
            <h3>
              <CheckCircle2Icon
                size={14}
                aria-hidden
                className="text-success"
                style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }}
              />
              <T>No issues found</T>
            </h3>
            <p>
              <T>
                No formula errors, inconsistencies, or broken links were found in{" "}
                <Var>{bookName}</Var>.
              </T>
            </p>
          </div>
        ) : (
          SEVERITY_SECTIONS.map((section) => {
            const list = grouped[section.key];
            if (list.length === 0) return null;
            return (
              <section key={section.key} className="space-y-2">
                <h3 className={styles.sectionHeader}>
                  <Badge variant={section.variant} size="sm">
                    {resolve(section.label)}
                  </Badge>
                  <span className={styles.countPill}>{list.length}</span>
                </h3>
                <div className="space-y-2">
                  {list.map((issue) => {
                    const place = `${quoteSheetName(issue.sheet)}!${issue.address}`;
                    return (
                      <article
                        key={`${issue.severity}-${issue.kind}-${issue.sheet}-${issue.address}-${issue.detail}`}
                        className={styles.card}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => onJumpToPlace(bookName, issue.sheet, issue.address)}
                            className="min-w-0 flex-1 cursor-pointer space-y-1 text-left"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="font-mono text-xs font-semibold text-foreground hover:underline"
                                dir="ltr"
                              >
                                {place}
                              </span>
                              <Badge variant={section.variant} size="sm">
                                {resolve(ISSUE_KIND_LABELS[issue.kind])}
                              </Badge>
                              {issue.count > 1 ? (
                                <Badge variant="secondary" size="sm">
                                  <T>
                                    +<Var>{issue.count - 1}</Var> similar
                                  </T>
                                </Badge>
                              ) : null}
                              {issue.affected && issue.affected > 0 ? (
                                <Badge variant="secondary" size="sm">
                                  <T>
                                    Affects <Var>{issue.affected}</Var>
                                  </T>
                                </Badge>
                              ) : null}
                            </div>
                            <p className="text-xs leading-relaxed text-muted-foreground">
                              {issue.detail}
                            </p>
                          </button>

                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              const prompt = buildLiveIssueFixPrompt(bookName, issue);
                              stageExcelAgentPrompt(composerDraftTarget, prompt);
                              composerRef?.current?.focusAtEnd();
                              setNotice(gt`Added fix prompt for ${{ place }} to chat.`);
                            }}
                          >
                            <MessageSquarePlusIcon className="size-3" />
                            <T>Ask agent to fix</T>
                          </Button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}
