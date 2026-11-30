import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

export const AGENTIC_GRAPH_METHOD = "deckhand.agentic-graph.scan";

export const AgenticGraphScanInput = Schema.Struct({
  cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  includeContentPreview: Schema.optionalKey(Schema.Boolean),
});
export type AgenticGraphScanInput = typeof AgenticGraphScanInput.Type;

export const AgenticNodeKind = Schema.Literals([
  "graph",
  "graph-node",
  "loop",
  "skill",
  "rule",
  "agent",
  "hook",
  "mcp",
  "workflow",
  "command",
]);
export type AgenticNodeKind = typeof AgenticNodeKind.Type;

export const AgenticNodeScope = Schema.Literals([
  "always-on",
  "glob-scoped",
  "on-demand",
  "lifecycle",
  "runtime",
]);
export type AgenticNodeScope = typeof AgenticNodeScope.Type;

export const AgenticLoopKind = Schema.Literals([
  "evaluator-optimizer",
  "react-tool",
  "plan-execute",
  "ralph-reset",
  "retry-loop",
  "multi-agent-cycle",
  "state-graph-cycle",
  "stop-hook-loop",
]);
export type AgenticLoopKind = typeof AgenticLoopKind.Type;

export const AgenticEdgeKind = Schema.Literals([
  "flow",
  "conditional",
  "loop-back",
  "parallel",
  "governs",
  "invokes",
  "uses-tool",
  "intercepts",
  "mirrors",
  "references",
]);
export type AgenticEdgeKind = typeof AgenticEdgeKind.Type;

export const AgenticFindingSeverity = Schema.Literals(["critical", "warning", "info"]);
export type AgenticFindingSeverity = typeof AgenticFindingSeverity.Type;

export const AgenticFindingCode = Schema.Literals([
  "unbounded-loop",
  "missing-backpressure",
  "missing-hitl-gate",
  "bloated-always-on-rule",
  "bloated-skill",
  "weak-skill-trigger",
  "duplicate-mirror-drift",
  "rule-overload",
  "missing-stop-hook",
  "broad-mcp-surface",
  "orphan-artifact",
]);
export type AgenticFindingCode = typeof AgenticFindingCode.Type;

export const AgenticLoopMeta = Schema.Struct({
  loopKind: AgenticLoopKind,
  bounded: Schema.Boolean,
  boundSignal: Schema.optionalKey(Schema.String),
  hasBackpressure: Schema.Boolean,
  backpressureSignals: Schema.Array(Schema.String),
  hasHitlGate: Schema.Boolean,
  exitCondition: Schema.optionalKey(Schema.String),
  cycleNodeIds: Schema.Array(Schema.String),
});
export type AgenticLoopMeta = typeof AgenticLoopMeta.Type;

export const AgenticNodeMetrics = Schema.Struct({
  lines: Schema.optionalKey(NonNegativeInt),
  estimatedTokens: Schema.optionalKey(NonNegativeInt),
  scriptCount: Schema.optionalKey(NonNegativeInt),
  referenceCount: Schema.optionalKey(NonNegativeInt),
  inDegree: NonNegativeInt,
  outDegree: NonNegativeInt,
});
export type AgenticNodeMetrics = typeof AgenticNodeMetrics.Type;

export const AgenticGraphNode = Schema.Struct({
  id: Schema.String,
  kind: AgenticNodeKind,
  label: Schema.String,
  subtitle: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  filePath: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(PositiveInt),
  framework: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(AgenticNodeScope),
  globs: Schema.optionalKey(Schema.Array(Schema.String)),
  parentGraphId: Schema.optionalKey(Schema.String),
  metrics: AgenticNodeMetrics,
  loopMeta: Schema.optionalKey(AgenticLoopMeta),
  tags: Schema.Array(Schema.String),
  excerpt: Schema.optionalKey(Schema.String),
  contentHash: Schema.optionalKey(Schema.String),
  findingIds: Schema.Array(Schema.String),
});
export type AgenticGraphNode = typeof AgenticGraphNode.Type;

export const AgenticGraphEdge = Schema.Struct({
  id: Schema.String,
  source: Schema.String,
  target: Schema.String,
  kind: AgenticEdgeKind,
  label: Schema.optionalKey(Schema.String),
  isCycle: Schema.Boolean,
  condition: Schema.optionalKey(Schema.String),
});
export type AgenticGraphEdge = typeof AgenticGraphEdge.Type;

export const AgenticLoopSummary = Schema.Struct({
  id: Schema.String,
  nodeId: Schema.String,
  name: Schema.String,
  loopKind: AgenticLoopKind,
  framework: Schema.String,
  filePath: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(PositiveInt),
  bounded: Schema.Boolean,
  boundSignal: Schema.optionalKey(Schema.String),
  hasBackpressure: Schema.Boolean,
  backpressureSignals: Schema.Array(Schema.String),
  hasHitlGate: Schema.Boolean,
  exitCondition: Schema.optionalKey(Schema.String),
  cyclePath: Schema.Array(Schema.String),
  severity: Schema.Literals(["healthy", "warning", "critical"]),
});
export type AgenticLoopSummary = typeof AgenticLoopSummary.Type;

export const AgenticFinding = Schema.Struct({
  id: Schema.String,
  code: AgenticFindingCode,
  severity: AgenticFindingSeverity,
  title: Schema.String,
  detail: Schema.String,
  recommendation: Schema.String,
  nodeIds: Schema.Array(Schema.String),
  filePath: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(PositiveInt),
  recommendedPresetId: Schema.String,
});
export type AgenticFinding = typeof AgenticFinding.Type;

export const AgenticGraphCounts = Schema.Struct({
  graphs: NonNegativeInt,
  loops: NonNegativeInt,
  unboundedLoops: NonNegativeInt,
  skills: NonNegativeInt,
  rules: NonNegativeInt,
  agents: NonNegativeInt,
  hooks: NonNegativeInt,
  mcpServers: NonNegativeInt,
  workflows: NonNegativeInt,
  commands: NonNegativeInt,
  nodes: NonNegativeInt,
  edges: NonNegativeInt,
  cyclicEdges: NonNegativeInt,
  findings: NonNegativeInt,
});
export type AgenticGraphCounts = typeof AgenticGraphCounts.Type;

export const AgenticDetectedToolchain = Schema.Struct({
  manager: Schema.String,
  testCmd: Schema.String,
  typecheckCmd: Schema.String,
  lintCmd: Schema.String,
});
export type AgenticDetectedToolchain = typeof AgenticDetectedToolchain.Type;

export const AgenticGraphSummary = Schema.Struct({
  healthScore: NonNegativeInt,
  alwaysOnTokens: NonNegativeInt,
  onDemandTokens: NonNegativeInt,
  counts: AgenticGraphCounts,
  frameworksDetected: Schema.Array(Schema.String),
  detectedToolchain: Schema.optionalKey(AgenticDetectedToolchain),
});
export type AgenticGraphSummary = typeof AgenticGraphSummary.Type;

export const AgenticGraphSnapshot = Schema.Struct({
  cwd: Schema.String,
  scannedAt: Schema.String,
  scanDurationMs: NonNegativeInt,
  filesScanned: NonNegativeInt,
  truncated: Schema.Boolean,
  summary: AgenticGraphSummary,
  nodes: Schema.Array(AgenticGraphNode),
  edges: Schema.Array(AgenticGraphEdge),
  loops: Schema.Array(AgenticLoopSummary),
  findings: Schema.Array(AgenticFinding),
});
export type AgenticGraphSnapshot = typeof AgenticGraphSnapshot.Type;

export class AgenticGraphScanError extends Schema.TaggedError<AgenticGraphScanError>()(
  "AgenticGraphScanError",
  {
    reason: Schema.String,
    code: Schema.optionalKey(Schema.String),
  },
) {}
