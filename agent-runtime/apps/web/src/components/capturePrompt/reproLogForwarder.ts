import type {
  ReproLogEntry,
  ReproLogLevel,
} from "@t3tools/contracts/ipc";

// Matches standard ANSI CSI/OSC escape sequences so terminal logs are clean plain text.
// eslint-disable-next-line no-control-regex -- Intentional ANSI escape stripping.
const ANSI_PATTERN = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/gu;
const ERROR_PATTERN =
  /\b(error|err|fatal|panic|exception|traceback|uncaught|unhandled|failed|failure|econnrefused|eaddrinuse)\b|✖|✗|❌/iu;
const WARN_PATTERN = /\b(warn|warning|deprecated|retrying|timeout)\b|⚠/iu;
const DEBUG_PATTERN = /^\W{0,3}(debug|trace|verbose)\b/iu;

let recordingActive = false;
let initialized = false;
const partials = new Map<string, string>();
let queue: ReproLogEntry[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function stripAnsi(raw: string): string {
  return raw.replace(ANSI_PATTERN, "").replace(/\r/g, "");
}

export function classifyTerminalLogLevel(line: string): ReproLogLevel {
  if (DEBUG_PATTERN.test(line)) return "debug";
  if (ERROR_PATTERN.test(line)) return "error";
  if (WARN_PATTERN.test(line)) return "warning";
  return "info";
}

function flush() {
  flushTimer = null;
  if (queue.length === 0) return;
  const batch = queue;
  queue = [];
  window.desktopBridge?.reproLog?.emit(batch);
}

function ensureInitialized() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  const bridge = window.desktopBridge?.reproLog;
  if (!bridge) return;
  recordingActive = bridge.isActive();
  bridge.onActiveChange((active) => {
    recordingActive = active;
    if (!active) {
      partials.clear();
      queue = [];
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    }
  });
}

export function forwardReproTerminalOutput(source: string, chunk: string, project?: string): void {
  ensureInitialized();
  if (!recordingActive || !chunk) return;
  const clean = stripAnsi(chunk);
  if (!clean) return;
  const combined = (partials.get(source) ?? "") + clean;
  const parts = combined.split("\n");
  const trailing = parts.pop() ?? "";
  if (trailing.length > 4_000) {
    parts.push(trailing.slice(0, 4_000));
    partials.set(source, "");
  } else {
    partials.set(source, trailing);
  }
  const now = Date.now();
  for (const rawLine of parts) {
    const text = rawLine.trimEnd();
    if (!text) continue;
    if (queue.length < 400) {
      queue.push({
        source,
        sourceKind: "terminal",
        level: classifyTerminalLogLevel(text),
        text: text.slice(0, 4_000),
        timestampMs: now,
        ...(project ? { project } : {}),
      });
    }
  }
  if (queue.length > 0 && flushTimer === null) {
    flushTimer = setTimeout(flush, 100);
  }
}
