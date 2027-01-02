import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveExternalAppProfiles, type ExcelLiveBook } from "@t3tools/contracts/excel";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangle,
  AppWindow,
  ExternalLink,
  FileSpreadsheet,
  History,
  MoreHorizontal,
  PauseCircle,
  Plug,
  Puzzle,
  RefreshCw,
  ShieldAlert,
  Stethoscope,
  Table2,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import type { DraftId } from "~/composerDraftStore";
import { useClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import {
  excelEnvironment,
  useExcelCanOperate,
  useExcelLiveStream,
  useIsLocalExcelEnvironment,
} from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { ExcelAddinView } from "./ExcelAddinView";
import { ExcelChangesView } from "./ExcelChangesView";
import { ExcelDoctorSheet } from "./ExcelDoctorSheet";
import { EXCEL_BUNDLE_ID, type ExcelPanelTab, MAC_LOCAL_ENDPOINT } from "./excelHelpers";
import { ExcelIssuesView } from "./ExcelIssuesView";
import { resolveLiveBook } from "./excelLiveLogic";
import { ExcelScreenView } from "./ExcelScreenView";
import { selectThreadExcelUiState, useExcelSessionStore } from "./excelSessionStore";
import { type ExcelSheetJumpTarget, ExcelSheetView } from "./ExcelSheetView";
import { selectExcelStudioThread, useExcelStudioStore } from "./useExcelStudioStore";
import { useSyncExcelProbeStream } from "./useSyncExcelProbeStream";

function ExcelProbeStreamBridge({
  threadRef,
  enabled,
  countUnreadErrors,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly enabled: boolean;
  readonly countUnreadErrors: boolean;
}) {
  useSyncExcelProbeStream(threadRef, enabled, countUnreadErrors);
  return null;
}

export interface ExcelPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly workspaceRoot: string | undefined;
  readonly visible: boolean;
}

export function ExcelPanel(props: ExcelPanelProps) {
  const { threadRef, composerDraftTarget, workspaceRoot, visible } = props;
  const gt = useGT();
  const resolve = useMessages();
  const view = useOwnerWindow();
  const threadKey = scopedThreadKey(threadRef);
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const isLocalEnvironment = useIsLocalExcelEnvironment(threadRef.environmentId);
  const externalAppProfiles = useClientSettings((settings) => settings.externalAppProfiles);
  const profiles = resolveExternalAppProfiles(externalAppProfiles);
  const integrationEnabled = profiles.some((profile) => profile.enabled);

  const uiState = useExcelSessionStore((state) =>
    selectThreadExcelUiState(state.byThreadKey, threadRef),
  );
  const setActiveTab = useExcelSessionStore((state) => state.setActiveTab);
  const setAddinSubTab = useExcelSessionStore((state) => state.setAddinSubTab);
  const setSelectedBook = useExcelSessionStore((state) => state.setSelectedBook);

  const unreadErrors = useExcelStudioStore(
    (state) => selectExcelStudioThread(state, threadRef).unreadErrors,
  );
  const probeActivated = useExcelStudioStore(
    (state) => selectExcelStudioThread(state, threadRef).probeActivated,
  );
  const hasConnectedProbeClient = useExcelStudioStore((state) =>
    Boolean(
      selectExcelStudioThread(state, threadRef).status?.clients.some((client) => client.connected),
    ),
  );
  const doctor = useExcelStudioStore((state) => selectExcelStudioThread(state, threadRef).doctor);
  const doctorOpen = useExcelStudioStore(
    (state) => selectExcelStudioThread(state, threadRef).doctorOpen,
  );

  const [docVisible, setDocVisible] = useState(() => {
    const ownerDoc = view.document ?? (typeof document !== "undefined" ? document : undefined);
    return ownerDoc?.visibilityState !== "hidden";
  });
  const [actionError, setActionError] = useState<string | null>(null);
  const [allowing, setAllowing] = useState(false);
  const [launchingExcel, setLaunchingExcel] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const [issueCount, setIssueCount] = useState<number | null>(null);
  const [jumpTarget, setJumpTarget] = useState<ExcelSheetJumpTarget | null>(null);
  const [lastKnownBooks, setLastKnownBooks] = useState<ReadonlyArray<ExcelLiveBook>>([]);

  const [prevThreadKey, setPrevThreadKey] = useState(threadKey);
  if (prevThreadKey !== threadKey) {
    setPrevThreadKey(threadKey);
    setActionError(null);
    setAllowing(false);
    setLaunchingExcel(false);
    setTogglingPause(false);
    setIssueCount(null);
    setJumpTarget(null);
    setLastKnownBooks([]);
  }

  const doctorFetchedKeyRef = useRef<string | null>(null);
  const actionAbortRef = useRef<{
    readonly key: string;
    readonly controller: AbortController;
  } | null>(null);

  // Only subscribe to live Excel polling while the panel and owner document are visible.
  const liveStreamEnabled = integrationEnabled && visible && docVisible;
  const {
    status: liveStatus,
    loaded: liveLoaded,
    error: liveStreamError,
    refresh: refreshLiveStream,
  } = useExcelLiveStream(threadRef.environmentId, threadRef.threadId, liveStreamEnabled);

  const liveCmd = useAtomCommand(excelEnvironment.live, { reportFailure: false });
  const openAppCmd = useAtomCommand(excelEnvironment.open, { reportFailure: false });
  const doctorCmd = useAtomCommand(excelEnvironment.doctor, { reportFailure: false });

  // Track owner document visibility so Excel polling pauses when hidden.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to owner document visibilitychange to stop live polling while hidden
  useEffect(() => {
    const ownerDoc = view.document ?? (typeof document !== "undefined" ? document : undefined);
    if (!ownerDoc) return;
    const syncVisibility = () => {
      setDocVisible(ownerDoc.visibilityState !== "hidden");
    };
    syncVisibility();
    ownerDoc.addEventListener("visibilitychange", syncVisibility);
    return () => ownerDoc.removeEventListener("visibilitychange", syncVisibility);
  }, [view]);

  // Abort in-flight commands on unmount or thread switch.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages thread-scoped AbortController for panel commands
  useEffect(() => {
    const entry = { key: threadKey, controller: new AbortController() };
    actionAbortRef.current = entry;
    return () => {
      entry.controller.abort();
      if (actionAbortRef.current === entry) actionAbortRef.current = null;
    };
  }, [threadKey]);

  // One-shot passive manifest detection so the Add-in tab shows automatically in add-in repos.
  const invokeManifestCheck = useEffectEvent((root: string, signal: AbortSignal) =>
    doctorCmd(
      {
        environmentId: threadRef.environmentId,
        input: {
          action: "check",
          projectRoot: root,
          threadId: threadRef.threadId,
        },
      },
      { signal },
    ),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- performs one passive Doctor check per thread when workspaceRoot is present to detect Office manifests
  useEffect(() => {
    if (!integrationEnabled || !visible || !canOperate || !workspaceRoot || doctor !== null) {
      return;
    }
    if (doctorFetchedKeyRef.current === threadKey) return;
    doctorFetchedKeyRef.current = threadKey;
    const controller = new AbortController();
    void invokeManifestCheck(workspaceRoot, controller.signal).then((result) => {
      if (!controller.signal.aborted && result._tag === "Success") {
        useExcelStudioStore.getState().setDoctorResult(threadRef, result.value);
      }
    });
    return () => {
      controller.abort();
      if (!selectExcelStudioThread(useExcelStudioStore.getState(), threadRef).doctor) {
        if (doctorFetchedKeyRef.current === threadKey) doctorFetchedKeyRef.current = null;
      }
    };
  }, [integrationEnabled, visible, canOperate, workspaceRoot, doctor, threadRef, threadKey]);

  const hasManifest = (doctor?.projectManifests.length ?? 0) > 0;
  const showAddinTab = hasManifest || hasConnectedProbeClient || uiState.addinUsed;

  let activeTab: ExcelPanelTab = uiState.activeTab;
  if (activeTab === "addin" && !showAddinTab) {
    activeTab = "sheet";
  }

  const probeStreamEnabled =
    integrationEnabled &&
    visible &&
    docVisible &&
    (activeTab === "addin" || hasManifest || uiState.addinUsed || probeActivated);

  const rawBooks = liveStatus?.books ?? [];
  if (rawBooks.length > 0 && rawBooks !== lastKnownBooks) {
    setLastKnownBooks(rawBooks);
  } else if (
    liveStatus !== null &&
    liveStatus.problem === null &&
    rawBooks.length === 0 &&
    lastKnownBooks.length > 0
  ) {
    setLastKnownBooks([]);
  }
  const books = rawBooks.length > 0 ? rawBooks : liveStatus?.problem !== null ? lastKnownBooks : [];
  const activeBook = resolveLiveBook(
    books,
    uiState.selectedBook,
    liveStatus?.selection?.book ?? null,
  );
  const changes = liveStatus?.changes ?? [];
  const hasRiskyChange = changes.some(
    (entry) => entry.state === "applied" && (entry.newErrors > 0 || entry.replacedFormulas > 0),
  );

  const openDoctor = () => {
    useExcelStudioStore.getState().setDoctorOpen(threadRef, true);
  };

  const handleSelectTab = (tab: ExcelPanelTab) => {
    // Opening the sheet by its tab follows Excel again, instead of repeating the last jump.
    setJumpTarget(null);
    setActiveTab(threadRef, tab);
    if (tab === "addin") {
      useExcelStudioStore.getState().activateProbe(threadRef);
      if (uiState.addinSubTab === "console") {
        useExcelStudioStore.getState().clearUnreadErrors(threadRef);
      }
    }
  };

  const handleJumpToPlace = (book: string, sheet: string, address: string) => {
    setSelectedBook(threadRef, book);
    setActiveTab(threadRef, "sheet");
    setJumpTarget((prev) => ({
      book,
      sheet,
      address,
      seq: (prev?.seq ?? 0) + 1,
    }));
  };

  const handleAllowAutomation = async () => {
    if (!canOperate || allowing) return;
    const signal = actionAbortRef.current?.controller.signal;
    setAllowing(true);
    setActionError(null);
    const result = await liveCmd(
      {
        environmentId: threadRef.environmentId,
        input: { action: "allow", threadId: threadRef.threadId },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;
    setAllowing(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setActionError(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Could not request Excel Automation permission.`,
      );
      return;
    }
    refreshLiveStream();
  };

  const handleOpenAutomationSettings = () => {
    setActionError(null);
    if (!isLocalEnvironment) {
      setActionError(
        gt`This session runs on a remote Mac. Open System Settings -> Privacy & Security -> Automation on that Mac.`,
      );
      return;
    }
    const localApi = readLocalApi();
    if (!localApi) {
      setActionError(
        gt`Open macOS System Settings -> Privacy & Security -> Automation on your Mac and enable Microsoft Excel.`,
      );
      return;
    }
    void localApi.shell.openSystemSettings("automation").catch(() => {
      setActionError(
        gt`Couldn't open System Settings automatically. Open System Settings -> Privacy & Security -> Automation on your Mac.`,
      );
    });
  };

  const handleOpenExcel = async () => {
    if (!canOperate || launchingExcel) return;
    const signal = actionAbortRef.current?.controller.signal;
    setLaunchingExcel(true);
    setActionError(null);
    const result = await openAppCmd(
      {
        environmentId: threadRef.environmentId,
        input: {
          endpoint: MAC_LOCAL_ENDPOINT,
          bundleId: EXCEL_BUNDLE_ID,
          threadId: threadRef.threadId,
        },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;
    setLaunchingExcel(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setActionError(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Could not launch Microsoft Excel.`,
      );
      return;
    }
    refreshLiveStream();
  };

  const handleTogglePause = async (nextPaused: boolean) => {
    if (!canOperate || togglingPause) return;
    const signal = actionAbortRef.current?.controller.signal;
    setTogglingPause(true);
    setActionError(null);
    const result = await liveCmd(
      {
        environmentId: threadRef.environmentId,
        input: { action: "pause", paused: nextPaused, threadId: threadRef.threadId },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;
    setTogglingPause(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setActionError(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Could not update Excel pause state.`,
      );
    }
  };

  const tabs: Array<{
    readonly id: ExcelPanelTab;
    readonly label: string;
    readonly icon: typeof Table2;
  }> = [
    { id: "sheet", label: msg("Sheet"), icon: Table2 },
    { id: "changes", label: msg("Changes"), icon: History },
    { id: "issues", label: msg("Issues"), icon: AlertTriangle },
    { id: "screen", label: msg("Screen"), icon: AppWindow },
    ...(showAddinTab ? [{ id: "addin" as const, label: msg("Add-in"), icon: Puzzle }] : []),
  ];

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex < 0) return;
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    event.preventDefault();
    handleSelectTab(nextTab.id);
    const tabEls =
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabEls?.[nextIndex]?.focus();
  };

  if (!integrationEnabled) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center bg-background p-6 text-center text-foreground">
        <ExcelProbeStreamBridge threadRef={threadRef} enabled={false} countUnreadErrors={false} />
        <div className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-card p-5">
          <div className="mx-auto flex size-10 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <FileSpreadsheet className="size-5" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-foreground">
              <T>Excel integration is disabled</T>
            </h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>
                Enable Microsoft Excel in Settings to inspect live workbooks, review agent edits,
                and mirror Excel windows.
              </T>
            </p>
          </div>
        </div>
      </div>
    );
  }

  // Determine whether Sheet/Issues should show a live availability/permission gate card.
  const renderLiveGateCard = () => {
    if (!liveLoaded || !liveStatus) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center">
          <div className="w-full max-w-sm space-y-2 rounded-xl border border-border bg-card p-5">
            <FileSpreadsheet className="mx-auto size-6 text-muted-foreground" />
            <h3 className="text-sm font-semibold text-foreground">
              <T>Connecting to Excel...</T>
            </h3>
            <p className="text-xs text-muted-foreground">
              <T>Checking open workbooks in Microsoft Excel.</T>
            </p>
          </div>
        </div>
      );
    }

    if (!liveStatus.running) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center">
          <div className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-card p-5">
            <FileSpreadsheet className="mx-auto size-6 text-muted-foreground" />
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">
                <T>Microsoft Excel is not running</T>
              </h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                <T>
                  Open a workbook in Microsoft Excel to browse sheets, check formula issues, and let
                  agents read or edit live cells with no add-in.
                </T>
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <Button
                size="sm"
                variant="default"
                disabled={!canOperate || launchingExcel}
                onClick={() => void handleOpenExcel()}
              >
                <Plug className="size-3.5" />
                {launchingExcel ? <T>Opening Excel...</T> : <T>Open Excel</T>}
              </Button>
              <Button size="sm" variant="outline" onClick={refreshLiveStream}>
                <RefreshCw className="size-3.5" />
                <T>Refresh</T>
              </Button>
            </div>
          </div>
        </div>
      );
    }

    if (liveStatus.automation === "undetermined") {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center">
          <div className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-card p-5">
            <ShieldAlert className="mx-auto size-6 text-warning-foreground" />
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">
                <T>Allow Excel Automation</T>
              </h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                <T>
                  macOS asks once before Cinderdeck can read and edit open workbooks in Microsoft
                  Excel.
                </T>
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <Button
                size="sm"
                variant="default"
                disabled={!canOperate || allowing}
                onClick={() => void handleAllowAutomation()}
              >
                {allowing ? <T>Requesting...</T> : <T>Allow</T>}
              </Button>
            </div>
          </div>
        </div>
      );
    }

    if (liveStatus.automation === "denied") {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center">
          <div className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-card p-5">
            <ShieldAlert className="mx-auto size-6 text-warning-foreground" />
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">
                <T>Automation permission is off</T>
              </h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                <T>
                  Enable Microsoft Excel under System Settings &gt; Privacy &amp; Security &gt;
                  Automation so Cinderdeck can read open workbooks.
                </T>
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <Button size="sm" variant="default" onClick={handleOpenAutomationSettings}>
                <ExternalLink className="size-3.5" />
                <T>Open Automation Settings</T>
              </Button>
              <Button size="sm" variant="outline" onClick={refreshLiveStream}>
                <RefreshCw className="size-3.5" />
                <T>Recheck</T>
              </Button>
            </div>
          </div>
        </div>
      );
    }

    if (liveStatus.automation === "unknown") {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center">
          <div className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-card p-5">
            <ShieldAlert className="mx-auto size-6 text-muted-foreground" />
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">
                <T>Live workbook access unavailable</T>
              </h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                <T>
                  Could not check macOS Automation permission for Microsoft Excel on this
                  environment.
                </T>
              </p>
            </div>
            <div className="flex justify-center pt-1">
              <Button size="sm" variant="outline" onClick={refreshLiveStream}>
                <RefreshCw className="size-3.5" />
                <T>Retry</T>
              </Button>
            </div>
          </div>
        </div>
      );
    }

    if (books.length === 0 || !activeBook) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center">
          <div className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-card p-5">
            <FileSpreadsheet className="mx-auto size-6 text-muted-foreground" />
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">
                <T>No workbook open</T>
              </h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                <T>
                  Open or create a workbook in Microsoft Excel and it will appear here
                  automatically.
                </T>
              </p>
            </div>
            <div className="flex justify-center pt-1">
              <Button size="sm" variant="outline" onClick={refreshLiveStream}>
                <RefreshCw className="size-3.5" />
                <T>Refresh</T>
              </Button>
            </div>
          </div>
        </div>
      );
    }

    return null;
  };

  const liveGateCard = renderLiveGateCard();

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
      <ExcelProbeStreamBridge
        threadRef={threadRef}
        enabled={probeStreamEnabled}
        countUnreadErrors={!(activeTab === "addin" && uiState.addinSubTab === "console")}
      />

      {/* Top row: Workbook picker, Pause switch, and Overflow menu (fits cleanly at 320 px) */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/50 px-2.5 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <FileSpreadsheet className="size-4 shrink-0 text-success" />
          {books.length > 0 && activeBook ? (
            <div className="min-w-0 max-w-full flex-1">
              <Select
                value={activeBook.name}
                onValueChange={(value) => {
                  if (value) setSelectedBook(threadRef, value);
                }}
              >
                <SelectTrigger size="xs" aria-label={gt`Open workbook`}>
                  <SelectValue>
                    <span className="truncate" dir="auto">
                      {activeBook.name}
                      {activeBook.saved === false ? " •" : ""}
                    </span>
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {books.map((book) => (
                    <SelectItem key={book.name} value={book.name}>
                      <span dir="auto">
                        {book.name}
                        {book.saved === false ? " •" : ""}
                        {book.readOnly ? ` (${gt`Read-only`})` : ""}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : (
            <span className="truncate text-xs font-semibold text-foreground">
              <T>Excel</T>
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2 py-0.5 text-xs" />
              }
            >
              <Switch
                size="sm"
                checked={liveStatus?.paused ?? false}
                disabled={!canOperate || !liveLoaded || togglingPause}
                onCheckedChange={(checked) => void handleTogglePause(checked)}
                aria-label={gt`Pause agent edits`}
              />
              <span
                className={cn(
                  "text-2xs font-medium",
                  liveStatus?.paused ? "text-warning-foreground" : "text-muted-foreground",
                )}
              >
                {liveStatus?.paused ? <T>Paused</T> : <T>Pause</T>}
              </span>
            </TooltipTrigger>
            <TooltipPopup>
              <T>Stop agents from editing Excel workbooks until resumed.</T>
            </TooltipPopup>
          </Tooltip>

          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-xs" variant="ghost-muted" aria-label={gt`More Excel options`} />
              }
            >
              <MoreHorizontal className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => handleSelectTab("addin")}>
                <Puzzle />
                <T>Add-in tools</T>
              </MenuItem>
              <MenuItem onClick={openDoctor}>
                <Stethoscope />
                <T>Setup Doctor</T>
              </MenuItem>
              <MenuItem onClick={refreshLiveStream}>
                <RefreshCw />
                <T>Refresh live status</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </div>

      {/* Primary tab bar: Sheet | Changes | Issues | Screen | Add-in (conditional) */}
      <div className="flex items-center border-b border-border bg-card/30 px-2.5 py-1.5">
        <div
          role="tablist"
          aria-label={gt`Excel panel views`}
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
        >
          {tabs.map((tab, index) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                id={`excel-tab-${tab.id}`}
                role="tab"
                type="button"
                tabIndex={isActive ? 0 : -1}
                aria-selected={isActive}
                aria-controls={`excel-tabpanel-${tab.id}`}
                onClick={() => handleSelectTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={cn(
                  "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-sm px-2 py-0.5 text-xs font-medium transition-colors",
                  isActive
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="size-3" />
                <span>{resolve(tab.label)}</span>
                {tab.id === "changes" && changes.length > 0 ? (
                  <Badge variant={hasRiskyChange ? "warning" : "secondary"} size="sm">
                    {changes.length > 99 ? "99+" : changes.length}
                  </Badge>
                ) : null}
                {tab.id === "issues" && issueCount !== null && issueCount > 0 ? (
                  <Badge variant="warning" size="sm">
                    {issueCount > 99 ? "99+" : issueCount}
                  </Badge>
                ) : null}
                {tab.id === "addin" && unreadErrors > 0 ? (
                  <Badge variant="error" size="sm">
                    {unreadErrors > 99 ? "99+" : unreadErrors}
                  </Badge>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {/* Quiet status strips */}
      {liveStatus?.paused ? (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/30 bg-warning-surface px-3 py-1.5 text-xs text-warning-foreground"
        >
          <span className="flex items-center gap-1.5">
            <PauseCircle className="size-3.5 shrink-0" />
            <T>Agent edits to Excel are paused.</T>
          </span>
          {canOperate ? (
            <Button
              size="micro"
              variant="warning-outline"
              disabled={togglingPause}
              onClick={() => void handleTogglePause(false)}
            >
              <T>Resume</T>
            </Button>
          ) : null}
        </div>
      ) : null}

      {liveStatus?.problem ? (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground"
        >
          <span className="min-w-0 truncate">
            <T>
              Excel is busy (showing last content): <Var>{liveStatus.problem}</Var>
            </T>
          </span>
          <Button size="micro" variant="ghost-muted" onClick={refreshLiveStream}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}

      {!canOperate && liveLoaded ? (
        <div
          role="status"
          className="border-b border-border bg-muted/25 px-3 py-1 text-2xs text-muted-foreground"
        >
          <T>
            Read-only access: live status updates stream automatically, while actions are disabled.
          </T>
        </div>
      ) : null}

      {actionError || liveStreamError ? (
        <div className="border-b border-border/60 p-2.5">
          <Alert variant="error" size="compact">
            <AlertTriangle className="size-4" />
            <AlertTitle>
              <T>Excel error</T>
            </AlertTitle>
            <AlertDescription>{actionError ?? liveStreamError}</AlertDescription>
            <AlertAction>
              {liveStreamError ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setActionError(null);
                    refreshLiveStream();
                  }}
                >
                  <RefreshCw className="size-3" />
                  <T>Retry</T>
                </Button>
              ) : null}
              {actionError ? (
                <Button size="xs" variant="ghost-muted" onClick={() => setActionError(null)}>
                  <T>Dismiss</T>
                </Button>
              ) : null}
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {/* Main view area */}
      {activeTab === "screen" ? (
        <div
          id="excel-tabpanel-screen"
          role="tabpanel"
          aria-labelledby="excel-tab-screen"
          className="flex min-h-0 flex-1 flex-col"
        >
          <ExcelScreenView
            threadRef={threadRef}
            composerDraftTarget={composerDraftTarget}
            visible={visible && docVisible && activeTab === "screen"}
            onOpenDoctor={openDoctor}
          />
        </div>
      ) : activeTab === "addin" ? (
        <div
          id="excel-tabpanel-addin"
          role="tabpanel"
          aria-labelledby="excel-tab-addin"
          className="flex min-h-0 flex-1 flex-col"
        >
          <ExcelAddinView
            threadRef={threadRef}
            composerDraftTarget={composerDraftTarget}
            workspaceRoot={workspaceRoot}
            visible={visible && docVisible && activeTab === "addin"}
            activeSubTab={uiState.addinSubTab}
            sessionId={uiState.workbookSessionId ?? undefined}
            onSelectSubTab={(subTab) => setAddinSubTab(threadRef, subTab)}
            onOpenDoctor={openDoctor}
          />
        </div>
      ) : activeTab === "changes" ? (
        <div id="excel-tabpanel-changes" className="flex min-h-0 flex-1 flex-col">
          {liveGateCard && changes.length === 0 ? (
            liveGateCard
          ) : (
            <ExcelChangesView
              threadRef={threadRef}
              status={liveStatus}
              canOperate={canOperate}
              onJumpToPlace={handleJumpToPlace}
            />
          )}
        </div>
      ) : activeTab === "issues" ? (
        <div id="excel-tabpanel-issues" className="flex min-h-0 flex-1 flex-col">
          {liveGateCard ? (
            liveGateCard
          ) : (
            <ExcelIssuesView
              threadRef={threadRef}
              composerDraftTarget={composerDraftTarget}
              visible={visible && docVisible && activeTab === "issues"}
              book={activeBook}
              canOperate={canOperate}
              onJumpToPlace={handleJumpToPlace}
              onIssueCountChange={setIssueCount}
            />
          )}
        </div>
      ) : (
        <div id="excel-tabpanel-sheet" className="flex min-h-0 flex-1 flex-col">
          {liveGateCard || !activeBook || !liveStatus ? (
            liveGateCard
          ) : (
            <ExcelSheetView
              threadRef={threadRef}
              composerDraftTarget={composerDraftTarget}
              visible={visible && docVisible && activeTab === "sheet"}
              book={activeBook}
              status={liveStatus}
              canOperate={canOperate}
              jumpTarget={jumpTarget}
              onFollowExcel={() => setSelectedBook(threadRef, null)}
            />
          )}
        </div>
      )}

      {/* Excel Setup & Doctor Dialog */}
      <ExcelDoctorSheet
        open={doctorOpen}
        onOpenChange={(isOpen) => useExcelStudioStore.getState().setDoctorOpen(threadRef, isOpen)}
        threadRef={threadRef}
        composerDraftTarget={composerDraftTarget}
        workspaceRoot={workspaceRoot}
      />
    </div>
  );
}
