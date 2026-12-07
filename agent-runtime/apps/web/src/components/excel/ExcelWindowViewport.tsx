import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  DebugCommand,
  DebugEvent,
  DebugSession,
  FrameCaptureStats,
  ScopedThreadRef,
} from "@t3tools/contracts";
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
  type WheelEvent as ReactWheelEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { excelEnvironment } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  computeNormalizedPointerCoords,
  computeZoomImageStyle,
  EXCEL_ZOOM_OPTIONS,
  type ExcelZoomMode,
  mapKeyboardEventToDebugKey,
} from "./excelHelpers";

const MAX_AUDIT_EVENTS = 150;
const DRAG_THRESHOLD_PX = 6;
const ACTIVE_READ_INTERVAL_MS = 160;
const IDLE_READ_INTERVAL_MS = 450;

interface DragOrigin {
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly normX: number;
  readonly normY: number;
  readonly button: "left" | "right";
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

export interface ExcelWindowViewportProps {
  readonly threadRef: ScopedThreadRef;
  readonly session: DebugSession;
  readonly label?: string;
  readonly visible: boolean;
  readonly capturePaused: boolean;
  readonly zoomMode: ExcelZoomMode;
  readonly onZoomModeChange: (zoomMode: ExcelZoomMode) => void;
  readonly onDetach: (sessionId: string) => void;
  readonly compact?: boolean;
}

export function ExcelWindowViewport(props: ExcelWindowViewportProps) {
  const { threadRef, session, visible, capturePaused, zoomMode, onZoomModeChange, onDetach } =
    props;
  const gt = useGT();
  const resolve = useMessages();
  const readSession = useAtomCommand(excelEnvironment.read, { reportFailure: false });
  const sendCommand = useAtomCommand(excelEnvironment.command, { reportFailure: false });

  const [imageSrc, setImageSrc] = useState<string | null>(null);
  const [imageUnavailable, setImageUnavailable] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });
  const [frameStats, setFrameStats] = useState<FrameCaptureStats | null>(null);
  const [events, setEvents] = useState<ReadonlyArray<DebugEvent>>([]);
  const [controlArmed, setControlArmed] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  const [textInput, setTextInput] = useState("");
  const [sendingText, setSendingText] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [popoutOpen, setPopoutOpen] = useState(false);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragOriginRef = useRef<DragOrigin | null>(null);
  const nextEventSeqRef = useRef(0);
  const lastImageSeqRef = useRef(0);
  const localAuditSeqRef = useRef(-1);

  const isConnected = session.state === "connected";
  const canControl = visible && isConnected && !capturePaused;
  if (controlArmed && !canControl) {
    setControlArmed(false);
  }
  const effectiveArmed = controlArmed && canControl;

  // Close popout on Escape key.
  const handleGlobalEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === "Escape" && popoutOpen && !effectiveArmed) {
      setPopoutOpen(false);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for Escape to dismiss the portal popout overlay
  useEffect(() => {
    if (!popoutOpen) return;
    window.addEventListener("keydown", handleGlobalEscape);
    return () => window.removeEventListener("keydown", handleGlobalEscape);
  }, [popoutOpen]);

  const appendLocalAudit = (level: DebugEvent["level"], text: string) => {
    const sequence = localAuditSeqRef.current;
    localAuditSeqRef.current -= 1;
    setEvents((current) => {
      const next: DebugEvent = {
        sequence,
        at: Date.now(),
        kind: "action",
        level,
        text,
      };
      const combined = [...current, next];
      return combined.length > MAX_AUDIT_EVENTS
        ? combined.slice(combined.length - MAX_AUDIT_EVENTS)
        : combined;
    });
  };

  // Incremental frame and event reader: active only when visible, connected, and not paused.
  const readOnce = useEffectEvent(
    async (sessionId: string, signal: AbortSignal): Promise<boolean> => {
      const result = await readSession(
        {
          environmentId: threadRef.environmentId,
          input: {
            sessionId,
            after: nextEventSeqRef.current,
            screenshot: true,
            ...(lastImageSeqRef.current > 0 ? { afterImage: lastImageSeqRef.current } : {}),
            threadId: threadRef.threadId,
          },
        },
        { signal },
      );
      if (signal.aborted) return false;
      if (result._tag === "Failure") {
        return false;
      }
      const snapshot = result.value;
      nextEventSeqRef.current = snapshot.nextSequence;
      if (snapshot.imageSequence !== undefined) {
        lastImageSeqRef.current = snapshot.imageSequence;
      }
      if (snapshot.image !== null) {
        const dataUrl = snapshot.image.startsWith("data:")
          ? snapshot.image
          : `data:image/jpeg;base64,${snapshot.image}`;
        setImageSrc(dataUrl);
      }
      setImageUnavailable(snapshot.imageUnavailable);
      if (snapshot.frameStats !== undefined) {
        setFrameStats(snapshot.frameStats);
      }
      if (snapshot.events.length > 0) {
        setEvents((current) => mergeAuditEvents(current, snapshot.events));
      }
      return snapshot.frameStats?.idle === true;
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives adaptive incremental frame reads while the viewport is visible and capture is active
  useEffect(() => {
    if (!visible || !isConnected || capturePaused) return;
    const sessionId = session.sessionId;
    const controller = new AbortController();
    let timerId: number | null = null;

    const tick = async () => {
      if (controller.signal.aborted) return;
      const isIdle = await readOnce(sessionId, controller.signal);
      if (controller.signal.aborted) return;
      const delay = isIdle ? IDLE_READ_INTERVAL_MS : ACTIVE_READ_INTERVAL_MS;
      timerId = window.setTimeout(() => {
        void tick();
      }, delay);
    };

    void tick();
    return () => {
      controller.abort();
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [visible, isConnected, capturePaused, session.sessionId]);

  const dispatchInputCommand = async (
    payload: Omit<DebugCommand, "sessionId" | "threadId">,
    auditSummary: string,
  ) => {
    const result = await sendCommand({
      environmentId: threadRef.environmentId,
      input: {
        ...payload,
        sessionId: session.sessionId,
        threadId: threadRef.threadId,
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      const message =
        (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
        gt`Window command failed. Control has been disarmed.`;
      setControlError(message);
      setControlArmed(false);
      appendLocalAudit("error", `${auditSummary}: ${message}`);
      return false;
    }
    setControlError(null);
    appendLocalAudit("info", auditSummary);
    return true;
  };

  const getPointerCoords = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return null;
    return computeNormalizedPointerCoords(clientX, clientY, img.getBoundingClientRect());
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (!effectiveArmed) return;
    if (event.button !== 0 && event.button !== 2) return;
    const coords = getPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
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
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    dragOriginRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!effectiveArmed) return;
    const coords = getPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    const distance = Math.hypot(event.clientX - origin.clientX, event.clientY - origin.clientY);
    if (distance >= DRAG_THRESHOLD_PX && origin.button === "left") {
      void dispatchInputCommand(
        {
          action: "drag",
          x: origin.normX,
          y: origin.normY,
          toX: coords.x,
          toY: coords.y,
        },
        `drag (${origin.normX.toFixed(2)}, ${origin.normY.toFixed(2)}) -> (${coords.x.toFixed(2)}, ${coords.y.toFixed(2)})`,
      );
      return;
    }
    const clickCount: 1 | 2 = event.detail >= 2 ? 2 : 1;
    void dispatchInputCommand(
      {
        action: "click",
        x: coords.x,
        y: coords.y,
        button: origin.button,
        clickCount,
      },
      `${clickCount === 2 ? "double-click" : `${origin.button}-click`} (${coords.x.toFixed(2)}, ${coords.y.toFixed(2)})`,
    );
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLImageElement>) => {
    if (effectiveArmed) {
      event.preventDefault();
    }
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!effectiveArmed) return;
    const coords = getPointerCoords(event.clientX, event.clientY);
    if (!coords) return;
    event.preventDefault();
    const deltaX = clampScrollDelta(-event.deltaX);
    const deltaY = clampScrollDelta(-event.deltaY);
    void dispatchInputCommand(
      {
        action: "scroll",
        x: coords.x,
        y: coords.y,
        deltaX,
        deltaY,
      },
      `scroll (${deltaX}, ${deltaY})`,
    );
  };

  const handleViewportKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!effectiveArmed) return;
    if (
      event.target instanceof HTMLElement &&
      (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA")
    ) {
      return;
    }
    const mapped = mapKeyboardEventToDebugKey(event);
    if (!mapped) return;
    event.preventDefault();
    event.stopPropagation();
    const modPrefix = mapped.modifiers.length > 0 ? `${mapped.modifiers.join("+")}+` : "";
    void dispatchInputCommand(
      {
        action: "key",
        key: mapped.key,
        ...(mapped.modifiers.length > 0 ? { modifiers: [...mapped.modifiers] } : {}),
      },
      `key ${modPrefix}${mapped.key}`,
    );
  };

  const handleViewportPaste = (event: ReactClipboardEvent<HTMLDivElement>) => {
    if (!effectiveArmed) return;
    if (
      event.target instanceof HTMLElement &&
      (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA")
    ) {
      return;
    }
    const pasted = event.clipboardData.getData("text/plain");
    if (!pasted) return;
    event.preventDefault();
    void dispatchInputCommand(
      { action: "type", text: pasted.slice(0, 4000) },
      `paste (${pasted.length} chars)`,
    );
  };

  const handleSendText = async () => {
    const trimmed = textInput;
    if (!trimmed || sendingText || !isConnected) return;
    setSendingText(true);
    const ok = await dispatchInputCommand(
      { action: "type", text: trimmed.slice(0, 4000) },
      `type "${trimmed.slice(0, 48)}${trimmed.length > 48 ? "..." : ""}"`,
    );
    setSendingText(false);
    if (ok) {
      setTextInput("");
    }
  };

  const handleFocusWindow = () => {
    void dispatchInputCommand({ action: "focus" }, "focus window");
  };

  const imgDimensions = computeZoomImageStyle(zoomMode, naturalSize.width, naturalSize.height);
  const titleText = props.label ?? session.target.title;
  const appDisplayName = session.target.app ?? "Excel";
  const macWindowFallback = gt`Mac window`;
  const recentAuditEvents = events.slice(-60).toReversed();

  const renderViewportBody = (inPopout: boolean) => (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col bg-background text-foreground",
        inPopout && "fixed inset-4 z-50 overflow-hidden rounded-xl border border-border shadow-2xl",
      )}
    >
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
          <span className="truncate text-xs font-medium text-foreground">{titleText}</span>
          {capturePaused ? (
            <Badge variant="warning" size="sm">
              <Pause className="size-2.5" />
              <T>Paused</T>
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
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2 py-0.5 text-xs">
            <Switch
              size="sm"
              checked={effectiveArmed}
              disabled={!isConnected || capturePaused}
              onCheckedChange={(checked) => {
                setControlError(null);
                setControlArmed(checked);
              }}
              aria-label={gt`Control Window`}
            />
            <span
              className={cn(
                "text-2xs font-medium",
                effectiveArmed ? "text-warning" : "text-muted-foreground",
              )}
            >
              <T>Control Window</T>
            </span>
          </label>

          <Button
            size="icon-xs"
            variant="ghost-muted"
            onClick={handleFocusWindow}
            disabled={!isConnected}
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
            onClick={() => onDetach(session.sessionId)}
            aria-label={gt`Detach window`}
          >
            <Unplug className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Control status & error strip */}
      {effectiveArmed ? (
        <div className="flex items-center justify-between gap-2 border-b border-warning/30 bg-warning-surface px-3 py-1 text-xs text-warning-foreground">
          <div className="flex items-center gap-1.5">
            <MousePointerClick className="size-3.5 shrink-0" />
            <span>
              <T>
                Interactive control active: clicks, drags, scroll, keyboard, and paste forward to{" "}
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
        tabIndex={effectiveArmed ? 0 : -1}
        onWheel={handleWheel}
        onKeyDown={handleViewportKeyDown}
        onPaste={handleViewportPaste}
        aria-label={gt`Mirrored window ${{ title: titleText }}`}
        className={cn(
          "scrollbar-gutter-both relative min-h-0 flex-1 overflow-auto bg-muted/25 p-2 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
          zoomMode === "fit" ? "flex items-center justify-center" : "block",
          effectiveArmed && "ring-1 ring-inset ring-warning/50",
        )}
      >
        {imageSrc ? (
          <img
            ref={imgRef}
            src={imageSrc}
            alt={titleText}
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
              effectiveArmed ? "cursor-crosshair" : "cursor-default",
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
            ) : imageUnavailable ? (
              <>
                <ShieldAlert className="size-5 text-warning" />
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
                    Waiting for next frame from{" "}
                    <Var>{session.target.app ?? macWindowFallback}</Var>...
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
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void handleSendText();
              }
            }}
            placeholder={gt`Send text or Excel formula (e.g. =SUM(A1:A10))`}
            disabled={!isConnected || sendingText}
            aria-label={gt`Send text or formula to window`}
          />
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={!isConnected || !textInput || sendingText}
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

  if (popoutOpen && typeof document !== "undefined") {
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
        {createPortal(
          <div className="fixed inset-0 z-50 bg-background/80 backdrop-blur-xs">
            {renderViewportBody(true)}
          </div>,
          document.body,
        )}
      </>
    );
  }

  return renderViewportBody(false);
}
