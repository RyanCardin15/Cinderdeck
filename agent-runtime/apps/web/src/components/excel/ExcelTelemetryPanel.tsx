import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GlobeIcon,
  LayersIcon,
  MessageSquarePlusIcon,
  RefreshCwIcon,
  StethoscopeIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { excelEnvironment, useExcelCanOperate } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  analyzeOfficeDiagnostics,
  correlateOfficeRuns,
  parseNetworkEvents,
} from "./analyzeOfficeBatching";
import { buildBatchingPrompt, stageExcelAgentPrompt } from "./excelAgentPrompts";
import styles from "./excelStudio.module.css";
import { selectExcelStudioThread, useExcelStudioStore } from "./useExcelStudioStore";

type NetFilter = "all" | "api" | "resources" | "failed";

const NET_FILTERS: ReadonlyArray<readonly [NetFilter, string]> = [
  ["all", msg("All")],
  ["api", msg("API")],
  ["resources", msg("Resources")],
  ["failed", msg("Failed")],
];

const formatMs = (value: number) =>
  value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;

const formatBytes = (value: number) =>
  value >= 1_048_576
    ? `${(value / 1_048_576).toFixed(1)} MB`
    : value >= 1024
      ? `${Math.round(value / 1024)} KB`
      : `${value} B`;

export function ExcelTelemetryPanel({
  threadRef,
  composerDraftTarget,
  onOpenDoctor,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget?: ComposerThreadTarget | undefined;
  readonly visible?: boolean;
  readonly onOpenDoctor: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const composerRef = useComposerHandleContext();
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const probe = useAtomCommand(excelEnvironment.probe, { reportFailure: false });
  const studio = useExcelStudioStore((state) => selectExcelStudioThread(state, threadRef));

  const [runSort, setRunSort] = useState<"newest" | "slowest">("newest");
  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<string>>(() => new Set());
  const [netFilter, setNetFilter] = useState<NetFilter>("all");
  const [netSearch, setNetSearch] = useState("");
  const [diagnosing, setDiagnosing] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const draftTarget = composerDraftTarget ?? threadRef;

  const diagnostics = analyzeOfficeDiagnostics(studio.events, studio.diagnostics, resolve);

  const correlatedGroups = correlateOfficeRuns(studio.events);
  const runGroups =
    runSort === "slowest"
      ? [...correlatedGroups].sort((a, b) => b.durationMs - a.durationMs)
      : correlatedGroups;

  const maxRunMs = Math.max(1, ...runGroups.map((group) => group.durationMs));

  const networkAll = parseNetworkEvents(studio.events);
  const netQuery = netSearch.trim().toLowerCase();
  const networkFiltered = networkAll.filter((entry) => {
    if (netFilter === "api" && entry.kind === "resource") return false;
    if (netFilter === "resources" && entry.kind !== "resource") return false;
    if (netFilter === "failed" && entry.ok) return false;
    if (
      netQuery &&
      !`${entry.method} ${entry.url} ${entry.status ?? ""}`.toLowerCase().includes(netQuery)
    ) {
      return false;
    }
    return true;
  });

  const maxNetMs = Math.max(1, ...networkFiltered.map((entry) => entry.durationMs));

  async function runDiagnose() {
    if (!canOperate) return;
    setDiagnosing(true);
    setError("");
    setNotice("");
    const result = await probe({
      environmentId: threadRef.environmentId,
      input: { action: "diagnose", threadId: threadRef.threadId },
    });
    setDiagnosing(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(
        typeof cause === "object" && cause !== null && "message" in cause
          ? String(cause.message)
          : gt`Couldn't run diagnostics.`,
      );
      return;
    }
    const store = useExcelStudioStore.getState();
    store.setProbeStatus(threadRef, result.value.status, result.value.diagnostics ?? null);
    setNotice(gt`Updated Office.js batching diagnostics.`);
  }

  function toggleRun(id: string) {
    setExpandedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div
      className={styles.studioPane}
      role="tabpanel"
      aria-label={gt`Office.js and network telemetry`}
    >
      <div className={styles.studioScroll}>
        {error ? (
          <p role="alert" className={styles.errorBox}>
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" aria-live="polite" className={styles.notice}>
            {notice}
          </p>
        ) : null}

        <section className={styles.healthCard} aria-label={gt`Office.js batching health`}>
          <div className={styles.gradeBadge} data-grade={diagnostics.grade ?? undefined}>
            {diagnostics.grade ?? "-"}
          </div>
          <div className={styles.healthMetrics}>
            <strong>
              <T>Office.js Batching Health</T>
              {diagnostics.score !== null ? ` · ${diagnostics.score}/100` : ""}
            </strong>
            <div className={styles.healthStatRow}>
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
              {diagnostics.actionsPerSync !== null ? (
                <span>
                  <T>
                    <Var>{diagnostics.actionsPerSync}</Var> actions/sync
                  </T>
                </span>
              ) : null}
              {diagnostics.estimatedSavingsMs > 0 ? (
                <span>
                  <T>
                    ~<Var>{formatMs(diagnostics.estimatedSavingsMs)}</Var> savable
                  </T>
                </span>
              ) : null}
            </div>
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={diagnosing || !canOperate}
            onClick={() => void runDiagnose()}
          >
            <RefreshCwIcon /> {diagnosing ? <T>Checking...</T> : <T>Diagnose</T>}
          </Button>
        </section>

        {diagnostics.findings.length > 0 ? (
          <section style={{ display: "grid", gap: 8 }}>
            <h3 className={styles.sectionHeader}>
              <AlertTriangleIcon size={12} aria-hidden /> <T>Anti-pattern callouts</T>
              <span className={styles.countPill}>{diagnostics.findings.length}</span>
            </h3>
            {diagnostics.findings.map((finding) => (
              <article
                key={`${finding.rule}-${finding.firstSequence}-${finding.lastSequence}-${finding.site ?? ""}`}
                className={styles.findingCard}
                data-severity={finding.severity}
              >
                <div className={styles.findingTop}>
                  <div>
                    <strong>{finding.title}</strong>
                    <div className={styles.healthStatRow} style={{ marginTop: 2 }}>
                      <span
                        className={styles.badge}
                        data-tone={
                          finding.severity === "error"
                            ? "error"
                            : finding.severity === "warning"
                              ? "warn"
                              : "info"
                        }
                      >
                        {finding.severity === "error"
                          ? gt`Error`
                          : finding.severity === "warning"
                            ? gt`Warning`
                            : gt`Info`}
                      </span>
                      <span>{finding.count}×</span>
                      <span>{formatMs(finding.totalMs)}</span>
                      {finding.site ? <code dir="ltr">{finding.site}</code> : null}
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      stageExcelAgentPrompt(draftTarget, buildBatchingPrompt(finding));
                      composerRef?.current?.focusAtEnd();
                      setNotice(gt`Staged optimization prompt for ${{ rule: finding.rule }}.`);
                    }}
                  >
                    <MessageSquarePlusIcon /> <T>Ask agent to optimize</T>
                  </Button>
                </div>
                <p className={styles.findingBody}>{finding.detail}</p>
                {finding.hint ? (
                  <p className={styles.findingBody}>
                    <strong>
                      <T>Tip:</T>
                    </strong>{" "}
                    {finding.hint}
                  </p>
                ) : null}
              </article>
            ))}
          </section>
        ) : null}

        <section style={{ display: "grid", gap: 8 }}>
          <h3 className={styles.sectionHeader}>
            <LayersIcon size={12} aria-hidden /> <T>Excel.run &amp; context.sync waterfall</T>
            <span className={styles.countPill}>{runGroups.length}</span>
            <span className={styles.sectionHeaderRight}>
              <div className={styles.segmented} role="group" aria-label={gt`Sort Office runs`}>
                <button
                  type="button"
                  aria-pressed={runSort === "newest"}
                  onClick={() => setRunSort("newest")}
                >
                  <T>Newest</T>
                </button>
                <button
                  type="button"
                  aria-pressed={runSort === "slowest"}
                  onClick={() => setRunSort("slowest")}
                >
                  <T>Slowest</T>
                </button>
              </div>
            </span>
          </h3>

          {runGroups.length === 0 ? (
            <div className={styles.emptyCard}>
              <h3>
                <T>No Office.js batches captured yet</T>
              </h3>
              <p>
                <T>
                  Arm the probe and interact with your Excel add-in to inspect every{" "}
                  <code>Excel.run</code> and <code>context.sync</code> round trip.
                </T>
              </p>
              <Button size="xs" variant="outline" onClick={onOpenDoctor}>
                <StethoscopeIcon /> <T>Setup Doctor</T>
              </Button>
            </div>
          ) : (
            <div className={styles.waterfallList}>
              {runGroups.slice(0, 60).map((group) => {
                const isOpen = expandedRuns.has(group.id);
                const widthPct = Math.max(4, Math.min(100, (group.durationMs / maxRunMs) * 100));
                return (
                  <div key={group.id} className={styles.waterfallItem}>
                    <button
                      type="button"
                      className={styles.waterfallRow}
                      aria-expanded={isOpen}
                      onClick={() => toggleRun(group.id)}
                    >
                      {isOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                      <div style={{ minWidth: 0, display: "grid", gap: 3 }}>
                        <div className={styles.inlineActions}>
                          <strong>
                            <code>{group.runSequence ? "Excel.run" : "context.sync"}</code>
                          </strong>
                          <span className={styles.badge} data-tone={group.ok ? undefined : "error"}>
                            <T>
                              <Var>{group.syncs.length}</Var> sync(s)
                            </T>
                          </span>
                          {group.actionCount > 0 ? (
                            <span className={styles.badge}>
                              <T>
                                <Var>{group.actionCount}</Var> actions
                              </T>
                            </span>
                          ) : null}
                          {group.site ? (
                            <span className={styles.logSite} dir="ltr">
                              {group.site}
                            </span>
                          ) : null}
                        </div>
                        <div className={styles.waterfallBarTrack}>
                          <div
                            className={styles.waterfallBarFill}
                            data-tone={group.ok ? undefined : "error"}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                      </div>
                      <span className={styles.tabular}>{formatMs(group.durationMs)}</span>
                    </button>
                    {isOpen ? (
                      <div className={styles.waterfallSub}>
                        {group.syncs.length === 0 ? (
                          <span className={styles.notice}>
                            <T>No context.sync() calls recorded inside this batch.</T>
                          </span>
                        ) : (
                          group.syncs.map((sync) => {
                            const syncPct = Math.max(
                              4,
                              Math.min(
                                100,
                                (sync.durationMs / Math.max(1, group.durationMs)) * 100,
                              ),
                            );
                            return (
                              <div key={sync.sequence} className={styles.syncRow}>
                                <div className={styles.syncRowTop}>
                                  <span>
                                    <strong>context.sync</strong>
                                    {sync.site ? ` · ${sync.site}` : ""}
                                  </span>
                                  <span className={styles.tabular}>
                                    {formatMs(sync.durationMs)}
                                  </span>
                                </div>
                                <div className={styles.waterfallBarTrack}>
                                  <div
                                    className={styles.waterfallBarFill}
                                    data-tone={sync.ok ? "success" : "error"}
                                    style={{ width: `${syncPct}%` }}
                                  />
                                </div>
                                {sync.actions ? (
                                  <div className={styles.healthStatRow}>
                                    <span>
                                      <T>
                                        <Var>{sync.actions.total}</Var> queued
                                      </T>
                                    </span>
                                    <span>
                                      <T>
                                        <Var>{sync.actions.reads}</Var> reads
                                      </T>
                                    </span>
                                    <span>
                                      <T>
                                        <Var>{sync.actions.writes}</Var> writes
                                      </T>
                                    </span>
                                    <span>
                                      <T>
                                        <Var>{sync.actions.methods}</Var> calls
                                      </T>
                                    </span>
                                    {sync.actions.loadAll > 0 ? (
                                      <span className={styles.badge} data-tone="warn">
                                        {sync.actions.loadAll} load(*)
                                      </span>
                                    ) : null}
                                    {sync.actions.top.length > 0 ? (
                                      <span>
                                        <T>
                                          Top:{" "}
                                          <Var>
                                            {sync.actions.top
                                              .slice(0, 3)
                                              .map((t) => `${t.name}(${t.count})`)
                                              .join(", ")}
                                          </Var>
                                        </T>
                                      </span>
                                    ) : null}
                                  </div>
                                ) : null}
                                {sync.debug ? (
                                  <div className={styles.errorBox}>
                                    {sync.debug.code}: {sync.debug.message}
                                    {sync.debug.statement ? ` (${sync.debug.statement})` : ""}
                                  </div>
                                ) : null}
                              </div>
                            );
                          })
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
              {runGroups.length > 60 ? (
                <p className={styles.notice}>
                  <T>
                    Showing 60 of <Var>{runGroups.length}</Var> Office.js batches.
                  </T>
                </p>
              ) : null}
            </div>
          )}
        </section>

        <section style={{ display: "grid", gap: 8 }}>
          <h3 className={styles.sectionHeader}>
            <GlobeIcon size={12} aria-hidden /> <T>Network Waterfall</T>
            <span className={styles.countPill}>{networkFiltered.length}</span>
          </h3>

          <div className={styles.inlineActions}>
            <div className={styles.segmented} role="group" aria-label={gt`Network filter`}>
              {NET_FILTERS.map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={netFilter === key}
                  onClick={() => setNetFilter(key)}
                >
                  {resolve(label)}
                </button>
              ))}
            </div>
            <div className="min-w-[140px] flex-1">
              <Input
                size="compact"
                aria-label={gt`Filter network requests`}
                placeholder={gt`Filter URL or status...`}
                value={netSearch}
                onChange={(event) => setNetSearch(event.target.value)}
              />
            </div>
          </div>

          <div className={styles.phaseLegend} aria-hidden>
            <span>
              <i className={`${styles.phaseDot} ${styles.phaseDns}`} /> DNS
            </span>
            <span>
              <i className={`${styles.phaseDot} ${styles.phaseConnect}`} /> <T>Connect</T>
            </span>
            <span>
              <i className={`${styles.phaseDot} ${styles.phaseTls}`} /> TLS
            </span>
            <span>
              <i className={`${styles.phaseDot} ${styles.phaseTtfb}`} /> TTFB
            </span>
            <span>
              <i className={`${styles.phaseDot} ${styles.phaseDownload}`} /> <T>Download</T>
            </span>
          </div>

          {networkFiltered.length === 0 ? (
            <p className={styles.notice}>
              <ActivityIcon
                size={12}
                aria-hidden
                style={{ display: "inline", verticalAlign: "-2px", marginRight: 4 }}
              />
              <T>No matching network requests captured yet.</T>
            </p>
          ) : (
            <div className={styles.waterfallList}>
              {networkFiltered.slice(0, 80).map((req) => {
                const phaseSum =
                  req.phases.dns +
                  req.phases.connect +
                  req.phases.tls +
                  req.phases.ttfb +
                  req.phases.download;
                const scaleBase = Math.max(maxNetMs, phaseSum, 1);
                const pct = (val: number) => `${Math.max(0, (val / scaleBase) * 100)}%`;
                const statusTone =
                  !req.ok || (req.status !== undefined && req.status >= 400)
                    ? "error"
                    : req.status !== undefined && req.status >= 300
                      ? "info"
                      : "ok";
                return (
                  <div key={req.sequence} className={styles.syncRow}>
                    <div className={styles.syncRowTop}>
                      <div className={styles.inlineActions} style={{ minWidth: 0, flex: 1 }}>
                        <span className={styles.badge} data-tone={statusTone}>
                          {req.status ?? (req.ok ? gt`OK` : gt`Error`)}
                        </span>
                        <code dir="ltr" style={{ fontSize: 10.5 }}>
                          {req.method}
                        </code>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                dir="ltr"
                                style={{
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              />
                            }
                          >
                            {req.path}
                          </TooltipTrigger>
                          <TooltipPopup>{req.url}</TooltipPopup>
                        </Tooltip>
                        {req.cached ? (
                          <span className={styles.badge}>
                            <T>cache</T>
                          </span>
                        ) : null}
                      </div>
                      <span className={styles.tabular} style={{ flex: "none" }}>
                        {req.bytes > 0 ? `${formatBytes(req.bytes)} · ` : ""}
                        {formatMs(req.durationMs)}
                      </span>
                    </div>
                    <div className={styles.waterfallBarTrack}>
                      {req.phases.dns > 0 ? (
                        <div className={styles.phaseDns} style={{ width: pct(req.phases.dns) }} />
                      ) : null}
                      {req.phases.connect > 0 ? (
                        <div
                          className={styles.phaseConnect}
                          style={{ width: pct(req.phases.connect) }}
                        />
                      ) : null}
                      {req.phases.tls > 0 ? (
                        <div className={styles.phaseTls} style={{ width: pct(req.phases.tls) }} />
                      ) : null}
                      {req.phases.ttfb > 0 ? (
                        <div className={styles.phaseTtfb} style={{ width: pct(req.phases.ttfb) }} />
                      ) : null}
                      {req.phases.download > 0 ? (
                        <div
                          className={styles.phaseDownload}
                          style={{ width: pct(req.phases.download) }}
                        />
                      ) : null}
                    </div>
                  </div>
                );
              })}
              {networkFiltered.length > 80 ? (
                <p className={styles.notice}>
                  <T>
                    Showing 80 of <Var>{networkFiltered.length}</Var> matching network requests.
                  </T>
                </p>
              ) : null}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
