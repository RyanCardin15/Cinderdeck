import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  LayersIcon,
  StethoscopeIcon,
  Table2Icon,
  TerminalIcon,
  WrenchIcon,
} from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import type { DraftId } from "~/composerDraftStore";
import { cn } from "~/lib/utils";

import { ExcelConsolePanel } from "./ExcelConsolePanel";
import type { ExcelAddinSubTab } from "./excelHelpers";
import { ExcelPerformanceDashboard } from "./ExcelPerformanceDashboard";
import { ExcelProbeSetupWizard } from "./ExcelProbeSetupWizard";
import { ExcelTelemetryPanel } from "./ExcelTelemetryPanel";
import { ExcelWorkbookPanel } from "./ExcelWorkbookPanel";
import { selectExcelStudioThread, useExcelStudioStore } from "./useExcelStudioStore";

const ADDIN_SUB_TABS: ReadonlyArray<{
  readonly id: ExcelAddinSubTab;
  readonly label: string;
  readonly icon: typeof LayersIcon;
}> = [
  { id: "telemetry", label: msg("Office & Net"), icon: LayersIcon },
  { id: "performance", label: msg("Performance"), icon: ActivityIcon },
  { id: "console", label: msg("Console"), icon: TerminalIcon },
  { id: "workbook", label: msg("Probe Workbook"), icon: Table2Icon },
  { id: "setup", label: msg("Setup"), icon: WrenchIcon },
];

export interface ExcelAddinViewProps {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly workspaceRoot: string | undefined;
  readonly visible: boolean;
  readonly activeSubTab: ExcelAddinSubTab;
  readonly sessionId?: string | undefined;
  readonly onSelectSubTab: (subTab: ExcelAddinSubTab) => void;
  readonly onOpenDoctor: () => void;
}

export function ExcelAddinView({
  threadRef,
  composerDraftTarget,
  workspaceRoot,
  visible,
  activeSubTab,
  sessionId,
  onSelectSubTab,
  onOpenDoctor,
}: ExcelAddinViewProps) {
  const gt = useGT();
  const resolve = useMessages();

  const unreadErrors = useExcelStudioStore(
    (state) => selectExcelStudioThread(state, threadRef).unreadErrors,
  );
  const probeArmed = useExcelStudioStore(
    (state) => selectExcelStudioThread(state, threadRef).status?.armed === true,
  );
  const hasTelemetryIssue = useExcelStudioStore((state) =>
    Boolean(
      selectExcelStudioThread(state, threadRef).diagnostics?.findings.some(
        (f) => f.severity === "error" || f.severity === "warning",
      ),
    ),
  );

  const handleSelect = (subTab: ExcelAddinSubTab) => {
    onSelectSubTab(subTab);
    if (subTab === "console") {
      useExcelStudioStore.getState().clearUnreadErrors(threadRef);
    }
  };

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % ADDIN_SUB_TABS.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + ADDIN_SUB_TABS.length) % ADDIN_SUB_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = ADDIN_SUB_TABS.length - 1;
    if (nextIndex < 0) return;
    const nextTab = ADDIN_SUB_TABS[nextIndex];
    if (!nextTab) return;
    event.preventDefault();
    handleSelect(nextTab.id);
    const tabs =
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[nextIndex]?.focus();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border bg-muted/25 px-2.5 py-1.5">
        <div
          role="tablist"
          aria-label={gt`Add-in developer views`}
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
        >
          {ADDIN_SUB_TABS.map((tab, index) => {
            const Icon = tab.icon;
            const isActive = activeSubTab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                type="button"
                tabIndex={isActive ? 0 : -1}
                aria-selected={isActive}
                onClick={() => handleSelect(tab.id)}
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
                {tab.id === "console" && unreadErrors > 0 ? (
                  <Badge variant="error" size="sm">
                    {unreadErrors > 99 ? "99+" : unreadErrors}
                  </Badge>
                ) : null}
                {tab.id === "telemetry" && hasTelemetryIssue ? (
                  <span className="size-1.5 rounded-full bg-warning" aria-hidden />
                ) : null}
                {tab.id === "performance" && probeArmed ? (
                  <span className="size-1.5 rounded-full bg-success" aria-hidden />
                ) : null}
              </button>
            );
          })}
        </div>

        <Button
          size="xs"
          variant="ghost"
          aria-label={gt`Excel Setup Doctor`}
          onClick={onOpenDoctor}
        >
          <StethoscopeIcon className="size-3" />
          <T>Doctor</T>
        </Button>
      </div>

      {activeSubTab === "telemetry" ? (
        <ExcelTelemetryPanel
          threadRef={threadRef}
          composerDraftTarget={composerDraftTarget}
          visible={visible && activeSubTab === "telemetry"}
          onOpenDoctor={onOpenDoctor}
        />
      ) : activeSubTab === "performance" ? (
        <ExcelPerformanceDashboard
          threadRef={threadRef}
          composerDraftTarget={composerDraftTarget}
          visible={visible && activeSubTab === "performance"}
          sessionId={sessionId}
          workspaceRoot={workspaceRoot}
          onOpenSetup={() => handleSelect("setup")}
        />
      ) : activeSubTab === "console" ? (
        <ExcelConsolePanel
          threadRef={threadRef}
          composerDraftTarget={composerDraftTarget}
          visible={visible && activeSubTab === "console"}
          onOpenDoctor={onOpenDoctor}
        />
      ) : activeSubTab === "workbook" ? (
        <ExcelWorkbookPanel
          threadRef={threadRef}
          composerDraftTarget={composerDraftTarget}
          visible={visible && activeSubTab === "workbook"}
          onOpenDoctor={onOpenDoctor}
        />
      ) : (
        <ExcelProbeSetupWizard
          threadRef={threadRef}
          composerDraftTarget={composerDraftTarget}
          workspaceRoot={workspaceRoot}
          onSetupComplete={() => handleSelect("performance")}
        />
      )}
    </div>
  );
}
