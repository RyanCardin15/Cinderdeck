import type { DesktopPreviewPointerEvent } from "@t3tools/contracts/ipc";
import { agentCursorMarkup, playAgentCursorClick } from "@t3tools/shared/agentCursor";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";

import { agentBrowserCursorOpacity, type BrowserController } from "./agentBrowserCursorLogic";

const CURSOR_ACTIVE_MS = 700;

export function AgentBrowserCursor(props: {
  readonly tabId: string;
  readonly zoomFactor: number;
  readonly controller: BrowserController;
}) {
  const { tabId, zoomFactor, controller } = props;
  const event = useBrowserPointerStore((state) => state.byTabId[tabId] ?? null);
  const content = useBrowserSurfaceStore((state) => state.byTabId[tabId]?.content ?? null);

  if (!event) return null;

  return (
    <AgentBrowserCursorEvent
      event={event}
      content={content}
      zoomFactor={zoomFactor}
      controller={controller}
    />
  );
}

function AgentBrowserCursorEvent(props: {
  readonly event: DesktopPreviewPointerEvent;
  readonly content: {
    readonly x: number;
    readonly y: number;
    readonly scale: number;
    readonly scrollLeft: number;
    readonly scrollTop: number;
  } | null;
  readonly zoomFactor: number;
  readonly controller: BrowserController;
}) {
  const { event, content, zoomFactor, controller } = props;
  const scale = zoomFactor * (content?.scale ?? 1);
  return (
    <AgentCursorMark
      phase={event.phase}
      sequence={event.sequence}
      left={event.x * scale}
      top={event.y * scale}
      offsetX={(content?.x ?? 0) - (content?.scrollLeft ?? 0)}
      offsetY={(content?.y ?? 0) - (content?.scrollTop ?? 0)}
      controller={controller}
    />
  );
}

export function AgentCursorMark(props: {
  readonly phase: "move" | "click";
  readonly sequence: number;
  readonly left: number;
  readonly top: number;
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly controller: BrowserController;
}) {
  const { phase, sequence, left, top, offsetX = 0, offsetY = 0, controller } = props;
  const [inactiveSequence, setInactiveSequence] = useState<number | null>(null);
  const active = inactiveSequence !== sequence;
  const cursorRef = useRef<HTMLDivElement>(null);
  const gradientId = `agent-cursor-${useId().replaceAll(":", "")}`;
  const markup = useMemo(() => ({ __html: agentCursorMarkup(gradientId) }), [gradientId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timer fades the agent cursor after each move or click
  useEffect(() => {
    const timeout = window.setTimeout(() => setInactiveSequence(sequence), CURSOR_ACTIVE_MS);
    return () => window.clearTimeout(timeout);
  }, [sequence]);

  const clickSequence = phase === "click" ? sequence : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays one-shot Web Animations click feedback on the cursor DOM node
  useEffect(() => {
    if (clickSequence !== null && cursorRef.current) playAgentCursorClick(cursorRef.current);
  }, [clickSequence]);

  // Separate instant scroll/viewport offset from the smooth pointer glide so scrolling never lags the cursor behind content.
  return (
    <div
      className="pointer-events-none absolute left-0 top-0 z-40 will-change-transform"
      style={{ transform: `translate3d(${offsetX}px, ${offsetY}px, 0)` }}
      aria-hidden="true"
    >
      <div
        ref={cursorRef}
        className="pointer-events-none absolute left-0 top-0 will-change-transform transition-[opacity,transform] duration-100 ease-out motion-reduce:transition-none"
        style={{
          opacity: agentBrowserCursorOpacity(active, controller),
          transform: `translate3d(${left}px, ${top}px, 0)`,
        }}
        data-agent-browser-cursor
        // Static artwork shared with the native computer-use cursor.
        dangerouslySetInnerHTML={markup}
      />
    </div>
  );
}
