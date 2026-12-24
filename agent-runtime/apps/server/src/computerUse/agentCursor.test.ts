import { assert, describe, it } from "@effect/vitest";
import { computerCursorGlideMs } from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as AgentCursor from "./agentCursor.ts";

const element = (
  role: string,
  bounds: { x: number; y: number; width: number; height: number } | null,
) => ({
  ref: 1,
  role,
  name: null,
  value: null,
  enabled: true,
  editable: false,
  actions: [],
  bounds,
  description: null,
  states: [],
  depth: 0,
  path: [0],
  stableId: null,
});

describe("agent cursor signals", () => {
  it("looks at the window's title area, and not at all without a window frame", () => {
    const target = AgentCursor.lookTarget({
      elements: [
        element("button", { x: 5, y: 5, width: 10, height: 10 }),
        element("window", { x: 2872, y: 354, width: 230, height: 408 }),
      ],
    });
    assert.deepEqual(target?.point, { x: 2987, y: 368 });
    assert.isUndefined(
      AgentCursor.lookTarget({
        elements: [element("window", { x: 0, y: 0, width: 0, height: 0 })],
      }),
    );
  });

  it("names agents from provider instance ids when no display name is known", () => {
    assert.strictEqual(AgentCursor.fallbackAgentName("claudeAgent"), "Claude");
    assert.strictEqual(AgentCursor.fallbackAgentName("codex-work"), "Codex");
    assert.strictEqual(AgentCursor.fallbackAgentName("my-runner"), "my-runner");
    assert.strictEqual(AgentCursor.fallbackAgentName(""), "Agent");
  });

  it("maps actions to the cue the user sees", () => {
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "menu", path: ["File", "New"] }, "window"),
      "menu",
    );
    assert.strictEqual(AgentCursor.cursorCue({ kind: "press" }, "combo_box"), "menu");
    assert.strictEqual(AgentCursor.cursorCue({ kind: "press" }, "button"), "click");
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "scroll", dx: 0, dy: -300 }, "group"),
      "scrollUp",
    );
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "perform", action: "scroll_left_by_page" }, "group"),
      "scrollLeft",
    );
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "click", button: "left", count: 2 }, "table_cell"),
      "doubleClick",
    );
  });

  it("computes snappy Fitts's law glide durations across distances and all 5 cursor modes", () => {
    assert.strictEqual(computerCursorGlideMs(0), 70);
    assert.strictEqual(computerCursorGlideMs(20), 95);
    assert.isAtLeast(computerCursorGlideMs(400), 195);
    assert.isAtMost(computerCursorGlideMs(400), 210);
    assert.strictEqual(computerCursorGlideMs(5000), 240);

    // instant and hidden always resolve to 0ms.
    assert.strictEqual(computerCursorGlideMs(0, "instant"), 0);
    assert.strictEqual(computerCursorGlideMs(5000, "instant"), 0);
    assert.strictEqual(computerCursorGlideMs(5000, "hidden"), 0);

    // fast: 35..110 ms.
    assert.strictEqual(computerCursorGlideMs(0, "fast"), 35);
    assert.isAtLeast(computerCursorGlideMs(400, "fast"), 85);
    assert.isAtMost(computerCursorGlideMs(400, "fast"), 110);
    assert.strictEqual(computerCursorGlideMs(5000, "fast"), 110);

    // cinematic: 180..420 ms.
    assert.strictEqual(computerCursorGlideMs(0, "cinematic"), 180);
    assert.isAtLeast(computerCursorGlideMs(400, "cinematic"), 340);
    assert.isAtMost(computerCursorGlideMs(400, "cinematic"), 420);
    assert.strictEqual(computerCursorGlideMs(5000, "cinematic"), 420);
  });

  it.effect("applies instant, hidden, fast, and cinematic promo cursor modes cleanly", () =>
    Effect.gen(function* () {
      const sent: Array<{
        readonly durationMs?: number | undefined;
        readonly style?: string | undefined;
      }> = [];
      const attached = yield* AgentCursor.make.pipe(
        Effect.provide(
          DesktopTelemetryReceiver.layerTest({
            showComputerCursor: (cursor) =>
              Effect.sync(() => {
                sent.push({ durationMs: cursor.durationMs, style: cursor.style });
                return true;
              }),
          }),
        ),
      );
      const click = { kind: "click", button: "left", count: 1 } as const;

      // hidden mode does not emit overlay IPC and does not sleep.
      const hiddenRes = yield* attached.point(
        "env:t:codex:s",
        click,
        { x: 500, y: 500 },
        { mode: "hidden" },
      );
      assert.isUndefined(hiddenRes);
      assert.lengthOf(sent, 0);

      // instant mode emits durationMs = 0 with zero sleep.
      const instantRes = yield* attached.point(
        "env:t:codex:s",
        click,
        { x: 500, y: 500 },
        { mode: "instant" },
      );
      assert.strictEqual(instantRes?.waited, false);
      assert.strictEqual(instantRes?.durationMs, 0);
      assert.strictEqual(sent.at(-1)?.durationMs, 0);
      assert.isUndefined(sent.at(-1)?.style);

      // fast mode glides within 35..110 ms.
      const fastDone = yield* Deferred.make<void>();
      yield* attached
        .point("env:t:codex:s", click, { x: 1500, y: 500 }, { mode: "fast" })
        .pipe(Effect.andThen(Deferred.succeed(fastDone, undefined)), Effect.forkChild);
      yield* TestClock.adjust("1 millis");
      const fastMs = sent.at(-1)?.durationMs ?? 0;
      assert.isAtLeast(fastMs, 35);
      assert.isAtMost(fastMs, 110);
      assert.isUndefined(sent.at(-1)?.style);
      yield* TestClock.adjust(`${fastMs - 1} millis`);
      yield* Deferred.await(fastDone);

      // cinematic mode glides within 180..420 ms with promo style.
      const cineDone = yield* Deferred.make<void>();
      yield* attached
        .point("env:t:codex:s", click, { x: 2500, y: 500 }, { mode: "cinematic" })
        .pipe(Effect.andThen(Deferred.succeed(cineDone, undefined)), Effect.forkChild);
      yield* TestClock.adjust("1 millis");
      const cineMs = sent.at(-1)?.durationMs ?? 0;
      assert.isAtLeast(cineMs, 180);
      assert.isAtMost(cineMs, 420);
      assert.strictEqual(sent.at(-1)?.style, "promo");
      yield* TestClock.adjust(`${cineMs - 1} millis`);
      yield* Deferred.await(cineDone);
    }),
  );

  it.effect(
    "waits exactly durationMs with no post-arrival dead sleep, and not at all without a desktop app",
    () =>
      Effect.gen(function* () {
        const sent: Array<{ readonly durationMs?: number | undefined }> = [];
        const attached = yield* AgentCursor.make.pipe(
          Effect.provide(
            DesktopTelemetryReceiver.layerTest({
              showComputerCursor: (cursor) =>
                Effect.sync(() => {
                  sent.push(cursor);
                  return true;
                }),
            }),
          ),
        );
        const click = { kind: "click", button: "left", count: 1 } as const;
        const landed = yield* Deferred.make<void>();
        yield* attached
          .point("env:t:codex:s", click, { x: 2000, y: 0 })
          .pipe(Effect.andThen(Deferred.succeed(landed, undefined)), Effect.forkChild);
        yield* TestClock.adjust("1 millis");
        const glide = sent.at(-1)?.durationMs ?? 0;
        assert.isAtLeast(glide, 70);
        assert.isAtMost(glide, 240);
        assert.isFalse(yield* Deferred.isDone(landed));
        yield* TestClock.adjust(`${glide - 2} millis`);
        assert.isFalse(yield* Deferred.isDone(landed));
        // Lands on the exact millisecond with zero +60ms dead sleep.
        yield* TestClock.adjust("1 millis");
        yield* Deferred.await(landed);

        // Cross-monitor jump hits the 240ms cap and lands without extra delay.
        const crossMonitor = yield* Deferred.make<void>();
        yield* attached
          .point("env:t:codex:s", click, { x: 7000, y: 0 })
          .pipe(Effect.andThen(Deferred.succeed(crossMonitor, undefined)), Effect.forkChild);
        yield* TestClock.adjust("239 millis");
        assert.strictEqual(sent.at(-1)?.durationMs, 240);
        assert.isFalse(yield* Deferred.isDone(crossMonitor));
        yield* TestClock.adjust("1 millis");
        yield* Deferred.await(crossMonitor);

        // Without the desktop app nothing is shown, so nothing waits.
        const headless = yield* AgentCursor.make.pipe(
          Effect.provide(DesktopTelemetryReceiver.layerTest()),
        );
        yield* headless.point("env:t:codex:s", click, { x: 500, y: 500 });
      }),
  );

  it.effect("returns immediately with { wait: false } while still emitting the cursor move", () =>
    Effect.gen(function* () {
      const sent: Array<{
        readonly x: number;
        readonly y: number;
        readonly durationMs?: number | undefined;
      }> = [];
      const attached = yield* AgentCursor.make.pipe(
        Effect.provide(
          DesktopTelemetryReceiver.layerTest({
            showComputerCursor: (cursor) =>
              Effect.sync(() => {
                sent.push(cursor);
                return true;
              }),
          }),
        ),
      );
      const move = { kind: "move" } as const;
      yield* attached.point("env:t:codex:s", move, { x: 1200, y: 600 }, { wait: false });
      assert.lengthOf(sent, 1);
      assert.strictEqual(sent[0]?.x, 1200);
      assert.strictEqual(sent[0]?.y, 600);
      assert.isAtLeast(sent[0]?.durationMs ?? 0, 70);
      assert.isAtMost(sent[0]?.durationMs ?? 0, 240);
    }),
  );

  it.effect(
    "plays zero-delay cues when already at the target within PRESENT_MS, and glides again after idle",
    () =>
      Effect.gen(function* () {
        const sent: Array<{
          readonly cue?: string | undefined;
          readonly durationMs?: number | undefined;
        }> = [];
        const attached = yield* AgentCursor.make.pipe(
          Effect.provide(
            DesktopTelemetryReceiver.layerTest({
              showComputerCursor: (cursor) =>
                Effect.sync(() => {
                  sent.push(cursor);
                  return true;
                }),
            }),
          ),
        );
        const click = { kind: "click", button: "left", count: 1 } as const;
        const type = { kind: "type", text: "hi", replace: false } as const;

        // First move puts the cursor in flight toward (400, 300) without waiting.
        yield* attached.point("env:t:codex:s", click, { x: 400, y: 300 }, { wait: false });
        const firstGlide = sent.at(-1)?.durationMs ?? 0;
        assert.isAbove(firstGlide, 0);

        // Before the glide lands, targeting the same point does not snap with durationMs = 0.
        yield* attached.point("env:t:codex:s", type, { x: 401, y: 300.5 }, { wait: false });
        const midFlightGlide = sent.at(-1)?.durationMs ?? 0;
        assert.isAbove(midFlightGlide, 0);

        // Once the cursor has arrived, a repeat action within < 2px uses durationMs = 0 and does not sleep.
        yield* TestClock.adjust(`${midFlightGlide} millis`);
        yield* attached.point("env:t:codex:s", type, { x: 401, y: 300.5 });
        assert.strictEqual(sent.at(-1)?.cue, "type");
        assert.strictEqual(sent.at(-1)?.durationMs, 0);

        // Once PRESENT_MS (8s) elapses, the cursor has faded and glides normally again.
        yield* TestClock.adjust("8001 millis");
        const fadedMove = yield* Deferred.make<void>();
        yield* attached
          .point("env:t:codex:s", click, { x: 401, y: 300.5 })
          .pipe(Effect.andThen(Deferred.succeed(fadedMove, undefined)), Effect.forkChild);
        yield* TestClock.adjust("69 millis");
        assert.strictEqual(sent.at(-1)?.durationMs, 70);
        assert.isFalse(yield* Deferred.isDone(fadedMove));
        yield* TestClock.adjust("1 millis");
        yield* Deferred.await(fadedMove);
      }),
  );
});
