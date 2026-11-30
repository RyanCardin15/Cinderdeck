import type { EnvironmentId } from "@cinderdeck/contracts";
import type {
  AgenticFinding,
  AgenticGraphNode,
  AgenticGraphSnapshot,
  AgenticNodeKind,
  AgenticNodeScope,
} from "@cinderdeck/contracts/deckhand/agenticGraph";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  GitBranch,
  Info,
  Layers,
  List,
  Plus,
  RefreshCw,
  Repeat,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  Wand2,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { scanAgenticGraph } from "../../deckhand/agenticGraphState";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  AgenticGraphCanvas,
  formatUnifiedCardHeader,
  formatUnifiedInlineName,
  NODE_KIND_META,
} from "./AgenticGraphCanvas";
import {
  buildCreationPrompt,
  CREATION_BLUEPRINTS,
  normalizeSlug,
  targetPathExistsInSnapshot,
  type BackpressureCheck,
  type CreationConfig,
  type CreationRuntime,
} from "./creationTemplates";
import {
  buildOptimizationPrompt,
  compareFindingsBySeverity,
  expandSelectedNodeIds,
  getPresetById,
  rankPresetsForSelection,
  type OptimizationPreset,
} from "./optimizationPresets";
import styles from "./agenticGraph.module.css";

type ViewMode = "topology" | "loops" | "inventory";
type DockTab = "inspect" | "optimize" | "create";
type InventorySortKey = "artifact" | "kind" | "size" | "health";
type SortDir = "asc" | "desc";

const VIEW_MODES: readonly ViewMode[] = ["topology", "loops", "inventory"];
const DOCK_TABS: readonly DockTab[] = ["inspect", "optimize", "create"];

const BACKPRESSURE_OPTIONS: ReadonlyArray<{
  readonly id: BackpressureCheck;
  readonly label: string;
}> = [
  { id: "tests", label: "Tests" },
  { id: "typecheck", label: "Typecheck" },
  { id: "lint", label: "Linter" },
  { id: "structured-evaluator", label: "Structured Eval" },
];

function formatFixPresetLabel(presetId: string): string {
  const preset = getPresetById(presetId);
  return preset ? `Fix: ${preset.shortLabel}` : "Fix with preset";
}

function isUnsafeTargetPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("~") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return true;
  }
  return trimmed.split(/[\\/]+/).some((seg) => seg === "..");
}

function defaultCapForBlueprint(blueprintId: string): number {
  if (blueprintId === "deterministic-stop-hook") return 2;
  if (blueprintId === "ralph-disk-loop") return 10;
  return 5;
}

function capPresetsForBlueprint(blueprintId: string): readonly number[] {
  if (blueprintId === "deterministic-stop-hook") return [1, 2, 3];
  if (blueprintId === "ralph-disk-loop") return [5, 10, 20];
  return [3, 5, 8];
}

const RUNTIME_LABELS: Record<CreationRuntime, string> = {
  typescript: "TypeScript",
  python: "Python",
  bash: "Bash",
  markdown: "Markdown",
  json: "JSON",
};

const SCOPE_LABELS: Record<AgenticNodeScope, string> = {
  "always-on": "Always-on",
  "glob-scoped": "Glob-scoped",
  "on-demand": "On-demand",
  lifecycle: "Lifecycle",
  runtime: "Runtime",
};

const FILTER_KINDS: readonly AgenticNodeKind[] = [
  "graph",
  "loop",
  "skill",
  "rule",
  "agent",
  "hook",
  "mcp",
  "workflow",
  "command",
];

export interface OptimizationDispatchMeta {
  readonly title: string;
  readonly presetId: string | null;
  readonly nodeIds: readonly string[];
  readonly filePaths: readonly string[];
}

export interface AgenticGraphPanelProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly mode?: "embedded" | "workspace";
  readonly workspaceMutationId?: string | number | null;
  readonly initialSnapshot?: AgenticGraphSnapshot | null;
  readonly initialViewMode?: ViewMode;
  readonly initialDockTab?: DockTab;
  readonly initialSelectedIds?: readonly string[];
  readonly onOpenFile?: ((relativePath: string, line?: number) => void) | undefined;
  readonly onStageOptimization?: (
    prompt: string,
    meta: OptimizationDispatchMeta,
  ) => void | boolean | Promise<void | boolean>;
  readonly onSendOptimization?: (
    prompt: string,
    meta: OptimizationDispatchMeta,
  ) => void | Promise<void>;
  readonly sendActionLabel?: string;
  readonly stageActionLabel?: string;
  readonly sendPending?: boolean;
}

function healthColor(score: number): string {
  if (score >= 80) return "var(--deck-success)";
  if (score >= 55) return "var(--deck-warning)";
  return "var(--deck-danger)";
}

function HealthScoreRing({
  score,
  onClick,
}: {
  readonly score: number;
  readonly onClick: () => void;
}) {
  const radius = 15;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, score));
  const offset = circumference - (clamped / 100) * circumference;
  const stroke = healthColor(clamped);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={styles.healthRing}
            aria-label={`Health score ${clamped} out of 100: click to inspect architecture diagnostics`}
            onClick={onClick}
          />
        }
      >
        <svg width={38} height={38} viewBox="0 0 38 38" aria-hidden="true">
          <circle cx={19} cy={19} r={radius} fill="none" stroke="var(--border)" strokeWidth={3.5} />
          <circle
            cx={19}
            cy={19}
            r={radius}
            fill="none"
            stroke={stroke}
            strokeWidth={3.5}
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            strokeLinecap="round"
            transform="rotate(-90 19 19)"
          />
        </svg>
        <span className={styles.healthRingValue} style={{ color: stroke }}>
          {clamped}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="bottom">
        Architecture health: {clamped}/100: click to view diagnostics
      </TooltipPopup>
    </Tooltip>
  );
}

function formatScopeLabel(scope: AgenticNodeScope | undefined): string {
  return scope ? SCOPE_LABELS[scope] : "Runtime";
}

function formatEdgeLabel(label: string, isCycle: boolean): string {
  if (!isCycle) return label;
  return label.includes("↻") ? label : `${label} ↻`;
}

function formatBackpressureSignals(signals: readonly string[]): string {
  const labels: Record<string, string> = {
    "test-suite": "Tests",
    typecheck: "Typecheck",
    linter: "Lint",
    "structured-evaluator": "Structured Eval",
    "verification-gate": "Verification Gate",
  };
  return signals.map((s) => labels[s] ?? s).join(" · ");
}

function basenameOf(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

export function AgenticGraphPanel({
  environmentId,
  cwd,
  mode = "embedded",
  workspaceMutationId = null,
  initialSnapshot = null,
  initialViewMode = "topology",
  initialDockTab = "inspect",
  initialSelectedIds,
  onOpenFile,
  onStageOptimization,
  onSendOptimization,
  sendActionLabel,
  stageActionLabel,
  sendPending = false,
}: AgenticGraphPanelProps) {
  const idPrefix = useId();
  const runScan = useAtomCommand(scanAgenticGraph, { reportFailure: false });
  const [snapshot, setSnapshot] = useState<AgenticGraphSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState(initialSnapshot === null);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>(initialViewMode);
  const [dockTab, setDockTab] = useState<DockTab>(initialDockTab);
  const [search, setSearch] = useState("");
  const [activeKinds, setActiveKinds] = useState<ReadonlySet<AgenticNodeKind>>(new Set());
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(initialSelectedIds ?? []),
  );
  const [hoveredNeighborId, setHoveredNeighborId] = useState<string | null>(null);
  const [showLoopsCanvas, setShowLoopsCanvas] = useState(true);
  const [inventorySort, setInventorySort] = useState<{
    readonly key: InventorySortKey;
    readonly dir: SortDir;
  }>({ key: "health", dir: "desc" });
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [showAllPresets, setShowAllPresets] = useState(false);
  const [customInstruction, setCustomInstruction] = useState("");
  const [showPromptPreview, setShowPromptPreview] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedExcerpt, setCopiedExcerpt] = useState(false);
  const [stagedFlash, setStagedFlash] = useState(false);

  // Create Helper state
  const [blueprintId, setBlueprintId] = useState<string>(CREATION_BLUEPRINTS[0]!.id);
  const [createName, setCreateName] = useState<string>(CREATION_BLUEPRINTS[0]!.defaultName);
  const [createRuntime, setCreateRuntime] = useState<CreationRuntime>(
    CREATION_BLUEPRINTS[0]!.defaultRuntime,
  );
  const [createPathOverride, setCreatePathOverride] = useState<string | null>(null);
  const [createGoal, setCreateGoal] = useState<string>("");
  const [createMaxIterations, setCreateMaxIterations] = useState<number>(5);
  const [customCapOpen, setCustomCapOpen] = useState<boolean>(false);
  const [customCapDraft, setCustomCapDraft] = useState<string>("5");
  const [createBackpressure, setCreateBackpressure] = useState<ReadonlySet<BackpressureCheck>>(
    () => new Set(["tests", "typecheck", "structured-evaluator"]),
  );
  const [createHitlGate, setCreateHitlGate] = useState<boolean>(true);
  const [showScaffoldPreview, setShowScaffoldPreview] = useState<boolean>(true);
  const [previewFileIndex, setPreviewFileIndex] = useState<number>(0);
  const [copiedScaffold, setCopiedScaffold] = useState<boolean>(false);

  const scanEpochRef = useRef(0);
  const hasScannedOnceRef = useRef(initialSnapshot !== null);
  const lastMutationIdRef = useRef<string | number | null>(workspaceMutationId);

  const performScan = async () => {
    if (!cwd.trim()) return;
    const epoch = ++scanEpochRef.current;
    setLoading(true);
    setError(null);
    const result = await runScan({
      environmentId,
      input: { cwd, includeContentPreview: true },
    });
    if (epoch !== scanEpochRef.current) return;
    setLoading(false);
    hasScannedOnceRef.current = true;
    if (result._tag === "Success") {
      setSnapshot(result.value);
      setSelectedIds((prev) => {
        const validIds = new Set(result.value.nodes.map((n) => n.id));
        const kept = [...prev].filter((id) => validIds.has(id));
        return new Set(kept);
      });
    } else {
      const failure = Option.getOrNull(Cause.findErrorOption(result.cause));
      setError(
        failure && typeof failure === "object" && "message" in failure
          ? String(failure.message)
          : "Unable to scan this repository for agentic graphs and skills.",
      );
    }
  };

  // oxlint-disable-next-line cinderdeck/no-unreasoned-state-sync -- fetches workspace agentic graph snapshot over RPC on mount and debounced workspace mutations
  useEffect(() => {
    if (initialSnapshot || !cwd.trim()) return;
    const isMutationRescan =
      hasScannedOnceRef.current && lastMutationIdRef.current !== workspaceMutationId;
    lastMutationIdRef.current = workspaceMutationId;
    let cancelled = false;
    const delayMs = isMutationRescan ? 350 : 0;
    const timer = window.setTimeout(() => {
      const epoch = ++scanEpochRef.current;
      void runScan({
        environmentId,
        input: { cwd, includeContentPreview: true },
      }).then((result) => {
        if (cancelled || epoch !== scanEpochRef.current) return;
        hasScannedOnceRef.current = true;
        setLoading(false);
        if (result._tag === "Success") {
          setError(null);
          setSnapshot(result.value);
          setSelectedIds((prev) => {
            const validIds = new Set(result.value.nodes.map((n) => n.id));
            return new Set([...prev].filter((id) => validIds.has(id)));
          });
        } else {
          const failure = Option.getOrNull(Cause.findErrorOption(result.cause));
          setError(
            failure && typeof failure === "object" && "message" in failure
              ? String(failure.message)
              : "Unable to scan this repository for agentic graphs and skills.",
          );
        }
      });
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cwd, environmentId, initialSnapshot, runScan, workspaceMutationId]);

  const nodeById = new Map((snapshot?.nodes ?? []).map((n) => [n.id, n]));
  const findingsById = new Map((snapshot?.findings ?? []).map((f) => [f.id, f]));

  /** Returns all severity-sorted findings affecting a node (expanding graph/workflow containers to child loops). */
  const getNodeFindings = (node: AgenticGraphNode): readonly AgenticFinding[] => {
    if (!snapshot) return [];
    const expanded = expandSelectedNodeIds([node], snapshot.nodes);
    return snapshot.findings
      .filter((f) => f.nodeIds.some((id) => expanded.has(id)))
      .toSorted(compareFindingsBySeverity);
  };

  // Precomputed container-expanded findings map passed into canvas so Topology, Loops, and Inventory stay 100% consistent
  const resolvedNodeFindingsById = (() => {
    const map = new Map<string, readonly AgenticFinding[]>();
    if (!snapshot) return map;
    for (const node of snapshot.nodes) {
      map.set(node.id, getNodeFindings(node));
    }
    return map;
  })();

  // Scope base nodes per view so Loops view & filter chips stay 100% consistent
  const baseNodesForView = (() => {
    if (!snapshot) return [];
    if (viewMode !== "loops") return snapshot.nodes;
    const loopRelatedIds = new Set<string>();
    const cyclicParentGraphIds = new Set<string>();
    for (const node of snapshot.nodes) {
      if (node.kind === "loop" || Boolean(node.loopMeta)) {
        loopRelatedIds.add(node.id);
        if (node.parentGraphId) {
          loopRelatedIds.add(node.parentGraphId);
          cyclicParentGraphIds.add(node.parentGraphId);
        }
        for (const cycId of node.loopMeta?.cycleNodeIds ?? []) {
          loopRelatedIds.add(cycId);
        }
      }
    }
    // Include sibling graph-node steps (START, END, HITL approval nodes) belonging to cyclic graphs
    for (const node of snapshot.nodes) {
      if (
        node.kind === "graph-node" &&
        node.parentGraphId &&
        cyclicParentGraphIds.has(node.parentGraphId)
      ) {
        loopRelatedIds.add(node.id);
      }
    }
    for (const edge of snapshot.edges) {
      if (edge.isCycle || edge.kind === "loop-back") {
        loopRelatedIds.add(edge.source);
        loopRelatedIds.add(edge.target);
      } else if (edge.kind === "intercepts" && loopRelatedIds.has(edge.target)) {
        loopRelatedIds.add(edge.source);
      }
    }
    if (loopRelatedIds.size === 0) {
      for (const node of snapshot.nodes) {
        if (node.kind === "graph" || node.kind === "workflow") loopRelatedIds.add(node.id);
      }
    }
    return snapshot.nodes.filter((n) => loopRelatedIds.has(n.id));
  })();

  // Filter nodes & edges by mutually exclusive kind chips and search
  const { visibleNodes, visibleEdges } = (() => {
    if (!snapshot) return { visibleNodes: [], visibleEdges: [] };
    const needle = search.trim().toLowerCase();

    const filtered = baseNodesForView.filter((node) => {
      if (activeKinds.size > 0) {
        const effectiveKind: AgenticNodeKind = node.kind === "graph-node" ? "graph" : node.kind;
        if (!activeKinds.has(node.kind) && !activeKinds.has(effectiveKind)) {
          return false;
        }
      }
      if (!needle) return true;
      return (
        node.label.toLowerCase().includes(needle) ||
        (node.filePath?.toLowerCase().includes(needle) ?? false) ||
        (node.framework?.toLowerCase().includes(needle) ?? false) ||
        (node.description?.toLowerCase().includes(needle) ?? false) ||
        node.tags.some((t) => t.toLowerCase().includes(needle))
      );
    });

    const visibleSet = new Set(filtered.map((n) => n.id));
    const filteredEdges = snapshot.edges.filter(
      (edge) => visibleSet.has(edge.source) && visibleSet.has(edge.target),
    );
    return { visibleNodes: filtered, visibleEdges: filteredEdges };
  })();

  // Sorted inventory rows
  const sortedInventoryNodes = (() => {
    const dir = inventorySort.dir === "asc" ? 1 : -1;
    const severityScore = (node: AgenticGraphNode): number => {
      const list = getNodeFindings(node);
      const crit = list.filter((f) => f.severity === "critical").length;
      const warn = list.filter((f) => f.severity === "warning").length;
      const info = list.filter((f) => f.severity === "info").length;
      return crit * 100 + warn * 10 + info;
    };
    return [...visibleNodes].sort((a, b) => {
      switch (inventorySort.key) {
        case "artifact":
          return a.label.localeCompare(b.label) * dir;
        case "kind":
          return a.kind.localeCompare(b.kind) * dir || a.label.localeCompare(b.label);
        case "size":
          return ((a.metrics.estimatedTokens ?? 0) - (b.metrics.estimatedTokens ?? 0)) * dir;
        case "health": {
          const diff = (severityScore(a) - severityScore(b)) * dir;
          return diff !== 0 ? diff : a.label.localeCompare(b.label);
        }
      }
    });
  })();

  // Keep Select All checkbox indeterminate state synced cleanly via callback ref (works across viewMode remounts)
  const allVisibleSelected =
    visibleNodes.length > 0 && visibleNodes.every((n) => selectedIds.has(n.id));
  const someVisibleSelected =
    visibleNodes.some((n) => selectedIds.has(n.id)) && !allVisibleSelected;
  const setSelectAllCheckboxRef = (el: HTMLInputElement | null) => {
    if (el) el.indeterminate = someVisibleSelected;
  };

  // Filter loop cards in Loops view to respect search & active kind filters (including parent graph matches)
  const visibleLoopSummaries = (() => {
    if (!snapshot) return [];
    const visibleSet = new Set(visibleNodes.map((n) => n.id));
    if (search.trim() === "" && activeKinds.size === 0) return snapshot.loops;
    return snapshot.loops.filter((l) => {
      if (visibleSet.has(l.nodeId)) return true;
      const loopNode = nodeById.get(l.nodeId);
      return Boolean(loopNode?.parentGraphId && visibleSet.has(loopNode.parentGraphId));
    });
  })();

  const selectedNodes = [...selectedIds]
    .map((id) => nodeById.get(id))
    .filter((n): n is AgenticGraphNode => n !== undefined);

  const primarySelectedNode = selectedNodes[0] ?? null;

  const rankedPresets = rankPresetsForSelection(
    selectedNodes,
    snapshot?.findings ?? [],
    snapshot?.nodes,
  );

  const findingRecommendedPresetIds = (() => {
    const ids = new Set<string>();
    const expanded = expandSelectedNodeIds(selectedNodes, snapshot?.nodes);
    for (const f of snapshot?.findings ?? []) {
      if (expanded.size === 0 || f.nodeIds.some((id) => expanded.has(id))) {
        ids.add(f.recommendedPresetId);
      }
    }
    return ids;
  })();

  const activePreset: OptimizationPreset | null = (() => {
    if (selectedPresetId) {
      return getPresetById(selectedPresetId) ?? rankedPresets[0] ?? null;
    }
    return rankedPresets[0] ?? null;
  })();

  const displayedPresets = (() => {
    if (showAllPresets) return rankedPresets;
    const top = rankedPresets.slice(0, 4);
    if (activePreset && !top.some((p) => p.id === activePreset.id)) {
      return [...top.slice(0, 3), activePreset];
    }
    return top;
  })();

  const compiledPrompt = (() => {
    if (!snapshot) return "";
    return buildOptimizationPrompt({
      snapshot,
      selectedNodes,
      preset: activePreset,
      customInstruction,
    });
  })();

  const dispatchMeta: OptimizationDispatchMeta = (() => {
    const scopeTitle =
      selectedNodes.length === 1
        ? `Optimize ${selectedNodes[0]!.label}`
        : selectedNodes.length > 1
          ? `Optimize ${selectedNodes.length} agentic items`
          : (activePreset?.title ?? "Optimize Agentic Architecture");
    const filePaths = [
      ...new Set(
        selectedNodes
          .map((n) => n.filePath)
          .filter((fp): fp is string => typeof fp === "string" && fp.length > 0),
      ),
    ];
    return {
      title: scopeTitle,
      presetId: activePreset?.id ?? null,
      nodeIds: selectedNodes.map((n) => n.id),
      filePaths,
    };
  })();

  // Derive effective hovered neighbor so filtered-out nodes can never stay pinned on canvas.
  const activeHoveredNeighborId =
    hoveredNeighborId && visibleNodes.some((n) => n.id === hoveredNeighborId)
      ? hoveredNeighborId
      : null;

  const handleSelectNode = (nodeId: string, multi: boolean) => {
    setHoveredNeighborId(null);
    setSelectedPresetId(null);
    setSelectedIds((prev) => {
      if (multi) {
        const next = new Set(prev);
        if (next.has(nodeId)) next.delete(nodeId);
        else next.add(nodeId);
        return next;
      }
      return new Set([nodeId]);
    });
  };

  const handleOpenNodeFile = (node: AgenticGraphNode) => {
    if (node.filePath && onOpenFile) {
      onOpenFile(node.filePath, node.line);
    }
  };

  const lastInventoryAnchorIdRef = useRef<string | null>(null);
  const inventoryRangeBaseRef = useRef<ReadonlySet<string> | null>(null);
  const [focusedInventoryId, setFocusedInventoryId] = useState<string | null>(null);

  const handleInventoryRowSelect = (
    nodeId: string,
    options: { shift: boolean; toggle: boolean },
  ) => {
    setHoveredNeighborId(null);
    setSelectedPresetId(null);
    setFocusedInventoryId(nodeId);
    if (options.shift && lastInventoryAnchorIdRef.current) {
      const anchorIdx = sortedInventoryNodes.findIndex(
        (n) => n.id === lastInventoryAnchorIdRef.current,
      );
      const targetIdx = sortedInventoryNodes.findIndex((n) => n.id === nodeId);
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const [start, end] =
          anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
        setSelectedIds((prev) => {
          const base = inventoryRangeBaseRef.current ?? prev;
          if (!inventoryRangeBaseRef.current) {
            inventoryRangeBaseRef.current = new Set(prev);
          }
          const next = new Set(base);
          for (let idx = start; idx <= end; idx += 1) {
            next.add(sortedInventoryNodes[idx]!.id);
          }
          return next;
        });
        return;
      }
    }
    lastInventoryAnchorIdRef.current = nodeId;
    inventoryRangeBaseRef.current = null;
    handleSelectNode(nodeId, options.toggle);
  };

  const handleSelectNeighbor = (nodeId: string) => {
    setHoveredNeighborId(null);
    setSelectedPresetId(null);
    if (!visibleNodes.some((n) => n.id === nodeId)) {
      setSearch("");
      setActiveKinds(new Set());
      if (!baseNodesForView.some((n) => n.id === nodeId) && viewMode === "loops") {
        setViewMode("topology");
      }
    }
    setSelectedIds(new Set([nodeId]));
  };

  const handleToggleSelectAllVisible = () => {
    setHoveredNeighborId(null);
    setSelectedPresetId(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const n of visibleNodes) next.delete(n.id);
      } else {
        for (const n of visibleNodes) next.add(n.id);
      }
      return next;
    });
  };

  const handleClearSelection = () => {
    setHoveredNeighborId(null);
    setSelectedPresetId(null);
    setSelectedIds(new Set());
  };

  const handleResetFilters = () => {
    setHoveredNeighborId(null);
    setSearch("");
    setActiveKinds(new Set());
  };

  const toggleKindFilter = (kind: AgenticNodeKind) => {
    setHoveredNeighborId(null);
    setActiveKinds((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const toggleInventorySort = (key: InventorySortKey) => {
    setInventorySort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { key, dir: key === "artifact" || key === "kind" ? "asc" : "desc" },
    );
  };

  const handleTabListKeyDown = <T extends string>(
    event: ReactKeyboardEvent<HTMLDivElement>,
    values: readonly T[],
    current: T,
    onSelect: (next: T) => void,
  ) => {
    if (
      event.key !== "ArrowRight" &&
      event.key !== "ArrowLeft" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const idx = values.indexOf(current);
    const nextIdx =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? values.length - 1
          : (idx + (event.key === "ArrowRight" ? 1 : -1) + values.length) % values.length;
    onSelect(values[nextIdx]!);
    const tabs = event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]');
    tabs[nextIdx]?.focus();
  };

  const handleRadioGroupKeyDown = <T extends string | number>(
    event: ReactKeyboardEvent<HTMLDivElement>,
    values: readonly T[],
    current: T,
    onSelect: (next: T) => void,
    columns = 1,
  ) => {
    let delta = 0;
    if (event.key === "ArrowRight") delta = 1;
    else if (event.key === "ArrowLeft") delta = -1;
    else if (event.key === "ArrowDown") delta = columns;
    else if (event.key === "ArrowUp") delta = -columns;
    else if (event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const idx = values.indexOf(current);
    const safeIdx = idx < 0 ? 0 : idx;
    const nextIdx =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? values.length - 1
          : (safeIdx + delta + values.length) % values.length;
    onSelect(values[nextIdx]!);
    const radios = event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]');
    radios[nextIdx]?.focus();
  };

  const jumpToFindingFix = (finding: AgenticFinding) => {
    setHoveredNeighborId(null);
    setSearch("");
    setActiveKinds(new Set());
    if (
      viewMode === "loops" &&
      finding.nodeIds.some((id) => !baseNodesForView.some((n) => n.id === id))
    ) {
      setViewMode("topology");
    }
    setSelectedIds(new Set(finding.nodeIds));
    setSelectedPresetId(finding.recommendedPresetId);
    setDockTab("optimize");
  };

  const handleJumpToAlwaysOnRules = () => {
    setHoveredNeighborId(null);
    setViewMode("topology");
    setSearch("");
    setActiveKinds(new Set<AgenticNodeKind>(["rule"]));
    const alwaysOnRuleIds =
      snapshot?.nodes
        .filter((n) => n.kind === "rule" && n.scope === "always-on")
        .map((n) => n.id) ?? [];
    if (alwaysOnRuleIds.length > 0) {
      setSelectedIds(new Set(alwaysOnRuleIds));
      setSelectedPresetId("compress-context-rot");
      setDockTab("optimize");
    }
  };

  const handleJumpToUnboundedLoop = () => {
    setHoveredNeighborId(null);
    setViewMode("loops");
    setSearch("");
    setActiveKinds(new Set());
    const firstUnbounded = snapshot?.loops.find((l) => !l.bounded);
    if (firstUnbounded) {
      setSelectedIds(new Set([firstUnbounded.nodeId]));
      setSelectedPresetId("harden-loop-guardrails");
      setDockTab("inspect");
    }
  };

  const handleCopyPrompt = async () => {
    if (!compiledPrompt) return;
    try {
      await navigator.clipboard.writeText(compiledPrompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  };

  const handleCopyExcerpt = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedExcerpt(true);
      window.setTimeout(() => setCopiedExcerpt(false), 1600);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  };

  const handleStage = async () => {
    if (!compiledPrompt || !onStageOptimization) return;
    const outcome = await onStageOptimization(compiledPrompt, dispatchMeta);
    if (outcome !== false) {
      setStagedFlash(true);
      window.setTimeout(() => setStagedFlash(false), 1800);
    }
  };

  const handleSend = () => {
    if (!compiledPrompt || !onSendOptimization) return;
    void onSendOptimization(compiledPrompt, dispatchMeta);
  };

  // Create Helper derived blueprint, starter scaffold, companion files, and creation prompt
  const activeBlueprint =
    CREATION_BLUEPRINTS.find((b) => b.id === blueprintId) ?? CREATION_BLUEPRINTS[0]!;
  const createTargetPath = (() => {
    if (createPathOverride !== null) return createPathOverride;
    const slug = normalizeSlug(createName, activeBlueprint.defaultName);
    return activeBlueprint.suggestedPath(slug, createRuntime);
  })();

  const allowedBackpressureOptions = (() => {
    const allowed = activeBlueprint.backpressureOptions;
    if (!allowed) return BACKPRESSURE_OPTIONS;
    return BACKPRESSURE_OPTIONS.filter((opt) => allowed.includes(opt.id));
  })();

  const effectiveBackpressure = (() => {
    const allowedIds = new Set(allowedBackpressureOptions.map((opt) => opt.id));
    return [...createBackpressure].filter((check) => allowedIds.has(check));
  })();

  const creationConfig: CreationConfig = {
    blueprint: activeBlueprint,
    name: createName.trim() || activeBlueprint.defaultName,
    targetPath: createTargetPath,
    runtime: createRuntime,
    goal: createGoal,
    maxIterations: createMaxIterations,
    backpressure: effectiveBackpressure,
    includeHitlGate: createHitlGate,
  };

  const starterScaffold = activeBlueprint.buildStarterScaffold(creationConfig, snapshot);

  const companionFiles = activeBlueprint.companionFiles?.(creationConfig, snapshot) ?? [];

  const targetPathExists =
    targetPathExistsInSnapshot(snapshot, createTargetPath) ||
    companionFiles.some((f) => targetPathExistsInSnapshot(snapshot, f.path));

  const previewFiles = [
    { path: createTargetPath, content: starterScaffold },
    ...companionFiles.map((f) => ({ path: f.path, content: f.content })),
  ];

  const safePreviewFileIndex = Math.min(previewFileIndex, Math.max(0, previewFiles.length - 1));
  const activePreviewFile = previewFiles[safePreviewFileIndex] ?? previewFiles[0]!;

  const creationPrompt = buildCreationPrompt(snapshot, creationConfig);

  const creationDispatchMeta: OptimizationDispatchMeta = {
    title: `Create ${creationConfig.blueprint.shortLabel}: ${creationConfig.name}`,
    presetId: `create:${creationConfig.blueprint.id}`,
    nodeIds: [],
    filePaths: [creationConfig.targetPath, ...companionFiles.map((f) => f.path)],
  };

  const handleSelectBlueprint = (nextId: string) => {
    const bp = CREATION_BLUEPRINTS.find((entry) => entry.id === nextId);
    if (!bp) return;
    const prevDefault = activeBlueprint.defaultName;
    setBlueprintId(bp.id);
    setCreateName((curr) => (curr.trim() === "" || curr === prevDefault ? bp.defaultName : curr));
    const nextCap = defaultCapForBlueprint(bp.id);
    setCreateRuntime(bp.defaultRuntime);
    setCreateMaxIterations(nextCap);
    setCustomCapDraft(String(nextCap));
    setCustomCapOpen(false);
    setCreatePathOverride(null);
    setPreviewFileIndex(0);
  };

  const toggleCreateBackpressure = (key: BackpressureCheck) => {
    setCreateBackpressure((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleCopyScaffold = async () => {
    const bundle =
      previewFiles.length === 1
        ? previewFiles[0]!.content
        : previewFiles.map((f) => `// === ${f.path} ===\n${f.content}`).join("\n\n");
    try {
      await navigator.clipboard.writeText(bundle);
      setCopiedScaffold(true);
      window.setTimeout(() => setCopiedScaffold(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  };

  const handleStageCreation = async () => {
    if (!onStageOptimization) return;
    const outcome = await onStageOptimization(creationPrompt, creationDispatchMeta);
    if (outcome !== false) {
      setStagedFlash(true);
      window.setTimeout(() => setStagedFlash(false), 1800);
    }
  };

  const handleSendCreation = () => {
    if (!onSendOptimization) return;
    void onSendOptimization(creationPrompt, creationDispatchMeta);
  };

  // Connected edges for the primary inspected node (metric strip derives from these exact counts!)
  const inspectedConnections = (() => {
    if (!snapshot || !primarySelectedNode) {
      return {
        incoming: [] as Array<{
          id: string;
          node: AgenticGraphNode;
          label: string;
          isCycle: boolean;
        }>,
        outgoing: [] as Array<{
          id: string;
          node: AgenticGraphNode;
          label: string;
          isCycle: boolean;
        }>,
      };
    }
    const incoming: Array<{ id: string; node: AgenticGraphNode; label: string; isCycle: boolean }> =
      [];
    const outgoing: Array<{ id: string; node: AgenticGraphNode; label: string; isCycle: boolean }> =
      [];
    for (const edge of snapshot.edges) {
      if (edge.target === primarySelectedNode.id) {
        const src = nodeById.get(edge.source);
        if (src)
          incoming.push({
            id: edge.id,
            node: src,
            label: edge.label ?? edge.kind,
            isCycle: edge.isCycle,
          });
      }
      if (edge.source === primarySelectedNode.id) {
        const dst = nodeById.get(edge.target);
        if (dst)
          outgoing.push({
            id: edge.id,
            node: dst,
            label: edge.label ?? edge.kind,
            isCycle: edge.isCycle,
          });
      }
    }
    return { incoming, outgoing };
  })();

  // Strictly mutually exclusive kind counts so filter chips ALWAYS sum to `All N`!
  const kindCounts = (() => {
    const map = new Map<AgenticNodeKind, number>();
    for (const node of baseNodesForView) {
      const key: AgenticNodeKind = node.kind === "graph-node" ? "graph" : node.kind;
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  })();

  // Severity-sorted diagnostics for Inspect (expands graph/workflow containers & supports multi-select!)
  const inspectedFindings = (() => {
    if (!snapshot) return [];
    if (selectedNodes.length === 0) {
      return snapshot.findings.toSorted(compareFindingsBySeverity);
    }
    const expanded = expandSelectedNodeIds(selectedNodes, snapshot.nodes);
    return snapshot.findings
      .filter((f) => f.nodeIds.some((id) => expanded.has(id)))
      .toSorted(compareFindingsBySeverity);
  })();

  const multiSelectionTotals = (() => {
    if (selectedNodes.length <= 1) return null;
    return {
      tokens: selectedNodes.reduce((sum, n) => sum + (n.metrics.estimatedTokens ?? 0), 0),
      lines: selectedNodes.reduce((sum, n) => sum + (n.metrics.lines ?? 0), 0),
      findings: inspectedFindings.length,
    };
  })();

  const hasActiveFilter = search.trim().length > 0 || activeKinds.size > 0;
  const blueprintHasAnyGuardrailControl =
    activeBlueprint.supportsMaxIterations ||
    activeBlueprint.supportsConcurrency ||
    activeBlueprint.supportsBackpressure ||
    activeBlueprint.supportsHitlGate;
  const stageDisabled = mode === "workspace" && sendPending;

  const renderSortIcon = (key: InventorySortKey) => {
    if (inventorySort.key !== key) return <ArrowUpDown className="size-3 opacity-45" />;
    return inventorySort.dir === "asc" ? (
      <ArrowUp className="size-3 text-foreground" />
    ) : (
      <ArrowDown className="size-3 text-foreground" />
    );
  };

  const renderEmptyFilterState = () => (
    <div className={styles.emptyState}>
      <Search className="size-6 opacity-50" />
      <p className="font-medium text-foreground text-sm">No artifacts match your current filter</p>
      <p className="max-w-xs text-xs">
        Try broadening your search query or clearing the selected artifact category chips.
      </p>
      <Button size="xs" variant="outline" onClick={handleResetFilters}>
        <RotateCcw className="size-3" />
        Reset filters
      </Button>
    </div>
  );

  return (
    <div
      className={`${styles.root} ${mode === "workspace" ? styles.rootFull : ""}`}
      data-testid="agentic-graph-panel"
    >
      {/* Top Mission-Control HUD */}
      <header className={styles.hud}>
        <div className={styles.hudLeft}>
          <HealthScoreRing
            score={snapshot?.summary.healthScore ?? 100}
            onClick={() => {
              setSelectedIds(new Set());
              setDockTab("inspect");
            }}
          />
          <div className={styles.hudTitleBlock}>
            <div className={styles.hudTitleRow}>
              <h2 className={styles.hudTitle}>Agentic Graph &amp; Loops</h2>
              {snapshot ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        className={`${styles.tokenPill} ${styles.hudAlertBtn} ${
                          snapshot.summary.alwaysOnTokens >= 2500 ? styles.tokenPillWarn : ""
                        }`}
                        onClick={handleJumpToAlwaysOnRules}
                      />
                    }
                  >
                    Always-on ~{snapshot.summary.alwaysOnTokens.toLocaleString()} tok
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">
                    Estimated always-on baseline rule tokens loaded on every session startup: click
                    to inspect &amp; compress always-on rules
                  </TooltipPopup>
                </Tooltip>
              ) : null}
              {snapshot && snapshot.summary.counts.unboundedLoops > 0 ? (
                <button
                  type="button"
                  className={`${styles.guardrailBadge} ${styles.guardrailDanger} ${styles.hudAlertBtn}`}
                  onClick={handleJumpToUnboundedLoop}
                >
                  <ShieldAlert className="size-3" />
                  {snapshot.summary.counts.unboundedLoops} unbounded loop
                  {snapshot.summary.counts.unboundedLoops === 1 ? "" : "s"}
                </button>
              ) : null}
              {snapshot?.truncated ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span
                        tabIndex={0}
                        className={`${styles.guardrailBadge} ${styles.guardrailWarn}`}
                      />
                    }
                  >
                    Scan capped
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">
                    Repository exceeded 6,000 scanned files; priority agent directories were scanned
                    first.
                  </TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
            <div className={styles.hudMeta}>
              {snapshot ? (
                <>
                  <span>
                    {snapshot.summary.counts.graphs} graphs · {snapshot.summary.counts.loops} cycles
                    · {snapshot.summary.counts.skills} skills · {snapshot.summary.counts.rules}{" "}
                    rules
                  </span>
                  {snapshot.summary.frameworksDetected.slice(0, 4).map((fw) => (
                    <span key={fw} className={styles.frameworkPill}>
                      {fw}
                    </span>
                  ))}
                </>
              ) : (
                <span>{loading ? "Scanning repository agentic topology…" : cwd}</span>
              )}
            </div>
          </div>
        </div>

        <div className={styles.hudRight}>
          <div
            className={styles.segmented}
            role="tablist"
            aria-label="Graph view mode"
            onKeyDown={(e) =>
              handleTabListKeyDown(e, VIEW_MODES, viewMode, (next) => {
                setHoveredNeighborId(null);
                setViewMode(next);
                setActiveKinds(new Set());
              })
            }
          >
            <button
              id={`${idPrefix}-view-topology`}
              type="button"
              role="tab"
              tabIndex={viewMode === "topology" ? 0 : -1}
              aria-selected={viewMode === "topology"}
              aria-controls={`${idPrefix}-stage-panel`}
              className={`${styles.segButton} ${viewMode === "topology" ? styles.segButtonActive : ""}`}
              onClick={() => {
                setHoveredNeighborId(null);
                setViewMode("topology");
                setActiveKinds(new Set());
              }}
            >
              <GitBranch className="size-3.5" />
              Topology
            </button>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    id={`${idPrefix}-view-loops`}
                    type="button"
                    role="tab"
                    tabIndex={viewMode === "loops" ? 0 : -1}
                    aria-selected={viewMode === "loops"}
                    aria-controls={`${idPrefix}-stage-panel`}
                    className={`${styles.segButton} ${viewMode === "loops" ? styles.segButtonActive : ""}`}
                    onClick={() => {
                      setHoveredNeighborId(null);
                      setViewMode("loops");
                      setActiveKinds(new Set());
                    }}
                  />
                }
              >
                <Repeat className="size-3.5" />
                Cycles ({snapshot?.loops.length ?? 0})
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                All detected runtime cycles and verification-loop hooks
              </TooltipPopup>
            </Tooltip>
            <button
              id={`${idPrefix}-view-inventory`}
              type="button"
              role="tab"
              tabIndex={viewMode === "inventory" ? 0 : -1}
              aria-selected={viewMode === "inventory"}
              aria-controls={`${idPrefix}-stage-panel`}
              className={`${styles.segButton} ${viewMode === "inventory" ? styles.segButtonActive : ""}`}
              onClick={() => {
                setHoveredNeighborId(null);
                setViewMode("inventory");
                setActiveKinds(new Set());
              }}
            >
              <List className="size-3.5" />
              Inventory
            </button>
          </div>

          <Button
            size="xs"
            variant="outline"
            disabled={loading}
            onClick={() => void performScan()}
            aria-label="Rescan repository agentic graph"
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            Rescan
          </Button>
        </div>
      </header>

      {/* Search & Category Filter Bar */}
      <div className={styles.filterBar}>
        <div className={styles.searchWrap}>
          <Search className={`size-3.5 ${styles.searchIcon}`} aria-hidden="true" />
          <input
            type="search"
            className={styles.searchInput}
            placeholder="Filter skills, rules, loops, files…"
            value={search}
            onChange={(event) => {
              setHoveredNeighborId(null);
              setSearch(event.target.value);
            }}
            aria-label="Filter agentic graph artifacts"
          />
          {search.length > 0 ? (
            <button
              type="button"
              className={styles.searchClearBtn}
              aria-label="Clear search filter"
              onClick={() => {
                setHoveredNeighborId(null);
                setSearch("");
              }}
            >
              <X className="size-3" />
            </button>
          ) : null}
        </div>

        <div className={styles.filterChips} role="group" aria-label="Filter by artifact kind">
          <button
            type="button"
            aria-pressed={activeKinds.size === 0}
            className={`${styles.filterChip} ${activeKinds.size === 0 ? styles.filterChipActive : ""}`}
            onClick={() => setActiveKinds(new Set())}
          >
            All <span className={styles.chipCount}>{baseNodesForView.length}</span>
          </button>
          {FILTER_KINDS.map((kind) => {
            const count = kindCounts.get(kind) ?? 0;
            if (count === 0) return null;
            const meta = NODE_KIND_META[kind];
            const active = activeKinds.has(kind);
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={active}
                className={`${styles.filterChip} ${active ? styles.filterChipActive : ""}`}
                onClick={() => toggleKindFilter(kind)}
              >
                <span className={styles.chipDot} style={{ background: meta.colorVar }} />
                {meta.label}
                <span className={styles.chipCount}>{count}</span>
              </button>
            );
          })}
          {hasActiveFilter ? (
            <span className="inline-flex items-center gap-2 text-2xs text-muted-foreground">
              <span>
                Showing {visibleNodes.length} of {baseNodesForView.length}
              </span>
              <button type="button" className={styles.disclosureBtn} onClick={handleResetFilters}>
                Reset
              </button>
            </span>
          ) : null}
        </div>
      </div>

      {/* Main Split Body */}
      <div className={styles.body}>
        <section
          id={`${idPrefix}-stage-panel`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-view-${viewMode}`}
          className={styles.stage}
        >
          {error ? (
            <div className={styles.emptyState} role="alert">
              <AlertTriangle className="size-6" style={{ color: "var(--deck-danger)" }} />
              <p className="font-medium text-foreground text-sm">{error}</p>
              <Button size="sm" variant="outline" onClick={() => void performScan()}>
                Try again
              </Button>
            </div>
          ) : loading && !snapshot ? (
            <div className={styles.emptyState} role="status">
              <RefreshCw className="size-5 animate-spin" />
              <p className="text-sm">
                Analyzing graphs, cyclic loops, skills, rules, hooks &amp; MCP servers…
              </p>
            </div>
          ) : snapshot && snapshot.nodes.length === 0 ? (
            <div className={styles.emptyState}>
              <Layers className="size-7 opacity-60" />
              <p className="font-medium text-foreground text-sm">
                No agentic graphs, loops, skills, or rules detected yet
              </p>
              <p className="max-w-md text-xs">
                Use the Create tab to scaffold a guarded Evaluator-Optimizer loop, Ralph loop,
                modular SKILL.md, or deterministic Stop hook; or rescan after adding files.
              </p>
              <Button size="xs" variant="default" onClick={() => setDockTab("create")}>
                <Plus className="size-3.5" />
                Open Create Helper
              </Button>
            </div>
          ) : visibleNodes.length === 0 ? (
            renderEmptyFilterState()
          ) : viewMode === "topology" ? (
            <AgenticGraphCanvas
              nodes={visibleNodes}
              edges={visibleEdges}
              findingsById={findingsById}
              nodeFindingsById={resolvedNodeFindingsById}
              layoutMode="architecture"
              selectedIds={selectedIds}
              externalHoveredId={activeHoveredNeighborId}
              onSelectNode={handleSelectNode}
              onOpenNodeFile={onOpenFile ? handleOpenNodeFile : undefined}
              onClearSelection={handleClearSelection}
            />
          ) : viewMode === "loops" ? (
            <div className={styles.loopsStage}>
              {/* Fixed, collapsible loop diagram OUTSIDE the card scroller: zero wheel scroll-trap */}
              {visibleNodes.length > 0 ? (
                <div className={styles.loopCanvasBand}>
                  <div className={styles.loopCanvasHeader}>
                    <button
                      type="button"
                      aria-expanded={showLoopsCanvas}
                      className={styles.disclosureBtn}
                      onClick={() => setShowLoopsCanvas((v) => !v)}
                    >
                      {showLoopsCanvas ? (
                        <ChevronDown className="size-3.5" />
                      ) : (
                        <ChevronRight className="size-3.5" />
                      )}
                      Loop Flow Topology ({visibleNodes.length} nodes ·{" "}
                      {visibleEdges.filter((e) => e.isCycle || e.kind === "loop-back").length}{" "}
                      cyclic back-edges)
                    </button>
                    <span className="text-2xs text-muted-foreground">
                      Click any cycle node or card below to inspect
                    </span>
                  </div>
                  {showLoopsCanvas ? (
                    <div className={styles.loopCanvasFrame}>
                      <AgenticGraphCanvas
                        nodes={visibleNodes}
                        edges={visibleEdges}
                        findingsById={findingsById}
                        nodeFindingsById={resolvedNodeFindingsById}
                        layoutMode="loops"
                        selectedIds={selectedIds}
                        externalHoveredId={activeHoveredNeighborId}
                        compact
                        onSelectNode={handleSelectNode}
                        onOpenNodeFile={onOpenFile ? handleOpenNodeFile : undefined}
                        onClearSelection={handleClearSelection}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className={styles.scroller}>
                <div className={styles.loopsView}>
                  <div className="flex items-center justify-between gap-2">
                    <h3 className={styles.sectionLabel} style={{ margin: 0 }}>
                      Detected Loops &amp; Cyclic Feedback Edges ({visibleLoopSummaries.length})
                    </h3>
                    {visibleLoopSummaries.length > 0 ? (
                      <span className="text-2xs text-muted-foreground">
                        {(() => {
                          const hookLoops = visibleLoopSummaries.filter(
                            (l) => l.loopKind === "stop-hook-loop",
                          ).length;
                          const runtimeLoops = visibleLoopSummaries.length - hookLoops;
                          const parts: string[] = [];
                          if (runtimeLoops > 0) {
                            parts.push(
                              `${runtimeLoops} runtime loop${runtimeLoops === 1 ? "" : "s"}`,
                            );
                          }
                          if (hookLoops > 0) {
                            parts.push(
                              `${hookLoops} verification hook${hookLoops === 1 ? "" : "s"}`,
                            );
                          }
                          return parts.join(" · ");
                        })()}
                      </span>
                    ) : null}
                  </div>
                  {visibleLoopSummaries.length === 0 ? (
                    hasActiveFilter ? (
                      <div className={styles.emptyState}>
                        <Repeat className="size-6 opacity-60" />
                        <p className="font-medium text-foreground text-sm">
                          No cyclic loops match your current filter
                        </p>
                        <Button size="xs" variant="outline" onClick={handleResetFilters}>
                          Reset filters
                        </Button>
                      </div>
                    ) : (
                      <div className={styles.emptyState}>
                        <Repeat className="size-6 opacity-60" />
                        <p className="text-sm text-foreground font-medium">
                          No cyclic loops detected
                        </p>
                        <p className="max-w-sm text-xs">
                          Use the Create tab to scaffold a bounded Evaluator-Optimizer or Ralph
                          loop, or select a workflow to upgrade it.
                        </p>
                      </div>
                    )
                  ) : (
                    visibleLoopSummaries.map((loop) => {
                      const isSelected = selectedIds.has(loop.nodeId);
                      const loopNode = nodeById.get(loop.nodeId);
                      const unified = loopNode ? formatUnifiedCardHeader(loopNode) : null;
                      const unifiedLoopTitle = unified
                        ? unified.secondaryDetail
                          ? `${unified.title} · ${unified.secondaryDetail}`
                          : unified.title
                        : loop.name;
                      return (
                        <article
                          key={loop.id}
                          className={`${styles.loopCard} ${isSelected ? styles.loopCardSelected : ""}`}
                          onMouseEnter={() => setHoveredNeighborId(loop.nodeId)}
                          onMouseLeave={() =>
                            setHoveredNeighborId((curr) => (curr === loop.nodeId ? null : curr))
                          }
                          onClick={(event) =>
                            handleSelectNode(
                              loop.nodeId,
                              event.shiftKey || event.metaKey || event.ctrlKey,
                            )
                          }
                          onDoubleClick={() => {
                            if (loop.filePath && onOpenFile) {
                              onOpenFile(loop.filePath, loop.line);
                            }
                          }}
                        >
                          <div className={styles.loopHeader}>
                            <button
                              type="button"
                              aria-pressed={isSelected}
                              className="min-w-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left outline-none"
                              onClick={(event) => {
                                event.stopPropagation();
                                handleSelectNode(
                                  loop.nodeId,
                                  event.shiftKey || event.metaKey || event.ctrlKey,
                                );
                              }}
                            >
                              <div className="font-semibold text-foreground text-xs">
                                {unifiedLoopTitle}
                              </div>
                              <div className="text-2xs text-muted-foreground">
                                {loop.framework} · {loop.loopKind}
                                {loop.filePath
                                  ? ` · ${loop.filePath}${loop.line ? `:${loop.line}` : ""}`
                                  : ""}
                              </div>
                            </button>
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={(event) => {
                                event.stopPropagation();
                                setHoveredNeighborId(null);
                                setSelectedIds(new Set([loop.nodeId]));
                                setSelectedPresetId(
                                  !loop.bounded || !loop.hasBackpressure
                                    ? "harden-loop-guardrails"
                                    : null,
                                );
                                setDockTab("optimize");
                              }}
                            >
                              <Wand2 className="size-3" />
                              Optimize Loop
                            </Button>
                          </div>

                          <div className={styles.cycleRibbon}>
                            {loop.cyclePath
                              .map((step, pos) => ({
                                step,
                                key: `${loop.id}:${step}:${pos === loop.cyclePath.length - 1 ? "end" : loop.cyclePath.slice(0, pos + 1).join(">")}`,
                                isLast: pos === loop.cyclePath.length - 1,
                              }))
                              .map((entry) => (
                                <span key={entry.key} className="inline-flex items-center gap-1">
                                  <span>{entry.step}</span>
                                  {!entry.isLast ? (
                                    <ArrowRight className="size-3 opacity-60" />
                                  ) : null}
                                </span>
                              ))}
                          </div>

                          <div className={styles.guardrailRow}>
                            <span
                              className={`${styles.guardrailBadge} ${loop.bounded ? styles.guardrailGood : styles.guardrailDanger}`}
                            >
                              {loop.bounded
                                ? `✓ Bounded (${loop.boundSignal ?? "capped"})`
                                : "✕ Unbounded cycle"}
                            </span>
                            <span
                              className={`${styles.guardrailBadge} ${loop.hasBackpressure || loop.boundSignal === "bounded batch cursor" ? styles.guardrailGood : styles.guardrailWarn}`}
                            >
                              {loop.hasBackpressure
                                ? `✓ Backpressure: ${formatBackpressureSignals(loop.backpressureSignals)}`
                                : loop.boundSignal === "bounded batch cursor"
                                  ? "✓ Deterministic batch cursor"
                                  : "⚠ Missing external backpressure"}
                            </span>
                            <span
                              className={`${styles.guardrailBadge} ${loop.hasHitlGate ? styles.guardrailGood : styles.guardrailNeutral}`}
                            >
                              {loop.hasHitlGate ? "✓ HITL Gate" : "○ No HITL gate"}
                            </span>
                          </div>
                        </article>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className={styles.inventoryStage}>
              {/* Always-present 34px triage bar prevents any vertical row jump when selecting the first item */}
              <div
                className={`${styles.inventorySelectionBar} ${
                  selectedIds.size === 0 ? styles.inventorySelectionBarIdle : ""
                }`}
              >
                {selectedIds.size > 0 ? (
                  <>
                    <span className="font-medium text-foreground text-xs">
                      {selectedIds.size} artifact{selectedIds.size === 1 ? "" : "s"} selected
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Button size="xs" variant="default" onClick={() => setDockTab("optimize")}>
                        <Wand2 className="size-3" />
                        Optimize Selected
                      </Button>
                      <Button size="xs" variant="ghost" onClick={handleClearSelection}>
                        Clear
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <span className="text-muted-foreground text-xs">
                      {sortedInventoryNodes.length} artifact
                      {sortedInventoryNodes.length === 1 ? "" : "s"} · Click or Shift+Click to
                      multi-select
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      Space toggles · ↑/↓ navigates
                    </span>
                  </>
                )}
              </div>
              <div className={styles.inventoryScroller}>
                <table className={styles.inventoryTable}>
                  <thead>
                    <tr>
                      <th style={{ width: 32 }}>
                        <input
                          ref={setSelectAllCheckboxRef}
                          type="checkbox"
                          className={styles.inventoryCheckbox}
                          checked={allVisibleSelected}
                          aria-label="Select all visible artifacts"
                          onChange={handleToggleSelectAllVisible}
                        />
                      </th>
                      <th
                        aria-sort={
                          inventorySort.key === "artifact"
                            ? inventorySort.dir === "asc"
                              ? "ascending"
                              : "descending"
                            : "none"
                        }
                      >
                        <button
                          type="button"
                          className={styles.sortButton}
                          onClick={() => toggleInventorySort("artifact")}
                        >
                          Artifact {renderSortIcon("artifact")}
                        </button>
                      </th>
                      <th
                        aria-sort={
                          inventorySort.key === "kind"
                            ? inventorySort.dir === "asc"
                              ? "ascending"
                              : "descending"
                            : "none"
                        }
                      >
                        <button
                          type="button"
                          className={styles.sortButton}
                          onClick={() => toggleInventorySort("kind")}
                        >
                          Kind {renderSortIcon("kind")}
                        </button>
                      </th>
                      <th>Framework / Scope</th>
                      <th
                        style={{ textAlign: "right", paddingRight: 18 }}
                        aria-sort={
                          inventorySort.key === "size"
                            ? inventorySort.dir === "asc"
                              ? "ascending"
                              : "descending"
                            : "none"
                        }
                      >
                        <button
                          type="button"
                          className={styles.sortButton}
                          onClick={() => toggleInventorySort("size")}
                        >
                          Size {renderSortIcon("size")}
                        </button>
                      </th>
                      <th
                        aria-sort={
                          inventorySort.key === "health"
                            ? inventorySort.dir === "asc"
                              ? "ascending"
                              : "descending"
                            : "none"
                        }
                      >
                        <button
                          type="button"
                          className={styles.sortButton}
                          onClick={() => toggleInventorySort("health")}
                        >
                          Health {renderSortIcon("health")}
                        </button>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedInventoryNodes.map((node) => {
                      const meta = NODE_KIND_META[node.kind];
                      const isSelected = selectedIds.has(node.id);
                      const nodeFindings = getNodeFindings(node);
                      const criticalCount = nodeFindings.filter(
                        (f) => f.severity === "critical",
                      ).length;
                      const warningCount = nodeFindings.filter(
                        (f) => f.severity === "warning",
                      ).length;
                      const infoCount = nodeFindings.filter((f) => f.severity === "info").length;

                      return (
                        <tr
                          key={node.id}
                          className={`${styles.inventoryRow} ${isSelected ? styles.inventoryRowSelected : ""}`}
                          onClick={(event) =>
                            handleInventoryRowSelect(node.id, {
                              shift: event.shiftKey,
                              toggle: event.metaKey || event.ctrlKey,
                            })
                          }
                          onDoubleClick={() => {
                            if (node.filePath && onOpenFile) {
                              onOpenFile(node.filePath, node.line);
                            }
                          }}
                        >
                          <td>
                            <input
                              type="checkbox"
                              tabIndex={-1}
                              className={styles.inventoryCheckbox}
                              checked={isSelected}
                              aria-label={`Select ${node.label}`}
                              onChange={(event) => {
                                event.stopPropagation();
                                handleInventoryRowSelect(node.id, { shift: false, toggle: true });
                              }}
                              onClick={(event) => {
                                event.stopPropagation();
                                if (event.shiftKey) {
                                  event.preventDefault();
                                  handleInventoryRowSelect(node.id, { shift: true, toggle: true });
                                }
                              }}
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              data-inventory-artifact-btn="true"
                              tabIndex={
                                focusedInventoryId
                                  ? focusedInventoryId === node.id
                                    ? 0
                                    : -1
                                  : sortedInventoryNodes[0]?.id === node.id
                                    ? 0
                                    : -1
                              }
                              aria-pressed={isSelected}
                              className="block w-full cursor-pointer rounded-sm border-0 bg-transparent p-0 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary"
                              onFocus={() => setFocusedInventoryId(node.id)}
                              onKeyDown={(event) => {
                                if (event.key === " ") {
                                  event.preventDefault();
                                  handleInventoryRowSelect(node.id, { shift: false, toggle: true });
                                  return;
                                }
                                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                                event.preventDefault();
                                const table = event.currentTarget.closest("table");
                                if (!table) return;
                                const btns = [
                                  ...table.querySelectorAll<HTMLButtonElement>(
                                    'button[data-inventory-artifact-btn="true"]',
                                  ),
                                ];
                                const idx = btns.indexOf(event.currentTarget);
                                if (idx < 0) return;
                                const nextIdx =
                                  event.key === "ArrowDown"
                                    ? Math.min(btns.length - 1, idx + 1)
                                    : Math.max(0, idx - 1);
                                const nextNode = sortedInventoryNodes[nextIdx];
                                if (nextNode) {
                                  setFocusedInventoryId(nextNode.id);
                                }
                                if (event.shiftKey && nextNode) {
                                  if (!lastInventoryAnchorIdRef.current) {
                                    lastInventoryAnchorIdRef.current = node.id;
                                    inventoryRangeBaseRef.current = new Set(selectedIds);
                                  }
                                  handleInventoryRowSelect(nextNode.id, {
                                    shift: true,
                                    toggle: true,
                                  });
                                }
                                btns[nextIdx]?.focus();
                              }}
                              onClick={(event) => {
                                event.stopPropagation();
                                handleInventoryRowSelect(node.id, {
                                  shift: event.shiftKey,
                                  toggle: event.metaKey || event.ctrlKey,
                                });
                              }}
                            >
                              <div className="font-medium text-foreground text-xs">
                                {formatUnifiedInlineName(node)}
                              </div>
                              {node.filePath ? (
                                <div className="font-mono text-2xs text-muted-foreground">
                                  {node.filePath}
                                  {node.line ? `:${node.line}` : ""}
                                </div>
                              ) : null}
                            </button>
                          </td>
                          <td>
                            <span className="inline-flex items-center gap-1.5 text-2xs font-medium">
                              <span
                                className={styles.chipDot}
                                style={{ background: meta.colorVar }}
                              />
                              {meta.short}
                            </span>
                          </td>
                          <td className="text-2xs text-muted-foreground">
                            {[node.framework, node.scope ? formatScopeLabel(node.scope) : null]
                              .filter(Boolean)
                              .join(" · ") || "-"}
                          </td>
                          <td
                            className="font-mono text-2xs text-muted-foreground"
                            style={{
                              textAlign: "right",
                              paddingRight: 18,
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {node.metrics.estimatedTokens
                              ? `~${node.metrics.estimatedTokens.toLocaleString()}t`
                              : "-"}
                            {node.metrics.lines ? ` / ${node.metrics.lines}L` : ""}
                          </td>
                          <td>
                            <div className="flex flex-wrap items-center gap-1">
                              {criticalCount > 0 ? (
                                <span
                                  className={`${styles.guardrailBadge} ${styles.guardrailDanger}`}
                                >
                                  {criticalCount} crit
                                </span>
                              ) : null}
                              {warningCount > 0 ? (
                                <span
                                  className={`${styles.guardrailBadge} ${styles.guardrailWarn}`}
                                >
                                  {warningCount} warn
                                </span>
                              ) : null}
                              {criticalCount === 0 && warningCount === 0 && infoCount > 0 ? (
                                <span
                                  className={`${styles.guardrailBadge} ${styles.guardrailNeutral}`}
                                >
                                  {infoCount} info
                                </span>
                              ) : null}
                              {criticalCount === 0 && warningCount === 0 && infoCount === 0 ? (
                                <span
                                  className={`${styles.guardrailBadge} ${styles.guardrailGood}`}
                                >
                                  Clean
                                </span>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>

        {/* Right / Bottom Inspector + Optimizer + Create Dock */}
        <aside className={styles.dock} aria-label="Inspector, Optimizer, and Create Studio">
          <div
            className={styles.dockTabs}
            role="tablist"
            aria-label="Inspector, optimizer, and creation studio tabs"
            onKeyDown={(e) => handleTabListKeyDown(e, DOCK_TABS, dockTab, setDockTab)}
          >
            <button
              id={`${idPrefix}-dock-inspect`}
              type="button"
              role="tab"
              tabIndex={dockTab === "inspect" ? 0 : -1}
              aria-selected={dockTab === "inspect"}
              aria-controls={`${idPrefix}-dock-panel`}
              className={`${styles.dockTab} ${dockTab === "inspect" ? styles.dockTabActive : ""}`}
              onClick={() => setDockTab("inspect")}
            >
              <Info className="size-3.5" />
              Inspect
            </button>
            <button
              id={`${idPrefix}-dock-optimize`}
              type="button"
              role="tab"
              tabIndex={dockTab === "optimize" ? 0 : -1}
              aria-selected={dockTab === "optimize"}
              aria-controls={`${idPrefix}-dock-panel`}
              className={`${styles.dockTab} ${dockTab === "optimize" ? styles.dockTabActive : ""}`}
              onClick={() => setDockTab("optimize")}
            >
              <Wand2 className="size-3.5" />
              Optimize
              {selectedNodes.length > 0 ? (
                <span className={styles.presetBadge}>{selectedNodes.length}</span>
              ) : null}
            </button>
            <button
              id={`${idPrefix}-dock-create`}
              type="button"
              role="tab"
              tabIndex={dockTab === "create" ? 0 : -1}
              aria-selected={dockTab === "create"}
              aria-controls={`${idPrefix}-dock-panel`}
              className={`${styles.dockTab} ${dockTab === "create" ? styles.dockTabActive : ""}`}
              onClick={() => setDockTab("create")}
            >
              <Plus className="size-3.5" />
              Create
            </button>
          </div>

          <div
            id={`${idPrefix}-dock-panel`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-dock-${dockTab}`}
            className={styles.dockTabPanel}
          >
            {dockTab === "inspect" ? (
              <div className={styles.scroller}>
                <div className={styles.dockBody}>
                  {selectedNodes.length > 1 && multiSelectionTotals ? (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <h3 className="font-semibold text-foreground text-sm">
                            {selectedNodes.length} Artifacts Selected
                          </h3>
                          <p className="text-2xs text-muted-foreground">
                            Combined context ready for multi-artifact optimization
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button size="xs" variant="ghost" onClick={handleClearSelection}>
                            Clear
                          </Button>
                          <Button
                            size="xs"
                            variant="default"
                            onClick={() => setDockTab("optimize")}
                          >
                            <Wand2 className="size-3" />
                            Optimize All
                          </Button>
                        </div>
                      </div>

                      <div className={styles.targetChips}>
                        {selectedNodes.map((node) => {
                          const unifiedName = formatUnifiedInlineName(node);
                          return (
                            <span key={node.id} className={styles.targetChip}>
                              <span
                                className={styles.chipDot}
                                style={{ background: NODE_KIND_META[node.kind].colorVar }}
                              />
                              {unifiedName}
                              <button
                                type="button"
                                className={styles.targetChipRemove}
                                aria-label={`Remove ${unifiedName} from selection`}
                                onClick={() => handleSelectNode(node.id, true)}
                              >
                                <X className="size-3" />
                              </button>
                            </span>
                          );
                        })}
                      </div>

                      <div className={styles.metricStrip}>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellValue}>{selectedNodes.length}</span>
                          <span className={styles.metricCellCaption}>Selected</span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellValue}>
                            ~{multiSelectionTotals.tokens.toLocaleString()}
                          </span>
                          <span className={styles.metricCellCaption}>Tokens</span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellValue}>
                            {multiSelectionTotals.lines}
                          </span>
                          <span className={styles.metricCellCaption}>Lines</span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellValue}>
                            {multiSelectionTotals.findings}
                          </span>
                          <span className={styles.metricCellCaption}>Findings</span>
                        </div>
                      </div>

                      {inspectedFindings.length > 0 ? (
                        <div>
                          <h4 className={styles.sectionLabel}>
                            Combined Diagnostics ({inspectedFindings.length})
                          </h4>
                          <div className="flex flex-col gap-2">
                            {inspectedFindings.map((finding) => (
                              <div
                                key={finding.id}
                                className={`${styles.findingCard} ${
                                  finding.severity === "critical"
                                    ? styles.findingCritical
                                    : finding.severity === "warning"
                                      ? styles.findingWarning
                                      : styles.findingInfo
                                }`}
                              >
                                <div className="font-semibold text-foreground text-xs">
                                  {finding.title}
                                </div>
                                <p className="text-2xs leading-snug text-muted-foreground">
                                  {finding.detail}
                                </p>
                                <div>
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    onClick={() => jumpToFindingFix(finding)}
                                  >
                                    <Wand2 className="size-3" />
                                    {formatFixPresetLabel(finding.recommendedPresetId)}
                                  </Button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </>
                  ) : primarySelectedNode ? (
                    <>
                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={styles.chipDot}
                              style={{
                                background: NODE_KIND_META[primarySelectedNode.kind].colorVar,
                              }}
                            />
                            <span className="truncate text-2xs font-bold uppercase tracking-wider text-muted-foreground">
                              {NODE_KIND_META[primarySelectedNode.kind].short}
                              {primarySelectedNode.framework
                                ? ` · ${primarySelectedNode.framework}`
                                : ""}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {primarySelectedNode.filePath && onOpenFile ? (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() =>
                                  onOpenFile(
                                    primarySelectedNode.filePath!,
                                    primarySelectedNode.line,
                                  )
                                }
                              >
                                <FileCode2 className="size-3" />
                                Open
                              </Button>
                            ) : null}
                            <Button
                              size="xs"
                              variant="default"
                              onClick={() => setDockTab("optimize")}
                            >
                              <Wand2 className="size-3" />
                              Optimize
                            </Button>
                          </div>
                        </div>
                        <h3 className="line-clamp-2 font-semibold leading-snug text-foreground text-sm">
                          {(() => {
                            const h = formatUnifiedCardHeader(primarySelectedNode);
                            return h.secondaryDetail
                              ? `${h.title} · ${h.secondaryDetail}`
                              : h.title;
                          })()}
                        </h3>
                        {primarySelectedNode.filePath ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <p
                                  tabIndex={0}
                                  className="truncate font-mono text-2xs text-muted-foreground"
                                />
                              }
                            >
                              {primarySelectedNode.filePath}
                              {primarySelectedNode.line ? `:${primarySelectedNode.line}` : ""}
                            </TooltipTrigger>
                            <TooltipPopup side="bottom">
                              {primarySelectedNode.filePath}
                              {primarySelectedNode.line ? `:${primarySelectedNode.line}` : ""}
                            </TooltipPopup>
                          </Tooltip>
                        ) : null}
                      </div>

                      {primarySelectedNode.description ? (
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {primarySelectedNode.description}
                        </p>
                      ) : null}

                      {/* Compact 1-Row Telemetry Strip (reconciled with rendered Connected Flow!) */}
                      <div className={styles.metricStrip}>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellValue}>
                            {primarySelectedNode.metrics.estimatedTokens
                              ? `~${primarySelectedNode.metrics.estimatedTokens.toLocaleString()}`
                              : "-"}
                          </span>
                          <span className={styles.metricCellCaption}>Tokens</span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellValue}>
                            {primarySelectedNode.metrics.lines ?? "-"}
                          </span>
                          <span className={styles.metricCellCaption}>Lines</span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellValue}>
                            {inspectedConnections.incoming.length} in /{" "}
                            {inspectedConnections.outgoing.length} out
                          </span>
                          <span className={styles.metricCellCaption}>Links</span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellValue}>
                            {formatScopeLabel(primarySelectedNode.scope)}
                          </span>
                          <span className={styles.metricCellCaption}>Scope</span>
                        </div>
                      </div>

                      {/* Loop Safety Scorecard */}
                      {primarySelectedNode.loopMeta ? (
                        <div>
                          <h4 className={styles.sectionLabel}>Loop Engineering Guardrails</h4>
                          <div className={styles.guardrailRow}>
                            <span
                              className={`${styles.guardrailBadge} ${primarySelectedNode.loopMeta.bounded ? styles.guardrailGood : styles.guardrailDanger}`}
                            >
                              {primarySelectedNode.loopMeta.bounded
                                ? `✓ Bounded (${primarySelectedNode.loopMeta.boundSignal ?? "capped"})`
                                : "✕ Unbounded cycle"}
                            </span>
                            <span
                              className={`${styles.guardrailBadge} ${primarySelectedNode.loopMeta.hasBackpressure || primarySelectedNode.loopMeta.boundSignal === "bounded batch cursor" ? styles.guardrailGood : styles.guardrailWarn}`}
                            >
                              {primarySelectedNode.loopMeta.hasBackpressure
                                ? `✓ Backpressure: ${formatBackpressureSignals(primarySelectedNode.loopMeta.backpressureSignals)}`
                                : primarySelectedNode.loopMeta.boundSignal ===
                                    "bounded batch cursor"
                                  ? "✓ Deterministic batch cursor"
                                  : "⚠ Missing external backpressure"}
                            </span>
                            <span
                              className={`${styles.guardrailBadge} ${primarySelectedNode.loopMeta.hasHitlGate ? styles.guardrailGood : styles.guardrailNeutral}`}
                            >
                              {primarySelectedNode.loopMeta.hasHitlGate
                                ? "✓ HITL Gate"
                                : "○ No HITL gate"}
                            </span>
                          </div>
                        </div>
                      ) : null}

                      {/* Severity-sorted Diagnostics (includes owned child loop findings for graph containers) */}
                      {inspectedFindings.length > 0 ? (
                        <div>
                          <h4 className={styles.sectionLabel}>
                            Diagnostics ({inspectedFindings.length})
                          </h4>
                          <div className="flex flex-col gap-2">
                            {inspectedFindings.map((finding) => (
                              <div
                                key={finding.id}
                                className={`${styles.findingCard} ${
                                  finding.severity === "critical"
                                    ? styles.findingCritical
                                    : finding.severity === "warning"
                                      ? styles.findingWarning
                                      : styles.findingInfo
                                }`}
                              >
                                <div className="font-semibold text-foreground text-xs">
                                  {finding.title}
                                </div>
                                <p className="text-2xs leading-snug text-muted-foreground">
                                  {finding.detail}
                                </p>
                                <div>
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    onClick={() => jumpToFindingFix(finding)}
                                  >
                                    <Wand2 className="size-3" />
                                    {formatFixPresetLabel(finding.recommendedPresetId)}
                                  </Button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      {/* Connected Neighbors grouped clearly by Incoming / Outgoing */}
                      {inspectedConnections.incoming.length > 0 ||
                      inspectedConnections.outgoing.length > 0 ? (
                        <div className="flex flex-col gap-2">
                          <h4 className={styles.sectionLabel} style={{ margin: 0 }}>
                            Connected Flow
                          </h4>
                          {inspectedConnections.incoming.length > 0 ? (
                            <div>
                              <div className={styles.flowGroupLabel}>Incoming</div>
                              <div className={styles.neighborList}>
                                {inspectedConnections.incoming.map(
                                  ({ id, node, label, isCycle }) => (
                                    <button
                                      key={`in-${id}`}
                                      type="button"
                                      className={styles.neighborPill}
                                      onMouseEnter={() => setHoveredNeighborId(node.id)}
                                      onMouseLeave={() =>
                                        setHoveredNeighborId((curr) =>
                                          curr === node.id ? null : curr,
                                        )
                                      }
                                      onClick={() => handleSelectNeighbor(node.id)}
                                    >
                                      <span className="font-semibold">
                                        {formatUnifiedInlineName(node)}
                                      </span>
                                      <span className="text-muted-foreground">
                                        → {formatEdgeLabel(label, isCycle)}
                                      </span>
                                    </button>
                                  ),
                                )}
                              </div>
                            </div>
                          ) : null}
                          {inspectedConnections.outgoing.length > 0 ? (
                            <div>
                              <div className={styles.flowGroupLabel}>Outgoing</div>
                              <div className={styles.neighborList}>
                                {inspectedConnections.outgoing.map(
                                  ({ id, node, label, isCycle }) => (
                                    <button
                                      key={`out-${id}`}
                                      type="button"
                                      className={styles.neighborPill}
                                      onMouseEnter={() => setHoveredNeighborId(node.id)}
                                      onMouseLeave={() =>
                                        setHoveredNeighborId((curr) =>
                                          curr === node.id ? null : curr,
                                        )
                                      }
                                      onClick={() => handleSelectNeighbor(node.id)}
                                    >
                                      <span className="text-muted-foreground">
                                        {formatEdgeLabel(label, isCycle)} →
                                      </span>
                                      <span className="font-semibold">
                                        {formatUnifiedInlineName(node)}
                                      </span>
                                    </button>
                                  ),
                                )}
                              </div>
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {/* Source Excerpt with Copy + Line Count */}
                      {primarySelectedNode.excerpt ? (
                        <div>
                          <div className={styles.codePreviewHeader}>
                            <h4 className={styles.sectionLabel} style={{ margin: 0 }}>
                              Source Preview
                              {primarySelectedNode.metrics.lines
                                ? ` · ${primarySelectedNode.metrics.lines}L`
                                : ""}
                            </h4>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => void handleCopyExcerpt(primarySelectedNode.excerpt!)}
                              aria-label={
                                copiedExcerpt ? "Copied source excerpt" : "Copy source excerpt"
                              }
                            >
                              {copiedExcerpt ? (
                                <Check className="size-3" />
                              ) : (
                                <Copy className="size-3" />
                              )}
                              {copiedExcerpt ? "Copied" : "Copy"}
                            </Button>
                          </div>
                          <pre className={styles.codePreview}>{primarySelectedNode.excerpt}</pre>
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <div>
                        <h3 className={styles.sectionLabel}>Repository Overview</h3>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          Click any Skill, Rule, Graph, Loop, Agent, Hook, or MCP server on the
                          canvas to inspect its connections and guardrails. Hold <kbd>Shift</kbd> or{" "}
                          <kbd>⌘</kbd> to multi-select items and optimize them together.
                        </p>
                      </div>

                      {snapshot ? (
                        <div className={styles.metricGrid}>
                          <div className={styles.metricBox}>
                            <span className={styles.metricValue}>
                              ~{snapshot.summary.alwaysOnTokens.toLocaleString()}
                            </span>
                            <span className={styles.metricCaption}>Always-On Tokens</span>
                          </div>
                          <div className={styles.metricBox}>
                            <span className={styles.metricValue}>
                              ~{snapshot.summary.onDemandTokens.toLocaleString()}
                            </span>
                            <span className={styles.metricCaption}>On-Demand Tokens</span>
                          </div>
                          <div className={styles.metricBox}>
                            <span className={styles.metricValue}>
                              {snapshot.summary.counts.loops} ({snapshot.summary.counts.cyclicEdges}{" "}
                              back-edges)
                            </span>
                            <span className={styles.metricCaption}>Loops &amp; Cyclic Edges</span>
                          </div>
                          <div className={styles.metricBox}>
                            <span className={styles.metricValue}>
                              {snapshot.filesScanned.toLocaleString()} ({snapshot.scanDurationMs}ms)
                            </span>
                            <span className={styles.metricCaption}>Files Scanned</span>
                          </div>
                        </div>
                      ) : null}

                      <div>
                        <h4 className={styles.sectionLabel}>
                          Architecture Diagnostics ({inspectedFindings.length})
                        </h4>
                        {inspectedFindings.length === 0 ? (
                          <div className="flex items-center gap-2 rounded-lg border border-border bg-background p-3 text-xs text-muted-foreground">
                            <CheckCircle2
                              className="size-4 shrink-0"
                              style={{ color: "var(--deck-success)" }}
                            />
                            No guardrail or context-rot warnings detected in this workspace.
                          </div>
                        ) : (
                          <div className="flex flex-col gap-2">
                            {inspectedFindings.map((finding) => (
                              <div
                                key={finding.id}
                                className={`${styles.findingCard} ${
                                  finding.severity === "critical"
                                    ? styles.findingCritical
                                    : finding.severity === "warning"
                                      ? styles.findingWarning
                                      : styles.findingInfo
                                }`}
                              >
                                <div className="font-semibold text-foreground text-xs">
                                  {finding.title}
                                </div>
                                <p className="text-2xs leading-snug text-muted-foreground">
                                  {finding.detail}
                                </p>
                                <div className="flex items-center gap-1.5">
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    onClick={() => jumpToFindingFix(finding)}
                                  >
                                    <Wand2 className="size-3" />
                                    {formatFixPresetLabel(finding.recommendedPresetId)}
                                  </Button>
                                  {finding.nodeIds[0] ? (
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      onClick={() => {
                                        handleSelectNeighbor(finding.nodeIds[0]!);
                                      }}
                                    >
                                      Inspect
                                    </Button>
                                  ) : null}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </div>
            ) : dockTab === "optimize" ? (
              <>
                <div className={styles.scroller}>
                  <div className={styles.dockBody}>
                    {/* Selected Target Chips */}
                    <div>
                      <div className="mb-1.5 flex items-center justify-between">
                        <h4 className={styles.sectionLabel} style={{ margin: 0 }}>
                          Selected Target Context
                        </h4>
                        {selectedNodes.length > 0 ? (
                          <button
                            type="button"
                            className={styles.disclosureBtn}
                            onClick={handleClearSelection}
                          >
                            Clear
                          </button>
                        ) : null}
                      </div>
                      <div className={styles.targetChips}>
                        {selectedNodes.length === 0 ? (
                          <span className={styles.targetChip}>
                            <Layers className="size-3" />
                            Entire Repo Agentic Architecture
                          </span>
                        ) : (
                          selectedNodes.map((node) => {
                            const unifiedName = formatUnifiedInlineName(node);
                            return (
                              <span
                                key={node.id}
                                className={styles.targetChip}
                                onMouseEnter={() => setHoveredNeighborId(node.id)}
                                onMouseLeave={() =>
                                  setHoveredNeighborId((curr) => (curr === node.id ? null : curr))
                                }
                              >
                                <span
                                  className={styles.chipDot}
                                  style={{ background: NODE_KIND_META[node.kind].colorVar }}
                                />
                                {unifiedName}
                                <button
                                  type="button"
                                  className={styles.targetChipRemove}
                                  aria-label={`Remove ${unifiedName} from optimization context`}
                                  onClick={() => handleSelectNode(node.id, true)}
                                >
                                  <X className="size-3" />
                                </button>
                              </span>
                            );
                          })
                        )}
                      </div>
                    </div>

                    {/* Optimization Presets (active preset expands full summary; top 4 shown above fold) */}
                    <div>
                      <div className="mb-1.5 flex items-center justify-between">
                        <h4 className={styles.sectionLabel} style={{ margin: 0 }}>
                          Optimization Presets
                        </h4>
                        <span className="text-2xs text-muted-foreground">Ranked for selection</span>
                      </div>
                      <div
                        className={styles.presetList}
                        role="radiogroup"
                        aria-label="Optimization presets"
                        onKeyDown={(e) =>
                          handleRadioGroupKeyDown(
                            e,
                            displayedPresets.map((p) => p.id),
                            activePreset?.id ?? displayedPresets[0]?.id ?? "",
                            setSelectedPresetId,
                          )
                        }
                      >
                        {displayedPresets.map((preset) => {
                          const isActive = activePreset?.id === preset.id;
                          const isTopRecommended =
                            rankedPresets[0]?.id === preset.id &&
                            findingRecommendedPresetIds.has(preset.id);
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              role="radio"
                              tabIndex={isActive ? 0 : -1}
                              aria-checked={isActive}
                              className={`${styles.presetCard} ${isActive ? styles.presetCardActive : ""}`}
                              onClick={() => setSelectedPresetId(preset.id)}
                            >
                              <div className={styles.presetTop}>
                                <span className={styles.presetTitle}>{preset.title}</span>
                                <span
                                  className={
                                    isTopRecommended ? styles.presetBadgeRec : styles.presetBadge
                                  }
                                >
                                  {isTopRecommended ? "Recommended" : preset.badge}
                                </span>
                              </div>
                              <p
                                className={
                                  isActive ? styles.presetSummaryExpanded : styles.presetSummary
                                }
                              >
                                {preset.summary}
                              </p>
                            </button>
                          );
                        })}
                      </div>
                      {rankedPresets.length > 4 ? (
                        <button
                          type="button"
                          aria-expanded={showAllPresets}
                          className={`${styles.disclosureBtn} mt-1.5`}
                          onClick={() => setShowAllPresets((v) => !v)}
                        >
                          {showAllPresets ? (
                            <ChevronDown className="size-3.5" />
                          ) : (
                            <ChevronRight className="size-3.5" />
                          )}
                          {showAllPresets
                            ? "Show top 4 presets"
                            : `Show ${rankedPresets.length - displayedPresets.length} more presets`}
                        </button>
                      ) : null}
                    </div>

                    {/* Custom Focus Note */}
                    <div>
                      <label htmlFor={`${idPrefix}-custom-goal`} className={styles.sectionLabel}>
                        Custom Focus (Optional)
                      </label>
                      <textarea
                        id={`${idPrefix}-custom-goal`}
                        className={styles.customTextarea}
                        placeholder="e.g. Keep under 120 lines, enforce vitest backpressure, target max 3 iterations…"
                        value={customInstruction}
                        onChange={(event) => setCustomInstruction(event.target.value)}
                      />
                    </div>

                    {/* Collapsible Context Preview */}
                    <div>
                      <button
                        type="button"
                        aria-expanded={showPromptPreview}
                        className={styles.disclosureBtn}
                        onClick={() => setShowPromptPreview((v) => !v)}
                      >
                        {showPromptPreview ? (
                          <ChevronDown className="size-3.5" />
                        ) : (
                          <ChevronRight className="size-3.5" />
                        )}
                        {showPromptPreview ? "Hide" : "Preview"} chat context payload (
                        {compiledPrompt.length.toLocaleString()} chars)
                      </button>
                      {showPromptPreview ? (
                        <pre className={`${styles.codePreview} mt-2`}>{compiledPrompt}</pre>
                      ) : null}
                    </div>
                  </div>
                </div>

                {/* Single-Row Optimizer Action Footer */}
                <div className={styles.dockFooter}>
                  {onSendOptimization ? (
                    <Button
                      size="sm"
                      variant="default"
                      disabled={!compiledPrompt || sendPending}
                      onClick={handleSend}
                      className="min-w-0 flex-1"
                    >
                      <Send className="size-3.5 shrink-0" />
                      <span className="truncate">
                        {sendPending
                          ? "Sending…"
                          : (sendActionLabel ??
                            (mode === "workspace" ? "Optimize in New Chat" : "Send to Chat"))}
                      </span>
                    </Button>
                  ) : null}
                  {onStageOptimization ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!compiledPrompt || stageDisabled}
                      onClick={() => void handleStage()}
                      className="shrink-0"
                    >
                      {stagedFlash ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Wand2 className="size-3.5" />
                      )}
                      {stagedFlash ? "Staged" : (stageActionLabel ?? "Stage")}
                    </Button>
                  ) : null}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="outline"
                          disabled={!compiledPrompt}
                          onClick={() => void handleCopyPrompt()}
                          aria-label={
                            copied ? "Copied optimization brief" : "Copy optimization brief"
                          }
                          className="shrink-0"
                        />
                      }
                    >
                      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      {copied ? "Copied to clipboard" : "Copy optimization brief"}
                    </TooltipPopup>
                  </Tooltip>
                </div>
              </>
            ) : null}

            {dockTab === "create" ? (
              <>
                <div className={styles.scroller}>
                  <div className={styles.dockBody}>
                    <div>
                      <h4 className={styles.sectionLabel}>Choose Blueprint to Scaffold</h4>
                      <div
                        className={styles.blueprintGrid}
                        role="radiogroup"
                        aria-label="Agentic creation blueprints"
                        onKeyDown={(e) =>
                          handleRadioGroupKeyDown(
                            e,
                            CREATION_BLUEPRINTS.map((bp) => bp.id),
                            activeBlueprint.id,
                            handleSelectBlueprint,
                            2,
                          )
                        }
                      >
                        {CREATION_BLUEPRINTS.map((bp) => {
                          const isActive = bp.id === activeBlueprint.id;
                          return (
                            <button
                              key={bp.id}
                              type="button"
                              role="radio"
                              tabIndex={isActive ? 0 : -1}
                              aria-checked={isActive}
                              className={`${styles.blueprintChipCard} ${isActive ? styles.blueprintChipCardActive : ""}`}
                              onClick={() => handleSelectBlueprint(bp.id)}
                            >
                              <span className="inline-flex items-center gap-1.5">
                                <span
                                  className={styles.chipDot}
                                  style={{ background: NODE_KIND_META[bp.kind].colorVar }}
                                />
                                <span className="truncate text-xs font-semibold">
                                  {bp.shortLabel}
                                </span>
                              </span>
                              <span className="truncate text-2xs text-muted-foreground">
                                {bp.badge}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Full-width Name & Target Path (native <label> association: WCAG 2.5.3 Label-in-Name compliant) */}
                    <div className={styles.fieldStack}>
                      <label className={styles.fieldCol}>
                        <span className={styles.sectionLabel} style={{ margin: 0 }}>
                          Name
                        </span>
                        <input
                          type="text"
                          className={styles.fieldInput}
                          value={createName}
                          onChange={(event) => setCreateName(event.target.value)}
                        />
                      </label>
                      <div className={styles.fieldCol}>
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor={`${idPrefix}-create-path`}
                            className={styles.sectionLabel}
                            style={{ margin: 0 }}
                          >
                            Target Path
                          </label>
                          <span className="inline-flex items-center gap-2">
                            {targetPathExists ? (
                              <span className={styles.existsPill}>Exists · will merge</span>
                            ) : null}
                            {createPathOverride !== null ? (
                              <button
                                type="button"
                                className={styles.disclosureBtn}
                                onClick={() => setCreatePathOverride(null)}
                              >
                                Reset
                              </button>
                            ) : null}
                          </span>
                        </div>
                        <input
                          id={`${idPrefix}-create-path`}
                          type="text"
                          className={`${styles.fieldInput} font-mono`}
                          value={createTargetPath}
                          onChange={(event) => setCreatePathOverride(event.target.value)}
                        />
                        {createTargetPath.trim().length === 0 ? (
                          <span className="text-2xs text-muted-foreground">
                            Enter a workspace-relative path (or click Reset) to enable creation.
                          </span>
                        ) : isUnsafeTargetPath(createTargetPath) ? (
                          <span className="text-2xs" style={{ color: "var(--deck-danger)" }}>
                            Path must be workspace-relative (no leading `/` or `..` traversal).
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {/* Clean 1-line Runtime + Max Cap row + labeled Guardrails & Backpressure group */}
                    {activeBlueprint.runtimes.length > 1 || blueprintHasAnyGuardrailControl ? (
                      <div className="flex flex-col gap-2.5">
                        {activeBlueprint.runtimes.length > 1 ||
                        activeBlueprint.supportsMaxIterations ||
                        activeBlueprint.supportsConcurrency ? (
                          <div className={styles.createOptionsGrid}>
                            {activeBlueprint.runtimes.length > 1 ? (
                              <div className={styles.fieldCol}>
                                <span className={styles.sectionLabel} style={{ margin: 0 }}>
                                  Runtime
                                </span>
                                <div
                                  className={styles.miniSegmented}
                                  role="radiogroup"
                                  aria-label="Runtime language"
                                  onKeyDown={(e) =>
                                    handleRadioGroupKeyDown(
                                      e,
                                      activeBlueprint.runtimes,
                                      createRuntime,
                                      (rt) => {
                                        setCreateRuntime(rt);
                                        setCreatePathOverride(null);
                                        setPreviewFileIndex(0);
                                      },
                                    )
                                  }
                                >
                                  {activeBlueprint.runtimes.map((rt) => (
                                    <button
                                      key={rt}
                                      type="button"
                                      role="radio"
                                      tabIndex={createRuntime === rt ? 0 : -1}
                                      aria-checked={createRuntime === rt}
                                      className={`${styles.miniSegBtn} ${createRuntime === rt ? styles.miniSegBtnActive : ""}`}
                                      onClick={() => {
                                        setCreateRuntime(rt);
                                        setCreatePathOverride(null);
                                        setPreviewFileIndex(0);
                                      }}
                                    >
                                      {RUNTIME_LABELS[rt]}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            ) : null}

                            {activeBlueprint.supportsMaxIterations ||
                            activeBlueprint.supportsConcurrency
                              ? (() => {
                                  const capPresets = capPresetsForBlueprint(activeBlueprint.id);
                                  const isCustomCap =
                                    customCapOpen || !capPresets.includes(createMaxIterations);
                                  return (
                                    <div className={styles.fieldCol}>
                                      <span className={styles.sectionLabel} style={{ margin: 0 }}>
                                        {activeBlueprint.maxControlLabel ?? "Max Limit"}
                                      </span>
                                      <div className="inline-flex items-center gap-1.5">
                                        <div
                                          className={styles.miniSegmented}
                                          role="radiogroup"
                                          aria-label={
                                            activeBlueprint.maxControlLabel ?? "Maximum limit"
                                          }
                                          onKeyDown={(e) =>
                                            handleRadioGroupKeyDown(
                                              e,
                                              capPresets,
                                              createMaxIterations,
                                              (val) => {
                                                setCustomCapOpen(false);
                                                setCreateMaxIterations(val);
                                                setCustomCapDraft(String(val));
                                              },
                                            )
                                          }
                                        >
                                          {capPresets.map((cap) => (
                                            <button
                                              key={cap}
                                              type="button"
                                              role="radio"
                                              tabIndex={
                                                !isCustomCap && createMaxIterations === cap
                                                  ? 0
                                                  : isCustomCap && cap === capPresets[0]
                                                    ? 0
                                                    : -1
                                              }
                                              aria-checked={
                                                !isCustomCap && createMaxIterations === cap
                                              }
                                              className={`${styles.miniSegBtn} ${!isCustomCap && createMaxIterations === cap ? styles.miniSegBtnActive : ""}`}
                                              onClick={() => {
                                                setCustomCapOpen(false);
                                                setCreateMaxIterations(cap);
                                                setCustomCapDraft(String(cap));
                                              }}
                                            >
                                              {cap}
                                            </button>
                                          ))}
                                        </div>
                                        <button
                                          type="button"
                                          aria-pressed={isCustomCap}
                                          aria-label={`Custom ${activeBlueprint.maxControlLabel ?? "Max"}`}
                                          className={`${styles.customCapToggle} ${isCustomCap ? styles.miniSegBtnActive : ""}`}
                                          onClick={() => {
                                            setCustomCapDraft(String(createMaxIterations));
                                            setCustomCapOpen((v) => !v);
                                          }}
                                        >
                                          …
                                        </button>
                                        {isCustomCap ? (
                                          <input
                                            type="text"
                                            inputMode="numeric"
                                            value={customCapDraft}
                                            aria-label={`Custom ${activeBlueprint.maxControlLabel ?? "Max"} value`}
                                            className={styles.capNumberInput}
                                            onChange={(event) => {
                                              const raw = event.target.value.replace(/[^0-9]/g, "");
                                              setCustomCapDraft(raw);
                                              const parsed = Number.parseInt(raw, 10);
                                              if (Number.isFinite(parsed) && parsed >= 1) {
                                                setCreateMaxIterations(Math.min(50, parsed));
                                              }
                                            }}
                                            onBlur={() => {
                                              const parsed = Number.parseInt(customCapDraft, 10);
                                              const clamped =
                                                Number.isFinite(parsed) && parsed >= 1
                                                  ? Math.min(50, parsed)
                                                  : createMaxIterations;
                                              setCreateMaxIterations(clamped);
                                              setCustomCapDraft(String(clamped));
                                            }}
                                          />
                                        ) : null}
                                      </div>
                                    </div>
                                  );
                                })()
                              : null}
                          </div>
                        ) : null}

                        {activeBlueprint.supportsHitlGate ||
                        activeBlueprint.supportsBackpressure ? (
                          <div>
                            <div className={styles.sectionLabel}>Guardrails &amp; Backpressure</div>
                            <div className={styles.pillToggleRow}>
                              {activeBlueprint.supportsHitlGate ? (
                                <button
                                  type="button"
                                  aria-pressed={createHitlGate}
                                  className={`${styles.pillToggle} ${createHitlGate ? styles.pillToggleActive : ""}`}
                                  onClick={() => setCreateHitlGate((v) => !v)}
                                >
                                  {createHitlGate ? "✓ HITL Gate" : "+ HITL Gate"}
                                </button>
                              ) : null}
                              {activeBlueprint.supportsBackpressure
                                ? allowedBackpressureOptions.map((opt) => {
                                    const active = createBackpressure.has(opt.id);
                                    return (
                                      <button
                                        key={opt.id}
                                        type="button"
                                        aria-pressed={active}
                                        className={`${styles.pillToggle} ${active ? styles.pillToggleActive : ""}`}
                                        onClick={() => toggleCreateBackpressure(opt.id)}
                                      >
                                        {active ? "✓ " : ""}
                                        {opt.label}
                                      </button>
                                    );
                                  })
                                : null}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    <div>
                      <label htmlFor={`${idPrefix}-create-goal`} className={styles.sectionLabel}>
                        Goal
                      </label>
                      <textarea
                        id={`${idPrefix}-create-goal`}
                        className={styles.customTextarea}
                        placeholder="e.g. Review PR diffs against repo invariants, run vitest + tsc backpressure, and iterate until clean…"
                        value={createGoal}
                        onChange={(event) => setCreateGoal(event.target.value)}
                      />
                    </div>

                    {/* Live Starter Scaffold & Companion Scripts Preview (visible above the fold!) */}
                    <div>
                      <div className={styles.codePreviewHeader}>
                        <button
                          type="button"
                          aria-expanded={showScaffoldPreview}
                          className={styles.disclosureBtn}
                          onClick={() => setShowScaffoldPreview((v) => !v)}
                        >
                          {showScaffoldPreview ? (
                            <ChevronDown className="size-3.5" />
                          ) : (
                            <ChevronRight className="size-3.5" />
                          )}
                          Starter Scaffold ({activePreviewFile.content.split("\n").length}L
                          {previewFiles.length > 1 ? ` · ${previewFiles.length} files` : ""})
                        </button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => void handleCopyExcerpt(activePreviewFile.content)}
                          aria-label={
                            copiedExcerpt
                              ? `Copied ${basenameOf(activePreviewFile.path)}`
                              : `Copy ${basenameOf(activePreviewFile.path)}`
                          }
                        >
                          {copiedExcerpt ? (
                            <Check className="size-3" />
                          ) : (
                            <Copy className="size-3" />
                          )}
                          {copiedExcerpt
                            ? "Copied"
                            : previewFiles.length > 1
                              ? "Copy file"
                              : "Copy"}
                        </Button>
                      </div>
                      {showScaffoldPreview ? (
                        <>
                          {previewFiles.length > 1 ? (
                            <div
                              className={`${styles.miniSegmented} mb-1.5`}
                              role="tablist"
                              aria-label="Scaffold preview files"
                              onKeyDown={(e) =>
                                handleTabListKeyDown(
                                  e,
                                  previewFiles.map((f) => f.path),
                                  activePreviewFile.path,
                                  (nextPath) => {
                                    const idx = previewFiles.findIndex((f) => f.path === nextPath);
                                    if (idx >= 0) setPreviewFileIndex(idx);
                                  },
                                )
                              }
                            >
                              {previewFiles.map((file, idx) => (
                                <button
                                  key={file.path}
                                  id={`${idPrefix}-preview-file-${idx}`}
                                  type="button"
                                  role="tab"
                                  tabIndex={idx === safePreviewFileIndex ? 0 : -1}
                                  aria-selected={idx === safePreviewFileIndex}
                                  aria-controls={`${idPrefix}-preview-panel`}
                                  className={`${styles.miniSegBtn} ${idx === safePreviewFileIndex ? styles.miniSegBtnActive : ""}`}
                                  onClick={() => setPreviewFileIndex(idx)}
                                >
                                  {basenameOf(file.path)}
                                </button>
                              ))}
                            </div>
                          ) : null}
                          <pre
                            id={`${idPrefix}-preview-panel`}
                            role={previewFiles.length > 1 ? "tabpanel" : undefined}
                            aria-labelledby={
                              previewFiles.length > 1
                                ? `${idPrefix}-preview-file-${safePreviewFileIndex}`
                                : undefined
                            }
                            className={styles.codePreview}
                          >
                            {activePreviewFile.content}
                          </pre>
                        </>
                      ) : null}
                    </div>
                  </div>
                </div>

                {/* Single-Row Create Action Footer */}
                <div className={styles.dockFooter}>
                  {onSendOptimization ? (
                    <Button
                      size="sm"
                      variant="default"
                      disabled={
                        sendPending ||
                        createTargetPath.trim().length === 0 ||
                        isUnsafeTargetPath(createTargetPath)
                      }
                      onClick={handleSendCreation}
                      className="min-w-0 flex-1"
                    >
                      <Send className="size-3.5 shrink-0" />
                      <span className="truncate">
                        {sendPending
                          ? "Creating…"
                          : mode === "workspace"
                            ? "Create in New Chat"
                            : "Create in Chat"}
                      </span>
                    </Button>
                  ) : null}
                  {onStageOptimization ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={
                        stageDisabled ||
                        createTargetPath.trim().length === 0 ||
                        isUnsafeTargetPath(createTargetPath)
                      }
                      onClick={() => void handleStageCreation()}
                      className="shrink-0"
                    >
                      {stagedFlash ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Wand2 className="size-3.5" />
                      )}
                      {stagedFlash ? "Staged" : (stageActionLabel ?? "Stage")}
                    </Button>
                  ) : null}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="outline"
                          onClick={() => void handleCopyScaffold()}
                          aria-label={
                            copiedScaffold ? "Copied starter scaffold" : "Copy starter scaffold"
                          }
                          className="shrink-0"
                        />
                      }
                    >
                      {copiedScaffold ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      {copiedScaffold
                        ? "Copied starter code"
                        : previewFiles.length > 1
                          ? `Copy all ${previewFiles.length} scaffold files`
                          : "Copy starter code"}
                    </TooltipPopup>
                  </Tooltip>
                </div>
              </>
            ) : null}
          </div>
        </aside>
      </div>
    </div>
  );
}
