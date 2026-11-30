import type {
  AgenticGraphSnapshot,
  AgenticNodeKind,
} from "@cinderdeck/contracts/deckhand/agenticGraph";

export type CreationGroup = "graphs-loops" | "skills-rules" | "harness";
export type CreationRuntime = "typescript" | "python" | "bash" | "markdown" | "json";
export type BackpressureCheck = "tests" | "typecheck" | "lint" | "structured-evaluator";

export interface CompanionFile {
  readonly path: string;
  readonly language: string;
  readonly content: string;
}

export interface CreationBlueprint {
  readonly id: string;
  readonly title: string;
  readonly shortLabel: string;
  readonly badge: string;
  readonly group: CreationGroup;
  readonly kind: AgenticNodeKind;
  readonly summary: string;
  readonly defaultName: string;
  readonly runtimes: readonly CreationRuntime[];
  readonly defaultRuntime: CreationRuntime;
  readonly supportsMaxIterations: boolean;
  readonly supportsConcurrency: boolean;
  readonly supportsBackpressure: boolean;
  readonly backpressureOptions?: readonly BackpressureCheck[];
  readonly supportsHitlGate: boolean;
  readonly maxControlLabel?: string;
  readonly suggestedPath: (slug: string, runtime: CreationRuntime) => string;
  readonly buildStarterScaffold: (
    config: CreationConfig,
    snapshot?: AgenticGraphSnapshot | null,
  ) => string;
  readonly companionFiles?: (
    config: CreationConfig,
    snapshot?: AgenticGraphSnapshot | null,
  ) => readonly CompanionFile[];
  readonly engineeringChecklist: readonly string[];
}

export interface CreationConfig {
  readonly blueprint: CreationBlueprint;
  readonly name: string;
  readonly targetPath: string;
  readonly runtime: CreationRuntime;
  readonly goal: string;
  readonly maxIterations: number;
  readonly backpressure: readonly BackpressureCheck[];
  readonly includeHitlGate: boolean;
}

export function normalizeSlug(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

function toSnakeCase(slug: string): string {
  const base = slug.replace(/-/g, "_");
  return /^[0-9]/.test(base) ? `run_${base}` : base;
}

/** Converts a slug to a guaranteed-valid JS/TS camelCase identifier (prefixes `run` if leading digit). */
export function toSafeJsIdentifier(slug: string, fallback = "runLoop"): string {
  const camel = slug.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
  const cleaned = camel.replace(/[^a-zA-Z0-9_$]/g, "");
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned)
    ? `run${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}`
    : cleaned;
}

/** Sanitizes user text for safe inclusion inside a JSDoc block comment (prevents premature closing). */
export function sanitizeJsDocText(text: string): string {
  return text.replace(/\*\//g, "* /").replace(/\r?\n/g, "\n * ");
}

/** Sanitizes user text for safe inclusion inside Bash `#` comment lines (prevents raw command execution). */
export function sanitizeBashComments(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => `# ${line.trimEnd()}`)
    .join("\n");
}

/** Sanitizes user text for safe inclusion inside Python triple-quoted docstrings (escapes `"""`, trailing `"` and `\`). */
export function sanitizePythonDocstring(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/"""/g, '\\"\\"\\"')
    .replace(/"+$/g, (quotes) => quotes.replace(/"/g, '\\"'));
}

/** Lowercases initial word only if it is not an acronym (e.g. "API" stays "API", "Audit" -> "audit"). */
function formatGoalPhrase(goal: string): string {
  const trimmed = goal.trim();
  if (trimmed.length >= 2 && /[A-Z]/.test(trimmed[0]!) && /[a-z]/.test(trimmed[1]!)) {
    return `${trimmed[0]!.toLowerCase()}${trimmed.slice(1)}`;
  }
  return trimmed;
}

/** Computes a markdown fence longer than any consecutive backtick run in `text`. */
export function computeSafeMarkdownFence(text: string, minLength = 3): string {
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  return "`".repeat(Math.max(minLength, maxRun + 1));
}

/** Format arbitrary (potentially multi-line) user text as a safe YAML literal block value. */
export function formatYamlIndentedBlock(text: string, indent = "  "): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => `${indent}${line.trimEnd()}`)
    .join("\n");
}

/** Escape a single-line YAML scalar safely using double quotes. */
export function formatYamlSingleLine(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  const escaped = collapsed.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/** Checks if `targetPath` already exists in the scanned workspace (including hook config tags). */
export function targetPathExistsInSnapshot(
  snapshot: AgenticGraphSnapshot | null | undefined,
  targetPath: string,
): boolean {
  if (!snapshot) return false;
  const norm = targetPath
    .trim()
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
  if (!norm) return false;
  return snapshot.nodes.some((n) => {
    const nodePath = n.filePath?.replace(/^\.\/+/, "").replace(/^\/+/, "");
    return nodePath === norm || n.tags.includes(`config:${norm}`);
  });
}

interface RepoCommandHints {
  readonly testCmd: string;
  readonly typecheckCmd: string;
  readonly lintCmd: string;
}

function detectRepoCommands(
  snapshot: AgenticGraphSnapshot | null | undefined,
  runtime: CreationRuntime,
): RepoCommandHints {
  const detected = snapshot?.summary.detectedToolchain;
  // Explicit Python runtime prefers detected Python monorepo toolchain (preserving CWD-safe commands)
  if (runtime === "python") {
    if (detected && detected.manager === "python") {
      return {
        testCmd: detected.testCmd,
        typecheckCmd: detected.typecheckCmd,
        lintCmd: detected.lintCmd,
      };
    }
    return {
      testCmd: "pytest -q",
      typecheckCmd: "mypy .",
      lintCmd: "ruff check .",
    };
  }
  // Explicit TypeScript runtime adapts to the detected JS package manager (pnpm/bun/yarn/npm)
  if (runtime === "typescript") {
    if (
      detected &&
      (detected.manager === "pnpm" ||
        detected.manager === "bun" ||
        detected.manager === "yarn" ||
        detected.manager === "npm")
    ) {
      return {
        testCmd: detected.testCmd,
        typecheckCmd: detected.typecheckCmd,
        lintCmd: detected.lintCmd,
      };
    }
    return {
      testCmd: "pnpm test",
      typecheckCmd: "pnpm run typecheck",
      lintCmd: "pnpm run lint",
    };
  }
  // Runtime-agnostic blueprints (Bash, Markdown, JSON) use the scanner's real manifest-detected toolchain
  if (detected) {
    return {
      testCmd: detected.testCmd,
      typecheckCmd: detected.typecheckCmd,
      lintCmd: detected.lintCmd,
    };
  }
  const hasPythonFiles = Boolean(
    snapshot?.nodes.some(
      (n) =>
        n.filePath?.endsWith(".py") ||
        n.framework === "Pydantic Graph" ||
        n.framework === "CrewAI" ||
        n.framework === "DSPy",
    ),
  );
  const hasTsFiles = Boolean(
    snapshot?.nodes.some(
      (n) =>
        n.filePath?.endsWith(".ts") ||
        n.filePath?.endsWith(".tsx") ||
        n.framework === "Mastra" ||
        n.framework === "Vercel AI SDK",
    ),
  );
  if (hasPythonFiles && !hasTsFiles) {
    return {
      testCmd: "pytest -q",
      typecheckCmd: "mypy .",
      lintCmd: "ruff check .",
    };
  }
  return {
    testCmd: "npm test",
    typecheckCmd: "npm run typecheck",
    lintCmd: "npm run lint",
  };
}

function buildShellVerifyCommand(
  backpressure: readonly BackpressureCheck[],
  hints: RepoCommandHints,
): string | null {
  const raw: string[] = [];
  if (backpressure.includes("typecheck") && hints.typecheckCmd) raw.push(hints.typecheckCmd);
  if (backpressure.includes("lint") && hints.lintCmd) raw.push(hints.lintCmd);
  if (backpressure.includes("tests") && hints.testCmd) raw.push(hints.testCmd);
  const unique = [...new Set(raw.map((c) => c.trim()).filter(Boolean))];
  return unique.length > 0 ? unique.join(" && ") : null;
}

export const CREATION_BLUEPRINTS: readonly CreationBlueprint[] = [
  {
    id: "evaluator-optimizer-loop",
    title: "Evaluator-Optimizer Loop",
    shortLabel: "Eval-Opt Loop",
    badge: "Cyclic Pattern",
    group: "graphs-loops",
    kind: "loop",
    summary:
      "Anthropic-style Generator ↔ Structured Evaluator cyclic graph with hard iteration ceiling, external ground-truth backpressure, SHA-256 stagnation detection, and optional HITL breakpoint.",
    defaultName: "code-refinement-loop",
    runtimes: ["typescript", "python"],
    defaultRuntime: "typescript",
    supportsMaxIterations: true,
    supportsConcurrency: false,
    supportsBackpressure: true,
    backpressureOptions: ["tests", "typecheck", "lint", "structured-evaluator"],
    supportsHitlGate: true,
    maxControlLabel: "Max Iterations",
    suggestedPath: (slug, runtime) =>
      runtime === "python" ? `agents/${toSnakeCase(slug)}.py` : `agents/${slug}.ts`,
    buildStarterScaffold: (cfg, snapshot) => {
      const slug = normalizeSlug(cfg.name, cfg.blueprint.defaultName);
      const goal = cfg.goal.trim() || "Iteratively generate and verify high-rigor outputs.";
      const useStructuredEvaluator = cfg.backpressure.includes("structured-evaluator");
      const checks = cfg.backpressure.length > 0 ? cfg.backpressure.join(", ") : "none";
      const hints = detectRepoCommands(snapshot, cfg.runtime);
      const shellVerifyCmd = buildShellVerifyCommand(cfg.backpressure, hints);

      if (cfg.runtime === "python") {
        const safeName = sanitizePythonDocstring(cfg.name);
        const safeGoal = sanitizePythonDocstring(goal);
        const hitlImports = cfg.includeHitlGate
          ? "from langgraph.checkpoint.memory import MemorySaver\n"
          : "";
        const subprocessImport = shellVerifyCmd ? "import subprocess\n" : "";
        const backpressureConst = shellVerifyCmd
          ? `BACKPRESSURE_CMD = ${JSON.stringify(shellVerifyCmd)}\n`
          : "";
        const backpressureBlock = shellVerifyCmd
          ? `    # 1. Deterministic external backpressure (${checks})
    try:
        proc = subprocess.run(BACKPRESSURE_CMD, shell=True, capture_output=True, text=True, timeout=60)
    except subprocess.TimeoutExpired:
        return {
            "is_approved": False,
            "defects": ["Backpressure command timed out after 60s"],
            "feedback": "Verification timed out; optimize or narrow the failing check before retrying.",
        }
    if proc.returncode != 0:
        return {
            "is_approved": False,
            "defects": [f"Backpressure failed (exit {proc.returncode})"],
            "feedback": (proc.stderr or proc.stdout)[-1200:],
        }
`
          : "";
        const applyNodeBlock = cfg.includeHitlGate
          ? `
def apply_result_node(state: LoopState) -> dict:
    # Human approval breakpoint pauses right before applying the verified artifact
    return state
`
          : "";
        const applyWiring = cfg.includeHitlGate
          ? `workflow.add_node("apply_result", apply_result_node)\n`
          : "";
        const applyEndEdge = cfg.includeHitlGate ? `workflow.add_edge("apply_result", END)\n` : "";
        const compileArgs = cfg.includeHitlGate
          ? 'checkpointer=MemorySaver(), interrupt_before=["apply_result"]'
          : "";
        const invokeConfig = cfg.includeHitlGate
          ? '{"recursion_limit": MAX_ITERATIONS * 3 + 2, "configurable": {"thread_id": "eval-opt-1"}}'
          : '{"recursion_limit": MAX_ITERATIONS * 3 + 2}';
        const routerReturnType = cfg.includeHitlGate
          ? 'Literal["refine", "approved", "escalate"]'
          : 'Literal["refine", "done"]';
        const routerBody = cfg.includeHitlGate
          ? `    if state.get("is_approved"):
        return "approved"
    if state.get("stagnated") or state.get("iteration_count", 0) >= MAX_ITERATIONS:
        return "escalate"
    return "refine"`
          : `    if (
        state.get("is_approved")
        or state.get("stagnated")
        or state.get("iteration_count", 0) >= MAX_ITERATIONS
    ):
        return "done"
    return "refine"`;
        const conditionalMap = cfg.includeHitlGate
          ? '{"refine": "generator", "approved": "apply_result", "escalate": END}'
          : '{"refine": "generator", "done": END}';

        return `"""${safeName}: Evaluator-Optimizer Cyclic Graph (LangGraph)
Goal: ${safeGoal}
Guardrails: max_iterations=${cfg.maxIterations}, backpressure=[${checks}], hitl=${cfg.includeHitlGate}
"""
import hashlib
${subprocessImport}from typing import Literal, TypedDict
${hitlImports}from langgraph.graph import END, START, StateGraph
from pydantic import BaseModel, Field


class EvaluationResult(BaseModel):
    is_approved: bool = Field(description="True only when all rubric & external checks pass.")
    score: float = Field(ge=0.0, le=1.0)
    defects: list[str] = Field(default_factory=list)
    feedback: str


class LoopState(TypedDict):
    task: str
    artifact: str
    feedback: str
    defects: list[str]
    iteration_count: int
    last_hash: str
    stagnated: bool
    is_approved: bool


MAX_ITERATIONS = ${cfg.maxIterations}
${backpressureConst}

def generator_node(state: LoopState) -> dict:
    # TODO: Invoke generator model with task + targeted defect delta (state["feedback"])
    candidate = state.get("artifact", "")
    digest = hashlib.sha256(candidate.encode("utf-8")).hexdigest()[:16]
    stagnated = bool(state.get("last_hash")) and digest == state.get("last_hash")
    return {
        "artifact": candidate,
        "last_hash": digest,
        "stagnated": stagnated,
        "iteration_count": state.get("iteration_count", 0) + 1,
    }


def evaluator_node(state: LoopState) -> dict:
${backpressureBlock}${
          useStructuredEvaluator
            ? `    # TODO: Call a separate structured evaluator model returning EvaluationResult.
    # Fails closed (is_approved=False) until wired so unverified artifacts are never auto-approved.
    result = EvaluationResult(
        is_approved=False,
        score=0.0,
        defects=["Evaluator model not yet wired in evaluator_node."],
        feedback="Replace placeholder with structured evaluator LLM call before production use.",
    )
    return {
        "is_approved": result.is_approved,
        "feedback": result.feedback,
        "defects": result.defects,
    }`
            : shellVerifyCmd
              ? `    # Deterministic backpressure passed; approve artifact (structured LLM rubric disabled).
    return {
        "is_approved": True,
        "feedback": "All deterministic backpressure checks passed.",
        "defects": [],
    }`
              : `    # Fails closed until a custom acceptance check is wired in evaluator_node.
    return {
        "is_approved": False,
        "feedback": "Wire deterministic verification or acceptance predicate before approving.",
        "defects": ["Acceptance verification not yet wired in evaluator_node."],
    }`
        }
${applyNodeBlock}

def route_after_eval(state: LoopState) -> ${routerReturnType}:
${routerBody}


workflow = StateGraph(LoopState)
workflow.add_node("generator", generator_node)
workflow.add_node("evaluator", evaluator_node)
${applyWiring}workflow.add_edge(START, "generator")
workflow.add_edge("generator", "evaluator")
workflow.add_conditional_edges(
    "evaluator",
    route_after_eval,
    ${conditionalMap},
)
${applyEndEdge}app = workflow.compile(${compileArgs})

# Invoke with explicit recursion_limit ceiling:
# result = app.invoke({"task": "...", "artifact": "", "feedback": "", "defects": [], "iteration_count": 0, "last_hash": "", "stagnated": False, "is_approved": False}, config=${invokeConfig})
`;
      }
      const fnName = toSafeJsIdentifier(slug, "runRefinementLoop");
      const execImportLine = shellVerifyCmd
        ? `import { exec } from "node:child_process";\nimport { promisify } from "node:util";\n`
        : "";
      const defaultVerifyLine = shellVerifyCmd
        ? `const execAsync = promisify(exec);\nexport const DEFAULT_BACKPRESSURE_CMD = ${JSON.stringify(shellVerifyCmd)};\n`
        : "";
      const defaultBackpressureFallback = shellVerifyCmd
        ? `    const check = deps.runBackpressure
      ? await deps.runBackpressure(artifact)
      : await (async () => {
          try {
            await execAsync(DEFAULT_BACKPRESSURE_CMD, { encoding: "utf8", timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
            return { passed: true, summary: "" };
          } catch (error) {
            const err = error as { stdout?: string; stderr?: string; message?: string };
            return {
              passed: false,
              summary: (err.stderr || err.stdout || err.message || "Backpressure failed").slice(-1200),
            };
          }
        })();
    if (!check.passed) {
      feedback = \`External backpressure failed (${checks}): \${check.summary}\`;
      continue;
    }`
        : `    if (deps.runBackpressure) {
      const check = await deps.runBackpressure(artifact);
      if (!check.passed) {
        feedback = \`External backpressure failed (${checks}): \${check.summary}\`;
        continue;
      }
    }`;
      const hitlDepField = cfg.includeHitlGate
        ? `  readonly requestApproval: (input: {
    readonly artifact: string;
    readonly iteration: number;
    readonly evaluation: EvaluationResult;
  }) => Promise<boolean>;\n`
        : "";
      const hitlOptionField = cfg.includeHitlGate ? `  readonly requireApproval?: boolean;\n` : "";
      const hitlConstLine = cfg.includeHitlGate
        ? `  const requireApproval = options.requireApproval ?? true;\n`
        : "";
      const hitlCheckBlock = cfg.includeHitlGate
        ? `      if (requireApproval) {
        if (typeof deps.requestApproval !== "function") {
          throw new Error("HITL gate is enabled: deps.requestApproval handler is required.");
        }
        const humanApproved = await deps.requestApproval({ artifact, iteration, evaluation });
        if (!humanApproved) {
          return { status: "rejected_by_human" as const, artifact, iteration, evaluation };
        }
      }\n`
        : "";
      return `/**
 * ${sanitizeJsDocText(cfg.name)}: Evaluator-Optimizer Cyclic Loop
 * Goal: ${sanitizeJsDocText(goal)}
 * Guardrails: maxIterations=${cfg.maxIterations}, backpressure=[${checks}], hitl=${cfg.includeHitlGate}
 */
${execImportLine}import { createHash } from "node:crypto";

${defaultVerifyLine}export interface EvaluationResult {
  readonly approved: boolean;
  readonly score: number;
  readonly defects: readonly string[];
  readonly feedback: string;
}

export interface BackpressureResult {
  readonly passed: boolean;
  readonly summary: string;
}

export interface LoopDependencies {
  readonly generate: (input: {
    readonly task: string;
    readonly feedback: string;
    readonly iteration: number;
  }) => Promise<string>;
  readonly evaluate: (input: {
    readonly task: string;
    readonly artifact: string;
  }) => Promise<EvaluationResult>;
  readonly runBackpressure?: (artifact: string) => Promise<BackpressureResult>;
${hitlDepField}}

export interface LoopOptions {
  readonly maxIterations?: number;
${hitlOptionField}}

export async function ${fnName}(
  task: string,
  deps: LoopDependencies,
  options: LoopOptions = {},
) {
  const maxIterations = options.maxIterations ?? ${cfg.maxIterations};
${hitlConstLine}  let artifact = "";
  let feedback = "";
  let previousHash = "";

  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    // 1. Generator step (receives only targeted feedback delta to prevent context rot)
    artifact = await deps.generate({ task, feedback, iteration });

    // 2. SHA-256 stagnation circuit breaker (halts immediately if candidate did not change)
    const artifactHash = createHash("sha256").update(artifact).digest("hex").slice(0, 16);
    if (previousHash && artifactHash === previousHash) {
      return { status: "stagnated" as const, artifact, iteration };
    }
    previousHash = artifactHash;

    // 3. Deterministic external backpressure (${checks}) before grading
${defaultBackpressureFallback}

${
  useStructuredEvaluator
    ? `    // 4. Separate structured evaluator
    const evaluation = await deps.evaluate({ task, artifact });
    if (evaluation.approved) {
${hitlCheckBlock}      return { status: "approved" as const, artifact, iteration, evaluation };
    }

    feedback = evaluation.feedback;`
    : shellVerifyCmd
      ? `    // 4. Deterministic backpressure passed (structured LLM evaluator disabled)
${hitlCheckBlock}    return { status: "approved" as const, artifact, iteration };`
      : `    // 4. Custom acceptance predicate (enable tests/typecheck/structured-evaluator for stronger backpressure)
    const evaluation = await deps.evaluate({ task, artifact });
    if (evaluation.approved) {
${hitlCheckBlock}      return { status: "approved" as const, artifact, iteration, evaluation };
    }
    feedback = evaluation.feedback;`
}
  }

  return { status: "max_iterations_reached" as const, artifact, iteration: maxIterations };
}
`;
    },
    engineeringChecklist: [
      "Keep Generator and Evaluator prompts strictly separated to prevent self-grading bias.",
      "Run deterministic external backpressure (compiler/tests/lint) before accepting LLM approval.",
      "Use typed structured output for Evaluator routing decisions; never parse free-form prose.",
      "Enforce both a hard iteration ceiling and a SHA-256 stagnation circuit breaker.",
    ],
  },
  {
    id: "ralph-disk-loop",
    title: "Ralph Disk-Backed Context-Reset Loop",
    shortLabel: "Ralph Loop",
    badge: "Zero Context Rot",
    group: "graphs-loops",
    kind: "loop",
    summary:
      "Fresh-context autonomous loop where all state lives on disk (tasks + progress.md + last-failure.log + Git), with hard backpressure, max passes, and completion promise verification.",
    defaultName: "ralph-delivery-loop",
    runtimes: ["bash", "typescript"],
    defaultRuntime: "bash",
    supportsMaxIterations: true,
    supportsConcurrency: false,
    supportsBackpressure: true,
    backpressureOptions: ["tests", "typecheck", "lint"],
    supportsHitlGate: false,
    maxControlLabel: "Max Passes",
    suggestedPath: (slug, runtime) =>
      runtime === "bash" ? `scripts/${slug}.sh` : `scripts/${slug}.ts`,
    buildStarterScaffold: (cfg, snapshot) => {
      const goal = cfg.goal.trim() || "Deliver backlog items one atomic verified commit per pass.";
      const hints = detectRepoCommands(snapshot, cfg.runtime);
      const effectiveVerifyCmd =
        buildShellVerifyCommand(cfg.backpressure, hints) ??
        (hints.testCmd || hints.typecheckCmd || "npm test");

      if (cfg.runtime === "bash") {
        return `#!/usr/bin/env bash
${sanitizeBashComments(`${cfg.name}: Disk-Backed Ralph Loop (Fresh Context Per Pass)`)}
${sanitizeBashComments(`Goal: ${goal}`)}
set -euo pipefail

MAX_ITERATIONS=\${MAX_ITERATIONS:-${cfg.maxIterations}}
# Override AGENT_CMD for your CLI/permission profile (e.g. 'claude -p --permission-mode acceptEdits' or 'codex exec')
AGENT_CMD="\${AGENT_CMD:-claude --print --permission-mode acceptEdits}"
PROMISE_TOKEN="<promise>COMPLETE</promise>"
PROMPT_FILE="\${PROMPT_FILE:-.agents/PROMPT.md}"
LOG_FILE="\${LOG_FILE:-.agents/ralph-progress.log}"
FAILURE_FILE="\${FAILURE_FILE:-.agents/last-failure.log}"

if [[ ! -f "$PROMPT_FILE" ]]; then
  echo "Missing prompt file: $PROMPT_FILE" >&2
  exit 1
fi

mkdir -p "$(dirname "$LOG_FILE")" "$(dirname "$FAILURE_FILE")"
: > "$FAILURE_FILE"
PASS_OUT_FILE="$(mktemp)"
trap 'rm -f "$PASS_OUT_FILE"' EXIT

for iteration in $(seq 1 "$MAX_ITERATIONS"); do
  echo "=== [Ralph Pass $iteration/$MAX_ITERATIONS] ===" | tee -a "$LOG_FILE"

  # Feed prompt + prior backpressure failure (if any) into a fresh agent context.
  PASS_INPUT="$(cat "$PROMPT_FILE")"
  if [[ -s "$FAILURE_FILE" ]]; then
    PASS_INPUT+=$'\\n\\n## Prior Pass Failure Output (Fix First)\\n'
    PASS_INPUT+="$(tail -n 120 "$FAILURE_FILE")"
  fi

  # Stream output live to log while capturing full pass output; fail fast if CLI binary is missing (127)
  set +e
  printf '%s' "$PASS_INPUT" | bash -c "$AGENT_CMD" 2>&1 | tee "$PASS_OUT_FILE" | tee -a "$LOG_FILE"
  AGENT_STATUS=\${PIPESTATUS[1]}
  set -e
  if [[ "$AGENT_STATUS" -eq 127 ]]; then
    echo "Fatal: AGENT_CMD binary not found (exit 127): $AGENT_CMD" >&2
    exit 127
  elif [[ "$AGENT_STATUS" -ne 0 ]]; then
    echo "Agent CLI exited with status $AGENT_STATUS on pass $iteration; capturing output for next pass." | tee -a "$LOG_FILE"
    tail -n 120 "$PASS_OUT_FILE" > "$FAILURE_FILE"
    continue
  fi

  # External backpressure gate (capture failures on disk for the next fresh pass)
  if ! ( ${effectiveVerifyCmd} ) > "$FAILURE_FILE" 2>&1; then
    echo "Backpressure failed on pass $iteration; saved error tail to $FAILURE_FILE." | tee -a "$LOG_FILE"
    continue
  fi
  : > "$FAILURE_FILE"

  if grep -Fq "$PROMISE_TOKEN" "$PASS_OUT_FILE"; then
    echo "Completion promise verified with green backpressure on pass $iteration." | tee -a "$LOG_FILE"
    exit 0
  fi
done

echo "Reached MAX_ITERATIONS=$MAX_ITERATIONS without verified completion." >&2
exit 1
`;
      }
      return `/**
 * ${sanitizeJsDocText(cfg.name)}: Disk-Backed Ralph Loop Orchestrator
 * Goal: ${sanitizeJsDocText(goal)}
 * Guardrails: maxIterations=${cfg.maxIterations}, backpressure="${sanitizeJsDocText(effectiveVerifyCmd)}"
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MAX_ITERATIONS = ${cfg.maxIterations};
const PROMISE_TOKEN = "<promise>COMPLETE</promise>";
const PROMPT_FILE = path.resolve(".agents/PROMPT.md");
const FAILURE_FILE = path.resolve(".agents/last-failure.log");

export async function runRalphLoop(
  runFreshAgentPass: (ctx: {
    readonly iteration: number;
    readonly prompt: string;
    readonly lastFailure: string;
  }) => Promise<string>,
) {
  if (!fs.existsSync(PROMPT_FILE)) {
    throw new Error(\`Missing prompt file: \${PROMPT_FILE}\`);
  }
  fs.mkdirSync(path.dirname(FAILURE_FILE), { recursive: true });
  fs.writeFileSync(FAILURE_FILE, "", "utf8");
  for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration += 1) {
    const prompt = fs.readFileSync(PROMPT_FILE, "utf8");
    const lastFailure = fs.existsSync(FAILURE_FILE)
      ? fs.readFileSync(FAILURE_FILE, "utf8").slice(-2000)
      : "";
    const output = await runFreshAgentPass({ iteration, prompt, lastFailure });
    try {
      execSync(${JSON.stringify(effectiveVerifyCmd)}, { encoding: "utf8", stdio: "pipe", timeout: 60_000 });
      fs.writeFileSync(FAILURE_FILE, "", "utf8");
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string };
      const detail = (err.stderr || err.stdout || err.message || "Backpressure failed").slice(-2000);
      fs.writeFileSync(FAILURE_FILE, detail, "utf8");
      continue;
    }
    if (output.includes(PROMISE_TOKEN)) {
      return { status: "complete" as const, iteration };
    }
  }
  const lastFailure = fs.existsSync(FAILURE_FILE) ? fs.readFileSync(FAILURE_FILE, "utf8") : "";
  return { status: "max_iterations_reached" as const, iteration: MAX_ITERATIONS, lastFailure };
}
`;
    },
    companionFiles: (config, snapshot) => {
      const hints = detectRepoCommands(snapshot, config.runtime);
      const effectiveVerifyCmd =
        buildShellVerifyCommand(config.backpressure, hints) ??
        (hints.testCmd || hints.typecheckCmd || "npm test");
      const goal =
        config.goal.trim() || "Complete the next open atomic task cleanly and pass all checks.";
      return [
        {
          path: ".agents/PROMPT.md",
          language: "markdown",
          content: `# ${config.name}: Fresh-Context Task Prompt

## Objective
${goal}

## Atomic Pass Contract
1. Inspect \`.agents/last-failure.log\` (if non-empty) and fix the prior verification failure first.
2. Execute **one** atomic, verifiable task from the backlog. Do not accumulate unrelated edits.
3. Run deterministic backpressure: \`${effectiveVerifyCmd}\`.
4. Commit or record progress on disk, then emit \`<promise>COMPLETE</promise>\` **only** when all checks pass.
`,
        },
      ];
    },
    engineeringChecklist: [
      "Store task queue, progress, and last-failure.log strictly on disk so every pass begins with a clean context window.",
      "Scope each pass to exactly ONE atomic verifiable task.",
      "Verify hard backpressure (tests/typecheck/lint) BEFORE accepting the completion promise.",
      "Guard agent CLI non-zero exit codes under `set -euo pipefail` so retries can recover cleanly.",
    ],
  },
  {
    id: "parallel-fanout-graph",
    title: "Parallel Fan-Out / Fan-In Graph",
    shortLabel: "Parallel Graph",
    badge: "Latency Cut",
    group: "graphs-loops",
    kind: "graph",
    summary:
      "Concurrent multi-branch orchestration (bounded worker pool / LangGraph Send waves) processing all slices safely with typed state reducers and partial-failure isolation.",
    defaultName: "parallel-audit-graph",
    runtimes: ["typescript", "python"],
    defaultRuntime: "typescript",
    supportsMaxIterations: false,
    supportsConcurrency: true,
    supportsBackpressure: false,
    supportsHitlGate: false,
    maxControlLabel: "Max Concurrency",
    suggestedPath: (slug, runtime) =>
      runtime === "python" ? `agents/${toSnakeCase(slug)}.py` : `agents/${slug}.ts`,
    buildStarterScaffold: (cfg) => {
      const slug = normalizeSlug(cfg.name, cfg.blueprint.defaultName);
      const goal =
        cfg.goal.trim() || "Fan out independent work slices concurrently and reduce results.";
      if (cfg.runtime === "python") {
        const safeName = sanitizePythonDocstring(cfg.name);
        const safeGoal = sanitizePythonDocstring(goal);
        return `"""${safeName}: Bounded Parallel Fan-Out / Fan-In Graph (LangGraph)
Goal: ${safeGoal}
Concurrency cap: MAX_CONCURRENCY=${cfg.maxIterations} (processes all slices in bounded waves)
"""
import asyncio
import operator
from typing import Annotated, TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.types import Send


MAX_CONCURRENCY = ${cfg.maxIterations}


class OverallState(TypedDict):
    slices: list[str]
    batch_index: int
    results: Annotated[list[dict], operator.add]
    synthesis: str


def fan_out_router(state: OverallState):
    start = state.get("batch_index", 0)
    batch = state["slices"][start : start + MAX_CONCURRENCY]
    if not batch:
        return "reducer"
    return [Send("worker", {"slice": item}) for item in batch]


async def worker_node(state: dict) -> dict:
    try:
        # TODO: Run isolated branch logic for state["slice"]
        await asyncio.sleep(0)
        return {"results": [{"slice": state["slice"], "ok": True}]}
    except Exception as exc:
        return {"results": [{"slice": state["slice"], "ok": False, "error": str(exc)}]}


def advance_batch(state: OverallState) -> dict:
    return {"batch_index": state.get("batch_index", 0) + MAX_CONCURRENCY}


def has_more_batches(state: OverallState):
    if state.get("batch_index", 0) < len(state["slices"]):
        return fan_out_router(state)
    return "reducer"


def reducer_node(state: OverallState) -> dict:
    succeeded = [r for r in state["results"] if r.get("ok")]
    failed = [r for r in state["results"] if not r.get("ok")]
    return {
        "synthesis": f"Aggregated {len(succeeded)} succeeded, {len(failed)} failed across {len(state['slices'])} slices."
    }


workflow = StateGraph(OverallState)
workflow.add_node("worker", worker_node)
workflow.add_node("advance_batch", advance_batch)
workflow.add_node("reducer", reducer_node)
workflow.add_conditional_edges(START, fan_out_router, ["worker", "reducer"])
workflow.add_edge("worker", "advance_batch")
workflow.add_conditional_edges("advance_batch", has_more_batches, ["worker", "reducer"])
workflow.add_edge("reducer", END)
app = workflow.compile()

# Invoke with wave-scaled recursion_limit:
# waves = max(1, (len(slices) + MAX_CONCURRENCY - 1) // MAX_CONCURRENCY)
# result = await app.ainvoke({"slices": slices, "batch_index": 0, "results": [], "synthesis": ""}, config={"recursion_limit": waves * 3 + 4})
`;
      }
      const fnName = toSafeJsIdentifier(slug, "runParallelFanout");
      return `/**
 * ${sanitizeJsDocText(cfg.name)}: Bounded Parallel Fan-Out / Fan-In Worker Pool
 * Goal: ${sanitizeJsDocText(goal)}
 * Processes ALL slices with at most maxConcurrency=${cfg.maxIterations} branches in flight.
 */
export interface BranchOutcome<TInput, TResult> {
  readonly slice: TInput;
  readonly ok: boolean;
  readonly value?: TResult;
  readonly error?: unknown;
}

export async function ${fnName}<TInput, TResult>(
  slices: readonly TInput[],
  worker: (slice: TInput, index: number, signal: AbortSignal) => Promise<TResult>,
  maxConcurrency = ${cfg.maxIterations},
  branchTimeoutMs = 60_000,
): Promise<{
  readonly outcomes: readonly BranchOutcome<TInput, TResult>[];
  readonly succeeded: readonly TResult[];
  readonly failed: readonly { readonly slice: TInput; readonly error: unknown }[];
}> {
  if (slices.length === 0) {
    return { outcomes: [], succeeded: [], failed: [] };
  }
  const limit = Math.max(1, Math.min(maxConcurrency, slices.length));
  const outcomes: BranchOutcome<TInput, TResult>[] = new Array(slices.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (cursor < slices.length) {
      const idx = cursor;
      cursor += 1;
      const slice = slices[idx]!;
      try {
        const value = await worker(slice, idx, AbortSignal.timeout(branchTimeoutMs));
        outcomes[idx] = { slice, ok: true, value };
      } catch (error) {
        outcomes[idx] = { slice, ok: false, error };
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));

  const succeeded = outcomes.filter((o) => o.ok).map((o) => o.value as TResult);
  const failed = outcomes
    .filter((o) => !o.ok)
    .map((o) => ({ slice: o.slice, error: o.error }));
  return { outcomes, succeeded, failed };
}
`;
    },
    engineeringChecklist: [
      "Cap in-flight fan-out concurrency with a real worker pool or batched waves; never drop excess slices.",
      "Use associative reducers (`operator.add` or index-aligned array slots) to avoid state overwrites.",
      "Isolate partial branch failures with per-slice error envelopes so one failure never aborts healthy branches.",
    ],
  },
  {
    id: "modular-skill",
    title: "Modular Agent Skill (SKILL.md)",
    shortLabel: "Agent Skill",
    badge: "3-Tier Disclosure",
    group: "skills-rules",
    kind: "skill",
    summary:
      "Portable SKILL.md playbook with sharp trigger-precise YAML frontmatter (positive + negative boundaries), front-loaded steps (<100 lines), and references/scripts hooks.",
    defaultName: "repo-playbook",
    runtimes: ["markdown"],
    defaultRuntime: "markdown",
    supportsMaxIterations: false,
    supportsConcurrency: false,
    supportsBackpressure: false,
    supportsHitlGate: false,
    suggestedPath: (slug) => `.agents/skills/${slug}/SKILL.md`,
    buildStarterScaffold: (cfg) => {
      const slug = normalizeSlug(cfg.name, cfg.blueprint.defaultName);
      const goal =
        cfg.goal.trim() ||
        "handle specialized domain tasks consistently with deterministic verification.";
      const goalBlock = formatYamlIndentedBlock(
        `Use when the user asks to ${formatGoalPhrase(goal)}\nDo NOT use for unrelated general coding tasks or quick one-off questions.`,
      );
      return `---
name: ${slug}
description: |
${goalBlock}
---

# ${cfg.name}

## Quickstart & Hard Invariants
1. Inspect current repository state and read relevant files before making changes.
2. Follow the repository's existing conventions and preserve unrelated work.
3. Run deterministic verification before reporting completion.

## Execution Workflow
1. **Scope**: Confirm inputs, boundaries, and target files.
2. **Execute**: Apply minimal, well-structured edits matching repository conventions.
3. **Verify**: Run focused tests and typechecks; report any unverified behavior explicitly.

## Deep References
- Load \`references/checklist.md\` only when edge-case specs are required.
`;
    },
    companionFiles: (cfg) => {
      const slug = normalizeSlug(cfg.name, cfg.blueprint.defaultName);
      const normalizedTarget = cfg.targetPath.trim().replace(/^\.\/+/, "");
      const slashIdx = normalizedTarget.lastIndexOf("/");
      const skillDir =
        slashIdx > 0 ? normalizedTarget.slice(0, slashIdx) : `.agents/skills/${slug}`;
      return [
        {
          path: `${skillDir}/references/checklist.md`,
          language: "markdown",
          content: `# ${cfg.name}: Edge-Case Checklist

- Verify all preconditions and repository conventions before mutating files.
- Confirm changed surfaces pass focused typecheck, lint, and unit tests.
- Explicitly document any unverified runtime paths in the final handoff.
`,
        },
      ];
    },
    engineeringChecklist: [
      "Keep YAML description imperative ('Use when...') with explicit negative boundaries ('Do NOT use for...').",
      "Front-load critical steps and hard constraints within the first 100 lines.",
      "Keep SKILL.md under 500 lines; offload repeatable checks to scripts/ and bulky specs to references/.",
    ],
  },
  {
    id: "lean-rule-contract",
    title: "Lean Operating Contract (AGENTS.md)",
    shortLabel: "AGENTS.md Rule",
    badge: "Anti-Context-Rot",
    group: "skills-rules",
    kind: "rule",
    summary:
      "High-signal Tier-0 always-on operating contract (< 150 lines) defining build/test commands, hard invariants, and pointers to deep docs.",
    defaultName: "AGENTS",
    runtimes: ["markdown"],
    defaultRuntime: "markdown",
    supportsMaxIterations: false,
    supportsConcurrency: false,
    supportsBackpressure: false,
    supportsHitlGate: false,
    suggestedPath: () => "AGENTS.md",
    buildStarterScaffold: (cfg, snapshot) => {
      const goal =
        cfg.goal.trim() || "Keep sessions fast, safe, and aligned with repository contracts.";
      const hints = detectRepoCommands(snapshot, cfg.runtime);
      const commandLines = [
        hints.typecheckCmd ? `- **Typecheck**: \`${hints.typecheckCmd}\`` : null,
        hints.lintCmd ? `- **Lint**: \`${hints.lintCmd}\`` : null,
        hints.testCmd ? `- **Test**: \`${hints.testCmd}\`` : null,
      ]
        .filter((line): line is string => line !== null)
        .join("\n");
      return `# Repository Operating Contract

${goal}

## Commands
${commandLines || "- Run the repository's configured typecheck and test suite."}

## Hard Invariants
- Preserve unrelated uncommitted work; never run destructive git resets.
- Never point development runs at live production data.
- Run focused checks matching changed surfaces and explicitly note unverified behavior.

## Deep Documentation (Load On-Demand)
- Architecture & ownership: \`docs/ARCHITECTURE.md\`
- Task-specific playbooks: \`.agents/skills/*/SKILL.md\`
`;
    },
    engineeringChecklist: [
      "Keep always-on rules under 150 lines (~1.5k–2k tokens) to prevent context rot.",
      "Only include universal invariants; push path-specific rules into glob-scoped .mdc files.",
      "Move repeatable 'NEVER/ALWAYS' checks into deterministic hooks where possible.",
    ],
  },
  {
    id: "glob-scoped-cursor-rule",
    title: "Glob-Scoped Rule (.cursor/rules/*.mdc)",
    shortLabel: "Scoped Rule",
    badge: "Zero Idle Cost",
    group: "skills-rules",
    kind: "rule",
    summary:
      "Path-scoped .mdc rule that only enters context when editing matching file globs; protecting baseline token budget.",
    defaultName: "strict-typescript",
    runtimes: ["markdown"],
    defaultRuntime: "markdown",
    supportsMaxIterations: false,
    supportsConcurrency: false,
    supportsBackpressure: false,
    supportsHitlGate: false,
    suggestedPath: (slug) => `.cursor/rules/${slug}.mdc`,
    buildStarterScaffold: (cfg, snapshot) => {
      const goal =
        cfg.goal.trim() || "Enforce domain-specific code standards only on matching files.";
      const bullets = goal
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => `- ${line}`)
        .join("\n");
      const hints = detectRepoCommands(snapshot, "markdown");
      const mgr = snapshot?.summary.detectedToolchain?.manager;
      const defaultGlobs =
        mgr === "python" || /\bpytest\b/.test(hints.testCmd)
          ? "**/*.py"
          : mgr === "cargo" || /\bcargo\s+test\b/.test(hints.testCmd)
            ? "src/**/*.rs"
            : mgr === "go" || /\bgo\s+test\b/.test(hints.testCmd)
              ? "**/*.go"
              : "src/**/*.{ts,tsx}";
      return `---
description: ${formatYamlSingleLine(goal)}
globs: ${defaultGlobs}
alwaysApply: false
---

# ${cfg.name}

${bullets}
- Validate external inputs with typed schemas before trusting data.
- Add focused unit tests alongside behavior changes.
`;
    },
    engineeringChecklist: [
      "Set `alwaysApply: false` and narrow `globs` to only the affected directory/extension.",
      "Write concise, testable directives instead of vague prose.",
    ],
  },
  {
    id: "deterministic-stop-hook",
    title: "Deterministic Guardrail & Stop Hook",
    shortLabel: "Lifecycle Hook",
    badge: "100% Enforced",
    group: "harness",
    kind: "hook",
    summary:
      "Claude Code lifecycle hooks (.claude/settings.json + companion scripts) enforcing PreToolUse Bash guards and bounded Stop backpressure checks with session retry counter & stop_hook_active guard.",
    defaultName: "verify-stop-hook",
    runtimes: ["json"],
    defaultRuntime: "json",
    supportsMaxIterations: true,
    supportsConcurrency: false,
    supportsBackpressure: true,
    backpressureOptions: ["tests", "typecheck", "lint"],
    supportsHitlGate: false,
    maxControlLabel: "Max Stop Retries",
    suggestedPath: () => ".claude/settings.json",
    buildStarterScaffold: () => `{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node \\"$CLAUDE_PROJECT_DIR/.claude/hooks/guard-bash.mjs\\""
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \\"$CLAUDE_PROJECT_DIR/.claude/hooks/verify-stop.mjs\\""
          }
        ]
      }
    ]
  }
}
`,
    companionFiles: (cfg, snapshot) => {
      const hints = detectRepoCommands(snapshot, cfg.runtime);
      const verifyCmd = buildShellVerifyCommand(cfg.backpressure, hints) ?? hints.testCmd;
      return [
        {
          path: ".claude/hooks/verify-stop.mjs",
          language: "javascript",
          content: `#!/usr/bin/env node
// Deterministic Stop verification hook with real session retry counter & stop_hook_active guard
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_STOP_RETRIES = ${cfg.maxIterations};
let payload = {};
try {
  const raw = fs.readFileSync(0, "utf8").trim();
  payload = raw ? JSON.parse(raw) : {};
} catch {
  payload = {};
}

// If session_id is missing and stop_hook_active is already set, exit 0 immediately to prevent PID-keyed retry loops
if (payload.stop_hook_active && (!payload.session_id || MAX_STOP_RETRIES <= 1)) {
  process.exit(0);
}

const sessionKey = String(payload.session_id || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
const counterDir = path.join(os.tmpdir(), \`cinderdeck-hooks-\${process.getuid?.() ?? "user"}\`);
fs.mkdirSync(counterDir, { recursive: true, mode: 0o700 });
const counterFile = path.join(counterDir, \`stop-retries-\${sessionKey}.json\`);

function readAttempts() {
  try {
    const data = JSON.parse(fs.readFileSync(counterFile, "utf8"));
    return typeof data.attempts === "number" ? data.attempts : 0;
  } catch {
    return 0;
  }
}

// Reset retry counter on a fresh turn (stop_hook_active=false) so prior turns never exhaust retries
if (!payload.stop_hook_active) {
  try {
    fs.rmSync(counterFile, { force: true });
  } catch {}
}

const priorAttempts = payload.stop_hook_active ? readAttempts() : 0;
if (priorAttempts >= MAX_STOP_RETRIES) {
  try {
    fs.rmSync(counterFile, { force: true });
  } catch {}
  process.exit(0);
}

const STOP_HOOK_TIMEOUT_MS = Number(process.env.STOP_HOOK_TIMEOUT_MS || 60_000);
const WORKSPACE_CWD = process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd();
try {
  execSync(${JSON.stringify(verifyCmd || hints.typecheckCmd || "npm test")}, {
    cwd: WORKSPACE_CWD,
    encoding: "utf8",
    stdio: "pipe",
    timeout: STOP_HOOK_TIMEOUT_MS,
  });
  try {
    fs.rmSync(counterFile, { force: true });
  } catch {}
  process.exit(0);
} catch (err) {
  const nextAttempt = priorAttempts + 1;
  try {
    fs.writeFileSync(counterFile, JSON.stringify({ attempts: nextAttempt }), "utf8");
  } catch {}
  const stderr = (err.stderr || err.stdout || err.message || "Verification failed").slice(-1000);
  process.stderr.write(
    \`[Stop Hook] Backpressure failed (attempt \${nextAttempt}/\${MAX_STOP_RETRIES}). Fix before stopping:\\n\${stderr}\\n\`,
  );
  process.exit(2);
}
`,
        },
        {
          path: ".claude/hooks/guard-bash.mjs",
          language: "javascript",
          content: `#!/usr/bin/env node
// PreToolUse Bash guardrail: blocks destructive git resets & force pushes
import fs from "node:fs";

let payload = {};
try {
  const raw = fs.readFileSync(0, "utf8").trim();
  payload = raw ? JSON.parse(raw) : {};
} catch {
  process.exit(0);
}

const cmd = String(payload?.tool_input?.command ?? "");
const BLOCKED = [
  /\\bgit\\s+reset\\s+--hard\\b/i,
  /\\bgit\\s+push\\b(?=[^\\n]*(?:\\s-f\\b|\\s--force(?!-with-lease)\\b))/i,
  /\\brm\\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*[fF][a-zA-Z]*|-[a-zA-Z]*[fF][a-zA-Z]*[rR][a-zA-Z]*|-[rR]\\s+-[fF]|-[fF]\\s+-[rR])(?:\\s+--)?\\s+(?:\\/(?:\\*|\\s|$)|~(?:\\/|\\s|$)|\\$HOME\\b)/,
];
if (BLOCKED.some((re) => re.test(cmd))) {
  process.stderr.write(
    "[PreToolUse Guard] Blocked destructive shell command. Use a safe, targeted alternative.\\n",
  );
  process.exit(2);
}
process.exit(0);
`,
        },
      ];
    },
    engineeringChecklist: [
      "Track Stop-hook retries per session and guard `payload.stop_hook_active` so failing checks can never loop forever.",
      "Merge the `hooks` block into existing `.claude/settings.json` instead of overwriting existing user settings.",
      "Return exit code 2 with concise stderr feedback and a 60s timeout (configurable via `STOP_HOOK_TIMEOUT_MS`) so hooks never stall sessions.",
    ],
  },
  {
    id: "specialized-subagent",
    title: "Specialized Subagent (.claude/agents/*.md)",
    shortLabel: "Subagent",
    badge: "Isolated Context",
    group: "harness",
    kind: "agent",
    summary:
      "Dedicated subagent definition running in an isolated context window with narrowed tools and a structured handoff output contract.",
    defaultName: "loop-auditor",
    runtimes: ["markdown"],
    defaultRuntime: "markdown",
    supportsMaxIterations: false,
    supportsConcurrency: false,
    supportsBackpressure: false,
    supportsHitlGate: false,
    suggestedPath: (slug) => `.claude/agents/${slug}.md`,
    buildStarterScaffold: (cfg) => {
      const slug = normalizeSlug(cfg.name, cfg.blueprint.defaultName);
      const goal =
        cfg.goal.trim() || "Inspect target code and return structured, verifiable findings.";
      return `---
name: ${slug}
description: ${formatYamlSingleLine(goal)}
tools: Read, Grep, Glob
---

# ${cfg.name}

## Mission
${goal}

## Operating Rules
- Stay strictly read-only; do not mutate workspace files.
- Cite exact \`file:line\` evidence for every finding.
- Return a concise structured summary: Verdict, Critical Findings, Warnings, and Recommended Next Action.
`;
    },
    engineeringChecklist: [
      "Restrict `tools` to the minimum privilege set required (e.g., read-only for auditors).",
      "Define an explicit structured return format so parent orchestrators can route cleanly.",
    ],
  },
];

export function buildCreationPrompt(
  snapshot: AgenticGraphSnapshot | null,
  config: CreationConfig,
): string {
  const scaffold = config.blueprint.buildStarterScaffold(config, snapshot);
  const companions = config.blueprint.companionFiles?.(config, snapshot) ?? [];
  const fileExistsInRepo = targetPathExistsInSnapshot(snapshot, config.targetPath);
  const existingCompanions = companions.filter((c) => targetPathExistsInSnapshot(snapshot, c.path));
  const shouldMergeJson = /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/i.test(config.targetPath);
  const fence = computeSafeMarkdownFence(scaffold, 3);

  const lines: string[] = [];
  lines.push(`# Create Agentic Component: ${config.blueprint.title}`);
  lines.push("");
  lines.push(`**Name:** \`${config.name}\``);
  lines.push(
    `**Target File:** \`${config.targetPath}\`${
      fileExistsInRepo
        ? " (ALREADY EXISTS: merge carefully, do not overwrite unrelated config)"
        : shouldMergeJson
          ? " (if already present on disk, merge the `hooks` key rather than overwriting existing settings)"
          : ""
    }`,
  );
  if (existingCompanions.length > 0) {
    lines.push(
      `**Existing Companion Files (Merge Carefully):** ${existingCompanions.map((c) => `\`${c.path}\``).join(", ")}`,
    );
  }
  lines.push(`**Kind / Runtime:** ${config.blueprint.kind} · ${config.runtime}`);
  if (config.goal.trim()) {
    lines.push(`**Goal:** ${config.goal.trim()}`);
  }
  const guardrailParts: string[] = [];
  if (config.blueprint.supportsMaxIterations) {
    guardrailParts.push(`max_iterations=${config.maxIterations}`);
  }
  if (config.blueprint.supportsConcurrency) {
    guardrailParts.push(`max_concurrency=${config.maxIterations}`);
  }
  if (config.blueprint.supportsBackpressure) {
    const allowed = config.blueprint.backpressureOptions;
    const activeBp = allowed
      ? config.backpressure.filter((b) => allowed.includes(b))
      : config.backpressure;
    const effectiveBp =
      activeBp.length > 0
        ? activeBp.join(", ")
        : config.blueprint.id === "ralph-disk-loop" ||
            config.blueprint.id === "deterministic-stop-hook"
          ? "default test command"
          : "none";
    guardrailParts.push(`backpressure=[${effectiveBp}]`);
  }
  if (config.blueprint.supportsHitlGate) {
    guardrailParts.push(`hitl_gate=${config.includeHitlGate ? "enabled" : "disabled"}`);
  }
  if (guardrailParts.length > 0) {
    lines.push(`**Guardrails:** ${guardrailParts.join(" · ")}`);
  }

  if (snapshot) {
    lines.push("");
    lines.push("## Existing Repository Agentic Context");
    lines.push(`- **Workspace:** \`${snapshot.cwd}\``);
    lines.push(
      `- **Current Inventory:** ${snapshot.summary.counts.graphs} graphs · ${snapshot.summary.counts.loops} loops · ${snapshot.summary.counts.skills} skills · ${snapshot.summary.counts.rules} rules · ${snapshot.summary.counts.hooks} hooks · ${snapshot.summary.counts.mcpServers} MCP servers (Health ${snapshot.summary.healthScore}/100, Always-on ~${snapshot.summary.alwaysOnTokens.toLocaleString()} tok)`,
    );
    if (snapshot.summary.frameworksDetected.length > 0) {
      lines.push(`- **Detected Stack:** ${snapshot.summary.frameworksDetected.join(", ")}`);
    }
  }

  lines.push("");
  lines.push("## Engineering Standards to Enforce");
  for (const item of config.blueprint.engineeringChecklist) {
    lines.push(`- ${item}`);
  }

  lines.push("");
  lines.push("## Starter Blueprint Scaffold");
  lines.push("Adapt this scaffold to the repository's real conventions, types, and scripts:");
  lines.push("");
  lines.push(`${fence}${config.runtime}`);
  lines.push(scaffold.trimEnd());
  lines.push(fence);

  if (companions.length > 0) {
    lines.push("");
    lines.push("## Companion Scripts to Create");
    for (const file of companions) {
      const compFence = computeSafeMarkdownFence(file.content, 3);
      lines.push("");
      lines.push(`### \`${file.path}\``);
      lines.push(`${compFence}${file.language}`);
      lines.push(file.content.trimEnd());
      lines.push(compFence);
    }
  }

  lines.push("");
  lines.push(
    fileExistsInRepo
      ? `Read existing \`${config.targetPath}\` first, merge the new configuration cleanly without losing existing entries, create any companion scripts/tests, and verify with focused checks.`
      : `Create \`${config.targetPath}\` (and any companion scripts/tests listed above), wire it cleanly with existing repo rules/skills without duplicating always-on context, and verify with focused checks.`,
  );
  return lines.join("\n");
}
