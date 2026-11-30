import type {
  AgenticGraphEdge,
  AgenticGraphNode,
  AgenticNodeKind,
} from "@cinderdeck/contracts/deckhand/agenticGraph";

export type GraphLayoutMode = "architecture" | "loops";

export interface PositionedNode {
  readonly node: AgenticGraphNode;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly column: number;
  readonly row: number;
  readonly laneTitle: string;
}

export interface RoutedEdge {
  readonly edge: AgenticGraphEdge;
  readonly path: string;
  readonly labelX: number;
  readonly labelY: number;
  readonly isBackArc: boolean;
  readonly isSameColVertical?: boolean;
}

export interface GraphLaneHeader {
  readonly column: number;
  readonly x: number;
  readonly width: number;
  readonly title: string;
  readonly count: number;
}

export interface ComputedGraphLayout {
  readonly nodes: readonly PositionedNode[];
  readonly edges: readonly RoutedEdge[];
  readonly lanes: readonly GraphLaneHeader[];
  readonly lanesBottomY: number;
  readonly width: number;
  readonly height: number;
}

const NODE_WIDTH = 200;
const NODE_HEIGHT = 88;
const COMPACT_NODE_WIDTH = 184;
const COMPACT_NODE_HEIGHT = 74;
const ARCH_COL_GAP = 72;
const LOOPS_COL_GAP = 76;
const ARCH_ROW_GAP = 36;
const LOOPS_ROW_GAP = 28;
const PADDING_X = 14;
const LANE_TOP = 10;
const LANE_HEADER_CLEARANCE = 38;

const ARCHITECTURE_LANES: ReadonlyArray<{
  readonly title: string;
  readonly kinds: readonly AgenticNodeKind[];
}> = [
  { title: "Rules & Contracts", kinds: ["rule"] },
  { title: "Skills & Agents", kinds: ["skill", "agent", "command"] },
  { title: "Graphs & Workflows", kinds: ["graph", "workflow", "graph-node"] },
  { title: "Runtime Loops", kinds: ["loop"] },
  { title: "Hooks & MCP Tools", kinds: ["hook", "mcp"] },
];

function laneIndexForKind(kind: AgenticNodeKind): number {
  const index = ARCHITECTURE_LANES.findIndex((lane) => lane.kinds.includes(kind));
  return index >= 0 ? index : 2;
}

function computeLoopModeColumns(
  nodes: readonly AgenticGraphNode[],
  edges: readonly AgenticGraphEdge[],
): Map<string, number> {
  const col = new Map<string, number>();

  // Col 0: Graphs / Workflows / Entry nodes
  // Col 1: Graph step nodes & Loops
  // Col 2: Hooks / Guardrails / Terminal nodes
  for (const n of nodes) {
    if (n.kind === "graph" || n.kind === "workflow") {
      col.set(n.id, 0);
    } else if (n.kind === "hook" || n.kind === "mcp") {
      col.set(n.id, 2);
    } else if (n.kind === "loop") {
      col.set(n.id, 1);
    } else {
      if (n.label === "START") col.set(n.id, 0);
      else if (n.label === "END" || n.label === "End") col.set(n.id, 2);
      else col.set(n.id, 1);
    }
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const forwardTargets = new Map<string, string[]>();
  const stepInDegree = new Map<string, number>();
  for (const n of nodes) {
    forwardTargets.set(n.id, []);
    stepInDegree.set(n.id, 0);
  }
  const isFlowStep = (n: AgenticGraphNode | undefined): boolean =>
    Boolean(n && (n.kind === "graph-node" || (n.kind === "loop" && n.parentGraphId)));

  for (const e of edges) {
    if (e.isCycle || e.kind === "loop-back" || e.source === e.target) continue;
    forwardTargets.get(e.source)?.push(e.target);
    // Compute step in-degree strictly over step-to-step forward edges (`graph-node` & child Mastra
    // `.dountil`/`.dowhile` `loop` steps) so container edges (`graph -> DraftNode`) never block relaxation.
    const srcNode = nodeById.get(e.source);
    const dstNode = nodeById.get(e.target);
    if (isFlowStep(srcNode) && isFlowStep(dstNode)) {
      stepInDegree.set(e.target, (stepInDegree.get(e.target) ?? 0) + 1);
    }
  }

  // Longest-path topological relaxation (handles diamond DAGs & Mastra loop chains cleanly via re-queuing on improvement)
  const hasFlowSteps = nodes.some((n) => isFlowStep(n));
  if (hasFlowSteps) {
    const queue = nodes
      .filter((n) => isFlowStep(n) && (n.label === "START" || (stepInDegree.get(n.id) ?? 0) === 0))
      .map((n) => n.id);
    const inQueue = new Set<string>(queue);
    let maxStepCol = 1;
    let relaxations = 0;
    const maxRelaxations = Math.max(32, nodes.length * 8);
    while (queue.length > 0 && relaxations < maxRelaxations) {
      const curr = queue.shift()!;
      inQueue.delete(curr);
      relaxations += 1;
      const currCol = col.get(curr) ?? 1;
      for (const next of forwardTargets.get(curr) ?? []) {
        const nextNode = nodeById.get(next);
        if (!isFlowStep(nextNode) || !nextNode || nextNode.label === "START") continue;
        const isTerminal = nextNode.label === "END" || nextNode.label === "End";
        const proposed = Math.min(isTerminal ? 6 : 5, currCol + 1);
        if (proposed > (col.get(next) ?? 0)) {
          col.set(next, proposed);
          maxStepCol = Math.max(maxStepCol, proposed);
          if (!inQueue.has(next)) {
            inQueue.add(next);
            queue.push(next);
          }
        }
      }
    }
    if (maxStepCol >= 2) {
      for (const n of nodes) {
        if (n.kind === "hook" || n.kind === "mcp") {
          col.set(n.id, Math.max(col.get(n.id) ?? 2, maxStepCol + 1));
        }
      }
    }
  }
  return col;
}

/** Builds a smooth orthogonal rounded-corner SVG path through a list of waypoints. */
function buildRoundedOrthogonalPath(
  points: ReadonlyArray<readonly [number, number]>,
  radius = 12,
): string {
  if (points.length < 2) return "";
  const first = points[0]!;
  let d = `M ${first[0]} ${first[1]}`;
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;
    const dx1 = curr[0] - prev[0];
    const dy1 = curr[1] - prev[1];
    const len1 = Math.hypot(dx1, dy1);
    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    const len2 = Math.hypot(dx2, dy2);
    const r = Math.min(radius, len1 / 2, len2 / 2);
    if (r < 1) {
      d += ` L ${curr[0]} ${curr[1]}`;
      continue;
    }
    const p1x = curr[0] - (dx1 / len1) * r;
    const p1y = curr[1] - (dy1 / len1) * r;
    const p2x = curr[0] + (dx2 / len2) * r;
    const p2y = curr[1] + (dy2 / len2) * r;
    d += ` L ${p1x} ${p1y} Q ${curr[0]} ${curr[1]} ${p2x} ${p2y}`;
  }
  const last = points[points.length - 1]!;
  d += ` L ${last[0]} ${last[1]}`;
  return d;
}

export function computeAgenticGraphLayout(
  visibleNodes: readonly AgenticGraphNode[],
  visibleEdges: readonly AgenticGraphEdge[],
  mode: GraphLayoutMode,
): ComputedGraphLayout {
  if (visibleNodes.length === 0) {
    return { nodes: [], edges: [], lanes: [], lanesBottomY: 260, width: 640, height: 300 };
  }

  const colGap = mode === "loops" ? LOOPS_COL_GAP : ARCH_COL_GAP;
  const rowGap = mode === "loops" ? LOOPS_ROW_GAP : ARCH_ROW_GAP;
  const paddingBottom = mode === "loops" ? 10 : 20;

  const buckets = new Map<number, AgenticGraphNode[]>();
  const laneTitles = new Map<number, string>();

  if (mode === "architecture") {
    for (const node of visibleNodes) {
      const col = laneIndexForKind(node.kind);
      const list = buckets.get(col) ?? [];
      list.push(node);
      buckets.set(col, list);
      laneTitles.set(col, ARCHITECTURE_LANES[col]?.title ?? "Components");
    }
  } else {
    const loopCols = computeLoopModeColumns(visibleNodes, visibleEdges);
    for (const node of visibleNodes) {
      const col = loopCols.get(node.id) ?? 1;
      const list = buckets.get(col) ?? [];
      list.push(node);
      buckets.set(col, list);
    }
    const maxLoopCol = Math.max(...buckets.keys());
    for (const [col, list] of buckets.entries()) {
      const hasGuardrailOrExit = list.some(
        (n) => n.kind === "hook" || n.kind === "mcp" || n.label === "END" || n.label === "End",
      );
      const hasLoop = list.some((n) => n.kind === "loop");
      if (col === 0) {
        laneTitles.set(col, "Entry & Graphs");
      } else if (col === maxLoopCol && hasGuardrailOrExit) {
        laneTitles.set(col, "Guardrails & Exits");
      } else if (hasLoop) {
        laneTitles.set(col, "Active Cycles & Loops");
      } else {
        laneTitles.set(col, `Stage ${col}`);
      }
    }
  }

  // Re-index non-empty columns contiguously so there are no empty gaps
  const sortedRawCols = [...buckets.keys()].sort((a, b) => a - b);
  const rawColToIdx = new Map<number, number>();
  sortedRawCols.forEach((rawCol, idx) => rawColToIdx.set(rawCol, idx));

  const nodeColLookup = new Map<string, number>();
  for (const [rawCol, list] of buckets.entries()) {
    const idx = rawColToIdx.get(rawCol) ?? 0;
    for (const n of list) nodeColLookup.set(n.id, idx);
  }

  // Dynamically size overhead channel from actual overhead cyclic arc count so slot 2+ never collide
  let overheadArcEstimate = 0;
  for (const edge of visibleEdges) {
    const sc = nodeColLookup.get(edge.source);
    const tc = nodeColLookup.get(edge.target);
    if (sc === undefined || tc === undefined) continue;
    if (edge.isCycle || edge.kind === "loop-back" || sc > tc) {
      overheadArcEstimate += 1;
    }
  }
  const topOverheadChannel =
    overheadArcEstimate === 0
      ? 10
      : Math.min(
          84,
          Math.max(mode === "loops" ? 48 : 56, 32 + Math.min(3, overheadArcEstimate) * 16),
        );
  const paddingTop = LANE_TOP + LANE_HEADER_CLEARANCE + topOverheadChannel;

  const positionedNodes: PositionedNode[] = [];
  const positionById = new Map<string, PositionedNode>();
  const lanes: GraphLaneHeader[] = [];

  let maxBottom = paddingTop + NODE_HEIGHT;
  let currentX = PADDING_X;

  for (let colIdx = 0; colIdx < sortedRawCols.length; colIdx += 1) {
    const rawCol = sortedRawCols[colIdx]!;
    const rawNodes = buckets.get(rawCol)!;
    // Sort within column: nodes with findings/cycles first, then by degree desc, then alphabetically
    const colNodes = [...rawNodes].sort((a, b) => {
      const aPri = (a.findingIds.length > 0 ? 4 : 0) + (a.kind === "loop" ? 3 : 0);
      const bPri = (b.findingIds.length > 0 ? 4 : 0) + (b.kind === "loop" ? 3 : 0);
      if (bPri !== aPri) return bPri - aPri;
      const degDiff =
        b.metrics.inDegree + b.metrics.outDegree - (a.metrics.inDegree + a.metrics.outDegree);
      if (degDiff !== 0) return degDiff;
      return a.label.localeCompare(b.label);
    });

    const allCompact = colNodes.every((n) => n.kind === "graph-node");
    const colWidth = allCompact ? COMPACT_NODE_WIDTH : NODE_WIDTH;
    const itemHeight = allCompact ? COMPACT_NODE_HEIGHT : NODE_HEIGHT;

    lanes.push({
      column: colIdx,
      x: currentX,
      width: colWidth,
      title: laneTitles.get(rawCol) ?? `Column ${colIdx + 1}`,
      count: colNodes.length,
    });

    // Top-align every column cleanly directly beneath the lane header & overhead arc channel
    const startY = paddingTop;

    for (let rowIdx = 0; rowIdx < colNodes.length; rowIdx += 1) {
      const node = colNodes[rowIdx]!;
      const y = startY + rowIdx * (itemHeight + rowGap);
      const placed: PositionedNode = {
        node,
        x: currentX,
        y,
        width: colWidth,
        height: itemHeight,
        column: colIdx,
        row: rowIdx,
        laneTitle: laneTitles.get(rawCol) ?? "",
      };
      positionedNodes.push(placed);
      positionById.set(node.id, placed);
      maxBottom = Math.max(maxBottom, y + itemHeight);
    }

    currentX += colWidth + colGap;
  }

  const routedEdges: RoutedEdge[] = [];
  let overheadArcCounter = 0;
  let bypassCounter = 0;
  // Per-gutter local track counters partition the open channel BETWEEN dashed lane borders (±8px)
  // and the center back-arc riser (colGap * 0.5 = 36px) so vertical risers NEVER touch dashed lane
  // borders or overlap opposite-direction risers!
  const outTrackByCol = new Map<number, number>();
  const inTrackByCol = new Map<number, number>();
  const adjBackTrackByCol = new Map<number, number>();
  const rightEntryPortByNode = new Map<string, number>();
  const nextOutOffset = (col: number): number => {
    const idx = outTrackByCol.get(col) ?? 0;
    outTrackByCol.set(col, idx + 1);
    return 15 + (idx % 4) * 4.5; // +15, +19.5, +24, +28.5 (≥7px clear of +8 lane border & ≥7.5px clear of 36px center)
  };
  const nextInOffset = (col: number): number => {
    const idx = inTrackByCol.get(col) ?? 0;
    inTrackByCol.set(col, idx + 1);
    return 15 + (idx % 4) * 4.5; // -15, -19.5, -24, -28.5 (≥7px clear of -8 lane border & ≥7.5px clear of 36px center)
  };
  const nextAdjBackX = (srcCol: number, srcX: number, dstRightX: number): number => {
    const idx = adjBackTrackByCol.get(srcCol) ?? 0;
    adjBackTrackByCol.set(srcCol, idx + 1);
    // Keep strictly clear of the center overhead riser (`srcX - colGap * 0.5`) AND dashed lane borders (±8px)
    return idx % 2 === 0 ? dstRightX + 18 : srcX - 18;
  };
  const nextRightEntryY = (dst: PositionedNode): number => {
    const idx = rightEntryPortByNode.get(dst.node.id) ?? 0;
    rightEntryPortByNode.set(dst.node.id, idx + 1);
    const ratios = [0.64, 0.36, 0.5];
    return dst.y + dst.height * ratios[idx % ratios.length]!;
  };

  const colCountByColumn = new Map<number, number>();
  for (const lane of lanes) {
    colCountByColumn.set(lane.column, lane.count);
  }
  // Reserve space inside `lanesBottomY` for any bottom-row self-loop arc so it never pierces the dashed lane border
  let hasBottomSelfLoop = false;
  for (const edge of visibleEdges) {
    if (edge.source !== edge.target) continue;
    const p = positionById.get(edge.source);
    if (!p) continue;
    const colCount = colCountByColumn.get(p.column) ?? 1;
    if (p.row > 0 && p.row === colCount - 1) {
      hasBottomSelfLoop = true;
      break;
    }
  }
  const lanesBottomY = maxBottom + (hasBottomSelfLoop ? 34 : 16);
  let maxBypassY = lanesBottomY;

  const allocOverheadY = (): number => {
    const slot = overheadArcCounter;
    overheadArcCounter += 1;
    // Stack upward from 28px above row-0 cards (`24px` above the 4px selection halo) so pills & r=14 corners never crowd halos
    return Math.max(LANE_TOP + LANE_HEADER_CLEARANCE + 6, paddingTop - 28 - (slot % 3) * 16);
  };

  for (const edge of visibleEdges) {
    const src = positionById.get(edge.source);
    const dst = positionById.get(edge.target);
    if (!src || !dst) continue;

    // 1. Self-loop arc: above row 0, below last row in column (contained inside lanesBottomY), or right gutter for middle rows
    if (src.node.id === dst.node.id) {
      const colCount = colCountByColumn.get(src.column) ?? 1;
      const x1 = src.x + src.width * 0.7;
      const x2 = src.x + src.width * 0.3;
      if (src.row === 0) {
        const y1 = src.y;
        const apexY = Math.max(LANE_TOP + LANE_HEADER_CLEARANCE + 6, y1 - 30);
        const path = `M ${x1} ${y1} C ${x1 + 14} ${apexY}, ${x2 - 14} ${apexY}, ${x2} ${y1}`;
        routedEdges.push({
          edge,
          path,
          labelX: src.x + src.width * 0.5,
          labelY: 0.25 * y1 + 0.75 * apexY,
          isBackArc: true,
        });
      } else if (src.row === colCount - 1) {
        const y1 = src.y + src.height;
        const dropY = y1 + 26;
        maxBypassY = Math.max(maxBypassY, dropY + 12);
        const path = `M ${x1} ${y1} C ${x1 + 14} ${dropY}, ${x2 - 14} ${dropY}, ${x2} ${y1}`;
        routedEdges.push({
          edge,
          path,
          labelX: src.x + src.width * 0.5,
          labelY: 0.25 * y1 + 0.75 * dropY,
          isBackArc: true,
        });
      } else {
        const rx = src.x + src.width;
        const ry1 = src.y + src.height * 0.28;
        const ry2 = src.y + src.height * 0.72;
        const bow = Math.min(colGap * 0.52, 34);
        const path = `M ${rx} ${ry1} C ${rx + bow} ${ry1 - 8}, ${rx + bow} ${ry2 + 8}, ${rx} ${ry2}`;
        routedEdges.push({
          edge,
          path,
          labelX: rx + bow * 0.9,
          labelY: src.y + src.height * 0.5,
          isBackArc: true,
        });
      }
      continue;
    }

    // Same-column connections: adjacent stacked cards connect vertically center-to-center; non-adjacent cards bow along the right edge.
    if (src.column === dst.column) {
      const isBack = edge.isCycle || edge.kind === "loop-back" || src.row > dst.row;
      if (Math.abs(dst.row - src.row) === 1) {
        const goingDown = src.row < dst.row;
        const cx = src.x + src.width * 0.5;
        const y1 = goingDown ? src.y + src.height : src.y;
        const y2 = goingDown ? dst.y : dst.y + dst.height;
        const path = `M ${cx} ${y1} L ${cx} ${y2}`;
        routedEdges.push({
          edge,
          path,
          labelX: cx,
          labelY: (y1 + y2) / 2,
          isBackArc: isBack,
          isSameColVertical: true,
        });
      } else {
        const x1 = src.x + src.width;
        const y1 = src.y + src.height * (src.row < dst.row ? 0.82 : 0.22);
        const x2 = dst.x + dst.width;
        const y2 = dst.y + dst.height * (src.row < dst.row ? 0.18 : 0.86);
        const bow = Math.min(colGap * (isBack ? 0.34 : 0.32), 26);
        const path = `M ${x1} ${y1} C ${x1 + bow} ${y1}, ${x2 + bow} ${y2}, ${x2} ${y2}`;
        routedEdges.push({
          edge,
          path,
          labelX: x1 + bow,
          labelY: (y1 + y2) / 2,
          isBackArc: isBack,
        });
      }
      continue;
    }

    // 3. Back-edge / cyclic feedback edge across columns (ONLY allocate overhead slot on branches that use it!)
    if (edge.isCycle || edge.kind === "loop-back" || src.column > dst.column) {
      if (dst.row > 0 && src.column > dst.column) {
        // Target is below row 0: route via inter-column gutter or dedicated bottom bypass bus below all lanes
        const x1 = src.x;
        const y1 = src.y + src.height * 0.65;
        const x2 = dst.x + dst.width;
        const y2 = nextRightEntryY(dst);
        if (src.column - dst.column === 1) {
          const midX = nextAdjBackX(src.column, x1, x2);
          const path = buildRoundedOrthogonalPath(
            [
              [x1, y1],
              [midX, y1],
              [midX, y2],
              [x2, y2],
            ],
            12,
          );
          routedEdges.push({
            edge,
            path,
            labelX: midX,
            labelY: (y1 + y2) / 2,
            isBackArc: true,
          });
        } else {
          const gutterSrc = src.x - nextInOffset(src.column);
          const gutterDst = dst.x + dst.width + nextOutOffset(dst.column);
          const channelY = lanesBottomY + 14 + bypassCounter * 14;
          bypassCounter += 1;
          maxBypassY = Math.max(maxBypassY, channelY + 14);
          const path = buildRoundedOrthogonalPath(
            [
              [x1, y1],
              [gutterSrc, y1],
              [gutterSrc, channelY],
              [gutterDst, channelY],
              [gutterDst, y2],
              [x2, y2],
            ],
            12,
          );
          routedEdges.push({
            edge,
            path,
            labelX: (gutterSrc + gutterDst) / 2,
            labelY: channelY,
            isBackArc: true,
          });
        }
      } else if (src.row > 0 && src.column > dst.column) {
        // Exit left side of src into the dedicated CENTER riser of the inter-column gutter (clear of left/right bypass bands),
        // rise to arcChannelY, then sweep cleanly into top-right of dst.
        const arcChannelY = allocOverheadY();
        const x1 = src.x;
        const y1 = src.y + src.height * 0.3;
        const x2 = dst.x + dst.width * 0.68;
        const y2 = dst.y;
        const gutterX = src.x - colGap * 0.5;
        const path = buildRoundedOrthogonalPath(
          [
            [x1, y1],
            [gutterX, y1],
            [gutterX, arcChannelY],
            [x2, arcChannelY],
            [x2, y2],
          ],
          14,
        );
        routedEdges.push({
          edge,
          path,
          // Place pill cleanly along the flat top horizontal span between x2 and gutterX
          labelX: (x2 + gutterX) / 2,
          labelY: arcChannelY,
          isBackArc: true,
        });
      } else if (src.column < dst.column && (src.row > 0 || dst.row > 0)) {
        // Left-to-right cyclic edge below row 0: route underneath via dedicated bottom bypass bus
        const slotIdx = bypassCounter;
        bypassCounter += 1;
        const x1 = src.x + src.width;
        const y1 = src.y + src.height * 0.68;
        const x2 = dst.x;
        const y2 = dst.y + dst.height * 0.68;
        const rightGutterX = src.x + src.width + nextOutOffset(src.column);
        const leftGutterX = dst.x - nextInOffset(dst.column);
        const channelY = lanesBottomY + 14 + slotIdx * 14;
        maxBypassY = Math.max(maxBypassY, channelY + 14);
        const path = buildRoundedOrthogonalPath(
          [
            [x1, y1],
            [rightGutterX, y1],
            [rightGutterX, channelY],
            [leftGutterX, channelY],
            [leftGutterX, y2],
            [x2, y2],
          ],
          12,
        );
        routedEdges.push({
          edge,
          path,
          labelX: (rightGutterX + leftGutterX) / 2,
          labelY: channelY,
          isBackArc: true,
        });
      } else {
        // Row-0 overhead cyclic Bezier: anchor label strictly to the true Bezier apex `midY` so the pill never floats off its curve
        const arcChannelY = allocOverheadY();
        const x1 = src.x + src.width * 0.36;
        const y1 = src.y;
        const x2 = dst.x + dst.width * 0.56;
        const y2 = dst.y;
        const path = `M ${x1} ${y1} C ${x1} ${arcChannelY}, ${x2} ${arcChannelY}, ${x2} ${y2}`;
        const midY = 0.125 * (y1 + y2) + 0.75 * arcChannelY;
        routedEdges.push({
          edge,
          path,
          labelX: (x1 + x2) / 2,
          labelY: midY,
          isBackArc: true,
        });
      }
      continue;
    }

    // 4. Multi-column skipping edge (dst.column - src.column > 1):
    // Route cleanly through dedicated left/right gutter bands & bottom bypass bus BELOW all dashed lane containers!
    if (dst.column - src.column > 1) {
      const slotIdx = bypassCounter;
      bypassCounter += 1;
      const x1 = src.x + src.width;
      const y1 = src.y + src.height * (0.56 + (slotIdx % 2) * 0.12);
      const x2 = dst.x;
      const y2 = dst.y + dst.height * (0.56 + (slotIdx % 2) * 0.12);
      const rightGutterX = src.x + src.width + nextOutOffset(src.column);
      const leftGutterX = dst.x - nextInOffset(dst.column);
      const channelY = lanesBottomY + 14 + slotIdx * 14;
      maxBypassY = Math.max(maxBypassY, channelY + 14);
      const path = buildRoundedOrthogonalPath(
        [
          [x1, y1],
          [rightGutterX, y1],
          [rightGutterX, channelY],
          [leftGutterX, channelY],
          [leftGutterX, y2],
          [x2, y2],
        ],
        12,
      );
      routedEdges.push({
        edge,
        path,
        labelX: (rightGutterX + leftGutterX) / 2,
        labelY: channelY,
        isBackArc: false,
      });
      continue;
    }

    // 5. Adjacent-column left-to-right cubic Bezier curve
    const x1 = src.x + src.width;
    const y1 = src.y + src.height / 2;
    const x2 = dst.x;
    const y2 = dst.y + dst.height / 2;
    const dx = Math.max(30, (x2 - x1) * 0.48);
    const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    routedEdges.push({
      edge,
      path,
      labelX: (x1 + x2) / 2,
      labelY: (y1 + y2) / 2,
      isBackArc: false,
    });
  }

  // Keep true curve-anchor labelY untouched here so hidden edges never pre-displace visible pills;
  // AgenticGraphCanvas performs visible-only pill de-overlap at render time.
  const totalWidth = Math.max(540, currentX - colGap + PADDING_X);
  const totalHeight = Math.max(
    220,
    Math.max(maxBottom, maxBypassY, ...routedEdges.map((r) => r.labelY + 24)) + paddingBottom,
  );

  return {
    nodes: positionedNodes,
    edges: routedEdges,
    lanes,
    lanesBottomY,
    width: totalWidth,
    height: totalHeight,
  };
}
