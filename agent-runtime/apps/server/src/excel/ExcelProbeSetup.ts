// oxlint-disable effecttsgo/node-builtin-import -- Setup inspects and patches project files including arbitrary JSON dev-server configurations.
// Inspects an add-in project and prepares the two development-only edits the probe needs:
// a dev-server proxy and a loader in the page entry. Inspection is read-only. Applying is
// explicit, confined to the project, checked against the previewed file contents, written
// atomically and marked so it can be removed again exactly.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  EXCEL_PROBE_PATH,
  EXCEL_PROBE_SCRIPT_PATH,
  excelProbeSnippets,
  type ManifestReport,
  type ProbeBundler,
  type ProbePatch,
  type ProbePatchExpectation,
  type ProbeSetup,
} from "@t3tools/contracts/excel";
import { externalDebugFailure } from "./ExternalDebugCDP.ts";
import { unreadableManifest, validateManifest } from "./ExcelManifest.ts";

// Larger files are reported but never edited.
const MAX_FILE_BYTES = 400_000;
const START = "cinderdeck-probe:start";
const END = "cinderdeck-probe:end";
const MARKERS = {
  js: { start: `/* ${START} */`, end: `/* ${END} */` },
  html: { start: `<!-- ${START} -->`, end: `<!-- ${END} -->` },
} as const;

type Framework = "webpack" | "rspack" | "vite" | "next" | "parcel" | "esbuild" | "rollup" | "html";
const variants = (base: string) => ["js", "cjs", "mjs", "ts", "mts"].map((ext) => `${base}.${ext}`);
// In order of preference when a project carries more than one.
const CONFIGS: ReadonlyArray<readonly [Framework, ReadonlyArray<string>]> = [
  ["webpack", variants("webpack.config")],
  ["rspack", variants("rspack.config")],
  ["vite", variants("vite.config")],
  ["next", variants("next.config")],
  ["esbuild", variants("esbuild.config")],
  ["rollup", variants("rollup.config")],
];
const PACKAGES: ReadonlyArray<readonly [Framework, ReadonlyArray<string>]> = [
  ["vite", ["vite"]],
  ["webpack", ["webpack", "webpack-dev-server", "webpack-cli"]],
  ["rspack", ["@rspack/core", "@rspack/cli"]],
  ["next", ["next"]],
  ["parcel", ["parcel", "parcel-bundler"]],
  ["rollup", ["rollup"]],
  // Last: other bundlers bring esbuild along as their own dependency.
  ["esbuild", ["esbuild"]],
];
const BUNDLER: Readonly<Record<Framework, ProbeBundler>> = {
  webpack: "webpack",
  rspack: "webpack",
  vite: "vite",
  next: "next",
  parcel: "parcel",
  esbuild: "esbuild",
  rollup: "unknown",
  html: "html",
};
// What a script entry runs to load the probe: development builds only, inert otherwise.
const scriptLoader = (framework: Framework | null) =>
  [
    "// Cinderdeck Excel performance probe: development builds only; inert without Cinderdeck.",
    `if (${framework === "vite" ? "import.meta.env.DEV" : 'process.env.NODE_ENV !== "production"'} && typeof document !== "undefined") {`,
    '  const probe = document.createElement("script");',
    `  probe.src = "${EXCEL_PROBE_SCRIPT_PATH}";`,
    "  document.head.appendChild(probe);",
    "}",
  ].join("\n");
// Entries of the Yeoman Office generator and common React/Vite/Next layouts.
const COMMON_ENTRIES = [
  "src/taskpane/taskpane.ts",
  "src/taskpane/taskpane.js",
  "src/taskpane/index.tsx",
  "src/taskpane/index.ts",
  "src/taskpane/index.jsx",
  "src/taskpane/index.js",
  "src/commands/commands.ts",
  "src/commands/commands.js",
  "src/main.tsx",
  "src/main.ts",
  "src/index.tsx",
  "src/index.ts",
  "src/pages/_app.tsx",
  "src/pages/_app.jsx",
  "pages/_app.tsx",
  "pages/_app.jsx",
  "pages/_app.js",
];
const HTML_DIRECTORIES = ["", "src", "src/taskpane", "public", "src/commands"];
const PARCEL_PROXY = ".proxyrc.json";

type SourceFile = {
  readonly relative: string;
  readonly bytes: Buffer;
  readonly text: string;
  readonly sha256: string;
};
const sha256 = (bytes: Buffer | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const confined = (relative: string) =>
  relative !== "" && !NodePath.isAbsolute(relative) && !relative.split(/[\\/]/).includes("..");
// A regular UTF-8 file inside the project, small enough to edit.
async function load(root: string, relative: string): Promise<SourceFile | null> {
  if (!confined(relative)) return null;
  try {
    const path = NodePath.join(root, relative);
    const stat = await NodeFSP.stat(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const bytes = await NodeFSP.readFile(path);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) return null;
    return { relative, bytes, text, sha256: sha256(bytes) };
  } catch {
    return null;
  }
}

// The source with comments and the contents of strings blanked, at the same offsets, so
// anchors are found only in code. `keepStrings` blanks comments alone.
function maskCode(source: string, keepStrings = false): string {
  const out = source.split("");
  const length = source.length;
  const erase = (from: number, to: number) => {
    for (let index = from; index < to; index++)
      if (out[index] !== "\n" && out[index] !== "\r") out[index] = " ";
  };
  const blank = (from: number, to: number) => {
    if (!keepStrings) erase(from, to);
  };
  let last = "";
  let index = 0;
  while (index < length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      const stop = end < 0 ? length : end;
      erase(index, stop);
      index = stop;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end < 0 ? length : end + 2;
      erase(index, stop);
      index = stop;
    } else if (char === '"' || char === "'") {
      let end = index + 1;
      while (end < length && source[end] !== char && source[end] !== "\n")
        end += source[end] === "\\" ? 2 : 1;
      blank(index + 1, Math.min(end, length));
      index = Math.min(end + 1, length);
      last = char;
    } else if (char === "`") {
      let end = index + 1,
        depth = 0;
      while (end < length) {
        const inner = source[end]!;
        if (inner === "\\") end += 1;
        else if (depth === 0 && inner === "`") break;
        else if (inner === "$" && source[end + 1] === "{") {
          depth += 1;
          end += 1;
        } else if (depth > 0 && inner === "{") depth += 1;
        else if (depth > 0 && inner === "}") depth -= 1;
        end += 1;
      }
      blank(index + 1, Math.min(end, length));
      index = Math.min(end + 1, length);
      last = char;
    } else if (char === "/" && (last === "" || "(,=:[!&|?{};".includes(last))) {
      // A regular expression literal, which may hold quotes and brackets.
      let end = index + 1,
        inClass = false;
      while (end < length && source[end] !== "\n" && (inClass || source[end] !== "/")) {
        if (source[end] === "\\") end += 1;
        else if (source[end] === "[") inClass = true;
        else if (source[end] === "]") inClass = false;
        end += 1;
      }
      if (source[end] === "/") {
        blank(index + 1, end);
        index = end + 1;
      } else index += 1;
      last = "/";
    } else {
      if (!/\s/.test(char)) last = char;
      index += 1;
    }
  }
  return out.join("");
}
const maskHtml = (source: string) =>
  source.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\r\n]/g, " "));
const CLOSERS: Readonly<Record<string, string>> = { "{": "}", "[": "]", "(": ")" };
// The bracket that closes the one at `open`, in masked code.
function matchClose(mask: string, open: number): number {
  const stack: string[] = [];
  for (let index = open; index < mask.length; index++) {
    const char = mask[index]!;
    if (CLOSERS[char]) stack.push(CLOSERS[char]);
    else if (char === "}" || char === "]" || char === ")") {
      if (stack.pop() !== char) return -1;
      if (!stack.length) return index;
    }
  }
  return -1;
}
// A key written directly inside the object that opens at `open`, not in a nested one.
function directKey(mask: string, open: number, close: number, key: string) {
  const pattern = new RegExp(String.raw`\b${key}\s*:\s*`, "g");
  pattern.lastIndex = open + 1;
  for (let match = pattern.exec(mask); match && match.index < close; match = pattern.exec(mask)) {
    let depth = 0;
    for (let index = open + 1; index < match.index; index++) {
      if (CLOSERS[mask[index]!]) depth += 1;
      else if ("}])".includes(mask[index]!)) depth -= 1;
    }
    if (depth === 0) return { index: match.index, value: match.index + match[0].length };
  }
  return null;
}

const eolOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");
const lineStart = (text: string, index: number) => text.lastIndexOf("\n", index - 1) + 1;
const indentAt = (text: string, index: number) =>
  /^[ \t]*/.exec(text.slice(lineStart(text, index), index))![0];
const indentUnit = (text: string) =>
  /^\t/m.test(text) ? "\t" : !/^ {2}\S/m.test(text) && /^ {4}\S/m.test(text) ? "    " : "  ";

type Edit = { readonly at: number; readonly text: string };
const applyEdit = (text: string, edit: Edit) =>
  text.slice(0, edit.at) + edit.text + text.slice(edit.at);
// A marked block placed on its own lines directly after an opening bracket or tag.
function insertAfter(
  text: string,
  after: number,
  lines: ReadonlyArray<string>,
  markers: { start: string; end: string },
): Edit {
  const eol = eolOf(text);
  const indent = indentAt(text, after) + indentUnit(text);
  return {
    at: after + 1,
    text: [markers.start, ...lines, markers.end].map((line) => eol + indent + line).join(""),
  };
}
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
// Removes what insertAfter and the loader insertion add, leaving the file as it was.
function stripMarked(text: string, kind: "js" | "html"): string {
  const start = escape(MARKERS[kind].start),
    end = escape(MARKERS[kind].end);
  return text
    .replace(new RegExp(String.raw`\r?\n[ \t]+${start}[\s\S]*?${end}`, "g"), "")
    .replace(new RegExp(String.raw`^${start}[\s\S]*?${end}\r?\n`, "gm"), "")
    .replace(new RegExp(String.raw`\r?\n${start}[\s\S]*?${end}$`), "");
}

const target = (port: number) =>
  `\`http://127.0.0.1:\${process.env.CINDERDECK_EXCEL_PROBE_PORT || ${port}}\``;
// Where the proxy goes in a dev-server configuration, or why it must be added by hand.
function proxyEdit(framework: Framework, text: string, port: number): Edit | string {
  const mask = maskCode(text);
  const object = (pattern: RegExp) => {
    const match = pattern.exec(mask);
    if (!match) return null;
    const open = match.index + match[0].length - 1;
    const close = matchClose(mask, open);
    return close < 0 ? null : { open, close };
  };
  if (framework === "webpack" || framework === "rspack") {
    const rule = `target: ${target(port)}, changeOrigin: true, xfwd: true, logLevel: "silent"`;
    const devServer = object(/\bdevServer\s*:\s*\{/);
    if (!devServer) return "has no devServer block";
    const proxy = directKey(mask, devServer.open, devServer.close, "proxy");
    if (!proxy)
      return insertAfter(
        text,
        devServer.open,
        [`proxy: [{ context: ["${EXCEL_PROBE_PATH}"], ${rule} }],`],
        MARKERS.js,
      );
    if (mask[proxy.value] === "[")
      return insertAfter(
        text,
        proxy.value,
        [`{ context: ["${EXCEL_PROBE_PATH}"], ${rule} },`],
        MARKERS.js,
      );
    if (mask[proxy.value] === "{")
      return insertAfter(text, proxy.value, [`"${EXCEL_PROBE_PATH}": { ${rule} },`], MARKERS.js);
    return "sets devServer.proxy from a value that cannot be extended automatically";
  }
  if (framework === "vite") {
    const rule = `"${EXCEL_PROBE_PATH}": { target: ${target(port)}, changeOrigin: true, xfwd: true },`;
    const server = object(/\bserver\s*:\s*\{/);
    if (server) {
      const proxy = directKey(mask, server.open, server.close, "proxy");
      if (!proxy) return insertAfter(text, server.open, [`proxy: { ${rule} },`], MARKERS.js);
      if (mask[proxy.value] === "{") return insertAfter(text, proxy.value, [rule], MARKERS.js);
      return "sets server.proxy from a value that cannot be extended automatically";
    }
    const config =
      object(/\bdefineConfig\s*\(\s*\{/) ??
      object(/\bdefineConfig\s*\(\s*(?:async\s*)?\([^)]*\)\s*=>\s*\(\s*\{/) ??
      object(/\bexport\s+default\s*\{/) ??
      object(/\bmodule\.exports\s*=\s*\{/);
    if (!config) return "does not export a configuration object that can be extended automatically";
    return insertAfter(text, config.open, [`server: { proxy: { ${rule} } },`], MARKERS.js);
  }
  if (framework === "next") {
    if (/\brewrites\b/.test(mask)) return "already defines rewrites";
    const config =
      object(/\b(?:const|let|var)\s+\w*[cC]onfig\b[^=;]*=\s*\{/) ??
      object(/\bmodule\.exports\s*=\s*\{/) ??
      object(/\bexport\s+default\s*\{/);
    if (!config) return "does not export a configuration object that can be extended automatically";
    return insertAfter(
      text,
      config.open,
      [
        "async rewrites() {",
        '  return process.env.NODE_ENV === "development"',
        `    ? [{ source: "${EXCEL_PROBE_PATH}/:path*", destination: \`http://127.0.0.1:\${process.env.CINDERDECK_EXCEL_PROBE_PORT || ${port}}${EXCEL_PROBE_PATH}/:path*\` }]`,
        "    : [];",
        "},",
      ],
      MARKERS.js,
    );
  }
  return "has no dev-server proxy setting";
}
// The loader goes after a script's leading directives and imports, on its own lines.
function loaderEdit(text: string, snippet: string): Edit {
  const mask = maskCode(text);
  const eol = eolOf(text);
  const nextLine = (index: number) => {
    const newline = text.indexOf("\n", index);
    return newline < 0 ? text.length : newline + 1;
  };
  const lineIsCode = (from: number) => mask.slice(from, nextLine(from)).trim() !== "";
  let position = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (text.startsWith("#!", position)) position = nextLine(position);
  const directive = /\s*(["']) *\1[^\S\r\n]*;?/y;
  const statement = /\s*import\b(?:[^;"']*\bfrom\s*)?\s*(["'])[^"']*\1[^\S\r\n]*;?/y;
  for (const [pattern, accept] of [
    [directive, (matched: string) => /["']use [a-z]+["']/.test(matched)],
    [statement, () => true],
  ] as const)
    while (true) {
      pattern.lastIndex = position;
      const match = pattern.exec(mask);
      if (!match) break;
      const end = pattern.lastIndex;
      if (!accept(text.slice(match.index, end)) || lineIsCode(end)) break;
      position = nextLine(end);
    }
  const block = [MARKERS.js.start, ...snippet.split("\n"), MARKERS.js.end].join(eol);
  const atEndWithoutNewline = position === text.length && position > 0 && !text.endsWith("\n");
  return { at: position, text: atEndWithoutNewline ? eol + block : block + eol };
}
function htmlLoaderEdit(text: string): Edit | null {
  const head = /<head\b[^>]*>/i.exec(maskHtml(text));
  if (!head) return null;
  return insertAfter(
    text,
    head.index + head[0].length - 1,
    [`<script src="${EXCEL_PROBE_SCRIPT_PATH}"></script>`],
    MARKERS.html,
  );
}

// A single-region unified diff with three lines of context.
function unifiedDiff(file: string, before: string | null, after: string | null): string {
  const split = (text: string | null) => (text === null || text === "" ? [] : text.split(/\r?\n/));
  const a = split(before),
    b = split(after);
  if (a.at(-1) === "") a.pop();
  if (b.at(-1) === "") b.pop();
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  )
    suffix += 1;
  const from = Math.max(0, prefix - 3);
  const tail = Math.min(suffix, 3);
  const removed = a.slice(prefix, a.length - suffix),
    added = b.slice(prefix, b.length - suffix);
  const lines = [
    ...a.slice(from, prefix).map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...a.slice(a.length - suffix, a.length - suffix + tail).map((line) => ` ${line}`),
  ];
  const oldCount = prefix - from + removed.length + tail,
    newCount = prefix - from + added.length + tail;
  const diff = [
    `--- ${before === null ? "/dev/null" : `a/${file}`}`,
    `+++ ${after === null ? "/dev/null" : `b/${file}`}`,
    `@@ -${oldCount ? from + 1 : 0},${oldCount} +${newCount ? from + 1 : 0},${newCount} @@`,
    ...lines,
  ].join("\n");
  return diff.length > 32_000 ? `${diff.slice(0, 31_900)}\n[diff truncated]` : diff;
}

// One change to one file: `after` is its new text, or null to delete it.
type Planned = {
  readonly patch: ProbePatch;
  readonly relative: string;
  readonly before: SourceFile | null;
  readonly after: string | null;
};
function planned(
  kind: ProbePatch["kind"],
  relative: string,
  before: SourceFile | null,
  after: string | null,
  applied: boolean,
): Planned | null {
  const id = `${kind}:${relative}`;
  if (id.length > 120) return null;
  return {
    relative,
    before,
    after,
    patch: {
      id,
      file: relative,
      kind,
      // An installed patch shows the change it made; removing it reverses that.
      diff: applied
        ? unifiedDiff(relative, after, before?.text ?? null)
        : unifiedDiff(relative, before?.text ?? null, after),
      beforeSha256: before?.sha256 ?? "",
      applied,
    },
  };
}
const parcelProxy = (port: number, legacy = false) =>
  `${JSON.stringify({ [EXCEL_PROBE_PATH]: { target: `http://127.0.0.1:${port}`, changeOrigin: true, ...(legacy ? {} : { xfwd: true }) } }, null, 2)}\n`;
const versionOf = (range: unknown) =>
  typeof range === "string"
    ? (/\d+(?:\.\d+){0,2}[\w.-]*/.exec(range)?.[0].slice(0, 64) ?? null)
    : null;
const isLocal = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname);

async function inspect(projectRoot: string, port: number) {
  if (!NodePath.isAbsolute(projectRoot))
    throw externalDebugFailure("invalid_command", "projectRoot must be an absolute path.");
  const root = NodePath.resolve(projectRoot);
  const stat = await NodeFSP.stat(root).catch(() => null);
  if (!stat?.isDirectory())
    throw externalDebugFailure("invalid_command", "projectRoot is not a directory.");
  const warnings: string[] = [];
  const names = await NodeFSP.readdir(root).catch(() => [] as string[]);

  const pkg = await load(root, "package.json");
  let dependencies: Record<string, unknown> = {};
  if (pkg) {
    try {
      const parsed: unknown = JSON.parse(pkg.text);
      if (typeof parsed === "object" && parsed !== null) {
        const fields = parsed as Record<string, unknown>;
        dependencies = {
          ...(fields.dependencies as Record<string, unknown> | undefined),
          ...(fields.devDependencies as Record<string, unknown> | undefined),
        };
      }
    } catch {
      warnings.push("package.json is not valid JSON, so dependencies could not be read.");
    }
  } else warnings.push("No package.json was found at the project root.");

  let framework: Framework | null = null;
  let config: SourceFile | null = null;
  let configName: string | null = null;
  for (const [kind, candidates] of CONFIGS) {
    if (configName) break;
    for (const name of candidates) {
      if (!names.includes(name)) continue;
      framework = kind;
      configName = name;
      config = await load(root, name);
      break;
    }
  }
  if (!framework)
    framework =
      PACKAGES.find(([, packages]) => packages.some((name) => name in dependencies))?.[0] ?? null;
  if (framework === "parcel" && names.includes(PARCEL_PROXY)) {
    configName = PARCEL_PROXY;
    config = await load(root, PARCEL_PROXY);
  }
  const htmlFiles: string[] = [];
  for (const directory of HTML_DIRECTORIES) {
    const entries = directory
      ? await NodeFSP.readdir(NodePath.join(root, directory)).catch(() => [])
      : names;
    for (const name of entries.toSorted())
      if (/\.html?$/i.test(name) && htmlFiles.length < 6)
        htmlFiles.push(directory ? `${directory}/${name}` : name);
  }
  if (!framework && htmlFiles.length) framework = "html";
  if (configName && !config)
    warnings.push(`${configName} is too large or not readable as text, so it is not edited.`);

  // Webpack/Vite/Rollup entries name their source files inside entry/input blocks; scan
  // only those masked blocks so local build helper imports (require("./scripts/...")) are
  // never mistaken for browser add-in entries.
  const entryBlockSource = (() => {
    if (!config || configName === PARCEL_PROXY) return "";
    const masked = maskCode(config.text);
    const slices: string[] = [];
    const blockPattern = /\b(?:entry|input)\s*:\s*/g;
    for (let m = blockPattern.exec(masked); m; m = blockPattern.exec(masked)) {
      const start = m.index + m[0].length;
      const ch = masked[start];
      if (ch === "{" || ch === "[") {
        const close = matchClose(masked, start);
        if (close > start) slices.push(maskCode(config.text.slice(start, close + 1), true));
      } else {
        const end = masked.indexOf("\n", start);
        slices.push(maskCode(config.text.slice(start, end < 0 ? undefined : end), true));
      }
    }
    return slices.join("\n");
  })();
  const named = [...entryBlockSource.matchAll(/["'`](\.\/[^"'`]+\.(?:[cm]?[jt]sx?))["'`]/g)]
    .map((match) => NodePath.normalize(match[1]!).split(NodePath.sep).join("/"))
    .filter((path) => confined(path) && !/config|\.test\.|\.spec\./.test(path));
  const entries: SourceFile[] = [];
  // A bundler project's HTML templates are read for a hand-installed loader, never patched:
  // a script tag there would also ship in production builds.
  const candidates =
    framework === "html" ? htmlFiles : [...new Set([...named, ...COMMON_ENTRIES, ...htmlFiles])];
  for (const candidate of candidates) {
    if (entries.length >= 20) break;
    const file = await load(root, candidate);
    if (file) entries.push(file);
  }
  const isHtml = (file: SourceFile) => /\.html?$/i.test(file.relative);
  const code = (file: SourceFile) =>
    isHtml(file) ? maskHtml(file.text) : maskCode(file.text, true);
  const hasLoader = (file: SourceFile) => code(file).includes(EXCEL_PROBE_SCRIPT_PATH);
  const loaderInstalled = entries.some(hasLoader);
  const patchesHtml = framework === "html";
  const templateLoaded = !patchesHtml && entries.some((file) => isHtml(file) && hasLoader(file));
  // A proxy that is only mentioned in a comment is not configured.
  const configCode = config
    ? configName === PARCEL_PROXY
      ? config.text
      : maskCode(config.text, true)
    : "";
  const pathIndex = configCode.indexOf(EXCEL_PROBE_PATH);
  const proxyRule = pathIndex < 0 ? "" : configCode.slice(pathIndex, pathIndex + 600);
  // Inspect literal loopback targets and the generated environment fallback without
  // evaluating project code. Never insert another rule when a stale one exists.
  const fallback =
    /http:\/\/(?:127\.0\.0\.1|localhost):(?:\$\{process\.env\.CINDERDECK_EXCEL_PROBE_PORT\s*\|\|\s*)?(\d+)/.exec(
      proxyRule,
    );
  const configuredPort = fallback ? Number(fallback[1]) : null;
  const proxyConfigured = pathIndex >= 0 && (configuredPort === null || configuredPort === port);
  if (pathIndex >= 0 && !proxyConfigured)
    warnings.push(
      `The probe proxy targets port ${configuredPort}, but the listener is on ${port}. Update the target or set CINDERDECK_EXCEL_PROBE_PORT and restart the dev server.`,
    );
  if (pathIndex >= 0 && framework !== "next" && !/["']?xfwd["']?\s*:\s*true\b/.test(proxyRule))
    warnings.push(
      "The probe proxy does not specify xfwd: true. Enable forwarding so the listener can check the original client address.",
    );

  const manifests = names.filter((name) => /^manifest.*\.(xml|json)$/i.test(name)).slice(0, 20);
  const manifestReports: ManifestReport[] = [];
  for (const name of manifests) {
    const file = await NodeFSP.readFile(NodePath.join(root, name)).catch(() => null);
    const report =
      file === null || file.length > 1_000_000
        ? unreadableManifest(name, "The manifest could not be read or is larger than 1 MB.")
        : validateManifest(name, file.toString("utf8"));
    manifestReports.push(report);
    const errors = report.issues.filter((issue) => issue.severity === "error");
    if (errors.length)
      warnings.push(
        `${name} has ${errors.length} problem${errors.length === 1 ? "" : "s"} that can stop Excel loading it: ${errors[0]!.message}`,
      );
  }

  let devServerUrl: string | null = null;
  for (const report of manifestReports) {
    if (devServerUrl || !report.sourceLocation) continue;
    try {
      const url = new URL(report.sourceLocation);
      if (isLocal(url.hostname)) devServerUrl = url.origin;
    } catch {
      /* reported by the manifest check */
    }
  }
  if (!devServerUrl && config && configName !== PARCEL_PROXY) {
    const mask = maskCode(config.text);
    const devPort = /\bport\s*:\s*(\d{2,5})\b/.exec(mask)?.[1];
    if (devPort)
      devServerUrl = `${/https|getHttpsServerOptions|\bcert\b/i.test(config.text) ? "https" : "http"}://localhost:${devPort}`;
  }
  if (devServerUrl?.startsWith("http://"))
    warnings.push(
      `The dev server appears to use ${devServerUrl}. Excel on Mac loads add-ins only over HTTPS; serve it with a trusted development certificate.`,
    );

  const bundler = framework ? BUNDLER[framework] : "unknown";
  const snippets = excelProbeSnippets(bundler, port);
  const { proxySnippet } = snippets;
  const loaderSnippet = patchesHtml ? snippets.loaderSnippet : scriptLoader(framework);
  const pending: Planned[] = [];
  const installed: Planned[] = [];
  const add = (list: Planned[], item: Planned | null) => {
    if (item && pending.length + installed.length < 10) list.push(item);
  };
  const marked = (file: SourceFile, kind: "js" | "html") =>
    file.text.includes(MARKERS[kind].start) && file.text.includes(MARKERS[kind].end);

  if (framework === "parcel") {
    if (!names.includes(PARCEL_PROXY))
      add(pending, planned("helper", PARCEL_PROXY, null, parcelProxy(port), false));
    else if (
      config &&
      configuredPort !== null &&
      (config.text === parcelProxy(configuredPort) ||
        config.text === parcelProxy(configuredPort, true))
    )
      add(installed, planned("helper", PARCEL_PROXY, config, null, true));
    else if (!proxyConfigured)
      warnings.push(`${PARCEL_PROXY} already exists; merge the proxy rule into it by hand.`);
  } else if (config && configName) {
    if (marked(config, "js")) {
      const without = stripMarked(config.text, "js");
      if (without !== config.text)
        add(installed, planned("proxy", configName, config, without, true));
    } else if (pathIndex < 0 && framework) {
      const edit = proxyEdit(framework, config.text, port);
      if (typeof edit === "string")
        warnings.push(`${configName} ${edit}; add the proxy snippet by hand.`);
      else add(pending, planned("proxy", configName, config, applyEdit(config.text, edit), false));
    }
  } else if (framework && framework !== "html" && !configName)
    warnings.push("No dev-server configuration file was found; add the proxy snippet by hand.");
  if (framework === "html")
    warnings.push(
      `A static page has no bundler proxy. Forward ${EXCEL_PROBE_PATH}/* to http://127.0.0.1:${port} in whatever serves it.`,
    );
  if (framework === "next" && !entries.length)
    warnings.push(
      'Next.js app-router layouts run on the server. Add the loader to a client component (one that starts with "use client").',
    );

  let patchable = 0;
  for (const entry of entries) {
    const kind = isHtml(entry) ? "html" : "js";
    if (marked(entry, kind)) {
      const without = stripMarked(entry.text, kind);
      if (without !== entry.text)
        add(installed, planned("loader", entry.relative, entry, without, true));
      continue;
    }
    // Function files and custom functions run without a page of their own to profile.
    if (hasLoader(entry) || /(?:^|\/)(?:commands?|functions?)(?:\/|\.)/.test(entry.relative))
      continue;
    if (kind === "html" ? !patchesHtml : templateLoaded) continue;
    if (patchable >= 4) continue;
    const edit =
      kind === "html" ? htmlLoaderEdit(entry.text) : loaderEdit(entry.text, loaderSnippet);
    if (!edit) {
      warnings.push(`${entry.relative} has no <head>; add the loader script tag by hand.`);
      continue;
    }
    patchable += 1;
    add(pending, planned("loader", entry.relative, entry, applyEdit(entry.text, edit), false));
  }

  const entryFiles = entries.map((entry) => entry.relative);
  const loaderTargets = entries
    .filter((entry) => isHtml(entry) === patchesHtml)
    .map((entry) => entry.relative);
  const steps = [
    pending.length
      ? `Apply the proposed edits with the applySetup action, or make them by hand: ${pending.map((item) => item.patch.file).join(", ")}.`
      : null,
    proxyConfigured || pending.some((item) => item.patch.kind !== "loader")
      ? null
      : `Add the dev-server proxy to ${configName ?? "the dev server configuration"}.`,
    loaderInstalled || pending.some((item) => item.patch.kind === "loader")
      ? null
      : `Add the loader as the first statement of each add-in page entry (${loaderTargets.slice(0, 3).join(", ") || "the task pane entry"}), before code that calls Office.onReady or Excel.run.`,
    proxyConfigured && loaderInstalled
      ? "The probe hook is installed. Restart the dev server if the proxy was added while it was running, reload the add-in, then arm the probe."
      : "Restart the dev server and reload the add-in task pane. Both changes are development-only and inert when Cinderdeck is not running.",
    "Add performance.mark/measure (or __cinderdeckProbe.time(name, fn)) around validation and business steps to time them by name.",
  ].filter(Boolean);
  const setup: ProbeSetup = {
    projectRoot: root,
    bundler,
    ...(framework ? { framework } : {}),
    frameworkVersion: framework
      ? ((PACKAGES.find(([kind]) => kind === framework)?.[1] ?? [])
          .map((name) => versionOf(dependencies[name]))
          .find((version) => version !== null) ?? null)
      : null,
    devServerUrl: devServerUrl?.slice(0, 500) ?? null,
    configFile: configName,
    entryFiles,
    manifests,
    proxyConfigured,
    loaderInstalled,
    proxySnippet,
    loaderSnippet,
    instructions: steps.join("\n").slice(0, 4000),
    patches: [...pending, ...installed].map((item) => item.patch),
    manifestReports,
    warnings: warnings.slice(0, 20).map((warning) => warning.slice(0, 2000)),
  };
  return { root, setup, pending, installed };
}

export async function detectProbeSetup(projectRoot: string, port: number): Promise<ProbeSetup> {
  return (await inspect(projectRoot, port)).setup;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- a local throw sentinel caught in change(), never an Effect failure.
class Refused extends Error {}
const inside = (root: string, path: string) =>
  path === root || path.startsWith(root.endsWith(NodePath.sep) ? root : root + NodePath.sep);
async function replaceFile(path: string, content: Buffer | string, mode: number) {
  const temporary = NodePath.join(
    NodePath.dirname(path),
    `.${NodePath.basename(path)}.${NodeCrypto.randomBytes(6).toString("hex")}.cinderdeck-tmp`,
  );
  try {
    await NodeFSP.writeFile(temporary, content, { mode, flag: "wx" });
    // The mode given at creation is narrowed by the umask.
    await NodeFSP.chmod(temporary, mode);
    await NodeFSP.rename(temporary, path);
  } catch (cause) {
    await NodeFSP.rm(temporary, { force: true }).catch(() => undefined);
    throw cause;
  }
}
// Writes every change or none. Each target is resolved through symlinks and must stay
// inside the project, and must still hold the bytes the change was computed from.
async function commit(root: string, changes: ReadonlyArray<Planned>): Promise<void> {
  const realRoot = await NodeFSP.realpath(root);
  const targets: { path: string; mode: number; change: Planned }[] = [];
  for (const change of changes) {
    const path = NodePath.join(root, change.relative);
    if (!confined(change.relative)) throw new Refused(`${change.relative} is outside the project.`);
    if (change.before) {
      const real = await NodeFSP.realpath(path).catch(() => null);
      if (!real || !inside(realRoot, real))
        throw new Refused(`${change.relative} resolves outside the project and was not changed.`);
      const stat = await NodeFSP.stat(real);
      const current = stat.isFile() ? await NodeFSP.readFile(real) : null;
      if (!current || sha256(current) !== change.before.sha256)
        throw new Refused(
          `${change.relative} changed since it was inspected. Review the new diff.`,
        );
      targets.push({ path: real, mode: stat.mode & 0o777, change });
    } else {
      const parent = await NodeFSP.realpath(NodePath.dirname(path)).catch(() => null);
      if (!parent || !inside(realRoot, parent))
        throw new Refused(`${change.relative} resolves outside the project and was not created.`);
      const real = NodePath.join(parent, NodePath.basename(path));
      if (await NodeFSP.lstat(real).catch(() => null))
        throw new Refused(`${change.relative} already exists and was not replaced.`);
      targets.push({ path: real, mode: 0o644, change });
    }
  }
  const done: typeof targets = [];
  try {
    for (const item of targets) {
      if (item.change.after === null) await NodeFSP.unlink(item.path);
      else await replaceFile(item.path, item.change.after, item.mode);
      done.push(item);
    }
  } catch {
    for (const item of done.toReversed()) {
      const restore = item.change.before
        ? replaceFile(item.path, item.change.before.bytes, item.mode)
        : NodeFSP.unlink(item.path);
      await restore.catch(() => undefined);
    }
    throw new Refused("A project file could not be written; no changes were kept.");
  }
}

export type SetupChange = {
  readonly patchIds?: ReadonlyArray<string> | undefined;
  readonly expect?: ReadonlyArray<ProbePatchExpectation> | undefined;
};
async function change(
  projectRoot: string,
  port: number,
  options: SetupChange,
  direction: "apply" | "remove",
): Promise<{ setup: ProbeSetup; applied: ProbePatch[] }> {
  const state = await inspect(projectRoot, port);
  const available = direction === "apply" ? state.pending : state.installed;
  const chosen = options.patchIds
    ? options.patchIds.map((id) => available.find((item) => item.patch.id === id))
    : available;
  if (chosen.some((item) => !item))
    throw externalDebugFailure("invalid_command", "A patch id does not match a previewed edit.");
  const changes = chosen.filter((item) => item !== undefined);
  const unchanged = (reason: string) => ({
    setup: {
      ...state.setup,
      warnings: [reason.slice(0, 2000), ...(state.setup.warnings ?? [])].slice(0, 20),
    },
    applied: changes.map((item) => ({ ...item.patch, applied: direction !== "apply" })),
  });
  const stale = changes.find((item) =>
    options.expect?.some(
      (expected) => expected.id === item.patch.id && expected.sha256 !== item.patch.beforeSha256,
    ),
  );
  if (stale)
    return unchanged(`${stale.patch.file} changed since it was previewed; nothing was written.`);
  try {
    await commit(state.root, changes);
  } catch (cause) {
    if (cause instanceof Refused) return unchanged(cause.message);
    throw cause;
  }
  return {
    setup: (await inspect(projectRoot, port)).setup,
    applied: changes.map((item) => ({ ...item.patch, applied: direction === "apply" })),
  };
}
// Installs the previewed edits: all of them, or those named.
export const applySetup = (projectRoot: string, port: number, options: SetupChange = {}) =>
  change(projectRoot, port, options, "apply");
// Removes the marked edits, restoring each file to what it was without them.
export const removeSetup = (projectRoot: string, port: number, options: SetupChange = {}) =>
  change(projectRoot, port, options, "remove");
