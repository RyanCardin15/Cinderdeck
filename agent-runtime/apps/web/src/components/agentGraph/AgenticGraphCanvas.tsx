import type {
  AgenticFinding,
  AgenticGraphEdge,
  AgenticGraphNode,
  AgenticNodeKind,
} from "@cinderdeck/contracts/deckhand/agenticGraph";
import { HelpCircle, Maximize2, Minus, Plus } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { observeResize } from "~/lib/observeResize";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { computeAgenticGraphLayout, type GraphLayoutMode } from "./graphLayout";
import styles from "./agenticGraph.module.css";

export const NODE_KIND_META: Record<
  AgenticNodeKind,
  { readonly label: string; readonly short: string; readonly colorVar: string }
> = {
  rule: { label: "Rules", short: "RULE", colorVar: "var(--ag-rule)" },
  skill: { label: "Skills", short: "SKILL", colorVar: "var(--ag-skill)" },
  graph: { label: "Graphs", short: "GRAPH", colorVar: "var(--ag-graph)" },
  "graph-node": { label: "Graph Nodes", short: "NODE", colorVar: "var(--ag-graph)" },
  loop: { label: "Loops", short: "LOOP", colorVar: "var(--ag-loop)" },
  agent: { label: "Agents", short: "AGENT", colorVar: "var(--ag-agent)" },
  hook: { label: "Hooks", short: "HOOK", colorVar: "var(--ag-hook)" },
  mcp: { label: "MCP", short: "MCP", colorVar: "var(--ag-mcp)" },
  workflow: { label: "Workflows", short: "FLOW", colorVar: "var(--ag-workflow)" },
  command: { label: "Commands", short: "CMD", colorVar: "var(--ag-command)" },
};

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Splits long parenthetical cycle/framework labels cleanly into a crisp 1-line card title and
 * secondary descriptor so hero loop cards (`pr_review`, `Stop`, `ralph.sh`) NEVER mid-word truncate
 * and share consistent naming across Canvas, Cycles cards, and Inspector.
 */
export function formatUnifiedCardHeader(node: AgenticGraphNode): {
  readonly title: string;
  readonly secondaryDetail: string | null;
} {
  let label = node.label.trim();
  if (node.framework) {
    const escapedFw = node.framework.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stripped = label
      .replace(new RegExp(`\\s*\\(${escapedFw}(?:\\s+Send|\\s+Flow)?\\)$`, "i"), "")
      .replace(/\s*\(Cinderdeck\)$/i, "");
    if (stripped.trim().length > 0) label = stripped.trim();
  }
  // Split `pr_review Cycle (generator ⇄ evaluator)` or `Stop (Verification Loop)` into title + subtitle detail
  const cycleParen = label.match(/^(.+?)(?:\s+Cycle)?\s*\(([^)]+)\)$/i);
  if (cycleParen && (node.kind === "loop" || node.loopMeta)) {
    const base = cycleParen[1]!.trim();
    const detail = cycleParen[2]!.trim();
    if (base.length > 0 && detail.length > 0) {
      return { title: base, secondaryDetail: detail };
    }
  }
  // Strip redundant parenthetical directory suffix on rule cards (e.g. `typescript.mdc (.cursor/rules)`)
  if (node.kind === "rule") {
    const ruleDirStripped = label.replace(/\s*\(\.(?:cursor|claude|github)\/[^)]+\)$/i, "").trim();
    if (ruleDirStripped.length > 0) label = ruleDirStripped;
  }
  return { title: label, secondaryDetail: null };
}

export function formatUnifiedInlineName(node: AgenticGraphNode): string {
  const header = formatUnifiedCardHeader(node);
  return header.secondaryDetail ? `${header.title} · ${header.secondaryDetail}` : header.title;
}

function formatCanvasEdgePillLabel(label: string, isCycle: boolean): string {
  if (!isCycle) return label;
  return label.includes("↻") ? label : `${label} ↻`;
}

function formatCanvasCardSubtitle(
  node: AgenticGraphNode,
  displayTitle: string,
  secondaryDetail: string | null,
): string {
  if (secondaryDetail) {
    if (node.framework && !secondaryDetail.toLowerCase().includes(node.framework.toLowerCase())) {
      const combined = `${secondaryDetail} · ${node.framework}`;
      // Keep hero loop subtitles crisp & untruncated (avoid `generator ⇄ evaluator · Lang...`)
      return combined.length <= 28 ? combined : secondaryDetail;
    }
    return secondaryDetail;
  }
  const raw = (node.subtitle ?? node.filePath ?? node.framework ?? "").replace(
    /@modelcontextprotocol\//g,
    "",
  );
  if (!node.loopMeta) return raw;
  // Top-right card badge already renders BOUNDED / UNBOUNDED: strip redundant repetition from subtitle
  const cleaned = raw
    .replace(/\s*·\s*UNBOUNDED\b/gi, "")
    .replace(/\bUNBOUNDED\s+/gi, "")
    .replace(/\bUNBOUNDED\b/gi, "")
    .trim();
  if (cleaned && cleaned !== node.loopMeta.loopKind) return cleaned;
  if (node.filePath) {
    const fileName = node.filePath.split("/").pop() ?? node.filePath;
    const fileStem = fileName.replace(/\.[^.]+$/, "").toLowerCase();
    const titleStem = displayTitle.split(/[\s(]/)[0]?.toLowerCase() ?? "";
    // Avoid repeating filename when card title already carries the same stem (e.g. `pr_review` + `pr_review_graph.py`)
    if (titleStem.length >= 3 && fileStem.startsWith(titleStem)) {
      return node.framework
        ? `${node.loopMeta.loopKind} · ${node.framework}`
        : node.loopMeta.loopKind;
    }
    return `${node.loopMeta.loopKind} · ${fileName}`;
  }
  return cleaned || node.loopMeta.loopKind;
}

const BACKPRESSURE_SHORT_LABELS: Record<string, string> = {
  "test-suite": "Tests",
  typecheck: "Typecheck",
  linter: "Lint",
  "structured-evaluator": "Eval",
  "verification-gate": "Gate",
};

function formatBackpressureLine(signals: readonly string[]): string {
  const mapped = signals.map((s) => BACKPRESSURE_SHORT_LABELS[s] ?? s);
  if (mapped.length <= 2) return `✓ ${mapped.join(" · ")}`;
  return `✓ ${mapped.slice(0, 2).join(" · ")} +${mapped.length - 2}`;
}

function edgeStrokeColor(edge: AgenticGraphEdge): string {
  if (edge.isCycle || edge.kind === "loop-back") return "var(--ag-loop)";
  if (edge.kind === "parallel") return "var(--ag-graph)";
  if (edge.kind === "conditional" || edge.kind === "intercepts") return "var(--ag-hook)";
  if (edge.kind === "uses-tool") return "var(--ag-mcp)";
  if (edge.kind === "mirrors") return "var(--ag-skill)";
  return "var(--ag-edge-default)";
}

function edgeMarkerEnd(edge: AgenticGraphEdge): string {
  if (edge.isCycle || edge.kind === "loop-back") return "url(#ag-arrow-cycle)";
  if (edge.kind === "parallel") return "url(#ag-arrow-parallel)";
  if (edge.kind === "conditional" || edge.kind === "intercepts") return "url(#ag-arrow-hook)";
  if (edge.kind === "uses-tool") return "url(#ag-arrow-mcp)";
  if (edge.kind === "mirrors") return "url(#ag-arrow-skill)";
  return "url(#ag-arrow-default)";
}

function charWidthFactor(ch: string): number {
  if ("ilI1.,:;|! `'".includes(ch)) return 0.5;
  if ("rtfjk()-/[]".includes(ch)) return 0.7;
  if ("mwMW@#%&⇄→".includes(ch)) return 1.4;
  if (ch >= "A" && ch <= "Z") return 1.14;
  return 1.0;
}

function measureProportionalPx(text: string, fontSize: number): number {
  const unit = fontSize * 0.57;
  let width = 0;
  for (let i = 0; i < text.length; i += 1) {
    width += unit * charWidthFactor(text[i]!);
  }
  return width;
}

/**
 * Proportional pixel-width truncation for proportional sans-serif SVG text,
 * avoiding premature clipping on narrow characters (`i`, `l`, `r`, `t`, `_`, spaces).
 */
function truncateToPx(text: string, maxPx: number, fontSize: number): string {
  const unit = fontSize * 0.57;
  let width = 0;
  let cutIdx = text.length;
  for (let i = 0; i < text.length; i += 1) {
    width += unit * charWidthFactor(text[i]!);
    if (width > maxPx - unit * 1.5 && cutIdx === text.length) {
      cutIdx = i;
    }
  }
  if (width <= maxPx) return text;
  return `${text.slice(0, Math.max(4, cutIdx)).trimEnd()}…`;
}

function safeClipId(id: string): string {
  return `ag-clip-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

interface AgenticGraphCanvasProps {
  readonly nodes: readonly AgenticGraphNode[];
  readonly edges: readonly AgenticGraphEdge[];
  readonly findingsById: ReadonlyMap<string, AgenticFinding>;
  readonly nodeFindingsById?: ReadonlyMap<string, readonly AgenticFinding[]> | undefined;
  readonly layoutMode: GraphLayoutMode;
  readonly selectedIds: ReadonlySet<string>;
  readonly externalHoveredId?: string | null;
  readonly compact?: boolean;
  readonly onSelectNode: (nodeId: string, multi: boolean) => void;
  readonly onOpenNodeFile?: ((node: AgenticGraphNode) => void) | undefined;
  readonly onClearSelection: () => void;
}

export function AgenticGraphCanvas({
  nodes,
  edges,
  findingsById,
  nodeFindingsById,
  layoutMode,
  selectedIds,
  externalHoveredId = null,
  compact = false,
  onSelectNode,
  onOpenNodeFile,
  onClearSelection,
}: AgenticGraphCanvasProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState({ x: 20, y: 20, scale: 1 });
  const [internalHoveredId, setInternalHoveredId] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);
  const userAdjustedTransformRef = useRef(false);
  const panOrigin = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  const activeInternalHoveredId =
    internalHoveredId && nodes.some((n) => n.id === internalHoveredId) ? internalHoveredId : null;
  const hoveredId = externalHoveredId ?? activeInternalHoveredId;

  const layout = computeAgenticGraphLayout(nodes, edges, layoutMode);

  const fitToView = (resetUserFlag = true) => {
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    if (resetUserFlag) userAdjustedTransformRef.current = false;
    const padding = compact ? 12 : 18;
    const scaleX = (rect.width - padding * 2) / Math.max(layout.width, 1);
    const scaleY = (rect.height - padding * 2) / Math.max(layout.height, 1);
    const rawFitScale = Math.min(scaleX, scaleY);
    const nextScale = Math.max(0.42, Math.min(1.04, rawFitScale));
    const centeredX = Math.round((rect.width - layout.width * nextScale) / 2);
    const centeredY = Math.round((rect.height - layout.height * nextScale) / 2);
    // When large graphs clamp at 0.42 zoom, top-left anchor so the entry lane is always immediately visible
    const nextX = rawFitScale < 0.42 ? Math.max(padding, centeredX) : centeredX;
    const nextY = rawFitScale < 0.42 ? Math.max(padding, centeredY) : centeredY;
    setTransform({ x: nextX, y: nextY, scale: nextScale });
  };

  // oxlint-disable-next-line cinderdeck/no-unreasoned-state-sync -- measures DOM viewport rect to refit SVG camera whenever graph dimensions change
  useEffect(() => {
    fitToView(true);
  }, [fitToView]);

  // oxlint-disable-next-line cinderdeck/no-unreasoned-state-sync -- subscribes to container resize events to refit canvas before user pans
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    return observeResize(el, () => {
      if (!userAdjustedTransformRef.current) {
        fitToView(false);
      }
    });
  }, [fitToView]);

  // oxlint-disable-next-line cinderdeck/no-unreasoned-state-sync -- attaches non-passive wheel listener so preventDefault blocks page scroll during canvas zoom/pan
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      userAdjustedTransformRef.current = true;
      const rect = el.getBoundingClientRect();
      const cursorX = event.clientX - rect.left;
      const cursorY = event.clientY - rect.top;

      if (event.ctrlKey || event.metaKey) {
        // Proportional exponential scaling feels smooth on both macOS trackpad pinch and discrete mouse wheels
        const factor = Math.max(0.84, Math.min(1.18, Math.exp(-event.deltaY * 0.01)));
        setTransform((curr) => {
          const nextScale = Math.max(0.28, Math.min(2.2, curr.scale * factor));
          const ratio = nextScale / curr.scale;
          return {
            scale: nextScale,
            x: cursorX - (cursorX - curr.x) * ratio,
            y: cursorY - (cursorY - curr.y) * ratio,
          };
        });
      } else {
        setTransform((curr) => ({
          ...curr,
          x: curr.x - event.deltaX,
          y: curr.y - event.deltaY,
        }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const zoomBy = (factor: number) => {
    userAdjustedTransformRef.current = true;
    setTransform((curr) => {
      const nextScale = Math.max(0.28, Math.min(2.2, curr.scale * factor));
      const el = viewportRef.current;
      if (!el) return { ...curr, scale: nextScale };
      const rect = el.getBoundingClientRect();
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const ratio = nextScale / curr.scale;
      return {
        scale: nextScale,
        x: cx - (cx - curr.x) * ratio,
        y: cy - (cy - curr.y) * ratio,
      };
    });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as Element | null;
    if (target?.closest("[data-graph-node='true']") || target?.closest("button")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setPanning(true);
    panOrigin.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: transform.x,
      originY: transform.y,
      moved: false,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = panOrigin.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    const dx = event.clientX - origin.startX;
    const dy = event.clientY - origin.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      origin.moved = true;
      userAdjustedTransformRef.current = true;
    }
    setTransform((curr) => ({
      ...curr,
      x: origin.originX + dx,
      y: origin.originY + dy,
    }));
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = panOrigin.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    if (!origin.moved) {
      onClearSelection();
    }
    panOrigin.current = null;
    setPanning(false);
  };

  const handleViewportKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Never intercept keyboard shortcuts when focus is inside the zoom/help toolbar
    const target = event.target as Element | null;
    if (target?.closest("[role='toolbar']")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClearSelection();
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomBy(1.18);
    } else if (event.key === "-") {
      event.preventDefault();
      zoomBy(0.84);
    } else if (event.key === "0") {
      event.preventDefault();
      fitToView(true);
    } else if (
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "ArrowUp" ||
      event.key === "ArrowDown"
    ) {
      event.preventDefault();
      const step = event.shiftKey ? 120 : 48;
      const dx = event.key === "ArrowLeft" ? step : event.key === "ArrowRight" ? -step : 0;
      const dy = event.key === "ArrowUp" ? step : event.key === "ArrowDown" ? -step : 0;
      userAdjustedTransformRef.current = true;
      setTransform((curr) => ({ ...curr, x: curr.x + dx, y: curr.y + dy }));
    }
  };

  const panNodeIntoView = (placed: { x: number; y: number; width: number; height: number }) => {
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    setTransform((curr) => {
      const sx = placed.x * curr.scale + curr.x;
      const sy = placed.y * curr.scale + curr.y;
      const sw = placed.width * curr.scale;
      const sh = placed.height * curr.scale;
      const margin = 8;
      const inView =
        sx >= margin &&
        sy >= margin &&
        sx + sw <= rect.width - margin &&
        sy + sh <= rect.height - margin;
      if (inView) return curr;
      return {
        scale: curr.scale,
        x: rect.width / 2 - (placed.x + placed.width / 2) * curr.scale,
        y: rect.height / 2 - (placed.y + placed.height / 2) * curr.scale,
      };
    });
  };

  // oxlint-disable-next-line cinderdeck/no-unreasoned-state-sync -- centers newly selected off-screen node in the SVG camera using live DOM viewport dimensions
  useEffect(() => {
    if (selectedIds.size !== 1) return;
    const targetId = [...selectedIds][0]!;
    const placed = layout.nodes.find((n) => n.node.id === targetId);
    if (!placed) return;
    panNodeIntoView(placed);
  }, [layout.nodes, panNodeIntoView, selectedIds]);

  // Keep focusSeeds distinct from 1-hop neighborhood so unrelated neighbor-to-neighbor edges never light up
  const focusSeeds = hoveredId ? new Set([hoveredId]) : selectedIds.size > 0 ? selectedIds : null;

  const highlightedIds = (() => {
    if (!focusSeeds) return null;
    const connected = new Set<string>(focusSeeds);
    for (const edge of edges) {
      if (focusSeeds.has(edge.source)) connected.add(edge.target);
      if (focusSeeds.has(edge.target)) connected.add(edge.source);
    }
    return connected;
  })();

  const legendKinds = (() => {
    let hasCycle = false;
    let hasParallel = false;
    let hasHook = false;
    let hasMcp = false;
    let hasMirrors = false;
    let hasDefault = false;
    for (const e of edges) {
      if (e.isCycle || e.kind === "loop-back") hasCycle = true;
      else if (e.kind === "parallel") hasParallel = true;
      else if (e.kind === "conditional" || e.kind === "intercepts") hasHook = true;
      else if (e.kind === "uses-tool") hasMcp = true;
      else if (e.kind === "mirrors") hasMirrors = true;
      else hasDefault = true;
    }
    return { hasCycle, hasParallel, hasHook, hasMcp, hasMirrors, hasDefault };
  })();

  const handleNodeKeyDown = (event: ReactKeyboardEvent<SVGGElement>, node: AgenticGraphNode) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      if (node.filePath && onOpenNodeFile) {
        event.preventDefault();
        event.stopPropagation();
        onOpenNodeFile(node);
      }
      return;
    }
    if (
      (event.key === "o" || event.key === "O") &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      if (node.filePath && onOpenNodeFile) {
        event.preventDefault();
        event.stopPropagation();
        onOpenNodeFile(node);
      }
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      onSelectNode(node.id, event.shiftKey || event.metaKey || event.ctrlKey);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClearSelection();
    } else if (
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "ArrowUp" ||
      event.key === "ArrowDown"
    ) {
      // Do not pan the canvas away from a focused node card when arrow keys are pressed on it
      event.stopPropagation();
    }
  };

  return (
    <div
      ref={viewportRef}
      tabIndex={0}
      className={`${styles.canvasViewport} ${panning ? styles.canvasViewportPanning : ""}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={(event) => {
        const target = event.target as Element | null;
        if (!target?.closest("[data-graph-node='true']") && !target?.closest("button")) {
          fitToView(true);
        }
      }}
      onKeyDown={handleViewportKeyDown}
      role="region"
      aria-label="Interactive agentic graph canvas"
    >
      <svg className={styles.canvasSvg}>
        <defs>
          <marker
            id="ag-arrow-default"
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--ag-edge-default)" />
          </marker>
          <marker
            id="ag-arrow-cycle"
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="var(--ag-loop)" />
          </marker>
          <marker
            id="ag-arrow-parallel"
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--ag-graph)" />
          </marker>
          <marker
            id="ag-arrow-hook"
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--ag-hook)" />
          </marker>
          <marker
            id="ag-arrow-mcp"
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--ag-mcp)" />
          </marker>
          <marker
            id="ag-arrow-skill"
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--ag-skill)" />
          </marker>
          <filter id="ag-cycle-glow" x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur stdDeviation="2.2" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          {layout.nodes.map(({ node, width, height }) => (
            <clipPath key={node.id} id={safeClipId(node.id)}>
              <rect x={0} y={0} width={width} height={height} rx={10} />
            </clipPath>
          ))}
        </defs>

        <g transform={`translate(${transform.x}, ${transform.y}) scale(${transform.scale})`}>
          {/* Layer 1: Column Lane Backgrounds & Headers (8px horizontal pad keeps ≥7px clear of inter-lane risers!) */}
          {layout.lanes.map((lane) => (
            <g key={`${lane.column}:${lane.title}`}>
              <rect
                x={lane.x - 8}
                y={10}
                width={lane.width + 16}
                height={Math.max(120, layout.lanesBottomY - 10)}
                rx={12}
                fill="var(--ag-lane-bg)"
                stroke="var(--ag-lane-stroke)"
                strokeDasharray="4 4"
              />
              <text
                x={lane.x}
                y={30}
                fontSize={10.8}
                fontWeight={700}
                letterSpacing="0.06em"
                fill="var(--muted-foreground)"
              >
                {lane.title.toUpperCase()} ({lane.count})
              </text>
            </g>
          ))}

          {/* Layer 1.5: Selection Halos (rendered beneath edges so arrowheads are never occluded) */}
          {layout.nodes.map(({ node, x, y, width, height }) => {
            if (!selectedIds.has(node.id)) return null;
            return (
              <rect
                key={`halo:${node.id}`}
                x={x - 4}
                y={y - 4}
                width={width + 8}
                height={height + 8}
                rx={13}
                fill="none"
                stroke="var(--primary)"
                strokeWidth={2}
                opacity={0.85}
                style={{ pointerEvents: "none" }}
              />
            );
          })}

          {/* Layer 2: Directed & Cyclic Edge Curves */}
          {layout.edges.map(({ edge, path }) => {
            const isCycle = edge.isCycle || edge.kind === "loop-back";
            const isConnectedToFocus =
              focusSeeds === null || focusSeeds.has(edge.source) || focusSeeds.has(edge.target);
            const opacity = isConnectedToFocus
              ? isCycle
                ? 0.96
                : focusSeeds === null
                  ? 0.38
                  : 0.9
              : 0.2;
            const stroke = edgeStrokeColor(edge);

            return (
              <path
                key={edge.id}
                d={path}
                opacity={opacity}
                className={`${styles.edgePath} ${isCycle ? styles.edgeCycleAnimated : ""}`}
                stroke={stroke}
                strokeWidth={isCycle ? 2.4 : edge.kind === "conditional" ? 1.8 : 1.5}
                strokeDasharray={
                  isCycle
                    ? "7 5"
                    : edge.kind === "mirrors" || edge.kind === "references"
                      ? "4 4"
                      : undefined
                }
                markerEnd={edgeMarkerEnd(edge)}
                filter={isCycle && isConnectedToFocus ? "url(#ag-cycle-glow)" : undefined}
              />
            );
          })}

          {/* Layer 3: Interactive Node Cards */}
          {layout.nodes.map(({ node, x, y, width, height }) => {
            const meta = NODE_KIND_META[node.kind];
            const isSelected = selectedIds.has(node.id);
            const isHovered = hoveredId === node.id;
            const isDimmed = highlightedIds !== null && !highlightedIds.has(node.id);
            const nodeFindings =
              nodeFindingsById?.get(node.id) ??
              node.findingIds
                .map((id) => findingsById.get(id))
                .filter((f): f is AgenticFinding => f !== undefined);
            const hasCritical = nodeFindings.some((f) => f.severity === "critical");
            const hasWarning = nodeFindings.some((f) => f.severity === "warning");
            const severityColor = hasCritical
              ? "var(--deck-danger)"
              : hasWarning
                ? "var(--deck-warning)"
                : null;
            const header = formatUnifiedCardHeader(node);
            const displayTitle = header.title;
            const subtitleText = formatCanvasCardSubtitle(
              node,
              displayTitle,
              header.secondaryDetail,
            );

            return (
              <g
                key={node.id}
                data-graph-node="true"
                data-node-id={node.id}
                className={styles.nodeGroup}
                transform={`translate(${x}, ${y})`}
                opacity={isDimmed ? 0.48 : 1}
                tabIndex={0}
                role="button"
                aria-pressed={isSelected}
                aria-label={`${meta.label}: ${header.secondaryDetail ? `${displayTitle} (${header.secondaryDetail})` : displayTitle}`}
                onFocus={(event) => {
                  // Only auto-pan on keyboard focus so pointer clicks never yank a card out from under mouseup
                  if (event.currentTarget.matches(":focus-visible")) {
                    panNodeIntoView({ x, y, width, height });
                  }
                }}
                onMouseEnter={() => setInternalHoveredId(node.id)}
                onMouseLeave={() =>
                  setInternalHoveredId((curr) => (curr === node.id ? null : curr))
                }
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectNode(node.id, event.shiftKey || event.metaKey || event.ctrlKey);
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  if (node.filePath && onOpenNodeFile) {
                    onOpenNodeFile(node);
                  }
                }}
                onKeyDown={(event) => handleNodeKeyDown(event, node)}
              >
                <title>
                  {[node.label, node.filePath, node.description].filter(Boolean).join(": ")}
                </title>

                {/* Main Card */}
                <rect
                  className={styles.nodeCard}
                  x={0}
                  y={0}
                  width={width}
                  height={height}
                  rx={10}
                  fill={
                    isSelected
                      ? "color-mix(in srgb, var(--primary) 7%, var(--card))"
                      : "var(--card)"
                  }
                  stroke={
                    isSelected ? "var(--primary)" : isHovered ? meta.colorVar : "var(--border)"
                  }
                  strokeWidth={isSelected || isHovered ? 1.8 : 1}
                />

                {/* Clipped Left Accent Bar & Card Content (clipped cleanly to card rx=10 so corners never bleed) */}
                <g clipPath={`url(#${safeClipId(node.id)})`}>
                  <rect x={0.5} y={0.5} width={4.5} height={height - 1} fill={meta.colorVar} />
                  {/* Kind Badge */}
                  <text
                    x={13}
                    y={19}
                    fontSize={10}
                    fontWeight={700}
                    letterSpacing="0.06em"
                    fill={meta.colorVar}
                  >
                    {meta.short}
                  </text>

                  {/* Framework / Token micro-label top right */}
                  <text
                    x={width - (severityColor ? 22 : 10)}
                    y={19}
                    textAnchor="end"
                    fontSize={10}
                    fontWeight={node.loopMeta && !node.loopMeta.bounded ? 700 : 500}
                    fill={
                      node.loopMeta && !node.loopMeta.bounded
                        ? "var(--deck-danger)"
                        : "var(--muted-foreground)"
                    }
                  >
                    {node.loopMeta
                      ? node.loopMeta.bounded
                        ? node.kind === "hook"
                          ? "BOUNDED ↻"
                          : "BOUNDED"
                        : node.kind === "hook"
                          ? "UNBOUNDED ↻"
                          : "UNBOUNDED"
                      : node.metrics.estimatedTokens
                        ? `~${node.metrics.estimatedTokens}t`
                        : truncateText(node.framework ?? "", 14)}
                  </text>

                  {/* Primary Title (crisp legibility at default ~78-82% fit zoom) */}
                  {(() => {
                    const titleFontSize =
                      displayTitle.length > 30 ? 12 : displayTitle.length > 24 ? 12.6 : 13.5;
                    return (
                      <text
                        x={13}
                        y={39}
                        fontSize={titleFontSize}
                        fontWeight={650}
                        fill="var(--foreground)"
                      >
                        {truncateToPx(displayTitle, width - 20, titleFontSize)}
                      </text>
                    );
                  })()}

                  {/* Subtitle / Path (baseline y=56 -> 17px below title) */}
                  <text x={13} y={56} fontSize={11.5} fill="var(--muted-foreground)">
                    {truncateToPx(subtitleText, width - 22, 11.5)}
                  </text>

                  {/* Bottom status tag (baseline y=75 -> 19px below subtitle, zero collision!) */}
                  {height >= 80 && (node.loopMeta || node.scope) ? (
                    <text
                      x={13}
                      y={height - 13}
                      fontSize={10.5}
                      fontWeight={600}
                      fill={
                        node.loopMeta
                          ? node.loopMeta.hasBackpressure ||
                            node.loopMeta.boundSignal === "bounded batch cursor"
                            ? "var(--deck-success)"
                            : "var(--deck-warning)"
                          : "var(--muted-foreground)"
                      }
                    >
                      {truncateToPx(
                        node.loopMeta
                          ? node.loopMeta.hasBackpressure
                            ? formatBackpressureLine(node.loopMeta.backpressureSignals)
                            : node.loopMeta.boundSignal === "bounded batch cursor"
                              ? "✓ Batch cursor"
                              : "⚠ Missing backpressure"
                          : node.scope === "always-on"
                            ? "● Always-on context"
                            : node.scope === "glob-scoped"
                              ? "◐ Glob-scoped"
                              : node.scope === "lifecycle"
                                ? "◆ Lifecycle hook"
                                : node.scope === "runtime"
                                  ? `◇ ${node.framework ?? "Runtime"}`
                                  : "○ On-demand",
                        width - 22,
                        10.5,
                      )}
                    </text>
                  ) : null}
                </g>

                {/* Health Severity Indicator Dot */}
                {severityColor ? (
                  <circle cx={width - 12} cy={15.5} r={4} fill={severityColor} />
                ) : null}
              </g>
            );
          })}

          {/* Layer 4: Edge Label Pills (visible-only de-overlap + node-box avoidance + crisp 9.5px legibility) */}
          {(() => {
            const visiblePills: Array<{
              edge: AgenticGraphEdge;
              labelX: number;
              labelY: number;
              isCycle: boolean;
              isSameColVertical: boolean;
              labelText: string;
              pillW: number;
            }> = [];
            for (const { edge, labelX, labelY, isSameColVertical } of layout.edges) {
              if (!edge.label) continue;
              const isCycle = edge.isCycle || edge.kind === "loop-back";
              const isConnectedToFocus =
                focusSeeds === null
                  ? isCycle
                  : focusSeeds.has(edge.source) || focusSeeds.has(edge.target);
              if (!isConnectedToFocus) continue;
              const rawPill = formatCanvasEdgePillLabel(edge.label, isCycle);
              const labelText = truncateToPx(rawPill, 62, 10);
              const textWidthPx = measureProportionalPx(labelText, 10);
              const pillW = Math.min(72, Math.max(34, Math.ceil(textWidthPx) + 12));
              const baseY = labelY;
              let candidateY = baseY;
              // Adjacent same-column vertical pills sit cleanly centered in the 36px row gap
              // (15px tall -> 10.5px clear on each side: 5px halo + 5.5px breathing room + arrowhead!)
              if (!isSameColVertical) {
                for (let attempt = 0; attempt < 8; attempt += 1) {
                  const collidesPill = visiblePills.some(
                    (prev) =>
                      Math.abs(prev.labelX - labelX) < (prev.pillW + pillW) / 2 + 6 &&
                      Math.abs(prev.labelY - candidateY) < 20,
                  );
                  // Account for the 4px selection halo around each card so pills never graze halo borders
                  const collidesNode = layout.nodes.some(
                    (n) =>
                      labelX + pillW / 2 > n.x - 6 &&
                      labelX - pillW / 2 < n.x + n.width + 6 &&
                      candidateY + 9.5 > n.y - 8 &&
                      candidateY - 9.5 < n.y + n.height + 8,
                  );
                  if (!collidesPill && !collidesNode) break;
                  const step = Math.ceil((attempt + 1) / 2) * 20 * (attempt % 2 === 0 ? 1 : -1);
                  candidateY = Math.max(52, baseY + step);
                }
              }
              visiblePills.push({
                edge,
                labelX,
                labelY: candidateY,
                isCycle,
                isSameColVertical: Boolean(isSameColVertical),
                labelText,
                pillW,
              });
            }
            return visiblePills.map(
              ({ edge, labelX, labelY, isCycle, isSameColVertical, labelText, pillW }) => {
                const pillH = isSameColVertical ? 15 : 18;
                return (
                  <g
                    key={`lbl:${edge.id}`}
                    transform={`translate(${labelX}, ${labelY})`}
                    style={{ pointerEvents: "none" }}
                  >
                    <rect
                      x={-pillW / 2}
                      y={-pillH / 2}
                      width={pillW}
                      height={pillH}
                      rx={pillH / 2}
                      fill="var(--card)"
                      stroke={isCycle ? "var(--ag-loop)" : "var(--border)"}
                      strokeWidth={1}
                    />
                    <text
                      textAnchor="middle"
                      y={isSameColVertical ? 3 : 3.4}
                      fontSize={isSameColVertical ? 9.5 : 10.2}
                      fontWeight={isCycle ? 700 : 550}
                      fill={isCycle ? "var(--ag-loop)" : "var(--muted-foreground)"}
                    >
                      {labelText}
                    </text>
                  </g>
                );
              },
            );
          })()}
        </g>
      </svg>

      {/* Zoom, Fit & Shortcuts Controls */}
      <div className={styles.canvasControls} role="toolbar" aria-label="Graph zoom controls">
        <Button size="icon-xs" variant="ghost" aria-label="Zoom out" onClick={() => zoomBy(0.84)}>
          <Minus className="size-3.5" />
        </Button>
        <button
          type="button"
          className={styles.zoomLabel}
          onClick={() => fitToView(true)}
          aria-label={`Zoom ${Math.round(transform.scale * 100)}%: reset to fit view`}
        >
          {Math.round(transform.scale * 100)}%
        </button>
        <Button size="icon-xs" variant="ghost" aria-label="Zoom in" onClick={() => zoomBy(1.18)}>
          <Plus className="size-3.5" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Fit graph to view"
          onClick={() => fitToView(true)}
        >
          <Maximize2 className="size-3.5" />
        </Button>
        {!compact ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button size="icon-xs" variant="ghost" aria-label="Canvas navigation shortcuts" />
              }
            >
              <HelpCircle className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              Drag/scroll to pan · ⌘/Ctrl+Scroll or +/− to zoom · 0 or double-click canvas to fit ·
              Shift+Click to multi-select · Double-click node to open file
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>

      {/* Dynamic Edge Legend: renders only edge kinds present in the current topology */}
      {!compact && edges.length > 0 ? (
        <div className={styles.canvasLegend} aria-hidden="true">
          {legendKinds.hasCycle ? (
            <span className={styles.legendItem}>
              <span
                style={{
                  width: 16,
                  height: 0,
                  borderTop: "2px dashed var(--ag-loop)",
                  display: "inline-block",
                }}
              />
              Cyclic Loop
            </span>
          ) : null}
          {legendKinds.hasParallel ? (
            <span className={styles.legendItem}>
              <span
                style={{
                  width: 14,
                  height: 2,
                  background: "var(--ag-graph)",
                  display: "inline-block",
                }}
              />
              Parallel
            </span>
          ) : null}
          {legendKinds.hasHook ? (
            <span className={styles.legendItem}>
              <span
                style={{
                  width: 14,
                  height: 2,
                  background: "var(--ag-hook)",
                  display: "inline-block",
                }}
              />
              Conditional / Hook
            </span>
          ) : null}
          {legendKinds.hasMcp ? (
            <span className={styles.legendItem}>
              <span
                style={{
                  width: 14,
                  height: 2,
                  background: "var(--ag-mcp)",
                  display: "inline-block",
                }}
              />
              MCP / Tool
            </span>
          ) : null}
          {legendKinds.hasMirrors ? (
            <span className={styles.legendItem}>
              <span
                style={{
                  width: 14,
                  height: 0,
                  borderTop: "2px dashed var(--ag-skill)",
                  display: "inline-block",
                }}
              />
              Mirrors
            </span>
          ) : null}
          {legendKinds.hasDefault ? (
            <span className={styles.legendItem}>
              <span
                style={{
                  width: 14,
                  height: 2,
                  background: "var(--ag-edge-default)",
                  display: "inline-block",
                }}
              />
              Governs / Flow
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
