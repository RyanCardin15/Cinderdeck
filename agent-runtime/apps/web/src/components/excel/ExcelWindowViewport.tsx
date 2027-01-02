import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  DEBUG_KEYS,
  type DebugCommand,
  type DebugEvent,
  type DebugKey,
  type DebugModifier,
  type DebugSession,
  type FrameCaptureStats,
} from "@t3tools/contracts/excel";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDown,
  ChevronRight,
  Crosshair,
  Eye,
  Focus,
  Maximize2,
  Minimize2,
  MousePointerClick,
  Pause,
  Send,
  ShieldAlert,
  Unplug,
} from "lucide-react";
import {
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { isHTMLElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { excelEnvironment, useExcelCanOperate } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  computeNormalizedPointerCoords,
  computeZoomImageStyle,
  EXCEL_ZOOM_OPTIONS,
  type ExcelZoomMode,
} from "./excelHelpers";

const MAX_AUDIT_EVENTS = 150;
const DRAG_THRESHOLD_PX = 6;
const BURST_WINDOW_MS = 2500;
const BURST_POLL_MS = 80;
const ACTIVE_POLL_MS = 120;
const ERROR_RETRY_MS = 1200;
const WHEEL_COALESCE_MS = 50;
const PERF_UPDATE_INTERVAL_MS = 500;
const MAX_PENDING_COMMANDS = 16;

const DEBUG_KEY_SET: ReadonlySet<string> = new Set(DEBUG_KEYS);

const ZOOM_ORDER: ReadonlyArray<ExcelZoomMode> = EXCEL_ZOOM_OPTIONS.map((opt) => opt.mode);

interface DragOrigin {
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly normX: number;
  readonly normY: number;
  readonly button: "left" | "right";
}

interface PerfBadge {
  readonly fps: number;
  readonly latencyMs: number;
}

function nowMs(): number {
  return Date.now();
}

function clampScrollDelta(value: number): number {
  const rounded = Math.round(value);
  if (rounded < -1200) return -1200;
  if (rounded > 1200) return 1200;
  return rounded;
}

function formatEventTime(at: number): string {
  const date = new Date(at);
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function badgeVariantForLevel(level: DebugEvent["level"]): "secondary" | "warning" | "error" {
  if (level === "error") return "error";
  if (level === "warning") return "warning";
  return "secondary";
}

function mergeAuditEvents(
  existing: ReadonlyArray<DebugEvent>,
  incoming: ReadonlyArray<DebugEvent>,
): ReadonlyArray<DebugEvent> {
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map((entry) => entry.sequence));
  const added = incoming.filter((entry) => !seen.has(entry.sequence));
  if (added.length === 0) return existing;
  const combined = [...existing, ...added];
  return combined.length > MAX_AUDIT_EVENTS
    ? combined.slice(combined.length - MAX_AUDIT_EVENTS)
    : combined;
}

export function computeNextPollDelay(
  retry: boolean,
  now: number,
  burstUntil: number,
  changed: boolean,
  unchangedStreak: number,
): number {
  if (retry) return ERROR_RETRY_MS;
  if (now < burstUntil) return BURST_POLL_MS;
  if (changed) return ACTIVE_POLL_MS;
  if (unchangedStreak <= 2) return 250;
  if (unchangedStreak <= 5) return 500;
  return 900;
}

export function isSessionMissing(failure: unknown): boolean {
  if (typeof failure === "object" && failure !== null) {
    if ("reason" in failure && (failure as { reason?: unknown }).reason === "session_missing") {
      return true;
    }
    if ("cause" in failure && isSessionMissing((failure as { cause?: unknown }).cause)) {
      return true;
    }
  }
  const message =
    failure instanceof Error
      ? failure.message
      : typeof failure === "object" && failure !== null && "message" in failure
        ? String(failure.message)
        : "";
  const lower = message.toLowerCase();
  return lower.includes("session_missing") || lower.includes("debug session is closed");
}

function settlePromise<T>(
  promise: Promise<T>,
): Promise<
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly cause: unknown }
> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (cause: unknown) => ({ ok: false as const, cause }),
  );
}

function trySetPointerCapture(element: Element | null, pointerId: number): void {
  if (!element || typeof element.setPointerCapture !== "function") return;
  try {
    element.setPointerCapture(pointerId);
  } catch {
    // Synthetic test events may omit a registered pointerId.
  }
}

function tryReleasePointerCapture(element: Element | null, pointerId: number): void {
  if (
    !element ||
    typeof element.hasPointerCapture !== "function" ||
    typeof element.releasePointerCapture !== "function"
  ) {
    return;
  }
  try {
    if (element.hasPointerCapture(pointerId)) {
      element.releasePointerCapture(pointerId);
    }
  } catch {
    // Ignore if capture was already released.
  }
}

export function isReleaseControlShortcut(event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
}): boolean {
  if (event.key !== "Escape" || !event.shiftKey || event.altKey) return false;
  return (event.metaKey && !event.ctrlKey) || (event.ctrlKey && !event.metaKey);
}

/**
 * Named keys always go through as `key`. Characters (and Space) do only with Command or
 * Control, so ordinary typing (including Option characters) stays text. Plain Cmd+V stays paste.
 */
export function resolveViewportShortcutKey(event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}): DebugKey | undefined {
  if (event.key.length > 1) {
    return DEBUG_KEY_SET.has(event.key) ? (event.key as DebugKey) : undefined;
  }
  if (event.key === " " && (event.shiftKey || event.ctrlKey || event.metaKey)) return "Space";
  if (!(event.metaKey || event.ctrlKey)) return undefined;
  const key = event.key.toLowerCase();
  if (key === "v" && event.metaKey && !event.shiftKey && !event.altKey && !event.ctrlKey) {
    return undefined;
  }
  return DEBUG_KEY_SET.has(key) ? (key as DebugKey) : undefined;
}

function extractModifiers(event: {
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
}): DebugModifier[] {
  const mods: DebugModifier[] = [];
  if (event.metaKey) mods.push("meta");
  if (event.altKey) mods.push("alt");
  if (event.shiftKey) mods.push("shift");
  if (event.ctrlKey) mods.push("control");
  return mods;
}

function stepZoomMode(current: ExcelZoomMode, delta: -1 | 1): ExcelZoomMode {
  const idx = ZOOM_ORDER.indexOf(current);
  const safeIdx = idx === -1 ? 0 : idx;
  const next = Math.max(0, Math.min(ZOOM_ORDER.length - 1, safeIdx + delta));
  return ZOOM_ORDER[next] ?? current;
}

export interface ExcelWindowViewportProps {
  readonly threadRef: ScopedThreadRef;
  readonly session: DebugSession;
  readonly label?: string;
  readonly visible: boolean;
  readonly capturePaused: boolean;
  readonly zoomMode: ExcelZoomMode;
  readonly onZoomModeChange: (zoomMode: ExcelZoomMode) => void;
  readonly onDetach: (sessionId: string) => void;
  readonly onReconnect?: () => void;
  readonly compact?: boolean;
  readonly quickActions?: ReactNode | undefined;
  readonly latestImageRef?: RefObject<string | null> | undefined;
}

export function ExcelWindowViewport(props: ExcelWindowViewportProps) {
  const {
    threadRef,
    session,
    visible,
    capturePaused,
    zoomMode,
    onZoomModeChange,
    onDetach,
    onReconnect,
    quickActions,
    latestImageRef,
  } = props;
  const gt = useGT();
  const resolve = useMessages();
  const view = useOwnerWindow();
  const controlHintId = useId();
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const readSession = useAtomCommand(excelEnvironment.read, { reportFailure: false });
  const sendCommand = useAtomCommand(excelEnvironment.command, { reportFailure: false });

  const [imageSrc, setImageSrc] = useState<string | null>(null);
  const [imageUnavailable, setImageUnavailable] = useState(false);
  const [sessionState, setSessionState] = useState<"connected" | "disconnected">(session.state);
  const [naturalSize, setNaturalSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });
  const [frameStats, setFrameStats] = useState<FrameCaptureStats | null>(null);
  const [perfBadge, setPerfBadge] = useState<PerfBadge | null>(null);
  const [events, setEvents] = useState<ReadonlyArray<DebugEvent>>([]);
  const [controlArmed, setControlArmed] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  const [transientPollError, setTransientPollError] = useState<string | null>(null);
  const [textInput, setTextInput] = useState("");
  const [sendingText, setSendingText] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [popoutOpen, setPopoutOpen] = useState(false);
  const [panning, setPanning] = useState(false);
  const [canvasEl, setCanvasEl] = useState<HTMLDivElement | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragOriginRef = useRef<DragOrigin | null>(null);
  const panRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly scrollLeft: number;
    readonly scrollTop: number;
  } | null>(null);
  const spaceHeldRef = useRef(false);

  const nextEventSeqRef = useRef(0);
  const lastImageSeqRef = useRef<number | undefined>(undefined);
  const localAuditSeqRef = useRef(-1);
  const epochRef = useRef(0);
  const controlsRef = useRef(false);
  const allowedRef = useRef(false);
  const mountedRef = useRef(true);
  const queueRef = useRef(Promise.resolve());
  const pendingRef = useRef(0);
  const tailTypeRef = useRef<{ text: string } | null>(null);
  const burstUntilRef = useRef(0);
  const wakePollRef = useRef<(() => void) | null>(null);
  const frameTimesRef = useRef<number[]>([]);
  const lastPerfUpdateRef = useRef(0);

  const wheelAccRef = useRef<{
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
  } | null>(null);
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [prevSessionPropState, setPrevSessionPropState] = useState(session.state);
  if (session.state !== prevSessionPropState) {
    setPrevSessionPropState(session.state);
    setSessionState(session.state);
  }

  const isConnected = sessionState === "connected";
  const canControl = canOperate && visible && isConnected && !capturePaused;
  const [prevCanControl, setPrevCanControl] = useState(canControl);
  if (canControl !== prevCanControl) {
    setPrevCanControl(canControl);
    if (!canControl) {
      setControlArmed(false);
      if (!visible) setPopoutOpen(false);
    }
  }
  const effectiveArmed = controlArmed && canControl;
  const zoomed = zoomMode !== "fit";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifecycle and cleans up pending wheel coalescing timers on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      allowedRef.current = false;
      wakePollRef.current = null;
      if (wheelTimerRef.current !== null) {
        clearTimeout(wheelTimerRef.current);
        wheelTimerRef.current = null;
      }
      wheelAccRef.current = null;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes imperative command queue generation guards and flushes wheel accumulator when control or visibility changes
  useEffect(() => {
    epochRef.current += 1;
    tailTypeRef.current = null;
    controlsRef.current = effectiveArmed;
    allowedRef.current = effectiveArmed && visible && !capturePaused;
    if (!effectiveArmed || !visible || capturePaused) {
      if (wheelTimerRef.current !== null) {
        clearTimeout(wheelTimerRef.current);
        wheelTimerRef.current = null;
      }
      wheelAccRef.current = null;
    }
  }, [effectiveArmed, visible, capturePaused]);

  // Global capture-phase Cmd/Ctrl+Shift+Esc shortcut to release Control without forwarding Escape.
  const handleGlobalKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (effectiveArmed && isReleaseControlShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      setControlArmed(false);
      return;
    }
    if (event.key === "Escape" && popoutOpen && !effectiveArmed) {
      setPopoutOpen(false);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers global capture-phase keyboard listener on the owner window for control release and popout dismissal
  useEffect(() => {
    if (!effectiveArmed && !popoutOpen) return;
    view.addEventListener("keydown", handleGlobalKeyDown, true);
    return () => view.removeEventListener("keydown", handleGlobalKeyDown, true);
  }, [effectiveArmed, popoutOpen, view]);

  // Space-to-pan only when NOT controlling Excel, so Space types normally when Control is armed.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens on owner window for Space key / window blur to enable drag-to-pan while zoomed out of control mode
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!effectiveArmed && event.code === "Space" && zoomed) {
        const tag = isHTMLElementOfAnyWindow(event.target) ? event.target.tagName : undefined;
        if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
          spaceHeldRef.current = true;
        }
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") {
        spaceHeldRef.current = false;
      }
    };
    const onBlur = () => {
      spaceHeldRef.current = false;
      panRef.current = null;
      setPanning(false);
    };
    view.addEventListener("keydown", onKeyDown);
    view.addEventListener("keyup", onKeyUp);
    view.addEventListener("blur", onBlur);
    return () => {
      view.removeEventListener("keydown", onKeyDown);
      view.removeEventListener("keyup", onKeyUp);
      view.removeEventListener("blur", onBlur);
    };
  }, [zoomed, effectiveArmed, view]);

  const appendLocalAudit = useEffectEvent((level: DebugEvent["level"], text: string) => {
    const sequence = localAuditSeqRef.current;
    localAuditSeqRef.current -= 1;
    setEvents((current) => {
      const next: DebugEvent = {
        sequence,
        at: nowMs(),
        kind: "action",
        level,
        text,
      };
      const combined = [...current, next];
      return combined.length > MAX_AUDIT_EVENTS
        ? combined.slice(combined.length - MAX_AUDIT_EVENTS)
        : combined;
    });
  });

  const performRead = useEffectEvent((sessionId: string, signal: AbortSignal) => {
    const interactive = controlsRef.current;
    const afterImage = lastImageSeqRef.current;
    return readSession(
      {
        environmentId: threadRef.environmentId,
        input: {
          sessionId,
          after: nextEventSeqRef.current,
          screenshot: true,
          interactive,
          ...(afterImage === undefined
            ? {}
            : {
                afterImage,
                waitMs: interactive ? 180 : 350,
              }),
          threadId: threadRef.threadId,
        },
      },
      { signal },
    );
  });

  const handleSessionErrorMessage = useEffectEvent((failure: unknown) => {
    return (
      (failure instanceof Error ? errorDisplayMessage(failure, resolve) : null) ??
      gt`Window connection unavailable.`
    );
  });

  // High-performance adaptive polling loop: 80ms burst + instant post-input wake,
  // 120ms active, 250 -> 500 -> 900ms idle backoff, permanent stop on session_missing.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives adaptive incremental frame reads and visibility pause while the viewport is active
  useEffect(() => {
    if (!visible || !isConnected || capturePaused) {
      if (capturePaused && latestImageRef) {
        latestImageRef.current = null;
      }
      return;
    }
    const ownerDoc = view.document ?? (typeof document !== "undefined" ? document : undefined);
    const sessionId = session.sessionId;
    const controller = new AbortController();
    let disposed = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unchangedStreak = 0;

    function finishPoll(retry: boolean, disconnected: boolean, changed: boolean) {
      running = false;
      if (
        !disposed &&
        !controller.signal.aborted &&
        !disconnected &&
        (ownerDoc === undefined || ownerDoc.visibilityState === "visible")
      ) {
        if (changed) unchangedStreak = 0;
        else unchangedStreak += 1;
        const delay = computeNextPollDelay(
          retry,
          nowMs(),
          burstUntilRef.current,
          changed,
          unchangedStreak,
        );
        timer = setTimeout(() => {
          void poll();
        }, delay);
      }
    }

    function handleReadFailure(failure: unknown) {
      lastImageSeqRef.current = undefined;
      if (latestImageRef) latestImageRef.current = null;
      if (isSessionMissing(failure)) {
        allowedRef.current = false;
        epochRef.current += 1;
        setControlArmed(false);
        setPerfBadge(null);
        setImageSrc(null);
        setControlError(handleSessionErrorMessage(failure));
        setTransientPollError(null);
        setSessionState("disconnected");
        finishPoll(false, true, false);
        return;
      }
      setTransientPollError(handleSessionErrorMessage(failure));
      finishPoll(true, false, false);
    }

    async function poll() {
      if (
        disposed ||
        running ||
        controller.signal.aborted ||
        (ownerDoc !== undefined && ownerDoc.visibilityState !== "visible")
      ) {
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      running = true;
      const startedAt = nowMs();

      const outcome = await settlePromise(performRead(sessionId, controller.signal));
      if (disposed || controller.signal.aborted) {
        running = false;
        return;
      }
      if (!outcome.ok) {
        handleReadFailure(outcome.cause);
        return;
      }

      const result = outcome.value;
      if (result._tag === "Failure") {
        handleReadFailure(squashAtomCommandFailure(result));
        return;
      }

      const snapshot = result.value;
      const finishedAt = nowMs();
      const rttMs = Math.max(1, finishedAt - startedAt);
      nextEventSeqRef.current = snapshot.nextSequence;
      setTransientPollError(null);

      let changed = false;
      if (snapshot.events.length > 0) {
        changed = true;
        setEvents((current) => mergeAuditEvents(current, snapshot.events));
      }

      const prevSequence = lastImageSeqRef.current;
      if (snapshot.imageSequence !== undefined) {
        lastImageSeqRef.current = snapshot.imageSequence;
      }

      setSessionState(snapshot.session.state);
      setImageUnavailable(snapshot.imageUnavailable);
      if (snapshot.frameStats !== undefined) {
        setFrameStats(snapshot.frameStats);
      }

      if (snapshot.image !== null && snapshot.session.state === "connected") {
        changed =
          changed ||
          (snapshot.imageSequence !== undefined && snapshot.imageSequence !== prevSequence) ||
          prevSequence === undefined;
        const rawBase64 = snapshot.image.startsWith("data:")
          ? snapshot.image.slice(snapshot.image.indexOf(",") + 1)
          : snapshot.image;
        const dataUrl = snapshot.image.startsWith("data:")
          ? snapshot.image
          : `data:image/jpeg;base64,${snapshot.image}`;
        if (latestImageRef) latestImageRef.current = rawBase64;
        setImageSrc((prev) => (prev === dataUrl ? prev : dataUrl));

        if (changed) {
          frameTimesRef.current.push(finishedAt);
          const cutoff = finishedAt - 2000;
          while (frameTimesRef.current.length > 0 && frameTimesRef.current[0]! < cutoff) {
            frameTimesRef.current.shift();
          }
          if (finishedAt - lastPerfUpdateRef.current >= PERF_UPDATE_INTERVAL_MS) {
            lastPerfUpdateRef.current = finishedAt;
            const times = frameTimesRef.current;
            const spanMs = times.length >= 2 ? times.at(-1)! - times[0]! : 0;
            const fps =
              times.length >= 2 && spanMs > 0
                ? Math.min(60, Math.round(((times.length - 1) * 1000) / spanMs))
                : 0;
            setPerfBadge((prev) =>
              prev && prev.fps === fps && prev.latencyMs === rttMs
                ? prev
                : { fps, latencyMs: rttMs },
            );
          }
        }
      } else if (snapshot.imageUnavailable || snapshot.session.state !== "connected") {
        if (latestImageRef) latestImageRef.current = null;
        setImageSrc((prev) => (prev === null ? prev : null));
      }

      if (snapshot.session.state === "disconnected") {
        setControlArmed(false);
        finishPoll(false, true, changed);
        return;
      }

      finishPoll(false, false, changed);
    }

    wakePollRef.current = () => {
      if (
        disposed ||
        running ||
        controller.signal.aborted ||
        (ownerDoc !== undefined && ownerDoc.visibilityState !== "visible")
      ) {
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      void poll();
    };

    function onVisibilityChange() {
      epochRef.current += 1;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (!ownerDoc || ownerDoc.visibilityState === "visible") {
        void poll();
      }
    }

    ownerDoc?.addEventListener("visibilitychange", onVisibilityChange);
    void poll();

    return () => {
      disposed = true;
      wakePollRef.current = null;
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      ownerDoc?.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [visible, isConnected, capturePaused, session.sessionId, latestImageRef, view]);

  const executeDirectCommand = async (
    payload: Omit<DebugCommand, "sessionId" | "threadId">,
    auditSummary: string,
  ): Promise<boolean> => {
    const result = await sendCommand({
      environmentId: threadRef.environmentId,
      input: {
        ...payload,
        sessionId: session.sessionId,
        threadId: threadRef.threadId,
      },
    });
    if (!mountedRef.current) return false;
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      const message =
        (error instanceof Error ? errorDisplayMessage(error, resolve) : null) ??
        gt`Window command failed. Control has been disarmed.`;
      setControlError(message);
      setControlArmed(false);
      appendLocalAudit("error", `${auditSummary}: ${message}`);
      return false;
    }
    setControlError(null);
    appendLocalAudit("info", auditSummary);
    burstUntilRef.current = nowMs() + BURST_WINDOW_MS;
    wakePollRef.current?.();
    return true;
  };

  /**
   * Serialized interactive command dispatcher with ordered `tailTypeRef` coalescing
   * so rapid keystrokes merge cleanly without reordering relative to keys/clicks/scrolls.
   */
  const enqueueInteractiveCommand = (
    payload: Omit<DebugCommand, "sessionId" | "threadId">,
    auditSummary: string,
  ) => {
    const ownerDoc = view.document ?? (typeof document !== "undefined" ? document : undefined);
    if (
      !allowedRef.current ||
      !mountedRef.current ||
      (ownerDoc !== undefined && ownerDoc.visibilityState !== "visible")
    ) {
      return;
    }

    if (payload.action === "type") {
      const text = payload.text ?? "";
      if (!text) return;
      burstUntilRef.current = nowMs() + BURST_WINDOW_MS;
      if (tailTypeRef.current) {
        tailTypeRef.current.text = `${tailTypeRef.current.text}${text}`.slice(0, 4000);
        return;
      }
      const bucket = { text: text.slice(0, 4000) };
      tailTypeRef.current = bucket;
      pendingRef.current += 1;
      const generation = epochRef.current;
      queueRef.current = queueRef.current
        .then(async () => {
          if (tailTypeRef.current === bucket) tailTypeRef.current = null;
          if (
            !bucket.text ||
            !mountedRef.current ||
            !allowedRef.current ||
            epochRef.current !== generation ||
            (ownerDoc !== undefined && ownerDoc.visibilityState !== "visible")
          ) {
            return;
          }
          await executeDirectCommand(
            { action: "type", text: bucket.text },
            `type "${bucket.text.slice(0, 48)}${bucket.text.length > 48 ? "..." : ""}"`,
          );
        })
        .catch(() => {
          if (tailTypeRef.current === bucket) tailTypeRef.current = null;
        })
        .finally(() => {
          pendingRef.current -= 1;
        });
      return;
    }

    tailTypeRef.current = null;
    if (pendingRef.current >= MAX_PENDING_COMMANDS) return;
    pendingRef.current += 1;
    burstUntilRef.current = nowMs() + BURST_WINDOW_MS;
    const generation = epochRef.current;
    queueRef.current = queueRef.current
      .then(async () => {
        if (
          !mountedRef.current ||
          !allowedRef.current ||
          epochRef.current !== generation ||
          (ownerDoc !== undefined && ownerDoc.visibilityState !== "visible")
        ) {
          return;
        }
        await executeDirectCommand(payload, auditSummary);
      })
      .catch(() => undefined)
      .finally(() => {
        pendingRef.current -= 1;
      });
  };

  const flushWheel = () => {
    if (wheelTimerRef.current !== null) {
      clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = null;
    }
    const acc = wheelAccRef.current;
    wheelAccRef.current = null;
    if (!acc) return;
    const deltaX = clampScrollDelta(acc.deltaX);
    const deltaY = clampScrollDelta(acc.deltaY);
    if (deltaX === 0 && deltaY === 0) return;
    enqueueInteractiveCommand(
      {
        action: "scroll",
        x: acc.x,
        y: acc.y,
        deltaX,
        deltaY,
      },
      `scroll (${deltaX}, ${deltaY})`,
    );
  };

  // Non-passive wheel listener on the canvas container for Cmd/Ctrl+wheel zoom and armed Excel scroll.
  const handleNativeWheel = useEffectEvent((event: WheelEvent) => {
    if (!imageSrc || capturePaused) return;
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      event.stopPropagation();
      if (event.deltaY !== 0) {
        onZoomModeChange(stepZoomMode(zoomMode, event.deltaY < 0 ? 1 : -1));
      }
      return;
    }
    if (!effectiveArmed) return;
    const img = imgRef.current;
    if (!img) return;
    const coords = computeNormalizedPointerCoords(
      event.clientX,
      event.clientY,
      img.getBoundingClientRect(),
    );
    if (!coords) return;
    event.preventDefault();
    event.stopPropagation();
    const existing = wheelAccRef.current;
    wheelAccRef.current = existing
      ? {
          x: coords.x,
          y: coords.y,
          deltaX: existing.deltaX + event.deltaX,
          deltaY: existing.deltaY + event.deltaY,
        }
      : {
          x: coords.x,
          y: coords.y,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
        };
    if (wheelTimerRef.current === null) {
      wheelTimerRef.current = setTimeout(flushWheel, WHEEL_COALESCE_MS);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches a non-passive wheel listener on the viewport DOM node for zoom and armed scroll forwarding
  useEffect(() => {
    if (!canvasEl) return;
    const listener = (event: WheelEvent) => handleNativeWheel(event);
    canvasEl.addEventListener("wheel", listener, { passive: false });
    return () => canvasEl.removeEventListener("wheel", listener);
  }, [canvasEl]);

  const getPointerCoords = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return null;
    return computeNormalizedPointerCoords(clientX, clientY, img.getBoundingClientRect());
  };

  const startPan = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (!canvasEl || !zoomed) return;
    event.preventDefault();
    trySetPointerCapture(canvasEl, event.pointerId);
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: canvasEl.scrollLeft,
      scrollTop: canvasEl.scrollTop,
    };
    setPanning(true);
  };

  const handleContainerPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.currentTarget.scrollLeft = pan.scrollLeft - (event.clientX - pan.startX);
    event.currentTarget.scrollTop = pan.scrollTop - (event.clientY - pan.startY);
  };

  const endPan = (pointerId?: number) => {
    const pan = panRef.current;
    if (!pan) return;
    if (pointerId !== undefined && pan.pointerId !== pointerId) return;
    tryReleasePointerCapture(canvasEl, pan.pointerId);
    panRef.current = null;
    setPanning(false);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (
      zoomed &&
      (event.button === 1 ||
        (!effectiveArmed && (event.button === 0 || spaceHeldRef.current)) ||
        (effectiveArmed && event.altKey && event.button === 0))
    ) {
      startPan(event);
      return;
    }
    if (!effectiveArmed) return;
    if (event.button !== 0 && event.button !== 2) return;
    const coords = getPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    event.preventDefault();
    canvasEl?.focus({ preventScroll: true });
    trySetPointerCapture(event.currentTarget, event.pointerId);
    dragOriginRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      normX: coords.x,
      normY: coords.y,
      button: event.button === 2 ? "right" : "left",
    };
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (panRef.current) {
      endPan(event.pointerId);
      return;
    }
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    dragOriginRef.current = null;
    tryReleasePointerCapture(event.currentTarget, event.pointerId);
    if (!effectiveArmed) return;
    const coords = getPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    const mods = extractModifiers(event);
    const distance = Math.hypot(event.clientX - origin.clientX, event.clientY - origin.clientY);
    if (distance >= DRAG_THRESHOLD_PX && origin.button === "left") {
      enqueueInteractiveCommand(
        {
          action: "drag",
          x: origin.normX,
          y: origin.normY,
          toX: coords.x,
          toY: coords.y,
          ...(mods.length > 0 ? { modifiers: mods } : {}),
        },
        `drag (${origin.normX.toFixed(2)}, ${origin.normY.toFixed(2)}) -> (${coords.x.toFixed(2)}, ${coords.y.toFixed(2)})`,
      );
      return;
    }
    const clickCount: 1 | 2 = event.detail >= 2 ? 2 : 1;
    enqueueInteractiveCommand(
      {
        action: "click",
        x: coords.x,
        y: coords.y,
        button: origin.button,
        clickCount,
        ...(mods.length > 0 ? { modifiers: mods } : {}),
      },
      `${clickCount === 2 ? "double-click" : `${origin.button}-click`} (${coords.x.toFixed(2)}, ${coords.y.toFixed(2)})`,
    );
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLImageElement>) => {
    if (effectiveArmed) {
      event.preventDefault();
    }
  };

  const handleViewportKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!effectiveArmed) return;
    if (isReleaseControlShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      setControlArmed(false);
      return;
    }
    if (
      isHTMLElementOfAnyWindow(event.target) &&
      (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA")
    ) {
      return;
    }
    const shortcutKey = resolveViewportShortcutKey(event);
    if (shortcutKey) {
      event.preventDefault();
      event.stopPropagation();
      const mods = extractModifiers(event);
      const modPrefix = mods.length > 0 ? `${mods.join("+")}+` : "";
      enqueueInteractiveCommand(
        {
          action: "key",
          key: shortcutKey,
          ...(mods.length > 0 ? { modifiers: mods } : {}),
        },
        `key ${modPrefix}${shortcutKey}`,
      );
      return;
    }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      event.stopPropagation();
      enqueueInteractiveCommand({ action: "type", text: event.key }, `type "${event.key}"`);
    }
  };

  const handleViewportPaste = (event: ReactClipboardEvent<HTMLDivElement>) => {
    if (!effectiveArmed) return;
    if (
      isHTMLElementOfAnyWindow(event.target) &&
      (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA")
    ) {
      return;
    }
    const pasted = event.clipboardData.getData("text/plain");
    if (!pasted) return;
    event.preventDefault();
    enqueueInteractiveCommand(
      { action: "type", text: pasted.slice(0, 4000) },
      `paste (${pasted.length} chars)`,
    );
  };

  const handleSendText = async () => {
    const trimmed = textInput;
    if (!trimmed || sendingText || !isConnected || !canOperate) return;
    setSendingText(true);
    const ok = await executeDirectCommand(
      { action: "type", text: trimmed.slice(0, 4000) },
      `type "${trimmed.slice(0, 48)}${trimmed.length > 48 ? "..." : ""}"`,
    );
    setSendingText(false);
    if (ok) {
      setTextInput("");
    }
  };

  const handleFocusWindow = () => {
    if (!canOperate) return;
    void executeDirectCommand({ action: "focus" }, "focus window");
  };

  const imgDimensions = computeZoomImageStyle(zoomMode, naturalSize.width, naturalSize.height);
  const titleText = props.label ?? session.target.title;
  const appDisplayName = session.target.app ?? "Excel";
  const macWindowFallback = gt`Mac window`;
  const recentAuditEvents = events.slice(-60).toReversed();

  const renderViewportBody = (inPopout: boolean) => (
    <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
      {/* Top toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "size-2 shrink-0 rounded-full",
              isConnected ? "bg-success" : "bg-muted-foreground",
            )}
            aria-hidden
          />
          <span className="truncate text-xs font-medium text-foreground" dir="auto">
            {titleText}
          </span>
          {capturePaused ? (
            <Badge variant="warning" size="sm">
              <Pause className="size-2.5" />
              <T>Paused</T>
            </Badge>
          ) : perfBadge ? (
            <Badge variant="secondary" size="sm" aria-label={gt`Stream performance`}>
              {perfBadge.fps > 0 ? (
                <T>
                  <Var>{perfBadge.fps}</Var> fps · <Var>{perfBadge.latencyMs}</Var> ms
                </T>
              ) : (
                <T>
                  <Var>{perfBadge.latencyMs}</Var> ms
                </T>
              )}
            </Badge>
          ) : frameStats ? (
            <Badge variant="secondary" size="sm">
              {frameStats.idle ? (
                <T>Idle</T>
              ) : (
                <T>
                  <Var>{frameStats.fps.toFixed(1)}</Var> fps
                </T>
              )}
              {frameStats.skippedUnchanged > 0 ? (
                <T>
                  {" "}
                  · <Var>{frameStats.skippedUnchanged}</Var> skipped
                </T>
              ) : null}
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Zoom presets */}
          <div
            role="group"
            aria-label={gt`Zoom level`}
            className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
          >
            {EXCEL_ZOOM_OPTIONS.map((option) => {
              const active = zoomMode === option.mode;
              return (
                <button
                  key={option.mode}
                  type="button"
                  onClick={() => onZoomModeChange(option.mode)}
                  aria-pressed={active}
                  className={cn(
                    "cursor-pointer rounded-sm px-1.5 py-0.5 text-2xs font-medium transition-colors",
                    active
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {option.mode === "fit" || option.mode === "width"
                    ? resolve(option.label)
                    : option.label}
                </button>
              );
            })}
          </div>

          {/* Opt-in Control Window toggle */}
          <Tooltip>
            <TooltipTrigger
              render={
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2 py-0.5 text-xs" />
              }
            >
              <Switch
                size="sm"
                checked={effectiveArmed}
                disabled={!canOperate || !isConnected || capturePaused}
                onCheckedChange={(checked) => {
                  setControlError(null);
                  setControlArmed(checked);
                  if (checked) {
                    burstUntilRef.current = nowMs() + BURST_WINDOW_MS;
                  }
                }}
                aria-label={gt`Control Window`}
              />
              <span
                className={cn(
                  "text-2xs font-medium",
                  effectiveArmed ? "text-warning-foreground" : "text-muted-foreground",
                )}
              >
                <T>Control Window</T>
              </span>
            </TooltipTrigger>
            <TooltipPopup>
              <T>
                Click, type, paste, and scroll in the window. Press ⌘⇧Esc or Ctrl+Shift+Esc to
                release Control.
              </T>
            </TooltipPopup>
          </Tooltip>

          <Button
            size="icon-xs"
            variant="ghost-muted"
            onClick={handleFocusWindow}
            disabled={!canOperate || !isConnected}
            aria-label={gt`Focus Mac window`}
          >
            <Focus className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            onClick={() => setPopoutOpen(!popoutOpen)}
            aria-label={inPopout ? gt`Exit expanded view` : gt`Expand viewport`}
          >
            {inPopout ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-destructive"
            disabled={!canOperate}
            onClick={() => onDetach(session.sessionId)}
            aria-label={gt`Detach window`}
          >
            <Unplug className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Optional Excel Quick Actions Strip slot */}
      {quickActions}

      {/* Control status & error strip */}
      {effectiveArmed ? (
        <div
          id={controlHintId}
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-2 border-b border-warning/30 bg-warning-surface px-3 py-1 text-xs text-warning-foreground"
        >
          <div className="flex items-center gap-1.5">
            <MousePointerClick className="size-3.5 shrink-0" />
            <span>
              <T>
                Control active (⌘⇧Esc or Ctrl+Shift+Esc to release): clicks, drags, scroll,
                keyboard, and paste forward to{" "}
                <span className="font-medium">
                  <Var>{appDisplayName}</Var>
                </span>
                .
              </T>
            </span>
          </div>
          <Button size="micro" variant="warning-outline" onClick={() => setControlArmed(false)}>
            <T>Disarm</T>
          </Button>
        </div>
      ) : null}

      {transientPollError ? (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-2 border-b border-warning/30 bg-warning-surface px-3 py-1 text-xs text-warning-foreground"
        >
          <span className="min-w-0 truncate">
            <T>
              Frame stream interrupted: <Var>{transientPollError}</Var>
            </T>
          </span>
          <Button
            size="micro"
            variant="warning-outline"
            onClick={() => {
              wakePollRef.current?.();
            }}
          >
            <T>Retry</T>
          </Button>
        </div>
      ) : null}

      {controlError ? (
        <div className="p-2">
          <Alert variant="error" size="compact">
            <ShieldAlert className="size-4" />
            <AlertTitle>
              <T>Window control disarmed</T>
            </AlertTitle>
            <AlertDescription>{controlError}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      {/* Frame canvas */}
      <div
        ref={setCanvasEl}
        role={effectiveArmed ? "application" : "region"}
        tabIndex={effectiveArmed ? 0 : -1}
        aria-describedby={effectiveArmed ? controlHintId : undefined}
        onKeyDown={handleViewportKeyDown}
        onPaste={handleViewportPaste}
        onPointerMove={handleContainerPointerMove}
        onPointerUp={(event) => endPan(event.pointerId)}
        onPointerCancel={(event) => endPan(event.pointerId)}
        onDoubleClick={() => {
          if (!effectiveArmed && zoomed) onZoomModeChange("fit");
        }}
        data-panning={panning}
        data-pannable={zoomed && !effectiveArmed}
        aria-label={gt`Mirrored window ${{ title: titleText }}`}
        className={cn(
          "scrollbar-gutter-both relative min-h-0 flex-1 overflow-auto bg-muted/25 p-2 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
          zoomMode === "fit" ? "flex items-center justify-center" : "block",
          effectiveArmed && "ring-1 ring-inset ring-warning/50",
          panning && "cursor-grabbing",
          !panning && zoomed && !effectiveArmed && "cursor-grab",
        )}
      >
        {imageSrc ? (
          <img
            ref={imgRef}
            src={imageSrc}
            alt={titleText}
            decoding="async"
            draggable={false}
            onLoad={(event) => {
              const target = event.currentTarget;
              if (
                target.naturalWidth !== naturalSize.width ||
                target.naturalHeight !== naturalSize.height
              ) {
                setNaturalSize({
                  width: target.naturalWidth,
                  height: target.naturalHeight,
                });
              }
            }}
            onPointerDown={handlePointerDown}
            onPointerUp={handlePointerUp}
            onContextMenu={handleContextMenu}
            style={imgDimensions}
            className={cn(
              "block rounded-md border border-border/70 bg-background shadow-sm select-none",
              effectiveArmed
                ? "cursor-crosshair"
                : panning
                  ? "cursor-grabbing"
                  : zoomed
                    ? "cursor-grab"
                    : "cursor-default",
            )}
          />
        ) : (
          <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground">
            {capturePaused ? (
              <>
                <Pause className="size-5 opacity-60" />
                <p>
                  <T>Capture paused while tab is hidden or performance dashboard is open.</T>
                </p>
              </>
            ) : !isConnected ? (
              <>
                <ShieldAlert className="size-5 text-warning-foreground" />
                <p className="max-w-xs">
                  <T>Window session disconnected. Reconnect from the Windows picker.</T>
                </p>
                {onReconnect ? (
                  <Button size="xs" variant="outline" onClick={onReconnect}>
                    <T>Reconnect</T>
                  </Button>
                ) : null}
              </>
            ) : imageUnavailable ? (
              <>
                <ShieldAlert className="size-5 text-warning-foreground" />
                <p className="max-w-xs">
                  <T>
                    Frame capture unavailable. Check macOS Screen Recording permission and ensure
                    the window is not minimized.
                  </T>
                </p>
              </>
            ) : (
              <>
                <Eye className="size-5 opacity-60" />
                <p>
                  <T>
                    Waiting for next frame from <Var>{session.target.app ?? macWindowFallback}</Var>
                    ...
                  </T>
                </p>
              </>
            )}
          </div>
        )}
      </div>

      {/* Inline Send Text / Formula bar */}
      <div className="flex items-center gap-1.5 border-t border-border bg-card/40 px-2.5 py-1.5">
        <Crosshair className="size-3.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <Input
            size="compact"
            value={textInput}
            onChange={(event) => setTextInput(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (isReleaseControlShortcut(event)) return;
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void handleSendText();
              }
            }}
            placeholder={gt`Send text or Excel formula (e.g. =SUM(A1:A10))`}
            disabled={!canOperate || !isConnected || sendingText}
            aria-label={gt`Send text or formula to window`}
          />
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={!canOperate || !isConnected || !textInput || sendingText}
          onClick={() => void handleSendText()}
        >
          <Send className="size-3" />
          <T>Send</T>
        </Button>
      </div>

      {/* Collapsible Action Audit Trail */}
      {!props.compact ? (
        <div className="border-t border-border bg-card/30">
          <button
            type="button"
            onClick={() => setAuditOpen(!auditOpen)}
            className="flex w-full cursor-pointer items-center justify-between px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
            aria-expanded={auditOpen}
          >
            <span className="flex items-center gap-1.5">
              {auditOpen ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
              <T>Action &amp; Event Audit Trail</T>
            </span>
            <Badge variant="secondary" size="sm">
              {events.length}
            </Badge>
          </button>
          {auditOpen ? (
            <div className="max-h-36 overflow-y-auto border-t border-border/60 bg-background/80 px-2.5 py-1.5">
              {recentAuditEvents.length === 0 ? (
                <p className="py-2 text-center text-xs text-muted-foreground">
                  <T>No window actions or debug events recorded yet.</T>
                </p>
              ) : (
                <div className="space-y-1">
                  {recentAuditEvents.map((entry) => (
                    <div
                      key={`${entry.sequence}-${entry.at}`}
                      className="flex items-start gap-2 text-2xs leading-relaxed"
                    >
                      <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                        {formatEventTime(entry.at)}
                      </span>
                      <Badge variant={badgeVariantForLevel(entry.level)} size="sm">
                        {entry.kind}
                      </Badge>
                      <span className="min-w-0 flex-1 break-all font-mono text-foreground">
                        {entry.text}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  if (popoutOpen) {
    return (
      <>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-muted/20 p-6 text-center text-xs text-muted-foreground">
          <Maximize2 className="size-5 opacity-60" />
          <p>
            <T>Window viewport is expanded in overlay.</T>
          </p>
          <Button size="xs" variant="outline" onClick={() => setPopoutOpen(false)}>
            <T>Return to panel</T>
          </Button>
        </div>
        <Dialog
          open={popoutOpen}
          onOpenChange={(next) => {
            if (!next && effectiveArmed) return;
            setPopoutOpen(next);
          }}
        >
          <DialogPopup
            showCloseButton={false}
            bottomStickOnMobile={false}
            className="flex h-[calc(100vh-2rem)] max-h-[calc(100vh-2rem)] w-[calc(100vw-2rem)] max-w-[calc(100vw-2rem)] flex-col overflow-hidden"
          >
            <DialogTitle className="sr-only">{titleText}</DialogTitle>
            {renderViewportBody(true)}
          </DialogPopup>
        </Dialog>
      </>
    );
  }

  return renderViewportBody(false);
}
