import {
  computerCursorGlideMs,
  type ComputerCursorCue,
  type DesktopTelemetryShowComputerCursor,
} from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Electron from "electron";
import { msg, type Msg } from "gt-i18n";

import { markOverlayWindow } from "../electron/overlayWindows.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import {
  glideBounds,
  glideStepsForHz,
  nearestDisplay,
  planGlide,
  sampleGlide,
  type Glide,
  type Point,
} from "./cursorMotion.ts";
import { OVERLAY_HTML } from "./overlayPage.ts";

/** A cursor stays between the actions of one task and fades after this long idle. */
const IDLE_MS = 8_000;
const FADE_MS = 300;
/** Where a cursor enters from (relative to its first target) the first time it appears. */
const ENTRY_OFFSET = { x: 140, y: 110 };
/** Room around a path for the arrow, tags, and ripple when picking displays. */
const MARGIN = 120;
const TONES = 4;

const DEFAULT_AGENT_LABEL = msg("Agent");
const SCROLLING_LABEL = msg("Scrolling");
const CUE_LABELS: Partial<Record<ComputerCursorCue, string | Msg>> = {
  look: msg({ context: "agent cursor status while inspecting a window" })`Looking`,
  doubleClick: msg("Double-click"),
  rightClick: msg("Right-click"),
  menu: msg("Open menu"),
  type: msg({ context: "agent cursor status while entering text" })`Typing`,
  scrollUp: SCROLLING_LABEL,
  scrollDown: SCROLLING_LABEL,
  scrollLeft: SCROLLING_LABEL,
  scrollRight: SCROLLING_LABEL,
};

type Overlay = {
  readonly window: Electron.BrowserWindow;
  readonly loaded: Promise<void>;
  readonly isReady: () => boolean;
};

/** Live cursor overlay BrowserWindows across displays, for window-ID coordination. */
const activeOverlayWindows = new Set<Electron.BrowserWindow>();

/** Extracts a macOS CGWindowID from Electron's mediaSourceId (`window:<cgWindowId>:0`). */
export function parseNativeWindowId(mediaSourceId: string): number | undefined {
  const match = /^window:(\d+):/.exec(mediaSourceId);
  if (!match) return undefined;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * Returns macOS native window numbers (`CGWindowID`) for active agent-cursor overlay windows,
 * so screen recorders can include or exclude them cleanly.
 */
export function getOverlayWindowIds(): number[] {
  const ids: number[] = [];
  for (const win of activeOverlayWindows) {
    if (win.isDestroyed()) continue;
    try {
      const id = parseNativeWindowId(win.getMediaSourceId());
      if (id !== undefined) ids.push(id);
    } catch {
      // Ignore windows whose native handle is not yet or no longer accessible.
    }
  }
  return ids;
}
type Cursor = {
  glide: { readonly path: Glide; readonly startedAt: number } | undefined;
  visible: boolean;
  home: number | undefined;
  /** Displays the current glide crosses, until it arrives at `home`. */
  gliding: readonly number[];
  activeFiber: Fiber.Fiber<void> | undefined;
  /** Monotonic per-cursor revision so stale async overlay writes are discarded. */
  generation: number;
  name: string;
  tag: string;
  tone: number;
};

function createOverlay(bounds: Electron.Rectangle): Overlay {
  const window = new Electron.BrowserWindow({
    ...bounds,
    alwaysOnTop: true,
    backgroundColor: "#00000000",
    enableLargerThanScreen: true,
    focusable: false,
    frame: false,
    hasShadow: false,
    hiddenInMissionControl: true,
    movable: false,
    resizable: false,
    show: false,
    skipTaskbar: true,
    title: "Cinderdeck Agent Cursor",
    transparent: true,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  markOverlayWindow(window);
  window.setAlwaysOnTop(true, "screen-saver");
  window.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  window.setIgnoreMouseEvents(true);
  window.excludedFromShownWindowsMenu = true;
  activeOverlayWindows.add(window);
  window.once("closed", () => {
    activeOverlayWindows.delete(window);
  });
  let ready = false;
  const loaded = window
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`)
    .then(() => {
      ready = true;
    });
  void loaded.catch(() => undefined);
  return { window, loaded, isReady: () => ready };
}

const intersects = (
  box: { minX: number; minY: number; maxX: number; maxY: number },
  rect: Electron.Rectangle,
) =>
  box.maxX >= rect.x &&
  box.minX <= rect.x + rect.width &&
  box.maxY >= rect.y &&
  box.minY <= rect.y + rect.height;

const round = (value: number) => Math.round(value * 10) / 10;
const roundVelocity = (value: number) => Math.round(value * 1000) / 1000;
const displayHz = (display: Electron.Display) => {
  const raw = display.displayFrequency;
  if (!Number.isFinite(raw) || raw <= 0) return 60;
  return Math.min(120, Math.max(60, raw));
};
/** A JavaScript string literal for page calls; anything unusual is \u-escaped. */
const quote = (value: string) =>
  `"${value.replace(/[^\w .:-]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;

/**
 * Draws agent cursors in click-through, non-focusable overlays, one window per display and
 * one cursor per agent. Background actions never move the user's mouse, so this is how the
 * user sees where each agent works. Motion runs as compositor animations; idle costs nothing.
 */
export const listen: Effect.Effect<
  void,
  never,
  DesktopTelemetryPublisher.DesktopTelemetryPublisher | Scope.Scope
> = Effect.gen(function* () {
  const publisher = yield* DesktopTelemetryPublisher.DesktopTelemetryPublisher;
  const platform = yield* HostProcess.Platform;
  const overlays = new Map<number, Overlay>();
  const cursors = new Map<string, Cursor>();
  let disposed = false;

  // Follow display geometry, additions, removals, and scale changes; cache the display list
  // so cursor moves never issue synchronous CoreGraphics display queries.
  let cachedDisplays: Electron.Display[] = Electron.screen.getAllDisplays();
  const refreshDisplays = () => {
    cachedDisplays = Electron.screen.getAllDisplays();
  };
  const onDisplayAdded = () => {
    refreshDisplays();
  };
  const onDisplayRemoved = (_event: unknown, display: Electron.Display) => {
    const overlay = overlays.get(display.id);
    if (overlay && !overlay.window.isDestroyed()) overlay.window.destroy();
    overlays.delete(display.id);
    refreshDisplays();
  };
  const onDisplayChanged = (_event: unknown, display: Electron.Display) => {
    const overlay = overlays.get(display.id);
    if (overlay && !overlay.window.isDestroyed()) overlay.window.setBounds(display.bounds);
    refreshDisplays();
  };
  Electron.screen.on("display-added", onDisplayAdded);
  Electron.screen.on("display-removed", onDisplayRemoved);
  Electron.screen.on("display-metrics-changed", onDisplayChanged);

  // Register teardown before forking fibers: Scope runs finalizers in LIFO order,
  // so fibers are interrupted first and all overlay windows are destroyed last.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      disposed = true;
      Electron.screen.off("display-added", onDisplayAdded);
      Electron.screen.off("display-removed", onDisplayRemoved);
      Electron.screen.off("display-metrics-changed", onDisplayChanged);
      for (const { window } of overlays.values()) {
        activeOverlayWindows.delete(window);
        if (!window.isDestroyed()) window.destroy();
      }
      overlays.clear();
    }),
  );

  const overlayFor = (display: Electron.Display) => {
    if (disposed) return undefined;
    const existing = overlays.get(display.id);
    if (existing && !existing.window.isDestroyed()) return existing;
    const created = createOverlay(display.bounds);
    overlays.set(display.id, created);
    return created;
  };
  /** Hide overlay windows that no visible cursor rests on. */
  const hideIdleWindows = () => {
    const needed = new Set<number>();
    for (const cursor of cursors.values()) {
      if (!cursor.visible) continue;
      if (cursor.home !== undefined) needed.add(cursor.home);
      for (const id of cursor.gliding) needed.add(id);
    }
    for (const [id, overlay] of overlays)
      if (!needed.has(id) && !overlay.window.isDestroyed()) overlay.window.hide();
  };

  /** Visible agents with the same name get numbered tags; visible cursors get distinct tag colors. */
  const cursorFor = (id: string, name: string): Cursor => {
    const existing = cursors.get(id);
    // Cursors of finished threads stay in the map, so only on-screen ones claim a number,
    // and one coming back on screen picks a free number and colour again.
    if (existing && existing.name === name && existing.visible) return existing;
    const others = [...cursors.entries()].filter(([other]) => other !== id).map(([, c]) => c);
    const taken = new Set(others.filter((other) => other.visible).map((other) => other.tag));
    let number = 1;
    while (taken.has(number === 1 ? name : `${name} ${number}`)) number += 1;
    let tone = 0;
    while (tone < TONES && others.some((other) => other.visible && other.tone === tone)) tone += 1;
    const tag = number === 1 ? name : `${name} ${number}`;
    const resolvedTone = tone % TONES;
    if (existing) {
      existing.name = name;
      existing.tag = tag;
      existing.tone = resolvedTone;
      return existing;
    }
    const cursor: Cursor = {
      glide: undefined,
      visible: false,
      home: undefined,
      gliding: [],
      activeFiber: undefined,
      generation: 0,
      name,
      tag,
      tone: resolvedTone,
    };
    cursors.set(id, cursor);
    return cursor;
  };

  const show = Effect.fn("ComputerCursorOverlay.show")(function* (
    request: DesktopTelemetryShowComputerCursor,
  ) {
    if (disposed) return;
    const id = request.cursorId ?? "agent";
    const agentLabel =
      request.label === undefined || request.label === "Agent"
        ? m(DEFAULT_AGENT_LABEL)
        : request.label;
    const cursor = cursorFor(id, agentLabel);
    const generation = ++cursor.generation;
    const previousFiber = cursor.activeFiber;
    cursor.activeFiber = undefined;
    // Interrupt the prior glide/idle fiber without blocking the stream on IPC promises.
    if (previousFiber) yield* Effect.forkDetach(Fiber.interrupt(previousFiber));

    const now = yield* Clock.currentTimeMillis;
    const target = { x: request.x, y: request.y };
    let from: Point;
    let velocity: Point | undefined;
    if (cursor.glide && cursor.visible) {
      // Continue from wherever the cursor is right now, at its current speed.
      const sample = sampleGlide(cursor.glide.path, now - cursor.glide.startedAt);
      from = sample.position;
      velocity = sample.velocity;
    } else if (cursor.glide) {
      from = cursor.glide.path.to;
    } else {
      from = { x: target.x + ENTRY_OFFSET.x, y: target.y + ENTRY_OFFSET.y };
    }
    const rawDurationMs =
      request.durationMs ?? computerCursorGlideMs(Math.hypot(target.x - from.x, target.y - from.y));
    const durationMs = Math.max(0, Math.round(rawDurationMs));
    const path =
      durationMs === 0
        ? planGlide(target, target, 1, undefined, { style: request.style })
        : planGlide(from, target, durationMs, velocity, { style: request.style });
    cursor.glide = { path, startedAt: now };
    cursor.visible = true;

    const pathBounds = glideBounds(path);
    const box = {
      minX: pathBounds.minX - MARGIN,
      minY: pathBounds.minY - MARGIN,
      maxX: pathBounds.maxX + MARGIN,
      maxY: pathBounds.maxY + MARGIN,
    };
    const isPromo = request.style === "promo";
    const cueMessage = !isPromo && request.cue ? CUE_LABELS[request.cue] : undefined;
    const cueLabel = cueMessage ? quote(m(cueMessage)) : "null";
    const cue = request.cue ? quote(request.cue) : "null";
    const quotedId = quote(id);
    const quotedTag = quote(cursor.tag);
    const tone = cursor.tone;
    const promoFlag = isPromo ? 1 : 0;
    const displays = cachedDisplays.filter((display) => intersects(box, display.bounds));
    cursor.gliding = displays.map((display) => display.id);

    // Fork display IPC + idle lifecycle so Stream.runForEach never stalls behind
    // executeJavaScript when newer cursor moves arrive.
    cursor.activeFiber = yield* Effect.gen(function* () {
      if (cursor.generation !== generation) return;
      yield* Effect.forEach(
        displays,
        (display) =>
          Effect.gen(function* () {
            if (disposed || cursor.generation !== generation) return;
            const overlay = overlayFor(display);
            if (!overlay) return;
            if (!overlay.isReady()) {
              yield* Effect.promise(() => overlay.loaded);
            }
            if (disposed || cursor.generation !== generation || overlay.window.isDestroyed())
              return;
            const origin = display.bounds;
            const steps = glideStepsForHz(durationMs, displayHz(display));
            // Compact scalar call (<140 bytes); cubic Hermite keyframes are computed in-page.
            const bounds = request.bounds
              ? `[${round(request.bounds.x - origin.x)},${round(request.bounds.y - origin.y)},${round(request.bounds.width)},${round(request.bounds.height)}]`
              : "null";
            const script = `glide(${quotedId},${round(path.from.x - origin.x)},${round(path.from.y - origin.y)},${round(path.to.x - origin.x)},${round(path.to.y - origin.y)},${roundVelocity(path.velocity.x)},${roundVelocity(path.velocity.y)},${round(path.bow)},${durationMs},${steps},${cue},${cueLabel},${bounds},${quotedTag},${tone},${promoFlag})`;
            const exec = overlay.window.webContents.executeJavaScript(script);
            yield* Effect.promise(() => exec);
            if (
              !disposed &&
              cursor.generation === generation &&
              cursor.visible &&
              !overlay.window.isDestroyed() &&
              !overlay.window.isVisible()
            ) {
              overlay.window.showInactive();
            }
          }).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) =>
                Effect.logWarning("computer cursor overlay failed", { cause: String(cause) }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );

      if (cursor.generation !== generation) return;
      // Once arrived, drop overlays on displays cursors only passed through.
      yield* Effect.sleep(durationMs + 50);
      if (cursor.generation !== generation) return;
      cursor.gliding = [];
      const nearest =
        nearestDisplay(cachedDisplays, target) ??
        Electron.screen.getDisplayNearestPoint({
          x: Math.round(target.x),
          y: Math.round(target.y),
        });
      cursor.home = nearest.id;
      hideIdleWindows();
      yield* Effect.sleep(IDLE_MS);
      if (cursor.generation !== generation) return;
      cursor.visible = false;
      for (const overlay of overlays.values()) {
        if (cursor.generation !== generation) return;
        if (!overlay.window.isDestroyed()) {
          yield* Effect.promise(() =>
            overlay.window.webContents
              .executeJavaScript(`fadeOut(${quotedId})`)
              .catch(() => undefined),
          );
        }
      }
      if (cursor.generation !== generation) return;
      yield* Effect.sleep(FADE_MS);
      if (cursor.generation !== generation) return;
      hideIdleWindows();
    }).pipe(Effect.forkScoped);
  });

  // Pre-warm the primary display overlay invisibly on macOS only (native computer use is
  // macOS-only; keeping a hidden BrowserWindow alive on Windows/Linux prevents window-all-closed).
  if (platform === "darwin") {
    yield* Effect.gen(function* () {
      if (disposed) return;
      const primary = Electron.screen.getPrimaryDisplay();
      if (!primary) return;
      const overlay = overlayFor(primary);
      if (!overlay) return;
      yield* Effect.promise(() => overlay.loaded);
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.logDebug("computer cursor overlay pre-warm skipped", { cause: String(cause) }),
      ),
      Effect.forkScoped,
    );
  }

  yield* Stream.runForEach(publisher.computerCursorRequests, show).pipe(Effect.forkScoped);
});
