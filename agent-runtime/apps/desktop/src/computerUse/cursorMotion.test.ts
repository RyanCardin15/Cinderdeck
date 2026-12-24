import { computerCursorGlideMs } from "@t3tools/contracts/resourceTelemetry";
import { assert, describe, it } from "vite-plus/test";

import {
  glideBounds,
  glideDurationForMode,
  glideKeyframes,
  glideStepsForHz,
  nearestDisplay,
  planGlide,
  sampleGlide,
} from "./cursorMotion.ts";
import { OVERLAY_HTML } from "./overlayPage.ts";

const close = (actual: number, expected: number, tolerance = 1e-6) =>
  assert.isAtMost(Math.abs(actual - expected), tolerance, `${actual} vs ${expected}`);

type FakeAnimation = {
  readonly keyframes: ReadonlyArray<Record<string, unknown>>;
  readonly timing: Record<string, unknown>;
  canceled: boolean;
  readonly cancel: () => void;
  readonly resolve: () => void;
  readonly finished: Promise<void>;
};

type FakeElement = {
  readonly style: Record<string, string>;
  textContent: string;
  readonly animations: FakeAnimation[];
  readonly animate: (
    keyframes: ReadonlyArray<Record<string, unknown>>,
    timing: Record<string, unknown>,
  ) => FakeAnimation;
};

function createFakeElement(): FakeElement {
  const animations: FakeAnimation[] = [];
  return {
    style: {},
    textContent: "",
    animations,
    animate(keyframes, timing) {
      let resolve!: () => void;
      const finished = new Promise<void>((res) => {
        resolve = res;
      });
      const anim: FakeAnimation = {
        keyframes,
        timing,
        canceled: false,
        cancel() {
          anim.canceled = true;
        },
        resolve,
        finished,
      };
      animations.push(anim);
      return anim;
    },
  };
}

function mountOverlayScript() {
  const match = OVERLAY_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.isNotNull(match, "OVERLAY_HTML should contain a <script> block");
  const elements = new Map<string, FakeElement>();
  const ring1 = createFakeElement();
  const ring2 = createFakeElement();
  const getEl = (selector: string) => {
    let el = elements.get(selector);
    if (!el) {
      el = createFakeElement();
      elements.set(selector, el);
    }
    return el;
  };
  const root = {
    querySelector: (selector: string) => getEl(selector),
    querySelectorAll: (selector: string) =>
      selector === "[data-agent-cursor-ring]" ? [ring1, ring2] : [],
  };
  const fakeWindow: Record<string, unknown> = {};
  const fakeDocument = {
    getElementById: () => ({ content: { cloneNode: () => root } }),
    body: { appendChild: () => undefined },
  };
  const run = new Function("window", "document", "matchMedia", match![1]!);
  run(fakeWindow, fakeDocument, () => ({ matches: false }));
  return {
    glide: fakeWindow.glide as (
      id: string,
      fx: number,
      fy: number,
      tx: number,
      ty: number,
      vx: number,
      vy: number,
      bow: number,
      duration: number,
      steps: number,
      kind: string | null,
      label: string | null,
      bounds: readonly [number, number, number, number] | null,
      name: string,
      tone: number,
      promo?: number,
    ) => void,
    fadeOut: fakeWindow.fadeOut as (id: string) => void,
    el: getEl,
    ring1,
    ring2,
  };
}

describe("agent cursor motion", () => {
  it("lands exactly on the target at rest", () => {
    const glide = planGlide({ x: 100, y: 500 }, { x: 900, y: 200 }, 400);
    const start = sampleGlide(glide, 0);
    close(start.position.x, 100);
    close(start.position.y, 500);
    const end = sampleGlide(glide, 400);
    assert.deepEqual(end.position, { x: 900, y: 200 });
    assert.deepEqual(end.velocity, { x: 0, y: 0 });
    // Just before arrival it is nearly stopped: the ease-out is real.
    const speed = (t: number) =>
      Math.hypot(sampleGlide(glide, t).velocity.x, sampleGlide(glide, t).velocity.y);
    assert.isBelow(speed(396), speed(200) * 0.05);
  });

  it("continues a retargeted glide without a jump or change of speed", () => {
    const first = planGlide({ x: 0, y: 0 }, { x: 1000, y: 0 }, 500);
    const midway = sampleGlide(first, 180);
    const second = planGlide(midway.position, { x: 400, y: 600 }, 450, midway.velocity);
    const resumed = sampleGlide(second, 0);
    close(resumed.position.x, midway.position.x);
    close(resumed.position.y, midway.position.y);
    close(resumed.velocity.x, midway.velocity.x);
    close(resumed.velocity.y, midway.velocity.y);
    // The analytic velocity matches the path it draws.
    const ahead = sampleGlide(second, 1);
    close(ahead.position.x - resumed.position.x, resumed.velocity.x, 0.05);
  });

  it("arcs long moves toward the upper side by a bounded amount", () => {
    const right = sampleGlide(planGlide({ x: 0, y: 300 }, { x: 600, y: 300 }, 400), 200);
    close(right.position.x, 300);
    close(right.position.y, 300 - 60);
    const left = sampleGlide(planGlide({ x: 3000, y: 300 }, { x: 0, y: 300 }, 600), 300);
    close(left.position.y, 300 - 70);
  });

  it("samples at 120Hz by default (8ms/frame), supports custom frameMs, and bounds step count", () => {
    const glide = planGlide({ x: 0, y: 0 }, { x: 300, y: 400 }, 320);
    const frames120 = glideKeyframes(glide);
    assert.lengthOf(frames120, 41);
    assert.deepEqual(frames120.at(0), { x: 0, y: 0 });
    assert.deepEqual(frames120.at(-1), { x: 300, y: 400 });

    // Explicit 60Hz (16ms/frame) remains supported.
    const frames60 = glideKeyframes(glide, 16);
    assert.lengthOf(frames60, 21);
    assert.deepEqual(frames60.at(-1), { x: 300, y: 400 });

    // Very short and very long durations clamp to [8, 90] steps.
    assert.lengthOf(glideKeyframes(planGlide({ x: 0, y: 0 }, { x: 10, y: 10 }, 20)), 9);
    assert.lengthOf(glideKeyframes(planGlide({ x: 0, y: 0 }, { x: 1000, y: 0 }, 2000)), 91);
  });

  it("picks exact per-frame steps for 60Hz and 120Hz ProMotion displays", () => {
    assert.strictEqual(glideStepsForHz(200, 120), 24);
    assert.strictEqual(glideStepsForHz(240, 120), 29);
    assert.strictEqual(glideStepsForHz(200, 60), 12);
    assert.strictEqual(glideStepsForHz(240, 240), 29); // clamped to 120Hz
    assert.strictEqual(glideStepsForHz(200, 0), 12); // fallback to 60Hz
    assert.strictEqual(glideStepsForHz(40, 60), 8); // min 8 steps
    assert.strictEqual(glideStepsForHz(2000, 120), 90); // max 90 steps
    assert.strictEqual(glideStepsForHz(0, 120), 0);
  });

  it("computes tight glide bounds enclosing the bow arc and velocity overshoot", () => {
    const bowed = planGlide({ x: 0, y: 300 }, { x: 600, y: 300 }, 200);
    const box = glideBounds(bowed);
    assert.strictEqual(box.minX, 0);
    assert.strictEqual(box.maxX, 600);
    close(box.minY, 240, 1);
    assert.strictEqual(box.maxY, 300);
  });

  it("takes longer for longer moves, within snappy Fitts's law bounds", () => {
    assert.strictEqual(computerCursorGlideMs(0), 70);
    const hop = computerCursorGlideMs(20);
    const across = computerCursorGlideMs(400);
    assert.strictEqual(hop, 95);
    assert.isBelow(hop, across);
    assert.isAtLeast(across, 195);
    assert.isAtMost(across, 210);
    assert.strictEqual(computerCursorGlideMs(5000), 240);
  });

  it("computes identical cubic Hermite keyframes inside OVERLAY_HTML and pins GPU compositing", () => {
    assert.include(OVERLAY_HTML, "contain:strict");
    assert.include(OVERLAY_HTML, "contain:layout style");
    assert.include(OVERLAY_HTML, "will-change:transform,opacity");

    const overlay = mountOverlayScript();
    const first = planGlide({ x: 50, y: 80 }, { x: 650, y: 240 }, 200);
    const mid = sampleGlide(first, 90);
    const retargeted = planGlide(mid.position, { x: 180, y: 520 }, 160, mid.velocity);
    const steps = glideStepsForHz(retargeted.durationMs, 120);
    overlay.glide(
      "agent-1",
      retargeted.from.x,
      retargeted.from.y,
      retargeted.to.x,
      retargeted.to.y,
      retargeted.velocity.x,
      retargeted.velocity.y,
      retargeted.bow,
      retargeted.durationMs,
      steps,
      "click",
      null,
      null,
      "Codex",
      0,
    );

    const motion = overlay.el(".c").animations.at(-1);
    assert.isDefined(motion);
    if (!motion) throw new Error("expected motion animation");
    assert.lengthOf(motion.keyframes, steps + 1);
    for (let i = 0; i <= steps; i += 1) {
      const expected = sampleGlide(retargeted, (retargeted.durationMs * i) / steps).position;
      const transform: string = String(motion.keyframes[i]?.transform ?? "");
      const coords: RegExpMatchArray | null = transform.match(
        /^translate3d\((-?[\d.]+)px,(-?[\d.]+)px,0\)$/,
      );
      assert.isNotNull(coords, `unexpected transform: ${transform}`);
      if (!coords) throw new Error(`unexpected transform: ${transform}`);
      close(Number(coords[1]), expected.x, 0.02);
      close(Number(coords[2]), expected.y, 0.02);
    }
  });

  it("plays immediate zero-delay cues and cancels prior animations without leaks", () => {
    const overlay = mountOverlayScript();
    // Instant doubleClick cue (duration = 0) skips motion and triggers cues immediately.
    overlay.glide(
      "agent-1",
      200,
      200,
      200,
      200,
      0,
      0,
      0,
      0,
      0,
      "doubleClick",
      "Double-click",
      [180, 180, 40, 40],
      "Codex",
      0,
    );
    assert.lengthOf(overlay.el(".c").animations, 0);
    assert.lengthOf(overlay.el("[data-agent-cursor-arrow]").animations, 2);
    assert.lengthOf(overlay.ring1.animations, 1);
    assert.lengthOf(overlay.ring2.animations, 1);
    assert.lengthOf(overlay.el(".pill").animations, 1);

    // Follow-up single click cancels prior press1, press2, r1, and r2 animations.
    overlay.glide("agent-1", 200, 200, 200, 200, 0, 0, 0, 0, 0, "click", null, null, "Codex", 0);
    assert.isTrue(overlay.el("[data-agent-cursor-arrow]").animations[0]?.canceled);
    assert.isTrue(overlay.el("[data-agent-cursor-arrow]").animations[1]?.canceled);
    assert.isTrue(overlay.ring1.animations[0]?.canceled);
    assert.isTrue(overlay.ring2.animations[0]?.canceled);

    // Consecutive highlights and scrolls cancel previous ones rather than piling up.
    overlay.glide(
      "agent-1",
      200,
      200,
      200,
      200,
      0,
      0,
      0,
      0,
      0,
      "type",
      "Typing",
      [100, 100, 80, 24],
      "Codex",
      0,
    );
    overlay.glide(
      "agent-1",
      200,
      200,
      200,
      200,
      0,
      0,
      0,
      0,
      0,
      "type",
      "Typing",
      [100, 100, 80, 24],
      "Codex",
      0,
    );
    assert.isTrue(overlay.el(".hl").animations[0]?.canceled);
    assert.isTrue(overlay.el(".pill").animations[1]?.canceled);

    overlay.glide(
      "agent-1",
      200,
      200,
      200,
      200,
      0,
      0,
      0,
      0,
      0,
      "scrollDown",
      "Scrolling",
      null,
      "Codex",
      0,
    );
    overlay.glide(
      "agent-1",
      200,
      200,
      200,
      200,
      0,
      0,
      0,
      0,
      0,
      "scrollUp",
      "Scrolling",
      null,
      "Codex",
      0,
    );
    assert.isTrue(overlay.el(".scroll").animations[0]?.canceled);
  });

  it("computes glide durations for all 5 cursor modes and selects nearest cached display", () => {
    assert.strictEqual(glideDurationForMode(400, "instant"), 0);
    assert.strictEqual(glideDurationForMode(400, "hidden"), 0);
    assert.isAtLeast(glideDurationForMode(0, "fast"), 35);
    assert.strictEqual(glideDurationForMode(5000, "fast"), 110);
    assert.strictEqual(glideDurationForMode(0, "natural"), 70);
    assert.strictEqual(glideDurationForMode(5000, "natural"), 240);
    assert.strictEqual(glideDurationForMode(0, "cinematic"), 180);
    assert.strictEqual(glideDurationForMode(5000, "cinematic"), 420);

    // Promo glide uses a slightly wider cinematic wrist arc.
    const defaultArc = Math.abs(planGlide({ x: 0, y: 0 }, { x: 1000, y: 0 }, 300).bow);
    const promoArc = Math.abs(
      planGlide({ x: 0, y: 0 }, { x: 1000, y: 0 }, 300, undefined, { style: "promo" }).bow,
    );
    assert.isAbove(promoArc, defaultArc);

    const displays = [
      { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
      { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 } },
    ];
    assert.strictEqual(nearestDisplay(displays, { x: 500, y: 300 })?.id, 1);
    assert.strictEqual(nearestDisplay(displays, { x: 2000, y: 500 })?.id, 2);
    assert.strictEqual(nearestDisplay(displays, { x: -200, y: 400 })?.id, 1);
    assert.strictEqual(nearestDisplay(displays, { x: 4000, y: 400 })?.id, 2);
    assert.isUndefined(nearestDisplay([], { x: 0, y: 0 }));
  });

  it("renders promo style cleanly without pills, chips, or bounding box highlights", () => {
    const overlay = mountOverlayScript();
    // Promo click hides .tags and default arrow, shows promo arrow, plays clean ripple without .pill/.hl.
    overlay.glide(
      "agent-promo",
      100,
      100,
      100,
      100,
      0,
      0,
      0,
      0,
      0,
      "click",
      "Click",
      [80, 80, 40, 40],
      "Claude",
      0,
      1,
    );
    assert.strictEqual(overlay.el(".tags").style.display, "none");
    assert.strictEqual(overlay.el("[data-agent-cursor-arrow]").style.display, "none");
    assert.strictEqual(overlay.el("[data-promo-cursor-arrow]").style.display, "");
    assert.lengthOf(overlay.el(".pill").animations, 0);
    assert.lengthOf(overlay.el(".hl").animations, 0);
    assert.lengthOf(overlay.el("[data-promo-cursor-arrow]").animations, 1);
    assert.lengthOf(overlay.ring1.animations, 1);

    // Promo "type" and "look" also omit pills and purple bounding box highlights.
    overlay.glide(
      "agent-promo",
      100,
      100,
      100,
      100,
      0,
      0,
      0,
      0,
      0,
      "type",
      "Typing",
      [80, 80, 120, 28],
      "Claude",
      0,
      1,
    );
    assert.lengthOf(overlay.el(".pill").animations, 0);
    assert.lengthOf(overlay.el(".hl").animations, 0);

    // Switching back to default style restores .tags, default arrow, and highlights.
    overlay.glide(
      "agent-promo",
      100,
      100,
      100,
      100,
      0,
      0,
      0,
      0,
      0,
      "type",
      "Typing",
      [80, 80, 120, 28],
      "Claude",
      0,
      0,
    );
    assert.strictEqual(overlay.el(".tags").style.display, "");
    assert.strictEqual(overlay.el("[data-agent-cursor-arrow]").style.display, "");
    assert.strictEqual(overlay.el("[data-promo-cursor-arrow]").style.display, "none");
    assert.lengthOf(overlay.el(".pill").animations, 1);
    assert.lengthOf(overlay.el(".hl").animations, 1);
  });
});
