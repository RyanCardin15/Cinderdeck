import { scopedProjectKey, scopeProjectRef } from "@cinderdeck/client-runtime/environment";
import { GitBranchIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useProjects } from "~/state/entities";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { AgenticGraphPanel, type OptimizationDispatchMeta } from "./AgenticGraphPanel";

export function AgentGraphPage() {
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const activeProjects = projects.filter((project) => project.archivedAt == null);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);

  const selectedProject =
    (selectedProjectKey
      ? activeProjects.find(
          (project) =>
            scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) ===
            selectedProjectKey,
        )
      : undefined) ??
    activeProjects[0] ??
    null;

  const launchInNewChat = async (prompt: string, meta: OptimizationDispatchMeta) => {
    if (!selectedProject || launching) return;
    setLaunching(true);
    try {
      const opened = await handleNewThread(
        scopeProjectRef(selectedProject.environmentId, selectedProject.id),
        { prompt },
      );
      if (opened) {
        toastManager.add({
          type: "success",
          title: meta.presetId?.startsWith("create:")
            ? "Opened new chat with scaffold brief"
            : "Opened new chat with optimization brief",
          description: meta.title,
        });
      }
    } finally {
      setLaunching(false);
    }
  };

  return (
    <SidebarInset className="flex h-dvh min-h-0 flex-col overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron}>
        <div className="flex min-w-0 flex-1 items-center gap-2.5 [-webkit-app-region:no-drag]">
          <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="truncate font-medium text-foreground text-sm">Agent graph</h1>
          {activeProjects.length > 0 && selectedProject ? (
            <label className="ml-2 inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <span className="sr-only">Project</span>
              <select
                aria-label="Select project to visualize"
                className="h-7 max-w-64 rounded-md border border-border bg-card px-2 text-foreground text-xs outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                value={scopedProjectKey(
                  scopeProjectRef(selectedProject.environmentId, selectedProject.id),
                )}
                onChange={(event) => setSelectedProjectKey(event.target.value)}
              >
                {activeProjects.map((project) => {
                  const key = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
                  return (
                    <option key={key} value={key}>
                      {project.title}
                    </option>
                  );
                })}
              </select>
            </label>
          ) : null}
        </div>
      </WorkspacePageHeader>

      {selectedProject ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <AgenticGraphPanel
            key={`${selectedProject.environmentId}:${selectedProject.workspaceRoot}`}
            environmentId={selectedProject.environmentId}
            cwd={selectedProject.workspaceRoot}
            mode="workspace"
            onSendOptimization={launchInNewChat}
            sendPending={launching}
          />
        </div>
      ) : (
        <Empty className="flex-1">
          <EmptyHeader className="max-w-md">
            <EmptyTitle>No projects open</EmptyTitle>
            <EmptyDescription>
              Open a project in Cinderdeck to visualize its agentic graphs, cyclic loops, skills,
              rules, hooks, and MCP servers.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </SidebarInset>
  );
}
