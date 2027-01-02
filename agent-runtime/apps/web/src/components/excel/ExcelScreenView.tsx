import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  EXCEL_EXTERNAL_APP,
  resolveExternalAppProfiles,
  type DebugConflict,
  type DebugSession,
  type DebugTarget,
  type ExternalAppProfile,
  type MacPermissionsStatus,
} from "@t3tools/contracts/excel";
import type { SystemSettingsPane } from "@t3tools/contracts/ipc";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangle,
  AppWindow,
  Bug,
  Columns2,
  ExternalLink,
  FileSpreadsheet,
  Plug,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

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
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import {
  excelEnvironment,
  useExcelCanOperate,
  useExcelSessionsStream,
  useIsLocalExcelEnvironment,
} from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  classifyExcelTarget,
  EXCEL_BUNDLE_ID,
  type ExcelScreenViewMode,
  MAC_LOCAL_ENDPOINT,
  partitionExcelSessions,
  pickUnambiguousInspector,
} from "./excelHelpers";
import { ExcelQuickStrip } from "./ExcelQuickStrip";
import { selectThreadExcelUiState, useExcelSessionStore } from "./excelSessionStore";
import studioStyles from "./excelStudio.module.css";
import { ExcelWindowViewport } from "./ExcelWindowViewport";

interface PendingConflictState {
  readonly target: DebugTarget;
  readonly conflicts: ReadonlyArray<DebugConflict>;
}

export interface ExcelScreenViewProps {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly visible: boolean;
  readonly onOpenDoctor: () => void;
}

export function ExcelScreenView({
  threadRef,
  composerDraftTarget,
  visible,
  onOpenDoctor,
}: ExcelScreenViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const view = useOwnerWindow();
  const threadKey = scopedThreadKey(threadRef);
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const isLocalEnvironment = useIsLocalExcelEnvironment(threadRef.environmentId);
  const externalAppProfiles = useClientSettings((settings) => settings.externalAppProfiles);
  const profiles = resolveExternalAppProfiles(externalAppProfiles);
  const enabledProfiles = profiles.filter((profile) => profile.enabled);

  const uiState = useExcelSessionStore((state) =>
    selectThreadExcelUiState(state.byThreadKey, threadRef),
  );
  const setScreenView = useExcelSessionStore((state) => state.setScreenView);
  const setSelectedProfileId = useExcelSessionStore((state) => state.setSelectedProfileId);
  const setShowAllMacWindows = useExcelSessionStore((state) => state.setShowAllMacWindows);
  const setWorkbookSessionId = useExcelSessionStore((state) => state.setWorkbookSessionId);
  const setInspectorSessionId = useExcelSessionStore((state) => state.setInspectorSessionId);
  const setZoomMode = useExcelSessionStore((state) => state.setZoomMode);

  const activeProfile: ExternalAppProfile =
    enabledProfiles.find((profile) => profile.id === uiState.selectedProfileId) ??
    enabledProfiles[0] ??
    EXCEL_EXTERNAL_APP;
  const isExcelProfile = activeProfile.id === EXCEL_EXTERNAL_APP.id;

  const {
    sessions,
    permissions: streamPermissions,
    error: streamError,
    refresh: refreshSessionsStream,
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
  const [splitRatio, setSplitRatio] = useState(0.6);
  const [isWideSplit, setIsWideSplit] = useState(true);
  const [splitEl, setSplitEl] = useState<HTMLDivElement | null>(null);

  const [prevThreadKey, setPrevThreadKey] = useState(threadKey);
  if (prevThreadKey !== threadKey) {
    setPrevThreadKey(threadKey);
    setPolledPermissions(null);
    setDiscoveredTargets([]);
    setPickerOpen(false);
    setConnecting(false);
    setStatusMessage(null);
    setErrorMessage(null);
    setPendingConflict(null);
    setResolvingConflict(false);
  }

  const workbookImageRef = useRef<string | null>(null);
  const actionAbortRef = useRef<{
    readonly key: string;
    readonly controller: AbortController;
  } | null>(null);
  const splitDragCleanupRef = useRef<(() => void) | null>(null);

  const permissions = streamPermissions ?? polledPermissions;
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

  let activeView: ExcelScreenViewMode = uiState.screenView;
  if (activeView === "inspector" && !activeInspector) {
    activeView = "window";
  }
  if (activeView === "split" && (!activeWorkbook || !activeInspector)) {
    activeView = activeWorkbook ? "window" : activeInspector ? "inspector" : "window";
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks split container width to switch between horizontal and vertical layout
  useEffect(() => {
    if (!splitEl) return;
    return observeResize(splitEl, (entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      setIsWideSplit(width >= 720);
    });
  }, [splitEl]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages thread-scoped AbortController and split-drag listener cleanup on unmount
  useEffect(() => {
    const entry = { key: threadKey, controller: new AbortController() };
    actionAbortRef.current = entry;
    return () => {
      entry.controller.abort();
      if (actionAbortRef.current === entry) actionAbortRef.current = null;
      splitDragCleanupRef.current?.();
      splitDragCleanupRef.current = null;
    };
  }, [threadKey]);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks macOS screen/accessibility permissions on mount when stream has not delivered them yet
  useEffect(() => {
    if (streamPermissions !== null) return;
    const controller = new AbortController();
    void invokePermissionsCheck(threadRef.environmentId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setCheckingPermissions(false);
      if (result._tag === "Success") {
        setPolledPermissions(result.value);
      } else {
        const err = squashAtomCommandFailure(result);
        setErrorMessage(
          (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
            gt`Could not check macOS permissions.`,
        );
      }
    });
    return () => controller.abort();
  }, [threadRef.environmentId, streamPermissions, gt, resolve]);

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
    visible &&
    !pickerOpen &&
    activeWorkbook !== null &&
    (activeView === "window" || activeView === "split");
  const inspectorVisible =
    visible &&
    !pickerOpen &&
    activeInspector !== null &&
    (activeView === "inspector" || activeView === "split");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispatches pauseCapture/resumeCapture commands to the Mac helper when visibility changes
  useEffect(() => {
    const activeIdsList = connectedSessions.map((session) => session.sessionId);
    connectedSessionIdsRef.current = activeIdsList;
    const activeIds = new Set(activeIdsList);
    for (const key of pauseStateBySessionRef.current.keys()) {
      if (!activeIds.has(key)) pauseStateBySessionRef.current.delete(key);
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses active Mac helper capture on unmount to keep idle CPU near zero
  useEffect(() => {
    const environmentId = threadRef.environmentId;
    const threadId = threadRef.threadId;
    return () => {
      pauseAllOnUnmount(environmentId, threadId);
    };
  }, [threadRef.environmentId, threadRef.threadId]);

  const handleRecheckPermissions = () => {
    const signal = actionAbortRef.current?.controller.signal;
    setCheckingPermissions(true);
    setErrorMessage(null);
    void invokePermissionsCheck(threadRef.environmentId, signal).then((result) => {
      if (signal?.aborted) return;
      setCheckingPermissions(false);
      if (result._tag === "Success") {
        setPolledPermissions(result.value);
      } else {
        const err = squashAtomCommandFailure(result);
        setErrorMessage(
          (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
            gt`Could not check macOS permissions.`,
        );
      }
    });
  };

  const startSplitDrag = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!splitEl) return;
    event.preventDefault();
    splitDragCleanupRef.current?.();
    const rect = splitEl.getBoundingClientRect();
    const horizontal = isWideSplit;
    const dragView = splitEl.ownerDocument.defaultView ?? view;

    const onMove = (moveEvent: MouseEvent) => {
      const size = horizontal ? rect.width : rect.height;
      if (size <= 0) return;
      const offset = horizontal ? moveEvent.clientX - rect.left : moveEvent.clientY - rect.top;
      const next = Math.max(0.2, Math.min(0.8, offset / size));
      setSplitRatio(next);
    };
    const cleanup = () => {
      dragView.removeEventListener("mousemove", onMove);
      dragView.removeEventListener("mouseup", cleanup);
      if (splitDragCleanupRef.current === cleanup) splitDragCleanupRef.current = null;
    };
    splitDragCleanupRef.current = cleanup;
    dragView.addEventListener("mousemove", onMove);
    dragView.addEventListener("mouseup", cleanup);
  };

  const attachTarget = async (
    target: DebugTarget,
    allowConflictPrompt = true,
  ): Promise<boolean> => {
    if (!canOperate) return false;
    const signal = actionAbortRef.current?.controller.signal;
    setErrorMessage(null);
    const result = await attachCmd(
      {
        environmentId: threadRef.environmentId,
        input: {
          endpoint: MAC_LOCAL_ENDPOINT,
          targetId: target.id,
          threadId: threadRef.threadId,
        },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return false;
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
      const conflictResult = await conflictsCmd(
        {
          environmentId: threadRef.environmentId,
          input: {
            endpoint: MAC_LOCAL_ENDPOINT,
            targetId: target.id,
            threadId: threadRef.threadId,
          },
        },
        signal ? { signal } : undefined,
      );
      if (signal?.aborted) return false;
      if (conflictResult._tag === "Success" && conflictResult.value.length > 0) {
        setPendingConflict({ target, conflicts: conflictResult.value });
        return false;
      }
    }
    setErrorMessage(
      (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
        gt`Failed to attach to "${{ title: target.title }}".`,
    );
    return false;
  };

  const handleResolveConflict = async () => {
    if (!canOperate || !pendingConflict || resolvingConflict) return;
    const signal = actionAbortRef.current?.controller.signal;
    setResolvingConflict(true);
    setErrorMessage(null);
    for (const conflict of pendingConflict.conflicts) {
      await detachCmd(
        {
          environmentId: threadRef.environmentId,
          input: {
            sessionId: conflict.session.sessionId,
            ...(conflict.threadId ? { threadId: conflict.threadId } : {}),
          },
        },
        signal ? { signal } : undefined,
      );
      if (signal?.aborted) return;
    }
    const target = pendingConflict.target;
    setPendingConflict(null);
    await attachTarget(target, false);
    if (signal?.aborted) return;
    setResolvingConflict(false);
  };

  const handleOneClickConnect = async () => {
    if (!canOperate) return;
    const signal = actionAbortRef.current?.controller.signal;
    setConnecting(true);
    setErrorMessage(null);
    setStatusMessage(gt`Discovering Mac windows...`);

    const discoverResult = await discoverCmd(
      {
        environmentId: threadRef.environmentId,
        input: { endpoint: MAC_LOCAL_ENDPOINT },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;

    if (discoverResult._tag === "Failure") {
      const err = squashAtomCommandFailure(discoverResult);
      setConnecting(false);
      setStatusMessage(null);
      setErrorMessage(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Could not discover Mac windows. Check macOS permissions and helper availability.`,
      );
      return;
    }

    let targets = discoverResult.value;
    setDiscoveredTargets(targets);
    let workbookTargets = targets.filter(
      (target) => classifyExcelTarget(target, activeProfile) === "workbook",
    );

    if (workbookTargets.length === 0 && isExcelProfile) {
      setStatusMessage(gt`Launching Microsoft Excel...`);
      const openResult = await openAppCmd(
        {
          environmentId: threadRef.environmentId,
          input: {
            endpoint: MAC_LOCAL_ENDPOINT,
            bundleId: activeProfile.applicationFilter || EXCEL_BUNDLE_ID,
            threadId: threadRef.threadId,
          },
        },
        signal ? { signal } : undefined,
      );
      if (signal?.aborted) return;
      if (openResult._tag === "Failure") {
        const err = squashAtomCommandFailure(openResult);
        setConnecting(false);
        setStatusMessage(null);
        setErrorMessage(
          (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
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
      if (signal?.aborted) return;
      if (attached) {
        const inspector = pickUnambiguousInspector(targets, activeProfile);
        if (inspector) {
          setStatusMessage(gt`Attaching to Excel Web Inspector...`);
          await attachTarget(inspector);
          if (signal?.aborted) return;
        }
        setPickerOpen(false);
        setScreenView(threadRef, "window");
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
    const signal = actionAbortRef.current?.controller.signal;
    setConnecting(true);
    setErrorMessage(null);
    const result = await discoverCmd(
      {
        environmentId: threadRef.environmentId,
        input: { endpoint: MAC_LOCAL_ENDPOINT },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;
    setConnecting(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setErrorMessage(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Failed to refresh Mac windows.`,
      );
      return;
    }
    setDiscoveredTargets(result.value);
    setPickerOpen(true);
  };

  const handleDetach = async (sessionId: string) => {
    if (!canOperate) return;
    const signal = actionAbortRef.current?.controller.signal;
    setErrorMessage(null);
    const result = await detachCmd(
      {
        environmentId: threadRef.environmentId,
        input: {
          sessionId,
          threadId: threadRef.threadId,
        },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setErrorMessage(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Failed to detach window session.`,
      );
    }
  };

  const openSystemSettingsPane = (pane: SystemSettingsPane) => {
    setErrorMessage(null);
    if (!isLocalEnvironment) {
      setErrorMessage(
        gt`This session runs on a remote Mac. Open System Settings -> Privacy & Security on that Mac.`,
      );
      return;
    }
    const localApi = readLocalApi();
    if (!localApi) {
      setErrorMessage(gt`Open macOS System Settings -> Privacy & Security on your Mac.`);
      return;
    }
    void localApi.shell.openSystemSettings(pane).catch(() => {
      setErrorMessage(
        gt`Couldn't open System Settings automatically. Open System Settings -> Privacy & Security on your Mac.`,
      );
    });
  };

  const filteredDiscoveredTargets = uiState.showAllMacWindows
    ? discoveredTargets
    : discoveredTargets.filter((target) => classifyExcelTarget(target, activeProfile) !== "other");

  const hasPermissionIssue =
    permissions !== null &&
    (!permissions.helperAvailable || !permissions.screenRecording || !permissions.accessibility);

  const screenModes: Array<{
    readonly id: ExcelScreenViewMode;
    readonly label: string;
    readonly icon: typeof AppWindow;
  }> = [
    { id: "window", label: msg("Window"), icon: AppWindow },
    ...(activeInspector ? [{ id: "inspector" as const, label: msg("Inspector"), icon: Bug }] : []),
    ...(activeWorkbook && activeInspector
      ? [{ id: "split" as const, label: msg("Split"), icon: Columns2 }]
      : []),
  ];

  const inspectorViewportLabel = activeInspector
    ? gt`Inspector · ${{ title: activeInspector.target.title }}`
    : undefined;

  const workbookQuickStrip =
    isExcelProfile && activeWorkbook ? (
      <ExcelQuickStrip
        threadRef={threadRef}
        composerDraftTarget={composerDraftTarget}
        sessionId={activeWorkbook.sessionId}
        latestImageRef={workbookImageRef}
        onOpenDoctor={onOpenDoctor}
      />
    ) : undefined;

  const primarySplitBasis = `${Math.round(splitRatio * 1000) / 10}%`;
  const secondarySplitBasis = `${Math.round((1 - splitRatio) * 1000) / 10}%`;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
      {/* Screen sub-toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/25 px-2.5 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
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

          {screenModes.length > 1 ? (
            <div
              role="group"
              aria-label={gt`Screen layout`}
              className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
            >
              {screenModes.map((mode) => {
                const Icon = mode.icon;
                const active = activeView === mode.id && !pickerOpen;
                return (
                  <button
                    key={mode.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setPickerOpen(false);
                      setScreenView(threadRef, mode.id);
                    }}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-sm px-2 py-0.5 text-xs font-medium transition-colors",
                      active
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3" />
                    <span>{resolve(mode.label)}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        <Button
          size="xs"
          variant="outline"
          disabled={connecting}
          onClick={() => void handleRefreshWindows()}
          aria-label={gt`Pick or switch Mac window`}
        >
          <RefreshCw className="size-3" />
          <T>Windows</T>
        </Button>
      </div>

      {/* macOS Screen Recording & Accessibility Banner */}
      {hasPermissionIssue && permissions ? (
        <div className="border-b border-border/60 p-2.5">
          <Alert variant="warning" size="compact">
            <ShieldAlert className="size-4" />
            <AlertTitle>
              <T>macOS permissions needed for window mirror</T>
            </AlertTitle>
            <AlertDescription>
              {!permissions.helperAvailable ? (
                <p>
                  {permissions.helperError ? (
                    <T>
                      Native Mac capture helper is unavailable: <Var>{permissions.helperError}</Var>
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
                    onClick={() => openSystemSettingsPane("screen-recording")}
                  >
                    <ExternalLink className="size-3" />
                    <T>Open Screen Recording Settings</T>
                  </Button>
                ) : null}
                {!permissions.accessibility ? (
                  <Button
                    size="micro"
                    variant="warning-outline"
                    onClick={() => openSystemSettingsPane("accessibility")}
                  >
                    <ExternalLink className="size-3" />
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
                <RefreshCw className="size-3" />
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
              <T>Excel window mirror error</T>
            </AlertTitle>
            <AlertDescription>{errorMessage ?? streamError}</AlertDescription>
            <AlertAction>
              {streamError ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setErrorMessage(null);
                    refreshSessionsStream();
                  }}
                >
                  <RefreshCw className="size-3" />
                  <T>Retry</T>
                </Button>
              ) : null}
              {errorMessage ? (
                <Button size="xs" variant="ghost-muted" onClick={() => setErrorMessage(null)}>
                  <T>Dismiss</T>
                </Button>
              ) : null}
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {/* Window mirror / Split / Picker body */}
      {activeView === "split" && activeWorkbook && activeInspector && !pickerOpen ? (
        <div
          ref={setSplitEl}
          className={studioStyles.splitContainer}
          data-orientation={isWideSplit ? "horizontal" : "vertical"}
        >
          <div
            className={studioStyles.splitPane}
            style={{ flex: `0 0 calc(${primarySplitBasis} - 3px)` }}
          >
            <ExcelWindowViewport
              key={activeWorkbook.sessionId}
              threadRef={threadRef}
              session={activeWorkbook}
              visible={workbookVisible}
              capturePaused={!workbookVisible}
              zoomMode={uiState.zoomMode}
              onZoomModeChange={(mode) => setZoomMode(threadRef, mode)}
              onDetach={(id) => void handleDetach(id)}
              onReconnect={() => void handleRefreshWindows()}
              latestImageRef={workbookImageRef}
              quickActions={workbookQuickStrip}
              compact
            />
          </div>
          <div
            role="separator"
            aria-orientation={isWideSplit ? "vertical" : "horizontal"}
            aria-label={gt`Resize split view`}
            aria-valuenow={Math.round(splitRatio * 100)}
            aria-valuemin={20}
            aria-valuemax={80}
            tabIndex={0}
            className={studioStyles.splitDivider}
            onMouseDown={startSplitDrag}
            onDoubleClick={() => setSplitRatio(0.6)}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                event.preventDefault();
                setSplitRatio((r) => Math.max(0.2, Number((r - 0.05).toFixed(2))));
              } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                event.preventDefault();
                setSplitRatio((r) => Math.min(0.8, Number((r + 0.05).toFixed(2))));
              } else if (event.key === "Home") {
                event.preventDefault();
                setSplitRatio(0.6);
              }
            }}
          />
          <div
            className={studioStyles.splitPane}
            style={{ flex: `0 0 calc(${secondarySplitBasis} - 3px)` }}
          >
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
              onReconnect={() => void handleRefreshWindows()}
              compact
            />
          </div>
        </div>
      ) : activeView === "inspector" && activeInspector && !pickerOpen ? (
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
          onReconnect={() => void handleRefreshWindows()}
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
          onReconnect={() => void handleRefreshWindows()}
          latestImageRef={workbookImageRef}
          quickActions={workbookQuickStrip}
        />
      ) : (
        <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-y-auto p-4">
          <div className="w-full max-w-md space-y-4">
            <div className="space-y-3 rounded-xl border border-border bg-card p-5 text-center">
              <div className="mx-auto flex size-10 items-center justify-center rounded-xl bg-success/10 text-success">
                <FileSpreadsheet className="size-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-foreground">
                  <T>
                    Mirror <Var>{activeProfile.name}</Var> window
                  </T>
                </h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  <T>
                    Stream and control your Mac window directly inside Cinderdeck, with optional
                    side-by-side Web Inspector.
                  </T>
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <Button
                  size="sm"
                  variant="default"
                  disabled={connecting || !canOperate}
                  onClick={() => void handleOneClickConnect()}
                >
                  <Plug className="size-3.5" />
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
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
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
                              <span
                                className="truncate text-xs font-medium text-foreground"
                                dir="auto"
                              >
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
                            disabled={connecting || !canOperate}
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
                <span className="font-medium text-foreground" dir="auto">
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
                  <div className="text-muted-foreground" dir="auto">
                    <T>
                      Session <Var>{conflict.session.sessionId}</Var> ·{" "}
                      <Var>{conflict.session.target.title}</Var>
                    </T>
                  </div>
                </div>
              ))}
              <p className="text-xs text-muted-foreground">
                <T>Taking over will detach the window from the other thread and attach it here.</T>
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
              disabled={resolvingConflict || !canOperate}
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
