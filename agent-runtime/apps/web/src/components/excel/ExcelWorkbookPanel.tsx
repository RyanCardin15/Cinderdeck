import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DomSummaryData } from "@t3tools/contracts/excel";
import { type M, mSource, msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  Code2Icon,
  EyeOffIcon,
  FileSpreadsheetIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SearchIcon,
  StethoscopeIcon,
  TableIcon,
  TagIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useEffectEvent, useState } from "react";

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
import { excelEnvironment, useExcelCanOperate } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { ExcelRangeGrid } from "./ExcelRangeGrid";
import styles from "./excelStudio.module.css";
import { selectExcelStudioThread, useExcelStudioStore } from "./useExcelStudioStore";

const SHEET_PREFIX = String.raw`(?:'(?:[^'\\/?*\[\]:]|'')+'|[A-Za-z0-9_.\u00C0-\u024F]+)`;
const CELL_REF = String.raw`\$?[A-Za-z]{1,3}\$?[0-9]{1,7}`;
const COLUMN_REF = String.raw`\$?[A-Za-z]{1,3}`;
const ROW_REF = String.raw`\$?[0-9]{1,7}`;
export const A1_REFERENCE_RE = new RegExp(
  `^(?:${SHEET_PREFIX}!)?(?:${CELL_REF}(?::${CELL_REF})?|${COLUMN_REF}:${COLUMN_REF}|${ROW_REF}:${ROW_REF})$`,
  "u",
);

const failureText = (value: unknown, m: M = mSource) =>
  typeof value === "object" && value !== null && "message" in value
    ? String(value.message)
    : m(msg("Couldn't reach the Excel add-in workbook bridge."));

export function ExcelWorkbookPanel({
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
  const m = useMessages();
  const workbook = useAtomCommand(excelEnvironment.workbook, { reportFailure: false });
  const probe = useAtomCommand(excelEnvironment.probe, { reportFailure: false });
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const studio = useExcelStudioStore((state) => selectExcelStudioThread(state, threadRef));

  const [loading, setLoading] = useState(false);
  const [rangeLoading, setRangeLoading] = useState(false);
  const [domData, setDomData] = useState<DomSummaryData | null>(null);
  const [domOpen, setDomOpen] = useState(false);
  const [tablesOpen, setTablesOpen] = useState(true);
  const [namesOpen, setNamesOpen] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [addressInput, setAddressInput] = useState(studio.rangeAddress || "");
  const [sheetInput, setSheetInput] = useState(studio.rangeSheetName || "");

  const snapshot = studio.workbookSnapshot;
  const clients = studio.workbookClients;
  const selectedClientId = studio.selectedClientId;

  function syncInputsForSnapshot(
    nextSnapshot: NonNullable<typeof snapshot>,
    prevWorkbookName: string | undefined,
  ) {
    const workbookChanged =
      prevWorkbookName !== undefined && prevWorkbookName !== nextSnapshot.workbookName;
    const sheetStillValid =
      Boolean(sheetInput) && nextSnapshot.sheets.some((sheet) => sheet.name === sheetInput);
    if (workbookChanged || !sheetStillValid) {
      setSheetInput(nextSnapshot.activeSheet);
    }
    if (workbookChanged || !addressInput) {
      setAddressInput(nextSnapshot.selection?.address ?? "");
    }
  }

  async function loadSnapshot(clientIdOverride?: string | null) {
    setLoading(true);
    setError("");
    const clientId =
      (clientIdOverride === undefined ? selectedClientId : clientIdOverride) ?? undefined;
    const prevWorkbookName = snapshot?.workbookName;
    const result = await workbook({
      environmentId: threadRef.environmentId,
      input: {
        action: "snapshot",
        ...(clientId ? { clientId } : {}),
        previewRows: 25,
        previewColumns: 12,
        threadId: threadRef.threadId,
      },
    });
    setLoading(false);
    if (result._tag === "Failure") {
      setError(failureText(squashAtomCommandFailure(result), m));
      return;
    }
    const store = useExcelStudioStore.getState();
    store.setWorkbookClients(threadRef, result.value.clients);
    if (!result.value.ok || !result.value.snapshot) {
      setError(
        result.value.error?.message ??
          gt`No Excel add-in probe client is connected yet. Connect the probe or reload your taskpane.`,
      );
      return;
    }
    store.setWorkbookSnapshot(threadRef, result.value.snapshot, result.value.clients);
    syncInputsForSnapshot(result.value.snapshot, prevWorkbookName);
  }

  const fetchInitialSnapshot = useEffectEvent((clientId: string | null, signal: AbortSignal) =>
    workbook(
      {
        environmentId: threadRef.environmentId,
        input: {
          action: "snapshot",
          ...(clientId ? { clientId } : {}),
          previewRows: 25,
          previewColumns: 12,
          threadId: threadRef.threadId,
        },
      },
      { signal },
    ),
  );

  const reportInitialFailure = useEffectEvent((cause: unknown) => {
    setError(failureText(cause, m));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the initial live workbook snapshot over RPC when the Workbook tab first becomes visible
  useEffect(() => {
    if (!visible || snapshot) return;
    const controller = new AbortController();
    void fetchInitialSnapshot(selectedClientId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result._tag === "Failure") {
        reportInitialFailure(squashAtomCommandFailure(result));
        return;
      }
      const store = useExcelStudioStore.getState();
      store.setWorkbookClients(threadRef, result.value.clients);
      if (!result.value.ok || !result.value.snapshot) {
        if (result.value.clients.length > 0 && result.value.error?.message) {
          setError(result.value.error.message);
        }
        return;
      }
      store.setWorkbookSnapshot(threadRef, result.value.snapshot, result.value.clients);
      setSheetInput((prev) => prev || result.value.snapshot!.activeSheet);
      setAddressInput((prev) => prev || result.value.snapshot!.selection?.address || "");
    });
    return () => {
      controller.abort();
    };
  }, [visible, snapshot, selectedClientId, threadRef]);

  async function readRange(opts: {
    readonly address?: string | undefined;
    readonly name?: string | undefined;
    readonly sheetName?: string | undefined;
  }) {
    setRangeLoading(true);
    setError("");
    setNotice("");
    const result = await workbook({
      environmentId: threadRef.environmentId,
      input: {
        action: "readRange",
        ...(selectedClientId ? { clientId: selectedClientId } : {}),
        ...(opts.address ? { address: opts.address } : {}),
        ...(opts.name ? { name: opts.name } : {}),
        ...(opts.sheetName ? { sheetName: opts.sheetName } : {}),
        include: ["values", "formulas", "text", "valueTypes"],
        previewRows: 40,
        previewColumns: 16,
        threadId: threadRef.threadId,
      },
    });
    setRangeLoading(false);
    if (result._tag === "Failure") {
      setError(failureText(squashAtomCommandFailure(result), m));
      return;
    }
    if (!result.value.ok || !result.value.range) {
      setError(result.value.error?.message ?? gt`Couldn't read that range.`);
      return;
    }
    const store = useExcelStudioStore.getState();
    store.setRangeResult(threadRef, result.value.range);
    store.setRangeQuery(
      threadRef,
      opts.address ?? opts.name ?? result.value.range.address,
      opts.sheetName ?? result.value.range.sheetName ?? "",
    );
    setAddressInput(opts.address ?? opts.name ?? result.value.range.address);
  }

  async function inspectDom() {
    if (domOpen && domData) {
      setDomOpen(false);
      return;
    }
    setDomOpen(true);
    setError("");
    const result = await workbook({
      environmentId: threadRef.environmentId,
      input: {
        action: "domSummary",
        ...(selectedClientId ? { clientId: selectedClientId } : {}),
        threadId: threadRef.threadId,
      },
    });
    if (result._tag === "Failure") {
      setError(failureText(squashAtomCommandFailure(result), m));
      return;
    }
    if (result.value.ok && result.value.dom) {
      setDomData(result.value.dom);
    } else {
      setError(result.value.error?.message ?? gt`Couldn't read taskpane DOM summary.`);
    }
  }

  async function reloadTaskpane() {
    if (!canOperate) return;
    setError("");
    setNotice("");
    const result = await workbook({
      environmentId: threadRef.environmentId,
      input: {
        action: "reload",
        force: true,
        ...(selectedClientId ? { clientId: selectedClientId } : {}),
        threadId: threadRef.threadId,
      },
    });
    if (result._tag === "Failure") {
      setError(failureText(squashAtomCommandFailure(result), m));
    } else if (!result.value.ok) {
      setError(result.value.error?.message ?? gt`Reload failed.`);
    } else {
      setNotice(gt`Taskpane reload triggered. Refresh workbook once the add-in finishes loading.`);
    }
  }

  async function connectProbeQuick() {
    if (!canOperate) return;
    setLoading(true);
    setError("");
    const result = await probe({
      environmentId: threadRef.environmentId,
      input: { action: "arm", waitForClientMs: 5000, threadId: threadRef.threadId },
    });
    if (result._tag === "Failure") {
      setLoading(false);
      setError(failureText(squashAtomCommandFailure(result), m));
      return;
    }
    useExcelStudioStore.getState().setProbeStatus(threadRef, result.value.status);
    if (result.value.status.clients.some((c) => c.connected)) {
      await loadSnapshot();
      return;
    }
    setLoading(false);
    setNotice(gt`Probe armed, waiting for the Excel taskpane to report in.`);
  }

  function handleRangeSubmit(event: FormEvent) {
    event.preventDefault();
    const raw = addressInput.trim();
    if (!raw) return;
    const looksLikeA1 = A1_REFERENCE_RE.test(raw);
    if (looksLikeA1) {
      void readRange({
        address: raw,
        sheetName: raw.includes("!") ? undefined : sheetInput || undefined,
      });
    } else {
      void readRange({ name: raw });
    }
  }

  const displayedRange = studio.rangeResult ?? snapshot?.selection ?? null;

  return (
    <div className={styles.studioPane} role="tabpanel" aria-label={gt`Workbook explorer`}>
      <div className={styles.workbookHeader}>
        <div className={styles.workbookTitle}>
          <strong dir="auto">
            <FileSpreadsheetIcon
              size={13}
              aria-hidden
              style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }}
            />
            {snapshot?.workbookName || <T>Live Workbook</T>}
          </strong>
          <div className={styles.workbookMeta}>
            {snapshot ? (
              <>
                <span>
                  {snapshot.host} · {snapshot.platform}
                </span>
                {snapshot.excelApiVersion ? (
                  <span>
                    <T>
                      API <Var>{snapshot.excelApiVersion}</Var>
                    </T>
                  </span>
                ) : null}
                {snapshot.calculationMode ? (
                  <span>
                    <T>
                      Calc: <Var>{snapshot.calculationMode}</Var>
                    </T>
                  </span>
                ) : null}
              </>
            ) : (
              <span>
                <T>Inspect sheets, ranges, formulas, tables, and named items live.</T>
              </span>
            )}
          </div>
        </div>
        {clients.length > 1 ? (
          <div className="min-w-32">
            <Select
              value={selectedClientId ?? ""}
              onValueChange={(value) => {
                const next = value || null;
                setDomData(null);
                setDomOpen(false);
                useExcelStudioStore.getState().setSelectedClientId(threadRef, next);
                void loadSnapshot(next);
              }}
            >
              <SelectTrigger size="xs" aria-label={gt`Add-in client`}>
                <SelectValue>
                  {selectedClientId
                    ? clients.find((c) => c.id === selectedClientId)?.title ||
                      clients.find((c) => c.id === selectedClientId)?.page ||
                      gt`Auto client`
                    : gt`Auto client`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="">{gt`Auto client`}</SelectItem>
                {clients.map((client) => (
                  <SelectItem key={client.id} value={client.id}>
                    {client.title || client.page}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}
        <Button size="xs" variant="outline" disabled={loading} onClick={() => void loadSnapshot()}>
          <RefreshCwIcon /> {loading ? <T>Loading...</T> : <T>Refresh</T>}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          aria-label={gt`Inspect taskpane DOM`}
          onClick={() => void inspectDom()}
        >
          <Code2Icon /> DOM
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={!canOperate}
          aria-label={gt`Reload taskpane`}
          onClick={() => void reloadTaskpane()}
        >
          <RotateCwIcon />
        </Button>
      </div>

      {snapshot?.sheets.length ? (
        <div
          className={styles.sheetTabs}
          role="tablist"
          aria-label={gt`Workbook sheets`}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
            const current = Array.from(buttons).findIndex((btn) => btn === event.target);
            if (current < 0) return;
            const next =
              event.key === "ArrowRight"
                ? (current + 1) % snapshot.sheets.length
                : event.key === "ArrowLeft"
                  ? (current + snapshot.sheets.length - 1) % snapshot.sheets.length
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? snapshot.sheets.length - 1
                      : -1;
            if (next < 0) return;
            event.preventDefault();
            const targetSheet = snapshot.sheets[next];
            if (targetSheet) {
              setSheetInput(targetSheet.name);
              const targetAddr = targetSheet.usedRangeAddress || "A1:J30";
              setAddressInput(targetAddr);
              void readRange({ address: targetAddr, sheetName: targetSheet.name });
            }
            buttons[next]?.focus();
          }}
        >
          {snapshot.sheets.map((sheet) => {
            const isActive = sheet.name === (sheetInput || snapshot.activeSheet);
            return (
              <button
                key={sheet.id ?? sheet.name}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                data-active={isActive}
                className={styles.sheetTab}
                dir="auto"
                onClick={() => {
                  setSheetInput(sheet.name);
                  const targetAddr = sheet.usedRangeAddress || "A1:J30";
                  setAddressInput(targetAddr);
                  void readRange({ address: targetAddr, sheetName: sheet.name });
                }}
              >
                {sheet.visibility !== "Visible" ? <EyeOffIcon size={11} aria-hidden /> : null}
                <span>{sheet.name}</span>
                {sheet.rowCount !== undefined && sheet.columnCount !== undefined ? (
                  <span className={styles.countPill}>
                    {sheet.rowCount}×{sheet.columnCount}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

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

        {!snapshot ? (
          <div className={styles.emptyCard}>
            <h3>
              <T>Connect the add-in probe to inspect this workbook</T>
            </h3>
            <p>
              <T>
                Workbook Explorer reads sheets, active selection, A1 ranges, formulas, tables, and
                named items directly from your running Excel add-in over Cinderdeck's loopback
                probe.
              </T>
            </p>
            <div className={styles.inlineActions}>
              <Button
                size="sm"
                disabled={loading || !canOperate}
                onClick={() => void connectProbeQuick()}
              >
                <T>Connect probe</T>
              </Button>
              <Button size="sm" variant="outline" onClick={onOpenDoctor}>
                <StethoscopeIcon /> <T>Setup Doctor</T>
              </Button>
            </div>
          </div>
        ) : (
          <>
            {domOpen && domData ? (
              <div className={styles.card}>
                <h3 className={styles.sectionHeader}>
                  <Code2Icon size={12} aria-hidden /> <T>Taskpane DOM</T>
                  <span className={styles.countPill}>
                    <T>
                      <Var>{domData.elementCount}</Var> elements
                    </T>
                  </span>
                  <span className={styles.sectionHeaderRight}>
                    {domData.viewport
                      ? `${domData.viewport.width}×${domData.viewport.height}`
                      : null}
                  </span>
                </h3>
                <p className={styles.notice} dir="ltr">
                  <strong>{domData.title}</strong> · {domData.url}
                </p>
                <div className={styles.entityList}>
                  {domData.elements.slice(0, 15).map((el) => (
                    <div
                      key={`${el.tag}-${el.id ?? ""}-${el.role ?? ""}-${el.rect?.x ?? 0}-${el.rect?.y ?? 0}-${el.text ?? ""}`}
                      className={styles.syncRow}
                    >
                      <span className={styles.tabular}>
                        <code>
                          &lt;{el.tag}
                          {el.id ? `#${el.id}` : ""}&gt;
                        </code>
                        {el.role ? ` [${el.role}]` : ""}{" "}
                        {el.text ? `"${el.text.slice(0, 60)}"` : ""}
                      </span>
                    </div>
                  ))}
                  {domData.elements.length > 15 ? (
                    <p className={styles.notice}>
                      <T>
                        Showing first 15 of <Var>{domData.elements.length}</Var> captured elements.
                      </T>
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}

            <form className={styles.rangeBar} onSubmit={handleRangeSubmit}>
              {snapshot.sheets.length > 0 ? (
                <div className="min-w-28">
                  <Select
                    value={sheetInput || snapshot.activeSheet}
                    onValueChange={(value) => {
                      if (value) setSheetInput(value);
                    }}
                  >
                    <SelectTrigger size="compact" aria-label={gt`Target sheet`}>
                      <SelectValue>{sheetInput || snapshot.activeSheet}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {snapshot.sheets.map((sheet) => (
                        <SelectItem key={sheet.id ?? sheet.name} value={sheet.name}>
                          {sheet.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
              <div className="min-w-32 flex-1">
                <Input
                  size="compact"
                  dir="ltr"
                  aria-label={gt`Range address or named item`}
                  placeholder={gt`A1:H25 or NamedRange`}
                  value={addressInput}
                  onChange={(event) => setAddressInput(event.target.value)}
                />
              </div>
              <Button size="xs" type="submit" disabled={rangeLoading || !addressInput.trim()}>
                <SearchIcon /> {rangeLoading ? <T>Reading...</T> : <T>Read</T>}
              </Button>
              {snapshot.selection ? (
                <Button
                  size="xs"
                  variant="outline"
                  type="button"
                  onClick={() => {
                    setAddressInput(snapshot.selection!.address);
                    void readRange({
                      address: snapshot.selection!.address,
                      sheetName: snapshot.selection!.sheetName,
                    });
                  }}
                >
                  <T>
                    Selection (<Var>{snapshot.selection.address}</Var>)
                  </T>
                </Button>
              ) : null}
            </form>

            {displayedRange ? (
              <ExcelRangeGrid
                threadRef={threadRef}
                composerDraftTarget={composerDraftTarget}
                range={displayedRange}
                onNotice={(message) => setNotice(message)}
              />
            ) : (
              <p className={styles.notice}>
                <T>
                  Click a sheet tab or enter an A1 address (e.g. <code>A1:F20</code>) above to read
                  live values and formulas.
                </T>
              </p>
            )}

            <section className={styles.card}>
              <h3 className={styles.sectionHeader}>
                <button
                  type="button"
                  className={styles.jsonToggle}
                  aria-expanded={tablesOpen}
                  onClick={() => setTablesOpen((v) => !v)}
                >
                  {tablesOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                  <TableIcon size={12} aria-hidden /> <T>Tables</T>
                  <span className={styles.countPill}>{snapshot.tables.length}</span>
                </button>
              </h3>
              {tablesOpen ? (
                snapshot.tables.length ? (
                  <div className={styles.entityList}>
                    {snapshot.tables.map((table) => (
                      <button
                        key={table.id ?? table.name}
                        type="button"
                        className={styles.entityItem}
                        onClick={() => {
                          if (table.address) {
                            void readRange({ address: table.address, sheetName: table.sheetName });
                          } else {
                            void readRange({ name: table.name });
                          }
                        }}
                      >
                        <div className={styles.entityItemMain}>
                          <strong>{table.name}</strong>
                          <span>
                            {[table.sheetName, table.address].filter(Boolean).join(" · ") || (
                              <T>Click to read</T>
                            )}
                          </span>
                        </div>
                        {table.rowCount !== undefined ? (
                          <span className={styles.badge}>
                            <T>
                              <Var>{table.rowCount}</Var> rows
                            </T>
                          </span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className={styles.notice}>
                    <T>No Excel tables in this workbook.</T>
                  </p>
                )
              ) : null}
            </section>

            <section className={styles.card}>
              <h3 className={styles.sectionHeader}>
                <button
                  type="button"
                  className={styles.jsonToggle}
                  aria-expanded={namesOpen}
                  onClick={() => setNamesOpen((v) => !v)}
                >
                  {namesOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                  <TagIcon size={12} aria-hidden /> <T>Named Ranges</T>
                  <span className={styles.countPill}>{snapshot.namedItems.length}</span>
                </button>
              </h3>
              {namesOpen ? (
                snapshot.namedItems.length ? (
                  <div className={styles.entityList}>
                    {snapshot.namedItems.map((item) => (
                      <button
                        key={`${item.scope ?? "workbook"}:${item.sheetName ?? ""}:${item.name}`}
                        type="button"
                        className={styles.entityItem}
                        onClick={() =>
                          void readRange({
                            name: item.name,
                            sheetName: item.scope === "Worksheet" ? item.sheetName : undefined,
                          })
                        }
                      >
                        <div className={styles.entityItemMain}>
                          <strong>{item.name}</strong>
                          <span>
                            {item.formula || item.value || item.type || <T>Named item</T>}
                          </span>
                        </div>
                        {item.scope ? <span className={styles.badge}>{item.scope}</span> : null}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className={styles.notice}>
                    <T>No named ranges defined.</T>
                  </p>
                )
              ) : null}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
