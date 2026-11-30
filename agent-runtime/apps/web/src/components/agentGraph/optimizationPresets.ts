import type {
  AgenticFinding,
  AgenticGraphNode,
  AgenticGraphSnapshot,
  AgenticNodeKind,
} from "@cinderdeck/contracts/deckhand/agenticGraph";

export type OptimizationCategory = "safety" | "context" | "topology" | "evaluation" | "governance";

export interface OptimizationPreset {
  readonly id: string;
  readonly title: string;
  readonly shortLabel: string;
  readonly badge: string;
  readonly category: OptimizationCategory;
  readonly summary: string;
  readonly targetKinds: readonly (AgenticNodeKind | "repo")[];
  readonly directives: readonly string[];
  readonly deliverables: readonly string[];
}

export const OPTIMIZATION_PRESETS: readonly OptimizationPreset[] = [
  {
    id: "harden-loop-guardrails",
    title: "Harden Loop Guardrails & Backpressure",
    shortLabel: "Harden Loop",
    badge: "Safety + Backpressure",
    category: "safety",
    summary:
      "Add hard iteration/token ceilings, external ground-truth verification (tests/typecheck/structured evaluator), stagnation detection, and safe fallback exits.",
    targetKinds: ["loop", "graph", "graph-node", "hook", "workflow", "repo"],
    directives: [
      "Audit every cyclic edge and retry loop in the selected target(s) for deterministic termination guarantees.",
      "Enforce explicit code-owned governor ceilings (max_iterations / recursion_limit / maxSteps / wall-clock timeout) outside the LLM's control.",
      "Replace or augment LLM self-critique with deterministic external backpressure (compiler, typecheck, unit tests, linter, or a typed structured evaluator schema returning `{ approved, score, defects }`).",
      "Add stagnation/oscillation detection (abort or escalate if the diff or evaluator score stops improving across consecutive iterations).",
      "Ensure irreversible side-effect transitions include an explicit HITL approval gate or interrupt point.",
    ],
    deliverables: [
      "Root-cause guardrail audit for each selected loop/cycle",
      "Concrete code/config edits adding bounded ceilings, external backpressure, and graceful exit paths",
      "Verification test or dry-run check proving the loop halts cleanly on both pass and max-iteration exhaustion",
    ],
  },
  {
    id: "upgrade-evaluator-optimizer",
    title: "Upgrade to Evaluator-Optimizer Loop",
    shortLabel: "Eval-Opt Loop",
    badge: "Cyclic Pattern",
    category: "topology",
    summary:
      "Transform single-pass chains or ad-hoc retries into an Anthropic-style Generator ↔ Structured Evaluator feedback cycle with typed rubrics.",
    targetKinds: ["graph", "graph-node", "workflow", "loop", "agent", "command", "repo"],
    directives: [
      "Identify where single-pass execution or naive retries silently emit flawed outputs.",
      "Introduce an explicit Evaluator node/step separated from the Generator prompt to avoid self-grading bias.",
      "Require structured output from the Evaluator (`approved: boolean`, `defects: string[]`, `next_action`) paired with objective programmatic checks where possible.",
      "Route failed evaluations back to the Generator with ONLY targeted critique deltas (not raw polluted history) under a strict max-iteration cap (e.g., 3–5).",
    ],
    deliverables: [
      "Updated graph/workflow topology diagram (Generator → Evaluator → Conditional Route)",
      "Implementation edits adding the typed Evaluator schema and bounded feedback edge",
      "Clear pass/fail rubric and fallback behavior when max retries are reached",
    ],
  },
  {
    id: "compress-context-rot",
    title: "Compress Context & Progressive Disclosure",
    shortLabel: "Cut Context Rot",
    badge: "Tokens -40% to -70%",
    category: "context",
    summary:
      "Eliminate context rot by slimming always-on rules into lean Tier-0 contracts and moving deep reference material into on-demand skills, references/, or scripts/.",
    targetKinds: ["rule", "skill", "agent", "command", "repo"],
    directives: [
      "Measure current always-on vs. on-demand token load and identify verbose prose, historical cruft, or duplicated instructions.",
      "Refactor always-on rules (AGENTS.md / CLAUDE.md / alwaysApply .mdc) into a sharp Tier-0 operating contract (< 150 lines) containing only build/test commands, hard invariants, and pointers.",
      "Apply 3-tier Progressive Disclosure: crisp YAML frontmatter triggers (Tier 1), concise < 500-line body front-loaded in the first 100 lines (Tier 2), and deep specs/scripts in `references/` and `scripts/` (Tier 3).",
      "Preserve every critical safety constraint and domain invariant; compress phrasing without losing precision.",
    ],
    deliverables: [
      "Before/after line and estimated token budget comparison",
      "Refactored concise rule/skill files with extracted references or scripts where beneficial",
      "Verification that zero hard invariants or build/test rules were dropped",
    ],
  },
  {
    id: "sharpen-skill-triggers",
    title: "Sharpen Skill Triggers & Front-Load Playbook",
    shortLabel: "Sharpen Skill",
    badge: "Trigger Precision",
    category: "context",
    summary:
      "Optimize SKILL.md YAML frontmatter for accurate activation (positive intents + explicit negative boundaries) and front-load critical steps in the first 100 lines.",
    targetKinds: ["skill", "command", "agent"],
    directives: [
      "Rewrite the YAML `description` using imperative, user-intent phrasing ('Use when the user asks to...') paired with explicit negative boundaries ('Do NOT use for...').",
      "Ensure the first 100 lines of the skill body contain the complete decision tree, hard constraints, and core workflow steps.",
      "Identify repeatable procedural checklists that should be extracted into deterministic `scripts/` executables instead of lengthy prose.",
      "Check that all referenced files, commands, and tool names accurately match the current repository.",
    ],
    deliverables: [
      "Upgraded YAML frontmatter description with 5 positive trigger examples and 3 negative non-trigger examples",
      "Restructured SKILL.md with front-loaded execution steps",
      "List of any brittle prose steps recommended for deterministic scripts",
    ],
  },
  {
    id: "resolve-conflicts-drift",
    title: "Resolve Rule Conflicts & Sync Mirror Drift",
    shortLabel: "Fix Conflicts",
    badge: "Single Source of Truth",
    category: "governance",
    summary:
      "Detect contradictory instructions across AGENTS.md, CLAUDE.md, .cursor/rules, and mirrored skill folders (.agents/.claude/skills), and unify onto one canonical source.",
    targetKinds: ["rule", "skill", "agent", "repo"],
    directives: [
      "Compare every selected rule/skill file (and its mirrors) line-by-line for conflicting policies, stale commands, or drifted copies.",
      "Establish a single canonical source of truth and eliminate redundant duplication across `.agents/`, `.claude/`, `.cursor/`, and `skills/`.",
      "Convert path-specific rules from global always-on files into glob-scoped rules where supported.",
      "Document a clear sync strategy or script if multiple agent ecosystems require mirrored directories.",
    ],
    deliverables: [
      "Conflict & drift matrix listing every discrepancy found",
      "Clean edits harmonizing canonical instructions and syncing or deduplicating mirrors",
      "Summary of token savings and resolved contradictions",
    ],
  },
  {
    id: "prose-to-hooks",
    title: "Convert Brittle Rules into Deterministic Hooks",
    shortLabel: "Prose → Hooks",
    badge: "100% Compliance",
    category: "governance",
    summary:
      "Move critical 'NEVER / ALWAYS' prose rules into deterministic lifecycle hooks (PreToolUse, PostToolUse, Stop) that enforce checks outside LLM discretion.",
    targetKinds: ["rule", "hook", "loop", "workflow", "repo"],
    directives: [
      "Scan the selected rules/loops for high-stakes invariants currently enforced only by prompt prose (e.g., never edit protected files, always run lint/typecheck before stopping, block destructive commands).",
      "Design deterministic hooks (`PreToolUse`, `PostToolUse`, `Stop`, `SubagentStop`) that enforce those invariants programmatically and return concise corrective feedback on exit code 2.",
      "Remove redundant prose bloat once enforced deterministically, keeping a 1-line note explaining the hook so the agent understands why a check triggers.",
    ],
    deliverables: [
      "Mapping of prose rules → deterministic hook events and matchers",
      "Ready-to-use hook configuration and minimal verification script(s)",
      "Trimmed rule text referencing the deterministic guardrails",
    ],
  },
  {
    id: "gepa-pareto-evolve",
    title: "GEPA-Style Pareto Prompt & Rubric Evolution",
    shortLabel: "GEPA Evolve",
    badge: "Quality vs. Cost",
    category: "evaluation",
    summary:
      "Apply trace-reflective Pareto optimization: build an executable eval dataset + rubric script on disk, score Pareto variants (quality vs. token cost), and apply the verified winner.",
    targetKinds: ["skill", "agent", "rule", "command", "graph-node", "graph", "loop", "repo"],
    directives: [
      "Perform reflective failure-mode analysis on the selected prompt/skill/agent instructions: identify ambiguities, underspecified edge cases, and failure-prone handoff contracts.",
      "Build a small executable eval harness on disk split into a **train set** (4–6 cases used for reflective critique) and an **unseen holdout set** (3–4 cases used only for final gating) with deterministic rubric assertions checking correctness, trigger accuracy, format compliance, and token count.",
      "Evolve candidate revisions via trace reflection and maintain a **per-case pass-vector Pareto frontier** (non-dominated candidates trading off holdout pass-vector coverage vs. token cost) instead of picking a single scalar average.",
      "Select and apply the Pareto-optimal winner verified on the unseen holdout split; rejecting any candidate that regresses holdout accuracy or overfits to train cases.",
    ],
    deliverables: [
      "Executable eval dataset (train + holdout split) & rubric scoring script on disk",
      "Per-case Pareto frontier table (train/holdout pass vectors, rubric score, token budget)",
      "Applied optimized artifact edits verified against the unseen holdout suite",
    ],
  },
  {
    id: "parallelize-topology",
    title: "Parallelize Independent Graph Branches",
    shortLabel: "Parallelize Flow",
    badge: "Latency Cut",
    category: "topology",
    summary:
      "Decompose sequential stages with no data dependency into concurrent fan-out/fan-in branches with typed state reducers and partial-failure isolation.",
    targetKinds: ["graph", "workflow", "graph-node", "agent", "repo"],
    directives: [
      "Analyze data dependencies across nodes/steps in the selected graph or workflow.",
      "Identify sequential steps that can run concurrently (LangGraph `Send`, Mastra `.parallel()`, `Promise.allSettled`, parallel sub-agents).",
      "Design a deterministic fan-in reducer that cleanly merges branch outputs without state overwrites or race conditions.",
      "Bound concurrency (fan-out cap) and handle partial branch failures gracefully.",
    ],
    deliverables: [
      "Dependency analysis showing sequential vs. parallelizable stages",
      "Refactored parallel fan-out / fan-in implementation with typed reducer",
      "Estimated latency reduction and concurrency ceiling",
    ],
  },
  {
    id: "ralph-context-reset",
    title: "Architect Disk-Backed Ralph Loop (Context Reset)",
    shortLabel: "Ralph Loop",
    badge: "Zero Context Rot",
    category: "topology",
    summary:
      "Refactor long-running, context-polluting loops into clean filesystem/Git-backed atomic passes with hard backpressure and explicit completion promises.",
    targetKinds: ["loop", "workflow", "graph", "command"],
    directives: [
      "Externalize loop state (task queue, progress log, verification verdicts) to versioned files on disk so each iteration starts with a fresh, unpolluted context window.",
      "Scope each pass to one atomic unit of work followed by deterministic verification (build/typecheck/tests) before committing progress.",
      "Add an explicit completion promise sentinel verified by the outer harness plus a strict max-iterations budget and failure circuit breaker.",
    ],
    deliverables: [
      "Disk-backed state schema (`progress` / task queue contract)",
      "Hardened loop harness script or orchestrator with backpressure & completion promise",
      "Safe stop/resume instructions",
    ],
  },
  {
    id: "audit-security-blast-radius",
    title: "Audit Tool Blast Radius & HITL Boundaries",
    shortLabel: "Security Audit",
    badge: "Least Privilege",
    category: "safety",
    summary:
      "Map tool/MCP privileges, prompt-injection exposure, and mutating edges; enforce least-privilege scoping and human-in-the-loop approval gates.",
    targetKinds: ["mcp", "hook", "agent", "loop", "graph", "rule", "repo"],
    directives: [
      "Inventory every tool, MCP server, shell command, and external write surface reachable by the selected artifact(s).",
      "Identify prompt-injection paths where untrusted external text (PR bodies, web pages, logs, files) can trigger privileged tool calls.",
      "Apply least-privilege scoping: separate read-only analysis contexts from mutating execution contexts, and add explicit HITL approval gates or `PreToolUse` guards before destructive or external actions.",
    ],
    deliverables: [
      "Privilege & blast-radius table (Read vs. Mutate vs. External Side-Effects)",
      "Concrete hardening edits (allowlists, hook guards, HITL interrupts, narrowed tool sets)",
    ],
  },
];

export function getPresetById(id: string): OptimizationPreset | undefined {
  return OPTIMIZATION_PRESETS.find((preset) => preset.id === id);
}

const SEVERITY_WEIGHT: Record<AgenticFinding["severity"], number> = {
  critical: 16,
  warning: 9,
  info: 3,
};

export function compareFindingsBySeverity(a: AgenticFinding, b: AgenticFinding): number {
  return SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity];
}

/**
 * Expands selected `graph` / `workflow` containers to include their owned child nodes (`graph-node` & `loop`),
 * keeping Inventory health, Inspector diagnostics, Preset Ranking, and Prompt Compilation 100% consistent.
 */
export function expandSelectedNodeIds(
  selectedNodes: readonly AgenticGraphNode[],
  allNodes?: readonly AgenticGraphNode[],
): Set<string> {
  const expanded = new Set(selectedNodes.map((n) => n.id));
  if (!allNodes || allNodes.length === 0) return expanded;
  for (const node of selectedNodes) {
    if (node.kind === "graph" || node.kind === "workflow") {
      for (const child of allNodes) {
        if (child.parentGraphId === node.id) {
          expanded.add(child.id);
        }
      }
    } else if (node.kind === "graph-node") {
      // Selecting an individual step node also surfaces any cycle loop containing that step
      for (const candidate of allNodes) {
        if (candidate.kind === "loop" && candidate.loopMeta?.cycleNodeIds.includes(node.id)) {
          expanded.add(candidate.id);
        }
      }
    }
  }
  return expanded;
}

const EDGE_PRIORITY: Record<string, number> = {
  "loop-back": 0,
  conditional: 1,
  parallel: 2,
  flow: 3,
  invokes: 4,
  "uses-tool": 5,
  intercepts: 6,
  governs: 7,
  mirrors: 8,
  references: 9,
};

function computeDynamicFence(text: string): string {
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  return "`".repeat(Math.max(4, maxRun + 1));
}

export function rankPresetsForSelection(
  selectedNodes: readonly AgenticGraphNode[],
  findings: readonly AgenticFinding[],
  allNodes?: readonly AgenticGraphNode[],
): readonly OptimizationPreset[] {
  const targetKinds = new Set<AgenticNodeKind | "repo">(
    selectedNodes.length === 0 ? ["repo"] : selectedNodes.map((n) => n.kind),
  );
  const expandedIds = expandSelectedNodeIds(selectedNodes, allNodes);
  const findingBoostByPreset = new Map<string, number>();

  for (const finding of findings) {
    if (expandedIds.size === 0 || finding.nodeIds.some((nodeId) => expandedIds.has(nodeId))) {
      const weight = SEVERITY_WEIGHT[finding.severity];
      const current = findingBoostByPreset.get(finding.recommendedPresetId) ?? 0;
      if (weight > current) {
        findingBoostByPreset.set(finding.recommendedPresetId, weight);
      }
    }
  }

  return [...OPTIMIZATION_PRESETS].sort((a, b) => {
    const aFindingBoost = findingBoostByPreset.get(a.id) ?? 0;
    const bFindingBoost = findingBoostByPreset.get(b.id) ?? 0;
    const aKindMatches = a.targetKinds.filter((k) => targetKinds.has(k)).length;
    const bKindMatches = b.targetKinds.filter((k) => targetKinds.has(k)).length;
    const aPrimaryMatch =
      selectedNodes.length > 0 && a.targetKinds[0] === selectedNodes[0]!.kind ? 4 : 0;
    const bPrimaryMatch =
      selectedNodes.length > 0 && b.targetKinds[0] === selectedNodes[0]!.kind ? 4 : 0;
    const scoreDiff =
      bFindingBoost +
      bKindMatches * 2 +
      bPrimaryMatch -
      (aFindingBoost + aKindMatches * 2 + aPrimaryMatch);
    if (scoreDiff !== 0) return scoreDiff;
    return OPTIMIZATION_PRESETS.indexOf(a) - OPTIMIZATION_PRESETS.indexOf(b);
  });
}

export interface BuildOptimizationPromptInput {
  readonly snapshot: AgenticGraphSnapshot;
  readonly selectedNodes: readonly AgenticGraphNode[];
  readonly preset: OptimizationPreset | null;
  readonly customInstruction?: string;
}

function buildFrameworkSpecializedDirectives(
  selectedNodes: readonly AgenticGraphNode[],
  presetId: string | undefined,
  repoFrameworks: readonly string[] = [],
): string[] {
  const frameworks = new Set(
    (selectedNodes.length > 0
      ? selectedNodes.map((n) => n.framework?.trim())
      : repoFrameworks.map((fw) => fw.trim())
    ).filter((fw): fw is string => Boolean(fw)),
  );
  const tips: string[] = [];
  const safetyOrTopology =
    presetId === "harden-loop-guardrails" ||
    presetId === "upgrade-evaluator-optimizer" ||
    presetId === "parallelize-topology" ||
    presetId === "audit-security-blast-radius";

  if (frameworks.has("LangGraph") && safetyOrTopology) {
    tips.push(
      '**LangGraph-specific:** Pass an explicit `config={"recursion_limit": N}` on `.invoke`/`.ainvoke`, declare `remaining_steps: RemainingSteps` in state for graceful pre-limit wrap-up, and wire a checkpointer (`MemorySaver`/`PostgresSaver`) with `interrupt_before` ahead of side-effecting nodes.',
    );
  }
  if (frameworks.has("Vercel AI SDK") && safetyOrTopology) {
    tips.push(
      "**Vercel AI SDK-specific:** Enforce `stopWhen: stepCountIs(N)` (paired with `AbortSignal.timeout(...)`) on every `generateText`/`streamText`/`ToolLoopAgent` call, and validate evaluator outputs via `Output.object({ schema })`.",
    );
  }
  if (frameworks.has("Mastra") && safetyOrTopology) {
    tips.push(
      "**Mastra-specific:** Guard `.dountil`/`.dowhile` callbacks with an explicit `iterationCount < MAX_ITERATIONS` ceiling, and use `.parallel([...])` with typed Zod output schemas for independent branches.",
    );
  }
  if ((frameworks.has("PydanticAI") || frameworks.has("Pydantic Graph")) && safetyOrTopology) {
    tips.push(
      "**PydanticAI / Pydantic Graph-specific:** Pass `usage_limits=UsageLimits(request_limit=N, total_tokens_limit=...)` into `.run(...)` and enforce an explicit retry/iteration counter on `BaseNode` state transitions before returning `End(...)`.",
    );
  }
  if (frameworks.has("AutoGen") && safetyOrTopology) {
    tips.push(
      "**AutoGen-specific:** Compose a hard numeric `MaxMessageTermination(max_messages=N) | TimeoutTermination(timeout_seconds=...)` termination condition on every `RoundRobinGroupChat`/`SelectorGroupChat`/`MagenticOneGroupChat`.",
    );
  }
  if (frameworks.has("OpenAI Agents SDK") && safetyOrTopology) {
    tips.push(
      "**OpenAI Agents SDK-specific:** Pass `max_turns=N` to `Runner.run(...)` and restrict mutual `handoffs` with explicit exit criteria + input/output guardrails.",
    );
  }
  if (frameworks.has("CrewAI") && safetyOrTopology) {
    tips.push(
      "**CrewAI-specific:** Enforce an explicit iteration ceiling on `@router` feedback loops inside `Flow.state` and bind `max_iter` on individual agents.",
    );
  }
  if (frameworks.has("Claude Agent SDK") && safetyOrTopology) {
    tips.push(
      "**Claude Agent SDK-specific:** Pass explicit `max_turns` / `maxTurns` and `max_budget_usd` / `maxBudgetUsd` inside `ClaudeAgentOptions` (or `options`), narrow `allowed_tools`, and wire a `PreToolUse` / `Stop` hook for destructive command guards.",
    );
  }
  if (frameworks.has("Google ADK") && safetyOrTopology) {
    tips.push(
      "**Google ADK-specific:** Set an explicit `max_iterations` ceiling on every `LoopAgent`, emit structured escalation (`EventActions(escalate=True)`) on verified completion, and use `ParallelAgent` for independent read-only branches.",
    );
  }
  if (frameworks.has("DSPy") && (safetyOrTopology || presetId === "gepa-pareto-evolve")) {
    tips.push(
      "**DSPy-specific:** Set explicit `max_iters` on every `dspy.ReAct` module, and evaluate GEPA/MIPROv2 prompt revisions against a separate train/devset + unseen holdout metric split.",
    );
  }
  if (
    (frameworks.has("Claude Code") || frameworks.has("Cursor")) &&
    (presetId === "harden-loop-guardrails" || presetId === "prose-to-hooks")
  ) {
    tips.push(
      "**Hook-specific (Claude Code / Cursor):** Guard `payload.stop_hook_active` with a session-keyed retry counter (`MAX_STOP_RETRIES`), pin `cwd` to `$CLAUDE_PROJECT_DIR || payload.cwd`, set a bounded timeout, and exit with code `2` + concise stderr feedback on failure.",
    );
  }
  if (
    frameworks.has("Ralph Loop") &&
    (presetId === "harden-loop-guardrails" || presetId === "ralph-context-reset")
  ) {
    tips.push(
      "**Ralph Loop-specific:** Enforce `MAX_ITERATIONS` in the `for` header, persist failure tails to `.agents/last-failure.log` between fresh-context passes, fail fast on missing CLI binaries (`exit 127`), and require both green backpressure and the completion promise token before `exit 0`.",
    );
  }
  const rulesOrSkillsPreset =
    presetId === "compress-context-rot" ||
    presetId === "sharpen-skill-triggers" ||
    presetId === "resolve-conflicts-drift";
  if (rulesOrSkillsPreset) {
    const selectedPaths = selectedNodes.map((n) => n.filePath ?? "");
    const hasCursorRules =
      frameworks.has("Cursor") || selectedPaths.some((p) => /\.cursor\/rules\//i.test(p));
    const hasClaudeRules =
      frameworks.has("Claude Code") ||
      selectedPaths.some((p) => /(?:^|\/)(?:CLAUDE\.md|\.claude\/)/i.test(p));
    const hasCopilotRules =
      frameworks.has("GitHub Copilot") ||
      selectedPaths.some((p) => /\.github\/(?:copilot-instructions|instructions\/)/i.test(p));
    if (hasCursorRules) {
      tips.push(
        "**Cursor Rules-specific:** Move domain conventions out of always-on rules into `.cursor/rules/*.mdc` with narrow `globs:` and `alwaysApply: false` so idle turns pay zero context tax.",
      );
    }
    if (hasClaudeRules) {
      tips.push(
        "**Claude Code Rules-specific:** Keep root `CLAUDE.md` lean (<120 lines) and scope subsystem guidance in `.claude/rules/*.md` using YAML `paths:` globs plus on-demand `SKILL.md` references.",
      );
    }
    if (hasCopilotRules) {
      tips.push(
        "**GitHub Copilot-specific:** Split bulky `.github/copilot-instructions.md` guidance into scoped `.github/instructions/*.instructions.md` files with explicit `applyTo:` path globs.",
      );
    }
    if (selectedNodes.some((n) => n.kind === "skill") || presetId === "sharpen-skill-triggers") {
      tips.push(
        "**Agent Skills 3-Tier Layout:** Keep YAML `description` sharp and trigger-oriented (<300 chars), keep `SKILL.md` under ~150 lines, and move deep reference tables/scripts into `references/` loaded only on demand.",
      );
    }
  }
  return tips;
}

const isGraphFlowStep = (n: AgenticGraphNode): boolean =>
  n.kind === "graph-node" ||
  (n.kind === "loop" && (n.tags.includes("dountil") || n.tags.includes("dowhile")));

export function buildOptimizationPrompt(input: BuildOptimizationPromptInput): string {
  const { snapshot, selectedNodes, preset, customInstruction } = input;
  const trimmedCustom = customInstruction?.trim() ?? "";
  const scopeLabel =
    selectedNodes.length === 0
      ? "Entire Repository Agentic Architecture"
      : selectedNodes.length === 1
        ? `${selectedNodes[0]!.kind.toUpperCase()}: ${selectedNodes[0]!.label}`
        : `${selectedNodes.length} Selected Agentic Artifacts (${selectedNodes.map((n) => n.label).join(", ")})`;

  const lines: string[] = [];
  lines.push(
    `# Agentic Optimization Request: ${preset ? preset.title : "Custom Architecture Optimization"}`,
  );
  lines.push("");
  lines.push(`**Target Scope:** ${scopeLabel}`);
  lines.push(`**Workspace:** \`${snapshot.cwd}\``);
  lines.push(
    `**Repo Snapshot:** Health ${snapshot.summary.healthScore}/100 · Always-on ~${snapshot.summary.alwaysOnTokens.toLocaleString()} tok · On-demand ~${snapshot.summary.onDemandTokens.toLocaleString()} tok · ${snapshot.summary.counts.graphs} graphs · ${snapshot.summary.counts.loops} loops (${snapshot.summary.counts.unboundedLoops} unbounded) · ${snapshot.summary.counts.skills} skills · ${snapshot.summary.counts.rules} rules · ${snapshot.summary.counts.hooks} hooks · ${snapshot.summary.counts.mcpServers} MCP servers`,
  );
  if (snapshot.summary.frameworksDetected.length > 0) {
    lines.push(`**Detected Stack:** ${snapshot.summary.frameworksDetected.join(", ")}`);
  }
  if (snapshot.summary.detectedToolchain) {
    const tc = snapshot.summary.detectedToolchain;
    const tcParts = [
      tc.testCmd ? `test=\`${tc.testCmd}\`` : null,
      tc.typecheckCmd ? `typecheck=\`${tc.typecheckCmd}\`` : null,
      tc.lintCmd ? `lint=\`${tc.lintCmd}\`` : null,
    ].filter((p): p is string => p !== null);
    if (tcParts.length > 0) {
      lines.push(`**Detected Toolchain (${tc.manager}):** ${tcParts.join(" · ")}`);
    }
  }

  lines.push("");
  lines.push("## Selected Context & Topology");

  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const expandedIds = expandSelectedNodeIds(selectedNodes, snapshot.nodes);

  const findingSeverityRank = (node: AgenticGraphNode): number => {
    const scope = expandSelectedNodeIds([node], snapshot.nodes);
    let best = 0;
    for (const f of snapshot.findings) {
      if (f.nodeIds.some((id) => scope.has(id))) {
        best = Math.max(best, SEVERITY_WEIGHT[f.severity]);
      }
    }
    return best;
  };

  if (selectedNodes.length === 0) {
    // Whole-repo summary prioritized by severity, then token weight
    const allNonStepArtifacts = snapshot.nodes.filter((n) => n.kind !== "graph-node");
    const topArtifacts = allNonStepArtifacts
      .toSorted((a, b) => {
        const sevDiff = findingSeverityRank(b) - findingSeverityRank(a);
        if (sevDiff !== 0) return sevDiff;
        return (b.metrics.estimatedTokens ?? 0) - (a.metrics.estimatedTokens ?? 0);
      })
      .slice(0, 20);
    for (const node of topArtifacts) {
      const pathPart = node.filePath
        ? `: \`${node.filePath}${node.line ? `:${node.line}` : ""}\``
        : "";
      const tokenPart = node.metrics.estimatedTokens
        ? ` (~${node.metrics.estimatedTokens} tok)`
        : "";
      const nodeScope = expandSelectedNodeIds([node], snapshot.nodes);
      const expandedFindingCount = snapshot.findings.filter((f) =>
        f.nodeIds.some((id) => nodeScope.has(id)),
      ).length;
      const findingBadge = expandedFindingCount > 0 ? ` [${expandedFindingCount} findings]` : "";
      lines.push(`- **[${node.kind}] ${node.label}**${pathPart}${tokenPart}${findingBadge}`);
    }
    if (allNonStepArtifacts.length > topArtifacts.length) {
      lines.push(`- …and ${allNonStepArtifacts.length - topArtifacts.length} additional nodes.`);
    }
    const unboundedLoops = snapshot.loops.filter((l) => !l.bounded);
    if (unboundedLoops.length > 0) {
      lines.push("");
      lines.push("### Unbounded Loops Requiring Immediate Guardrails");
      for (const loop of unboundedLoops) {
        lines.push(
          `- **${loop.name}** (${loop.framework}, \`${loop.filePath ?? "unknown"}${loop.line ? `:${loop.line}` : ""}\`): \`${loop.cyclePath.join(" → ")}\`: backpressure: ${loop.hasBackpressure ? loop.backpressureSignals.join(", ") : "NONE"}`,
        );
      }
    }
  } else {
    // Sort selected nodes by finding severity (critical > warning > info > clean, then loops/graphs first)
    // so bulk selections ("Select All") ALWAYS keep critical unbounded loops in the detailed budget!
    const findingById = new Map(snapshot.findings.map((f) => [f.id, f]));
    const severityRankForNode = (node: AgenticGraphNode): number => {
      const ids = expandSelectedNodeIds([node], snapshot.nodes);
      let best = 4;
      for (const f of snapshot.findings) {
        if (!f.nodeIds.some((id) => ids.has(id))) continue;
        const r = f.severity === "critical" ? 0 : f.severity === "warning" ? 1 : 2;
        if (r < best) best = r;
      }
      for (const fid of node.findingIds) {
        const f = findingById.get(fid);
        if (!f) continue;
        const r = f.severity === "critical" ? 0 : f.severity === "warning" ? 1 : 2;
        if (r < best) best = r;
      }
      return best;
    };
    const kindPriority: Record<string, number> = {
      loop: 0,
      graph: 1,
      workflow: 2,
      hook: 3,
      rule: 4,
      skill: 5,
      agent: 6,
      mcp: 7,
      command: 8,
      "graph-node": 9,
    };
    const prioritizedNodes = selectedNodes.toSorted((a, b) => {
      const sevDiff = severityRankForNode(a) - severityRankForNode(b);
      if (sevDiff !== 0) return sevDiff;
      return (kindPriority[a.kind] ?? 99) - (kindPriority[b.kind] ?? 99);
    });
    const MAX_DETAILED_NODES = 16;
    const MAX_OVERFLOW_LISTED = 30;
    const detailedNodes = prioritizedNodes.slice(0, MAX_DETAILED_NODES);
    const overflowNodes = prioritizedNodes.slice(MAX_DETAILED_NODES);
    // Distribute a severity-weighted 5,500-char total excerpt budget top-down so high-severity nodes
    // keep rich code excerpts even when 9+ artifacts are selected (eliminating the hard cliff at >8).
    let remainingExcerptBudget = 5500;
    const perNodeExcerptCap =
      detailedNodes.length <= 3 ? 1500 : detailedNodes.length <= 8 ? 750 : 450;
    for (const node of detailedNodes) {
      lines.push("");
      lines.push(`### [${node.kind.toUpperCase()}] ${node.label}`);
      if (node.filePath) {
        lines.push(`- **File:** \`${node.filePath}${node.line ? `:${node.line}` : ""}\``);
      }
      if (node.framework || node.scope) {
        lines.push(
          `- **Framework / Scope:** ${[node.framework, node.scope].filter(Boolean).join(" · ")}`,
        );
      }
      if (node.globs && node.globs.length > 0) {
        lines.push(`- **Globs:** ${node.globs.map((g) => `\`${g}\``).join(", ")}`);
      }
      const configTag = node.tags.find((t) => t.startsWith("config:"));
      if (configTag) {
        lines.push(`- **Config File:** \`${configTag.slice("config:".length)}\``);
      }
      if (node.metrics.lines !== undefined || node.metrics.estimatedTokens !== undefined) {
        const assetParts: string[] = [];
        if (node.metrics.scriptCount) assetParts.push(`${node.metrics.scriptCount} scripts`);
        if (node.metrics.referenceCount) {
          assetParts.push(`${node.metrics.referenceCount} references`);
        }
        const assetsSuffix = assetParts.length > 0 ? ` (${assetParts.join(", ")})` : "";
        lines.push(
          `- **Size:** ${node.metrics.lines ?? "?"} lines (~${(node.metrics.estimatedTokens ?? 0).toLocaleString()} est. tokens)${assetsSuffix}`,
        );
      }
      if (node.description) {
        lines.push(`- **Description:** ${node.description}`);
      }
      if (node.loopMeta) {
        const loopSummary = snapshot.loops.find((l) => l.nodeId === node.id);
        lines.push(
          `- **Loop Analysis:** kind=\`${node.loopMeta.loopKind}\` · bounded=${node.loopMeta.bounded ? `yes (${node.loopMeta.boundSignal ?? "detected"})` : "NO (unbounded)"} · backpressure=${node.loopMeta.hasBackpressure ? node.loopMeta.backpressureSignals.join(", ") : "NONE"} · hitl=${node.loopMeta.hasHitlGate ? "yes" : "no"}${node.loopMeta.exitCondition ? ` · exit=\`${node.loopMeta.exitCondition}\`` : ""}`,
        );
        if (loopSummary && loopSummary.cyclePath.length > 0) {
          lines.push(`- **Cycle Path:** \`${loopSummary.cyclePath.join(" → ")}\``);
        }
        // When optimizing a loop directly (e.g. "Optimize Loop"), include its parent graph's internal transitions
        // (including Mastra `.dountil`/`.dowhile` child loop steps alongside `graph-node` steps).
        if (node.parentGraphId && !selectedNodes.some((s) => s.id === node.parentGraphId)) {
          const parentSteps = snapshot.nodes.filter(
            (n) => n.parentGraphId === node.parentGraphId && isGraphFlowStep(n),
          );
          if (parentSteps.length > 0) {
            const parentStepIds = new Set(parentSteps.map((s) => s.id));
            const parentEdges = snapshot.edges
              .filter((e) => parentStepIds.has(e.source) && parentStepIds.has(e.target))
              .slice(0, 12);
            if (parentEdges.length > 0) {
              const transitions = parentEdges.map((e) => {
                const srcLabel = nodeById.get(e.source)?.label ?? e.source;
                const dstLabel = nodeById.get(e.target)?.label ?? e.target;
                const edgeNote = e.label ? ` [${e.kind}:${e.label}]` : ` [${e.kind}]`;
                return `\`${srcLabel}\` → \`${dstLabel}\`${edgeNote}${e.isCycle ? " ↻" : ""}`;
              });
              lines.push(`- **Parent Graph Transitions:** ${transitions.join("; ")}`);
            }
          }
        }
      }

      // If this is an individual `graph-node` step, include its parent graph transitions & participating cycle(s)
      if (node.kind === "graph-node" && node.parentGraphId) {
        const parentSteps = snapshot.nodes.filter(
          (n) => n.parentGraphId === node.parentGraphId && isGraphFlowStep(n),
        );
        const parentStepIds = new Set(parentSteps.map((s) => s.id));
        const incidentInternal = snapshot.edges
          .filter(
            (e) =>
              parentStepIds.has(e.source) &&
              parentStepIds.has(e.target) &&
              (e.source === node.id || e.target === node.id),
          )
          .slice(0, 10);
        if (incidentInternal.length > 0) {
          const transitions = incidentInternal.map((e) => {
            const srcLabel = nodeById.get(e.source)?.label ?? e.source;
            const dstLabel = nodeById.get(e.target)?.label ?? e.target;
            const edgeNote = e.label ? ` [${e.kind}:${e.label}]` : ` [${e.kind}]`;
            return `\`${srcLabel}\` → \`${dstLabel}\`${edgeNote}${e.isCycle ? " ↻" : ""}`;
          });
          lines.push(`- **Step Transitions:** ${transitions.join("; ")}`);
        }
        const owningLoops = snapshot.nodes.filter(
          (n) => n.kind === "loop" && n.loopMeta?.cycleNodeIds.includes(node.id),
        );
        for (const loopNode of owningLoops) {
          const loopSummary = snapshot.loops.find((l) => l.nodeId === loopNode.id);
          const lm = loopNode.loopMeta;
          lines.push(
            `- **Participating Cycle:** \`${loopSummary ? loopSummary.cyclePath.join(" → ") : loopNode.label}\` (bounded=${lm?.bounded ? (lm.boundSignal ?? "yes") : "NO"}, backpressure=${lm?.hasBackpressure ? lm.backpressureSignals.join(", ") : "NONE"})`,
          );
        }
      }

      // If this is a graph/workflow container, include its internal child nodes, real internal transitions, & detected cycles
      if (node.kind === "graph" || node.kind === "workflow") {
        const childSteps = snapshot.nodes.filter(
          (n) => n.parentGraphId === node.id && isGraphFlowStep(n),
        );
        const childLoops = snapshot.nodes.filter(
          (n) => n.parentGraphId === node.id && n.kind === "loop",
        );
        if (childSteps.length > 0) {
          lines.push(
            `- **Subgraph Nodes (${childSteps.length}):** ${childSteps.map((s) => `\`${s.label}\``).join(", ")}`,
          );
          const childStepIds = new Set(childSteps.map((s) => s.id));
          const internalEdges = snapshot.edges
            .filter((e) => childStepIds.has(e.source) && childStepIds.has(e.target))
            .slice(0, 16);
          if (internalEdges.length > 0) {
            const transitionList = internalEdges.map((e) => {
              const srcLabel = nodeById.get(e.source)?.label ?? e.source;
              const dstLabel = nodeById.get(e.target)?.label ?? e.target;
              const edgeNote = e.label ? ` [${e.kind}:${e.label}]` : ` [${e.kind}]`;
              const cycMark = e.isCycle ? " ↻" : "";
              return `\`${srcLabel}\` → \`${dstLabel}\`${edgeNote}${cycMark}`;
            });
            lines.push(`- **Subgraph Transitions:** ${transitionList.join("; ")}`);
          }
        }
        for (const loopNode of childLoops) {
          const loopSummary = snapshot.loops.find((l) => l.nodeId === loopNode.id);
          const cycleStr = loopSummary ? loopSummary.cyclePath.join(" → ") : loopNode.label;
          const lm = loopNode.loopMeta;
          lines.push(
            `- **Contained Cycle:** ${cycleStr} (bounded=${lm?.bounded ? (lm.boundSignal ?? "yes") : "NO"}, backpressure=${lm?.hasBackpressure ? lm.backpressureSignals.join(", ") : "NONE"})`,
          );
        }
      }

      const connectedEdges = snapshot.edges
        .filter((edge) => edge.source === node.id || edge.target === node.id)
        .toSorted((a, b) => (EDGE_PRIORITY[a.kind] ?? 99) - (EDGE_PRIORITY[b.kind] ?? 99));
      if (connectedEdges.length > 0) {
        const edgeSummaries = connectedEdges.slice(0, 12).map((edge) => {
          const otherId = edge.source === node.id ? edge.target : edge.source;
          const other = nodeById.get(otherId);
          const arrow = edge.source === node.id ? "→" : "←";
          const cycleMark = edge.isCycle ? " [CYCLE]" : "";
          const pathSuffix =
            (edge.kind === "mirrors" || edge.kind === "references") && other?.filePath
              ? ` (\`${other.filePath}\`)`
              : "";
          return `${arrow} ${edge.kind}${edge.label ? `(${edge.label})` : ""}${cycleMark} ${other?.label ?? otherId}${pathSuffix}`;
        });
        lines.push(`- **Connections:** ${edgeSummaries.join("; ")}`);
      }

      const excerptLimit =
        remainingExcerptBudget >= 140 ? Math.min(perNodeExcerptCap, remainingExcerptBudget) : 0;
      if (node.excerpt && excerptLimit > 0) {
        const wasTruncated = node.excerpt.length > excerptLimit;
        const snippet = wasTruncated
          ? `${node.excerpt.slice(0, excerptLimit)}\n…(truncated: read full file from workspace)`
          : node.excerpt;
        remainingExcerptBudget = Math.max(0, remainingExcerptBudget - snippet.length);
        const fence = computeDynamicFence(snippet);
        const ext = node.filePath?.split(".").pop()?.toLowerCase() ?? "";
        const langHint =
          ext === "py"
            ? "python"
            : ext === "ts" || ext === "tsx"
              ? "typescript"
              : ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs"
                ? "javascript"
                : ext === "sh" || ext === "bash" || ext === "zsh"
                  ? "bash"
                  : ext === "json" || ext === "jsonc"
                    ? "json"
                    : ext === "yaml" || ext === "yml"
                      ? "yaml"
                      : ext === "toml"
                        ? "toml"
                        : ext === "md" || ext === "mdc"
                          ? "markdown"
                          : "";
        lines.push("");
        lines.push(`${fence}${langHint}`);
        lines.push(snippet);
        lines.push(fence);
      }
    }
    if (overflowNodes.length > 0) {
      lines.push("");
      lines.push(
        `### Additional Selected Artifacts (${overflowNodes.length} summarized to preserve prompt budget)`,
      );
      for (const node of overflowNodes.slice(0, MAX_OVERFLOW_LISTED)) {
        const loc = node.filePath ? `: \`${node.filePath}\`` : "";
        lines.push(`- **[${node.kind.toUpperCase()}] ${node.label}**${loc}`);
      }
      if (overflowNodes.length > MAX_OVERFLOW_LISTED) {
        lines.push(
          `- …and ${overflowNodes.length - MAX_OVERFLOW_LISTED} additional selected workspace artifacts.`,
        );
      }
    }
  }

  // Relevant static findings sorted by severity (critical > warning > info), with concrete recommendations
  const relevantFindings = (
    expandedIds.size === 0
      ? snapshot.findings
      : snapshot.findings.filter((f) => f.nodeIds.some((id) => expandedIds.has(id)))
  )
    .toSorted(compareFindingsBySeverity)
    .slice(0, 12);
  if (relevantFindings.length > 0) {
    lines.push("");
    lines.push("## Static Diagnostics Detected");
    for (const finding of relevantFindings) {
      const loc = finding.filePath
        ? ` (\`${finding.filePath}${finding.line ? `:${finding.line}` : ""}\`)`
        : "";
      lines.push(
        `- **[${finding.severity.toUpperCase()}] ${finding.title}**${loc}: ${finding.detail} *Recommended fix:* ${finding.recommendation}`,
      );
    }
  }

  // Preset directives (with dynamic framework-native specialization across selected nodes or whole repo)
  if (preset) {
    const frameworkTips = buildFrameworkSpecializedDirectives(
      selectedNodes,
      preset.id,
      snapshot.summary.frameworksDetected,
    );
    const allDirectives = [...preset.directives, ...frameworkTips];
    lines.push("");
    lines.push(`## Optimization Playbook: ${preset.title}`);
    for (let idx = 0; idx < allDirectives.length; idx += 1) {
      lines.push(`${idx + 1}. ${allDirectives[idx]!}`);
    }
    lines.push("");
    lines.push("## Expected Deliverables");
    for (const deliverable of preset.deliverables) {
      lines.push(`- ${deliverable}`);
    }
  }

  if (trimmedCustom) {
    lines.push("");
    lines.push("## Additional User Goal");
    lines.push(trimmedCustom);
  }

  const tc = snapshot.summary.detectedToolchain;
  const verifyCommands = tc
    ? [...new Set([tc.typecheckCmd, tc.lintCmd, tc.testCmd].map((c) => c.trim()).filter(Boolean))]
    : [];
  const verifyTail =
    verifyCommands.length > 0
      ? `verify your changes by running ${verifyCommands.map((cmd) => `\`${cmd}\``).join(", ")}.`
      : "verify your changes cleanly with focused typecheck, lint, and unit tests.";

  lines.push("");
  lines.push(
    `Read the full referenced file(s) from the workspace before editing, preserve unrelated work, and ${verifyTail}`,
  );

  return lines.join("\n");
}

function closeOpenMarkdownFence(text: string): string {
  const lines = text.split("\n");
  let openFence: { char: string; len: number } | null = null;
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (!m) continue;
    const marker = m[1]!;
    if (!openFence) {
      openFence = { char: marker[0]!, len: marker.length };
    } else if (
      marker[0] === openFence.char &&
      marker.length >= openFence.len &&
      line.trim().length === marker.length
    ) {
      openFence = null;
    }
  }
  if (!openFence) return text;
  return `${text.trimEnd()}\n${openFence.char.repeat(openFence.len)}`;
}

function findHeadingOutsideFences(text: string, prefix: string): number {
  const lines = text.split("\n");
  let openFence: { char: string; len: number } | null = null;
  let offset = 0;
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!openFence) {
        openFence = { char: marker[0]!, len: marker.length };
      } else if (
        marker[0] === openFence.char &&
        marker.length >= openFence.len &&
        line.trim().length === marker.length
      ) {
        openFence = null;
      }
    } else if (!openFence && line.startsWith(prefix)) {
      return offset;
    }
    offset += line.length + 1;
  }
  return -1;
}

/**
 * Compacts long optimization or creation briefs to stay within strict launch-input limits
 * while preserving the user goal, optimization playbook/deliverables, or companion scripts
 * and never leaving an unclosed markdown code fence.
 */
export function compactLaunchObjective(prompt: string, maxLen = 15_800): string {
  const trimmed = prompt.trim();
  if (trimmed.length <= maxLen) return trimmed;
  const notice =
    "\n\n[Middle context compacted for launch length: read the full referenced files directly from the workspace.]\n\n";
  const playbookIdx = findHeadingOutsideFences(trimmed, "## Optimization Playbook:");
  const deliverablesIdx = findHeadingOutsideFences(trimmed, "## Expected Deliverables");
  const goalIdx = findHeadingOutsideFences(trimmed, "## Additional User Goal");
  const companionIdx = findHeadingOutsideFences(trimmed, "## Companion Scripts to Create");
  const scaffoldIdx = findHeadingOutsideFences(trimmed, "## Starter Blueprint Scaffold");

  const tailStart =
    playbookIdx !== -1
      ? playbookIdx
      : deliverablesIdx !== -1
        ? deliverablesIdx
        : goalIdx !== -1
          ? goalIdx
          : companionIdx !== -1
            ? companionIdx
            : -1;

  if (tailStart !== -1) {
    let preservedTail = trimmed.slice(tailStart);
    const maxTailBudget = Math.floor(maxLen * 0.55);
    if (preservedTail.length > maxTailBudget) {
      preservedTail = closeOpenMarkdownFence(preservedTail.slice(0, maxTailBudget - 8).trimEnd());
    }
    const headBudget = Math.max(200, maxLen - preservedTail.length - notice.length - 8);
    const rawHead = trimmed.slice(0, Math.min(tailStart, headBudget));
    const safeHead = closeOpenMarkdownFence(rawHead.trimEnd());
    const combined = `${safeHead}${notice}${preservedTail}`.trim();
    if (combined.length <= maxLen) return combined;
  } else if (scaffoldIdx !== -1) {
    const headBudget = Math.max(200, maxLen - notice.length - 16);
    const safeHead = closeOpenMarkdownFence(trimmed.slice(0, headBudget).trimEnd());
    const combined = `${safeHead}${notice}`.trim();
    if (combined.length <= maxLen) return combined;
  }

  return closeOpenMarkdownFence(trimmed.slice(0, maxLen - 12).trimEnd())
    .slice(0, maxLen)
    .trim();
}
