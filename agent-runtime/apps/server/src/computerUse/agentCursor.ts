import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  computerCursorGlideMs,
  type ComputerCursorMode,
  type ComputerCursorStyle,
} from "@t3tools/contracts/resourceTelemetry";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import type { ComputerAction, ElementTarget, NativeSnapshot } from "./protocol.ts";

type Bounds = NonNullable<ElementTarget["bounds"]>;
type Point = { readonly x: number; readonly y: number };

/** Matches the desktop overlay's idle fade, after which a cursor re-enters. */
const PRESENT_MS = 8_000;
const MAX_TRACKED = 32;
/** Distances below this while already visible skip gliding and play the cue immediately. */
const SAME_POINT_PX = 2;

// xa11y's snake_case roles, as snapshots report them.
const MENU_ROLES = new Set(["menu_button", "pop_up_button", "menu_bar_item", "combo_box"]);
// The area highlighted around a coordinate target.
const POINT_BOX = 24;

/** The feedback the agent cursor plays for an action. */
export const cursorCue = (action: ComputerAction, role: string | null) => {
  switch (action.kind) {
    case "move":
    case "move_at":
    case "drag":
    case "wait":
    case "wait_for":
    case "stage":
      return "point";
    case "type":
    case "key":
      return "type";
    case "menu":
      return "menu";
    case "click":
    case "click_at":
      if (action.button === "right") return "rightClick";
      return action.count === 2 ? "doubleClick" : "click";
    case "scroll":
      if (Math.abs(action.dx) > Math.abs(action.dy))
        return action.dx < 0 ? "scrollLeft" : "scrollRight";
      return action.dy < 0 ? "scrollUp" : "scrollDown";
    case "perform": {
      const name = action.action.toLowerCase();
      if (name.includes("menu")) return "menu";
      for (const direction of ["Up", "Down", "Left", "Right"] as const)
        if (name.includes(`scroll_${direction.toLowerCase()}`))
          return `scroll${direction}` as const;
      return role && MENU_ROLES.has(role) ? "menu" : "click";
    }
    case "press":
      return role && MENU_ROLES.has(role) ? "menu" : "click";
  }
};

const hasArea = (bounds: ElementTarget["bounds"]): bounds is Bounds =>
  bounds !== null && bounds.width > 0 && bounds.height > 0;
const contains = (bounds: Bounds, point: Point) =>
  point.x >= bounds.x &&
  point.x <= bounds.x + bounds.width &&
  point.y >= bounds.y &&
  point.y <= bounds.y + bounds.height;

/**
 * Where the cursor goes when an agent looks at an app: the middle of the
 * window's title area. Undefined when the snapshot has no window frame (for
 * example a query or subtree snapshot).
 */
export const lookTarget = (snapshot: Pick<NativeSnapshot, "elements">) => {
  const window = snapshot.elements.find(
    (element) => element.role === "window" && hasArea(element.bounds),
  )?.bounds;
  if (!window) return undefined;
  return {
    window,
    point: { x: window.x + window.width / 2, y: window.y + Math.min(14, window.height / 2) },
  };
};

const KNOWN_PROVIDERS: ReadonlyArray<readonly [string, string]> = [
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["cursor", "Cursor"],
  ["opencode", "OpenCode"],
  ["grok", "Grok"],
  ["antigravity", "Antigravity"],
];

/** A readable agent name from a provider instance or driver id, for when no display name is known. */
export const fallbackAgentName = (id: string) =>
  KNOWN_PROVIDERS.find(([needle]) => id.toLowerCase().includes(needle))?.[1] ?? (id || "Agent");

/**
 * Signals the desktop agent cursor for computer use: one cursor per caller
 * (environment, thread, provider instance and session), tagged with the
 * provider's name. Callers that use this must already hold the computer-use
 * lock, so glides never interleave.
 */
export const make = Effect.gen(function* () {
  const desktop = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
  const registry = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
  const last = new Map<
    string,
    { readonly point: Point; readonly at: number; readonly arrivesAt: number }
  >();
  const names = new Map<string, string>();

  const agentName = Effect.fn("AgentCursor.agentName")(
    function* (caller: string) {
      // caller = environmentId:threadId:providerInstanceId:providerSessionId, each part URI-encoded
      const instanceId = decodeURIComponent(caller.split(":")[2] ?? "");
      const cached = names.get(instanceId);
      if (cached) return cached;
      let name: string | undefined;
      if (Option.isSome(registry) && instanceId) {
        const instance = yield* registry.value.getInstance(ProviderInstanceId.make(instanceId));
        if (instance) {
          const snapshot = yield* instance.snapshot.getSnapshot;
          name =
            instance.displayName ??
            snapshot.displayName ??
            fallbackAgentName(String(instance.driverKind));
        }
      }
      const resolved = name ?? fallbackAgentName(instanceId);
      names.set(instanceId, resolved);
      return resolved;
    },
    Effect.catchCause(() => Effect.succeed(fallbackAgentName(""))),
  );

  const send = Effect.fn("AgentCursor.send")(function* (
    caller: string,
    point: Point,
    cursor: { readonly cue: ReturnType<typeof cursorCue> | "look"; readonly bounds: Bounds },
    options?: {
      readonly mode?: ComputerCursorMode | undefined;
      readonly durationMs?: number | undefined;
    },
  ) {
    const mode: ComputerCursorMode = options?.mode ?? "natural";
    if (mode === "hidden") return undefined;
    const now = yield* Clock.currentTimeMillis;
    const previous = last.get(caller);
    const present = previous !== undefined && now - previous.at < PRESENT_MS;
    const arrived = previous !== undefined && now >= previous.arrivesAt;
    const from = previous?.point ?? { x: point.x + 140, y: point.y + 110 };
    const distance = Math.hypot(point.x - from.x, point.y - from.y);
    const durationMs =
      options?.durationMs !== undefined
        ? Math.max(0, Math.round(options.durationMs))
        : mode === "instant"
          ? 0
          : present && arrived && distance < SAME_POINT_PX
            ? 0
            : computerCursorGlideMs(distance, mode);
    const style: ComputerCursorStyle | undefined = mode === "cinematic" ? "promo" : undefined;
    const shown = yield* desktop.showComputerCursor({
      ...point,
      ...cursor,
      durationMs,
      ...(style ? { style } : {}),
      cursorId: caller,
      label: yield* agentName(caller),
    });
    last.delete(caller);
    last.set(caller, { point, at: now, arrivesAt: now + (shown ? durationMs : 0) });
    for (const key of last.keys()) {
      if (last.size <= MAX_TRACKED) break;
      last.delete(key);
    }
    return shown ? durationMs : undefined;
  });

  return {
    /**
     * Glides to an action's target element or screen point and waits for it
     * to land, so the user sees where the agent acts first. Pass `{ wait: false }`
     * to emit the move without sleeping (for example, concurrent drag sync).
     */
    point: Effect.fn("AgentCursor.point")(function* (
      caller: string,
      action: ComputerAction,
      target: ElementTarget | Point,
      options?: {
        readonly wait?: boolean | undefined;
        readonly mode?: ComputerCursorMode | undefined;
        readonly durationMs?: number | undefined;
      },
    ) {
      if (options?.mode === "hidden") return undefined;
      const bounds =
        "ref" in target
          ? target.bounds
          : {
              x: target.x - POINT_BOX / 2,
              y: target.y - POINT_BOX / 2,
              width: POINT_BOX,
              height: POINT_BOX,
            };
      if (!hasArea(bounds)) return undefined;
      const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      const durationMs = yield* send(
        caller,
        center,
        {
          cue: cursorCue(action, "ref" in target ? target.role : null),
          bounds,
        },
        options,
      );
      const waited = options?.wait !== false && durationMs !== undefined && durationMs > 0;
      if (waited) {
        yield* Effect.sleep(durationMs);
      }
      return { durationMs: durationMs ?? 0, waited, point: center, bounds };
    }),
    /**
     * Moves to the app window when the agent observes it, without waiting.
     * Skipped while this agent's cursor is already working inside that window.
     */
    look: Effect.fn("AgentCursor.look")(function* (
      caller: string,
      snapshot: Pick<NativeSnapshot, "elements">,
      options?: { readonly mode?: ComputerCursorMode | undefined },
    ) {
      if (options?.mode === "hidden") return;
      const target = lookTarget(snapshot);
      if (!target) return;
      const previous = last.get(caller);
      const now = yield* Clock.currentTimeMillis;
      if (previous && now - previous.at < PRESENT_MS && contains(target.window, previous.point))
        return;
      yield* send(caller, target.point, { cue: "look", bounds: target.window }, options);
    }),
  };
});
