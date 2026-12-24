import {
  computerCursorGlideMs,
  type ComputerCursorMode,
  type ComputerCursorStyle,
} from "@t3tools/contracts/resourceTelemetry";

/**
 * A glide is a cubic Hermite curve from the current position and velocity to the target,
 * arriving at rest, plus a small sideways bow so long moves arc like a wrist. Starting from
 * the current velocity keeps motion continuous when a new target arrives mid-flight.
 */
export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Glide {
  readonly from: Point;
  readonly to: Point;
  /** Initial velocity in px/ms. */
  readonly velocity: Point;
  readonly durationMs: number;
  /** Signed sideways offset at the midpoint, in px. */
  readonly bow: number;
}

const MAX_BOW = 70;
const BOW_RATIO = 0.1;
const PROMO_MAX_BOW = 84;
const PROMO_BOW_RATIO = 0.12;

/** Returns glide duration (ms) for `distance` logical pixels under a given cursor pacing mode. */
export function glideDurationForMode(
  distance: number,
  mode: ComputerCursorMode = "natural",
): number {
  return computerCursorGlideMs(distance, mode);
}

/**
 * Picks the display containing `point`, or the nearest display by Euclidean distance to its bounds.
 * Avoids synchronous CoreGraphics display queries on hot cursor paths.
 */
export function nearestDisplay<T extends { readonly bounds: Rect }>(
  displays: readonly T[],
  point: Point,
): T | undefined {
  if (displays.length === 0) return undefined;
  let best: T | undefined;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (let i = 0; i < displays.length; i += 1) {
    const display = displays[i]!;
    const b = display.bounds;
    const dx =
      point.x < b.x ? b.x - point.x : point.x > b.x + b.width ? point.x - (b.x + b.width) : 0;
    const dy =
      point.y < b.y ? b.y - point.y : point.y > b.y + b.height ? point.y - (b.y + b.height) : 0;
    const distSq = dx * dx + dy * dy;
    if (distSq === 0) return display;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      best = display;
    }
  }
  return best;
}

export function planGlide(
  from: Point,
  to: Point,
  durationMs: number,
  velocity?: Point,
  options?: { readonly style?: ComputerCursorStyle | undefined },
): Glide {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  // Bow toward the upper side of the travel direction (or left when vertical)
  // so a sequence of moves arcs consistently.
  const nx = distance === 0 ? 0 : -dy / distance;
  const ny = distance === 0 ? 0 : dx / distance;
  const side = ny > 0 || (ny === 0 && nx > 0) ? -1 : 1;
  const maxBow = options?.style === "promo" ? PROMO_MAX_BOW : MAX_BOW;
  const bowRatio = options?.style === "promo" ? PROMO_BOW_RATIO : BOW_RATIO;
  return {
    from,
    to,
    velocity: velocity ?? { x: 0, y: 0 },
    durationMs: Math.max(1, durationMs),
    bow: side * Math.min(maxBow, distance * bowRatio),
  };
}

/** Position and velocity (px/ms) `elapsedMs` into a glide. Clamps at both ends. */
export function sampleGlide(glide: Glide, elapsedMs: number): { position: Point; velocity: Point } {
  const { from, to, velocity, durationMs: T, bow } = glide;
  if (elapsedMs >= T) return { position: to, velocity: { x: 0, y: 0 } };
  const u = Math.max(0, elapsedMs) / T;
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const d00 = 6 * u2 - 6 * u;
  const d10 = 3 * u2 - 4 * u + 1;
  const d01 = -6 * u2 + 6 * u;
  // Sideways bump 16u²(1-u)²: zero position and slope at both ends.
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  const nx = distance === 0 ? 0 : -dy / distance;
  const ny = distance === 0 ? 0 : dx / distance;
  const bump = bow * 16 * u2 * (1 - u) * (1 - u);
  const bumpSlope = bow * 32 * u * (1 - u) * (1 - 2 * u);
  return {
    position: {
      x: h00 * from.x + h10 * T * velocity.x + h01 * to.x + bump * nx,
      y: h00 * from.y + h10 * T * velocity.y + h01 * to.y + bump * ny,
    },
    velocity: {
      x: (d00 * from.x + d01 * to.x + bumpSlope * nx) / T + d10 * velocity.x,
      y: (d00 * from.y + d01 * to.y + bumpSlope * ny) / T + d10 * velocity.y,
    },
  };
}

const DEFAULT_FRAME_MS = 8;
const MIN_KEYFRAME_STEPS = 8;
const MAX_KEYFRAME_STEPS = 90;

/**
 * Number of interpolation steps for a glide at the display's refresh rate (Hz),
 * clamped to 60–120Hz and [8, 90] steps so ProMotion 120Hz and 60Hz displays
 * both get exact per-frame keyframes.
 */
export function glideStepsForHz(durationMs: number, hz: number): number {
  if (durationMs <= 0) return 0;
  const clampedHz = Number.isFinite(hz) && hz > 0 ? Math.min(120, Math.max(60, hz)) : 60;
  return Math.min(
    MAX_KEYFRAME_STEPS,
    Math.max(MIN_KEYFRAME_STEPS, Math.round((durationMs * clampedHz) / 1000)),
  );
}

/** Tight bounding box of a glide curve, sampled without allocating keyframes. */
export function glideBounds(glide: Glide): {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
} {
  const samples = 16;
  let minX = Math.min(glide.from.x, glide.to.x);
  let minY = Math.min(glide.from.y, glide.to.y);
  let maxX = Math.max(glide.from.x, glide.to.x);
  let maxY = Math.max(glide.from.y, glide.to.y);
  for (let i = 1; i < samples; i += 1) {
    const { position } = sampleGlide(glide, (glide.durationMs * i) / samples);
    if (position.x < minX) minX = position.x;
    if (position.y < minY) minY = position.y;
    if (position.x > maxX) maxX = position.x;
    if (position.y > maxY) maxY = position.y;
  }
  return { minX, minY, maxX, maxY };
}

/** Evenly timed positions for a linear-interpolated Web Animation (~120 fps by default). */
export function glideKeyframes(glide: Glide, frameMs = DEFAULT_FRAME_MS): Point[] {
  const intervalMs = Number.isFinite(frameMs) && frameMs > 0 ? frameMs : DEFAULT_FRAME_MS;
  const steps = Math.min(
    MAX_KEYFRAME_STEPS,
    Math.max(MIN_KEYFRAME_STEPS, Math.round(glide.durationMs / intervalMs)),
  );
  return Array.from(
    { length: steps + 1 },
    (_, index) => sampleGlide(glide, (glide.durationMs * index) / steps).position,
  );
}
