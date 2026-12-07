// @effect-diagnostics nodeBuiltinImport:off
// Read-only inspection of an Office add-in project to tailor the dev-only probe hook.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  EXCEL_PROBE_PATH,
  EXCEL_PROBE_SCRIPT_PATH,
  excelProbeSnippets,
  type ProbeBundler,
  type ProbeSetup,
} from "@t3tools/contracts";
import { externalDebugFailure } from "./ExternalDebugCDP.ts";

const readText = (path: string): Promise<string | null> =>
  NodeFSP.readFile(path, "utf8").then(
    (text) => text.slice(0, 400_000),
    () => null,
  );

const CONFIGS: ReadonlyArray<readonly [Exclude<ProbeBundler, "unknown">, readonly string[]]> = [
  ["webpack", ["webpack.config.js", "webpack.config.cjs", "webpack.config.mjs", "webpack.config.ts"]],
  [
    "vite",
    ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs", "vite.config.cjs"],
  ],
  ["next", ["next.config.ts", "next.config.mjs", "next.config.js", "next.config.cjs"]],
  [
    "esbuild",
    ["esbuild.config.ts", "esbuild.config.mjs", "esbuild.config.js", "esbuild.config.cjs"],
  ],
];

// Entries and HTML templates of the Yeoman Office generator and common React/Vite/Next layouts.
const COMMON_ENTRIES = [
  "src/taskpane/taskpane.html",
  "public/taskpane.html",
  "taskpane.html",
  "index.html",
  "src/taskpane/taskpane.ts",
  "src/taskpane/taskpane.tsx",
  "src/taskpane/taskpane.js",
  "src/taskpane/index.tsx",
  "src/taskpane/index.ts",
  "src/taskpane/index.jsx",
  "src/taskpane/index.js",
  "src/commands/commands.html",
  "src/commands/commands.ts",
  "src/commands/commands.js",
  "src/main.tsx",
  "src/main.ts",
  "src/index.tsx",
  "src/index.ts",
];

export async function detectProbeSetup(projectRoot: string, port: number): Promise<ProbeSetup> {
  if (!NodePath.isAbsolute(projectRoot)) {
    throw externalDebugFailure("invalid_command", "projectRoot must be an absolute path.");
  }
  const root = NodePath.resolve(projectRoot);
  const stat = await NodeFSP.stat(root).catch(() => null);
  if (!stat?.isDirectory()) {
    throw externalDebugFailure("invalid_command", `projectRoot is not a directory: ${root}`);
  }
  const pkg = await readText(NodePath.join(root, "package.json"));
  let configFile: string | null = null;
  let configText = "";
  let bundler: ProbeBundler = "unknown";
  for (const [kind, names] of CONFIGS) {
    for (const name of names) {
      if (configFile) break;
      const text = await readText(NodePath.join(root, name));
      if (text !== null) {
        configFile = name;
        configText = text;
        bundler = kind;
      }
    }
    if (configFile) break;
  }
  if (bundler === "unknown" && pkg) {
    if (/"vite"\s*:/.test(pkg)) bundler = "vite";
    else if (/"webpack(-dev-server)?"\s*:/.test(pkg)) bundler = "webpack";
    else if (/"next"\s*:/.test(pkg)) bundler = "next";
    else if (/"esbuild"\s*:/.test(pkg)) bundler = "esbuild";
  }

  // Config files often name their entry files directly; inspect those first.
  const named = [...configText.matchAll(/["'`](\.\/[^"'`]+\.(?:[cm]?[jt]sx?|html))["'`]/g)]
    .map((match) => NodePath.normalize(match[1]!))
    .filter((filePath) => !/config|\.test\.|\.spec\./.test(filePath));

  const entryFiles: string[] = [];
  let loaderInstalled = false;
  for (const candidate of new Set([...named, ...COMMON_ENTRIES])) {
    if (entryFiles.length >= 20) break;
    const text = await readText(NodePath.join(root, candidate));
    if (text === null) continue;
    entryFiles.push(candidate);
    if (text.includes(EXCEL_PROBE_SCRIPT_PATH)) loaderInstalled = true;
  }

  const manifests = (await NodeFSP.readdir(root).catch(() => [] as string[]))
    .filter((name) => /^manifest.*\.(xml|json)$/i.test(name))
    .slice(0, 20);

  const proxyConfigured = configText.includes(EXCEL_PROBE_PATH);
  const { proxySnippet, loaderSnippet } = excelProbeSnippets(bundler, port);

  const steps = [
    proxyConfigured
      ? null
      : `Add the dev-server proxy for ${EXCEL_PROBE_PATH} to ${configFile ?? "your dev server configuration"}.`,
    loaderInstalled
      ? null
      : `Add the Cinderdeck probe script tag to your taskpane HTML (${entryFiles.find((file) => file.endsWith(".html")) ?? "taskpane.html"}) or import it before Office.onReady / Excel.run.`,
    proxyConfigured && loaderInstalled
      ? "The Cinderdeck Excel probe hook is installed. Restart the dev server if you just updated the proxy, reload the add-in task pane, then arm the probe."
      : "Restart the dev server and reload the Excel add-in task pane. Both changes are development-only and inert when Cinderdeck is not running.",
    "Use performance.mark / performance.measure or window.__cinderdeckProbe.time(name, fn) around business logic to capture named step timings.",
  ].filter((step): step is string => step !== null);

  return {
    projectRoot: root,
    bundler,
    configFile,
    entryFiles,
    manifests,
    proxyConfigured,
    loaderInstalled,
    proxySnippet,
    loaderSnippet,
    instructions: steps.join("\n"),
  };
}
