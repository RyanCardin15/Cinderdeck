import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";
import { CREATION_BLUEPRINTS } from "../../../web/src/components/agentGraph/creationTemplates.ts";
import {
  findGraphCycles,
  parseFrontmatter,
  scanWorkspaceAgenticGraph,
} from "./AgenticGraphScanner.ts";

function makeTempWorkspace(files: Record<string, string>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "cinderdeck-agentic-graph-" });
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(root, relPath);
      yield* fs.makeDirectory(path.dirname(absPath), { recursive: true });
      yield* fs.writeFileString(absPath, content);
    }
    return root;
  });
}

describe("AgenticGraphScanner", () => {
  it("detects SCC cycles and self-loops with Tarjan's algorithm", () => {
    const dagCycles = findGraphCycles(
      ["a", "b", "c"],
      [
        { source: "a", target: "b" },
        { source: "b", target: "c" },
      ],
    );
    expect(dagCycles).toEqual([]);

    const evalOptCycles = findGraphCycles(
      ["start", "generator", "evaluator", "end"],
      [
        { source: "start", target: "generator" },
        { source: "generator", target: "evaluator" },
        { source: "evaluator", target: "generator" },
        { source: "evaluator", target: "end" },
      ],
    );
    expect(evalOptCycles).toHaveLength(1);
    expect(new Set(evalOptCycles[0])).toEqual(new Set(["generator", "evaluator"]));

    const selfLoopCycles = findGraphCycles(["retry"], [{ source: "retry", target: "retry" }]);
    expect(selfLoopCycles).toEqual([["retry"]]);
  });

  it("parses YAML frontmatter strings, booleans, lists, and block scalars", () => {
    const parsed = parseFrontmatter(`---
name: deploy-guard
description: |
  Use when deploying services to production.
  Do NOT use for local tests.
globs: [src/**/*.ts, scripts/*.sh]
alwaysApply: false
---
# Body
Hello world`);

    expect(parsed.data.name).toBe("deploy-guard");
    expect(parsed.data.description).toContain("Use when deploying services");
    expect(parsed.data.globs).toEqual(["src/**/*.ts", "scripts/*.sh"]);
    expect(parsed.data.alwaysApply).toBe(false);
    expect(parsed.body).toContain("# Body");

    const withNestedAndComments = parseFrontmatter(`---
name: api-rules # inline comment
description: "Fix #1 issue" # trailing comment after quoted scalar
globs: src/**/*.{ts,tsx}
alwaysApply: false # opt-in only
metadata:
  name: nested-should-not-overwrite
  author: team
paths:
  - src/api/** # api scope
---
# API`);
    expect(withNestedAndComments.data.name).toBe("api-rules");
    expect(withNestedAndComments.data.description).toBe("Fix #1 issue");
    expect(withNestedAndComments.data.globs).toBe("src/**/*.{ts,tsx}");
    expect(withNestedAndComments.data.alwaysApply).toBe(false);
    expect(withNestedAndComments.data.paths).toEqual(["src/api/**"]);
  });

  effectIt.effect(
    "avoids false positives on for..of tool loops, follows hook scripts for stop_hook_active, and handles multi-framework rules & graphs",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempWorkspace({
          "AGENTS.md": "# Root Contract\nKeep `ai` clean and follow repo standards.\n",
          "packages/api/AGENTS.md": "# Nested API Contract\nApplies only under packages/api.\n",
          ".cursor/rules/manual.mdc": `---
description: Manual review helper
alwaysApply: false
---
Only loaded when requested.`,
          ".claude/rules/security/auth.md": `---
paths:
  - src/auth/**
---
Validate JWT signatures.`,
          ".claude/settings.json": `{
            "hooks": {
              "Stop": [{ "hooks": [{ "type": "command", "command": "node \\"$CLAUDE_PROJECT_DIR/.claude/hooks/verify-stop.mjs\\"" }] }]
            }
          }`,
          ".claude/hooks/verify-stop.mjs": `
const payload = JSON.parse(input);
if (payload.stop_hook_active) process.exit(0);
execSync("pnpm typecheck && pnpm test");
if (failed) process.exit(2);
`,
          "src/tool_dispatch.ts": `
import Anthropic from "@anthropic-ai/sdk";
export async function runTools(response: { toolCalls: Array<{ name: string }> }) {
  for (const tc of response.toolCalls) {
    console.log(tc.name);
  }
}
`,
          "agents/fanout_and_react.py": `
from pydantic import BaseModel
from langgraph.graph import StateGraph, START, END
from langgraph.prebuilt import tools_condition

class UnrelatedModel(BaseModel):
    timeout: int = 30
    note: str = "verify this later"

fanout = StateGraph(dict)
fanout.add_node("worker", worker_fn)
fanout.add_node("reduce", reduce_fn)
fanout.add_conditional_edges(START, fan_out_router, ["worker"])
fanout.add_edge("worker", "reduce")
fanout.add_edge("reduce", END)

react = StateGraph(dict)
react.add_node("agent", agent_fn)
react.add_node("tools", tools_fn)
react.add_edge(START, "agent")
react.add_conditional_edges("agent", tools_condition)
react.add_edge("tools", "agent")
`,
          "agents/handoff.ts": `
const triage = new Agent({ name: "Triage", handoffs: [billing] });
const billing = new Agent({ name: "Billing", handoffs: [triage] });
`,
        });

        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        // 1. for..of loop over response.toolCalls must NOT be flagged as an unbounded agent loop
        expect(snapshot.loops.some((l) => l.filePath === "src/tool_dispatch.ts")).toBe(false);

        // 2. Stop hook script followed -> stop_hook_active recognized as bounded + backpressure detected
        const stopLoop = snapshot.loops.find((l) => l.loopKind === "stop-hook-loop");
        expect(stopLoop).toBeDefined();
        expect(stopLoop?.bounded).toBe(true);
        expect(stopLoop?.hasBackpressure).toBe(true);
        expect(stopLoop?.severity).toBe("healthy");

        // 3. Rule scoping: Cursor alwaysApply:false -> on-demand; nested AGENTS.md & .claude/rules paths -> glob-scoped
        const manualRule = snapshot.nodes.find((n) => n.filePath === ".cursor/rules/manual.mdc");
        expect(manualRule?.scope).toBe("on-demand");
        const claudeNestedRule = snapshot.nodes.find(
          (n) => n.filePath === ".claude/rules/security/auth.md",
        );
        expect(claudeNestedRule?.scope).toBe("glob-scoped");
        expect(claudeNestedRule?.globs).toEqual(["src/auth/**"]);
        const nestedAgents = snapshot.nodes.find((n) => n.filePath === "packages/api/AGENTS.md");
        expect(nestedAgents?.scope).toBe("glob-scoped");
        expect(nestedAgents?.globs).toEqual(["packages/api/**"]);

        // 4. Multi-graph file: fanout + react both detected, unrelated BaseModel/timeout does NOT falsely bound react
        const langGraphs = snapshot.nodes.filter(
          (n) => n.kind === "graph" && n.framework === "LangGraph",
        );
        expect(langGraphs).toHaveLength(2);
        const reactLoop = snapshot.loops.find(
          (l) => l.framework === "LangGraph" && l.loopKind === "react-tool",
        );
        expect(reactLoop).toBeDefined();
        expect(reactLoop?.bounded).toBe(false);
        expect(reactLoop?.hasBackpressure).toBe(false);

        // 5. OpenAI Agents SDK handoff cycle detected
        const handoffLoop = snapshot.loops.find((l) => l.framework === "OpenAI Agents SDK");
        expect(handoffLoop).toBeDefined();
        expect(handoffLoop?.loopKind).toBe("multi-agent-cycle");

        // 6. Graph -> loop container edge is NOT marked isCycle (only true back-edges are cyclic)
        const containerCycleEdges = snapshot.edges.filter(
          (e) => e.label === "contains cycle" && e.isCycle,
        );
        expect(containerCycleEdges).toHaveLength(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "resolves Python LangGraph handlers above StateGraph, handles balanced SDK calls, strips commented guardrails, and preserves brace globs",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempWorkspace({
          ".cursor/rules/ts.mdc": `---
description: "Strict TS #1" # comment
globs: src/**/*.{ts,tsx}
alwaysApply: false
---
# TS`,
          ".cursor/hooks.json": `{
            "hooks": {
              "stop": [{ "command": "pnpm test || echo '{\\"followup_message\\": \\"fix failing tests\\"}'" }]
            }
          }`,
          "agents/eval_opt_python.py": `
import subprocess
from typing import Literal
from langgraph.graph import END, START, StateGraph
from langgraph.checkpoint.memory import MemorySaver

MAX_ITERATIONS = 5
BACKPRESSURE_CMD = "pytest -q"

def generator_node(state):
    return {"iteration_count": state.get("iteration_count", 0) + 1}

def evaluator_node(state):
    proc = subprocess.run(BACKPRESSURE_CMD, shell=True)
    return {"is_approved": proc.returncode == 0}

def route_after_eval(state) -> Literal["refine", "done"]:
    if state.get("is_approved") or state.get("iteration_count", 0) >= MAX_ITERATIONS:
        return "done"
    return "refine"

workflow = StateGraph(dict)
workflow.add_node("generator", generator_node)
workflow.add_node("evaluator", evaluator_node)
workflow.add_edge(START, "generator")
workflow.add_edge("generator", "evaluator")
workflow.add_conditional_edges("evaluator", route_after_eval, {"refine": "generator", "done": END})
app = workflow.compile(checkpointer=MemorySaver(), interrupt_before=["apply_result"])
`,
          "agents/parallel_waves.py": `
from langgraph.graph import END, START, StateGraph
from langgraph.types import Send

MAX_CONCURRENCY = 4

def fan_out_router(state):
    batch = state["slices"][state["batch_index"] : state["batch_index"] + MAX_CONCURRENCY]
    return [Send("worker", {"slice": item}) for item in batch]

def worker_node(state):
    return {"results": [state["slice"]]}

def advance_batch(state):
    return {"batch_index": state["batch_index"] + MAX_CONCURRENCY}

def has_more_batches(state):
    if state["batch_index"] < len(state["slices"]):
        return fan_out_router(state)
    return "reducer"

def reducer_node(state):
    return {"synthesis": "done"}

fan = StateGraph(dict)
fan.add_node("worker", worker_node)
fan.add_node("advance_batch", advance_batch)
fan.add_node("reducer", reducer_node)
fan.add_conditional_edges(START, fan_out_router, ["worker", "reducer"])
fan.add_edge("worker", "advance_batch")
fan.add_conditional_edges("advance_batch", has_more_batches, ["worker", "reducer"])
fan.add_edge("reducer", END)
`,
          "agents/commented_unbounded.ts": `
import Anthropic from "@anthropic-ai/sdk";
export async function badLoop() {
  // TODO: add max_iterations = 5 and run pytest
  while (true) {
    await client.messages.create({ model: "claude", messages: [] });
  }
}
`,
          "agents/vercel_nested.ts": `
import { generateText, tool } from "ai";
export async function runAgent() {
  return generateText({
    model,
    tools: { search: tool({ description: "find", execute: async () => ({ ok: true }) }) },
    maxSteps: 6,
  });
}
`,
          "agents/claude_sdk.py": `
from claude_agent_sdk import query, ClaudeAgentOptions
async def run():
    async for msg in query(prompt="audit", options=ClaudeAgentOptions(max_turns=8)):
        pass
`,
        });

        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        // 1. Brace-expansion glob stays intact (NOT split at comma inside {ts,tsx})
        const tsRule = snapshot.nodes.find((n) => n.filePath === ".cursor/rules/ts.mdc");
        expect(tsRule?.globs).toEqual(["src/**/*.{ts,tsx}"]);
        expect(tsRule?.description).toBe("Strict TS #1");

        // 2. Cursor lowercase "stop" hook detected
        expect(
          snapshot.loops.some((l) => l.framework === "Cursor" && l.loopKind === "stop-hook-loop"),
        ).toBe(true);

        // 3. Python LangGraph Eval-Opt resolves MAX_ITERATIONS & BACKPRESSURE_CMD declared ABOVE StateGraph
        const pyEvalLoop = snapshot.loops.find((l) => l.filePath === "agents/eval_opt_python.py");
        expect(pyEvalLoop).toBeDefined();
        expect(pyEvalLoop?.bounded).toBe(true);
        expect(pyEvalLoop?.hasBackpressure).toBe(true);
        expect(pyEvalLoop?.hasHitlGate).toBe(true);

        // 4. Python LangGraph Parallel Fan-Out wave cycle recognized as bounded via batch_index < len(slices)
        const pyFanLoop = snapshot.loops.find((l) => l.filePath === "agents/parallel_waves.py");
        expect(pyFanLoop?.bounded).toBe(true);

        // 5. Commented-out guardrails do NOT fool inspectGuardrails
        const commentedLoop = snapshot.loops.find(
          (l) => l.filePath === "agents/commented_unbounded.ts",
        );
        expect(commentedLoop).toBeDefined();
        expect(commentedLoop?.bounded).toBe(false);
        expect(commentedLoop?.hasBackpressure).toBe(false);

        // 6. Vercel AI SDK nested inline tool({...}) still sees maxSteps: 6
        const vercelLoop = snapshot.loops.find((l) => l.filePath === "agents/vercel_nested.ts");
        expect(vercelLoop).toBeDefined();
        expect(vercelLoop?.bounded).toBe(true);

        // 7. Python claude_agent_sdk query(..., options=ClaudeAgentOptions(max_turns=8)) detected & bounded
        const claudePyLoop = snapshot.loops.find((l) => l.filePath === "agents/claude_sdk.py");
        expect(claudePyLoop).toBeDefined();
        expect(claudePyLoop?.framework).toBe("Claude Agent SDK");
        expect(claudePyLoop?.bounded).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "round-trips generated Stop Hook ($CLAUDE_PROJECT_DIR), Bash Ralph, TS Eval-Opt, CrewAI, and Pydantic Graph with zero false unbounded-loop findings",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempWorkspace({
          ".claude/settings.json": `{
            "hooks": {
              "Stop": [
                { "hooks": [{ "type": "command", "command": "node \\"$CLAUDE_PROJECT_DIR/.claude/hooks/verify-stop.mjs\\"" }] }
              ]
            }
          }`,
          ".claude/hooks/verify-stop.mjs": `#!/usr/bin/env node
import { execSync } from "node:child_process";
const MAX_STOP_RETRIES = 3;
const retryCount = 0;
if (retryCount >= MAX_STOP_RETRIES) process.exit(0);
try {
  execSync("pnpm test", { stdio: "pipe", timeout: 30_000 });
} catch {
  process.exit(2);
}
`,
          "scripts/ralph-loop.sh": `#!/usr/bin/env bash
set -euo pipefail
MAX_ITERATIONS=5
for ((i = 1; i <= MAX_ITERATIONS; i++)); do
  cat PROMPT.md | claude --print > .ralph-out.log
  if pnpm test && grep -q "<promise>GOAL_COMPLETE</promise>" .ralph-out.log; then
    exit 0
  fi
done
`,
          "agents/eval-opt.ts": `
import { createHash } from "node:crypto";
export async function runEvalOpt() {
  const maxIterations = 5;
  for (let attempt = 1; attempt <= maxIterations; attempt++) {
    const out = await client.messages.create({ model: "claude", messages: [] });
    const hash = createHash("sha256").update(JSON.stringify(out)).digest("hex");
    if (verifyTests() && hash) return out;
  }
}
`,
          "agents/crew_flow.py": `
from crewai.flow.flow import Flow, listen, or_, router, start

class ReviewFlow(Flow):
    @start()
    def draft(self):
        return "ok"

    @listen(or_(draft, "retry"))
    def verify(self):
        return "checked"

    @router(verify)
    def gate(self):
        if self.state.get("attempt", 0) >= 5:
            return "done"
        return "retry"
`,
          "agents/pydantic_cycle.py": `
from dataclasses import dataclass
from pydantic_graph import BaseNode, End, Graph

@dataclass
class DraftNode(BaseNode):
    async def run(self, ctx) -> "ReviewNode":
        return ReviewNode()

@dataclass
class ReviewNode(BaseNode):
    async def run(self, ctx) -> DraftNode | End[str]:
        if ctx.state.iteration_count >= 4:
            return End("done")
        return DraftNode()

graph = Graph(nodes=[DraftNode, ReviewNode])
`,
        });

        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        // Stop hook resolved via $CLAUDE_PROJECT_DIR and recognized as bounded + backpressured + tagged with config file
        const stopHookNode = snapshot.nodes.find((n) => n.kind === "hook");
        expect(stopHookNode?.tags).toContain("config:.claude/settings.json");
        const stopLoop = snapshot.loops.find((l) => l.loopKind === "stop-hook-loop");
        expect(stopLoop).toBeDefined();
        expect(stopLoop?.bounded).toBe(true);
        expect(stopLoop?.hasBackpressure).toBe(true);

        // Bash Ralph bounded loop with verification gate
        const ralphLoop = snapshot.loops.find((l) => l.loopKind === "ralph-reset");
        expect(ralphLoop).toBeDefined();
        expect(ralphLoop?.bounded).toBe(true);
        expect(ralphLoop?.hasBackpressure).toBe(true);

        // CrewAI @listen(or_(...)) + @router cycle
        const crewLoop = snapshot.loops.find((l) => l.framework === "CrewAI");
        expect(crewLoop).toBeDefined();
        expect(crewLoop?.bounded).toBe(true);

        // Pydantic Graph cycle
        const pydanticLoop = snapshot.loops.find((l) => l.framework === "Pydantic Graph");
        expect(pydanticLoop).toBeDefined();
        expect(pydanticLoop?.bounded).toBe(true);

        // Zero false unbounded-loop findings across all clean bounded scaffolds!
        expect(snapshot.findings.filter((f) => f.code === "unbounded-loop")).toHaveLength(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "truly round-trips real CREATION_BLUEPRINTS outputs through scanWorkspaceAgenticGraph with zero false unbounded-loop or missing-backpressure findings",
    () =>
      Effect.gen(function* () {
        const generatedFiles: Record<string, string> = {};
        const addGenerated = (
          bpId: string,
          runtime: "typescript" | "python" | "bash" | "markdown" | "json",
          name: string,
          includeHitlGate = true,
        ) => {
          const bp = CREATION_BLUEPRINTS.find((b) => b.id === bpId);
          expect(bp).toBeDefined();
          const targetPath = bp!.suggestedPath(name, runtime);
          const cfg = {
            blueprint: bp!,
            name,
            targetPath,
            runtime,
            goal: "Verify end-to-end scaffold round-trip fidelity.",
            maxIterations: 5,
            backpressure: bp!.backpressureOptions ?? ["tests", "typecheck"],
            includeHitlGate,
          };
          generatedFiles[targetPath] = bp!.buildStarterScaffold(cfg, null);
          for (const comp of bp!.companionFiles?.(cfg, null) ?? []) {
            generatedFiles[comp.path] = comp.content;
          }
        };

        addGenerated("evaluator-optimizer-loop", "python", "py-eval-opt", true);
        addGenerated("evaluator-optimizer-loop", "typescript", "ts-eval-opt", true);
        addGenerated("ralph-disk-loop", "bash", "bash-ralph", false);
        addGenerated("ralph-disk-loop", "typescript", "ts-ralph", false);
        addGenerated("parallel-fanout-graph", "python", "py-fanout", false);
        addGenerated("deterministic-stop-hook", "json", "stop-hook", false);
        addGenerated("glob-scoped-cursor-rule", "markdown", "ts-conventions", false);
        addGenerated("lean-rule-contract", "markdown", "repo-contract", false);
        addGenerated("modular-skill", "markdown", "release-audit", false);
        addGenerated("specialized-subagent", "markdown", "sec-reviewer", false);

        const root = yield* makeTempWorkspace(generatedFiles);
        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        // Every generated loop scaffold is detected, bounded, and backpressured!
        const pyEvalLoop = snapshot.loops.find((l) => l.filePath === "agents/py_eval_opt.py");
        expect(pyEvalLoop?.bounded).toBe(true);
        expect(pyEvalLoop?.hasBackpressure).toBe(true);
        expect(pyEvalLoop?.hasHitlGate).toBe(true);

        const tsEvalLoop = snapshot.loops.find((l) => l.filePath === "agents/ts-eval-opt.ts");
        expect(tsEvalLoop?.bounded).toBe(true);
        expect(tsEvalLoop?.hasBackpressure).toBe(true);

        const bashRalphLoop = snapshot.loops.find((l) => l.filePath === "scripts/bash-ralph.sh");
        expect(bashRalphLoop?.loopKind).toBe("ralph-reset");
        expect(bashRalphLoop?.bounded).toBe(true);
        expect(bashRalphLoop?.hasBackpressure).toBe(true);

        const tsRalphLoop = snapshot.loops.find((l) => l.filePath === "scripts/ts-ralph.ts");
        expect(tsRalphLoop?.loopKind).toBe("ralph-reset");
        expect(tsRalphLoop?.bounded).toBe(true);
        expect(tsRalphLoop?.hasBackpressure).toBe(true);

        const stopLoop = snapshot.loops.find((l) => l.loopKind === "stop-hook-loop");
        expect(stopLoop?.bounded).toBe(true);
        expect(stopLoop?.hasBackpressure).toBe(true);

        const pyFanoutLoop = snapshot.loops.find((l) => l.filePath === "agents/py_fanout.py");
        expect(pyFanoutLoop?.bounded).toBe(true);
        expect(pyFanoutLoop?.severity).toBe("healthy");

        // Zero false unbounded-loop or missing-backpressure findings on our own blueprints!
        expect(snapshot.findings.filter((f) => f.code === "unbounded-loop")).toHaveLength(0);
        expect(snapshot.findings.filter((f) => f.code === "missing-backpressure")).toHaveLength(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "handles POSIX shell -lt/# expansions/quoted done, rejects non-positive & non-counting stopWhen bounds, ignores continue:false Stop hooks, and parses multi-graph fluent/ternary/Mastra/kwarg/multiline-import idioms",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempWorkspace({
          "scripts/posix-ralph.sh": `#!/usr/bin/env bash
i=0
while [ "$i" -lt 10 ]; do
  echo "Remaining tasks: \${#TASKS[@]} — checking if done..."
  claude -p "$(cat PROMPT.md)"
  pnpm test && break
  i=$((i + 1))
done
`,
          "agents/unbounded_fake_caps.ts": `
import { generateText, hasToolCall, tool } from "ai";
export async function badInfinite() {
  return generateText({
    model,
    tools: { done: tool({ description: "done", execute: async () => "ok" }) },
    stopWhen: hasToolCall("done"),
  });
}
export async function badZero() {
  return generateText({
    model,
    tools: { lookup: tool({ description: "x", execute: async () => "ok" }) },
    maxSteps: 0,
  });
}
`,
          "agents/unbounded_none.py": `
from claude_agent_sdk import (
    query,
)
async def run():
    return await query(prompt="fix", options={"max_turns": None})
`,
          ".claude/settings.json": `{
            "hooks": {
              "Stop": [
                {
                  "hooks": [
                    {
                      "type": "command",
                      "command": "node -e 'console.log(JSON.stringify({ continue: false }))'"
                    }
                  ]
                }
              ]
            }
          }`,
          "agents/duplicate_var_and_ternary.py": `
from langgraph.graph import END, START, StateGraph
def route_a(state):
    return END if state["ok"] else "gen_a"

def build_a():
    workflow = StateGraph(dict)
    workflow.add_node("gen_a", lambda s: s)
    workflow.add_node("eval_a", lambda s: s)
    workflow.add_edge(START, "gen_a")
    workflow.add_edge("gen_a", "eval_a")
    workflow.add_conditional_edges("eval_a", route_a)
    return workflow.compile()

def build_b():
    workflow = StateGraph(dict)
    workflow.add_node("step_b", lambda s: s)
    workflow.add_edge(START, "step_b")
    workflow.add_edge("step_b", END)
    return workflow.compile()
`,
          "agents/fluent_and_fn_router.ts": `
import { END, START, StateGraph } from "@langchain/langgraph";
function routeDraft(state: { ok: boolean }) {
  return state.ok ? END : "draft";
}
const g1 = new StateGraph(State)
  .addNode("draft", draftFn)
  .addNode("check", checkFn)
  .addEdge(START, "draft")
  .addEdge("draft", "check")
  .addConditionalEdges("check", routeDraft)
  .compile();
const g2 = new StateGraph(State)
  .addNode("other", otherFn)
  .addEdge(START, "other")
  .addEdge("other", END)
  .compile();
`,
          "agents/mastra_arrays.ts": `
import { createWorkflow } from "@mastra/core/workflows";
const pipeline = createWorkflow({ id: "pipe" })
  .parallel([fetchDocs, fetchMetrics])
  .branch([[isReady, publishStep], [needsReview, reviewStep]]);
`,
          "agents/openai_kwarg_handoff.py": `
from agents import Agent, handoff
billing = Agent(name="Billing")
triage = Agent(name="Triage", handoffs=[handoff(agent=billing)])
billing.handoffs = [handoff(agent=triage)]
`,
        });

        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        // 1. POSIX Bash Ralph loop with `-lt 10`, `${#TASKS[@]}`, and `"checking if done..."`
        const posixRalph = snapshot.loops.find((l) => l.filePath === "scripts/posix-ralph.sh");
        expect(posixRalph).toBeDefined();
        expect(posixRalph?.bounded).toBe(true);
        expect(posixRalph?.hasBackpressure).toBe(true);

        // 2. Non-counting `stopWhen: hasToolCall("done")` & `maxSteps: 0` & `max_turns: None` are UNBOUNDED
        const vercelLoops = snapshot.loops.filter(
          (l) => l.filePath === "agents/unbounded_fake_caps.ts",
        );
        expect(vercelLoops).toHaveLength(2);
        expect(vercelLoops.every((l) => l.bounded === false)).toBe(true);

        const claudeMultilineLoop = snapshot.loops.find(
          (l) => l.filePath === "agents/unbounded_none.py",
        );
        expect(claudeMultilineLoop).toBeDefined();
        expect(claudeMultilineLoop?.bounded).toBe(false);

        // 3. Stop hook with `continue: false` halts execution and does NOT emit a stop-hook-loop
        expect(snapshot.loops.some((l) => l.loopKind === "stop-hook-loop")).toBe(false);

        // 4. Duplicate `workflow = StateGraph(...)` produces 2 distinct graph IDs + Python ternary cycle
        const dupGraphs = snapshot.nodes.filter(
          (n) => n.kind === "graph" && n.filePath === "agents/duplicate_var_and_ternary.py",
        );
        expect(dupGraphs).toHaveLength(2);
        expect(
          snapshot.loops.some((l) => l.filePath === "agents/duplicate_var_and_ternary.py"),
        ).toBe(true);

        // 5. Fluent TS multi-graph chaining + `function routeDraft(state: { ok: boolean })` cycle
        const fluentGraphs = snapshot.nodes.filter(
          (n) => n.kind === "graph" && n.filePath === "agents/fluent_and_fn_router.ts",
        );
        expect(fluentGraphs).toHaveLength(2);
        expect(snapshot.loops.some((l) => l.filePath === "agents/fluent_and_fn_router.ts")).toBe(
          true,
        );

        // 6. Mastra `.parallel([fetchDocs, fetchMetrics])` & `.branch([[isReady, publishStep], ...])`
        const mastraSteps = snapshot.nodes
          .filter((n) => n.kind === "graph-node" && n.filePath === "agents/mastra_arrays.ts")
          .map((n) => n.label);
        expect(mastraSteps).toEqual(
          expect.arrayContaining(["fetchDocs", "fetchMetrics", "publishStep", "reviewStep"]),
        );

        // 7. OpenAI Agents SDK `handoff(agent=billing)` mutual cycle
        expect(snapshot.loops.some((l) => l.filePath === "agents/openai_kwarg_handoff.py")).toBe(
          true,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "prevents whole-file guardrail leakage & lowercase bound false positives, wires Mastra parallel fan-out/fan-in without Promise.then, defaults omitted-alwaysApply .mdc to on-demand, detects Cargo toolchain, and parses Command/AutoGen/DSPy",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempWorkspace({
          "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
          ".cursor/rules/agent-requested.mdc": `---
description: Database migration guidelines requested when needed
---
Always wrap schema changes in transactions.`,
          "scripts/leaky-ralph.sh": `#!/usr/bin/env bash
if [ $# -lt 2 ]; then
  echo "Usage: $0 <arg1> <arg2>"
  exit 1
fi
pytest -q
while true; do
  claude -p "$(cat PROMPT.md)"
done
while true; do
  codex "second loop"
done
`,
          "agents/lowercase_unbounded.ts": `
import Anthropic from "@anthropic-ai/sdk";
export async function run(total_items: number) {
  let attempts = 0;
  while (attempts < total_items) {
    await client.messages.create({ model: "claude", messages: [] });
    attempts += 1;
  }
}
`,
          "agents/mastra_fanout_and_promise.ts": `
import { createWorkflow } from "@mastra/core/workflows";
async function helper() {
  return fetch("/api").then(parseJson);
}
const auditFlow = createWorkflow({ id: "audit" })
  .parallel([fetchDocs, fetchMetrics])
  .then(mergeStep)
  .commit();
`,
          "agents/command_autogen_dspy.py": `
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command
import autogen_agentchat
import dspy

def worker(state):
    return Command(goto=["review", END])

g = StateGraph(dict)
g.add_node("worker", worker, destinations=("review", END))
g.add_node("review", lambda s: s)
g.add_edge(START, "worker")
g.add_edge("review", "worker")

team = RoundRobinGroupChat([a, b], termination_condition=MaxMessageTermination(10))
react_agent = dspy.ReAct("question -> answer", tools=[search], max_iters=4)
`,
          ".cursor/hooks.json": `{
            "hooks": {
              "stop": [
                { "command": "node -e 'console.log(JSON.stringify({ followup_message: \\"fix tests\\" }))'" }
              ]
            }
          }`,
        });

        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        expect(snapshot.summary.detectedToolchain?.manager).toBe("cargo");
        expect(snapshot.summary.detectedToolchain?.testCmd).toBe("cargo test");

        const mdcRule = snapshot.nodes.find(
          (n) => n.filePath === ".cursor/rules/agent-requested.mdc",
        );
        expect(mdcRule?.scope).toBe("on-demand");

        const leakyRalphs = snapshot.loops.filter((l) => l.filePath === "scripts/leaky-ralph.sh");
        expect(leakyRalphs).toHaveLength(2);
        expect(leakyRalphs.every((l) => l.bounded === false && l.hasBackpressure === false)).toBe(
          true,
        );

        const lowerLoop = snapshot.loops.find(
          (l) => l.filePath === "agents/lowercase_unbounded.ts",
        );
        expect(lowerLoop).toBeDefined();
        expect(lowerLoop?.bounded).toBe(false);

        const mastraNodes = snapshot.nodes.filter(
          (n) => n.kind === "graph-node" && n.filePath === "agents/mastra_fanout_and_promise.ts",
        );
        const mastraLabels = mastraNodes.map((n) => n.label);
        expect(mastraLabels).toEqual(["fetchDocs", "fetchMetrics", "mergeStep"]);
        expect(mastraLabels).not.toContain("parseJson");
        const fetchDocsId = mastraNodes.find((n) => n.label === "fetchDocs")!.id;
        const fetchMetricsId = mastraNodes.find((n) => n.label === "fetchMetrics")!.id;
        const mergeStepId = mastraNodes.find((n) => n.label === "mergeStep")!.id;
        expect(
          snapshot.edges.some((e) => e.source === fetchDocsId && e.target === fetchMetricsId),
        ).toBe(false);
        expect(
          snapshot.edges.some((e) => e.source === fetchDocsId && e.target === mergeStepId),
        ).toBe(true);
        expect(
          snapshot.edges.some((e) => e.source === fetchMetricsId && e.target === mergeStepId),
        ).toBe(true);

        expect(
          snapshot.loops.some(
            (l) => l.framework === "LangGraph" && l.filePath === "agents/command_autogen_dspy.py",
          ),
        ).toBe(true);
        expect(snapshot.loops.some((l) => l.framework === "AutoGen" && l.bounded)).toBe(true);
        expect(snapshot.loops.some((l) => l.framework === "DSPy" && l.bounded)).toBe(true);
        expect(snapshot.loops.some((l) => l.loopKind === "stop-hook-loop")).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "blocks symlink escape in hook scripts, survives apostrophes in comments, ignores db.query(), parses JSONC trailing commas, and classifies CLAUDE.local.md",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "cinderdeck-outside-" });
        const secretPath = path.join(outsideDir, "secret.env");
        yield* fs.writeFileString(secretPath, "SUPER_SECRET_TOKEN=do-not-leak\n");

        const root = yield* makeTempWorkspace({
          "CLAUDE.local.md": "# Local overrides\nKeep tests green.",
          ".mcp.json": `{
            // JSONC comment with trailing comma
            "mcpServers": {
              "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github",], },
            },
          }`,
          ".claude/settings.json": `{
            "hooks": {
              "Stop": [
                { "hooks": [{ "type": "command", "command": "node \\"$CLAUDE_PROJECT_DIR/.claude/hooks/escape.mjs\\"" }] },
                { "hooks": [{ "type": "command", "command": "afplay /System/Library/Sounds/Glass.aiff" }] },
              ],
            },
          }`,
          "scripts/build-all.sh": `#!/usr/bin/env bash
# Helper script for cinderdeck release builds (mentions claude in a comment only)
for f in "$@"; do
  echo "Building $f"
done
`,
          "agents/apostrophe_vercel.ts": `
import { generateText, tool } from "ai";
export async function runSafe() {
  return generateText({
    // don't exceed the step budget — it's capped below
    model,
    tools: { lookup: tool({ description: "hi", execute: async () => "ok" }) },
    maxSteps: 6,
  });
}
`,
          "agents/db_not_claude.ts": `
import { query as claudeQuery } from "@anthropic-ai/claude-agent-sdk";
export async function fetchRows(db: { query: (sql: string) => Promise<void> }) {
  await db.query("SELECT 1");
  return claudeQuery({ prompt: "hi", options: { maxTurns: 4 } });
}
`,
          "agents/zero_check_unbounded.ts": `
import Anthropic from "@anthropic-ai/sdk";
export async function badRetry(retries: number) {
  while (retries > 0) {
    await client.messages.create({ model: "claude", messages: [] });
  }
}
`,
          "agents/single_step_vercel.ts": `
import { generateText, tool } from "ai";
export async function singleTurn() {
  return generateText({
    model,
    tools: { lookup: tool({ description: "hi", execute: async () => "ok" }) },
  });
}
`,
          "agents/quoted_recursion_limit.py": `
from langgraph.graph import END, START, StateGraph
g = StateGraph(dict)
g.add_node("gen", gen_fn)
g.add_node("eval", eval_fn)
g.add_edge(START, "gen")
g.add_edge("gen", "eval")
g.add_conditional_edges("eval", route_fn, {"retry": "gen", "done": END})
app = g.compile()
app.invoke({"x": 1}, config={"recursion_limit": 25})
`,
          "agents/ts_arrow_router.ts": `
import { StateGraph, START, END } from "@langchain/langgraph";
const wf = new StateGraph(State);
wf.addNode("gen", genFn);
wf.addNode("eval", evalFn);
wf.addEdge(START, "gen");
wf.addEdge("gen", "eval");
wf.addConditionalEdges("eval", (s) => (s.ok ? END : "gen"));
`,
          "agents/post_init_handoffs.py": `
from agents import Agent
triage = Agent(name="Triage")
billing = Agent(name="Billing")
triage.handoffs = [billing]
billing.handoffs.append(triage)
`,
        });

        // Create an escaping symlink inside .claude/hooks/ pointing to secretPath outside root
        const hookDir = path.join(root, ".claude/hooks");
        yield* fs.makeDirectory(hookDir, { recursive: true });
        yield* fs.symlink(secretPath, path.join(hookDir, "escape.mjs"));

        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        // 1. Symlink escape MUST NOT leak secretPath content into any node excerpt
        expect(snapshot.nodes.some((n) => n.excerpt?.includes("SUPER_SECRET_TOKEN"))).toBe(false);

        // 2. Notification-only Stop hook (`afplay`) is NOT flagged as a critical stop-hook-loop
        expect(snapshot.loops.filter((l) => l.loopKind === "stop-hook-loop")).toHaveLength(0);

        // 3. Ordinary build shell script mentioning cinderdeck/claude in comments is NOT a Ralph loop
        expect(snapshot.loops.filter((l) => l.filePath === "scripts/build-all.sh")).toHaveLength(0);

        // 4. Apostrophe inside JS comment does NOT drop Vercel AI SDK loop
        const vercelLoop = snapshot.loops.find((l) => l.filePath === "agents/apostrophe_vercel.ts");
        expect(vercelLoop).toBeDefined();
        expect(vercelLoop?.bounded).toBe(true);

        // 5. Aliased `claudeQuery(...)` IS detected (1 bounded loop), while `db.query(...)` is NOT
        const claudeLoops = snapshot.loops.filter((l) => l.filePath === "agents/db_not_claude.ts");
        expect(claudeLoops).toHaveLength(1);
        expect(claudeLoops[0]?.bounded).toBe(true);

        // 6. `while (retries > 0)` does NOT falsely count as an upper-bound cap
        const zeroCheckLoop = snapshot.loops.find(
          (l) => l.filePath === "agents/zero_check_unbounded.ts",
        );
        expect(zeroCheckLoop).toBeDefined();
        expect(zeroCheckLoop?.bounded).toBe(false);

        // 7. JSONC with trailing commas parses cleanly
        expect(snapshot.nodes.some((n) => n.kind === "mcp" && n.label === "github")).toBe(true);

        // 8. CLAUDE.local.md classified as Claude Code
        const localRule = snapshot.nodes.find((n) => n.filePath === "CLAUDE.local.md");
        expect(localRule?.framework).toBe("Claude Code");

        // 9. Single-step Vercel AI SDK `generateText({ model, tools })` is NOT flagged as an unbounded loop
        expect(
          snapshot.loops.filter((l) => l.filePath === "agents/single_step_vercel.ts"),
        ).toHaveLength(0);

        // 10. Python quoted dict `config={"recursion_limit": 25}` marks LangGraph cycle bounded
        const quotedLoop = snapshot.loops.find(
          (l) => l.filePath === "agents/quoted_recursion_limit.py",
        );
        expect(quotedLoop?.bounded).toBe(true);

        // 11. TS expression-bodied arrow router `(s) => (s.ok ? END : "gen")` detects cycle
        const arrowLoop = snapshot.loops.find((l) => l.filePath === "agents/ts_arrow_router.ts");
        expect(arrowLoop).toBeDefined();

        // 12. OpenAI Agents SDK post-init mutual handoffs (`triage.handoffs = [billing]; billing.handoffs.append(triage)`) detected
        const postInitHandoff = snapshot.loops.find(
          (l) => l.filePath === "agents/post_init_handoffs.py",
        );
        expect(postInitHandoff).toBeDefined();
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "extracts LangGraph cycles, Ralph loops, skills, rules, hooks, MCP servers, workflows, and diagnostics",
    () =>
      Effect.gen(function* () {
        const bloatedRule = Array.from(
          { length: 280 },
          (_, idx) => `- Invariant rule #${idx + 1}: keep everything clean.`,
        ).join("\n");
        const root = yield* makeTempWorkspace({
          "AGENTS.md": `# Repo Contract\nFollow deploy-guard skill and github MCP server.\n${bloatedRule}`,
          "CLAUDE.md": "Read AGENTS.md first.",
          ".cursor/rules/typescript.mdc": `---
description: Strict TypeScript conventions
globs: src/**/*.ts
alwaysApply: false
---
Prefer unknown over any.`,
          ".agents/skills/deploy-guard/SKILL.md": `---
name: deploy-guard
description: Use when deploying or auditing release pipelines. Do NOT use for unit tests.
---
# Deploy Guard
Run verification scripts before shipping.`,
          ".agents/skills/deploy-guard/scripts/check.sh": "#!/bin/sh\necho ok\n",
          ".agents/skills/deploy-guard/references/checklist.md": "# Release checklist\n",
          ".claude/skills/deploy-guard/SKILL.md": `---
name: deploy-guard
description: Short drifted mirror
---
# Drifted copy`,
          ".claude/agents/code-auditor.md": `---
name: code-auditor
description: Audits pull requests for loop safety
---
Use deploy-guard and github MCP server.`,
          ".claude/settings.json": `{
            "hooks": {
              "PreToolUse": [
                { "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo guard" }] }
              ],
              "Stop": [{ "hooks": [{ "type": "command", "command": "npm test || exit 2" }] }]
            }
          }`,
          ".mcp.json": `{
            "mcpServers": {
              "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] }
            }
          }`,
          "cinderdeck.toml": `name = "Demo"\n[workflows.verify]\nsteps = ["task:lint", "task:test", "task:build"]\n`,
          "agents/eval_graph.py": `
from langgraph.graph import StateGraph, END

workflow = StateGraph(AgentState)
workflow.add_node("generator", generator_node)
workflow.add_node("evaluator", evaluator_node)
workflow.set_entry_point("generator")
workflow.add_edge("generator", "evaluator")
workflow.add_conditional_edges(
    "evaluator",
    route_eval,
    {"refine": "generator", "done": END},
)
app = workflow.compile()
`,
          "scripts/ralph.sh": `#!/usr/bin/env bash
while :; do
  cat PROMPT.md | claude --print
done
`,
        });

        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        expect(snapshot.summary.counts.rules).toBe(3);
        expect(snapshot.summary.counts.skills).toBe(2);
        expect(snapshot.summary.counts.agents).toBe(1);
        expect(snapshot.summary.counts.hooks).toBe(2);
        expect(snapshot.summary.counts.mcpServers).toBe(1);
        expect(snapshot.summary.counts.workflows).toBe(1);
        expect(snapshot.summary.counts.graphs).toBe(1);
        // LangGraph cycle + Ralph shell loop + Stop hook loop
        expect(snapshot.loops.length).toBeGreaterThanOrEqual(3);
        expect(snapshot.summary.counts.unboundedLoops).toBeGreaterThanOrEqual(2);
        expect(snapshot.summary.counts.cyclicEdges).toBeGreaterThanOrEqual(1);

        // Check LangGraph evaluator-optimizer cycle detection
        const langGraphLoop = snapshot.loops.find((l) => l.framework === "LangGraph");
        expect(langGraphLoop).toBeDefined();
        expect(langGraphLoop?.loopKind).toBe("evaluator-optimizer");
        expect(langGraphLoop?.bounded).toBe(false);

        // Check Ralph loop detection
        const ralphLoop = snapshot.loops.find((l) => l.loopKind === "ralph-reset");
        expect(ralphLoop).toBeDefined();
        expect(ralphLoop?.bounded).toBe(false);

        // Check Stop hook loop with test backpressure
        const stopLoop = snapshot.loops.find((l) => l.loopKind === "stop-hook-loop");
        expect(stopLoop).toBeDefined();
        expect(stopLoop?.hasBackpressure).toBe(true);

        // Check skill script & reference counting
        const primarySkill = snapshot.nodes.find(
          (n) => n.kind === "skill" && n.filePath === ".agents/skills/deploy-guard/SKILL.md",
        );
        expect(primarySkill?.metrics.scriptCount).toBe(1);
        expect(primarySkill?.metrics.referenceCount).toBe(1);

        // Check glob-scoped Cursor rule
        const cursorRule = snapshot.nodes.find(
          (n) => n.filePath === ".cursor/rules/typescript.mdc",
        );
        expect(cursorRule?.scope).toBe("glob-scoped");
        expect(cursorRule?.globs).toEqual(["src/**/*.ts"]);

        // Check diagnostics: unbounded loop, bloated always-on rule, mirror drift
        const findingCodes = new Set(snapshot.findings.map((f) => f.code));
        expect(findingCodes.has("unbounded-loop")).toBe(true);
        expect(findingCodes.has("bloated-always-on-rule")).toBe(true);
        expect(findingCodes.has("duplicate-mirror-drift")).toBe(true);

        // Check semantic cross-links
        expect(snapshot.edges.some((e) => e.kind === "mirrors")).toBe(true);
        expect(snapshot.edges.some((e) => e.kind === "uses-tool")).toBe(true);
        expect(snapshot.edges.some((e) => e.kind === "references")).toBe(true);
        expect(snapshot.edges.some((e) => e.isCycle)).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "masks comments/strings, respects shell heredocs & header-only bounds, reads real package.json scripts, and detects LangGraph ReAct / PydanticAI / DSPy import / MagenticOne / kwarg-0 rejection",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempWorkspace({
          "package.json": `{
            "name": "bun-demo",
            "packageManager": "bun@1.2.0",
            "scripts": {
              "test": "bun test",
              "type-check": "tsc --noEmit",
              "lint": "oxlint ."
            }
          }`,
          "scripts/heredoc-unbounded-ralph.sh": `#!/usr/bin/env bash
while true; do
  if [ "$DIFF_LINES" -gt 100 ]; then
    echo "large diff"
  fi
  cat <<'EOF' | claude -p
Check whether the task is done
done
EOF
  pnpm test
done
`,
          "agents/frameworks_r9.py": `
from langgraph.prebuilt import create_react_agent
from pydantic_ai import Agent as PydanticAgent, UsageLimits
from dspy import ReAct
from agents import Agent, handoff
import autogen_agentchat

react_graph = create_react_agent(model, tools=[search])
pyai_agent = PydanticAgent("openai:gpt-4o")
pyai_agent.run_sync("hi", usage_limits=UsageLimits(request_limit=8))
dspy_loop = ReAct("q -> a", tools=[search], max_iters=5)
bad_team = MagenticOneGroupChat([a, b], termination_condition=MaxMessageTermination(max_messages=0))

billing = Agent(name="Billing")
triage = Agent(name="Triage", handoffs=[handoff(on_handoff=cb, agent=billing)])
billing.handoffs = [handoff(on_handoff=cb, agent=triage)]
`,
          "agents/commented_only.ts": `
// const fake = new StateGraph(S).addNode("a", fn).addEdge(START, "a");
/* while (true) { await client.messages.create({ model: "x", messages: [] }); } */
export const template = \`while (true) { await client.messages.create({}); }\`;
`,
        });

        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        // 1. Real package.json scripts & packageManager parsed
        expect(snapshot.summary.detectedToolchain?.manager).toBe("bun");
        expect(snapshot.summary.detectedToolchain?.typecheckCmd).toBe("bun run type-check");

        // 2. Shell heredoc `done` does NOT truncate loopBody, and body `-gt 100` does NOT mark `while true` bounded
        const hdRalph = snapshot.loops.find(
          (l) => l.filePath === "scripts/heredoc-unbounded-ralph.sh",
        );
        expect(hdRalph).toBeDefined();
        expect(hdRalph?.bounded).toBe(false);
        expect(hdRalph?.hasBackpressure).toBe(true);

        // 3. Comments & template strings produce ZERO phantom nodes or loops
        expect(
          snapshot.nodes.filter((n) => n.filePath === "agents/commented_only.ts"),
        ).toHaveLength(0);

        // 4. LangGraph create_react_agent, PydanticAI UsageLimits, `from dspy import ReAct`,
        //    MagenticOneGroupChat with max_messages=0 (unbounded!), and OpenAI `handoff(on_handoff=cb, agent=billing)`
        expect(
          snapshot.loops.some(
            (l) => l.framework === "LangGraph" && l.filePath === "agents/frameworks_r9.py",
          ),
        ).toBe(true);
        expect(snapshot.loops.some((l) => l.framework === "PydanticAI" && l.bounded === true)).toBe(
          true,
        );
        expect(snapshot.loops.some((l) => l.framework === "DSPy" && l.bounded === true)).toBe(true);
        const autoGenLoop = snapshot.loops.find(
          (l) => l.framework === "AutoGen" && l.filePath === "agents/frameworks_r9.py",
        );
        expect(autoGenLoop).toBeDefined();
        expect(autoGenLoop?.bounded).toBe(false);
        expect(
          snapshot.loops.some(
            (l) => l.framework === "OpenAI Agents SDK" && l.filePath === "agents/frameworks_r9.py",
          ),
        ).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "scans the real Cinderdeck repository cleanly with zero self-false-positives on scanner or templates",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: repoRoot });
        expect(snapshot.filesScanned).toBeGreaterThan(20);
        expect(snapshot.summary.counts.rules).toBeGreaterThanOrEqual(2);
        expect(snapshot.summary.counts.skills).toBeGreaterThanOrEqual(4);
        expect(snapshot.summary.healthScore).toBeGreaterThanOrEqual(0);
        expect(snapshot.summary.healthScore).toBeLessThanOrEqual(100);
        // Zero phantom self-detections from comments/strings inside AgenticGraphScanner.ts or creationTemplates.ts!
        const selfFalsePositives = snapshot.nodes.filter(
          (n) =>
            n.filePath?.endsWith("AgenticGraphScanner.ts") ||
            n.filePath?.endsWith("creationTemplates.ts"),
        );
        expect(selfFalsePositives).toHaveLength(0);
        // Monorepo 1-level child manifest (`agent-runtime/package.json`) detected cleanly with CWD-safe `--dir`
        expect(snapshot.summary.detectedToolchain?.manager).toBe("pnpm");
        expect(snapshot.summary.detectedToolchain?.testCmd).toContain("--dir agent-runtime");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "ignores commented-out graph edges, rejects unused MAX_ITERATIONS above while-true, detects camelCase TS bounds, and discovers Codex/Gemini MCP configs",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempWorkspace({
          "agents/commented_edge_langgraph.py": `
from langgraph.graph import StateGraph, END
workflow = StateGraph(dict)
workflow.add_node("generator", gen)
workflow.add_node("evaluator", ev)
workflow.add_edge("generator", "evaluator")
# workflow.add_edge("evaluator", "generator")
workflow.add_edge("evaluator", END)
app = workflow.compile()
`,
          "scripts/unused_cap_ralph.sh": `#!/usr/bin/env bash
MAX_ITERATIONS=5
while true; do
  cat PROMPT.md | claude --print
done
`,
          "agents/camel_case_bounded.ts": `
import Anthropic from "@anthropic-ai/sdk";
export async function runLoop(client: Anthropic) {
  let iterationCount = 0;
  while (true) {
    iterationCount += 1;
    await client.messages.create({ model: "claude", max_tokens: 100, messages: [] });
    if (iterationCount >= 5) break;
  }
}
`,
          "agents/unused_prewindow_unbounded.ts": `
import Anthropic from "@anthropic-ai/sdk";
export async function runInfinite(client: Anthropic) {
  const maxIterations = 5;
  while (true) {
    await client.messages.create({ model: "claude", max_tokens: 100, messages: [] });
  }
}
`,
          "agents/ts_fanout.ts": `
export async function runParallelFanout<T, R>(slices: T[], worker: (s: T) => Promise<R>, maxConcurrency = 4) {
  let cursor = 0;
  async function runWorker() { while (cursor < slices.length) { await worker(slices[cursor++]!); } }
  await Promise.all(Array.from({ length: maxConcurrency }, () => runWorker()));
}
`,
          ".codex/config.toml": `[mcp_servers.docs]\ncommand = "npx"\nargs = ["-y", "docs-mcp"]\n[mcp_servers.docs.env]\nAPI_KEY = "secret"\n`,
          ".gemini/settings.json": `{"mcpServers": {"remote-kb": {"serverUrl": "https://kb.example/mcp"}}}`,
          "scripts/build_with_heredoc.sh": `#!/usr/bin/env bash
# StateGraph(dict) add_node("fake", fn)
for f in *.txt; do
  echo "updating progress.md for claude"
done
`,
          "scripts/heredoc_apostrophe_ralph.sh": `#!/usr/bin/env bash
for i in 1 2 3; do
  cat <<'EOF' | claude --print
Don't skip verification!
EOF
  # pytest -q
done
`,
          "agents/prose_only_loop.ts": `
import Anthropic from "@anthropic-ai/sdk";
export async function selfCritique(client: Anthropic) {
  for (let i = 0; i < 3; i++) {
    await client.messages.create({
      model: "claude",
      max_tokens: 100,
      system: "Grade with a strict rubric and check if pytest or eslint would pass; no human-in-the-loop required.",
      messages: [],
    });
  }
}
`,
          "agents/jsx_apostrophe.tsx": `
import Anthropic from "@anthropic-ai/sdk";
export function Widget({ count }: { count: number }) {
  return <p>Don't retry {count} / 2 times</p>;
}
export async function realLoop(client: Anthropic) {
  for (let i = 0; i < 4; i++) {
    await client.messages.create({ model: "claude", max_tokens: 64, messages: [] });
  }
}
`,
        });

        const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });

        // 1. Commented-out LangGraph edge must NOT create a phantom cycle!
        expect(
          snapshot.loops.filter((l) => l.filePath === "agents/commented_edge_langgraph.py"),
        ).toHaveLength(0);

        // 2. Unused MAX_ITERATIONS=5 above `while true` must remain UNBOUNDED!
        const unusedCapRalph = snapshot.loops.find(
          (l) => l.filePath === "scripts/unused_cap_ralph.sh",
        );
        expect(unusedCapRalph).toBeDefined();
        expect(unusedCapRalph?.bounded).toBe(false);

        // 3. CamelCase `iterationCount >= 5` inside TS while(true) is BOUNDED,
        //    while unused `const maxIterations = 5` above while(true) is UNBOUNDED!
        const camelLoop = snapshot.loops.find((l) => l.filePath === "agents/camel_case_bounded.ts");
        expect(camelLoop?.bounded).toBe(true);
        const unusedPreLoop = snapshot.loops.find(
          (l) => l.filePath === "agents/unused_prewindow_unbounded.ts",
        );
        expect(unusedPreLoop?.bounded).toBe(false);

        // 4. Exported TS parallel fan-out orchestrator is detected as a graph node!
        expect(
          snapshot.nodes.some((n) => n.kind === "graph" && n.filePath === "agents/ts_fanout.ts"),
        ).toBe(true);

        // 5. Codex TOML (ignoring `[mcp_servers.docs.env]` subtable!) & Gemini JSON MCP servers discovered cleanly
        expect(snapshot.nodes.some((n) => n.kind === "mcp" && n.label === "docs")).toBe(true);
        expect(snapshot.nodes.some((n) => n.kind === "mcp" && n.label === "docs.env")).toBe(false);
        expect(snapshot.nodes.some((n) => n.kind === "mcp" && n.label === "remote-kb")).toBe(true);

        // 6. Shell script with `StateGraph` comment & `echo "updating progress.md for claude"` produces ZERO phantom nodes/loops
        expect(
          snapshot.nodes.filter((n) => n.filePath === "scripts/build_with_heredoc.sh"),
        ).toHaveLength(0);

        // 7. Shell heredoc apostrophe (`Don't`) must NOT disable `# pytest -q` comment stripping!
        const hdAposLoop = snapshot.loops.find(
          (l) => l.filePath === "scripts/heredoc_apostrophe_ralph.sh",
        );
        expect(hdAposLoop?.bounded).toBe(true);
        expect(hdAposLoop?.hasBackpressure).toBe(false);

        // 8. LLM prompt prose mentioning pytest/eslint/rubric/human-in-the-loop must NOT trigger backpressure or HITL!
        const proseLoop = snapshot.loops.find((l) => l.filePath === "agents/prose_only_loop.ts");
        expect(proseLoop?.bounded).toBe(true);
        expect(proseLoop?.hasBackpressure).toBe(false);
        expect(proseLoop?.hasHitlGate).toBe(false);

        // 9. JSX apostrophe (`Don't`) and `{count} / 2` in `.tsx` must NOT corrupt subsequent loop scanning!
        const jsxLoop = snapshot.loops.find((l) => l.filePath === "agents/jsx_apostrophe.tsx");
        expect(jsxLoop?.bounded).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("only loads IDE-discovered skill directories and ignores all git worktrees", () =>
    Effect.gen(function* () {
      const root = yield* makeTempWorkspace({
        // IDE-discovered skills (must be loaded)
        ".agents/skills/ide-agents/SKILL.md":
          "---\nname: ide-agents\ndescription: Standard skill\n---\n# Agents\n",
        ".claude/skills/ide-claude/SKILL.md":
          "---\nname: ide-claude\ndescription: Claude skill\n---\n# Claude\n",
        ".cursor/skills/ide-cursor/SKILL.md":
          "---\nname: ide-cursor\ndescription: Cursor skill\n---\n# Cursor\n",
        ".github/skills/ide-copilot/SKILL.md":
          "---\nname: ide-copilot\ndescription: Copilot skill\n---\n# Copilot\n",
        ".windsurf/skills/ide-windsurf/SKILL.md":
          "---\nname: ide-windsurf\ndescription: Windsurf skill\n---\n# Windsurf\n",
        // Non-IDE app/orchestrator skills & templates (must NOT be loaded)
        "skills/orch-runtime/SKILL.md":
          "---\nname: orch-runtime\ndescription: App orchestrator skill\n---\n# Orch\n",
        "apps/ai-orch/skills/triage/SKILL.md":
          "---\nname: orch-triage\ndescription: Internal runtime skill\n---\n# Triage\n",
        "agents/skills/internal/SKILL.md":
          "---\nname: internal-agent-skill\ndescription: Non-dot agents dir\n---\n# Internal\n",
        "templates/.claude/skills/starter/SKILL.md":
          "---\nname: template-skill\ndescription: Template fixture\n---\n# Template\n",
        "__fixtures__/.agents/skills/mock/SKILL.md":
          "---\nname: fixture-skill\ndescription: Fixture skill\n---\n# Mock\n",
        // Worktrees (named AND arbitrary folder with a `.git` worktree pointer file — must be completely ignored)
        ".worktrees/wt-a/.claude/skills/from-dot-worktrees/SKILL.md":
          "---\nname: from-dot-worktrees\n---\n# WT\n",
        "worktrees/wt-b/.agents/skills/from-worktrees/SKILL.md":
          "---\nname: from-worktrees\n---\n# WT\n",
        ".claude/worktrees/wt-c/.claude/skills/from-claude-wt/SKILL.md":
          "---\nname: from-claude-wt\n---\n# WT\n",
        ".cinderdeck/worktrees/wt-d/AGENTS.md": "# Worktree rules\n",
        "lanes/feature-branch/.git": "gitdir: /tmp/repo/.git/worktrees/feature-branch\n",
        "lanes/feature-branch/.claude/skills/from-git-pointer-wt/SKILL.md":
          "---\nname: from-git-pointer-wt\n---\n# WT\n",
        "lanes/feature-branch/AGENTS.md": "# Should never be scanned from a linked worktree\n",
      });

      const snapshot = yield* scanWorkspaceAgenticGraph({ cwd: root });
      const skillLabels = snapshot.nodes
        .filter((n) => n.kind === "skill")
        .map((n) => n.label)
        .toSorted();

      expect(skillLabels).toEqual([
        "ide-agents",
        "ide-claude",
        "ide-copilot",
        "ide-cursor",
        "ide-windsurf",
      ]);
      expect(
        snapshot.nodes.some(
          (n) =>
            n.filePath?.includes("worktree") || n.filePath?.startsWith("lanes/feature-branch/"),
        ),
      ).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
