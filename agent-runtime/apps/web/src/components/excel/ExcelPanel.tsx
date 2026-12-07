import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  EXCEL_EXTERNAL_APP,
  resolveExternalAppProfiles,
  type DebugConflict,
  type DebugSession,
  type DebugTarget,
  type ExternalAppProfile,
  type MacPermissionsStatus,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  Activity,
  AlertTriangle,
  AppWindow,
  Bug,
  Check,
  Columns2,
  Copy,
  FileSpreadsheet,
  Plug,
  RefreshCw,
  ShieldAlert,
  Wrench,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogAction,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import type { DraftId } from "~/composerDraftStore";
import { useClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { excelEnvironment, useExcelSessionsStream } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  classifyExcelTarget,
  EXCEL_BUNDLE_ID,
  type ExcelPanelTab,
  MAC_ACCESSIBILITY_URL,
  MAC_LOCAL_ENDPOINT,
  MAC_SCREEN_RECORDING_URL,
  partitionExcelSessions,
  pickUnambiguousInspector,
} from "./excelHelpers";
import { ExcelPerformanceDashboard } from "./ExcelPerformanceDashboard";
import { ExcelProbeSetupWizard } from "./ExcelProbeSetupWizard";
import { selectThreadExcelUiState, useExcelSessionStore } from "./excelSessionStore";
import { ExcelWindowViewport } from "./ExcelWindowViewport";

interface PendingConflictState {
  readonly target: DebugTarget;
  readonly conflicts: ReadonlyArray<DebugConflict>;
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
  const externalAppProfiles = useClientSettings((settings) => settings.externalAppProfiles);
  const profiles = resolveExternalAppProfiles(externalAppProfiles);
  const enabledProfiles = profiles.filter((profile) => profile.enabled);

  const uiState = useExcelSessionStore((state) =>
    selectThreadExcelUiState(state.byThreadKey, threadRef),
  );
  const setActiveTab = useExcelSessionStore((state) => state.setActiveTab);
  const setSelectedProfileId = useExcelSessionStore((state) => state.setSelectedProfileId);
  const setShowAllMacWindows = useExcelSessionStore((state) => state.setShowAllMacWindows);
  const setWorkbookSessionId = useExcelSessionStore((state) => state.setWorkbookSessionId);
  const setInspectorSessionId = useExcelSessionStore((state) => state.setInspectorSessionId);
  const setZoomMode = useExcelSessionStore((state) => state.setZoomMode);

  const activeProfile: ExternalAppProfile =
    enabledProfiles.find((profile) => profile.id === uiState.selectedProfileId) ??
    enabledProfiles[0] ??
    EXCEL_EXTERNAL_APP;

  const {
    sessions,
    permissions: streamPermissions,
    error: streamError,
  } = useExcelSessionsStream(threadRef.environmentId, threadRef.threadId);

  const discoverCmd = useAtomCommand(excelEnvironment.discover, { reportFailure: false });
  const openAppCmd = useAtomCommand(excelEnvironment.open, { reportFailure: false });
  const attachCmd = useAtomCommand(excelEnvironment.attach, { reportFailure: false });
  const conflictsCmd = useAtomCommand(excelEnvironment.conflicts, { reportFailure: false });
  const detachCmd = useAtomCommand(excelEnvironment.detach, { reportFailure: false });
  const commandCmd = useAtomCommand(excelEnvironment.command, { reportFailure: false });
  const permissionsCmd = useAtomCommand(excelEnvironment.permissions, { reportFailure: false });

  const [polledPermissions, setPolledPermissions] = useState<MacPermissionsStatus | null>(null);
  const [checkingPermissions, setCheckingPermissions] = useState(false);
  const [discoveredTargets, setDiscoveredTargets] = useState<ReadonlyArray<DebugTarget>>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflictState | null>(null);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const [copiedPermissionUrl, setCopiedPermissionUrl] = useState<string | null>(null);

  const permissions = streamPermissions ?? polledPermissions;

  const invokePermissionsCheck = useEffectEvent(
    (environmentId: ScopedThreadRef["environmentId"], signal?: AbortSignal) =>
      permissionsCmd(
        {
          environmentId,
          input: {},
        },
        signal ? { signal } : undefined,
      ),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks macOS permissions on initial mount if the stream has not delivered them yet
  useEffect(() => {
    if (streamPermissions !== null) return;
    const controller = new AbortController();
    void invokePermissionsCheck(threadRef.environmentId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setCheckingPermissions(false);
      if (result._tag === "Success") {
        setPolledPermissions(result.value);
      }
    });
    return () => controller.abort();
  }, [threadRef.environmentId, streamPermissions]);

  const handleRecheckPermissions = () => {
    setCheckingPermissions(true);
    void invokePermissionsCheck(threadRef.environmentId).then((result) => {
      setCheckingPermissions(false);
      if (result._tag === "Success") {
        setPolledPermissions(result.value);
      }
    });
  };

  const connectedSessions = sessions.filter((session) => session.state === "connected");
  const { workbooks, inspectors, others } = partitionExcelSessions(
    connectedSessions,
    activeProfile,
  );
  const primaryWorkbooks = workbooks.length > 0 ? workbooks : others;

  const activeWorkbook: DebugSession | null =
    primaryWorkbooks.find((session) => session.sessionId === uiState.workbookSessionId) ??
    primaryWorkbooks[0] ??
    null;
  const activeInspector: DebugSession | null =
    inspectors.find((session) => session.sessionId === uiState.inspectorSessionId) ??
    inspectors[0] ??
    null;

  // Derive the effective tab without mutating state during render.
  let activeTab: ExcelPanelTab = uiState.activeTab;
  if (activeTab === "inspector" && !activeInspector) {
    activeTab = "window";
  }
  if (activeTab === "split" && (!activeWorkbook || !activeInspector)) {
    activeTab = activeWorkbook ? "window" : activeInspector ? "inspector" : "window";
  }

  // Auto-pause capture when hidden, unmounted, or viewing Performance / Probe Setup.
  const pauseStateBySessionRef = useRef<Map<string, boolean>>(new Map());
  const connectedSessionIdsRef = useRef<ReadonlyArray<string>>([]);

  const syncCapturePause = useEffectEvent((sessionId: string, shouldPause: boolean) => {
    const previous = pauseStateBySessionRef.current.get(sessionId);
    if (previous === shouldPause) return;
    pauseStateBySessionRef.current.set(sessionId, shouldPause);
    void commandCmd({
      environmentId: threadRef.environmentId,
      input: {
        sessionId,
        action: shouldPause ? "pauseCapture" : "resumeCapture",
        threadId: threadRef.threadId,
      },
    });
  });

  const pauseAllOnUnmount = useEffectEvent(
    (environmentId: ScopedThreadRef["environmentId"], threadId: ScopedThreadRef["threadId"]) => {
      for (const sessionId of connectedSessionIdsRef.current) {
        if (pauseStateBySessionRef.current.get(sessionId) !== true) {
          pauseStateBySessionRef.current.set(sessionId, true);
          void commandCmd({
            environmentId,
            input: {
              sessionId,
              action: "pauseCapture",
              threadId,
            },
          });
        }
      }
    },
  );

  const workbookVisible =
    visible && activeWorkbook !== null && (activeTab === "window" || activeTab === "split");
  const inspectorVisible =
    visible && activeInspector !== null && (activeTab === "inspector" || activeTab === "split");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispatches pauseCapture/resumeCapture commands to the Mac helper when visibility or active tab changes
  useEffect(() => {
    const activeIdsList = connectedSessions.map((session) => session.sessionId);
    connectedSessionIdsRef.current = activeIdsList;
    const activeIds = new Set(activeIdsList);
    for (const key of pauseStateBySessionRef.current.keys()) {
      if (!activeIds.has(key)) {
        pauseStateBySessionRef.current.delete(key);
      }
    }
    for (const session of connectedSessions) {
      const isShown =
        (activeWorkbook?.sessionId === session.sessionId && workbookVisible) ||
        (activeInspector?.sessionId === session.sessionId && inspectorVisible);
      syncCapturePause(session.sessionId, !isShown);
    }
  }, [
    connectedSessions,
    activeWorkbook?.sessionId,
    activeInspector?.sessionId,
    workbookVisible,
    inspectorVisible,
  ]);

  // Pause capture for any attached sessions when the panel unmounts.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses active Mac helper capture on unmount to keep idle CPU near zero
  useEffect(() => {
    const environmentId = threadRef.environmentId;
    const threadId = threadRef.threadId;
    return () => {
      pauseAllOnUnmount(environmentId, threadId);
    };
  }, [threadRef.environmentId, threadRef.threadId]);

  const attachTarget = async (
    target: DebugTarget,
    allowConflictPrompt = true,
  ): Promise<boolean> => {
    setErrorMessage(null);
    const result = await attachCmd({
      environmentId: threadRef.environmentId,
      input: {
        endpoint: MAC_LOCAL_ENDPOINT,
        targetId: target.id,
        threadId: threadRef.threadId,
      },
    });
    if (result._tag === "Success") {
      const role = classifyExcelTarget(result.value.target, activeProfile);
      if (role === "inspector") {
        setInspectorSessionId(threadRef, result.value.sessionId);
      } else {
        setWorkbookSessionId(threadRef, result.value.sessionId);
      }
      return true;
    }

    const err = squashAtomCommandFailure(result);
    if (allowConflictPrompt) {
      const conflictResult = await conflictsCmd({
        environmentId: threadRef.environmentId,
        input: {
          endpoint: MAC_LOCAL_ENDPOINT,
          targetId: target.id,
          threadId: threadRef.threadId,
        },
      });
      if (conflictResult._tag === "Success" && conflictResult.value.length > 0) {
        setPendingConflict({ target, conflicts: conflictResult.value });
        return false;
      }
    }
    setErrorMessage(
      (err instanceof Error ? errorDisplayMessage(err, m) : null) ??
        gt`Failed to attach to "${{ title: target.title }}".`,
    );
    return false;
  };

  const handleResolveConflict = async () => {
    if (!pendingConflict || resolvingConflict) return;
    setResolvingConflict(true);
    setErrorMessage(null);
    for (const conflict of pendingConflict.conflicts) {
      await detachCmd({
        environmentId: threadRef.environmentId,
        input: {
          sessionId: conflict.session.sessionId,
          ...(conflict.threadId ? { threadId: conflict.threadId } : {}),
        },
      });
    }
    const target = pendingConflict.target;
    setPendingConflict(null);
    await attachTarget(target, false);
    setResolvingConflict(false);
  };

  const handleOneClickConnect = async () => {
    setConnecting(true);
    setErrorMessage(null);
    setStatusMessage(gt`Discovering Mac windows...`);

    const discoverResult = await discoverCmd({
      environmentId: threadRef.environmentId,
      input: { endpoint: MAC_LOCAL_ENDPOINT },
    });

    if (discoverResult._tag === "Failure") {
      const err = squashAtomCommandFailure(discoverResult);
      setConnecting(false);
      setStatusMessage(null);
      setErrorMessage(
        (err instanceof Error ? errorDisplayMessage(err, m) : null) ??
          gt`Could not discover Mac windows. Check macOS permissions and helper availability.`,
      );
      return;
    }

    let targets = discoverResult.value;
    setDiscoveredTargets(targets);

    let workbookTargets = targets.filter(
      (target) => classifyExcelTarget(target, activeProfile) === "workbook",
    );

    // If Excel is closed and this is the Excel profile, launch Excel and wait for its workbook window.
    if (workbookTargets.length === 0 && activeProfile.id === EXCEL_EXTERNAL_APP.id) {
      setStatusMessage(gt`Launching Microsoft Excel...`);
      const openResult = await openAppCmd({
        environmentId: threadRef.environmentId,
        input: {
          endpoint: MAC_LOCAL_ENDPOINT,
          bundleId: activeProfile.applicationFilter || EXCEL_BUNDLE_ID,
          threadId: threadRef.threadId,
        },
      });
      if (openResult._tag === "Failure") {
        const err = squashAtomCommandFailure(openResult);
        setConnecting(false);
        setStatusMessage(null);
        setErrorMessage(
          (err instanceof Error ? errorDisplayMessage(err, m) : null) ??
            gt`Could not launch Microsoft Excel.`,
        );
        return;
      }
      targets = openResult.value.targets;
      setDiscoveredTargets(targets);
      workbookTargets = targets.filter(
        (target) => classifyExcelTarget(target, activeProfile) === "workbook",
      );
    }

    if (workbookTargets.length === 1 && workbookTargets[0]) {
      setStatusMessage(gt`Attaching to ${{ title: workbookTargets[0].title }}...`);
      const attached = await attachTarget(workbookTargets[0]);
      if (attached) {
        const inspector = pickUnambiguousInspector(targets, activeProfile);
        if (inspector) {
          setStatusMessage(gt`Attaching to Excel Web Inspector...`);
          await attachTarget(inspector);
        }
        setPickerOpen(false);
        setActiveTab(threadRef, "window");
      }
      setConnecting(false);
      setStatusMessage(null);
      return;
    }

    setConnecting(false);
    setStatusMessage(null);
    setPickerOpen(true);
  };

  const handleRefreshWindows = async () => {
    setConnecting(true);
    setErrorMessage(null);
    const result = await discoverCmd({
      environmentId: threadRef.environmentId,
      input: { endpoint: MAC_LOCAL_ENDPOINT },
    });
    setConnecting(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setErrorMessage(
        (err instanceof Error ? errorDisplayMessage(err, m) : null) ??
          gt`Failed to refresh Mac windows.`,
      );
      return;
    }
    setDiscoveredTargets(result.value);
    setPickerOpen(true);
  };

  const handleDetach = async (sessionId: string) => {
    setErrorMessage(null);
    const result = await detachCmd({
      environmentId: threadRef.environmentId,
      input: {
        sessionId,
        threadId: threadRef.threadId,
      },
    });
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setErrorMessage(
        (err instanceof Error ? errorDisplayMessage(err, m) : null) ??
          gt`Failed to detach window session.`,
      );
    }
  };

  const openSystemPreference = (url: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(url).catch(() => undefined);
      setCopiedPermissionUrl(url);
      window.setTimeout(() => {
        setCopiedPermissionUrl((current) => (current === url ? null : current));
      }, 2000);
    }
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

  const filteredDiscoveredTargets = uiState.showAllMacWindows
    ? discoveredTargets
    : discoveredTargets.filter((target) => classifyExcelTarget(target, activeProfile) !== "other");

  const hasPermissionIssue =
    permissions !== null &&
    (!permissions.helperAvailable || !permissions.screenRecording || !permissions.accessibility);

  const tabs: Array<{
    readonly id: ExcelPanelTab;
    readonly label: string;
    readonly icon: typeof AppWindow;
  }> = [
    { id: "window", label: msg("Window"), icon: AppWindow },
    ...(activeInspector ? [{ id: "inspector" as const, label: msg("Inspector"), icon: Bug }] : []),
    ...(activeWorkbook && activeInspector
      ? [{ id: "split" as const, label: msg("Split"), icon: Columns2 }]
      : []),
    { id: "performance", label: msg("Performance"), icon: Activity },
    { id: "setup", label: msg("Probe Setup"), icon: Wrench },
  ];

  const inspectorViewportLabel = activeInspector
    ? gt`Inspector · ${{ title: activeInspector.target.title }}`
    : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
      {/* Panel header & navigation tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/50 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <FileSpreadsheet className="size-4 shrink-0 text-success" />
          <span className="truncate text-xs font-semibold text-foreground">
            <T>
              Cinderdeck <Var>{activeProfile.name}</Var>
            </T>
          </span>
          {enabledProfiles.length > 1 ? (
            <div className="w-32">
              <Select
                value={activeProfile.id}
                onValueChange={(value) => {
                  if (value) setSelectedProfileId(threadRef, value);
                }}
              >
                <SelectTrigger size="xs" aria-label={gt`External app profile`}>
                  <SelectValue>{activeProfile.name}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {enabledProfiles.map((profile) => (
                    <SelectItem key={profile.id} value={profile.id}>
                      {profile.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Tab strip */}
          <div
            role="tablist"
            aria-label={gt`Excel panel views`}
            className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
          >
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  role="tab"
                  type="button"
                  aria-selected={isActive}
                  onClick={() => setActiveTab(threadRef, tab.id)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1 rounded-sm px-2 py-0.5 text-xs font-medium transition-colors",
                    isActive
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3" />
                  <span>{resolve(tab.label)}</span>
                </button>
              );
            })}
          </div>

          <Button
            size="xs"
            variant="outline"
            disabled={connecting}
            onClick={() => void handleRefreshWindows()}
            aria-label={gt`Pick or switch Mac window`}
          >
            <RefreshCw className={cn("size-3", connecting && "animate-spin")} />
            <T>Windows</T>
          </Button>
        </div>
      </div>

      {/* macOS Permission Diagnostics Banner */}
      {hasPermissionIssue && permissions ? (
        <div className="border-b border-border/60 p-2.5">
          <Alert variant="warning" size="compact">
            <ShieldAlert className="size-4" />
            <AlertTitle>
              <T>macOS permissions needed for Cinderdeck Excel capture</T>
            </AlertTitle>
            <AlertDescription>
              {!permissions.helperAvailable ? (
                <p>
                  {permissions.helperError ? (
                    <T>
                      Native Mac capture helper is unavailable:{" "}
                      <Var>{permissions.helperError}</Var>
                    </T>
                  ) : (
                    <T>Native Mac capture helper is unavailable.</T>
                  )}
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={permissions.screenRecording ? "success" : "warning"} size="sm">
                    {permissions.screenRecording ? (
                      <T>Screen Recording: Granted</T>
                    ) : (
                      <T>Screen Recording: Required</T>
                    )}
                  </Badge>
                  <Badge variant={permissions.accessibility ? "success" : "warning"} size="sm">
                    {permissions.accessibility ? (
                      <T>Accessibility: Granted</T>
                    ) : (
                      <T>Accessibility: Required</T>
                    )}
                  </Badge>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {!permissions.screenRecording ? (
                  <Button
                    size="micro"
                    variant="warning-outline"
                    onClick={() => openSystemPreference(MAC_SCREEN_RECORDING_URL)}
                  >
                    {copiedPermissionUrl === MAC_SCREEN_RECORDING_URL ? (
                      <Check className="size-3" />
                    ) : (
                      <Copy className="size-3" />
                    )}
                    <T>Open Screen Recording Settings</T>
                  </Button>
                ) : null}
                {!permissions.accessibility ? (
                  <Button
                    size="micro"
                    variant="warning-outline"
                    onClick={() => openSystemPreference(MAC_ACCESSIBILITY_URL)}
                  >
                    {copiedPermissionUrl === MAC_ACCESSIBILITY_URL ? (
                      <Check className="size-3" />
                    ) : (
                      <Copy className="size-3" />
                    )}
                    <T>Open Accessibility Settings</T>
                  </Button>
                ) : null}
              </div>
            </AlertDescription>
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                disabled={checkingPermissions}
                onClick={handleRecheckPermissions}
              >
                <RefreshCw className={cn("size-3", checkingPermissions && "animate-spin")} />
                <T>Recheck</T>
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {/* Error alert */}
      {errorMessage || streamError ? (
        <div className="border-b border-border/60 p-2.5">
          <Alert variant="error" size="compact">
            <AlertTriangle className="size-4" />
            <AlertTitle>
              <T>Excel session error</T>
            </AlertTitle>
            <AlertDescription>{errorMessage ?? streamError}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      {/* Main view area */}
      {activeTab === "performance" ? (
        <ExcelPerformanceDashboard
          threadRef={threadRef}
          visible={visible && activeTab === "performance"}
          onOpenSetup={() => setActiveTab(threadRef, "setup")}
        />
      ) : activeTab === "setup" ? (
        <ExcelProbeSetupWizard
          threadRef={threadRef}
          composerDraftTarget={composerDraftTarget}
          workspaceRoot={workspaceRoot}
          onSetupComplete={() => setActiveTab(threadRef, "performance")}
        />
      ) : activeTab === "split" && activeWorkbook && activeInspector ? (
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <div className="flex min-h-0 flex-col">
            <ExcelWindowViewport
              key={activeWorkbook.sessionId}
              threadRef={threadRef}
              session={activeWorkbook}
              visible={workbookVisible}
              capturePaused={!workbookVisible}
              zoomMode={uiState.zoomMode}
              onZoomModeChange={(mode) => setZoomMode(threadRef, mode)}
              onDetach={(id) => void handleDetach(id)}
              compact
            />
          </div>
          <div className="flex min-h-0 flex-col">
            <ExcelWindowViewport
              key={activeInspector.sessionId}
              threadRef={threadRef}
              session={activeInspector}
              {...(inspectorViewportLabel ? { label: inspectorViewportLabel } : {})}
              visible={inspectorVisible}
              capturePaused={!inspectorVisible}
              zoomMode={uiState.zoomMode}
              onZoomModeChange={(mode) => setZoomMode(threadRef, mode)}
              onDetach={(id) => void handleDetach(id)}
              compact
            />
          </div>
        </div>
      ) : activeTab === "inspector" && activeInspector ? (
        <ExcelWindowViewport
          key={activeInspector.sessionId}
          threadRef={threadRef}
          session={activeInspector}
          {...(inspectorViewportLabel ? { label: inspectorViewportLabel } : {})}
          visible={inspectorVisible}
          capturePaused={!inspectorVisible}
          zoomMode={uiState.zoomMode}
          onZoomModeChange={(mode) => setZoomMode(threadRef, mode)}
          onDetach={(id) => void handleDetach(id)}
        />
      ) : activeWorkbook && !pickerOpen ? (
        <ExcelWindowViewport
          key={activeWorkbook.sessionId}
          threadRef={threadRef}
          session={activeWorkbook}
          visible={workbookVisible}
          capturePaused={!workbookVisible}
          zoomMode={uiState.zoomMode}
          onZoomModeChange={(mode) => setZoomMode(threadRef, mode)}
          onDetach={(id) => void handleDetach(id)}
        />
      ) : (
        /* Empty / Connect / Workbook Picker view */
        <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-y-auto p-6">
          <div className="w-full max-w-md space-y-4">
            <div className="space-y-3 rounded-xl border border-border bg-card p-5 text-center">
              <div className="mx-auto flex size-10 items-center justify-center rounded-xl bg-success/10 text-success">
                <FileSpreadsheet className="size-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-foreground">
                  <T>
                    Connect <Var>{activeProfile.name}</Var> to Cinderdeck
                  </T>
                </h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  <T>
                    Mirror your workbook and undocked Web Inspector side by side, inspect live
                    Office.js telemetry, and run repeatable performance benchmarks.
                  </T>
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <Button
                  size="sm"
                  variant="default"
                  disabled={connecting}
                  onClick={() => void handleOneClickConnect()}
                >
                  {connecting ? (
                    <RefreshCw className="size-3.5 animate-spin" />
                  ) : (
                    <Plug className="size-3.5" />
                  )}
                  {statusMessage ?? (
                    <T>
                      Connect <Var>{activeProfile.name}</Var>
                    </T>
                  )}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={connecting}
                  onClick={() => void handleRefreshWindows()}
                >
                  <T>Pick Window</T>
                </Button>
              </div>
            </div>

            {pickerOpen ? (
              <div className="overflow-hidden rounded-xl border border-border bg-card">
                <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
                  <span className="text-xs font-semibold text-foreground">
                    <T>
                      Select Mac Window (<Var>{filteredDiscoveredTargets.length}</Var>)
                    </T>
                  </span>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                    <Switch
                      size="sm"
                      checked={uiState.showAllMacWindows}
                      onCheckedChange={(checked) => setShowAllMacWindows(threadRef, checked)}
                    />
                    <span>
                      <T>Show all Mac windows</T>
                    </span>
                  </label>
                </div>

                {filteredDiscoveredTargets.length === 0 ? (
                  <div className="space-y-2 px-4 py-6 text-center text-xs text-muted-foreground">
                    <p>
                      {uiState.showAllMacWindows ? (
                        <T>No open Mac windows were found.</T>
                      ) : (
                        <T>
                          No open <Var>{activeProfile.name}</Var> windows were found.
                        </T>
                      )}
                    </p>
                    <p>
                      <T>
                        Open a workbook or toggle{" "}
                        <span className="font-medium text-foreground">Show all Mac windows</span> to
                        inspect other apps.
                      </T>
                    </p>
                  </div>
                ) : (
                  <div className="max-h-64 divide-y divide-border/50 overflow-y-auto">
                    {filteredDiscoveredTargets.map((target) => {
                      const role = classifyExcelTarget(target, activeProfile);
                      const alreadyAttached = connectedSessions.some(
                        (session) => session.target.id === target.id,
                      );
                      return (
                        <div
                          key={target.id}
                          className="flex items-center justify-between gap-2 px-3.5 py-2 hover:bg-muted/25"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-medium text-foreground">
                                {target.title || <T>(Untitled window)</T>}
                              </span>
                              {role === "inspector" ? (
                                <Badge variant="info" size="sm">
                                  <T>Inspector</T>
                                </Badge>
                              ) : null}
                            </div>
                            <div className="truncate text-2xs text-muted-foreground">
                              {target.app ?? target.bundleId ?? target.type}
                              {target.width && target.height
                                ? ` · ${target.width}×${target.height}`
                                : ""}
                            </div>
                          </div>
                          <Button
                            size="xs"
                            variant={alreadyAttached ? "secondary" : "outline"}
                            disabled={connecting}
                            onClick={async () => {
                              const ok = await attachTarget(target);
                              if (ok) setPickerOpen(false);
                            }}
                          >
                            {alreadyAttached ? <T>Focus</T> : <T>Attach</T>}
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {activeWorkbook ? (
                  <div className="flex justify-end border-t border-border/70 bg-muted/20 px-3 py-2">
                    <Button size="xs" variant="ghost-muted" onClick={() => setPickerOpen(false)}>
                      <T>Back to attached window</T>
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Resolve Window Conflict Modal */}
      <Dialog
        open={pendingConflict !== null}
        onOpenChange={(open) => {
          if (!open) setPendingConflict(null);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Resolve Window Conflict</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                <span className="font-medium text-foreground">
                  <Var>{pendingConflict?.target.title ?? gt`This window`}</Var>
                </span>{" "}
                is currently attached to another Cinderdeck thread.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-2">
              {pendingConflict?.conflicts.map((conflict) => (
                <div
                  key={conflict.session.sessionId}
                  className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs"
                >
                  <div className="font-medium text-foreground">
                    {conflict.threadTitle ?? conflict.threadId ?? <T>Another thread</T>}
                  </div>
                  <div className="text-muted-foreground">
                    <T>
                      Session <Var>{conflict.session.sessionId}</Var> ·{" "}
                      <Var>{conflict.session.target.title}</Var>
                    </T>
                  </div>
                </div>
              ))}
              <p className="text-xs text-muted-foreground">
                <T>
                  Taking over will detach the window from the other thread and attach it here.
                </T>
              </p>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button size="sm" variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <DialogAction
              size="sm"
              variant="default"
              disabled={resolvingConflict}
              onClick={() => void handleResolveConflict()}
            >
              {resolvingConflict ? <T>Switching...</T> : <T>Take Over Window</T>}
            </DialogAction>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
