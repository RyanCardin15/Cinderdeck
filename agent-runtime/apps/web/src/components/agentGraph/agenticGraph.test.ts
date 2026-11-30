import type { AgenticGraphSnapshot } from "@cinderdeck/contracts/deckhand/agenticGraph";
import { describe, expect, it } from "vite-plus/test";
import { buildCreationPrompt, CREATION_BLUEPRINTS } from "./creationTemplates";
import { computeAgenticGraphLayout } from "./graphLayout";
import {
  buildOptimizationPrompt,
  compactLaunchObjective,
  getPresetById,
  rankPresetsForSelection,
} from "./optimizationPresets";

const FIXTURE_SNAPSHOT: AgenticGraphSnapshot = {
  cwd: "/tmp/demo-repo",
  scannedAt: "2026-11-30T17:00:00.000Z",
  scanDurationMs: 14,
  filesScanned: 42,
  truncated: false,
  summary: {
    healthScore: 68,
    alwaysOnTokens: 3400,
    onDemandTokens: 1200,
    counts: {
      graphs: 1,
      loops: 1,
      unboundedLoops: 1,
      skills: 1,
      rules: 1,
      agents: 0,
      hooks: 0,
      mcpServers: 1,
      workflows: 0,
      commands: 0,
      nodes: 6,
      edges: 5,
      cyclicEdges: 1,
      findings: 2,
    },
    frameworksDetected: ["AGENTS.md", "Agent Skills", "LangGraph", "MCP"],
  },
  nodes: [
    {
      id: "rule:agents-md",
      kind: "rule",
      label: "AGENTS.md",
      subtitle: "Always-on · ~3400 tok",
      description: "Repository operating contract",
      filePath: "AGENTS.md",
      line: 1,
      framework: "AGENTS.md",
      scope: "always-on",
      metrics: { lines: 290, estimatedTokens: 3400, inDegree: 0, outDegree: 2 },
      tags: ["rule", "always-on"],
      excerpt: "# Repository Contract\nRun tests before commit.",
      findingIds: ["finding:bloated-always-on-rule:1"],
    },
    {
      id: "skill:deploy",
      kind: "skill",
      label: "deploy-guard",
      subtitle: "Agent Skills · 95 lines",
      description: "Use when deploying services to production.",
      filePath: ".agents/skills/deploy-guard/SKILL.md",
      line: 1,
      framework: "Agent Skills",
      scope: "on-demand",
      metrics: {
        lines: 95,
        estimatedTokens: 700,
        scriptCount: 1,
        referenceCount: 1,
        inDegree: 1,
        outDegree: 1,
      },
      tags: ["skill", "has-scripts"],
      excerpt: "---\nname: deploy-guard\n---",
      findingIds: [],
    },
    {
      id: "graph:langgraph:eval",
      kind: "graph",
      label: "workflow (LangGraph)",
      subtitle: "2 nodes · 2 edges",
      filePath: "agents/eval_graph.py",
      line: 5,
      framework: "LangGraph",
      scope: "runtime",
      metrics: { lines: 45, estimatedTokens: 500, inDegree: 1, outDegree: 2 },
      tags: ["langgraph"],
      findingIds: [],
    },
    {
      id: "graph-node:generator",
      kind: "graph-node",
      label: "generator",
      parentGraphId: "graph:langgraph:eval",
      filePath: "agents/eval_graph.py",
      line: 5,
      framework: "LangGraph",
      metrics: { inDegree: 2, outDegree: 1 },
      tags: ["node"],
      findingIds: [],
    },
    {
      id: "loop:langgraph:eval:1",
      kind: "loop",
      label: "workflow Cycle (generator ⇄ evaluator)",
      subtitle: "evaluator-optimizer · UNBOUNDED",
      parentGraphId: "graph:langgraph:eval",
      filePath: "agents/eval_graph.py",
      line: 12,
      framework: "LangGraph",
      scope: "runtime",
      metrics: { inDegree: 1, outDegree: 0 },
      loopMeta: {
        loopKind: "evaluator-optimizer",
        bounded: false,
        hasBackpressure: false,
        backpressureSignals: [],
        hasHitlGate: false,
        cycleNodeIds: ["graph-node:generator"],
      },
      tags: ["loop", "unbounded"],
      excerpt: 'workflow.add_conditional_edges("evaluator", route, {"refine": "generator"})',
      findingIds: ["finding:unbounded-loop:2"],
    },
    {
      id: "mcp:github",
      kind: "mcp",
      label: "github",
      subtitle: "stdio · npx server-github",
      filePath: ".mcp.json",
      framework: "MCP",
      scope: "runtime",
      metrics: { inDegree: 1, outDegree: 0 },
      tags: ["mcp"],
      findingIds: [],
    },
  ],
  edges: [
    { id: "e1", source: "rule:agents-md", target: "skill:deploy", kind: "governs", isCycle: false },
    {
      id: "e2",
      source: "rule:agents-md",
      target: "graph:langgraph:eval",
      kind: "governs",
      isCycle: false,
    },
    { id: "e3", source: "skill:deploy", target: "mcp:github", kind: "uses-tool", isCycle: false },
    {
      id: "e4",
      source: "graph:langgraph:eval",
      target: "graph-node:generator",
      kind: "flow",
      isCycle: false,
    },
    {
      id: "e5",
      source: "graph:langgraph:eval",
      target: "loop:langgraph:eval:1",
      kind: "loop-back",
      label: "refine",
      isCycle: true,
    },
  ],
  loops: [
    {
      id: "loop:langgraph:eval:1",
      nodeId: "loop:langgraph:eval:1",
      name: "workflow: generator ⇄ evaluator",
      loopKind: "evaluator-optimizer",
      framework: "LangGraph",
      filePath: "agents/eval_graph.py",
      line: 12,
      bounded: false,
      hasBackpressure: false,
      backpressureSignals: [],
      hasHitlGate: false,
      cyclePath: ["generator", "evaluator", "generator"],
      severity: "critical",
    },
  ],
  findings: [
    {
      id: "finding:bloated-always-on-rule:1",
      code: "bloated-always-on-rule",
      severity: "warning",
      title: 'Always-on rule "AGENTS.md" risks context rot',
      detail: "Loads ~3,400 tokens on every session.",
      recommendation: "Compress to < 150 lines.",
      nodeIds: ["rule:agents-md"],
      filePath: "AGENTS.md",
      recommendedPresetId: "compress-context-rot",
    },
    {
      id: "finding:unbounded-loop:2",
      code: "unbounded-loop",
      severity: "critical",
      title: "Unbounded loop detected: workflow: generator ⇄ evaluator",
      detail: "No iteration cap detected.",
      recommendation: "Add max_iterations and external backpressure.",
      nodeIds: ["loop:langgraph:eval:1"],
      filePath: "agents/eval_graph.py",
      line: 12,
      recommendedPresetId: "harden-loop-guardrails",
    },
  ],
};

describe("Agentic Graph presets, blueprints, and layout", () => {
  it("ranks optimization presets according to selected artifact and findings (including graph-container expansion)", () => {
    const loopNode = FIXTURE_SNAPSHOT.nodes.find((n) => n.kind === "loop")!;
    const rankedForLoop = rankPresetsForSelection(
      [loopNode],
      FIXTURE_SNAPSHOT.findings,
      FIXTURE_SNAPSHOT.nodes,
    );
    expect(rankedForLoop[0]?.id).toBe("harden-loop-guardrails");

    // Selecting the parent graph container also surfaces its child loop's CRITICAL unbounded-loop preset!
    const graphNode = FIXTURE_SNAPSHOT.nodes.find((n) => n.kind === "graph")!;
    const rankedForGraph = rankPresetsForSelection(
      [graphNode],
      FIXTURE_SNAPSHOT.findings,
      FIXTURE_SNAPSHOT.nodes,
    );
    expect(rankedForGraph[0]?.id).toBe("harden-loop-guardrails");

    const ruleNode = FIXTURE_SNAPSHOT.nodes.find((n) => n.kind === "rule")!;
    const rankedForRule = rankPresetsForSelection(
      [ruleNode],
      FIXTURE_SNAPSHOT.findings,
      FIXTURE_SNAPSHOT.nodes,
    );
    expect(rankedForRule[0]?.id).toBe("compress-context-rot");
  });

  it("compiles a richly contextualized optimization prompt with selected files, loop meta, and diagnostics", () => {
    const loopNode = FIXTURE_SNAPSHOT.nodes.find((n) => n.kind === "loop")!;
    const preset = getPresetById("harden-loop-guardrails")!;
    const prompt = buildOptimizationPrompt({
      snapshot: FIXTURE_SNAPSHOT,
      selectedNodes: [loopNode],
      preset,
      customInstruction: "Cap retries at 3 and require pytest backpressure.",
    });

    expect(prompt).toContain("Harden Loop Guardrails & Backpressure");
    expect(prompt).toContain("agents/eval_graph.py:12");
    expect(prompt).toContain("NO (unbounded)");
    expect(prompt).toContain("Unbounded loop detected");
    expect(prompt).toContain("Cap retries at 3 and require pytest backpressure.");
  });

  it("computes layered layout with positive non-clipped back-arc paths for cyclic edges", () => {
    const layout = computeAgenticGraphLayout(
      FIXTURE_SNAPSHOT.nodes,
      FIXTURE_SNAPSHOT.edges,
      "architecture",
    );
    expect(layout.nodes).toHaveLength(FIXTURE_SNAPSHOT.nodes.length);
    expect(layout.lanes.length).toBeGreaterThanOrEqual(4);
    const cycleEdge = layout.edges.find((e) => e.edge.isCycle);
    expect(cycleEdge?.isBackArc).toBe(true);
    expect(cycleEdge?.path).toMatch(/^M /);
    expect(cycleEdge!.labelY).toBeGreaterThanOrEqual(20);
  });

  it("auto-expands parent graph subgraphs, uses 4-backtick fences, and generates safe blueprints", () => {
    const graphNode = FIXTURE_SNAPSHOT.nodes.find((n) => n.kind === "graph")!;
    const prompt = buildOptimizationPrompt({
      snapshot: FIXTURE_SNAPSHOT,
      selectedNodes: [graphNode],
      preset: getPresetById("harden-loop-guardrails")!,
    });
    expect(prompt).toContain("Subgraph Nodes (1):");
    expect(prompt).toContain("generator");
    expect(prompt).toContain("Contained Cycle:");
    expect(prompt).toContain("Unbounded loop detected");

    // Verify Parallel Fan-Out TS blueprint uses real worker pool (never drops slices via .slice(0, maxConcurrency))
    const parallelBp = CREATION_BLUEPRINTS.find((b) => b.id === "parallel-fanout-graph")!;
    const parallelCode = parallelBp.buildStarterScaffold({
      blueprint: parallelBp,
      name: "fanout",
      targetPath: "agents/fanout.ts",
      runtime: "typescript",
      goal: "Process all slices",
      maxIterations: 3,
      backpressure: [],
      includeHitlGate: false,
    });
    expect(parallelCode).toContain("while (cursor < slices.length)");
    expect(parallelCode).not.toContain("slices.slice(0, maxConcurrency)");

    // Verify Stop Hook blueprint includes stop_hook_active guard in companion script
    const stopBp = CREATION_BLUEPRINTS.find((b) => b.id === "deterministic-stop-hook")!;
    const stopPrompt = buildCreationPrompt(FIXTURE_SNAPSHOT, {
      blueprint: stopBp,
      name: "verify-stop",
      targetPath: ".claude/settings.json",
      runtime: "json",
      goal: "Verify checks",
      maxIterations: 3,
      backpressure: ["typecheck", "tests"],
      includeHitlGate: false,
    });
    expect(stopPrompt).toContain("stop_hook_active");
    expect(stopPrompt).toContain("guard-bash.mjs");

    // Verify multi-line goal safely indented in SKILL.md YAML frontmatter and sanitizers prevent syntax breaks
    const skillBp = CREATION_BLUEPRINTS.find((b) => b.id === "modular-skill")!;
    const skillMd = skillBp.buildStarterScaffold({
      blueprint: skillBp,
      name: "audit",
      targetPath: ".agents/skills/audit/SKILL.md",
      runtime: "markdown",
      goal: "API review line one\nLine two detail",
      maxIterations: 3,
      backpressure: [],
      includeHitlGate: false,
    });
    expect(skillMd).toContain("Use when the user asks to API review line one");
    expect(skillMd).toContain("  Line two detail");

    // Verify JSDoc `*/` escaping, leading-digit safe identifier, and Bash multi-line comment sanitization
    const evalBp = CREATION_BLUEPRINTS.find((b) => b.id === "evaluator-optimizer-loop")!;
    const tsCode = evalBp.buildStarterScaffold({
      blueprint: evalBp,
      name: "2fa-loop",
      targetPath: "agents/2fa-loop.ts",
      runtime: "typescript",
      goal: "Audit src/**/*.ts safely",
      maxIterations: 4,
      backpressure: ["tests"],
      includeHitlGate: true,
    });
    expect(tsCode).toContain("export async function run2faLoop(");
    expect(tsCode).not.toContain("src/**/*.ts");
    expect(tsCode).toContain('createHash("sha256")');

    const ralphBp = CREATION_BLUEPRINTS.find((b) => b.id === "ralph-disk-loop")!;
    const bashCode = ralphBp.buildStarterScaffold({
      blueprint: ralphBp,
      name: "ralph",
      targetPath: "scripts/ralph.sh",
      runtime: "bash",
      goal: "Line 1\nrm -rf /",
      maxIterations: 3,
      backpressure: ["tests"],
      includeHitlGate: false,
    });
    expect(bashCode).toContain("# rm -rf /");
    expect(bashCode).toContain('if [[ ! -f "$PROMPT_FILE" ]]');
  });

  it("prioritizes critical loops on bulk selection, preserves user goals during fence-safe launch compaction, ships PROMPT.md on Ralph blueprints, and separates lanesAboveBottomBus", () => {
    const bulkNodes = Array.from({ length: 24 }, (_, idx) => ({
      id: `skill:bulk:${idx}`,
      kind: "skill" as const,
      label: `Bulk Skill ${idx + 1}`,
      filePath: `.agents/skills/bulk-${idx + 1}/SKILL.md`,
      scope: "on-demand" as const,
      metrics: { lines: 80, estimatedTokens: 450, inDegree: 0, outDegree: 0 },
      tags: ["skill"],
      findingIds: [],
    }));
    // Put 24 benign skills FIRST so severity sorting must promote the CRITICAL loop into the top-16 detailed section
    const bulkSnapshot: AgenticGraphSnapshot = {
      ...FIXTURE_SNAPSHOT,
      nodes: [...bulkNodes, ...FIXTURE_SNAPSHOT.nodes],
    };
    const prompt = buildOptimizationPrompt({
      snapshot: bulkSnapshot,
      selectedNodes: bulkSnapshot.nodes,
      preset: getPresetById("harden-loop-guardrails")!,
      customInstruction: "CRITICAL_USER_GOAL_MUST_SURVIVE",
    });
    expect(prompt).toContain("### [LOOP] workflow Cycle");
    expect(prompt).toContain("Additional Selected Artifacts");
    expect(prompt).toContain("## Static Diagnostics Detected");
    expect(prompt).toContain("## Optimization Playbook:");
    expect(prompt).toContain("## Expected Deliverables");
    expect(prompt).toContain("CRITICAL_USER_GOAL_MUST_SURVIVE");

    // Fence-safe middle compaction handles nested 4-backtick/3-backtick fences, preserves Playbook & Goal, and strictly stays <= maxChars
    const hugePrompt = `# Header\n\n\`\`\`\`markdown\n## Excerpt\n\`\`\`ts\nconst a = 1;\n\`\`\`\n${"line\n".repeat(4000)}\`\`\`\`\n\n## Optimization Playbook: Harden\n1. Add cap\n\n## Additional User Goal\nKEEP_THIS_GOAL_INTACT\n`;
    const compacted = compactLaunchObjective(hugePrompt, 15_800);
    expect(compacted.length).toBeLessThanOrEqual(15_800);
    expect(compacted).toContain("## Optimization Playbook: Harden");
    expect(compacted).toContain("KEEP_THIS_GOAL_INTACT");
    // Verify the outer 4-backtick fence was cleanly closed with 4 backticks BEFORE the compaction notice!
    const noticeIdx = compacted.indexOf("Middle context compacted");
    expect(noticeIdx).toBeGreaterThan(0);
    expect(compacted.slice(0, noticeIdx)).toContain("\n````");

    // Creation prompt compaction keeps `## Engineering Standards to Enforce` intact and stays <= 15_800
    const hugeCreation = `# Create Agentic Component: Demo\n\n**Goal:** Keep strict bounds\n\n## Engineering Standards to Enforce\n- Enforce max_iterations\n\n## Starter Blueprint Scaffold\n\n\`\`\`typescript\n${"const x = 1;\n".repeat(2000)}\`\`\`\n`;
    const compactedCreation = compactLaunchObjective(hugeCreation, 15_800);
    expect(compactedCreation.length).toBeLessThanOrEqual(15_800);
    expect(compactedCreation).toContain("## Engineering Standards to Enforce");
    expect(compactedCreation).toContain("Enforce max_iterations");

    // Ralph blueprint ships .agents/PROMPT.md referencing the exact `.agents/last-failure.log` path
    const ralphBp = CREATION_BLUEPRINTS.find((b) => b.id === "ralph-disk-loop")!;
    const companions = ralphBp.companionFiles?.(
      {
        blueprint: ralphBp,
        name: "overnight",
        targetPath: "scripts/overnight.sh",
        runtime: "bash",
        maxIterations: 5,
        includeHitlGate: false,
        backpressure: ["tests"],
        goal: "Ship fixes",
      },
      FIXTURE_SNAPSHOT,
    );
    const promptDoc = companions?.find((f) => f.path === ".agents/PROMPT.md");
    expect(promptDoc).toBeDefined();
    expect(promptDoc?.content).toContain(".agents/last-failure.log");
    expect(promptDoc?.content).not.toContain(".agents/logs/last-failure.log");

    // Layout exposes lanesBottomY cleanly below cards and relaxes loops mode columns even with hooks
    const archLayout = computeAgenticGraphLayout(
      FIXTURE_SNAPSHOT.nodes,
      FIXTURE_SNAPSHOT.edges,
      "architecture",
    );
    expect(archLayout.lanesBottomY).toBeGreaterThan(100);
    expect(archLayout.lanesBottomY).toBeLessThanOrEqual(archLayout.height);

    // P0 regression: `compactLaunchObjective` trims output cleanly (compatible with ManagedLaunchInput TrimmedNonEmptyString),
    // preserves Optimization Playbook + Deliverables even when Diagnostics are huge, and preserves Companion Scripts in Creation prompts
    const hugeDiagOpt = `# Header\n\n## Selected Context\n${"x".repeat(6000)}\n\n## Static Diagnostics Detected\n${"- [CRITICAL] huge diag line\n".repeat(400)}\n## Optimization Playbook: Harden Loop Guardrails\n1. Add recursion_limit\n2. Add backpressure\n\n## Expected Deliverables\n- Verified tests\n\n## Additional User Goal\nSHIP_SAFE_LOOP\n`;
    const compactOpt = compactLaunchObjective(hugeDiagOpt, 15_800);
    expect(compactOpt).toBe(compactOpt.trim());
    expect(compactOpt.length).toBeLessThanOrEqual(15_800);
    expect(compactOpt).toContain("## Optimization Playbook: Harden Loop Guardrails");
    expect(compactOpt).toContain("## Expected Deliverables");
    expect(compactOpt).toContain("SHIP_SAFE_LOOP");

    const hugeCreateWithCompanions = `# Create Agentic Component: Stop Hook\n\n**Goal:** Guard all merges\n\n## Engineering Standards to Enforce\n- Always guard stop_hook_active\n\n## Starter Blueprint Scaffold\n\n\`\`\`json\n${'  "a": 1,\n'.repeat(1800)}\`\`\`\n\n## Companion Scripts to Create\n\n### \`.claude/hooks/verify-stop.mjs\`\n\`\`\`javascript\nconsole.log("ok");\n\`\`\`\n\nMerge cleanly into .claude/settings.json without overwriting user keys.\n`;
    const compactCreate = compactLaunchObjective(hugeCreateWithCompanions, 15_800);
    expect(compactCreate).toBe(compactCreate.trim());
    expect(compactCreate.length).toBeLessThanOrEqual(15_800);
    expect(compactCreate).toContain("## Engineering Standards to Enforce");
    expect(compactCreate).toContain(".claude/hooks/verify-stop.mjs");
    expect(compactCreate).toContain("Merge cleanly into .claude/settings.json");

    // P0 regression: computeLoopModeColumns relaxes non-LangGraph workflows (e.g. Pydantic Graph / CrewAI)
    // across distinct columns even when parent `graph -> first_step` edge exists
    const pydanticNodes: AgenticGraphSnapshot["nodes"] = [
      {
        id: "graph:pyd:1",
        kind: "graph",
        label: "review (Pydantic Graph)",
        metrics: { inDegree: 0, outDegree: 1 },
        tags: [],
        findingIds: [],
      },
      {
        id: "step:draft",
        kind: "graph-node",
        label: "DraftNode",
        parentGraphId: "graph:pyd:1",
        metrics: { inDegree: 1, outDegree: 1 },
        tags: [],
        findingIds: [],
      },
      {
        id: "step:review",
        kind: "graph-node",
        label: "ReviewNode",
        parentGraphId: "graph:pyd:1",
        metrics: { inDegree: 1, outDegree: 1 },
        tags: [],
        findingIds: [],
      },
      {
        id: "step:end",
        kind: "graph-node",
        label: "End",
        parentGraphId: "graph:pyd:1",
        metrics: { inDegree: 1, outDegree: 0 },
        tags: [],
        findingIds: [],
      },
    ];
    const pydanticEdges: AgenticGraphSnapshot["edges"] = [
      { id: "e1", source: "graph:pyd:1", target: "step:draft", kind: "flow", isCycle: false },
      { id: "e2", source: "step:draft", target: "step:review", kind: "flow", isCycle: false },
      { id: "e3", source: "step:review", target: "step:end", kind: "flow", isCycle: false },
      { id: "e4", source: "step:review", target: "step:draft", kind: "loop-back", isCycle: true },
    ];
    const pydLayout = computeAgenticGraphLayout(pydanticNodes, pydanticEdges, "loops");
    const draftPos = pydLayout.nodes.find((n) => n.node.id === "step:draft")!;
    const reviewPos = pydLayout.nodes.find((n) => n.node.id === "step:review")!;
    const endPos = pydLayout.nodes.find((n) => n.node.id === "step:end")!;
    expect(reviewPos.column).toBeGreaterThan(draftPos.column);
    expect(endPos.column).toBeGreaterThan(reviewPos.column);

    // P0 regression: `compactLaunchObjective` ignores `## Goal` inside fenced excerpts so Playbook is never hijacked
    const fencedGoalPrompt = `# Header\n\n## Selected Context\n\`\`\`markdown\n## Goal\nFake goal inside SKILL.md excerpt\n${"line\n".repeat(3200)}\`\`\`\n\n## Optimization Playbook: Harden Loop Guardrails\n1. Add recursion_limit\n\n## Expected Deliverables\n- Verified tests\n\nRead full files and verify.\n`;
    const compactFenced = compactLaunchObjective(fencedGoalPrompt, 15_800);
    expect(compactFenced.length).toBeLessThanOrEqual(15_800);
    expect(compactFenced).toContain("## Optimization Playbook: Harden Loop Guardrails");
    expect(compactFenced).toContain("## Expected Deliverables");

    // P0 regression: diamond DAG longest-path relaxation places `END` strictly to the right of `merge`
    const diamondNodes: AgenticGraphSnapshot["nodes"] = [
      {
        id: "d:start",
        kind: "graph-node",
        label: "START",
        metrics: { inDegree: 0, outDegree: 2 },
        tags: [],
        findingIds: [],
      },
      {
        id: "d:fast",
        kind: "graph-node",
        label: "fast",
        metrics: { inDegree: 1, outDegree: 1 },
        tags: [],
        findingIds: [],
      },
      {
        id: "d:s1",
        kind: "graph-node",
        label: "s1",
        metrics: { inDegree: 1, outDegree: 1 },
        tags: [],
        findingIds: [],
      },
      {
        id: "d:s2",
        kind: "graph-node",
        label: "s2",
        metrics: { inDegree: 1, outDegree: 1 },
        tags: [],
        findingIds: [],
      },
      {
        id: "d:merge",
        kind: "graph-node",
        label: "merge",
        metrics: { inDegree: 2, outDegree: 1 },
        tags: [],
        findingIds: [],
      },
      {
        id: "d:end",
        kind: "graph-node",
        label: "END",
        metrics: { inDegree: 1, outDegree: 0 },
        tags: [],
        findingIds: [],
      },
    ];
    const diamondEdges: AgenticGraphSnapshot["edges"] = [
      { id: "de1", source: "d:start", target: "d:fast", kind: "flow", isCycle: false },
      { id: "de2", source: "d:fast", target: "d:merge", kind: "flow", isCycle: false },
      { id: "de3", source: "d:merge", target: "d:end", kind: "flow", isCycle: false },
      { id: "de4", source: "d:start", target: "d:s1", kind: "flow", isCycle: false },
      { id: "de5", source: "d:s1", target: "d:s2", kind: "flow", isCycle: false },
      { id: "de6", source: "d:s2", target: "d:merge", kind: "flow", isCycle: false },
    ];
    const diamondLayout = computeAgenticGraphLayout(diamondNodes, diamondEdges, "loops");
    const mergePos = diamondLayout.nodes.find((n) => n.node.id === "d:merge")!;
    const dEndPos = diamondLayout.nodes.find((n) => n.node.id === "d:end")!;
    expect(dEndPos.column).toBeGreaterThan(mergePos.column);
  });
});
