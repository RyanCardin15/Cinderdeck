import { EnvironmentId } from "@cinderdeck/contracts";
import type { AgenticGraphSnapshot } from "@cinderdeck/contracts/deckhand/agenticGraph";
import { describe, expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { AgenticGraphPanel } from "./AgenticGraphPanel";

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(async () => ({ _tag: "Success", value: FIXTURE_SNAPSHOT })),
}));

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

describe("AgenticGraphPanel", () => {
  it("lets users select a loop, jump to Optimize, and dispatch or stage context into chat", async () => {
    const onStage = vi.fn();
    const onSend = vi.fn();
    const onOpenFile = vi.fn();

    await using screen = await render(
      <AgenticGraphPanel
        environmentId={EnvironmentId.make("env-1")}
        cwd="/tmp/demo-repo"
        initialSnapshot={FIXTURE_SNAPSHOT}
        onStageOptimization={onStage}
        onSendOptimization={onSend}
        onOpenFile={onOpenFile}
      />,
    );
    const { container } = screen;

    // Click the loop node on the SVG canvas
    const loopNodeEl = container.querySelector<SVGGElement>(
      '[data-node-id="loop:langgraph:eval:1"]',
    );
    expect(loopNodeEl).not.toBeNull();
    await act(async () => {
      loopNodeEl!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Inspector shows the loop's file and explicit "Fix: Harden Loop" button
    expect(container.textContent).toContain("agents/eval_graph.py:12");
    const fixButton = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Fix: Harden Loop"),
    );
    expect(fixButton).toBeDefined();

    await act(async () => {
      fixButton!.click();
    });

    // Optimize dock is now active with the loop selected and Harden Loop preset picked
    const stageBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Stage",
    );
    const sendBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Send to Chat"),
    );
    expect(stageBtn).toBeDefined();
    expect(sendBtn).toBeDefined();

    await act(async () => {
      stageBtn!.click();
      sendBtn!.click();
    });

    expect(onStage).toHaveBeenCalledOnce();
    expect(onSend).toHaveBeenCalledOnce();
    const [prompt, meta] = onSend.mock.calls[0]!;
    expect(prompt).toContain("Harden Loop Guardrails & Backpressure");
    expect(prompt).toContain("agents/eval_graph.py:12");
    expect(meta.presetId).toBe("harden-loop-guardrails");
    expect(meta.nodeIds).toEqual(["loop:langgraph:eval:1"]);
  });

  it("lets users configure a new Evaluator-Optimizer Loop in the Create helper and dispatch it to chat", async () => {
    const onSend = vi.fn();
    const onStage = vi.fn();

    await using screen = await render(
      <AgenticGraphPanel
        environmentId={EnvironmentId.make("env-1")}
        cwd="/tmp/demo-repo"
        initialSnapshot={FIXTURE_SNAPSHOT}
        initialDockTab="create"
        onStageOptimization={onStage}
        onSendOptimization={onSend}
      />,
    );
    const { container } = screen;

    // Switch runtime to Python and verify suggested path, MemorySaver checkpointer, & LangGraph scaffold update
    const pythonBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Python",
    );
    expect(pythonBtn).toBeDefined();
    await act(async () => {
      pythonBtn!.click();
    });
    const targetPathInput = container.querySelector<HTMLInputElement>('input[id$="-create-path"]');
    expect(targetPathInput?.value).toBe("agents/code_refinement_loop.py");
    expect(container.textContent).toContain("StateGraph(LoopState)");
    expect(container.textContent).toContain("MemorySaver()");
    expect(container.textContent).toContain('interrupt_before=["apply_result"]');

    const createBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Create in Chat"),
    );
    expect(createBtn).toBeDefined();
    await act(async () => {
      createBtn!.click();
    });

    expect(onSend).toHaveBeenCalledOnce();
    const [prompt, meta] = onSend.mock.calls[0]!;
    expect(prompt).toContain("# Create Agentic Component: Evaluator-Optimizer Loop");
    expect(prompt).toContain("agents/code_refinement_loop.py");
    expect(prompt).toContain("StateGraph(LoopState)");
    // In a polyglot repo containing `.ts` files, selecting Python must still emit Python verification commands
    expect(prompt).toContain("pytest -q");
    expect(prompt).not.toContain("pnpm run typecheck");
    expect(meta.presetId).toBe("create:evaluator-optimizer-loop");
  });
});
