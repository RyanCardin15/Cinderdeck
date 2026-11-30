// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type {
  AgenticDetectedToolchain,
  AgenticEdgeKind,
  AgenticFinding,
  AgenticFindingCode,
  AgenticFindingSeverity,
  AgenticGraphEdge,
  AgenticGraphNode,
  AgenticLoopKind,
  AgenticLoopMeta,
  AgenticLoopSummary,
  AgenticNodeKind,
  AgenticNodeScope,
} from "@cinderdeck/contracts/deckhand/agenticGraph";

const MAX_FILES_SCANNED = 6000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_EXCERPT_CHARS = 2200;
const MAX_SCAN_DEPTH = 10;

const PRIORITY_DIRS = new Set([
  ".agents",
  ".claude",
  ".cursor",
  ".codex",
  ".gemini",
  ".github",
  ".cinderdeck",
  ".windsurf",
  ".opencode",
  ".roo",
  ".cline",
  ".kiro",
  ".vscode",
  "agents",
  "workflows",
  "graphs",
]);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".build",
  "dist",
  "dist-electron",
  "target",
  "DerivedData",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  "Pods",
  "build",
  "coverage",
  ".turbo",
  ".vite-plus",
  ".vite",
  ".output",
  ".generated",
  "vendor",
  "worktrees",
  ".worktrees",
  "worktree",
  ".worktree",
  ".git-worktrees",
  ".wt",
  "xcframeworks",
  "Carthage",
]);

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".sh",
  ".bash",
  ".zsh",
]);

const ALWAYS_ON_RULE_FILENAMES = new Set([
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "GEMINI.md",
  "COPILOT.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
  "copilot-instructions.md",
]);

const MCP_FILENAMES = new Set([".mcp.json", "mcp.json", ".claude.json"]);

const COMMON_PLATFORM_NAMES = new Set([
  "github",
  "gitlab",
  "slack",
  "linear",
  "notion",
  "jira",
  "postgres",
  "redis",
  "docker",
  "browser",
  "fetch",
  "memory",
  "search",
  "files",
]);

interface ScannedFile {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly name: string;
  readonly ext: string;
}

interface ParsedFrontmatter {
  readonly data: Record<string, string | boolean | string[]>;
  readonly body: string;
}

function toPosixPath(value: string, sep: string): string {
  return sep === "/" ? value : value.split(sep).join("/");
}

function posixBasename(filePath: string, ext?: string): string {
  const idx = filePath.lastIndexOf("/");
  const base = idx >= 0 ? filePath.slice(idx + 1) : filePath;
  if (ext && base.endsWith(ext)) {
    return base.slice(0, -ext.length);
  }
  return base;
}

function posixDirname(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx > 0 ? filePath.slice(0, idx) : ".";
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r?\n/).length;
}

function shortHash(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  return NodeCrypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

function makeExcerpt(text: string, focusLine?: number): string {
  const lines = text.split(/\r?\n/);
  let slice: string;
  if (focusLine && focusLine > 1 && lines.length > 40) {
    const start = Math.max(0, focusLine - 8);
    const end = Math.min(lines.length, focusLine + 36);
    slice = lines.slice(start, end).join("\n");
  } else {
    slice = lines.slice(0, 80).join("\n");
  }
  if (slice.length > MAX_EXCERPT_CHARS) {
    return `${slice.slice(0, MAX_EXCERPT_CHARS)}\n…`;
  }
  return slice;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function lineNumberAt(text: string, index: number): number {
  if (index <= 0) return 1;
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function stripYamlInlineComment(value: string): string {
  const trimmed = value.trim();
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(trimmed[i - 1]!))) {
      return trimmed.slice(0, i).trim();
    }
  }
  return trimmed;
}

function splitCommaRespectingBraces(raw: string): string[] {
  const items: string[] = [];
  let buf = "";
  let braceDepth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\" && inDouble && i + 1 < raw.length) {
      buf += ch + raw[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "{") braceDepth += 1;
      else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
      else if (ch === "," && braceDepth === 0) {
        const cleaned = buf.trim().replace(/^["']|["']$/g, "");
        if (cleaned) items.push(cleaned);
        buf = "";
        continue;
      }
    }
    buf += ch;
  }
  const tail = buf.trim().replace(/^["']|["']$/g, "");
  if (tail) items.push(tail);
  return items;
}

export function parseFrontmatter(content: string): ParsedFrontmatter {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { data: {}, body: content };
  }
  const rawYaml = match[1] ?? "";
  const body = content.slice(match[0].length);
  const data: Record<string, string | boolean | string[]> = {};
  const lines = rawYaml.split(/\r?\n/);
  let currentKey: string | null = null;
  let blockMode: "multiline" | "list" | "nested" | null = null;
  let multilineBuffer: string[] = [];
  let listBuffer: string[] = [];

  const flush = () => {
    if (!currentKey) return;
    if (blockMode === "multiline") {
      data[currentKey] = multilineBuffer.join(" ").trim();
    } else if (blockMode === "list") {
      data[currentKey] = listBuffer;
    }
    currentKey = null;
    blockMode = null;
    multilineBuffer = [];
    listBuffer = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (blockMode === "multiline" && (/^\s+/.test(line) || trimmed === "")) {
      multilineBuffer.push(trimmed);
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    if (blockMode === "list" && trimmed === "") {
      continue;
    }
    if (blockMode === "list" && /^\s*-\s+/.test(line)) {
      const cleanedItem = stripYamlInlineComment(line.replace(/^\s*-\s+/, "")).replace(
        /^["']|["']$/g,
        "",
      );
      if (cleanedItem) listBuffer.push(cleanedItem);
      continue;
    }
    if (blockMode === "list" && /^\s+[A-Za-z0-9_-]+\s*:/.test(line)) {
      blockMode = "nested";
      continue;
    }
    if (blockMode === "nested" && (/^\s+/.test(line) || trimmed === "")) {
      continue;
    }
    if (/^\s+/.test(line)) continue;

    flush();
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1]!;
    const rawValue = stripYamlInlineComment(kv[2] ?? "");
    if (rawValue === "|" || rawValue === ">" || rawValue === "|-" || rawValue === ">-") {
      currentKey = key;
      blockMode = "multiline";
      continue;
    }
    if (rawValue === "") {
      currentKey = key;
      blockMode = "list";
      continue;
    }
    if (rawValue === "true") {
      data[key] = true;
    } else if (rawValue === "false") {
      data[key] = false;
    } else if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      data[key] = splitCommaRespectingBraces(rawValue.slice(1, -1));
    } else {
      data[key] = rawValue.replace(/^["']|["']$/g, "");
    }
  }
  flush();
  return { data, body };
}

function getStringField(
  data: Record<string, string | boolean | string[]>,
  key: string,
): string | undefined {
  const val = data[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function getStringArrayField(
  data: Record<string, string | boolean | string[]>,
  key: string,
): string[] {
  const val = data[key];
  if (Array.isArray(val)) return val.filter((entry) => entry.trim().length > 0);
  if (typeof val === "string" && val.trim().length > 0) {
    return splitCommaRespectingBraces(val);
  }
  return [];
}

function extractFirstHeading(markdown: string): string | undefined {
  const match = markdown.match(/^#{1,3}\s+(.+)$/m);
  return match?.[1]?.trim();
}

function extractFirstParagraph(markdown: string): string | undefined {
  const cleaned = markdown.replace(/^---[\s\S]*?---\r?\n/, "");
  const lines = cleaned.split(/\r?\n/);
  const buf: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (buf.length > 0) break;
      continue;
    }
    if (
      line.startsWith("#") ||
      line.startsWith("```") ||
      line.startsWith("<") ||
      line.startsWith("<!--")
    ) {
      if (buf.length > 0) break;
      continue;
    }
    buf.push(line);
    if (buf.join(" ").length >= 180) break;
  }
  const result = buf.join(" ").trim();
  return result.length > 0 ? result.slice(0, 220) : undefined;
}

type SourceLang = "js" | "jsx" | "python" | "shell" | "generic";

function canPrecedeJsRegex(
  text: string,
  slashIdx: number,
  lastSignificant: string,
  lang: SourceLang = "js",
): boolean {
  const allowedChars = lang === "jsx" ? "([,=!:&|?;{" : "([,=!:&|?;{}";
  if (lastSignificant === "" || allowedChars.includes(lastSignificant)) return true;
  const prefix = text.slice(Math.max(0, slashIdx - 24), slashIdx);
  return /(?:^|[^A-Za-z0-9_$])(?:return|throw|case|in|of|typeof|void|delete|yield|await|else|do)\s*$/.test(
    prefix,
  );
}

/** Detects prose apostrophes inside JSX text (`<p>Don't retry</p>`) so `.tsx`/`.jsx` scanning never desyncs. */
function isJsxTextApostrophe(code: string, idx: number, lastSignificant: string): boolean {
  if (code[idx] !== "'") return false;
  if (idx > 0 && /[A-Za-z]/.test(code[idx - 1]!) && /[A-Za-z]/.test(code[idx + 1] ?? "")) {
    return true;
  }
  if (lastSignificant === ">") return true;
  // If there is no unescaped closing `'` before the end of the line, treat as JSX prose apostrophe
  const nl = code.indexOf("\n", idx + 1);
  const lineEnd = nl >= 0 ? nl : code.length;
  for (let k = idx + 1; k < lineEnd; k += 1) {
    if (code[k] === "\\") {
      k += 1;
      continue;
    }
    if (code[k] === "'") return false;
  }
  return true;
}

/**
 * Extracts a balanced delimited block starting at `openIdx` (where `text[openIdx] === openChar`).
 * Respects strings (including Python triple-quoted strings) and skips language comments so
 * apostrophes inside comments (e.g. `// don't exceed`) never break delimiter matching.
 */
function extractBalancedBlock(
  text: string,
  openIdx: number,
  openChar: "(" | "{",
  closeChar: ")" | "}",
  maxChars = 4000,
  lang: SourceLang = "generic",
): { readonly inner: string; readonly endIdx: number } | null {
  if (text[openIdx] !== openChar) return null;
  let depth = 0;
  let quote: "'" | '"' | "`" | '"""' | "'''" | null = null;
  let shellAnsiSingleQuote = false;
  const templateExprBraceStack: number[] = [];
  let lastSignificant = "";
  const limit = Math.min(text.length, openIdx + maxChars);
  const allowHashComments = lang === "python" || lang === "shell";
  const allowSlashComments = lang === "js" || lang === "jsx" || lang === "generic";
  for (let i = openIdx; i < limit; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (quote) {
      if (quote.length === 3) {
        if (ch === "\\" && i + 1 < limit) {
          i += 1;
          continue;
        }
        if (text.slice(i, i + 3) === quote) {
          quote = null;
          i += 2;
        }
        continue;
      }
      // POSIX shell single quotes treat `\` as literal unless ANSI-C `$'...'`
      if (
        ch === "\\" &&
        i + 1 < limit &&
        !(lang === "shell" && quote === "'" && !shellAnsiSingleQuote)
      ) {
        i += 1;
        continue;
      }
      if (quote === "`" && ch === "$" && next === "{") {
        // Enter JS template expression `${...}` — resume normal code/quote/brace tracking until matching `}`
        templateExprBraceStack.push(0);
        quote = null;
        lastSignificant = "{";
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        shellAnsiSingleQuote = false;
      }
      continue;
    }
    if (templateExprBraceStack.length > 0 && ch === "{") {
      templateExprBraceStack[templateExprBraceStack.length - 1] =
        templateExprBraceStack[templateExprBraceStack.length - 1]! + 1;
      lastSignificant = "{";
      continue;
    }
    if (templateExprBraceStack.length > 0 && ch === "}") {
      const top = templateExprBraceStack[templateExprBraceStack.length - 1]!;
      if (top === 0) {
        templateExprBraceStack.pop();
        quote = "`";
        continue;
      }
      templateExprBraceStack[templateExprBraceStack.length - 1] = top - 1;
      lastSignificant = "}";
      continue;
    }
    if (allowSlashComments && ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl >= 0 ? nl : limit;
      continue;
    }
    if (allowSlashComments && ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end >= 0 ? end + 1 : limit;
      continue;
    }
    if (
      (lang === "js" || lang === "jsx") &&
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      next !== undefined &&
      canPrecedeJsRegex(text, i, lastSignificant, lang)
    ) {
      let inClass = false;
      for (i += 1; i < limit; i += 1) {
        const rc = text[i]!;
        if (rc === "\\" && i + 1 < limit) {
          i += 1;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) break;
        else if (rc === "\n") break;
      }
      lastSignificant = "/";
      continue;
    }
    if (
      allowHashComments &&
      ch === "#" &&
      (lang !== "shell" || i === 0 || /[\s;|&(]/.test(text[i - 1]!))
    ) {
      const nl = text.indexOf("\n", i + 1);
      i = nl >= 0 ? nl : limit;
      continue;
    }
    if (lang === "python" && (ch === '"' || ch === "'") && text.slice(i, i + 3) === ch.repeat(3)) {
      quote = ch === '"' ? '"""' : "'''";
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || (ch === "`" && lang !== "python")) {
      if (lang === "jsx" && ch === "'" && isJsxTextApostrophe(text, i, lastSignificant)) {
        continue;
      }
      quote = ch;
      shellAnsiSingleQuote = lang === "shell" && ch === "'" && i > 0 && text[i - 1] === "$";
      lastSignificant = ch;
      continue;
    }
    if (!/\s/.test(ch)) lastSignificant = ch;
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return { inner: text.slice(openIdx + 1, i), endIdx: i + 1 };
      }
    }
  }
  return null;
}

/** Extracts an indented Python block starting from the header line at `headerStartIdx`. */
function extractPythonIndentedBlock(text: string, headerStartIdx: number, maxChars = 2800): string {
  const lineStart = text.lastIndexOf("\n", headerStartIdx) + 1;
  const headerLineEnd = text.indexOf("\n", headerStartIdx);
  if (headerLineEnd < 0) return "";
  const headerIndent = text.slice(lineStart, headerStartIdx).match(/^[ \t]*/)?.[0].length ?? 0;
  const rest = text.slice(headerLineEnd + 1, Math.min(text.length, headerLineEnd + 1 + maxChars));
  const outLines: string[] = [];
  for (const line of rest.split(/\r?\n/)) {
    if (line.trim() === "") {
      outLines.push(line);
      continue;
    }
    const indent = line.match(/^[ \t]*/)?.[0].length ?? 0;
    if (indent <= headerIndent) break;
    outLines.push(line);
  }
  return outLines.join("\n");
}

/** Finds the end index (exclusive) of a Python triple-quoted string starting at `startIdx`, honoring `\` escapes. */
function findPythonTripleStringEnd(code: string, startIdx: number, triple: string): number {
  for (let i = startIdx + 3; i < code.length; i += 1) {
    if (code[i] === "\\" && i + 1 < code.length) {
      i += 1;
      continue;
    }
    if (code.slice(i, i + 3) === triple) {
      return i + 3;
    }
  }
  return code.length;
}

/**
 * Produces a length-preserving shadow buffer where comments, string literal interiors,
 * and JS regex literal interiors are replaced with spaces (preserving `\n` for exact line numbers).
 * Prevents framework & loop matchers from firing on comments, regexes, or template strings!
 */
function maskCommentsAndStrings(
  code: string,
  lang: SourceLang = "generic",
  maskStrings = true,
): string {
  const chars = Array.from(code);
  const maskRange = (from: number, to: number) => {
    for (let k = from; k < to && k < chars.length; k += 1) {
      if (chars[k] !== "\n") chars[k] = " ";
    }
  };

  let quote: "'" | '"' | "`" | null = null;
  let shellAnsiSingleQuote = false;
  let pendingHeredocDelim: string | null = null;
  let activeHeredocDelim: string | null = null;
  const templateExprBraceStack: number[] = [];
  let lastSignificant = "";
  const allowHashComments = lang === "python" || lang === "shell";
  const allowSlashComments = lang === "js" || lang === "jsx" || lang === "generic";

  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (lang === "shell" && activeHeredocDelim !== null) {
      const nl = code.indexOf("\n", i);
      const endOfLine = nl >= 0 ? nl : code.length;
      const lineText = code.slice(i, endOfLine).replace(/^\t+/, "").trimEnd();
      if (lineText === activeHeredocDelim) {
        activeHeredocDelim = null;
      } else if (maskStrings) {
        maskRange(i, endOfLine);
      }
      i = endOfLine;
      continue;
    }
    if (lang === "shell" && ch === "\n" && pendingHeredocDelim !== null) {
      activeHeredocDelim = pendingHeredocDelim;
      pendingHeredocDelim = null;
      continue;
    }
    if (quote) {
      if (
        ch === "\\" &&
        i + 1 < code.length &&
        !(lang === "shell" && quote === "'" && !shellAnsiSingleQuote)
      ) {
        if (maskStrings) maskRange(i, i + 2);
        i += 1;
        continue;
      }
      if (quote === "`" && ch === "$" && next === "{") {
        templateExprBraceStack.push(0);
        quote = null;
        lastSignificant = "{";
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        shellAnsiSingleQuote = false;
        continue;
      }
      if (maskStrings && ch !== "\n") chars[i] = " ";
      continue;
    }
    if (lang === "shell" && ch === "<" && next === "<" && code[i + 2] !== "<") {
      const hdMatch = code
        .slice(i + 2, i + 60)
        .match(/^[-~]?\s*\\?['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
      if (hdMatch) {
        pendingHeredocDelim = hdMatch[1]!;
        i += 1 + hdMatch[0].length;
        continue;
      }
    }
    if (templateExprBraceStack.length > 0 && ch === "{") {
      templateExprBraceStack[templateExprBraceStack.length - 1] =
        templateExprBraceStack[templateExprBraceStack.length - 1]! + 1;
      lastSignificant = "{";
      continue;
    }
    if (templateExprBraceStack.length > 0 && ch === "}") {
      const top = templateExprBraceStack[templateExprBraceStack.length - 1]!;
      if (top === 0) {
        templateExprBraceStack.pop();
        quote = "`";
        continue;
      }
      templateExprBraceStack[templateExprBraceStack.length - 1] = top - 1;
      lastSignificant = "}";
      continue;
    }
    if (lang === "python" && (ch === '"' || ch === "'") && code.slice(i, i + 3) === ch.repeat(3)) {
      const endIdx = findPythonTripleStringEnd(code, i, ch.repeat(3));
      if (maskStrings) {
        maskRange(i + 3, Math.max(i + 3, endIdx - 3));
      } else {
        const lineStart = code.lastIndexOf("\n", i - 1) + 1;
        const isStandaloneDocstring = /^[ \t]*$/.test(code.slice(lineStart, i));
        if (isStandaloneDocstring) {
          maskRange(i, endIdx);
        }
      }
      i = endIdx - 1;
      lastSignificant = ch;
      continue;
    }
    if (ch === "'" || ch === '"' || (ch === "`" && lang !== "python")) {
      if (lang === "jsx" && ch === "'" && isJsxTextApostrophe(code, i, lastSignificant)) {
        continue;
      }
      quote = ch;
      shellAnsiSingleQuote = lang === "shell" && ch === "'" && i > 0 && code[i - 1] === "$";
      lastSignificant = ch;
      continue;
    }
    if (allowSlashComments && ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      const endIdx = end >= 0 ? end + 2 : code.length;
      maskRange(i, endIdx);
      i = endIdx - 1;
      continue;
    }
    if (allowSlashComments && ch === "/" && next === "/") {
      const nl = code.indexOf("\n", i + 2);
      const endIdx = nl >= 0 ? nl : code.length;
      maskRange(i, endIdx);
      i = endIdx - 1;
      continue;
    }
    if (
      (lang === "js" || lang === "jsx") &&
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      next !== undefined &&
      canPrecedeJsRegex(code, i, lastSignificant, lang)
    ) {
      const start = i;
      let inClass = false;
      for (i += 1; i < code.length; i += 1) {
        const rc = code[i]!;
        if (rc === "\\" && i + 1 < code.length) {
          i += 1;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) break;
        else if (rc === "\n") break;
      }
      if (maskStrings) maskRange(start + 1, i);
      lastSignificant = "/";
      continue;
    }
    if (
      allowHashComments &&
      ch === "#" &&
      !(i === 0 && next === "!") &&
      (lang !== "shell" || i === 0 || /[\s;|&(]/.test(code[i - 1]!))
    ) {
      const nl = code.indexOf("\n", i + 1);
      const endIdx = nl >= 0 ? nl : code.length;
      maskRange(i, endIdx);
      i = endIdx - 1;
      continue;
    }
    if (!/\s/.test(ch)) lastSignificant = ch;
  }
  return chars.join("");
}

/**
 * Length-preserving comment-only mask: blanks comments and standalone Python docstrings
 * while preserving string literals so topology extractors still read node/edge names without
 * ever emitting phantom nodes or edges from commented-out code.
 */
function maskCommentsOnly(code: string, lang: SourceLang = "generic"): string {
  return maskCommentsAndStrings(code, lang, false);
}

/**
 * Strips comments (and standalone Python triple-quoted docstrings) outside strings/regexes so
 * commented-out guardrails never fool detection while preserving JS private `#fields`,
 * JS `${...}` template expressions, POSIX shell single-quote literals, & runtime triple strings.
 */
function stripCommentsForGuardrailCheck(code: string, lang: SourceLang = "generic"): string {
  let out = "";
  let quote: "'" | '"' | "`" | null = null;
  let shellAnsiSingleQuote = false;
  let pendingHeredocDelim: string | null = null;
  let activeHeredocDelim: string | null = null;
  const templateExprBraceStack: number[] = [];
  let lastSignificant = "";
  const allowHashComments = lang !== "js" && lang !== "jsx";
  const allowSlashComments = lang !== "python" && lang !== "shell";

  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (lang === "shell" && activeHeredocDelim !== null) {
      const nl = code.indexOf("\n", i);
      const endOfLine = nl >= 0 ? nl : code.length;
      const lineText = code.slice(i, endOfLine).replace(/^\t+/, "").trimEnd();
      out += code.slice(i, endOfLine + (nl >= 0 ? 1 : 0));
      if (lineText === activeHeredocDelim) {
        activeHeredocDelim = null;
      }
      i = endOfLine;
      continue;
    }
    if (lang === "shell" && ch === "\n" && pendingHeredocDelim !== null) {
      activeHeredocDelim = pendingHeredocDelim;
      pendingHeredocDelim = null;
      out += ch;
      continue;
    }
    if (quote) {
      out += ch;
      if (
        ch === "\\" &&
        next !== undefined &&
        !(lang === "shell" && quote === "'" && !shellAnsiSingleQuote)
      ) {
        out += next;
        i += 1;
        continue;
      }
      if (quote === "`" && ch === "$" && next === "{") {
        templateExprBraceStack.push(0);
        out += next;
        quote = null;
        lastSignificant = "{";
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        shellAnsiSingleQuote = false;
      }
      continue;
    }
    if (lang === "shell" && ch === "<" && next === "<" && code[i + 2] !== "<") {
      const hdMatch = code
        .slice(i + 2, i + 60)
        .match(/^[-~]?\s*\\?['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
      if (hdMatch) {
        pendingHeredocDelim = hdMatch[1]!;
        const spanEnd = i + 2 + hdMatch[0].length;
        out += code.slice(i, spanEnd);
        i = spanEnd - 1;
        continue;
      }
    }
    if (templateExprBraceStack.length > 0 && ch === "{") {
      templateExprBraceStack[templateExprBraceStack.length - 1] =
        templateExprBraceStack[templateExprBraceStack.length - 1]! + 1;
      lastSignificant = "{";
      out += ch;
      continue;
    }
    if (templateExprBraceStack.length > 0 && ch === "}") {
      const top = templateExprBraceStack[templateExprBraceStack.length - 1]!;
      out += ch;
      if (top === 0) {
        templateExprBraceStack.pop();
        quote = "`";
        continue;
      }
      templateExprBraceStack[templateExprBraceStack.length - 1] = top - 1;
      lastSignificant = "}";
      continue;
    }
    // Python triple-quoted docstrings: strip only standalone statement-level docstrings,
    // preserving runtime triple-quoted assignments/expressions (e.g. BACKPRESSURE_CMD = """...""").
    if (lang === "python" && (ch === '"' || ch === "'") && code.slice(i, i + 3) === ch.repeat(3)) {
      const lineStart = code.lastIndexOf("\n", i - 1) + 1;
      const isStandaloneDocstring = /^[ \t]*$/.test(code.slice(lineStart, i));
      const endIdx = findPythonTripleStringEnd(code, i, ch.repeat(3));
      if (isStandaloneDocstring) {
        i = endIdx - 1;
        out += " ";
        continue;
      }
      out += code.slice(i, endIdx);
      i = endIdx - 1;
      lastSignificant = ch;
      continue;
    }
    if (ch === "'" || ch === '"' || (ch === "`" && lang !== "python")) {
      if (lang === "jsx" && ch === "'" && isJsxTextApostrophe(code, i, lastSignificant)) {
        out += ch;
        continue;
      }
      quote = ch;
      shellAnsiSingleQuote = lang === "shell" && ch === "'" && i > 0 && code[i - 1] === "$";
      out += ch;
      lastSignificant = ch;
      continue;
    }
    if (allowSlashComments && ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end >= 0 ? end + 1 : code.length;
      out += " ";
      continue;
    }
    if (allowSlashComments && ch === "/" && next === "/") {
      const nl = code.indexOf("\n", i + 2);
      i = nl >= 0 ? nl - 1 : code.length;
      continue;
    }
    // Preserve JS regex literals so slashes/quotes inside `/.../` don't corrupt scanning
    if (
      (lang === "js" || lang === "jsx") &&
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      next !== undefined &&
      canPrecedeJsRegex(code, i, lastSignificant, lang)
    ) {
      out += ch;
      let inClass = false;
      for (i += 1; i < code.length; i += 1) {
        const rc = code[i]!;
        out += rc;
        if (rc === "\\" && i + 1 < code.length) {
          i += 1;
          out += code[i]!;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) break;
        else if (rc === "\n") break;
      }
      lastSignificant = "/";
      continue;
    }
    // In shell, `#` only starts a comment at start-of-line or after whitespace/shell metacharacters
    // (preserving `$#`, `${#ARR[@]}`, `${VAR#prefix}`), and only line-1 `#!` shebang is preserved.
    if (
      allowHashComments &&
      ch === "#" &&
      !(i === 0 && next === "!") &&
      (lang !== "shell" || i === 0 || /[\s;|&(]/.test(code[i - 1]!))
    ) {
      const nl = code.indexOf("\n", i + 1);
      i = nl >= 0 ? nl - 1 : code.length;
      continue;
    }
    if (!/\s/.test(ch)) lastSignificant = ch;
    out += ch;
  }
  return out;
}

/** Strips // and /* *\/ JSONC comments and trailing commas outside double-quoted strings. */
function sanitizeJsonc(raw: string): string {
  let noComments = "";
  let inString = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      noComments += ch;
      if (ch === "\\" && next !== undefined) {
        noComments += next;
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      const nl = raw.indexOf("\n", i + 2);
      i = nl >= 0 ? nl - 1 : raw.length;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = raw.indexOf("*/", i + 2);
      i = end >= 0 ? end + 1 : raw.length;
      continue;
    }
    noComments += ch;
  }
  // Strip trailing commas before `}` or `]` outside double-quoted strings
  let out = "";
  inString = false;
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < noComments.length) {
        i += 1;
        out += noComments[i]!;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j]!)) j += 1;
      if (noComments[j] === "}" || noComments[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

interface GuardrailInspection {
  readonly bounded: boolean;
  readonly boundSignal?: string;
  readonly hasBackpressure: boolean;
  readonly backpressureSignals: string[];
  readonly hasHitlGate: boolean;
  readonly exitCondition?: string;
}

type GuardrailMode = "graph" | "loop" | "shell" | "hook";

const INVALID_BOUND_VALUES = new Set([
  "0",
  "0.0",
  "none",
  "null",
  "undefined",
  "infinity",
  "inf",
  "math.inf",
  "false",
  "nan",
  "number.positive_infinity",
]);

function isValidBoundValue(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  let cleaned = raw
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  // Support keyword arguments like `MaxMessageTermination(max_messages=0)` by checking RHS
  const eqIdx = cleaned.lastIndexOf("=");
  if (eqIdx >= 0) {
    cleaned = cleaned
      .slice(eqIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
  if (!cleaned) return false;
  if (INVALID_BOUND_VALUES.has(cleaned)) return false;
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    return Number(cleaned) > 0;
  }
  return true;
}

function resolveShellCapValue(
  rawToken: string | undefined,
  shellCapValues?: ReadonlyMap<string, string>,
): string | undefined {
  if (!rawToken) return undefined;
  const trimmed = rawToken.trim().replace(/^["']|["']$/g, "");
  // Handle `${VAR:-default}` inline default syntax
  const defaultParam = trimmed.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*):-([^}]+)\}$/);
  if (defaultParam) {
    const resolved = shellCapValues?.get(defaultParam[1]!);
    return resolved ?? defaultParam[2]!.trim();
  }
  const varRef = trimmed.match(/^\$?\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
  if (varRef) {
    const resolved = shellCapValues?.get(varRef[1]!);
    if (resolved !== undefined) {
      const nestedDefault = resolved.match(/^\$\{[^}:]+:-([^}]+)\}$/);
      return nestedDefault ? nestedDefault[1]!.trim() : resolved;
    }
    return trimmed;
  }
  return trimmed;
}

function inspectGuardrails(
  rawSnippet: string,
  mode: GuardrailMode = "loop",
  loopHeader?: string,
  lang: SourceLang = "generic",
  shellCapValues?: ReadonlyMap<string, string>,
): GuardrailInspection {
  const effectiveLang: SourceLang = mode === "shell" ? "shell" : lang;
  const snippet = stripCommentsForGuardrailCheck(rawSnippet, effectiveLang);
  const boundPatterns: Array<[RegExp, string]> = [
    [
      /\bmax[_-]?iterations?["']?\s*[:=]\s*(\$\{?[^}\s]+}?|-?[0-9]+|[A-Za-z0-9_.]+)/i,
      "max_iterations",
    ],
    [/\brecursion[_-]?limit["']?\s*[:=]\s*(-?[0-9]+|[A-Za-z0-9_.]+)/i, "recursion_limit"],
    [/\bmax[_-]?steps?["']?\s*[:=]\s*(-?[0-9]+|[A-Za-z0-9_.]+)/i, "maxSteps"],
    [/\bmax[_-]?turns?["']?\s*[:=]\s*(-?[0-9]+|[A-Za-z0-9_.]+)/i, "maxTurns"],
    [/\bmax[_-]?retries?["']?\s*[:=]\s*(-?[0-9]+|[A-Za-z0-9_.]+)/i, "maxRetries"],
    [/\bmax[_-]?attempts?["']?\s*[:=]\s*(-?[0-9]+|[A-Za-z0-9_.]+)/i, "maxAttempts"],
    [/\bmax[_-]?loops?["']?\s*[:=]\s*(-?[0-9]+|[A-Za-z0-9_.]+)/i, "maxLoops"],
    [/\bmax[_-]?iters["']?\s*[:=]\s*(-?[0-9]+|[A-Za-z0-9_.]+)/i, "max_iters"],
    // JS/TS object-property shorthand: `{ model, tools, maxSteps }`
    [/(?:[{,]\s*)(maxSteps|maxTurns|maxIterations|maxRetries)\s*(?:[,}])/, "shorthand cap"],
    [
      /\bmax[_-]?(?:budget|cost)[_-]?usd["']?\s*[:=]\s*(-?[0-9.]+|[A-Za-z0-9_.]+)/i,
      "max_budget_usd",
    ],
    [/\bRemainingSteps\b/, "RemainingSteps"],
    [/\bUsageLimits\s*\([^)]*request_limit\s*=\s*(-?[0-9]+|[A-Za-z0-9_.]+)/, "UsageLimits"],
    [/\bMaxMessageTermination\s*\(\s*([^)]+)\)/, "MaxMessageTermination"],
    // Only treat `stopWhen` as bounded when paired with a step/turn/timeout ceiling (not arbitrary `hasToolCall` or `() => false`)
    [
      /\bstopWhen\s*:\s*[^\n};]*\bstepCountIs\s*\(\s*([0-9]+|[A-Za-z_][A-Za-z0-9_.]*)\s*\)/,
      "stopWhen(stepCountIs)",
    ],
    [/\bstepCountIs\s*\(\s*([0-9]+|[A-Za-z_][A-Za-z0-9_.]*)\s*\)/, "stepCountIs"],
    [
      /\b(?:iteration(?:_?count|s)?|attempt(?:_?count|s)?|step(?:_?count|s)?|turn(?:_?count|s)?|retry(?:_?count)?|retries)(?:["']\s*(?:,\s*0\s*\)|\]))?\s*(?:>=|>|<=|<)\s*([2-9]|[1-9][0-9]+|[A-Za-z0-9_.]*(?:max|limit|cap|budget)[A-Za-z0-9_]*)/i,
      "iteration cap",
    ],
    // Case-sensitive UPPER_SNAKE constant bound (e.g. `attempts < MAX_ATTEMPTS` or `iterationCount >= LOOP_CEILING`)
    // kept strictly case-sensitive so lowercase comparisons like `attempts < total_items` never falsely match.
    [
      /\b(?:[Ii]teration(?:_?[Cc]ount|s)?|[Aa]ttempt(?:_?[Cc]ount|s)?|[Ss]tep(?:_?[Cc]ount|s)?|[Tt]urn(?:_?[Cc]ount|s)?|[Rr]etry(?:_?[Cc]ount)?|[Rr]etries)(?:["']\s*(?:,\s*0\s*\)|\]))?\s*(?:>=|>|<=|<)\s*([A-Z][A-Z0-9_]{2,})\b/,
      "iteration cap",
    ],
    [
      /\b(?:batch_index|cursor|offset)\b[\s\S]{0,40}?<\s*(?:len\s*\([^)]+\)|[A-Za-z0-9_.]+\.length)/i,
      "bounded batch cursor",
    ],
    [/\bAbortSignal\.timeout\s*\(\s*([^)]+)\)/, "AbortSignal.timeout"],
    [
      /\b(?:loop_timeout|deadline_ms|max_duration_ms)\s*[:=]\s*(-?[0-9]+|[A-Za-z0-9_]+)/i,
      "deadline",
    ],
  ];

  if (mode === "hook") {
    boundPatterns.unshift(
      [/\bstop_hook_active\b|\bstopHookActive\b/, "stop_hook_active guard"],
      [/\bMAX_STOP_RETRIES\s*[:=]\s*(-?[0-9]+|[A-Za-z0-9_]+)/i, "max_stop_retries"],
    );
  }

  let bounded = false;
  let boundSignal: string | undefined;

  // For shell loops, validate numeric counter/range bounds strictly in `loopHeader` (or explicit
  // counter-to-break/exit guards) and NEVER fall through to generic assignment patterns, so an
  // unused `MAX_ITERATIONS=5` declaration above `while true` NEVER falsely marks an infinite loop bounded.
  if (mode === "shell") {
    const cleanHeader = loopHeader ? stripCommentsForGuardrailCheck(loopHeader, "shell") : "";
    const shellHeaderPatterns: Array<[RegExp, string]> = [
      [/\bseq\s+1\s+["']?([0-9]+|\$\{?[A-Za-z0-9_]+(?::-[^}]+)?\}?)["']?/, "bounded shell seq"],
      [/\{1\.\.([2-9]|[1-9][0-9]+)\}/, "bounded shell brace range"],
      [/\bfor\s+\w+\s+in\s+(?:[0-9]+\s+)+([0-9]+)\b/, "bounded shell list"],
      [
        /(?:^|[\s[])(?:-le|-lt|-ge|-gt)\s+["']?([2-9]|[1-9][0-9]+|\$\{?[A-Za-z0-9_]+(?::-[^}]+)?\}?)["']?/,
        "shell counter cap",
      ],
      [
        /\(\(\s*(?:[^;)]*;\s*)?\w+\s*<=?\s*([2-9]|[1-9][0-9]+|\$?\{?[A-Za-z0-9_]+(?::-[^}]+)?\}?)\s*(?:;[^)]*)?\)\)/,
        "shell arithmetic cap",
      ],
    ];
    for (const [pattern, label] of shellHeaderPatterns) {
      const match = cleanHeader.match(pattern);
      const resolved = resolveShellCapValue(match?.[1], shellCapValues);
      if (match && isValidBoundValue(resolved)) {
        bounded = true;
        boundSignal = match[1] ? `${label}=${match[1].trim()}` : label;
        break;
      }
    }
    if (!bounded) {
      // Allow explicit loop-exit counter guards in body: `if [ "$iter" -ge "$MAX" ]; then break`
      const exitGuard = snippet.match(
        /\b(?:i|iter|iteration|count|attempt|retry|retries|step|turn)\b[^;\n]{0,30}(?:-ge|-gt|>=|>)[^;\n]{0,30}([2-9]|[1-9][0-9]+|\$\{?[A-Za-z0-9_]+(?::-[^}]+)?\}?)[^;\n]{0,40}\b(?:break|exit)\b/i,
      );
      const resolvedExit = resolveShellCapValue(exitGuard?.[1], shellCapValues);
      if (exitGuard && isValidBoundValue(resolvedExit)) {
        bounded = true;
        boundSignal = `shell exit guard=${exitGuard[1]!.trim()}`;
      }
    }
  }

  // For imperative loops, check the loop header itself for bounded for-counter / countdown / range(...) / while-counter
  const isInfiniteImperativeHeader =
    mode === "loop" &&
    Boolean(
      loopHeader &&
      /(?:^\s*while\s*\(\s*(?:true|1)\s*\)|^\s*while\s+(?:True|1)\s*:|^\s*for\s*\(\s*;\s*;\s*\))/i.test(
        loopHeader,
      ),
    );
  if (!bounded && mode === "loop" && loopHeader) {
    const forCap = loopHeader.match(
      /\bfor\s*\([^;]*;\s*[^;]*(?:<=|<)\s*(-?[0-9]+|[A-Za-z0-9_.]+)\s*;/,
    );
    const forCountdown = loopHeader.match(
      /\bfor\s*\(\s*(?:let|var|int)?\s*\w+\s*=\s*([2-9]|[1-9][0-9]+|[A-Z][A-Z0-9_]+)\s*;[^;]*(?:>|>=)\s*0\s*;[^)]*(?:--|-=)/,
    );
    const whileCap =
      loopHeader.match(
        /\bwhile\s*(?:\(\s*|\s+)[A-Za-z_][A-Za-z0-9_.]*\s*(?:<=|<)\s*([2-9]|[1-9][0-9]+|[A-Za-z0-9_.]*(?:max|limit|cap|budget)[A-Za-z0-9_]*)/i,
      ) ??
      loopHeader.match(
        /\bwhile\s*(?:\(\s*|\s+)[A-Za-z_][A-Za-z0-9_.]*\s*(?:<=|<)\s*([A-Z][A-Z0-9_]{2,})\b/,
      );
    const pyRangeMatch = loopHeader.match(/\bfor\s+[a-zA-Z_]\w*\s+in\s+range\s*\(/);
    const pyRangeBlock =
      pyRangeMatch && pyRangeMatch.index !== undefined
        ? extractBalancedBlock(
            loopHeader,
            pyRangeMatch.index + pyRangeMatch[0].length - 1,
            "(",
            ")",
            200,
            "python",
          )
        : null;
    if (forCap && isValidBoundValue(forCap[1])) {
      bounded = true;
      boundSignal = `bounded for-loop=${forCap[1]!.trim()}`;
    } else if (forCountdown && isValidBoundValue(forCountdown[1])) {
      bounded = true;
      boundSignal = `bounded countdown=${forCountdown[1]!.trim()}`;
    } else if (whileCap && isValidBoundValue(whileCap[1])) {
      bounded = true;
      boundSignal = `bounded while-loop=${whileCap[1]!.trim()}`;
    } else if (pyRangeBlock && isValidBoundValue(pyRangeBlock.inner)) {
      bounded = true;
      boundSignal = `bounded range(${pyRangeBlock.inner.trim()})`;
    }
  }

  // Shell loops never fall through to generic assignment patterns; infinite `while (true)` / `while True:`
  // imperative loops also require an actual comparison / runtime limit guard (not a bare assignment).
  if (!bounded && mode !== "shell") {
    const activePatterns = isInfiniteImperativeHeader
      ? boundPatterns.filter(
          ([, label]) =>
            label === "iteration cap" ||
            label === "bounded batch cursor" ||
            label === "RemainingSteps" ||
            label === "UsageLimits" ||
            label === "MaxMessageTermination" ||
            label === "stopWhen(stepCountIs)" ||
            label === "stepCountIs" ||
            label === "AbortSignal.timeout",
        )
      : boundPatterns;
    for (const [pattern, label] of activePatterns) {
      const globalRe = new RegExp(
        pattern.source,
        pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
      );
      for (const match of snippet.matchAll(globalRe)) {
        const value = match[1] ?? match[2];
        if (!isValidBoundValue(value)) continue;
        bounded = true;
        boundSignal = value ? `${label}=${value.trim()}` : label;
        break;
      }
      if (bounded) break;
    }
  }

  // Separate live code tokens from string literal/heredoc prose so natural-language LLM system prompts
  // (e.g. "check if pytest or eslint would pass; no human-in-the-loop required") NEVER falsely trigger
  // programmatic backpressure or HITL gates!
  const codeOnlySnippet = maskCommentsAndStrings(rawSnippet, effectiveLang, true);
  // Extract ONLY argument blocks of actual exec/spawn/subprocess calls and verification command constants
  // so `regex.exec(...)` or `subprocess.run(["git", "status"])` never unmask unrelated LLM prompt strings!
  const extractExecCommandCorpus = (codeMasked: string, commentMasked: string): string => {
    const chunks: string[] = [];
    const execCallRe =
      /(?:\b(?:execSync|execFileSync|execFile|execAsync|spawnSync|spawn|subprocess\.(?:run|Popen|check_call|check_output|call)|os\.system|runBackpressure|verifyTests|verifyBuild)\s*\(|(?<!\.)\bexec\s*\()/g;
    for (const m of codeMasked.matchAll(execCallRe)) {
      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const balanced = extractBalancedBlock(commentMasked, openIdx, "(", ")", 1200, effectiveLang);
      if (balanced) chunks.push(balanced.inner);
    }
    const constRe =
      /\b(?:BACKPRESSURE_CMD|VERIFY_CMD|DEFAULT_BACKPRESSURE_CMD|testCmd|typecheckCmd|lintCmd)\b[^\n;]{0,260}/g;
    for (const m of commentMasked.matchAll(constRe)) {
      chunks.push(m[0]);
    }
    return chunks.join("\n");
  };
  const cmdTarget =
    mode === "shell"
      ? codeOnlySnippet
      : mode === "hook"
        ? snippet
        : `${codeOnlySnippet}\n${extractExecCommandCorpus(codeOnlySnippet, snippet)}`;

  const backpressureSignals: string[] = [];
  if (
    /\b(?:pytest|vitest|jest|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|cargo\s+test|go\s+test|xctest|unittest)\b/i.test(
      cmdTarget,
    )
  ) {
    backpressureSignals.push("test-suite");
  }
  if (
    /\b(?:tsc\b|typecheck|mypy|pyright|cargo\s+check|go\s+vet|swift\s+build|pnpm\s+(?:run\s+)?typecheck)\b/i.test(
      cmdTarget,
    )
  ) {
    backpressureSignals.push("typecheck");
  }
  if (
    /\b(?:eslint|oxlint|ruff|flake8|clippy|golangci-lint|vp\s+lint|pnpm\s+(?:run\s+)?lint)\b/i.test(
      cmdTarget,
    )
  ) {
    backpressureSignals.push("linter");
  }
  if (
    /(?:\b(?:with_structured_output|output_type|response_format|EvaluationResult|EvaluatorResult)\b|\b(?:score\s*>=|verdict\s*[:=]))/i.test(
      codeOnlySnippet,
    )
  ) {
    backpressureSignals.push("structured-evaluator");
  }
  if (
    /(?:\bexit\s+2\b|\b(?:process|sys)\.exit\s*\(\s*2\s*\)|\bprocess\.exitCode\s*=\s*2\b|\bSystemExit\s*\(\s*2\s*\)|\b(?:runBackpressure|BACKPRESSURE_CMD|verifyBuild|verifyTests)\b)/i.test(
      effectiveLang === "shell" ? snippet : codeOnlySnippet,
    )
  ) {
    backpressureSignals.push("verification-gate");
  }

  const hasHitlGate =
    /(?:\binterrupt(?:_before|_after)?\s*[:=(]|\b(?:requireToolApproval|requestApproval|human_in_the_loop|humanInTheLoop|confirmAction|ask_user|AskUserQuestion)\b)/i.test(
      codeOnlySnippet,
    );

  let exitCondition: string | undefined;
  const exitMatch =
    snippet.match(
      /(?:<promise>[^<]+<\/promise>|\b(?:is_approved|approved|passed|converged|GOAL_COMPLETE|stop_hook_active)\b)/,
    ) ?? snippet.match(/\b(?:if\s+[^;\n]+(?:break|return\s+END))\b/);
  if (exitMatch) {
    exitCondition = exitMatch[0].trim().slice(0, 80);
  }

  return {
    bounded,
    ...(boundSignal ? { boundSignal } : {}),
    hasBackpressure: backpressureSignals.length > 0,
    backpressureSignals,
    hasHitlGate,
    ...(exitCondition ? { exitCondition } : {}),
  };
}

/**
 * Tarjan's Strongly Connected Components (SCC) algorithm.
 * Returns every SCC that represents a real cycle (either >1 node or a self-loop).
 */
export function findGraphCycles(
  nodeIds: readonly string[],
  edges: readonly { source: string; target: string }[],
): string[][] {
  const adjacency = new Map<string, string[]>();
  const selfLoops = new Set<string>();
  for (const id of nodeIds) {
    adjacency.set(id, []);
  }
  for (const edge of edges) {
    if (!adjacency.has(edge.source) || !adjacency.has(edge.target)) continue;
    adjacency.get(edge.source)!.push(edge.target);
    if (edge.source === edge.target) {
      selfLoops.add(edge.source);
    }
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cycles: string[][] = [];

  const strongConnect = (v: string) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1 || (component.length === 1 && selfLoops.has(component[0]!))) {
        cycles.push(component.toReversed());
      }
    }
  };

  for (const id of nodeIds) {
    if (!indices.has(id)) {
      strongConnect(id);
    }
  }
  return cycles;
}

interface MutableNode {
  id: string;
  kind: AgenticNodeKind;
  label: string;
  subtitle?: string;
  description?: string;
  filePath?: string;
  line?: number;
  framework?: string;
  scope?: AgenticNodeScope;
  globs?: string[];
  parentGraphId?: string;
  lines?: number;
  estimatedTokens?: number;
  scriptCount?: number;
  referenceCount?: number;
  loopMeta?: AgenticLoopMeta;
  tags: Set<string>;
  excerpt?: string;
  contentHash?: string;
  findingIds: Set<string>;
}

interface MutableEdge {
  id: string;
  source: string;
  target: string;
  kind: AgenticEdgeKind;
  label?: string;
  isCycle: boolean;
  condition?: string;
}

class GraphBuilder {
  readonly nodes = new Map<string, MutableNode>();
  readonly edges = new Map<string, MutableEdge>();
  readonly loops: AgenticLoopSummary[] = [];
  readonly findings: AgenticFinding[] = [];
  readonly frameworks = new Set<string>();

  addNode(input: {
    id: string;
    kind: AgenticNodeKind;
    label: string;
    subtitle?: string;
    description?: string;
    filePath?: string;
    line?: number;
    framework?: string;
    scope?: AgenticNodeScope;
    globs?: string[];
    parentGraphId?: string;
    lines?: number;
    estimatedTokens?: number;
    scriptCount?: number;
    referenceCount?: number;
    loopMeta?: AgenticLoopMeta;
    tags?: string[];
    excerpt?: string;
    contentHash?: string;
  }): MutableNode {
    const existing = this.nodes.get(input.id);
    if (existing) {
      if (input.framework) {
        existing.framework = input.framework;
        this.frameworks.add(input.framework);
      }
      if (input.description && !existing.description) existing.description = input.description;
      if (input.excerpt && !existing.excerpt) existing.excerpt = input.excerpt;
      if (input.loopMeta) existing.loopMeta = input.loopMeta;
      for (const tag of input.tags ?? []) existing.tags.add(tag);
      return existing;
    }
    if (input.framework) this.frameworks.add(input.framework);
    const node: MutableNode = {
      id: input.id,
      kind: input.kind,
      label: input.label,
      ...(input.subtitle ? { subtitle: input.subtitle } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.filePath ? { filePath: input.filePath } : {}),
      ...(input.line ? { line: input.line } : {}),
      ...(input.framework ? { framework: input.framework } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.globs && input.globs.length > 0 ? { globs: input.globs } : {}),
      ...(input.parentGraphId ? { parentGraphId: input.parentGraphId } : {}),
      ...(input.lines !== undefined ? { lines: input.lines } : {}),
      ...(input.estimatedTokens !== undefined ? { estimatedTokens: input.estimatedTokens } : {}),
      ...(input.scriptCount !== undefined ? { scriptCount: input.scriptCount } : {}),
      ...(input.referenceCount !== undefined ? { referenceCount: input.referenceCount } : {}),
      ...(input.loopMeta ? { loopMeta: input.loopMeta } : {}),
      tags: new Set(input.tags ?? []),
      ...(input.excerpt ? { excerpt: input.excerpt } : {}),
      ...(input.contentHash ? { contentHash: input.contentHash } : {}),
      findingIds: new Set(),
    };
    this.nodes.set(node.id, node);
    return node;
  }

  addEdge(input: {
    source: string;
    target: string;
    kind: AgenticEdgeKind;
    label?: string;
    isCycle?: boolean;
    condition?: string;
  }): MutableEdge | null {
    if (!this.nodes.has(input.source) || !this.nodes.has(input.target)) {
      return null;
    }
    const id = `${input.source}=>${input.target}:${input.kind}:${input.label ?? ""}`;
    const existing = this.edges.get(id);
    if (existing) {
      if (input.isCycle) existing.isCycle = true;
      return existing;
    }
    const edge: MutableEdge = {
      id,
      source: input.source,
      target: input.target,
      kind: input.kind,
      ...(input.label ? { label: input.label } : {}),
      isCycle: Boolean(input.isCycle),
      ...(input.condition ? { condition: input.condition } : {}),
    };
    this.edges.set(id, edge);
    return edge;
  }

  addFinding(input: {
    code: AgenticFindingCode;
    severity: AgenticFindingSeverity;
    title: string;
    detail: string;
    recommendation: string;
    nodeIds: string[];
    filePath?: string;
    line?: number;
    recommendedPresetId: string;
  }) {
    const id = `finding:${input.code}:${this.findings.length + 1}`;
    const finding: AgenticFinding = {
      id,
      code: input.code,
      severity: input.severity,
      title: input.title,
      detail: input.detail,
      recommendation: input.recommendation,
      nodeIds: input.nodeIds,
      ...(input.filePath ? { filePath: input.filePath } : {}),
      ...(input.line ? { line: input.line } : {}),
      recommendedPresetId: input.recommendedPresetId,
    };
    this.findings.push(finding);
    for (const nodeId of input.nodeIds) {
      this.nodes.get(nodeId)?.findingIds.add(id);
    }
  }
}

const collectWorkspaceFiles = Effect.fn("AgenticGraphScanner.collectWorkspaceFiles")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
) {
  const files: ScannedFile[] = [];
  let truncated = false;

  // Two-tier priority BFS: completely drain PRIORITY_DIRS subtrees (`.agents`, `.claude`,
  // `.cursor`, `.github`, etc.) before general code directories so deep skills/rules are never
  // truncated behind thousands of `src/` files.
  const priorityQueue: Array<{ dir: string; depth: number; isPriority: boolean }> = [
    { dir: root, depth: 0, isPriority: false },
  ];
  const generalQueue: Array<{ dir: string; depth: number; isPriority: boolean }> = [];
  let priorityHead = 0;
  let generalHead = 0;

  const realRoot = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => root));
  const visitedRealDirs = new Set<string>([realRoot]);

  while (
    (priorityHead < priorityQueue.length || generalHead < generalQueue.length) &&
    files.length < MAX_FILES_SCANNED
  ) {
    const current =
      priorityHead < priorityQueue.length
        ? priorityQueue[priorityHead++]!
        : generalQueue[generalHead++]!;
    if (current.depth > MAX_SCAN_DEPTH) continue;
    const names = yield* fs
      .readDirectory(current.dir)
      .pipe(Effect.orElseSucceed(() => [] as string[]));
    // Skip any nested git worktree checkout inside the workspace regardless of directory name.
    if (current.depth > 0 && names.includes(".git")) {
      const dotGitPath = path.join(current.dir, ".git");
      const dotGitInfo = yield* fs.stat(dotGitPath).pipe(Effect.orElseSucceed(() => null));
      if (dotGitInfo?.type === "File") {
        const dotGitText = yield* fs
          .readFileString(dotGitPath)
          .pipe(Effect.orElseSucceed(() => ""));
        if (/^\s*gitdir:\s*.*[/\\]worktrees[/\\]/im.test(dotGitText)) {
          continue;
        }
      }
    }
    const sortedNames = [...names].sort((a, b) => {
      const aPri = PRIORITY_DIRS.has(a) || ALWAYS_ON_RULE_FILENAMES.has(a) ? 0 : 1;
      const bPri = PRIORITY_DIRS.has(a) || ALWAYS_ON_RULE_FILENAMES.has(b) ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return a.localeCompare(b);
    });
    const nextPriorityDirs: Array<{ dir: string; depth: number; isPriority: boolean }> = [];
    const nextGeneralDirs: Array<{ dir: string; depth: number; isPriority: boolean }> = [];
    for (const entryName of sortedNames) {
      if (files.length >= MAX_FILES_SCANNED) {
        truncated = true;
        break;
      }
      if (IGNORED_DIRS.has(entryName)) continue;
      const absolutePath = path.join(current.dir, entryName);
      const relativePath = toPosixPath(path.relative(root, absolutePath), path.sep);
      if (/(?:^|\/)\.?worktrees?(?:\/|$)/i.test(relativePath)) continue;
      // Enforce realPath containment so symlinks pointing outside the workspace or forming cycles are never read
      const realEntry = yield* fs.realPath(absolutePath).pipe(Effect.orElseSucceed(() => null));
      if (!realEntry) continue;
      const relReal = path.relative(realRoot, realEntry);
      if (isRelativeOutsideRoot(relReal, path.isAbsolute)) continue;
      const info = yield* fs.stat(absolutePath).pipe(Effect.orElseSucceed(() => null));
      if (!info || info.type === "SymbolicLink") continue;
      if (info.type === "Directory") {
        if (visitedRealDirs.has(realEntry)) continue;
        visitedRealDirs.add(realEntry);
        const childIsPriority = current.isPriority || PRIORITY_DIRS.has(entryName);
        const nextItem = {
          dir: absolutePath,
          depth: current.depth + 1,
          isPriority: childIsPriority,
        };
        if (childIsPriority) nextPriorityDirs.push(nextItem);
        else nextGeneralDirs.push(nextItem);
      } else if (info.type === "File") {
        const ext = path.extname(entryName).toLowerCase();
        files.push({
          relativePath,
          absolutePath,
          name: entryName,
          ext,
        });
      }
    }
    for (const nextDir of nextPriorityDirs) priorityQueue.push(nextDir);
    for (const nextDir of nextGeneralDirs) generalQueue.push(nextDir);
  }
  if (
    (priorityHead < priorityQueue.length || generalHead < generalQueue.length) &&
    files.length >= MAX_FILES_SCANNED
  ) {
    truncated = true;
  }

  return { files, truncated };
});

const safeReadText = Effect.fn("AgenticGraphScanner.safeReadText")(function* (
  fs: FileSystem.FileSystem,
  absolutePath: string,
) {
  const info = yield* fs.stat(absolutePath).pipe(Effect.orElseSucceed(() => null));
  if (!info || Number(info.size) > MAX_FILE_BYTES) return null;
  return yield* fs.readFileString(absolutePath).pipe(Effect.orElseSucceed(() => null));
});

function classifyRuleFramework(relativePath: string, fileName: string): string {
  const lower = relativePath.toLowerCase();
  if (lower.includes(".cursor/") || fileName === ".cursorrules") return "Cursor";
  if (fileName === "CLAUDE.md" || fileName === "CLAUDE.local.md" || lower.includes(".claude/")) {
    return "Claude Code";
  }
  if (fileName === "GEMINI.md" || lower.includes(".gemini/")) return "Gemini";
  if (lower.includes("copilot") || lower.includes(".github/instructions/")) return "GitHub Copilot";
  if (fileName === ".windsurfrules") return "Windsurf";
  if (fileName === ".clinerules") return "Cline";
  return "AGENTS.md";
}

function classifySkillEcosystem(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  if (/(?:^|\/)\.claude\//.test(lower)) return "Claude Code";
  if (/(?:^|\/)\.cursor\//.test(lower)) return "Cursor";
  if (/(?:^|\/)\.codex\//.test(lower)) return "Codex";
  if (/(?:^|\/)\.gemini\//.test(lower)) return "Gemini";
  if (/(?:^|\/)\.github\//.test(lower)) return "GitHub Copilot";
  if (/(?:^|\/)\.windsurf\//.test(lower)) return "Windsurf";
  if (/(?:^|\/)\.opencode\//.test(lower)) return "OpenCode";
  if (/(?:^|\/)\.roo\//.test(lower)) return "Roo Code";
  if (/(?:^|\/)\.cline\//.test(lower)) return "Cline";
  if (/(?:^|\/)\.kiro\//.test(lower)) return "Kiro";
  if (/(?:^|\/)\.cinderdeck\//.test(lower)) return "Cinderdeck";
  if (/(?:^|\/)\.agents\//.test(lower)) return "Agent Skills";
  return "Agent Skills";
}

function isIdeSkillFile(file: ScannedFile): boolean {
  if (file.name !== "SKILL.md") return false;
  if (
    isTestOrFixturePath(file.relativePath) ||
    /(?:^|\/)(?:templates?|examples?|evals|samples?|bundled)\//i.test(file.relativePath)
  ) {
    return false;
  }
  return /(?:^|\/)\.(?:agents|claude|cursor|codex|gemini|github|windsurf|opencode|roo|cline|kiro|cinderdeck)\/skills\/.+\/SKILL\.md$/i.test(
    file.relativePath,
  );
}

function isRuleFile(file: ScannedFile): boolean {
  if (ALWAYS_ON_RULE_FILENAMES.has(file.name)) return true;
  if (
    /(?:^|\/)\.cursor\/rules\/(?:.+\/)?[^/]+\.(?:mdc|md)$/i.test(file.relativePath) ||
    /(?:^|\/)\.github\/instructions\/(?:.+\/)?[^/]+\.instructions\.md$/i.test(file.relativePath) ||
    /(?:^|\/)\.claude\/rules\/(?:.+\/)?[^/]+\.md$/i.test(file.relativePath)
  ) {
    return true;
  }
  return false;
}

function isAgentFile(file: ScannedFile): boolean {
  return /(?:^|\/)\.(?:claude|agents|cursor|gemini|codex)\/agents\/(?:.+\/)?[^/]+\.(?:md|yaml|yml|json)$/i.test(
    file.relativePath,
  );
}

function isCommandOrPromptWorkflowFile(file: ScannedFile): boolean {
  return (
    /(?:^|\/)\.(?:claude|cursor|agents)\/(?:commands|workflows)\/(?:.+\/)?[^/]+\.md$/i.test(
      file.relativePath,
    ) || /(?:^|\/)\.github\/prompts\/(?:.+\/)?[^/]+\.prompt\.md$/i.test(file.relativePath)
  );
}

function isHooksConfigFile(file: ScannedFile): boolean {
  return (
    /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/i.test(file.relativePath) ||
    /(?:^|\/)\.cursor\/hooks\.json$/i.test(file.relativePath)
  );
}

function isMcpConfigFile(file: ScannedFile): boolean {
  if (MCP_FILENAMES.has(file.name)) return true;
  return (
    /(?:^|\/)\.(?:cursor|vscode|claude|roo)\/mcp\.json$/i.test(file.relativePath) ||
    /(?:^|\/)\.windsurf\/mcp_config\.json$/i.test(file.relativePath) ||
    /(?:^|\/)opencode\.json$/i.test(file.relativePath) ||
    /(?:^|\/)\.vscode\/settings\.json$/i.test(file.relativePath) ||
    /(?:^|\/)\.gemini\/settings\.json$/i.test(file.relativePath) ||
    /(?:^|\/)\.codex\/config\.toml$/i.test(file.relativePath)
  );
}

function isCinderdeckWorkflowToml(file: ScannedFile): boolean {
  if (file.ext !== ".toml") return false;
  return (
    file.name === "cinderdeck.toml" || /(?:^|\/)\.cinderdeck\/[^/]+\.toml$/i.test(file.relativePath)
  );
}

function isTestOrFixturePath(relativePath: string): boolean {
  return /(?:^|\/)(?:__tests__|fixtures|__fixtures__|mocks|__mocks__|testkit)\/|\.(?:test|spec)\.[jt]sx?$|_test\.py$|test_[^/]+\.py$/i.test(
    relativePath,
  );
}

function parseCinderdeckTomlWorkflows(
  builder: GraphBuilder,
  file: ScannedFile,
  content: string,
  includePreview: boolean,
) {
  const workflowSectionRegex =
    /^\[workflows\.([A-Za-z0-9_-]+)\][^\r\n]*\r?\n([\s\S]*?)(?=\r?\n\[|$(?![\s\S]))/gm;
  let match: RegExpExecArray | null;
  while ((match = workflowSectionRegex.exec(content)) !== null) {
    const workflowName = match[1]!;
    const body = match[2] ?? "";
    const stepsMatch = body.match(/steps\s*=\s*\[([\s\S]*?)\]/);
    const steps = stepsMatch
      ? [...stepsMatch[1]!.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!)
      : [];
    const line = lineNumberAt(content, match.index);
    const workflowId = `workflow:${slugify(file.relativePath)}:${slugify(workflowName)}`;
    builder.addNode({
      id: workflowId,
      kind: "workflow",
      label: workflowName,
      subtitle: `${steps.length} step${steps.length === 1 ? "" : "s"}`,
      description: steps.length > 0 ? `Steps: ${steps.join(" → ")}` : "Workspace workflow",
      filePath: file.relativePath,
      line,
      framework: "Cinderdeck Workflows",
      scope: "on-demand",
      lines: countLines(match[0]),
      estimatedTokens: estimateTokens(match[0]),
      tags: ["workflow", "toml"],
      ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
    });

    let prevStepId: string | null = null;
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;
      const stepId = `graph-node:${workflowId}:step-${i}:${slugify(step)}`;
      builder.addNode({
        id: stepId,
        kind: "graph-node",
        label: step,
        subtitle: `Step ${i + 1}`,
        filePath: file.relativePath,
        line,
        framework: "Cinderdeck Workflows",
        parentGraphId: workflowId,
        tags: ["workflow-step"],
      });
      if (i === 0) {
        builder.addEdge({ source: workflowId, target: stepId, kind: "flow", label: "start" });
      }
      if (prevStepId) {
        builder.addEdge({ source: prevStepId, target: stepId, kind: "flow" });
      }
      prevStepId = stepId;
    }
  }
}

function isRelativeOutsideRoot(rel: string, isAbsolute: (p: string) => boolean): boolean {
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

function extractReferencedScriptPath(command: string): string | null {
  // Expand official Claude Code / shell workspace-relative variables (including `"$CLAUDE_PROJECT_DIR"/script.mjs`)
  const normalized = command
    .replace(/["']?\$\{?CLAUDE_PROJECT_DIR\}?["']?\//g, "")
    .replace(/["']?\$\{?PWD\}?["']?\//g, "");
  const match = normalized.match(
    /(?:^|\s)(?:(?:node|tsx|ts-node|bun|deno|python3?|bash|sh|zsh)\s+(?:-[A-Za-z]+\s+)*)?["']?(\.?\/?(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:m?js|cjs|ts|py|sh|bash|zsh))["']?(?:[\s;|&)]|$)/,
  );
  const candidate = match?.[1]?.trim();
  if (!candidate || candidate.startsWith("http")) return null;
  return candidate.replace(/^\.\//, "");
}

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const parseHooksJson = Effect.fn("AgenticGraphScanner.parseHooksJson")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  workspaceRoot: string,
  builder: GraphBuilder,
  file: ScannedFile,
  content: string,
  includePreview: boolean,
) {
  const parsed = yield* decodeUnknownJson(sanitizeJsonc(content)).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (!parsed || typeof parsed !== "object") return;
  const hooksObj = (parsed as { hooks?: unknown }).hooks;
  if (!hooksObj || typeof hooksObj !== "object") return;

  const realWorkspaceRoot = yield* fs
    .realPath(workspaceRoot)
    .pipe(Effect.orElseSucceed(() => workspaceRoot));
  const framework = file.relativePath.includes(".cursor") ? "Cursor" : "Claude Code";

  for (const [eventName, entries] of Object.entries(hooksObj as Record<string, unknown>)) {
    const entryList = Array.isArray(entries) ? entries : [entries];
    let index = 0;
    for (const entry of entryList) {
      if (!entry || typeof entry !== "object") continue;
      const matcher =
        typeof (entry as { matcher?: unknown }).matcher === "string"
          ? (entry as { matcher: string }).matcher
          : undefined;
      const innerHooks = Array.isArray((entry as { hooks?: unknown }).hooks)
        ? (entry as { hooks: unknown[] }).hooks
        : [entry];
      for (const hookDef of innerHooks) {
        if (!hookDef || typeof hookDef !== "object") continue;
        const command =
          typeof (hookDef as { command?: unknown }).command === "string"
            ? (hookDef as { command: string }).command
            : typeof (hookDef as { prompt?: unknown }).prompt === "string"
              ? (hookDef as { prompt: string }).prompt
              : undefined;
        if (!command) continue;
        index += 1;
        const hookId = `hook:${slugify(file.relativePath)}:${slugify(eventName)}:${index}`;

        // Follow local script paths referenced in hook commands (enforce realPath workspace containment to block symlink escape)
        let scriptContent = "";
        let resolvedScriptRel: string | undefined;
        const scriptRef = extractReferencedScriptPath(command);
        if (scriptRef) {
          const candidateAbs = path.resolve(workspaceRoot, scriptRef);
          const relToRoot = path.relative(workspaceRoot, candidateAbs);
          if (relToRoot && !isRelativeOutsideRoot(relToRoot, path.isAbsolute)) {
            const realCandidate = yield* fs
              .realPath(candidateAbs)
              .pipe(Effect.orElseSucceed(() => null));
            if (realCandidate) {
              const realRel = path.relative(realWorkspaceRoot, realCandidate);
              if (realRel && !isRelativeOutsideRoot(realRel, path.isAbsolute)) {
                const read = yield* safeReadText(fs, realCandidate);
                if (read !== null) {
                  scriptContent = read;
                  resolvedScriptRel = toPosixPath(relToRoot, path.sep);
                }
              }
            }
          }
        }

        // Inspect command as shell and referenced script in its own extension language (never corrupting URLs or JS #private fields)
        const cmdGuardrails = inspectGuardrails(command, "hook", undefined, "shell");
        const scriptExt = resolvedScriptRel ? path.extname(resolvedScriptRel).toLowerCase() : "";
        const scriptLang: SourceLang =
          scriptExt === ".py"
            ? "python"
            : scriptExt === ".sh" || scriptExt === ".bash" || scriptExt === ".zsh"
              ? "shell"
              : "js";
        const scriptGuardrails = scriptContent
          ? inspectGuardrails(scriptContent, "hook", undefined, scriptLang)
          : null;
        const mergedSignals = [
          ...new Set([
            ...cmdGuardrails.backpressureSignals,
            ...(scriptGuardrails?.backpressureSignals ?? []),
          ]),
        ];
        const guardrails: GuardrailInspection = {
          bounded: cmdGuardrails.bounded || Boolean(scriptGuardrails?.bounded),
          ...((scriptGuardrails?.boundSignal ?? cmdGuardrails.boundSignal)
            ? { boundSignal: scriptGuardrails?.boundSignal ?? cmdGuardrails.boundSignal }
            : {}),
          hasBackpressure: mergedSignals.length > 0,
          backpressureSignals: mergedSignals,
          hasHitlGate: cmdGuardrails.hasHitlGate || Boolean(scriptGuardrails?.hasHitlGate),
          ...((scriptGuardrails?.exitCondition ?? cmdGuardrails.exitCondition)
            ? { exitCondition: scriptGuardrails?.exitCondition ?? cmdGuardrails.exitCondition }
            : {}),
        };

        const lowerEvent = eventName.toLowerCase();
        const isStopEvent = lowerEvent === "stop" || lowerEvent === "subagentstop";
        const hookType =
          typeof (hookDef as { type?: unknown }).type === "string"
            ? (hookDef as { type: string }).type
            : undefined;
        const cleanCmd = stripCommentsForGuardrailCheck(command, "shell");
        const cleanScript = scriptContent
          ? stripCommentsForGuardrailCheck(scriptContent, scriptLang)
          : "";
        const combinedHookCode = `${cleanCmd}\n${cleanScript}`;
        const hasExplicitBlockSignal =
          /(?:\bexit\s+2\b|\b(?:process|sys)\.exit\s*\(\s*2\s*\)|\bprocess\.exitCode\s*=\s*2\b|\bSystemExit\s*\(\s*2\s*\)|["']?decision["']?\s*:\s*["']block["']|["']?followup_message["']?\s*:|\bstop_hook_active\b)/i.test(
            combinedHookCode,
          );
        const haltsWithoutBlocking =
          /["']?continue["']?\s*:\s*false\b/i.test(combinedHookCode) && !hasExplicitBlockSignal;
        const canBlockOrLoop =
          !haltsWithoutBlocking &&
          (hookType === "prompt" ||
            hookType === "agent" ||
            hasExplicitBlockSignal ||
            guardrails.bounded);
        const isStopLoop = isStopEvent && canBlockOrLoop;
        builder.addNode({
          id: hookId,
          kind: "hook",
          label: matcher ? `${eventName} (${matcher})` : eventName,
          subtitle: command.slice(0, 72),
          description: `Deterministic ${eventName} lifecycle hook executing: ${command}${resolvedScriptRel ? ` (inspected ${resolvedScriptRel})` : ""}`,
          filePath: resolvedScriptRel ?? file.relativePath,
          framework,
          scope: "lifecycle",
          lines: countLines(scriptContent || content),
          estimatedTokens: estimateTokens(scriptContent || command),
          tags: [
            "hook",
            eventName,
            `config:${file.relativePath}`,
            ...(matcher ? [`matcher:${matcher}`] : []),
            ...(isStopLoop ? ["stop-hook"] : []),
          ],
          ...(isStopLoop
            ? {
                loopMeta: {
                  loopKind: "stop-hook-loop",
                  bounded: guardrails.bounded,
                  ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
                  hasBackpressure: guardrails.hasBackpressure,
                  backpressureSignals: guardrails.backpressureSignals,
                  hasHitlGate: guardrails.hasHitlGate,
                  ...(guardrails.exitCondition ? { exitCondition: guardrails.exitCondition } : {}),
                  cycleNodeIds: [hookId],
                },
              }
            : {}),
          ...(includePreview ? { excerpt: makeExcerpt(scriptContent || content) } : {}),
        });

        if (isStopLoop) {
          builder.loops.push({
            id: `loop:${hookId}`,
            nodeId: hookId,
            name: `${eventName} Hook Loop`,
            loopKind: "stop-hook-loop",
            framework,
            filePath: resolvedScriptRel ?? file.relativePath,
            bounded: guardrails.bounded,
            ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
            hasBackpressure: guardrails.hasBackpressure,
            backpressureSignals: guardrails.backpressureSignals,
            hasHitlGate: guardrails.hasHitlGate,
            ...(guardrails.exitCondition ? { exitCondition: guardrails.exitCondition } : {}),
            cyclePath: [eventName, "Agent Turn", eventName],
            severity: !guardrails.bounded
              ? "critical"
              : !guardrails.hasBackpressure
                ? "warning"
                : "healthy",
          });
        }
      }
    }
  }
});

function parseMcpConfig(
  builder: GraphBuilder,
  file: ScannedFile,
  content: string,
  includePreview: boolean,
  workspaceRoot?: string,
) {
  // Support `.codex/config.toml` `[mcp_servers.<name>]` sections (strictly ignoring subtables like `[mcp_servers.docs.env]`)
  if (file.ext === ".toml") {
    const sectionRe =
      /^\[mcp_servers\.("[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\][ \t]*(?:#[^\r\n]*)?\r?\n([\s\S]*?)(?=\r?\n\[|$(?![\s\S]))/gm;
    let m: RegExpExecArray | null;
    while ((m = sectionRe.exec(content)) !== null) {
      const serverName = m[1]!.replace(/^["']|["']$/g, "");
      const body = m[2] ?? "";
      const cmdMatch = body.match(/^\s*command\s*=\s*["']([^"']+)["']/m);
      const urlMatch = body.match(/^\s*(?:url|serverUrl|http_url)\s*=\s*["']([^"']+)["']/m);
      const argsMatch = body.match(/^\s*args\s*=\s*\[([\s\S]*?)\]/m);
      const args = argsMatch
        ? [...argsMatch[1]!.matchAll(/["']([^"']+)["']/g)].map((a) => a[1]!)
        : [];
      const url = urlMatch?.[1];
      const command = cmdMatch?.[1];
      const transport = url ? "http/sse" : "stdio";
      const summary = url ?? (command ? `${command} ${args.join(" ")}`.trim() : "MCP server");
      const line = lineNumberAt(content, m.index);
      const mcpId = `mcp:${slugify(file.relativePath)}:${slugify(serverName)}`;
      builder.addNode({
        id: mcpId,
        kind: "mcp",
        label: serverName,
        subtitle: `${transport} · ${summary.slice(0, 60)}`,
        description: `MCP tool server (${transport}) configured in ${file.relativePath}`,
        filePath: file.relativePath,
        line,
        framework: "MCP",
        scope: "runtime",
        lines: countLines(content),
        estimatedTokens: estimateTokens(m[0]),
        tags: ["mcp", transport],
        ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
      });
    }
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(sanitizeJsonc(content));
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  const record = parsed as Record<string, unknown>;
  const normalizeProjectLookupPath = (p: string) =>
    p
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .replace(/^\/private(\/(?:var|tmp)\/)/, "$1");
  const normalizedWorkspaceRoot = workspaceRoot
    ? normalizeProjectLookupPath(workspaceRoot)
    : undefined;
  let projectEntry: unknown;
  if (
    normalizedWorkspaceRoot &&
    record.projects &&
    typeof record.projects === "object" &&
    !Array.isArray(record.projects)
  ) {
    const projectsMap = record.projects as Record<string, unknown>;
    projectEntry =
      projectsMap[workspaceRoot!] ??
      Object.entries(projectsMap).find(
        ([key]) => normalizeProjectLookupPath(key) === normalizedWorkspaceRoot,
      )?.[1];
  }
  const projectMcpServers =
    projectEntry &&
    typeof projectEntry === "object" &&
    !Array.isArray(projectEntry) &&
    (projectEntry as Record<string, unknown>).mcpServers &&
    typeof (projectEntry as Record<string, unknown>).mcpServers === "object"
      ? ((projectEntry as Record<string, unknown>).mcpServers as Record<string, unknown>)
      : null;
  const vscodeMcpRecord =
    record.mcp && typeof record.mcp === "object" && !Array.isArray(record.mcp)
      ? (record.mcp as Record<string, unknown>)
      : null;
  const vscodeMcpServers =
    vscodeMcpRecord?.servers && typeof vscodeMcpRecord.servers === "object"
      ? (vscodeMcpRecord.servers as Record<string, unknown>)
      : null;
  const opencodeMcpServers =
    /(?:^|\/)opencode\.json$/i.test(file.relativePath) &&
    record.mcp &&
    typeof record.mcp === "object" &&
    !Array.isArray(record.mcp) &&
    !vscodeMcpServers
      ? (record.mcp as Record<string, unknown>)
      : null;
  const servers =
    (record.mcpServers && typeof record.mcpServers === "object"
      ? (record.mcpServers as Record<string, unknown>)
      : null) ??
    (record.servers && typeof record.servers === "object"
      ? (record.servers as Record<string, unknown>)
      : null) ??
    vscodeMcpServers ??
    opencodeMcpServers ??
    projectMcpServers;
  if (!servers) return;

  for (const [serverName, rawConfig] of Object.entries(servers)) {
    if (!rawConfig || typeof rawConfig !== "object") continue;
    const cfg = rawConfig as Record<string, unknown>;
    const command = typeof cfg.command === "string" ? cfg.command : undefined;
    const url =
      typeof cfg.url === "string"
        ? cfg.url
        : typeof cfg.serverUrl === "string"
          ? cfg.serverUrl
          : typeof cfg.httpUrl === "string"
            ? cfg.httpUrl
            : undefined;
    const args = Array.isArray(cfg.args)
      ? cfg.args.filter((a): a is string => typeof a === "string")
      : [];
    const transport = url ? "http/sse" : "stdio";
    const summary = url ?? (command ? `${command} ${args.join(" ")}`.trim() : "MCP server");
    const mcpId = `mcp:${slugify(file.relativePath)}:${slugify(serverName)}`;
    builder.addNode({
      id: mcpId,
      kind: "mcp",
      label: serverName,
      subtitle: `${transport} · ${summary.slice(0, 60)}`,
      description: `MCP tool server (${transport}) configured in ${file.relativePath}`,
      filePath: file.relativePath,
      framework: "MCP",
      scope: "runtime",
      lines: countLines(content),
      estimatedTokens: estimateTokens(JSON.stringify(cfg)),
      tags: ["mcp", transport],
      ...(includePreview
        ? { excerpt: makeExcerpt(JSON.stringify({ [serverName]: cfg }, null, 2)) }
        : {}),
    });
  }
}

function computeBfsDepths(
  nodeIds: readonly string[],
  edges: readonly { source: string; target: string }[],
  entryIds: readonly string[],
): Map<string, number> {
  const adjacency = new Map<string, string[]>();
  const inCount = new Map<string, number>();
  for (const id of nodeIds) {
    adjacency.set(id, []);
    inCount.set(id, 0);
  }
  for (const edge of edges) {
    if (!adjacency.has(edge.source) || !adjacency.has(edge.target)) continue;
    adjacency.get(edge.source)!.push(edge.target);
    inCount.set(edge.target, (inCount.get(edge.target) ?? 0) + 1);
  }

  const depths = new Map<string, number>();
  const queue: string[] = [];
  const seeds =
    entryIds.length > 0
      ? entryIds.filter((id) => adjacency.has(id))
      : nodeIds.filter((id) => (inCount.get(id) ?? 0) === 0);
  const initial = seeds.length > 0 ? seeds : nodeIds.slice(0, 1);

  for (const id of initial) {
    if (!depths.has(id)) {
      depths.set(id, 0);
      queue.push(id);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++]!;
    const d = depths.get(curr)!;
    for (const next of adjacency.get(curr) ?? []) {
      if (!depths.has(next)) {
        depths.set(next, d + 1);
        queue.push(next);
      }
    }
  }

  // Visit any remaining disconnected components
  for (const id of nodeIds) {
    if (depths.has(id)) continue;
    depths.set(id, 0);
    queue.push(id);
    while (head < queue.length) {
      const curr = queue[head++]!;
      const d = depths.get(curr)!;
      for (const next of adjacency.get(curr) ?? []) {
        if (!depths.has(next)) {
          depths.set(next, d + 1);
          queue.push(next);
        }
      }
    }
  }
  return depths;
}

/** Resolves referenced handler/router function bodies, uppercase constants, & evaluation schema classes anywhere in the file. */
function collectReferencedSymbolBlocks(
  fullContent: string,
  symbolNames: ReadonlySet<string>,
  isPython: boolean,
): string {
  const chunks: string[] = [];
  const referencedConstants = new Set<string>();
  const referencedSchemas = new Set<string>();
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  for (const sym of symbolNames) {
    const baseName = sym.split(".").pop() ?? sym;
    if (!/^[A-Za-z_]\w*$/.test(baseName)) continue;
    if (isPython) {
      const defRe = new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${escapeRe(baseName)}\\s*\\(`, "m");
      const defMatch = defRe.exec(fullContent);
      if (defMatch && defMatch.index !== undefined) {
        const block = extractPythonIndentedBlock(fullContent, defMatch.index, 16_000);
        const headerLineEnd = fullContent.indexOf("\n", defMatch.index);
        const headerLine =
          headerLineEnd >= 0
            ? fullContent.slice(defMatch.index, headerLineEnd)
            : fullContent.slice(defMatch.index);
        const fullBlock = `${headerLine}\n${block}`;
        chunks.push(fullBlock);
        for (const c of fullBlock.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)) {
          referencedConstants.add(c[1]!);
        }
        for (const s of fullBlock.matchAll(
          /\b([A-Z][A-Za-z0-9_]*(?:Result|Schema|Output|Verdict|Rubric|State))\b/g,
        )) {
          referencedSchemas.add(s[1]!);
        }
      }
    } else {
      const fnRe = new RegExp(
        `(?:async\\s+function\\s+${escapeRe(baseName)}|function\\s+${escapeRe(baseName)}|(?:const|let|var)\\s+${escapeRe(baseName)}\\s*(?::[^=]+)?=)`,
      );
      const fnMatch = fnRe.exec(fullContent);
      if (fnMatch && fnMatch.index !== undefined) {
        let searchFrom = fnMatch.index + fnMatch[0].length;
        // Advance past parameter list `(...)` so inline parameter types like `(s: { ok: boolean }) => ...`
        // never trick brace matching into capturing the type annotation instead of the body.
        const openParenIdx = fullContent.indexOf("(", searchFrom);
        const earlyBraceIdx = fullContent.indexOf("{", searchFrom);
        if (
          openParenIdx >= 0 &&
          openParenIdx - searchFrom < 80 &&
          (earlyBraceIdx < 0 || openParenIdx < earlyBraceIdx)
        ) {
          const paramsBlock = extractBalancedBlock(fullContent, openParenIdx, "(", ")", 800, "js");
          if (paramsBlock) {
            searchFrom = paramsBlock.endIdx;
          }
        }
        // Check for arrow `=>` (which may have either a `{ ... }` block or an expression body)
        const tailSlice = fullContent.slice(searchFrom, searchFrom + 200);
        const arrowRel = tailSlice.indexOf("=>");
        let fullBlock: string | null = null;
        if (arrowRel >= 0) {
          let bodyStart = searchFrom + arrowRel + 2;
          while (bodyStart < fullContent.length && /\s/.test(fullContent[bodyStart]!)) {
            bodyStart += 1;
          }
          if (fullContent[bodyStart] === "{") {
            const balanced = extractBalancedBlock(fullContent, bodyStart, "{", "}", 24_000, "js");
            if (balanced) fullBlock = fullContent.slice(fnMatch.index, balanced.endIdx);
          } else {
            // Expression-bodied arrow function: capture until top-level `;` or newline-terminated statement
            let pDepth = 0;
            let bDepth = 0;
            let sDepth = 0;
            let q: string | null = null;
            let endIdx = Math.min(fullContent.length, bodyStart + 600);
            for (let i = bodyStart; i < endIdx; i += 1) {
              const ch = fullContent[i]!;
              if (q) {
                if (ch === "\\") {
                  i += 1;
                  continue;
                }
                if (ch === q) q = null;
                continue;
              }
              if (ch === "'" || ch === '"' || ch === "`") {
                q = ch;
                continue;
              }
              if (ch === "(") pDepth += 1;
              else if (ch === ")") pDepth -= 1;
              else if (ch === "{") bDepth += 1;
              else if (ch === "}") bDepth -= 1;
              else if (ch === "[") sDepth += 1;
              else if (ch === "]") sDepth -= 1;
              else if (ch === ";" && pDepth === 0 && bDepth === 0 && sDepth === 0) {
                endIdx = i + 1;
                break;
              } else if (
                ch === "\n" &&
                pDepth === 0 &&
                bDepth === 0 &&
                sDepth === 0 &&
                /^\s*(?:$|const\b|let\b|var\b|function\b|async\b|export\b|return\b|if\b)/.test(
                  fullContent.slice(i + 1, i + 40),
                )
              ) {
                endIdx = i;
                break;
              }
            }
            fullBlock = fullContent.slice(fnMatch.index, endIdx);
          }
        } else {
          const braceIdx = fullContent.indexOf("{", searchFrom);
          if (braceIdx >= 0 && braceIdx - searchFrom < 240) {
            const balanced = extractBalancedBlock(fullContent, braceIdx, "{", "}", 24_000, "js");
            if (balanced) fullBlock = fullContent.slice(fnMatch.index, balanced.endIdx);
          }
        }
        if (fullBlock) {
          chunks.push(fullBlock);
          for (const c of fullBlock.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)) {
            referencedConstants.add(c[1]!);
          }
          for (const s of fullBlock.matchAll(
            /\b([A-Z][A-Za-z0-9_]*(?:Result|Schema|Output|Verdict|Rubric|State))\b/g,
          )) {
            referencedSchemas.add(s[1]!);
          }
        }
      }
    }
  }

  // Pull top-level constant declarations referenced by those handlers (e.g. MAX_ITERATIONS = 5, BACKPRESSURE_CMD = "...")
  for (const constName of referencedConstants) {
    const constRe = new RegExp(
      `^[ \\t]*(?:export\\s+)?(?:const\\s+)?${escapeRe(constName)}\\s*(?::[^=]+)?=\\s*[^\\n]+`,
      "m",
    );
    const constMatch = constRe.exec(fullContent);
    if (constMatch) {
      chunks.push(constMatch[0]);
    }
  }

  // Pull referenced evaluation/rubric schema definitions (e.g. class EvaluationResult(BaseModel): ...)
  for (const schemaName of referencedSchemas) {
    if (isPython) {
      const clsRe = new RegExp(`^[ \\t]*class\\s+${escapeRe(schemaName)}\\b[^\\n]*:`, "m");
      const clsMatch = clsRe.exec(fullContent);
      if (clsMatch && clsMatch.index !== undefined) {
        const block = extractPythonIndentedBlock(fullContent, clsMatch.index, 1200);
        chunks.push(`${clsMatch[0]}\n${block}`);
      }
    } else {
      const schemaRe = new RegExp(
        `(?:interface|type|class)\\s+${escapeRe(schemaName)}\\b|const\\s+${escapeRe(schemaName)}\\s*=`,
      );
      const schemaMatch = schemaRe.exec(fullContent);
      if (schemaMatch && schemaMatch.index !== undefined) {
        chunks.push(fullContent.slice(schemaMatch.index, schemaMatch.index + 600));
      }
    }
  }
  return chunks.join("\n");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeLangGraphBoundary(name: string): string {
  if (name === "__start__" || name === "START") return "START";
  if (name === "__end__" || name === "END") return "END";
  return name;
}

function analyzeCodeFile(
  builder: GraphBuilder,
  file: ScannedFile,
  content: string,
  includePreview: boolean,
) {
  const isShell = file.ext === ".sh" || file.ext === ".bash" || file.ext === ".zsh";
  const isPython = file.ext === ".py";
  const isJsx = file.ext === ".tsx" || file.ext === ".jsx";
  const fileLang: SourceLang = isPython ? "python" : isShell ? "shell" : isJsx ? "jsx" : "js";
  const lines = countLines(content);
  // Length-preserving comment/string/regex-masked buffer ensures regex detectors NEVER fire
  // on comments, template strings (like scaffold generators), or regex literals while keeping
  // exact character indices for `content` slicing and `lineNumberAt`.
  const codeMask = isShell ? content : maskCommentsAndStrings(content, fileLang);
  // Comment-only mask preserves string literals (for node/edge name extraction) while blanking
  // comments & standalone Python docstrings so commented-out edges/nodes NEVER produce phantom cycles.
  const commentMask = isShell ? content : maskCommentsOnly(content, fileLang);

  // 1. LangGraph (Python & TypeScript) — multi-graph, symbol resolution above StateGraph, 1-arg add_node, 2-arg/list/dict conditional edges, Command(goto), BFS back-edges
  if (
    !isShell &&
    /\b(?:StateGraph|MessageGraph)\b/.test(codeMask) &&
    /\b(?:add_node|addNode|add_edge|addEdge|add_conditional_edges|addConditionalEdges)\b/.test(
      codeMask,
    )
  ) {
    const declMatches = [
      ...codeMask.matchAll(
        /(?:(?:const|let|var)\s+(\w+)(?:\s*:[^=\n]+)?\s*=\s*new\s+|(\w+)(?:\s*:[^=\n]+)?\s*=\s*)(?:StateGraph|MessageGraph)\b/g,
      ),
    ];
    const hasMultipleGraphs = declMatches.length > 1;
    const varNameCounts = new Map<string, number>();
    for (const m of declMatches) {
      const vn = m[1] ?? m[2] ?? "";
      varNameCounts.set(vn, (varNameCounts.get(vn) ?? 0) + 1);
    }
    const hasUnnamedCtor =
      declMatches.length === 0 && /\b(?:new\s+)?(?:StateGraph|MessageGraph)\s*\(/.test(codeMask);
    const graphDecls =
      declMatches.length > 0
        ? declMatches.map((m, idx) => {
            const varName = m[1] ?? m[2] ?? `${posixBasename(file.name, file.ext)}_${idx + 1}`;
            const startIdx = m.index ?? 0;
            // If another declaration later in the file reuses the same `varName` (e.g. two factory functions
            // both naming their graph `workflow`), bound this slice before the next reuse so calls never collide.
            const nextSameVar = declMatches
              .slice(idx + 1)
              .find((later) => (later[1] ?? later[2]) === varName);
            const endIdx = nextSameVar?.index ?? content.length;
            return {
              varName,
              startIdx,
              endIdx,
              isDuplicateVar: (varNameCounts.get(varName) ?? 0) > 1,
            };
          })
        : hasUnnamedCtor
          ? [
              {
                varName: posixBasename(file.name, file.ext),
                startIdx: 0,
                endIdx: content.length,
                isDuplicateVar: false,
              },
            ]
          : [];

    for (const decl of graphDecls) {
      const graphVar = decl.varName;
      const graphSlice = commentMask.slice(decl.startIdx, decl.endIdx);
      const graphLine = lineNumberAt(content, decl.startIdx);
      const graphId = decl.isDuplicateVar
        ? `graph:langgraph:${slugify(file.relativePath)}:${slugify(graphVar)}:${graphLine}`
        : `graph:langgraph:${slugify(file.relativePath)}:${slugify(graphVar)}`;
      // Extract any fluent chain directly attached to `new StateGraph(...).addNode(...).addEdge(...)`
      // so multi-graph files using fluent TS chains don't drop chained calls.
      let fluentChainPrefix = "";
      if (hasMultipleGraphs) {
        const openCtor = graphSlice.indexOf("(");
        if (openCtor >= 0 && openCtor < 140) {
          const ctorBlock = extractBalancedBlock(graphSlice, openCtor, "(", ")", 4000, fileLang);
          if (ctorBlock) {
            let cursor = ctorBlock.endIdx;
            while (cursor < graphSlice.length) {
              const nextDot = graphSlice.slice(cursor).match(/^\s*\.\s*(\w+)\s*\(/);
              if (!nextDot) break;
              const callOpen = cursor + nextDot[0].length - 1;
              const callBalanced = extractBalancedBlock(
                graphSlice,
                callOpen,
                "(",
                ")",
                2400,
                fileLang,
              );
              if (!callBalanced) break;
              cursor = callBalanced.endIdx;
            }
            if (cursor > ctorBlock.endIdx) {
              fluentChainPrefix = graphSlice.slice(0, cursor);
            }
          }
        }
      }
      // Rewrite fluent chain calls to have `${graphVar}.` receiver prefix so all extractors match uniformly
      const normalizedGraphSlice = fluentChainPrefix
        ? `${fluentChainPrefix.replace(
            /\.\s*(add_node|addNode|add_edge|addEdge|set_entry_point|setEntryPoint|add_conditional_edges|addConditionalEdges|compile)\s*\(/g,
            ` ${graphVar}.$1(`,
          )}${graphSlice.slice(fluentChainPrefix.length)}`
        : graphSlice;
      const receiverPrefix = hasMultipleGraphs ? `\\b${escapeRegExp(graphVar)}\\s*\\.` : `\\.`;

      const nodeNames = new Set<string>();
      const handlerByNode = new Map<string, string>();
      const referencedSymbols = new Set<string>();
      const rawEdges: Array<{
        source: string;
        target: string;
        kind: AgenticEdgeKind;
        label?: string;
      }> = [];
      const graphCallSnippets: string[] = [];

      // 2-arg add_node("name", fn) AND 1-arg add_node(fn) — ignore `lambda`/`async`/`function` keywords as handler names
      const INLINE_FN_KEYWORDS = new Set(["lambda", "async", "function"]);
      for (const m of normalizedGraphSlice.matchAll(
        new RegExp(
          `${receiverPrefix}(?:add_node|addNode)\\s*\\(\\s*(?:["'\`]([^"'\`]+)["'\`]\\s*(?:,\\s*([A-Za-z_][A-Za-z0-9_.]*))?|([A-Za-z_][A-Za-z0-9_]*)\\s*\\))`,
          "g",
        ),
      )) {
        graphCallSnippets.push(m[0]);
        const nodeName = normalizeLangGraphBoundary(m[1] ?? m[3]!);
        const rawHandler = m[2] ?? m[3];
        const handlerFn =
          rawHandler && !INLINE_FN_KEYWORDS.has(rawHandler) ? rawHandler : undefined;
        nodeNames.add(nodeName);
        if (handlerFn) {
          handlerByNode.set(nodeName, handlerFn);
          referencedSymbols.add(handlerFn);
        }
      }
      for (const m of normalizedGraphSlice.matchAll(
        new RegExp(
          `${receiverPrefix}(?:add_edge|addEdge)\\s*\\(\\s*(?:START|["'\`]([^"'\`]+)["'\`])\\s*,\\s*(?:END|["'\`]([^"'\`]+)["'\`])\\s*,?\\s*\\)`,
          "g",
        ),
      )) {
        graphCallSnippets.push(m[0]);
        const src = normalizeLangGraphBoundary(m[1] ?? "START");
        const dst = normalizeLangGraphBoundary(m[2] ?? "END");
        nodeNames.add(src);
        nodeNames.add(dst);
        rawEdges.push({ source: src, target: dst, kind: "flow" });
      }
      // Array fan-in edges: add_edge(["worker_a", "worker_b"], "reduce")
      for (const m of normalizedGraphSlice.matchAll(
        new RegExp(
          `${receiverPrefix}(?:add_edge|addEdge)\\s*\\(\\s*\\[([^\\]]+)\\]\\s*,\\s*(?:END|["'\`]([^"'\`]+)["'\`])\\s*,?\\s*\\)`,
          "g",
        ),
      )) {
        graphCallSnippets.push(m[0]);
        const dst = normalizeLangGraphBoundary(m[2] ?? "END");
        nodeNames.add(dst);
        for (const item of m[1]!.matchAll(/["'`]([^"'`]+)["'`]/g)) {
          const src = normalizeLangGraphBoundary(item[1]!);
          nodeNames.add(src);
          rawEdges.push({ source: src, target: dst, kind: "parallel", label: "fan-in" });
        }
      }
      for (const m of normalizedGraphSlice.matchAll(
        new RegExp(
          `${receiverPrefix}(?:set_entry_point|setEntryPoint)\\s*\\(\\s*["'\`]([^"'\`]+)["'\`]\\s*,?\\s*\\)`,
          "g",
        ),
      )) {
        graphCallSnippets.push(m[0]);
        const dst = normalizeLangGraphBoundary(m[1]!);
        nodeNames.add("START");
        nodeNames.add(dst);
        rawEdges.push({ source: "START", target: dst, kind: "flow", label: "entry" });
      }

      // Conditional edges — balanced outer-call parsing handles dict maps, inline TS arrow routers, target lists, & 2-arg routers
      for (const m of normalizedGraphSlice.matchAll(
        new RegExp(`${receiverPrefix}(?:add_conditional_edges|addConditionalEdges)\\s*\\(`, "g"),
      )) {
        const openIdx = (m.index ?? 0) + m[0].length - 1;
        const balanced = extractBalancedBlock(
          normalizedGraphSlice,
          openIdx,
          "(",
          ")",
          2400,
          fileLang,
        );
        if (!balanced) continue;
        graphCallSnippets.push(balanced.inner);
        const topArgs: string[] = [];
        let argStart = 0;
        let pDepth = 0;
        let bDepth = 0;
        let sDepth = 0;
        let q: string | null = null;
        // Strip comments before splitting arguments so inline commas/apostrophes in comments never corrupt args
        const argStr = stripCommentsForGuardrailCheck(balanced.inner, fileLang);
        for (let i = 0; i < argStr.length; i += 1) {
          const ch = argStr[i]!;
          if (q) {
            if (ch === "\\") {
              i += 1;
              continue;
            }
            if (ch === q) q = null;
            continue;
          }
          if (ch === "'" || ch === '"' || ch === "`") {
            q = ch;
            continue;
          }
          if (ch === "(") pDepth += 1;
          else if (ch === ")") pDepth -= 1;
          else if (ch === "{") bDepth += 1;
          else if (ch === "}") bDepth -= 1;
          else if (ch === "[") sDepth += 1;
          else if (ch === "]") sDepth -= 1;
          else if (ch === "," && pDepth === 0 && bDepth === 0 && sDepth === 0) {
            topArgs.push(argStr.slice(argStart, i).trim());
            argStart = i + 1;
          }
        }
        const tailArg = argStr.slice(argStart).trim();
        if (tailArg) topArgs.push(tailArg);
        if (topArgs.length < 2) continue;

        const rawSrc = topArgs[0]!.replace(/^["'`]|["'`]$/g, "");
        const src = normalizeLangGraphBoundary(rawSrc);
        const routerArg = topArgs[1]!;
        const thirdArg = topArgs[2]?.trim();
        nodeNames.add(src);
        const routerIdent = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(routerArg) ? routerArg : undefined;
        if (routerIdent) referencedSymbols.add(routerIdent);

        if (thirdArg?.startsWith("{") && thirdArg.endsWith("}")) {
          const mappingBody = thirdArg.slice(1, -1);
          for (const pair of mappingBody.matchAll(
            /["'`]?([A-Za-z0-9_.-]+)["'`]?\s*:\s*(END|["'`]([^"'`]+)["'`])/g,
          )) {
            const condLabel = pair[1]!;
            const dst = normalizeLangGraphBoundary(pair[3] ?? pair[2]!);
            nodeNames.add(dst);
            rawEdges.push({ source: src, target: dst, kind: "conditional", label: condLabel });
          }
        } else if (thirdArg?.startsWith("[") && thirdArg.endsWith("]")) {
          const targetList = thirdArg.slice(1, -1);
          const routerBlock = routerIdent
            ? collectReferencedSymbolBlocks(commentMask, new Set([routerIdent]), isPython)
            : routerArg;
          const isParallel =
            (routerIdent !== undefined && /fan_?out|parallel|send/i.test(routerIdent)) ||
            /\bSend\s*\(/.test(routerBlock);
          for (const t of targetList.matchAll(/(END|["'`]([^"'`]+)["'`])/g)) {
            const dst = normalizeLangGraphBoundary(t[2] ?? t[1]!);
            nodeNames.add(dst);
            rawEdges.push({
              source: src,
              target: dst,
              kind: isParallel ? "parallel" : "conditional",
              label: isParallel ? "fan-out" : (routerIdent ?? "route"),
            });
          }
        } else if (routerIdent && /tools?_condition/i.test(routerIdent)) {
          const toolsTarget = nodeNames.has("tools")
            ? "tools"
            : [...nodeNames].find((n) => /tool/i.test(n));
          if (toolsTarget) {
            rawEdges.push({
              source: src,
              target: toolsTarget,
              kind: "conditional",
              label: "tools_condition",
            });
          }
          nodeNames.add("END");
          rawEdges.push({ source: src, target: "END", kind: "conditional", label: "done" });
        } else {
          // 2-arg form (named router or inline arrow): inspect returns, Literal[...], expression arrows, AND Send("target") calls
          const routerBlock = routerIdent
            ? collectReferencedSymbolBlocks(commentMask, new Set([routerIdent]), isPython)
            : routerArg;
          for (const sendCall of routerBlock.matchAll(/\bSend\s*\(\s*["'`]([^"'`]+)["'`]/g)) {
            const dst = normalizeLangGraphBoundary(sendCall[1]!);
            nodeNames.add(dst);
            rawEdges.push({ source: src, target: dst, kind: "parallel", label: "Send" });
          }
          const matchedReturnTargets = new Set<string>();
          const cleanRouter = stripCommentsForGuardrailCheck(routerBlock, fileLang);
          // Match Literal[...] return annotations plus full `return <expr>` statements (including Python & JS/TS ternaries)
          for (const litMatch of cleanRouter.matchAll(/Literal\[([^\]]+)\]/g)) {
            for (const lit of litMatch[1]!.matchAll(/["'`]([^"'`]+)["'`]/g)) {
              const candidate = normalizeLangGraphBoundary(lit[1]!);
              if (nodeNames.has(candidate) || candidate === "END") {
                matchedReturnTargets.add(candidate);
              }
            }
          }
          for (const retStmt of cleanRouter.matchAll(/\breturn\s+([^;\n}]+)/g)) {
            const retExpr = retStmt[1]!;
            if (/\bEND\b/.test(retExpr)) matchedReturnTargets.add("END");
            for (const strLit of retExpr.matchAll(/["'`]([^"'`]+)["'`]/g)) {
              const candidate = normalizeLangGraphBoundary(strLit[1]!);
              if (nodeNames.has(candidate) || candidate === "END") {
                matchedReturnTargets.add(candidate);
              }
            }
          }
          // Handle idiomatic TS expression-bodied arrow routers: `(s) => s.ok ? END : "gen"`
          if (!isPython && matchedReturnTargets.size === 0 && cleanRouter.includes("=>")) {
            const arrowBody = cleanRouter.slice(cleanRouter.indexOf("=>") + 2);
            if (/\bEND\b/.test(arrowBody)) matchedReturnTargets.add("END");
            for (const strLit of arrowBody.matchAll(/["'`]([^"'`]+)["'`]/g)) {
              const candidate = normalizeLangGraphBoundary(strLit[1]!);
              if (nodeNames.has(candidate) || candidate === "END") {
                matchedReturnTargets.add(candidate);
              }
            }
          }
          for (const candidate of matchedReturnTargets) {
            nodeNames.add(candidate);
            rawEdges.push({
              source: src,
              target: candidate,
              kind: "conditional",
              label: routerIdent ?? "route",
            });
          }
        }
      }

      const compiledVars = new Set<string>();
      // Handle fluent TS chains like `const app = new StateGraph(...).addNode(...).compile()`
      if (fluentChainPrefix && /\.\s*compile\s*\(/.test(fluentChainPrefix)) {
        compiledVars.add(graphVar);
      }
      for (const m of normalizedGraphSlice.matchAll(
        new RegExp(
          `(?:(?:const|let|var)\\s+)?(\\w+)(?:\\s*:\\s*[^=\\n]+)?\\s*=\\s*(?:\\w+\\s*)?${receiverPrefix}compile\\s*\\(`,
          "g",
        ),
      )) {
        if (m[1]) compiledVars.add(m[1]);
      }
      for (const m of normalizedGraphSlice.matchAll(
        new RegExp(`${receiverPrefix}compile\\s*\\(`, "g"),
      )) {
        const openIdx = (m.index ?? 0) + m[0].length - 1;
        const balanced = extractBalancedBlock(
          normalizedGraphSlice,
          openIdx,
          "(",
          ")",
          800,
          fileLang,
        );
        if (balanced) graphCallSnippets.push(`compile(${balanced.inner})`);
      }
      // Capture `.invoke(...)` / `.ainvoke(...)` / `.stream(...)` calls scoped to `graphSlice`
      // so duplicate `app` variables in separate factory functions never leak `recursion_limit`.
      for (const appVar of compiledVars) {
        for (const inv of graphSlice.matchAll(
          new RegExp(`\\b${escapeRegExp(appVar)}\\.(?:a?invoke|a?stream)\\s*\\(`, "g"),
        )) {
          const openIdx = (inv.index ?? 0) + inv[0].length - 1;
          const balanced = extractBalancedBlock(graphSlice, openIdx, "(", ")", 800, fileLang);
          if (balanced) graphCallSnippets.push(`invoke(${balanced.inner})`);
        }
      }

      // LangGraph `addNode("x", fn, { ends: ["a", "b"] })` & Python `add_node("x", fn, destinations=("a", "b"))`
      for (const m of normalizedGraphSlice.matchAll(
        new RegExp(`${receiverPrefix}(?:add_node|addNode)\\s*\\(`, "g"),
      )) {
        const openIdx = (m.index ?? 0) + m[0].length - 1;
        const balanced = extractBalancedBlock(
          normalizedGraphSlice,
          openIdx,
          "(",
          ")",
          2000,
          fileLang,
        );
        if (!balanced) continue;
        const nodeNameMatch = balanced.inner.match(/^\s*["'`]([^"'`]+)["'`]/);
        if (!nodeNameMatch) continue;
        const srcNode = normalizeLangGraphBoundary(nodeNameMatch[1]!);
        const destListMatch = balanced.inner.match(
          /\b(?:ends|destinations)\s*[:=]\s*(?:\[([^\]]+)\]|\(([^)]+)\)|\{([^}]+)\})/,
        );
        const destBody = destListMatch?.[1] ?? destListMatch?.[2] ?? destListMatch?.[3];
        if (destBody) {
          for (const dstLit of destBody.matchAll(/(END|["'`]([^"'`]+)["'`])/g)) {
            const dst = normalizeLangGraphBoundary(dstLit[2] ?? dstLit[1]!);
            nodeNames.add(dst);
            rawEdges.push({ source: srcNode, target: dst, kind: "conditional", label: "ends" });
          }
        }
        // Also capture inline `Command(goto=...)` inside inline arrows/lambdas passed directly to `add_node` / `addNode`
        for (const cmd of balanced.inner.matchAll(/\bCommand\s*\(/g)) {
          const cmdOpen = (cmd.index ?? 0) + cmd[0].length - 1;
          const cmdBalanced = extractBalancedBlock(
            balanced.inner,
            cmdOpen,
            "(",
            ")",
            800,
            fileLang,
          );
          if (!cmdBalanced) continue;
          const gotoList = cmdBalanced.inner.match(/\bgoto\s*[:=]\s*\[([^\]]+)\]/);
          if (gotoList) {
            for (const item of gotoList[1]!.matchAll(/(END|["'`]([^"'`]+)["'`])/g)) {
              const dst = normalizeLangGraphBoundary(item[2] ?? item[1]!);
              nodeNames.add(dst);
              rawEdges.push({
                source: srcNode,
                target: dst,
                kind: "conditional",
                label: "Command",
              });
            }
            continue;
          }
          const gotoMatch = cmdBalanced.inner.match(/\bgoto\s*[:=]\s*(END|["'`]([^"'`]+)["'`])/);
          if (gotoMatch) {
            const dst = normalizeLangGraphBoundary(gotoMatch[2] ?? gotoMatch[1]!);
            nodeNames.add(dst);
            rawEdges.push({ source: srcNode, target: dst, kind: "conditional", label: "Command" });
          }
        }
      }

      // Resolve all referenced handler/router bodies + constants declared above StateGraph(...) using commentMask
      const symbolCorpus = collectReferencedSymbolBlocks(commentMask, referencedSymbols, isPython);

      // LangGraph Command(..., goto=...) inside handler bodies (supports single string, END, & list goto=["a", "b"])
      for (const [nodeName, handlerFn] of handlerByNode.entries()) {
        const handlerBody = collectReferencedSymbolBlocks(
          commentMask,
          new Set([handlerFn]),
          isPython,
        );
        for (const cmd of handlerBody.matchAll(/\bCommand\s*\(/g)) {
          const openIdx = (cmd.index ?? 0) + cmd[0].length - 1;
          const balanced = extractBalancedBlock(handlerBody, openIdx, "(", ")", 1200, fileLang);
          if (!balanced) continue;
          const gotoList = balanced.inner.match(/\bgoto\s*[:=]\s*\[([^\]]+)\]/);
          if (gotoList) {
            for (const item of gotoList[1]!.matchAll(/(END|["'`]([^"'`]+)["'`])/g)) {
              const dst = normalizeLangGraphBoundary(item[2] ?? item[1]!);
              nodeNames.add(dst);
              rawEdges.push({
                source: nodeName,
                target: dst,
                kind: "conditional",
                label: "Command",
              });
            }
            continue;
          }
          const gotoMatch = balanced.inner.match(/\bgoto\s*[:=]\s*(END|["'`]([^"'`]+)["'`])/);
          if (gotoMatch) {
            const dst = normalizeLangGraphBoundary(gotoMatch[2] ?? gotoMatch[1]!);
            nodeNames.add(dst);
            rawEdges.push({ source: nodeName, target: dst, kind: "conditional", label: "Command" });
          }
        }
      }

      // LangGraph Send("target", ...) in graph calls or referenced routers
      const scopedGraphText = hasMultipleGraphs
        ? `${symbolCorpus}\n${graphCallSnippets.join("\n")}`
        : `${symbolCorpus}\n${graphSlice}`;
      for (const m of scopedGraphText.matchAll(/\bSend\s*\(\s*["'`]([^"'`]+)["'`]/g)) {
        const dst = normalizeLangGraphBoundary(m[1]!);
        nodeNames.add(dst);
        const alreadyFanOut = rawEdges.some((e) => e.target === dst && e.kind === "parallel");
        if (!alreadyFanOut) {
          rawEdges.push({ source: graphVar, target: dst, kind: "parallel", label: "Send" });
        }
      }

      if (nodeNames.size === 0 && rawEdges.length === 0) continue;

      // Inspect guardrails scoped cleanly to this graph + its referenced handlers/routers/constants
      const graphInspectionCorpus = scopedGraphText;
      const guardrails = inspectGuardrails(graphInspectionCorpus, "graph", undefined, fileLang);
      const hasCheckpointer = /\bcheckpointer\s*[:=]/.test(graphInspectionCorpus);

      builder.addNode({
        id: graphId,
        kind: "graph",
        label: `${graphVar} (LangGraph)`,
        subtitle: `${nodeNames.size} nodes · ${rawEdges.length} edges`,
        description: `Stateful LangGraph orchestration${hasCheckpointer ? " with checkpointer" : ""}`,
        filePath: file.relativePath,
        line: graphLine,
        framework: "LangGraph",
        scope: "runtime",
        lines: countLines(graphSlice),
        estimatedTokens: estimateTokens(graphSlice),
        tags: [
          "langgraph",
          "state-graph",
          ...(hasCheckpointer ? ["checkpointed"] : []),
          ...(guardrails.hasHitlGate ? ["hitl"] : []),
        ],
        ...(includePreview ? { excerpt: makeExcerpt(content, graphLine) } : {}),
      });

      const nodeIdFor = (name: string) => `graph-node:${graphId}:${slugify(name)}`;
      for (const name of nodeNames) {
        if (name === graphVar) continue;
        builder.addNode({
          id: nodeIdFor(name),
          kind: "graph-node",
          label: name,
          subtitle: name === "START" || name === "END" ? "Boundary" : "Graph Node",
          filePath: file.relativePath,
          line: graphLine,
          framework: "LangGraph",
          parentGraphId: graphId,
          tags: [name === "START" || name === "END" ? "boundary" : "node"],
        });
      }

      const graphNodeIds = [...nodeNames].filter((n) => n !== graphVar).map(nodeIdFor);
      const resolvedEdges: Array<{
        source: string;
        target: string;
        kind: AgenticEdgeKind;
        label?: string;
      }> = [];
      for (const edge of rawEdges) {
        const srcId = edge.source === graphVar ? graphId : nodeIdFor(edge.source);
        const dstId = nodeIdFor(edge.target);
        resolvedEdges.push({ ...edge, source: srcId, target: dstId });
      }

      const cycles = findGraphCycles(graphNodeIds, resolvedEdges);
      const sccIndexByNode = new Map<string, number>();
      cycles.forEach((cyc, idx) => {
        for (const id of cyc) sccIndexByNode.set(id, idx);
      });
      const entryNodeIds = nodeNames.has("START") ? [nodeIdFor("START")] : graphNodeIds.slice(0, 1);
      const bfsDepths = computeBfsDepths(graphNodeIds, resolvedEdges, entryNodeIds);

      for (const edge of resolvedEdges) {
        const srcScc = sccIndexByNode.get(edge.source);
        const dstScc = sccIndexByNode.get(edge.target);
        const sameScc = srcScc !== undefined && srcScc === dstScc;
        const srcDepth = bfsDepths.get(edge.source) ?? 0;
        const dstDepth = bfsDepths.get(edge.target) ?? 0;
        const isBackEdge = sameScc && (edge.source === edge.target || dstDepth <= srcDepth);
        builder.addEdge({
          source: edge.source,
          target: edge.target,
          kind: isBackEdge ? "loop-back" : edge.kind,
          ...(edge.label ? { label: edge.label } : {}),
          isCycle: isBackEdge,
        });
      }

      // Link graph container to entry nodes
      const hasStart = nodeNames.has("START");
      if (hasStart) {
        builder.addEdge({
          source: graphId,
          target: nodeIdFor("START"),
          kind: "flow",
          label: "entry",
        });
      } else if (graphNodeIds[0]) {
        builder.addEdge({
          source: graphId,
          target: graphNodeIds[0],
          kind: "flow",
          label: "entry",
        });
      }

      for (let i = 0; i < cycles.length; i += 1) {
        const cyc = [...cycles[i]!].sort(
          (a, b) => (bfsDepths.get(a) ?? 0) - (bfsDepths.get(b) ?? 0),
        );
        const labels = cyc.map((id) => builder.nodes.get(id)?.label ?? id);
        const loopKind: AgenticLoopKind = labels.some((l) =>
          /eval|critic|review|judge|verif|grade/i.test(l),
        )
          ? "evaluator-optimizer"
          : labels.some((l) => /plan|replan/i.test(l))
            ? "plan-execute"
            : labels.some((l) => /tool/i.test(l))
              ? "react-tool"
              : "state-graph-cycle";
        const loopNodeId = `loop:${graphId}:${i + 1}`;
        const loopMeta: AgenticLoopMeta = {
          loopKind,
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          ...(guardrails.exitCondition ? { exitCondition: guardrails.exitCondition } : {}),
          cycleNodeIds: cyc,
        };
        builder.addNode({
          id: loopNodeId,
          kind: "loop",
          label: `${graphVar} Cycle (${labels.join(" ⇄ ")})`,
          subtitle: `${loopKind} · ${guardrails.bounded ? (guardrails.boundSignal ?? "bounded") : "UNBOUNDED"}`,
          description: `Detected cyclic loop in LangGraph: ${[...labels, labels[0]].join(" → ")}`,
          filePath: file.relativePath,
          line: graphLine,
          framework: "LangGraph",
          scope: "runtime",
          parentGraphId: graphId,
          loopMeta,
          tags: ["loop", loopKind, guardrails.bounded ? "bounded" : "unbounded"],
          ...(includePreview ? { excerpt: makeExcerpt(content, graphLine) } : {}),
        });
        // Ownership edge from graph container to loop summary node is structural, not a runtime back-edge
        builder.addEdge({
          source: graphId,
          target: loopNodeId,
          kind: "flow",
          label: "contains cycle",
          isCycle: false,
        });
        builder.loops.push({
          id: loopNodeId,
          nodeId: loopNodeId,
          name: `${graphVar}: ${labels.join(" ⇄ ")}`,
          loopKind,
          framework: "LangGraph",
          filePath: file.relativePath,
          line: graphLine,
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          ...(guardrails.exitCondition ? { exitCondition: guardrails.exitCondition } : {}),
          cyclePath: [...labels, labels[0]!],
          severity: !guardrails.bounded
            ? "critical"
            : !guardrails.hasBackpressure && guardrails.boundSignal !== "bounded batch cursor"
              ? "warning"
              : "healthy",
        });
      }
    }
  }

  // 1b. LangGraph Prebuilt ReAct / Tool-Loop Agents (`create_react_agent`, `createReactAgent`, `create_agent`)
  if (
    !isShell &&
    /\blanggraph\b|\b@langchain\/langgraph\b|\blangchain\.agents\b/.test(commentMask) &&
    /\b(?:create_react_agent|createReactAgent|create_agent)\s*\(/.test(codeMask)
  ) {
    for (const m of codeMask.matchAll(
      /(?:(?:const|let|var)\s+)?(\w+)?\s*=?\s*\b(create_react_agent|createReactAgent|create_agent)\s*\(/g,
    )) {
      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const balanced = extractBalancedBlock(commentMask, openIdx, "(", ")", 4000, fileLang);
      if (!balanced) continue;
      const agentVar = m[1] || m[2]!;
      const line = lineNumberAt(content, m.index ?? 0);
      // Scope `.invoke`/`.ainvoke`/`.stream` guardrail checks specifically to `agentVar` calls (not raw 600-char proximity)
      const invokeSnippets: string[] = [balanced.inner];
      if (m[1]) {
        for (const inv of commentMask.matchAll(
          new RegExp(`\\b${escapeRegExp(m[1])}\\.(?:a?invoke|a?stream)\\s*\\(`, "g"),
        )) {
          const invOpen = (inv.index ?? 0) + inv[0].length - 1;
          const invBal = extractBalancedBlock(commentMask, invOpen, "(", ")", 1200, fileLang);
          if (invBal) invokeSnippets.push(`invoke(${invBal.inner})`);
        }
      }
      const guardrails = inspectGuardrails(invokeSnippets.join("\n"), "loop", undefined, fileLang);
      const loopId = `loop:langgraph-prebuilt:${slugify(file.relativePath)}:${slugify(agentVar)}:${line}`;
      builder.addNode({
        id: loopId,
        kind: "loop",
        label: `${agentVar} (LangGraph ReAct)`,
        subtitle: guardrails.bounded
          ? (guardrails.boundSignal ?? "bounded")
          : "UNBOUNDED tool loop",
        description: `LangGraph prebuilt ${m[2]} autonomous tool-calling loop`,
        filePath: file.relativePath,
        line,
        framework: "LangGraph",
        scope: "runtime",
        loopMeta: {
          loopKind: "react-tool",
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cycleNodeIds: [loopId],
        },
        tags: ["loop", "langgraph", "react-tool", guardrails.bounded ? "bounded" : "unbounded"],
        ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
      });
      builder.loops.push({
        id: loopId,
        nodeId: loopId,
        name: `${agentVar} (LangGraph ${m[2]})`,
        loopKind: "react-tool",
        framework: "LangGraph",
        filePath: file.relativePath,
        line,
        bounded: guardrails.bounded,
        ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
        hasBackpressure: guardrails.hasBackpressure,
        backpressureSignals: guardrails.backpressureSignals,
        hasHitlGate: guardrails.hasHitlGate,
        cyclePath: ["Agent", "Tools", "Agent"],
        severity: !guardrails.bounded
          ? "critical"
          : !guardrails.hasBackpressure
            ? "warning"
            : "healthy",
      });
    }
  }

  // 2. Mastra Workflows — multi-workflow per file, strictly chained to each `createWorkflow(...)`
  // (never matching unrelated `fetch().then(...)`), with true fan-out/fan-in topology & scoped guardrails.
  if (!isShell && /\bcreateWorkflow\s*\(/.test(codeMask)) {
    const wfDecls = [
      ...codeMask.matchAll(/(?:(?:const|let|var)\s+(\w+)\s*=\s*)?createWorkflow\s*\(/g),
    ];
    const extractMastraStepsFromArg = (op: string, arg: string): string[] => {
      const names: string[] = [];
      const reservedKeywords = new Set([
        "createStep",
        "async",
        "await",
        "return",
        "const",
        "let",
        "var",
        "true",
        "false",
        "null",
        "undefined",
        "function",
      ]);
      if (op === "parallel" && arg.startsWith("[")) {
        // Split top-level comma elements inside `[...]` so inline `createStep({...})` doesn't emit field keys
        const inner = arg.slice(1, -1);
        let depth = 0;
        let start = 0;
        for (let i = 0; i <= inner.length; i += 1) {
          const ch = inner[i];
          if (ch === "(" || ch === "{" || ch === "[") depth += 1;
          else if (ch === ")" || ch === "}" || ch === "]") depth -= 1;
          else if ((ch === "," || i === inner.length) && depth === 0) {
            const elem = inner.slice(start, i).trim();
            start = i + 1;
            const ident = elem.match(/^([A-Za-z_][A-Za-z0-9_]*)$/)?.[1];
            if (ident && !reservedKeywords.has(ident)) names.push(ident);
            else {
              const idMatch = elem.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
              if (idMatch) names.push(idMatch[1]!);
            }
          }
        }
      } else if (op === "branch" && arg.startsWith("[")) {
        // Balanced bracket scanning handles nested indexing like `inputData.items[0]` inside conditions
        const inner = arg.slice(1, -1);
        for (let i = 0; i < inner.length; i += 1) {
          if (inner[i] !== "[") continue;
          let bDepth = 0;
          let endIdx = -1;
          for (let j = i; j < inner.length; j += 1) {
            if (inner[j] === "[") bDepth += 1;
            else if (inner[j] === "]") {
              bDepth -= 1;
              if (bDepth === 0) {
                endIdx = j;
                break;
              }
            }
          }
          if (endIdx < 0) break;
          const tupleBody = inner.slice(i + 1, endIdx);
          i = endIdx;
          // Find last top-level comma inside `[conditionFn, targetStep]`
          let pDepth = 0;
          let cDepth = 0;
          let sDepth = 0;
          let lastComma = -1;
          for (let k = 0; k < tupleBody.length; k += 1) {
            const ch = tupleBody[k]!;
            if (ch === "(") pDepth += 1;
            else if (ch === ")") pDepth -= 1;
            else if (ch === "{") cDepth += 1;
            else if (ch === "}") cDepth -= 1;
            else if (ch === "[") sDepth += 1;
            else if (ch === "]") sDepth -= 1;
            else if (ch === "," && pDepth === 0 && cDepth === 0 && sDepth === 0) {
              lastComma = k;
            }
          }
          const stepPart = (lastComma >= 0 ? tupleBody.slice(lastComma + 1) : tupleBody).trim();
          const ident = stepPart.match(/^([A-Za-z_][A-Za-z0-9_]*)/)?.[1];
          if (ident && !reservedKeywords.has(ident)) names.push(ident);
        }
      } else {
        const firstIdent = arg.match(/^([A-Za-z_][A-Za-z0-9_]*)/)?.[1];
        if (firstIdent && !reservedKeywords.has(firstIdent)) names.push(firstIdent);
      }
      return names;
    };
    for (let wfIdx = 0; wfIdx < wfDecls.length; wfIdx += 1) {
      const wfMatch = wfDecls[wfIdx]!;
      const wfName =
        wfMatch[1] ??
        (wfDecls.length > 1
          ? `${posixBasename(file.name, file.ext)}_${wfIdx + 1}`
          : posixBasename(file.name, file.ext));
      const wfStart = wfMatch.index ?? 0;
      const wfLine = lineNumberAt(content, wfStart);
      const wfId =
        wfDecls.length > 1
          ? `graph:mastra:${slugify(file.relativePath)}:${slugify(wfName)}:${wfLine}`
          : `graph:mastra:${slugify(file.relativePath)}:${slugify(wfName)}`;

      // Walk ONLY the chained calls attached directly to this `createWorkflow(...)` expression (on commentMask)
      const ctorOpen = wfStart + wfMatch[0].length - 1;
      const ctorBlock = extractBalancedBlock(commentMask, ctorOpen, "(", ")", 4000, fileLang);
      if (!ctorBlock) continue;
      const stageGroups: Array<{ op: string; names: string[]; rawArg: string }> = [];
      let cursor = ctorBlock.endIdx;
      const chainSnippets: string[] = [commentMask.slice(wfStart, ctorBlock.endIdx)];
      while (cursor < commentMask.length) {
        const nextCall = commentMask
          .slice(cursor)
          .match(
            /^\s*\.\s*(then|branch|parallel|dountil|doUntil|dowhile|doWhile|foreach|commit|map)\s*\(/,
          );
        if (!nextCall) break;
        const op = nextCall[1]!.toLowerCase();
        const callOpen = cursor + nextCall[0].length - 1;
        const balanced = extractBalancedBlock(commentMask, callOpen, "(", ")", 4000, fileLang);
        if (!balanced) break;
        chainSnippets.push(commentMask.slice(cursor, balanced.endIdx));
        cursor = balanced.endIdx;
        if (op === "commit" || op === "map") continue;
        const arg = balanced.inner.trim();
        const names = extractMastraStepsFromArg(op, arg);
        if (names.length > 0) {
          stageGroups.push({ op, names, rawArg: arg });
        }
      }
      // Also support non-fluent variable chaining on `wfName.then(...)` within the same scope
      if (wfMatch[1]) {
        const nextWfStart = wfDecls[wfIdx + 1]?.index ?? commentMask.length;
        const postSlice = commentMask.slice(cursor, nextWfStart);
        for (const m of postSlice.matchAll(
          new RegExp(
            `\\b${escapeRegExp(wfMatch[1])}\\.(then|branch|parallel|dountil|doUntil|dowhile|doWhile|foreach)\\s*\\(`,
            "g",
          ),
        )) {
          const op = m[1]!.toLowerCase();
          const openIdx = (m.index ?? 0) + m[0].length - 1;
          const balanced = extractBalancedBlock(postSlice, openIdx, "(", ")", 4000, fileLang);
          if (!balanced) continue;
          chainSnippets.push(postSlice.slice(m.index ?? 0, balanced.endIdx));
          const arg = balanced.inner.trim();
          const names = extractMastraStepsFromArg(op, arg);
          if (names.length > 0) stageGroups.push({ op, names, rawArg: arg });
        }
      }

      const totalStepCount = stageGroups.reduce((sum, g) => sum + g.names.length, 0);
      builder.addNode({
        id: wfId,
        kind: "graph",
        label: `${wfName} (Mastra)`,
        subtitle: `${totalStepCount} chained operations`,
        description: `Mastra workflow pipeline in ${file.relativePath}`,
        filePath: file.relativePath,
        line: wfLine,
        framework: "Mastra",
        scope: "runtime",
        lines,
        estimatedTokens: estimateTokens(chainSnippets.join("\n")),
        tags: ["mastra", "workflow"],
        ...(includePreview ? { excerpt: makeExcerpt(content, wfLine) } : {}),
      });
      let prevIds: string[] = [wfId];
      let stepSeq = 0;
      for (const group of stageGroups) {
        const nextPrevIds: string[] = [];
        const isLoopOp = group.op === "dountil" || group.op === "dowhile";
        const stepGuardrails = isLoopOp
          ? inspectGuardrails(
              `${ctorBlock.inner}\n${group.rawArg}\n${collectReferencedSymbolBlocks(
                commentMask,
                new Set(group.names),
                false,
              )}`,
              "graph",
              undefined,
              fileLang,
            )
          : null;
        const edgeKind: AgenticEdgeKind =
          group.op === "parallel" ? "parallel" : group.op === "branch" ? "conditional" : "flow";
        for (const stepName of group.names) {
          const stepId = `graph-node:${wfId}:${stepSeq}:${slugify(stepName)}`;
          stepSeq += 1;
          builder.addNode({
            id: stepId,
            kind: isLoopOp ? "loop" : "graph-node",
            label: stepName,
            subtitle: `.${group.op}()`,
            filePath: file.relativePath,
            line: wfLine,
            framework: "Mastra",
            parentGraphId: wfId,
            tags: [group.op],
            ...(isLoopOp && stepGuardrails
              ? {
                  loopMeta: {
                    loopKind: "evaluator-optimizer",
                    bounded: stepGuardrails.bounded,
                    ...(stepGuardrails.boundSignal
                      ? { boundSignal: stepGuardrails.boundSignal }
                      : {}),
                    hasBackpressure: stepGuardrails.hasBackpressure,
                    backpressureSignals: stepGuardrails.backpressureSignals,
                    hasHitlGate: stepGuardrails.hasHitlGate,
                    cycleNodeIds: [stepId],
                  },
                }
              : {}),
          });
          for (const prevId of prevIds) {
            builder.addEdge({
              source: prevId,
              target: stepId,
              kind: edgeKind,
              label: group.op,
            });
          }
          if (isLoopOp && stepGuardrails) {
            builder.addEdge({
              source: stepId,
              target: stepId,
              kind: "loop-back",
              label: group.op,
              isCycle: true,
            });
            builder.loops.push({
              id: `loop:${stepId}`,
              nodeId: stepId,
              name: `${wfName}.${group.op}(${stepName})`,
              loopKind: "evaluator-optimizer",
              framework: "Mastra",
              filePath: file.relativePath,
              line: wfLine,
              bounded: stepGuardrails.bounded,
              ...(stepGuardrails.boundSignal ? { boundSignal: stepGuardrails.boundSignal } : {}),
              hasBackpressure: stepGuardrails.hasBackpressure,
              backpressureSignals: stepGuardrails.backpressureSignals,
              hasHitlGate: stepGuardrails.hasHitlGate,
              cyclePath: [stepName, stepName],
              severity: !stepGuardrails.bounded
                ? "critical"
                : !stepGuardrails.hasBackpressure
                  ? "warning"
                  : "healthy",
            });
          }
          nextPrevIds.push(stepId);
        }
        prevIds = nextPrevIds;
      }
    }
  }

  // 3. Pydantic Graph (Python BaseNode state machines) — multi-line return annotations, declared BaseNode filtering, BFS back-edges
  if (isPython && /\bBaseNode\b/.test(codeMask) && /\bGraph\s*\(/.test(codeMask)) {
    const graphId = `graph:pydantic:${slugify(file.relativePath)}`;
    const declaredBaseNodes = new Set<string>();
    for (const cm of commentMask.matchAll(/class\s+(\w+)\s*\(\s*BaseNode[^)]*\)\s*:/g)) {
      declaredBaseNodes.add(cm[1]!);
    }
    const nodeClasses = new Set<string>();
    const transitions: Array<{ source: string; target: string }> = [];
    for (const m of commentMask.matchAll(
      /class\s+(\w+)\s*\(\s*BaseNode[^)]*\)\s*:[\s\S]{0,600}?async\s+def\s+run\s*\([^)]*\)\s*->\s*([\s\S]{1,220}?):/g,
    )) {
      const cls = m[1]!;
      const retType = m[2]!;
      nodeClasses.add(cls);
      for (const targetMatch of retType.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) {
        const target = targetMatch[1]!;
        if (target === "End" || declaredBaseNodes.has(target)) {
          nodeClasses.add(target);
          transitions.push({ source: cls, target });
        }
      }
    }
    if (nodeClasses.size > 0) {
      // Scope guardrails to declared BaseNode class bodies, Graph(...) instantiation, & .run(...) calls
      const pydanticChunks: string[] = [];
      for (const cm of commentMask.matchAll(/^[ \t]*class\s+(\w+)\s*\(\s*BaseNode[^)]*\)\s*:/gm)) {
        if (cm.index !== undefined) {
          pydanticChunks.push(
            `${cm[0]}\n${extractPythonIndentedBlock(commentMask, cm.index, 8000)}`,
          );
        }
      }
      for (const gm of commentMask.matchAll(/\b(?:Graph|run)\s*\(/g)) {
        const openIdx = (gm.index ?? 0) + gm[0].length - 1;
        const balanced = extractBalancedBlock(commentMask, openIdx, "(", ")", 1600, "python");
        if (balanced) pydanticChunks.push(balanced.inner);
      }
      const guardrails = inspectGuardrails(
        pydanticChunks.length > 0 ? pydanticChunks.join("\n") : content,
        "graph",
        undefined,
        fileLang,
      );
      builder.addNode({
        id: graphId,
        kind: "graph",
        label: `${posixBasename(file.name, ".py")} (Pydantic Graph)`,
        subtitle: `${nodeClasses.size} BaseNode states`,
        filePath: file.relativePath,
        line: 1,
        framework: "Pydantic Graph",
        scope: "runtime",
        lines,
        estimatedTokens: estimateTokens(content),
        tags: ["pydantic-graph", "state-machine"],
        ...(includePreview ? { excerpt: makeExcerpt(content) } : {}),
      });
      const nodeIdFor = (name: string) => `graph-node:${graphId}:${slugify(name)}`;
      const orderedClasses = [...nodeClasses];
      for (const cls of orderedClasses) {
        builder.addNode({
          id: nodeIdFor(cls),
          kind: "graph-node",
          label: cls,
          subtitle: cls === "End" ? "Terminal" : "BaseNode",
          filePath: file.relativePath,
          framework: "Pydantic Graph",
          parentGraphId: graphId,
          tags: [cls === "End" ? "boundary" : "base-node"],
        });
      }
      const pydanticNodeIds = orderedClasses.map(nodeIdFor);
      if (pydanticNodeIds[0]) {
        builder.addEdge({
          source: graphId,
          target: pydanticNodeIds[0],
          kind: "flow",
          label: "entry",
        });
      }
      const mappedEdges = transitions.map((t) => ({
        source: nodeIdFor(t.source),
        target: nodeIdFor(t.target),
      }));
      const cycles = findGraphCycles(pydanticNodeIds, mappedEdges);
      const pydDepths = computeBfsDepths(pydanticNodeIds, mappedEdges, pydanticNodeIds.slice(0, 1));
      const pydScc = new Map<string, number>();
      cycles.forEach((cyc, idx) => {
        for (const id of cyc) pydScc.set(id, idx);
      });
      for (const edge of mappedEdges) {
        const s = pydScc.get(edge.source);
        const t = pydScc.get(edge.target);
        const isBack =
          s !== undefined &&
          s === t &&
          (edge.source === edge.target ||
            (pydDepths.get(edge.target) ?? 0) <= (pydDepths.get(edge.source) ?? 0));
        builder.addEdge({
          source: edge.source,
          target: edge.target,
          kind: isBack ? "loop-back" : "flow",
          isCycle: isBack,
        });
      }
      for (let i = 0; i < cycles.length; i += 1) {
        const cyc = [...cycles[i]!].sort(
          (a, b) => (pydDepths.get(a) ?? 0) - (pydDepths.get(b) ?? 0),
        );
        const labels = cyc.map((id) => builder.nodes.get(id)?.label ?? id);
        const loopId = `loop:${graphId}:${i + 1}`;
        builder.addNode({
          id: loopId,
          kind: "loop",
          label: `Pydantic Cycle (${labels.join(" ⇄ ")})`,
          filePath: file.relativePath,
          framework: "Pydantic Graph",
          parentGraphId: graphId,
          loopMeta: {
            loopKind: "state-graph-cycle",
            bounded: guardrails.bounded,
            ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
            hasBackpressure: guardrails.hasBackpressure,
            backpressureSignals: guardrails.backpressureSignals,
            hasHitlGate: guardrails.hasHitlGate,
            cycleNodeIds: cyc,
          },
          tags: ["loop", "pydantic-graph"],
        });
        builder.addEdge({
          source: graphId,
          target: loopId,
          kind: "flow",
          label: "contains cycle",
          isCycle: false,
        });
        builder.loops.push({
          id: loopId,
          nodeId: loopId,
          name: `Pydantic Graph: ${labels.join(" ⇄ ")}`,
          loopKind: "state-graph-cycle",
          framework: "Pydantic Graph",
          filePath: file.relativePath,
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cyclePath: [...labels, labels[0]!],
          severity: !guardrails.bounded
            ? "critical"
            : !guardrails.hasBackpressure
              ? "warning"
              : "healthy",
        });
      }
    }
  }

  // 4. CrewAI Flows (@start / @listen / @router) with nested or_() + @router string label resolution + cycle detection
  if (isPython && /@(?:start|listen|router)\b/.test(codeMask) && /\bFlow\b/.test(codeMask)) {
    const flowMatch = commentMask.match(/class\s+(\w+)\s*\([^)]*Flow[^)]*\)/);
    const flowName = flowMatch?.[1] ?? posixBasename(file.name, ".py");
    const flowId = `graph:crewai:${slugify(file.relativePath)}:${slugify(flowName)}`;
    const flowLine = flowMatch?.index !== undefined ? lineNumberAt(content, flowMatch.index) : 1;
    const flowBody =
      flowMatch?.index !== undefined
        ? `${flowMatch[0]}\n${extractPythonIndentedBlock(commentMask, flowMatch.index, 16_000)}`
        : commentMask;
    const guardrails = inspectGuardrails(flowBody, "graph", undefined, fileLang);
    builder.addNode({
      id: flowId,
      kind: "graph",
      label: `${flowName} (CrewAI Flow)`,
      filePath: file.relativePath,
      line: flowLine,
      framework: "CrewAI",
      scope: "runtime",
      lines,
      estimatedTokens: estimateTokens(content),
      tags: ["crewai", "flow"],
      ...(includePreview ? { excerpt: makeExcerpt(content, flowLine) } : {}),
    });
    const crewStepIds: string[] = [];
    const crewRawEdges: Array<{
      source: string;
      target: string;
      kind: AgenticEdgeKind;
      label: string;
    }> = [];
    const stepDefs: Array<{
      dec: string;
      arg: string;
      fnName: string;
      stepId: string;
      routerLabels: string[];
    }> = [];
    const routerProducerByLabel = new Map<string, string>();
    for (const m of commentMask.matchAll(/@(start|listen|router)\b/g)) {
      const dec = m[1]!;
      let cursor = (m.index ?? 0) + m[0].length;
      let arg = "";
      while (cursor < commentMask.length && /[ \t]/.test(commentMask[cursor]!)) cursor += 1;
      if (commentMask[cursor] === "(") {
        const balanced = extractBalancedBlock(commentMask, cursor, "(", ")", 400, "python");
        if (balanced) {
          arg = balanced.inner;
          cursor = balanced.endIdx;
        }
      }
      const afterDec = commentMask.slice(cursor, cursor + 280);
      // Allow stacked decorators (e.g. @retry / @trace) between @start/@listen/@router and `def`
      const defMatch = afterDec.match(
        /^(?:[ \t]*\r?\n[ \t]*@[^\n]+)*\s*\r?\n\s*(?:async\s+)?def\s+(\w+)/,
      );
      if (!defMatch) continue;
      const fnName = defMatch[1]!;
      const defAbsIdx = cursor + (defMatch.index ?? 0) + defMatch[0].indexOf("def");
      const stepId = `graph-node:${flowId}:${slugify(fnName)}`;
      const routerLabels: string[] = [];
      if (dec === "router") {
        const fnBody = extractPythonIndentedBlock(commentMask, defAbsIdx, 1200);
        for (const ret of fnBody.matchAll(/\breturn\s+["']([^"']+)["']/g)) {
          routerLabels.push(ret[1]!);
          routerProducerByLabel.set(ret[1]!, stepId);
        }
      }
      crewStepIds.push(stepId);
      stepDefs.push({ dec, arg, fnName, stepId, routerLabels });
      builder.addNode({
        id: stepId,
        kind: "graph-node",
        label: fnName,
        subtitle: `@${dec}`,
        filePath: file.relativePath,
        line: lineNumberAt(content, m.index ?? 0),
        framework: "CrewAI",
        parentGraphId: flowId,
        tags: [`crewai-${dec}`],
      });
    }
    const startIds: string[] = [];
    for (const def of stepDefs) {
      if (def.dec === "start") {
        startIds.push(def.stepId);
        builder.addEdge({ source: flowId, target: def.stepId, kind: "flow", label: "start" });
      } else if (def.arg) {
        const cleanedArg = def.arg.replace(/\b(?:or_|and_)\s*\(/g, " ").replace(/[()]/g, " ");
        for (const rawTok of cleanedArg.split(/[,|]+/)) {
          const token = rawTok.trim().replace(/^["']|["']$/g, "");
          if (!token) continue;
          const upstreamFnId = `graph-node:${flowId}:${slugify(token)}`;
          const upstreamRouterId = routerProducerByLabel.get(token);
          const upstreamId = builder.nodes.has(upstreamFnId)
            ? upstreamFnId
            : (upstreamRouterId ?? null);
          if (upstreamId) {
            crewRawEdges.push({
              source: upstreamId,
              target: def.stepId,
              kind: def.dec === "router" || upstreamRouterId ? "conditional" : "flow",
              label: upstreamRouterId ? token : def.dec,
            });
          }
        }
      }
    }
    const crewCycles = findGraphCycles(crewStepIds, crewRawEdges);
    const crewDepths = computeBfsDepths(crewStepIds, crewRawEdges, startIds);
    const crewSccByNode = new Map<string, number>();
    crewCycles.forEach((cyc, idx) => {
      for (const id of cyc) crewSccByNode.set(id, idx);
    });
    for (const edge of crewRawEdges) {
      const s = crewSccByNode.get(edge.source);
      const t = crewSccByNode.get(edge.target);
      const isBack =
        s !== undefined &&
        s === t &&
        (edge.source === edge.target ||
          (crewDepths.get(edge.target) ?? 0) <= (crewDepths.get(edge.source) ?? 0));
      builder.addEdge({
        source: edge.source,
        target: edge.target,
        kind: isBack ? "loop-back" : edge.kind,
        label: edge.label,
        isCycle: isBack,
      });
    }
    for (let i = 0; i < crewCycles.length; i += 1) {
      const cyc = [...crewCycles[i]!].sort(
        (a, b) => (crewDepths.get(a) ?? 0) - (crewDepths.get(b) ?? 0),
      );
      const labels = cyc.map((id) => builder.nodes.get(id)?.label ?? id);
      const loopId = `loop:${flowId}:${i + 1}`;
      builder.addNode({
        id: loopId,
        kind: "loop",
        label: `${flowName} Cycle (${labels.join(" ⇄ ")})`,
        filePath: file.relativePath,
        line: flowLine,
        framework: "CrewAI",
        scope: "runtime",
        parentGraphId: flowId,
        loopMeta: {
          loopKind: "state-graph-cycle",
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cycleNodeIds: cyc,
        },
        tags: ["loop", "crewai", guardrails.bounded ? "bounded" : "unbounded"],
      });
      builder.addEdge({
        source: flowId,
        target: loopId,
        kind: "flow",
        label: "contains cycle",
        isCycle: false,
      });
      builder.loops.push({
        id: loopId,
        nodeId: loopId,
        name: `${flowName}: ${labels.join(" ⇄ ")}`,
        loopKind: "state-graph-cycle",
        framework: "CrewAI",
        filePath: file.relativePath,
        line: flowLine,
        bounded: guardrails.bounded,
        ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
        hasBackpressure: guardrails.hasBackpressure,
        backpressureSignals: guardrails.backpressureSignals,
        hasHitlGate: guardrails.hasHitlGate,
        cyclePath: [...labels, labels[0]!],
        severity: !guardrails.bounded
          ? "critical"
          : !guardrails.hasBackpressure
            ? "warning"
            : "healthy",
      });
    }
  }

  // 5. Google ADK LoopAgent / SequentialAgent / ParallelAgent (balanced delimiter extraction on codeMask)
  if (!isShell) {
    for (const m of codeMask.matchAll(
      /(?:(\w+)\s*=\s*)?(LoopAgent|SequentialAgent|ParallelAgent)\s*\(/g,
    )) {
      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const balanced = extractBalancedBlock(commentMask, openIdx, "(", ")", 3000, fileLang);
      if (!balanced) continue;
      const varName = m[1] ?? m[2]!;
      const adkType = m[2]!;
      const argsBody = balanced.inner;
      const line = lineNumberAt(content, m.index ?? 0);
      const guardrails = inspectGuardrails(argsBody, "loop", undefined, fileLang);
      const isLoop = adkType === "LoopAgent";
      const id = `${isLoop ? "loop" : "graph"}:adk:${slugify(file.relativePath)}:${slugify(varName)}:${line}`;
      builder.addNode({
        id,
        kind: isLoop ? "loop" : "graph",
        label: `${varName} (${adkType})`,
        subtitle: isLoop
          ? guardrails.bounded
            ? (guardrails.boundSignal ?? "bounded")
            : "UNBOUNDED"
          : adkType,
        filePath: file.relativePath,
        line,
        framework: "Google ADK",
        scope: "runtime",
        ...(isLoop
          ? {
              loopMeta: {
                loopKind: "multi-agent-cycle",
                bounded: guardrails.bounded,
                ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
                hasBackpressure: guardrails.hasBackpressure,
                backpressureSignals: guardrails.backpressureSignals,
                hasHitlGate: guardrails.hasHitlGate,
                cycleNodeIds: [id],
              },
            }
          : {}),
        tags: ["google-adk", adkType],
        ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
      });
      if (isLoop) {
        builder.loops.push({
          id,
          nodeId: id,
          name: `${varName} (ADK LoopAgent)`,
          loopKind: "multi-agent-cycle",
          framework: "Google ADK",
          filePath: file.relativePath,
          line,
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cyclePath: [varName, "sub_agents", varName],
          severity: !guardrails.bounded
            ? "critical"
            : !guardrails.hasBackpressure
              ? "warning"
              : "healthy",
        });
      }
    }
  }

  // 6. OpenAI Agents SDK handoffs + single-agent tool loops (Agent(tools=[...]) + Runner.run)
  if (
    !isShell &&
    /\bAgent\s*\(/.test(codeMask) &&
    (/\bhandoffs\b/.test(codeMask) ||
      (/\bRunner\.run(?:_sync|_streamed)?\s*\(/.test(codeMask) && /\btools\s*[:=]/.test(codeMask)))
  ) {
    const agentIds = new Map<string, string>();
    const agentBodies: Array<{ varName: string; body: string }> = [];
    const handoffEdges: Array<{ source: string; target: string }> = [];
    const addHandoffTargets = (srcId: string, listExpr: string) => {
      // Split top-level comma elements so multi-arg `handoff(on_handoff=cb, agent=billing)` stays intact
      let depth = 0;
      let start = 0;
      for (let i = 0; i <= listExpr.length; i += 1) {
        const ch = listExpr[i];
        if (ch === "(" || ch === "{" || ch === "[") depth += 1;
        else if (ch === ")" || ch === "}" || ch === "]") depth -= 1;
        else if ((ch === "," || i === listExpr.length) && depth === 0) {
          const rawTarget = listExpr.slice(start, i).trim();
          start = i + 1;
          if (!rawTarget) continue;
          const kwargAgent = rawTarget.match(/\bagent\s*[:=]\s*(\w+)/)?.[1];
          const unwrapped =
            kwargAgent ?? rawTarget.match(/^(?:handoff\s*\(\s*)?(\w+)/)?.[1] ?? rawTarget;
          const dstId = agentIds.get(unwrapped);
          if (dstId) {
            handoffEdges.push({ source: srcId, target: dstId });
          }
        }
      }
    };
    for (const m of codeMask.matchAll(
      /(?:(?:const|let|var)\s+)?(\w+)\s*=\s*(?:new\s+)?Agent\s*\(/g,
    )) {
      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const balanced = extractBalancedBlock(commentMask, openIdx, "(", ")", 3000, fileLang);
      if (!balanced) continue;
      const varName = m[1]!;
      const body = balanced.inner;
      agentBodies.push({ varName, body });
      const nameMatch = body.match(/name\s*[:=]\s*["'`]([^"'`]+)["'`]/);
      const label = nameMatch?.[1] ?? varName;
      const line = lineNumberAt(content, m.index ?? 0);
      const id = `agent:openai-sdk:${slugify(file.relativePath)}:${slugify(varName)}`;
      agentIds.set(varName, id);
      builder.addNode({
        id,
        kind: "agent",
        label,
        subtitle: "OpenAI Agents SDK",
        filePath: file.relativePath,
        line,
        framework: "OpenAI Agents SDK",
        scope: "runtime",
        tags: ["openai-agents", "handoff-capable"],
        ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
      });
    }
    for (const { varName, body } of agentBodies) {
      const srcId = agentIds.get(varName);
      if (!srcId) continue;
      const handoffMatch = body.match(/handoffs\s*[:=]\s*\[([^\]]+)\]/);
      if (handoffMatch) addHandoffTargets(srcId, handoffMatch[1]!);
    }
    // Post-init handoff wiring required by executable Python/TS mutual cycles:
    // `triage.handoffs = [billing]`, `triage.handoffs.append(billing)`, `triage.handoffs.push(handoff(billing))`
    for (const m of commentMask.matchAll(/\b(\w+)\.handoffs\s*=\s*\[([^\]]+)\]/g)) {
      const srcId = agentIds.get(m[1]!);
      if (srcId) addHandoffTargets(srcId, m[2]!);
    }
    for (const m of commentMask.matchAll(/\b(\w+)\.handoffs\.(?:append|push|extend)\s*\(/g)) {
      const srcId = agentIds.get(m[1]!);
      if (!srcId) continue;
      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const balanced = extractBalancedBlock(commentMask, openIdx, "(", ")", 400, fileLang);
      if (balanced) {
        addHandoffTargets(srcId, balanced.inner.replace(/^\[|\]$/g, ""));
      }
    }
    const allAgentIds = [...agentIds.values()];
    const handoffCycles = findGraphCycles(allAgentIds, handoffEdges);
    const handoffDepths = computeBfsDepths(allAgentIds, handoffEdges, allAgentIds.slice(0, 1));
    const handoffScc = new Map<string, number>();
    handoffCycles.forEach((cyc, idx) => {
      for (const id of cyc) handoffScc.set(id, idx);
    });
    for (const edge of handoffEdges) {
      const s = handoffScc.get(edge.source);
      const t = handoffScc.get(edge.target);
      const isBack =
        s !== undefined &&
        s === t &&
        (edge.source === edge.target ||
          (handoffDepths.get(edge.target) ?? 0) <= (handoffDepths.get(edge.source) ?? 0));
      builder.addEdge({
        source: edge.source,
        target: edge.target,
        kind: isBack ? "loop-back" : "invokes",
        label: isBack ? "handoff cycle" : "handoff",
        isCycle: isBack,
      });
    }
    const openAiChunks = agentBodies.map((a) => a.body);
    for (const runCall of codeMask.matchAll(/\b(?:Runner\.run(?:_sync|_streamed)?|run)\s*\(/g)) {
      const openIdx = (runCall.index ?? 0) + runCall[0].length - 1;
      const balanced = extractBalancedBlock(commentMask, openIdx, "(", ")", 1600, fileLang);
      if (balanced) openAiChunks.push(balanced.inner);
    }
    const guardrails = inspectGuardrails(openAiChunks.join("\n"), "graph", undefined, fileLang);
    for (let i = 0; i < handoffCycles.length; i += 1) {
      const cyc = [...handoffCycles[i]!].sort(
        (a, b) => (handoffDepths.get(a) ?? 0) - (handoffDepths.get(b) ?? 0),
      );
      const labels = cyc.map((id) => builder.nodes.get(id)?.label ?? id);
      const loopId = `loop:openai-handoff:${slugify(file.relativePath)}:${i + 1}`;
      builder.addNode({
        id: loopId,
        kind: "loop",
        label: `Handoff Cycle (${labels.join(" ⇄ ")})`,
        subtitle: guardrails.bounded ? (guardrails.boundSignal ?? "bounded") : "UNBOUNDED handoff",
        filePath: file.relativePath,
        line: 1,
        framework: "OpenAI Agents SDK",
        scope: "runtime",
        loopMeta: {
          loopKind: "multi-agent-cycle",
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cycleNodeIds: cyc,
        },
        tags: [
          "loop",
          "openai-agents",
          "multi-agent-cycle",
          guardrails.bounded ? "bounded" : "unbounded",
        ],
      });
      builder.loops.push({
        id: loopId,
        nodeId: loopId,
        name: `Handoff: ${labels.join(" ⇄ ")}`,
        loopKind: "multi-agent-cycle",
        framework: "OpenAI Agents SDK",
        filePath: file.relativePath,
        bounded: guardrails.bounded,
        ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
        hasBackpressure: guardrails.hasBackpressure,
        backpressureSignals: guardrails.backpressureSignals,
        hasHitlGate: guardrails.hasHitlGate,
        cyclePath: [...labels, labels[0]!],
        severity: !guardrails.bounded
          ? "critical"
          : !guardrails.hasBackpressure
            ? "warning"
            : "healthy",
      });
    }
    // Single-agent tool loop: Agent(tools=[...]) invoked via Runner.run(...) without handoff cycles
    if (handoffCycles.length === 0 && /\bRunner\.run(?:_sync|_streamed)?\s*\(/.test(codeMask)) {
      const toolAgents = agentBodies.filter((a) => /\btools\s*[:=]\s*\[/.test(a.body));
      for (const toolAgent of toolAgents) {
        const srcId = agentIds.get(toolAgent.varName);
        if (!srcId) continue;
        const label = builder.nodes.get(srcId)?.label ?? toolAgent.varName;
        const loopId = `loop:openai-tool:${slugify(file.relativePath)}:${slugify(toolAgent.varName)}`;
        builder.addNode({
          id: loopId,
          kind: "loop",
          label: `${label} (Tool Loop)`,
          subtitle: guardrails.bounded ? (guardrails.boundSignal ?? "bounded") : "UNBOUNDED tools",
          filePath: file.relativePath,
          line: builder.nodes.get(srcId)?.line ?? 1,
          framework: "OpenAI Agents SDK",
          scope: "runtime",
          loopMeta: {
            loopKind: "react-tool",
            bounded: guardrails.bounded,
            ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
            hasBackpressure: guardrails.hasBackpressure,
            backpressureSignals: guardrails.backpressureSignals,
            hasHitlGate: guardrails.hasHitlGate,
            cycleNodeIds: [srcId, loopId],
          },
          tags: [
            "loop",
            "openai-agents",
            "react-tool",
            guardrails.bounded ? "bounded" : "unbounded",
          ],
        });
        builder.addEdge({ source: srcId, target: loopId, kind: "invokes", label: "Runner.run" });
        builder.addEdge({
          source: loopId,
          target: loopId,
          kind: "loop-back",
          label: "tool loop",
          isCycle: true,
        });
        builder.loops.push({
          id: loopId,
          nodeId: loopId,
          name: `${label} (OpenAI tool loop)`,
          loopKind: "react-tool",
          framework: "OpenAI Agents SDK",
          filePath: file.relativePath,
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cyclePath: [label, "tools", label],
          severity: !guardrails.bounded
            ? "critical"
            : !guardrails.hasBackpressure
              ? "warning"
              : "healthy",
        });
      }
    }
  }

  // 6b. Claude Agent SDK — supports direct, aliased, namespaced `query(...)`, `ClaudeSDKClient`, and legacy `@anthropic-ai/claude-code`
  if (
    !isShell &&
    /(?:@anthropic-ai\/claude-(?:agent-sdk|code)|claude_agent_sdk)/.test(commentMask)
  ) {
    const queryCallPatterns: string[] = [];
    // TS: import { query } or import { query as alias } from "@anthropic-ai/claude-agent-sdk" | "@anthropic-ai/claude-code"
    for (const imp of commentMask.matchAll(
      /import\s*\{([^}]+)\}\s*from\s*["']@anthropic-ai\/claude-(?:agent-sdk|code)["']/g,
    )) {
      const aliasMatch = imp[1]!.match(/\bquery(?:\s+as\s+(\w+))?\b/);
      if (aliasMatch) {
        queryCallPatterns.push(`(?<!\\.)\\b${escapeRegExp(aliasMatch[1] ?? "query")}\\s*\\(`);
      }
      const clientMatch = imp[1]!.match(/\bClaudeSDKClient(?:\s+as\s+(\w+))?\b/);
      if (clientMatch) {
        queryCallPatterns.push(`\\b${escapeRegExp(clientMatch[1] ?? "ClaudeSDKClient")}\\s*\\(`);
      }
    }
    // TS namespace: import * as sdk from "@anthropic-ai/claude-agent-sdk"
    for (const imp of commentMask.matchAll(
      /import\s*\*\s*as\s+(\w+)\s+from\s*["']@anthropic-ai\/claude-(?:agent-sdk|code)["']/g,
    )) {
      queryCallPatterns.push(`\\b${escapeRegExp(imp[1]!)}\\.(?:query|ClaudeSDKClient)\\s*\\(`);
    }
    // Python: from claude_agent_sdk import query | ClaudeSDKClient (single-line or parenthesized multi-line)
    for (const imp of commentMask.matchAll(
      /from\s+claude_agent_sdk\s+import\s+(?:\(([^)]+)\)|([^\n]+))/g,
    )) {
      const importList = imp[1] ?? imp[2] ?? "";
      const aliasMatch = importList.match(/\bquery(?:\s+as\s+(\w+))?\b/);
      if (aliasMatch) {
        queryCallPatterns.push(`(?<!\\.)\\b${escapeRegExp(aliasMatch[1] ?? "query")}\\s*\\(`);
      }
      const clientMatch = importList.match(/\bClaudeSDKClient(?:\s+as\s+(\w+))?\b/);
      if (clientMatch) {
        queryCallPatterns.push(`\\b${escapeRegExp(clientMatch[1] ?? "ClaudeSDKClient")}\\s*\\(`);
      }
    }
    // Python namespace: import claude_agent_sdk [as alias]
    for (const imp of commentMask.matchAll(/^\s*import\s+claude_agent_sdk(?:\s+as\s+(\w+))?/gm)) {
      queryCallPatterns.push(
        `\\b${escapeRegExp(imp[1] ?? "claude_agent_sdk")}\\.(?:query|ClaudeSDKClient)\\s*\\(`,
      );
    }
    if (queryCallPatterns.length > 0) {
      const queryRegex = new RegExp(queryCallPatterns.join("|"), "g");
      for (const m of codeMask.matchAll(queryRegex)) {
        const openIdx = (m.index ?? 0) + m[0].length - 1;
        const balanced = extractBalancedBlock(commentMask, openIdx, "(", ")", 3000, fileLang);
        if (!balanced) continue;
        const body = balanced.inner;
        const line = lineNumberAt(content, m.index ?? 0);
        // Resolve referenced `options=opts` / `options: opts` variable instead of raw 320-char proximity
        const optVar = body.match(/\boptions\s*[:=]\s*(\w+)/)?.[1];
        const optDecl =
          optVar && !/^(?:ClaudeAgentOptions|ClaudeCodeOptions)$/.test(optVar)
            ? collectReferencedSymbolBlocks(
                commentMask.slice(0, m.index ?? 0),
                new Set([optVar]),
                isPython,
              )
            : "";
        const guardrails = inspectGuardrails(`${optDecl}\n${body}`, "loop", undefined, fileLang);
        const loopId = `loop:claude-agent-sdk:${slugify(file.relativePath)}:${line}`;
        builder.addNode({
          id: loopId,
          kind: "loop",
          label: `${posixBasename(file.name, file.ext)} (Claude Agent SDK)`,
          subtitle: guardrails.bounded ? (guardrails.boundSignal ?? "bounded") : "UNBOUNDED query",
          description: `Claude Agent SDK autonomous query loop in ${file.relativePath}`,
          filePath: file.relativePath,
          line,
          framework: "Claude Agent SDK",
          scope: "runtime",
          loopMeta: {
            loopKind: "react-tool",
            bounded: guardrails.bounded,
            ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
            hasBackpressure: guardrails.hasBackpressure,
            backpressureSignals: guardrails.backpressureSignals,
            hasHitlGate: guardrails.hasHitlGate,
            cycleNodeIds: [loopId],
          },
          tags: ["loop", "claude-agent-sdk", guardrails.bounded ? "bounded" : "unbounded"],
          ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
        });
        builder.loops.push({
          id: loopId,
          nodeId: loopId,
          name: `${posixBasename(file.name, file.ext)}: Claude query()`,
          loopKind: "react-tool",
          framework: "Claude Agent SDK",
          filePath: file.relativePath,
          line,
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cyclePath: ["Claude Turn", "Tools", "Claude Turn"],
          severity: !guardrails.bounded
            ? "critical"
            : !guardrails.hasBackpressure
              ? "warning"
              : "healthy",
        });
      }
    }
  }

  // 6c. AutoGen / AG2 GroupChat loops (Swarm gated on AutoGen import context to avoid false positives)
  const hasAutogenImport = !isShell && /\bautogen(?:_agentchat)?\b|\bag2\b/i.test(commentMask);
  if (!isShell) {
    for (const m of codeMask.matchAll(
      /(?:(\w+)\s*=\s*)?(RoundRobinGroupChat|SelectorGroupChat|MagenticOneGroupChat|Swarm)\s*\(/g,
    )) {
      const chatKind = m[2]!;
      if (chatKind === "Swarm" && !hasAutogenImport) continue;
      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const balanced = extractBalancedBlock(commentMask, openIdx, "(", ")", 2400, fileLang);
      if (!balanced) continue;
      const varName = m[1] ?? chatKind;
      const body = balanced.inner;
      const line = lineNumberAt(content, m.index ?? 0);
      // Resolve a referenced `termination_condition=term_var` variable above this call instead of pulling unrelated lines
      const termVar = body.match(/\btermination_condition\s*=\s*(\w+)/)?.[1];
      let termDecl = "";
      if (
        termVar &&
        !/^(?:MaxMessageTermination|TextMentionTermination|TimeoutTermination)$/.test(termVar)
      ) {
        const declMatch = commentMask
          .slice(0, m.index ?? 0)
          .match(new RegExp(`^[ \\t]*${escapeRegExp(termVar)}\\s*=\\s*[^\\n]+`, "m"));
        if (declMatch) termDecl = declMatch[0];
      }
      const guardrails = inspectGuardrails(`${termDecl}\n${body}`, "graph", undefined, fileLang);
      const loopId = `loop:autogen:${slugify(file.relativePath)}:${slugify(varName)}:${line}`;
      builder.addNode({
        id: loopId,
        kind: "loop",
        label: `${varName} (${chatKind})`,
        subtitle: guardrails.bounded
          ? (guardrails.boundSignal ?? "bounded")
          : "UNBOUNDED group chat",
        description: `AutoGen / AG2 ${chatKind} multi-agent turn loop`,
        filePath: file.relativePath,
        line,
        framework: "AutoGen",
        scope: "runtime",
        loopMeta: {
          loopKind: "multi-agent-cycle",
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cycleNodeIds: [loopId],
        },
        tags: ["loop", "autogen", chatKind, guardrails.bounded ? "bounded" : "unbounded"],
        ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
      });
      builder.loops.push({
        id: loopId,
        nodeId: loopId,
        name: `${varName} (${chatKind})`,
        loopKind: "multi-agent-cycle",
        framework: "AutoGen",
        filePath: file.relativePath,
        line,
        bounded: guardrails.bounded,
        ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
        hasBackpressure: guardrails.hasBackpressure,
        backpressureSignals: guardrails.backpressureSignals,
        hasHitlGate: guardrails.hasHitlGate,
        cyclePath: ["Participant A", "Participant B", "Termination Check"],
        severity: !guardrails.bounded
          ? "critical"
          : !guardrails.hasBackpressure
            ? "warning"
            : "healthy",
      });
    }
  }

  // 6d. DSPy ReAct / GEPA / MIPROv2 optimizers (supports both `dspy.ReAct(...)` and `from dspy import ReAct`)
  if (isPython && /\bdspy\b/.test(codeMask)) {
    const importedDspySymbols = new Set<string>();
    for (const imp of commentMask.matchAll(
      /from\s+dspy(?:\.\w+)*\s+import\s+(?:\(([^)]+)\)|([^\n]+))/g,
    )) {
      const list = imp[1] ?? imp[2] ?? "";
      for (const sym of ["ReAct", "GEPA", "MIPROv2", "BootstrapFewShot"]) {
        if (new RegExp(`\\b${sym}\\b`).test(list)) importedDspySymbols.add(sym);
      }
    }
    const dspyRe =
      importedDspySymbols.size > 0
        ? new RegExp(
            `(?:(\\w+)\\s*=\\s*)?(?:dspy\\.(ReAct|GEPA|MIPROv2|BootstrapFewShot)|(?<!\\.)\\b(${[...importedDspySymbols].join("|")}))\\s*\\(`,
            "g",
          )
        : /(?:(\w+)\s*=\s*)?dspy\.(ReAct|GEPA|MIPROv2|BootstrapFewShot)\s*\(/g;
    for (const m of codeMask.matchAll(dspyRe)) {
      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const balanced = extractBalancedBlock(content, openIdx, "(", ")", 2400, "python");
      if (!balanced) continue;
      const dspyKind = m[2] ?? m[3]!;
      const varName = m[1] ?? dspyKind;
      const body = balanced.inner;
      const line = lineNumberAt(content, m.index ?? 0);
      const guardrails = inspectGuardrails(body, "loop", undefined, "python");
      const isReAct = dspyKind === "ReAct";
      const id = `${isReAct ? "loop" : "graph"}:dspy:${slugify(file.relativePath)}:${slugify(varName)}:${line}`;
      builder.addNode({
        id,
        kind: isReAct ? "loop" : "graph",
        label: `${varName} (DSPy ${dspyKind})`,
        subtitle: isReAct
          ? guardrails.bounded
            ? (guardrails.boundSignal ?? "bounded")
            : "ReAct tool loop"
          : "Prompt/Graph Optimizer",
        filePath: file.relativePath,
        line,
        framework: "DSPy",
        scope: "runtime",
        ...(isReAct
          ? {
              loopMeta: {
                loopKind: "react-tool",
                bounded: guardrails.bounded,
                ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
                hasBackpressure: guardrails.hasBackpressure,
                backpressureSignals: guardrails.backpressureSignals,
                hasHitlGate: guardrails.hasHitlGate,
                cycleNodeIds: [id],
              },
            }
          : {}),
        tags: ["dspy", dspyKind.toLowerCase()],
        ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
      });
      if (isReAct) {
        builder.loops.push({
          id,
          nodeId: id,
          name: `${varName} (DSPy ReAct)`,
          loopKind: "react-tool",
          framework: "DSPy",
          filePath: file.relativePath,
          line,
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cyclePath: ["Thought", "Action", "Observation", "Thought"],
          severity: !guardrails.bounded
            ? "critical"
            : !guardrails.hasBackpressure
              ? "warning"
              : "healthy",
        });
      }
    }
  }

  // 6e. PydanticAI Agent tool loops (`from pydantic_ai import Agent [as Alias]` + `UsageLimits(request_limit=...)`)
  if (isPython && /\bpydantic_ai\b/.test(codeMask)) {
    const pyaiAgentNames = new Set<string>(["Agent"]);
    for (const imp of commentMask.matchAll(
      /from\s+pydantic_ai(?:\.\w+)*\s+import\s+(?:\(([^)]+)\)|([^\n]+))/g,
    )) {
      const list = imp[1] ?? imp[2] ?? "";
      const alias = list.match(/\bAgent\s+as\s+(\w+)\b/)?.[1];
      if (alias) pyaiAgentNames.add(alias);
    }
    const pyaiCtorRe = new RegExp(
      `(\\w+)\\s*=\\s*(?:pydantic_ai\\.)?(?:${[...pyaiAgentNames].map(escapeRegExp).join("|")})\\s*\\(`,
      "g",
    );
    for (const m of codeMask.matchAll(pyaiCtorRe)) {
      const varName = m[1]!;
      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const balanced = extractBalancedBlock(commentMask, openIdx, "(", ")", 3000, "python");
      if (!balanced) continue;
      const line = lineNumberAt(content, m.index ?? 0);
      const runSnippets: string[] = [balanced.inner];
      for (const runCall of codeMask.matchAll(
        new RegExp(`\\b${escapeRegExp(varName)}\\.(?:run|run_sync|run_stream)\\s*\\(`, "g"),
      )) {
        const rOpen = (runCall.index ?? 0) + runCall[0].length - 1;
        const rBal = extractBalancedBlock(commentMask, rOpen, "(", ")", 1200, "python");
        if (rBal) runSnippets.push(rBal.inner);
      }
      const guardrails = inspectGuardrails(runSnippets.join("\n"), "loop", undefined, "python");
      const loopId = `loop:pydantic-ai:${slugify(file.relativePath)}:${slugify(varName)}:${line}`;
      builder.addNode({
        id: loopId,
        kind: "loop",
        label: `${varName} (PydanticAI Agent)`,
        subtitle: guardrails.bounded
          ? (guardrails.boundSignal ?? "bounded")
          : "UNBOUNDED tool loop",
        description: `PydanticAI autonomous agent tool loop in ${file.relativePath}`,
        filePath: file.relativePath,
        line,
        framework: "PydanticAI",
        scope: "runtime",
        loopMeta: {
          loopKind: "react-tool",
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cycleNodeIds: [loopId],
        },
        tags: ["loop", "pydantic-ai", "react-tool", guardrails.bounded ? "bounded" : "unbounded"],
        ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
      });
      builder.loops.push({
        id: loopId,
        nodeId: loopId,
        name: `${varName} (PydanticAI)`,
        loopKind: "react-tool",
        framework: "PydanticAI",
        filePath: file.relativePath,
        line,
        bounded: guardrails.bounded,
        ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
        hasBackpressure: guardrails.hasBackpressure,
        backpressureSignals: guardrails.backpressureSignals,
        hasHitlGate: guardrails.hasHitlGate,
        cyclePath: ["Agent", "Tools", "Validator", "Agent"],
        severity: !guardrails.bounded
          ? "critical"
          : !guardrails.hasBackpressure
            ? "warning"
            : "healthy",
      });
    }
  }

  // 7. Vercel AI SDK multi-step agent loop (gated on `ai` / `@ai-sdk/` import context)
  if (
    !isPython &&
    !isShell &&
    /(?:from\s+["'](?:ai|@ai-sdk\/[^"']+)["']|require\s*\(\s*["'](?:ai|@ai-sdk\/[^"']+)["']\s*\))/.test(
      commentMask,
    )
  ) {
    for (const m of codeMask.matchAll(
      /\b(?:new\s+)?(generateText|streamText|ToolLoopAgent|Experimental_Agent)\s*\(\s*\{/g,
    )) {
      const fnName = m[1]!;
      const braceIdx = (m.index ?? 0) + m[0].length - 1;
      const balanced = extractBalancedBlock(commentMask, braceIdx, "{", "}", 5000, fileLang);
      if (!balanced) continue;
      const body = balanced.inner;
      // Single-step `generateText({ model, tools })` defaults to 1 step in Vercel AI SDK — only multi-step calls are loops
      if (
        fnName !== "ToolLoopAgent" &&
        fnName !== "Experimental_Agent" &&
        !/\bmaxSteps\b|\bstopWhen\b/.test(body)
      ) {
        continue;
      }
      const line = lineNumberAt(content, m.index ?? 0);
      const guardrails = inspectGuardrails(body, "loop", undefined, fileLang);
      const loopId = `loop:vercel-ai:${slugify(file.relativePath)}:${line}`;
      builder.addNode({
        id: loopId,
        kind: "loop",
        label: `${posixBasename(file.name, file.ext)} (${fnName} loop)`,
        subtitle: guardrails.bounded
          ? (guardrails.boundSignal ?? "bounded")
          : "UNBOUNDED tool loop",
        description: `Vercel AI SDK multi-step tool loop (${fnName})`,
        filePath: file.relativePath,
        line,
        framework: "Vercel AI SDK",
        scope: "runtime",
        loopMeta: {
          loopKind: "react-tool",
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          cycleNodeIds: [loopId],
        },
        tags: ["loop", "vercel-ai-sdk", "react-tool"],
        ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
      });
      builder.loops.push({
        id: loopId,
        nodeId: loopId,
        name: `${posixBasename(file.name, file.ext)}: ${fnName}`,
        loopKind: "react-tool",
        framework: "Vercel AI SDK",
        filePath: file.relativePath,
        line,
        bounded: guardrails.bounded,
        ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
        hasBackpressure: guardrails.hasBackpressure,
        backpressureSignals: guardrails.backpressureSignals,
        hasHitlGate: guardrails.hasHitlGate,
        cyclePath: ["LLM", "Tools", "LLM"],
        severity: !guardrails.bounded
          ? "critical"
          : !guardrails.hasBackpressure
            ? "warning"
            : "healthy",
      });
    }
  }

  // 8. Ralph Loops (scan ALL top-level balanced `do ... done` loops in comment-stripped shell scripts)
  if (isShell) {
    const cleanShell = stripCommentsForGuardrailCheck(content, "shell");
    const shellNoStrings = maskCommentsAndStrings(cleanShell, "shell", true);
    const loopHeaderRe =
      /\b(?:(?:while|until)\s+(?:true|:|\[\[?[^\n]+\]\]?|[^\n;]+)|for\s+(?:\w+\s+in\s+[^\n]+|\(\([^\n]+\)\)))\s*;?\s*\n?\s*do\b/g;
    let lastDetectedLoopEnd = -1;
    // Match loop headers against `shellNoStrings` so loops inside README/template heredocs are ignored!
    for (const hdr of shellNoStrings.matchAll(loopHeaderRe)) {
      if ((hdr.index ?? 0) < lastDetectedLoopEnd) continue;
      const bodyStart = (hdr.index ?? 0) + hdr[0].length;
      const rawHdr = cleanShell.slice(hdr.index ?? 0, bodyStart);
      // Match balanced `do` / `done` depth outside single/double quotes AND shell heredocs (`<<'EOF'...EOF`)
      // so strings like `echo "Checking if done..."` or heredoc prompts never prematurely terminate `loopBody`.
      let depth = 1;
      let bodyEnd = cleanShell.length;
      let shQuote: "'" | '"' | null = null;
      let pendingHeredocDelim: string | null = null;
      let activeHeredocDelim: string | null = null;
      for (let i = bodyStart; i < cleanShell.length; i += 1) {
        const ch = cleanShell[i]!;
        if (activeHeredocDelim !== null) {
          const lineEnd = cleanShell.indexOf("\n", i);
          const endOfLine = lineEnd >= 0 ? lineEnd : cleanShell.length;
          const lineText = cleanShell.slice(i, endOfLine).replace(/^\t+/, "").trimEnd();
          if (lineText === activeHeredocDelim) {
            activeHeredocDelim = null;
          }
          i = endOfLine;
          continue;
        }
        if (ch === "\n" && pendingHeredocDelim !== null) {
          activeHeredocDelim = pendingHeredocDelim;
          pendingHeredocDelim = null;
          continue;
        }
        if (shQuote) {
          if (shQuote === '"' && ch === "\\" && i + 1 < cleanShell.length) {
            i += 1;
            continue;
          }
          if (ch === shQuote) shQuote = null;
          continue;
        }
        if (ch === "\\" && i + 1 < cleanShell.length) {
          i += 1;
          continue;
        }
        if (ch === "'" || ch === '"') {
          shQuote = ch;
          continue;
        }
        if (ch === "<" && cleanShell[i + 1] === "<" && cleanShell[i + 2] !== "<") {
          const hdMatch = cleanShell
            .slice(i + 2, i + 60)
            .match(/^[-~]?\s*\\?['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
          if (hdMatch) {
            pendingHeredocDelim = hdMatch[1]!;
            i += 1 + hdMatch[0].length;
            continue;
          }
        }
        if (ch === "d" && (i === 0 || !/[A-Za-z0-9_-]/.test(cleanShell[i - 1]!))) {
          if (
            cleanShell.startsWith("done", i) &&
            (i + 4 >= cleanShell.length || !/[A-Za-z0-9_-]/.test(cleanShell[i + 4]!))
          ) {
            depth -= 1;
            if (depth === 0) {
              bodyEnd = i;
              break;
            }
            i += 3;
            continue;
          }
          if (
            cleanShell.startsWith("do", i) &&
            (i + 2 >= cleanShell.length || !/[A-Za-z0-9_-]/.test(cleanShell[i + 2]!))
          ) {
            depth += 1;
            i += 1;
            continue;
          }
        }
      }
      const loopBody = cleanShell.slice(bodyStart, bodyEnd);
      const maskedLoopBody = shellNoStrings.slice(bodyStart, bodyEnd);
      // Match CLI agent invocations only in live unquoted shell commands (so `echo "updating progress.md for claude"`
      // never triggers a false Ralph loop), while allowing explicit Ralph state variables/flags (`PROMPT_FILE`, `PROMISE_TOKEN`, `AGENT_CMD`).
      const invokesAgentInLoop =
        /(?:^|[|;&\n\s`(])(?:claude|codex|aider|goose|opencode|gemini|llm)(?:\s|$)/m.test(
          maskedLoopBody,
        ) ||
        /\b(?:PROMPT_FILE|PROMISE_TOKEN|AGENT_CMD)\b/.test(maskedLoopBody) ||
        /(?:^|[|;&\n\s`(])(?:cat|head|tail|grep|jq|<)\s+[^\n]*?(?:PROMPT\.md|prd\.json|progress\.md)/im.test(
          loopBody,
        );
      if (!invokesAgentInLoop) continue;
      lastDetectedLoopEnd = bodyEnd;
      const line = lineNumberAt(cleanShell, hdr.index ?? 0);
      // Extract top-level cap variable assignments above this loop strictly for resolving variable
      // values referenced in the loop header or exit guard (NEVER inject unused `MAX_ITERATIONS=5`
      // declarations into the snippet where they would falsely bound an infinite `while true`).
      const beforeLoop = cleanShell.slice(0, hdr.index ?? 0);
      const shellCapValues = new Map<string, string>();
      for (const m of beforeLoop.matchAll(
        /^[ \t]*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*([^\n;#]+)/gm,
      )) {
        const varName = m[1]!;
        const rawVal = m[2]!.trim().replace(/^["']|["']$/g, "");
        shellCapValues.set(varName, rawVal);
      }
      const scopedShellSnippet = `${rawHdr}\n${loopBody}`;
      const guardrails = inspectGuardrails(
        scopedShellSnippet,
        "shell",
        rawHdr,
        "shell",
        shellCapValues,
      );
      const loopId = `loop:ralph:${slugify(file.relativePath)}:${line}`;
      builder.addNode({
        id: loopId,
        kind: "loop",
        label: `${file.name} (Ralph Loop)`,
        subtitle: guardrails.bounded
          ? (guardrails.boundSignal ?? "bounded")
          : "UNBOUNDED shell loop",
        description: `Disk-backed autonomous coding agent loop in ${file.relativePath}`,
        filePath: file.relativePath,
        line,
        framework: "Ralph Loop",
        scope: "runtime",
        lines,
        estimatedTokens: estimateTokens(content),
        loopMeta: {
          loopKind: "ralph-reset",
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          ...(guardrails.exitCondition ? { exitCondition: guardrails.exitCondition } : {}),
          cycleNodeIds: [loopId],
        },
        tags: ["loop", "ralph-loop", "shell", guardrails.bounded ? "bounded" : "unbounded"],
        ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
      });
      builder.loops.push({
        id: loopId,
        nodeId: loopId,
        name: `${file.name} (Ralph Loop)`,
        loopKind: "ralph-reset",
        framework: "Ralph Loop",
        filePath: file.relativePath,
        line,
        bounded: guardrails.bounded,
        ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
        hasBackpressure: guardrails.hasBackpressure,
        backpressureSignals: guardrails.backpressureSignals,
        hasHitlGate: guardrails.hasHitlGate,
        ...(guardrails.exitCondition ? { exitCondition: guardrails.exitCondition } : {}),
        cyclePath: ["Fresh Context", "Execute 1 Task", "Verify & Commit", "Fresh Context"],
        severity: !guardrails.bounded
          ? "critical"
          : !guardrails.hasBackpressure
            ? "warning"
            : "healthy",
      });
    }
  }

  // 9. Custom imperative agent loops in TS/JS/Python (run on `codeMask` so comments & scaffold template strings never false-trigger)
  if (!isShell && !isTestOrFixturePath(file.relativePath)) {
    const hasAgentApiContext =
      /\b(?:anthropic|openai|@google\/genai|google\.genai|langchain|langgraph|messages\.(?:create|stream)|chat\.completions|responses\.create|generateContent|generateObject|streamObject|ainvoke|astream|runAgent|runFreshAgentPass|agentLoop|ralph|evaluate|evaluator|critique|reflection)\b/i.test(
        codeMask,
      ) ||
      /(?:from\s+["'](?:@anthropic-ai\/sdk|openai|@google\/genai)["']|\b(?:import|from)\s+(?:anthropic|openai|google\.genai)\b)/.test(
        content,
      );
    if (hasAgentApiContext) {
      const loopStartRegex = isPython
        ? /^(?:[ \t]*)(while\s+[^\n:]+:|for\s+\w+\s+in\s+range\s*\([^\n]*\):)/gm
        : /\b(while|for)\s*\(|\b(do)\s*\{/g;
      let match: RegExpExecArray | null;
      let foundInFile = 0;
      while ((match = loopStartRegex.exec(codeMask)) !== null && foundInFile < 3) {
        const startIdx = match.index;
        let header: string;
        let bodySnippet: string;
        let maskedBodySnippet: string;

        if (isPython) {
          header = content
            .slice(
              startIdx,
              content.indexOf("\n", startIdx) >= 0
                ? content.indexOf("\n", startIdx)
                : content.length,
            )
            .trim();
          bodySnippet = extractPythonIndentedBlock(content, startIdx, 16_000);
          maskedBodySnippet = extractPythonIndentedBlock(codeMask, startIdx, 16_000);
        } else if (match[2] === "do") {
          const openBraceIdx = startIdx + match[0].length - 1;
          const balanced = extractBalancedBlock(content, openBraceIdx, "{", "}", 24_000, fileLang);
          if (!balanced) continue;
          const afterBrace = codeMask.slice(balanced.endIdx, balanced.endIdx + 120);
          const whileRel = afterBrace.match(/^\s*while\s*\(/);
          if (!whileRel) continue;
          const whileOpenIdx = balanced.endIdx + whileRel[0].length - 1;
          const condBalanced = extractBalancedBlock(
            content,
            whileOpenIdx,
            "(",
            ")",
            1200,
            fileLang,
          );
          if (!condBalanced) continue;
          header = `while (${condBalanced.inner})`;
          bodySnippet = content.slice(openBraceIdx + 1, balanced.endIdx - 1);
          maskedBodySnippet = codeMask.slice(openBraceIdx + 1, balanced.endIdx - 1);
        } else {
          const openParenIdx = startIdx + match[0].length - 1;
          const condBalanced = extractBalancedBlock(
            content,
            openParenIdx,
            "(",
            ")",
            1200,
            fileLang,
          );
          if (!condBalanced) continue;
          const afterCond = codeMask.slice(condBalanced.endIdx, condBalanced.endIdx + 40);
          const braceRel = afterCond.match(/^\s*\{/);
          if (!braceRel) continue;
          const openBraceIdx = condBalanced.endIdx + braceRel[0].length - 1;
          header = `${match[1]}(${condBalanced.inner}) {`;
          // Skip collection iteration loops like `for (const tc of response.toolCalls)` or `for (const k in obj)`
          if (
            match[1] === "for" &&
            !condBalanced.inner.includes(";") &&
            /\b(?:of|in)\b/.test(condBalanced.inner)
          ) {
            continue;
          }
          const balanced = extractBalancedBlock(content, openBraceIdx, "{", "}", 24_000, fileLang);
          const bodyEndIdx = balanced ? balanced.endIdx - 1 : openBraceIdx + 2400;
          bodySnippet = content.slice(openBraceIdx + 1, bodyEndIdx);
          maskedBodySnippet = codeMask.slice(openBraceIdx + 1, bodyEndIdx);
        }

        // Inspect ONLY live code (comment & string masked) inside the loop body for real LLM/agent calls
        const hasLlmOrAgentCall =
          /\b(?:messages\.(?:create|stream)|chat\.completions|responses\.create|generateContent|generateObject|streamObject|llm\.a?invoke|model\.a?invoke|agent\.a?(?:run|invoke)|\.a?stream\s*\(|runTurn|runAgent\w*\s*\(|runFreshAgentPass\s*\(|generate\s*\(|evaluate\s*\(|critique\s*\(|callTool\s*\(|executeTool\s*\()/i.test(
            maskedBodySnippet,
          );
        if (!hasLlmOrAgentCall) continue;
        foundInFile += 1;
        const line = lineNumberAt(content, startIdx);
        const preWindow = commentMask.slice(Math.max(0, startIdx - 180), startIdx);
        const isInfiniteHdr =
          /(?:^\s*while\s*\(\s*(?:true|1)\s*\)|^\s*while\s+(?:True|1)\s*:|^\s*for\s*\(\s*;\s*;\s*\))/i.test(
            header,
          );
        const guardrails = inspectGuardrails(
          isInfiniteHdr ? `${header}\n${bodySnippet}` : `${preWindow}\n${header}\n${bodySnippet}`,
          "loop",
          header,
          fileLang,
        );
        const loopKind: AgenticLoopKind = /\b(?:ralph|runFreshAgentPass|freshContext)\b/i.test(
          `${preWindow}\n${bodySnippet}`,
        )
          ? "ralph-reset"
          : /\b(?:eval|critic|judge|review|score|rubric)\b/i.test(bodySnippet)
            ? "evaluator-optimizer"
            : /\b(?:plan|replan)\b/i.test(bodySnippet)
              ? "plan-execute"
              : /\b(?:tool_calls|toolCalls|callTool|executeTool)\b/i.test(bodySnippet)
                ? "react-tool"
                : "retry-loop";
        const loopId = `loop:custom:${slugify(file.relativePath)}:${line}`;
        builder.addNode({
          id: loopId,
          kind: "loop",
          label: `${posixBasename(file.name, file.ext)}:${line} (${loopKind})`,
          subtitle: guardrails.bounded ? (guardrails.boundSignal ?? "bounded") : "UNBOUNDED loop",
          description: `Custom ${loopKind} agentic loop detected at ${file.relativePath}:${line}`,
          filePath: file.relativePath,
          line,
          framework: "Custom Agent Loop",
          scope: "runtime",
          loopMeta: {
            loopKind,
            bounded: guardrails.bounded,
            ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
            hasBackpressure: guardrails.hasBackpressure,
            backpressureSignals: guardrails.backpressureSignals,
            hasHitlGate: guardrails.hasHitlGate,
            ...(guardrails.exitCondition ? { exitCondition: guardrails.exitCondition } : {}),
            cycleNodeIds: [loopId],
          },
          tags: ["loop", loopKind, guardrails.bounded ? "bounded" : "unbounded"],
          ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
        });
        builder.loops.push({
          id: loopId,
          nodeId: loopId,
          name: `${posixBasename(file.name, file.ext)}:${line}`,
          loopKind,
          framework: "Custom Agent Loop",
          filePath: file.relativePath,
          line,
          bounded: guardrails.bounded,
          ...(guardrails.boundSignal ? { boundSignal: guardrails.boundSignal } : {}),
          hasBackpressure: guardrails.hasBackpressure,
          backpressureSignals: guardrails.backpressureSignals,
          hasHitlGate: guardrails.hasHitlGate,
          ...(guardrails.exitCondition ? { exitCondition: guardrails.exitCondition } : {}),
          cyclePath:
            loopKind === "evaluator-optimizer"
              ? ["Generate", "Evaluate", "Refine", "Generate"]
              : loopKind === "react-tool"
                ? ["Reason", "Tool Call", "Observe", "Reason"]
                : ["Step", "Check", "Retry"],
          severity: !guardrails.bounded
            ? "critical"
            : !guardrails.hasBackpressure
              ? "warning"
              : "healthy",
        });
      }
    }
  }

  // 10. Exported TypeScript / JS Parallel Fan-Out & Synthesis Orchestrators
  if (
    !isShell &&
    !isPython &&
    !isTestOrFixturePath(file.relativePath) &&
    /\bPromise\.(?:all|allSettled)\s*\(/.test(codeMask) &&
    /\b(?:maxConcurrency|MAX_CONCURRENCY|fanOut|runFanOut|fan_out)\b/i.test(codeMask) &&
    /\b(?:synthesize|reduce|mergeResults|runWorker|executeWorker)\b/i.test(codeMask) &&
    !/\b(?:StateGraph|MessageGraph|createWorkflow)\b/.test(codeMask)
  ) {
    const fnMatch = codeMask.match(
      /export\s+(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
    );
    const graphName = fnMatch?.[1] ?? posixBasename(file.name, file.ext);
    const line = fnMatch?.index !== undefined ? lineNumberAt(content, fnMatch.index) : 1;
    const graphId = `graph:fanout:${slugify(file.relativePath)}:${slugify(graphName)}`;
    const hasConcurrencyCap = /\b(?:maxConcurrency|MAX_CONCURRENCY)\b/.test(codeMask);
    const hasTimeout = /\bAbortSignal\.timeout\b|\bTIMEOUT_MS\b/i.test(codeMask);
    builder.addNode({
      id: graphId,
      kind: "graph",
      label: `${graphName} (Fan-Out Graph)`,
      subtitle: `${hasConcurrencyCap ? "concurrency-capped" : "parallel"} · ${hasTimeout ? "timeout-guarded" : "Promise.all"}`,
      description: `Parallel fan-out / synthesis orchestrator in ${file.relativePath}`,
      filePath: file.relativePath,
      line,
      framework: "TypeScript Fan-Out",
      scope: "runtime",
      lines,
      estimatedTokens: estimateTokens(content),
      tags: ["graph", "parallel-fanout", ...(hasConcurrencyCap ? ["bounded"] : [])],
      ...(includePreview ? { excerpt: makeExcerpt(content, line) } : {}),
    });
    const planId = `graph-node:${graphId}:plan`;
    const workersId = `graph-node:${graphId}:workers`;
    const synthId = `graph-node:${graphId}:synthesize`;
    builder.addNode({
      id: planId,
      kind: "graph-node",
      label: "plan",
      subtitle: "fan-out splitter",
      filePath: file.relativePath,
      line,
      framework: "TypeScript Fan-Out",
      parentGraphId: graphId,
      tags: ["fan-out"],
    });
    builder.addNode({
      id: workersId,
      kind: "graph-node",
      label: "workers",
      subtitle: "Promise.allSettled pool",
      filePath: file.relativePath,
      line,
      framework: "TypeScript Fan-Out",
      parentGraphId: graphId,
      tags: ["parallel", "worker"],
    });
    builder.addNode({
      id: synthId,
      kind: "graph-node",
      label: "synthesize",
      subtitle: "fan-in reducer",
      filePath: file.relativePath,
      line,
      framework: "TypeScript Fan-Out",
      parentGraphId: graphId,
      tags: ["fan-in"],
    });
    builder.addEdge({ source: graphId, target: planId, kind: "flow", label: "entry" });
    builder.addEdge({ source: planId, target: workersId, kind: "parallel", label: "fan-out" });
    builder.addEdge({ source: workersId, target: synthId, kind: "parallel", label: "fan-in" });
  }
}

export const scanWorkspaceAgenticGraph = Effect.fn("AgenticGraphScanner.scanWorkspaceAgenticGraph")(
  function* (options: { readonly cwd: string; readonly includeContentPreview?: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const startedAt = yield* Clock.currentTimeMillis;
    const includePreview = options.includeContentPreview ?? true;
    const builder = new GraphBuilder();

    const { files, truncated } = yield* collectWorkspaceFiles(fs, path, options.cwd);

    // Track sibling asset counts for skill directories
    const dirChildCounts = new Map<string, { scripts: number; references: number }>();
    for (const file of files) {
      const scriptsMatch = file.relativePath.match(/^(.+)\/scripts\/[^/]+$/);
      if (scriptsMatch) {
        const parent = scriptsMatch[1]!;
        const curr = dirChildCounts.get(parent) ?? { scripts: 0, references: 0 };
        curr.scripts += 1;
        dirChildCounts.set(parent, curr);
      }
      const refsMatch = file.relativePath.match(/^(.+)\/references\/[^/]+$/);
      if (refsMatch) {
        const parent = refsMatch[1]!;
        const curr = dirChildCounts.get(parent) ?? { scripts: 0, references: 0 };
        curr.references += 1;
        dirChildCounts.set(parent, curr);
      }
    }

    // Track raw contents for cross-linking after all nodes are collected
    const nodeTexts = new Map<string, string>();
    const skillsBySlug = new Map<string, Array<{ id: string; hash: string; filePath: string }>>();

    for (const file of files) {
      // 1. IDE & coding-agent skills (only standard hidden IDE skill directories)
      if (isIdeSkillFile(file)) {
        const content = yield* safeReadText(fs, file.absolutePath);
        if (content === null) continue;
        const fm = parseFrontmatter(content);
        const skillDir = posixDirname(file.relativePath);
        const folderSlug = posixBasename(skillDir);
        const name = getStringField(fm.data, "name") ?? folderSlug;
        const description =
          getStringField(fm.data, "description") ?? extractFirstParagraph(fm.body);
        const ecosystem = classifySkillEcosystem(file.relativePath);
        const counts = dirChildCounts.get(skillDir) ?? { scripts: 0, references: 0 };
        const lines = countLines(content);
        const estimatedTokens = estimateTokens(content);
        const hash = shortHash(content);
        const id = `skill:${slugify(file.relativePath)}`;

        builder.addNode({
          id,
          kind: "skill",
          label: name,
          subtitle: `${ecosystem} · ${lines} lines`,
          ...(description ? { description } : {}),
          filePath: file.relativePath,
          line: 1,
          framework: ecosystem,
          scope: "on-demand",
          lines,
          estimatedTokens,
          scriptCount: counts.scripts,
          referenceCount: counts.references,
          tags: [
            "skill",
            ecosystem.toLowerCase().replace(/\s+/g, "-"),
            ...(counts.scripts > 0 ? ["has-scripts"] : []),
            ...(counts.references > 0 ? ["has-references"] : []),
          ],
          ...(includePreview ? { excerpt: makeExcerpt(content) } : {}),
          contentHash: hash,
        });
        nodeTexts.set(id, content);
        const list = skillsBySlug.get(name.toLowerCase()) ?? [];
        list.push({ id, hash, filePath: file.relativePath });
        skillsBySlug.set(name.toLowerCase(), list);
        continue;
      }

      // 2. Rules & Always-On Instructions
      if (isRuleFile(file)) {
        const content = yield* safeReadText(fs, file.absolutePath);
        if (content === null) continue;
        const fm = parseFrontmatter(content);
        const framework = classifyRuleFramework(file.relativePath, file.name);
        const explicitGlobs = [
          ...getStringArrayField(fm.data, "globs"),
          ...getStringArrayField(fm.data, "applyTo"),
          ...getStringArrayField(fm.data, "paths"),
        ];
        const alwaysApplyFlag = fm.data.alwaysApply;
        const isCursorRule = /(?:^|\/)\.cursor\/rules\//i.test(file.relativePath);
        const isNestedSubtreeRule =
          ALWAYS_ON_RULE_FILENAMES.has(file.name) &&
          file.relativePath.includes("/") &&
          !file.relativePath.startsWith(".github/") &&
          file.relativePath !== ".claude/CLAUDE.md" &&
          file.relativePath !== ".claude/CLAUDE.local.md";
        const globs =
          explicitGlobs.length > 0
            ? explicitGlobs
            : isNestedSubtreeRule
              ? [`${posixDirname(file.relativePath)}/**`]
              : [];

        let scope: AgenticNodeScope;
        if (alwaysApplyFlag === true) {
          scope = "always-on";
        } else if (globs.length > 0) {
          scope = "glob-scoped";
        } else if (isCursorRule) {
          // Cursor `.cursor/rules/*.mdc` with omitted `alwaysApply` & empty `globs` is an
          // "Agent Requested" on-demand rule (never always-on unless `alwaysApply: true`).
          scope = "on-demand";
        } else {
          scope = "always-on";
        }

        const scopeLabel =
          scope === "always-on"
            ? "Always-on"
            : scope === "glob-scoped"
              ? "Glob-scoped"
              : "On-demand";
        const lines = countLines(content);
        const estimatedTokens = estimateTokens(content);
        const description =
          getStringField(fm.data, "description") ??
          extractFirstHeading(fm.body) ??
          extractFirstParagraph(fm.body);
        const id = `rule:${slugify(file.relativePath)}`;
        const label =
          file.relativePath === file.name
            ? file.name
            : `${file.name} (${posixDirname(file.relativePath)})`;

        builder.addNode({
          id,
          kind: "rule",
          label,
          subtitle: `${scopeLabel} · ~${estimatedTokens} tok`,
          ...(description ? { description } : {}),
          filePath: file.relativePath,
          line: 1,
          framework,
          scope,
          ...(globs.length > 0 ? { globs } : {}),
          lines,
          estimatedTokens,
          tags: ["rule", scope, framework.toLowerCase().replace(/\s+/g, "-")],
          ...(includePreview ? { excerpt: makeExcerpt(content) } : {}),
          contentHash: shortHash(content),
        });
        nodeTexts.set(id, content);
        continue;
      }

      // 3. Agents / Subagents
      if (isAgentFile(file)) {
        const content = yield* safeReadText(fs, file.absolutePath);
        if (content === null) continue;
        const fm = parseFrontmatter(content);
        const name = getStringField(fm.data, "name") ?? posixBasename(file.name, file.ext);
        const description =
          getStringField(fm.data, "description") ?? extractFirstParagraph(fm.body);
        const framework = file.relativePath.includes(".claude/")
          ? "Claude Code"
          : file.relativePath.includes(".cursor/")
            ? "Cursor"
            : "Agent Definition";
        const id = `agent:${slugify(file.relativePath)}`;
        builder.addNode({
          id,
          kind: "agent",
          label: name,
          subtitle: `${framework} subagent`,
          ...(description ? { description } : {}),
          filePath: file.relativePath,
          line: 1,
          framework,
          scope: "on-demand",
          lines: countLines(content),
          estimatedTokens: estimateTokens(content),
          tags: ["agent", "subagent"],
          ...(includePreview ? { excerpt: makeExcerpt(content) } : {}),
          contentHash: shortHash(content),
        });
        nodeTexts.set(id, content);
        continue;
      }

      // 4. Slash Commands & Prompt Workflows
      if (isCommandOrPromptWorkflowFile(file)) {
        const content = yield* safeReadText(fs, file.absolutePath);
        if (content === null) continue;
        const fm = parseFrontmatter(content);
        const name =
          getStringField(fm.data, "name") ??
          `/${posixBasename(file.name, file.ext).replace(/\.prompt$/, "")}`;
        const description =
          getStringField(fm.data, "description") ?? extractFirstParagraph(fm.body);
        const framework = file.relativePath.includes(".claude/")
          ? "Claude Code"
          : file.relativePath.includes(".cursor/")
            ? "Cursor"
            : "Agent Command";
        const id = `command:${slugify(file.relativePath)}`;
        builder.addNode({
          id,
          kind: "command",
          label: name,
          subtitle: `${framework} command`,
          ...(description ? { description } : {}),
          filePath: file.relativePath,
          line: 1,
          framework,
          scope: "on-demand",
          lines: countLines(content),
          estimatedTokens: estimateTokens(content),
          tags: ["command", "prompt"],
          ...(includePreview ? { excerpt: makeExcerpt(content) } : {}),
          contentHash: shortHash(content),
        });
        nodeTexts.set(id, content);
        continue;
      }

      // 5 & 6. Hooks and MCP Server configs (allow a single JSON file to define both)
      const isHooksCfg = isHooksConfigFile(file);
      const isMcpCfg = isMcpConfigFile(file);
      if (isHooksCfg || isMcpCfg) {
        const content = yield* safeReadText(fs, file.absolutePath);
        if (content !== null) {
          if (isHooksCfg) {
            yield* parseHooksJson(fs, path, options.cwd, builder, file, content, includePreview);
          }
          if (isMcpCfg) {
            parseMcpConfig(builder, file, content, includePreview, options.cwd);
          }
        }
        continue;
      }

      // 7. Cinderdeck TOML Workflows
      if (isCinderdeckWorkflowToml(file)) {
        const content = yield* safeReadText(fs, file.absolutePath);
        if (content !== null) {
          parseCinderdeckTomlWorkflows(builder, file, content, includePreview);
        }
        continue;
      }

      // 8. Code-level Graphs & Agentic Loops
      if (CODE_EXTENSIONS.has(file.ext)) {
        const content = yield* safeReadText(fs, file.absolutePath);
        if (content !== null) {
          analyzeCodeFile(builder, file, content, includePreview);
        }
      }
    }

    const allNodes = [...builder.nodes.values()];
    const rules = allNodes.filter((n) => n.kind === "rule");
    const skills = allNodes.filter((n) => n.kind === "skill");
    const agents = allNodes.filter((n) => n.kind === "agent");
    const hooks = allNodes.filter((n) => n.kind === "hook");
    const mcpServers = allNodes.filter((n) => n.kind === "mcp");
    const graphsAndLoops = allNodes.filter(
      (n) => n.kind === "graph" || n.kind === "loop" || n.kind === "workflow",
    );

    // Mirror links & drift detection across duplicate skills (e.g. .agents/skills vs .claude/skills vs skills/)
    for (const [slug, group] of skillsBySlug.entries()) {
      if (group.length < 2) continue;
      const primary = group[0]!;
      const uniqueHashes = new Set(group.map((g) => g.hash));
      for (let i = 1; i < group.length; i += 1) {
        const mirror = group[i]!;
        const drifted = mirror.hash !== primary.hash;
        builder.addEdge({
          source: primary.id,
          target: mirror.id,
          kind: "mirrors",
          label: drifted ? "drifted mirror" : "mirror",
        });
      }
      if (uniqueHashes.size > 1) {
        builder.addFinding({
          code: "duplicate-mirror-drift",
          severity: "warning",
          title: `Skill "${slug}" mirrors have drifted out of sync`,
          detail: `${group.length} copies of "${slug}" exist (${group.map((g) => g.filePath).join(", ")}) with ${uniqueHashes.size} distinct versions.`,
          recommendation:
            "Consolidate onto one canonical SKILL.md source of truth and sync or symlink mirror directories so every agent runtime follows identical instructions.",
          nodeIds: group.map((g) => g.id),
          filePath: primary.filePath,
          recommendedPresetId: "resolve-conflicts-drift",
        });
      }
    }

    const escapeRegExp = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matchesArtifactRef = (text: string, label: string, filePath?: string): boolean => {
      if (filePath && text.toLowerCase().includes(filePath.toLowerCase())) return true;
      const slug = label.trim();
      if (!slug) return false;
      if (slug.length < 4) {
        // Short identifiers like "db", "fs", "ai" require explicit backtick or path delimiter to avoid false positives
        const shortRe = new RegExp(`(?:\`|/)${escapeRegExp(slug)}(?:\`|\\.md|/|$)`, "i");
        return shortRe.test(text);
      }
      const boundaryRe = new RegExp(`(?<![a-z0-9_-])${escapeRegExp(slug)}(?![a-z0-9_-])`, "i");
      return boundaryRe.test(text);
    };

    // Link Rules -> Rules, Rules -> Skills, Agents/Commands -> Skills, Any -> MCP servers
    for (const [sourceId, text] of nodeTexts.entries()) {
      const sourceNode = builder.nodes.get(sourceId);
      if (!sourceNode) continue;

      // Rule -> Rule references (e.g. CLAUDE.md pointing to AGENTS.md)
      if (sourceNode.kind === "rule") {
        for (const otherRule of rules) {
          if (otherRule.id === sourceId || !otherRule.filePath) continue;
          const base = posixBasename(otherRule.filePath);
          if (
            text.toLowerCase().includes(otherRule.filePath.toLowerCase()) ||
            (text.length < 160 && matchesArtifactRef(text, base))
          ) {
            builder.addEdge({
              source: sourceId,
              target: otherRule.id,
              kind: "references",
              label: "references",
            });
          }
        }
      }

      // Rule / Agent / Command -> Skills (word-boundary / path match)
      for (const skill of skills) {
        if (skill.id === sourceId) continue;
        if (matchesArtifactRef(text, skill.label, skill.filePath)) {
          builder.addEdge({
            source: sourceId,
            target: skill.id,
            kind: sourceNode.kind === "rule" ? "governs" : "invokes",
            label: sourceNode.kind === "rule" ? "governs" : "uses skill",
          });
        }
      }

      // Any artifact -> MCP servers (avoid generic English words like "GitHub Actions" matching `github` MCP)
      for (const mcp of mcpServers) {
        const lowerSlug = mcp.label.toLowerCase();
        const matched = COMMON_PLATFORM_NAMES.has(lowerSlug)
          ? new RegExp(
              `(?:\`${escapeRegExp(mcp.label)}\`|\\b${escapeRegExp(mcp.label)}\\s+mcp\\b|\\bmcp\\b[^\\n]{0,40}\\b${escapeRegExp(mcp.label)}\\b|server-${escapeRegExp(mcp.label)})`,
              "i",
            ).test(text)
          : matchesArtifactRef(text, mcp.label);
        if (matched) {
          builder.addEdge({
            source: sourceId,
            target: mcp.id,
            kind: "uses-tool",
            label: "MCP",
          });
        }
      }
    }

    // Primary root rule governs top-level agents & top-level graphs/workflows (avoid O(N*M) spaghetti)
    const rootRules = rules.filter(
      (r) => r.scope === "always-on" && r.filePath && !r.filePath.includes("/"),
    );
    const primaryRootRule =
      rootRules.find((r) => r.filePath === "AGENTS.md") ??
      rootRules.find((r) => r.filePath === "CLAUDE.md") ??
      rootRules[0];
    if (primaryRootRule) {
      const topLevelRuntimeTargets = [...graphsAndLoops.filter((g) => !g.parentGraphId), ...agents];
      for (const target of topLevelRuntimeTargets) {
        builder.addEdge({
          source: primaryRootRule.id,
          target: target.id,
          kind: "governs",
          label: "governs",
        });
      }
    }

    // Lifecycle hooks intercept relevant targets (Stop hooks -> agents & shell/stop loops; matcher hooks -> agents)
    for (const hook of hooks) {
      const isStop = hook.tags.has("stop-hook");
      const hookTargets = isStop
        ? [
            ...agents,
            ...graphsAndLoops.filter(
              (g) => g.kind === "loop" && g.loopMeta?.loopKind === "ralph-reset",
            ),
          ]
        : agents;
      for (const target of hookTargets) {
        if (target.id === hook.id) continue;
        builder.addEdge({
          source: hook.id,
          target: target.id,
          kind: "intercepts",
          label: isStop ? "stop gate" : "hook",
        });
      }
    }

    for (const loop of builder.loops) {
      if (!loop.bounded) {
        builder.addFinding({
          code: "unbounded-loop",
          severity: "critical",
          title: `Unbounded loop detected: ${loop.name}`,
          detail: `No iteration cap, recursion limit, maxSteps, or stop_hook_active guardrail was detected around ${loop.filePath ?? loop.name}. Unbounded cyclic agent loops risk runaway token burn and infinite retries.`,
          recommendation:
            "Enforce a deterministic code-owned governor ceiling (max_iterations / recursion_limit / maxSteps) plus a stagnation detector and explicit fallback exit.",
          nodeIds: [loop.nodeId],
          ...(loop.filePath ? { filePath: loop.filePath } : {}),
          ...(loop.line ? { line: loop.line } : {}),
          recommendedPresetId: "harden-loop-guardrails",
        });
      }
      if (!loop.hasBackpressure && loop.boundSignal !== "bounded batch cursor") {
        builder.addFinding({
          code: "missing-backpressure",
          severity: "warning",
          title: `Loop lacks external backpressure: ${loop.name}`,
          detail: `No deterministic verification (tests, typecheck, linter, or structured evaluator schema) was detected inside this cycle. Pure LLM self-critique suffers from self-grading bias.`,
          recommendation:
            "Wire external ground-truth checks (test runner, compiler/typecheck, or typed structured evaluator rubric) into the loop feedback edge.",
          nodeIds: [loop.nodeId],
          ...(loop.filePath ? { filePath: loop.filePath } : {}),
          ...(loop.line ? { line: loop.line } : {}),
          recommendedPresetId: "harden-loop-guardrails",
        });
      }
      // Ralph disk loops are intentionally headless/autonomous (governed by MAX_ITERATIONS + backpressure),
      // so reserve `missing-hitl-gate` for stateful evaluator-optimizer & multi-agent handoff cycles.
      if (
        !loop.hasHitlGate &&
        (loop.loopKind === "evaluator-optimizer" || loop.loopKind === "multi-agent-cycle")
      ) {
        builder.addFinding({
          code: "missing-hitl-gate",
          severity: "info",
          title: `Autonomous loop lacks a human-in-the-loop approval gate: ${loop.name}`,
          detail: `No interrupt_before / requireToolApproval / requestApproval breakpoint was found in ${loop.filePath ?? loop.name}. Adding a durable approval gate before external side effects prevents unreviewed mutations.`,
          recommendation:
            "Add an explicit approval breakpoint (e.g. LangGraph interrupt_before with checkpointer or requireToolApproval) ahead of irreversible actions or escalation after max iterations.",
          nodeIds: [loop.nodeId],
          ...(loop.filePath ? { filePath: loop.filePath } : {}),
          ...(loop.line ? { line: loop.line } : {}),
          recommendedPresetId: "harden-loop-guardrails",
        });
      }
    }

    // 2. Always-on rule bloat & aggregate context budget
    let alwaysOnTokens = 0;
    let onDemandTokens = 0;
    for (const node of allNodes) {
      const tokens = node.estimatedTokens ?? 0;
      if (node.kind === "rule" && node.scope === "always-on") {
        alwaysOnTokens += tokens;
        if ((node.lines ?? 0) > 250 || tokens > 3000) {
          builder.addFinding({
            code: "bloated-always-on-rule",
            severity: tokens > 6000 ? "critical" : "warning",
            title: `Always-on rule "${node.label}" risks context rot (~${tokens.toLocaleString()} tokens)`,
            detail: `${node.filePath} loads on every session startup (${node.lines} lines, ~${tokens} tokens). Oversized always-on instructions dilute model attention and raise per-turn cost.`,
            recommendation:
              "Compress into a lean Tier-0 operating contract (< 150 lines) and move deep specs into on-demand SKILL.md playbooks or docs/ references.",
            nodeIds: [node.id],
            ...(node.filePath ? { filePath: node.filePath } : {}),
            recommendedPresetId: "compress-context-rot",
          });
        }
      } else if (
        node.kind === "skill" ||
        node.kind === "agent" ||
        node.kind === "command" ||
        node.kind === "rule"
      ) {
        onDemandTokens += tokens;
      }
    }

    if (alwaysOnTokens > 5000 && rules.filter((r) => r.scope === "always-on").length > 1) {
      const alwaysOnIds = rules.filter((r) => r.scope === "always-on").map((r) => r.id);
      builder.addFinding({
        code: "rule-overload",
        severity: "warning",
        title: `High always-on baseline context budget (~${alwaysOnTokens.toLocaleString()} tokens)`,
        detail: `${alwaysOnIds.length} always-on rule files collectively inject ~${alwaysOnTokens.toLocaleString()} tokens before the first user prompt.`,
        recommendation:
          "Audit for overlapping instructions, convert path-specific guidance into glob-scoped rules, and move deterministic invariants into hooks.",
        nodeIds: alwaysOnIds,
        recommendedPresetId: "compress-context-rot",
      });
    }

    // 3. Skill quality checks (bloated body, weak trigger description — still check drifted mirrors with distinct hashes!)
    const seenSkillVariantsForFindings = new Set<string>();
    for (const skill of skills) {
      const variantKey = `${skill.label.toLowerCase()}:${skill.contentHash ?? skill.id}`;
      // Skip only byte-identical mirrors
      if (seenSkillVariantsForFindings.has(variantKey)) continue;
      seenSkillVariantsForFindings.add(variantKey);

      if ((skill.lines ?? 0) > 500 && (skill.referenceCount ?? 0) === 0) {
        builder.addFinding({
          code: "bloated-skill",
          severity: "warning",
          title: `Skill "${skill.label}" exceeds 500 lines without references/`,
          detail: `${skill.filePath} is ${skill.lines} lines (~${skill.estimatedTokens} tokens) in a single body. Agents weight the first 100 lines most heavily.`,
          recommendation:
            "Front-load critical steps into the first 100 lines, extract deep reference material into references/, and offload deterministic steps into scripts/.",
          nodeIds: [skill.id],
          ...(skill.filePath ? { filePath: skill.filePath } : {}),
          recommendedPresetId: "sharpen-skill-triggers",
        });
      }

      if (!skill.description || skill.description.length < 35) {
        builder.addFinding({
          code: "weak-skill-trigger",
          severity: "warning",
          title: `Skill "${skill.label}" has a weak or missing trigger description`,
          detail: `Level-1 progressive disclosure relies entirely on frontmatter description to decide whether to activate "${skill.label}".`,
          recommendation:
            'Write an imperative trigger description specifying exact user intents ("Use when...") and explicit negative boundaries ("Do NOT use for...").',
          nodeIds: [skill.id],
          ...(skill.filePath ? { filePath: skill.filePath } : {}),
          recommendedPresetId: "sharpen-skill-triggers",
        });
      }
    }

    // 4. Broad MCP surface check (tool schema bloat)
    if (mcpServers.length >= 6) {
      builder.addFinding({
        code: "broad-mcp-surface",
        severity: "warning",
        title: `Broad MCP server surface (${mcpServers.length} servers configured)`,
        detail: `${mcpServers.length} MCP servers are declared across workspace configs. Exposing many tools simultaneously bloats every turn's schema context and lowers tool-selection accuracy.`,
        recommendation:
          "Scope MCP servers to dedicated subagents or on-demand skills, remove unused servers, and prefer CLI wrappers for infrequent operations.",
        nodeIds: mcpServers.map((m) => m.id),
        recommendedPresetId: "compress-context-rot",
      });
    }

    // 5. Missing Stop Hook when Claude Code / Cursor hook ecosystem is active in this repository
    const hasStopHook = hooks.some((h) => h.tags.has("stop-hook"));
    const usesClaudeOrCursorEcosystem =
      hooks.length > 0 ||
      allNodes.some(
        (n) =>
          n.framework === "Claude Code" ||
          n.framework === "Cursor" ||
          n.filePath?.startsWith(".claude/") ||
          n.filePath?.startsWith(".cursor/") ||
          n.filePath === "CLAUDE.md",
      );
    if (
      !hasStopHook &&
      usesClaudeOrCursorEcosystem &&
      (builder.loops.length > 0 || hooks.length > 0)
    ) {
      builder.addFinding({
        code: "missing-stop-hook",
        severity: "info",
        title: "No deterministic Stop verification hook configured",
        detail:
          "This repository uses agent hooks or iterative loops without a Stop/SubagentStop verification hook to enforce tests or completion criteria before exit.",
        recommendation:
          "Add a Stop hook (or deterministic verification gate) that runs fast typecheck/tests before an autonomous loop can declare completion.",
        nodeIds: hooks.length > 0 ? hooks.map((h) => h.id) : builder.loops.map((l) => l.nodeId),
        recommendedPresetId: "prose-to-hooks",
      });
    }

    const inDegree = new Map<string, number>();
    const outDegree = new Map<string, number>();
    const edges: AgenticGraphEdge[] = [];
    for (const edge of builder.edges.values()) {
      edges.push({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        kind: edge.kind,
        ...(edge.label ? { label: edge.label } : {}),
        isCycle: edge.isCycle,
        ...(edge.condition ? { condition: edge.condition } : {}),
      });
      outDegree.set(edge.source, (outDegree.get(edge.source) ?? 0) + 1);
      inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
    }

    // 6. Orphan artifact check (skills with zero non-mirror incoming/outgoing semantic links when rules exist)
    if (rules.length > 0 && skills.length > 0) {
      const nonMirrorLinked = new Set<string>();
      for (const edge of edges) {
        if (edge.kind === "mirrors") continue;
        nonMirrorLinked.add(edge.source);
        nonMirrorLinked.add(edge.target);
      }
      const orphanSkills = skills.filter((s) => !nonMirrorLinked.has(s.id));
      if (orphanSkills.length > 0) {
        const preview = orphanSkills
          .slice(0, 4)
          .map((s) => s.label)
          .join(", ");
        const suffix = orphanSkills.length > 4 ? ` (+${orphanSkills.length - 4} more)` : "";
        builder.addFinding({
          code: "orphan-artifact",
          severity: "info",
          title: `${orphanSkills.length} unlinked skill${orphanSkills.length === 1 ? "" : "s"} not referenced by rules or agents`,
          detail: `${preview}${suffix} have zero incoming or outgoing references in the agentic topology.`,
          recommendation:
            "Reference key skills from AGENTS.md or subagent playbooks (or sharpen their frontmatter trigger descriptions) so agents reliably discover them.",
          nodeIds: orphanSkills.map((s) => s.id),
          recommendedPresetId: "sharpen-skill-triggers",
        });
      }
    }

    const nodes: AgenticGraphNode[] = [...builder.nodes.values()].map((node) => ({
      id: node.id,
      kind: node.kind,
      label: node.label,
      ...(node.subtitle ? { subtitle: node.subtitle } : {}),
      ...(node.description ? { description: node.description } : {}),
      ...(node.filePath ? { filePath: node.filePath } : {}),
      ...(node.line ? { line: node.line } : {}),
      ...(node.framework ? { framework: node.framework } : {}),
      ...(node.scope ? { scope: node.scope } : {}),
      ...(node.globs ? { globs: node.globs } : {}),
      ...(node.parentGraphId ? { parentGraphId: node.parentGraphId } : {}),
      metrics: {
        ...(node.lines !== undefined ? { lines: node.lines } : {}),
        ...(node.estimatedTokens !== undefined ? { estimatedTokens: node.estimatedTokens } : {}),
        ...(node.scriptCount !== undefined ? { scriptCount: node.scriptCount } : {}),
        ...(node.referenceCount !== undefined ? { referenceCount: node.referenceCount } : {}),
        inDegree: inDegree.get(node.id) ?? 0,
        outDegree: outDegree.get(node.id) ?? 0,
      },
      ...(node.loopMeta ? { loopMeta: node.loopMeta } : {}),
      tags: [...node.tags],
      ...(node.excerpt ? { excerpt: node.excerpt } : {}),
      ...(node.contentHash ? { contentHash: node.contentHash } : {}),
      findingIds: [...node.findingIds],
    }));

    let score = 100;
    for (const finding of builder.findings) {
      if (finding.severity === "critical") score -= 18;
      else if (finding.severity === "warning") score -= 8;
      else score -= 3;
    }
    const healthScore = Math.max(0, Math.min(100, score));

    const counts = {
      graphs: nodes.filter((n) => n.kind === "graph").length,
      loops: builder.loops.length,
      unboundedLoops: builder.loops.filter((l) => !l.bounded).length,
      skills: nodes.filter((n) => n.kind === "skill").length,
      rules: nodes.filter((n) => n.kind === "rule").length,
      agents: nodes.filter((n) => n.kind === "agent").length,
      hooks: nodes.filter((n) => n.kind === "hook").length,
      mcpServers: nodes.filter((n) => n.kind === "mcp").length,
      workflows: nodes.filter((n) => n.kind === "workflow").length,
      commands: nodes.filter((n) => n.kind === "command").length,
      nodes: nodes.length,
      edges: edges.length,
      cyclicEdges: edges.filter((e) => e.isCycle).length,
      findings: builder.findings.length,
    };

    // Detect repository toolchain manifests (at root, or best 1-level monorepo child if root has none)
    // and parse real `package.json` `scripts` & `pyproject.toml` so scaffolds emit real CWD-safe commands.
    const shellQuoteSubdir = (sub: string) =>
      /^[A-Za-z0-9._/-]+$/.test(sub) ? sub : JSON.stringify(sub);
    const detectToolchainInDir = Effect.fn("detectToolchainInDir")(function* (
      dirPath: string,
      relSubdir?: string,
    ) {
      const existsHere = (relName: string) =>
        fs.exists(path.join(dirPath, relName)).pipe(Effect.orElseSucceed(() => false));
      const [
        hasCargoToml,
        hasGoMod,
        hasPackageSwift,
        hasPyproject,
        hasRequirementsTxt,
        hasPackageJson,
        hasTsConfig,
        hasPnpmLock,
        hasYarnLock,
        hasBunLock,
        hasBunLockb,
        hasUvLock,
        hasPoetryLock,
      ] = yield* Effect.all([
        existsHere("Cargo.toml"),
        existsHere("go.mod"),
        existsHere("Package.swift"),
        existsHere("pyproject.toml"),
        existsHere("requirements.txt"),
        existsHere("package.json"),
        existsHere("tsconfig.json"),
        existsHere("pnpm-lock.yaml"),
        existsHere("yarn.lock"),
        existsHere("bun.lock"),
        existsHere("bun.lockb"),
        existsHere("uv.lock"),
        existsHere("poetry.lock"),
      ]);
      const qSubdir = relSubdir ? shellQuoteSubdir(relSubdir) : undefined;
      if (hasPackageJson) {
        const pkgRaw = yield* fs
          .readFileString(path.join(dirPath, "package.json"))
          .pipe(Effect.orElseSucceed(() => ""));
        const pkgParsed = yield* decodeUnknownJson(pkgRaw).pipe(Effect.orElseSucceed(() => null));
        const pkgObj =
          pkgParsed && typeof pkgParsed === "object" && !Array.isArray(pkgParsed)
            ? (pkgParsed as Record<string, unknown>)
            : {};
        const pkgMgrField =
          typeof pkgObj.packageManager === "string" ? pkgObj.packageManager.toLowerCase() : "";
        const scriptsObj =
          pkgObj.scripts && typeof pkgObj.scripts === "object" && !Array.isArray(pkgObj.scripts)
            ? (pkgObj.scripts as Record<string, unknown>)
            : {};
        const depsObj = {
          ...(pkgObj.dependencies && typeof pkgObj.dependencies === "object"
            ? (pkgObj.dependencies as Record<string, unknown>)
            : {}),
          ...(pkgObj.devDependencies && typeof pkgObj.devDependencies === "object"
            ? (pkgObj.devDependencies as Record<string, unknown>)
            : {}),
        };
        const hasScript = (name: string) => typeof scriptsObj[name] === "string";
        const hasTypescript = hasTsConfig || typeof depsObj.typescript === "string";

        const manager =
          pkgMgrField.startsWith("pnpm") || hasPnpmLock
            ? "pnpm"
            : pkgMgrField.startsWith("bun") || hasBunLock || hasBunLockb
              ? "bun"
              : pkgMgrField.startsWith("yarn") || hasYarnLock
                ? "yarn"
                : "npm";
        // Emit CWD-safe commands when the manifest lives in a monorepo subdirectory (e.g. `agent-runtime/`)
        const mgrWithDir = qSubdir
          ? manager === "pnpm"
            ? `pnpm --dir ${qSubdir}`
            : manager === "npm"
              ? `npm --prefix ${qSubdir}`
              : manager === "yarn"
                ? `yarn --cwd ${qSubdir}`
                : `bun --cwd ${qSubdir}`
          : manager;
        const runPrefix = manager === "yarn" ? mgrWithDir : `${mgrWithDir} run`;
        // In Bun, `bun test` invokes Bun's built-in runner and ignores `package.json`'s `"test"` script;
        // use `bun run test` so the project's actual package.json test script executes!
        const testCmd = hasScript("test")
          ? manager === "bun"
            ? `${runPrefix} test`
            : `${mgrWithDir} test`
          : hasScript("test:unit")
            ? `${runPrefix} test:unit`
            : "";
        const usedCheckForTypecheck =
          !hasScript("typecheck") && !hasScript("type-check") && hasScript("check");
        const typecheckCmd = hasScript("typecheck")
          ? `${runPrefix} typecheck`
          : hasScript("type-check")
            ? `${runPrefix} type-check`
            : usedCheckForTypecheck
              ? `${runPrefix} check`
              : hasTypescript
                ? qSubdir
                  ? `(cd ${qSubdir} && npx tsc --noEmit)`
                  : "npx tsc --noEmit"
                : "";
        const lintCmd = hasScript("lint")
          ? `${runPrefix} lint`
          : hasScript("check") && !usedCheckForTypecheck
            ? `${runPrefix} check`
            : "";
        if (!testCmd && !typecheckCmd && !lintCmd) {
          return undefined;
        }
        return {
          manager,
          testCmd,
          typecheckCmd,
          lintCmd,
        } satisfies AgenticDetectedToolchain;
      }
      if (hasCargoToml) {
        const mf = qSubdir ? ` --manifest-path ${qSubdir}/Cargo.toml` : "";
        return {
          manager: "cargo",
          testCmd: `cargo test${mf}`,
          typecheckCmd: `cargo check${mf}`,
          lintCmd: `cargo clippy${mf} -- -D warnings`,
        } satisfies AgenticDetectedToolchain;
      }
      if (hasGoMod) {
        const wrap = (cmd: string) => (qSubdir ? `(cd ${qSubdir} && ${cmd})` : cmd);
        return {
          manager: "go",
          testCmd: wrap("go test ./..."),
          typecheckCmd: wrap("go vet ./..."),
          lintCmd: wrap("golangci-lint run"),
        } satisfies AgenticDetectedToolchain;
      }
      if (hasPackageSwift) {
        const wrap = (cmd: string) => (qSubdir ? `(cd ${qSubdir} && ${cmd})` : cmd);
        return {
          manager: "swift",
          testCmd: wrap("swift test"),
          typecheckCmd: wrap("swift build"),
          lintCmd: "",
        } satisfies AgenticDetectedToolchain;
      }
      if (hasPyproject || hasRequirementsTxt) {
        const pyRaw = hasPyproject
          ? yield* fs
              .readFileString(path.join(dirPath, "pyproject.toml"))
              .pipe(Effect.orElseSucceed(() => ""))
          : "";
        const pyRunner = hasUvLock
          ? "uv run "
          : hasPoetryLock || /\[tool\.poetry\]/.test(pyRaw)
            ? "poetry run "
            : "";
        const typeTool = /\bpyright\b|\[tool\.pyright\]/.test(pyRaw) ? "pyright" : "mypy .";
        const wrap = (cmd: string) => (qSubdir ? `(cd ${qSubdir} && ${cmd})` : cmd);
        return {
          manager: "python",
          testCmd: wrap(`${pyRunner}pytest -q`),
          typecheckCmd: wrap(`${pyRunner}${typeTool}`),
          lintCmd: wrap(`${pyRunner}ruff check .`),
        } satisfies AgenticDetectedToolchain;
      }
      return undefined;
    });

    let detectedToolchain: AgenticDetectedToolchain | undefined = yield* detectToolchainInDir(
      options.cwd,
    );
    if (!detectedToolchain) {
      const rootEntries = yield* fs
        .readDirectory(options.cwd)
        .pipe(Effect.orElseSucceed(() => [] as string[]));
      const lowPriorityDirs = new Set([
        "docs",
        "doc",
        "examples",
        "example",
        "website",
        "site",
        "scripts",
      ]);
      let bestCandidate: { tc: AgenticDetectedToolchain; score: number } | undefined;
      for (const entry of rootEntries.toSorted().slice(0, 60)) {
        if (entry.startsWith(".") || IGNORED_DIRS.has(entry)) continue;
        const childPath = path.join(options.cwd, entry);
        const childStat = yield* fs.stat(childPath).pipe(Effect.orElseSucceed(() => null));
        if (childStat?.type !== "Directory") continue;
        const found = yield* detectToolchainInDir(childPath, entry);
        if (!found) continue;
        const score =
          (found.testCmd ? 4 : 0) +
          (found.typecheckCmd ? 3 : 0) +
          (found.lintCmd ? 1 : 0) +
          (lowPriorityDirs.has(entry.toLowerCase()) ? -5 : 2);
        if (!bestCandidate || score > bestCandidate.score) {
          bestCandidate = { tc: found, score };
        }
      }
      detectedToolchain = bestCandidate?.tc;
    }

    const finishedAt = yield* Clock.currentTimeMillis;
    const scannedAt = DateTime.formatIso(yield* DateTime.now);
    return {
      cwd: options.cwd,
      scannedAt,
      scanDurationMs: Math.max(0, finishedAt - startedAt),
      filesScanned: files.length,
      truncated,
      summary: {
        healthScore,
        alwaysOnTokens,
        onDemandTokens,
        counts,
        frameworksDetected: [...builder.frameworks].sort(),
        ...(detectedToolchain ? { detectedToolchain } : {}),
      },
      nodes,
      edges,
      loops: builder.loops,
      findings: builder.findings,
    };
  },
);
