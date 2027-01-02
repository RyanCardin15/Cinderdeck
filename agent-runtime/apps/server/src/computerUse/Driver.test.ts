// oxlint-disable effecttsgo/node-builtin-import -- Exercise the real isolated worker transport.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Driver from "./Driver.ts";
import { FailureReason, type WorkerRequest, type WorkerResponse } from "./protocol.ts";

const request = (app = "fixture"): WorkerRequest => ({
  kind: "snapshot",
  app,
  includeImage: false,
  options: { offset: 0, limit: 1, includeOffscreen: false },
});
const workerPid = (response: WorkerResponse) => (response.ok ? response.snapshot?.pid : undefined);

const logged = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-worker-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const path = NodePath.join(dir, "worker.cjs");
  yield* Effect.promise(() =>
    NodeFSP.writeFile(
      path,
      `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', line => {
      const request = JSON.parse(line);
      if (request.app === 'crash') process.exit(1);
      if (request.app === 'malformed') { process.stdout.write('private-native-error\\n'); return; }
      if (request.kind === 'pixels') {
        require('node:fs').appendFileSync(__dirname + '/captures', request.windowId + ' ');
        if (request.windowId === 666) process.exit(1);
        if (request.windowId === 5) { setTimeout(() => process.stdout.write('{"ok":true,"pixels":{}}\\n'), 300); return; }
        process.stdout.write(JSON.stringify({ ok: true, pixels: {
          image: { data: 'pixels of ' + request.windowId + ' by ' + process.pid, mimeType: 'image/png', width: 1, height: 1 },
        } }) + '\\n');
        return;
      }
      if (request.answer !== undefined) {
        const image = request.reply.pixels?.image;
        if (!image) { process.stdout.write(JSON.stringify(request.reply) + '\\n'); return; }
        process.stdout.write(JSON.stringify({ ok: true, snapshot: {
          app: 'painter', pid: process.pid, truncated: false, offscreen: 0, frontmost: false, elements: [],
          menus: [image.data],
          image: { ...image, window: { id: 7, bounds: { x: 0, y: 0, width: 1, height: 1 } } },
        } }) + '\\n');
        return;
      }
      if (request.app === 'painter') {
        require('node:fs').appendFileSync(__dirname + '/captures', 'ask' + request.options.offset + ' ');
        process.stdout.write(JSON.stringify({ ask: 1, pixels: { kind: 'pixels', windowId: request.options.offset } }) + '\\n');
        return;
      }
      if (request.app === 'trailing') { process.stdout.write('{"ok":true}\\nextra'); return; }
      if (request.app === 'chunked-utf8') {
        const frame = Buffer.from(JSON.stringify({
          ok: true,
          snapshot: {
            app: 'chunked-utf8',
            pid: process.pid,
            truncated: false,
            offscreen: 0,
            frontmost: false,
            elements: [{
              ref: 1,
              role: 'static_text',
              name: 'café 🚀 日本語',
              value: null,
              enabled: true,
              editable: false,
              actions: [],
              bounds: { x: 1, y: 2, width: 30, height: 20 },
              description: null,
              states: [],
              depth: 1,
              path: [0],
              stableId: null,
            }],
          },
        }) + '\\n', 'utf8');
        // Split right inside a multi-byte UTF-8 sequence and isolate the trailing newline.
        const emojiByte = frame.indexOf(0xf0);
        process.stdout.write(frame.subarray(0, emojiByte + 2));
        setTimeout(() => {
          process.stdout.write(frame.subarray(emojiByte + 2, frame.length - 1));
          setTimeout(() => process.stdout.write(frame.subarray(frame.length - 1)), 5);
        }, 5);
        return;
      }
      process.stdout.write(JSON.stringify({
        ok: true,
        snapshot: {
          app: request.app || 'fixture',
          pid: process.pid,
          truncated: false,
          offscreen: 0,
          frontmost: false,
          elements: [],
        },
      }) + '\\n');
    });
  `,
    ),
  );
  const layer = Driver.layer.pipe(
    Layer.provide(Layer.succeed(HostProcess.Arguments, [process.execPath, path])),
  );
  const captures = Effect.promise(() =>
    NodeFSP.readFile(NodePath.join(dir, "captures"), "utf8").catch(() => ""),
  );
  return { layer, captures };
});
const fixture = Effect.map(logged, ({ layer }) => layer);
const paint = (windowId: number): WorkerRequest => ({
  kind: "snapshot",
  app: "painter",
  includeImage: false,
  options: { offset: windowId, limit: 1, includeOffscreen: false },
});

it.live("uses one process for a batch and reaps it before returning", () =>
  Effect.gen(function* () {
    const layer = yield* fixture;
    yield* Effect.gen(function* () {
      const driver = yield* Driver.Driver;
      const responses = yield* driver.withSession(
        Effect.forEach([1, 2, 3], () => driver.execute(request())),
      );
      const pids = responses.map(workerPid);
      expect(new Set(pids).size).toBe(1);
      const firstPid = pids[0];
      if (firstPid === undefined) throw new Error("Missing worker pid");
      expect(() => process.kill(firstPid, 0)).toThrow();
      const next = yield* driver.execute(request());
      expect(workerPid(next)).not.toBe(firstPid);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live.each(["crash", "malformed"])("does not replay or restart after a %s", (app) =>
  Effect.gen(function* () {
    const layer = yield* fixture;
    yield* Effect.gen(function* () {
      const driver = yield* Driver.Driver;
      yield* driver.withSession(
        Effect.gen(function* () {
          expect((yield* driver.execute(request())).ok).toBe(true);
          const failed = yield* Effect.result(driver.execute(request(app)));
          const later = yield* Effect.result(driver.execute(request()));
          expect(Result.isFailure(failed)).toBe(true);
          expect(Result.isFailure(later)).toBe(true);
          expect(JSON.stringify(failed)).not.toContain("private-native-error");
        }),
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live("reaps a batch worker when its caller is interrupted", () =>
  Effect.gen(function* () {
    const layer = yield* fixture;
    yield* Effect.gen(function* () {
      const driver = yield* Driver.Driver;
      const ready = yield* Deferred.make<number>();
      const fiber = yield* driver
        .withSession(
          Effect.gen(function* () {
            const response = yield* driver.execute(request());
            const pid = workerPid(response);
            if (pid === undefined) throw new Error("Missing worker pid");
            yield* Deferred.succeed(ready, pid);
            return yield* Effect.never;
          }),
        )
        .pipe(Effect.forkChild);
      const pid = yield* Deferred.await(ready);
      yield* Fiber.interrupt(fiber);
      expect(() => process.kill(pid, 0)).toThrow();
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live("decodes multi-chunk UTF-8 frames split mid-codepoint and rejects trailing bytes", () =>
  Effect.gen(function* () {
    const layer = yield* fixture;
    yield* Effect.gen(function* () {
      const driver = yield* Driver.Driver;
      const response = yield* driver.execute(request("chunked-utf8"));
      expect(response.ok).toBe(true);
      if (response.ok) {
        expect(response.snapshot?.elements[0]?.name).toBe("café 🚀 日本語");
      }
      // Consecutive snapshots reuse the warm reader process.
      const second = yield* driver.execute(request("fixture"));
      expect(workerPid(second)).toBe(workerPid(response));
      // Trailing bytes after newline fail without leaking worker stdout.
      const trailing = yield* Effect.result(driver.execute(request("trailing")));
      expect(Result.isFailure(trailing)).toBe(true);
      expect(JSON.stringify(trailing)).not.toContain("extra");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live("captures for every worker in one process, and sends no image through the asking one", () =>
  Effect.gen(function* () {
    const layer = yield* fixture;
    yield* Effect.gen(function* () {
      const driver = yield* Driver.Driver;
      const responses = yield* Effect.forEach(
        [1, 2, 3],
        (id) => driver.withSession(driver.execute(paint(id))),
        { concurrency: "unbounded" },
      );
      const shots = responses.map((response) => {
        if (!response.ok || !response.snapshot?.image) throw new Error("No image");
        expect(response.snapshot.menus?.[0]).toMatch(/^held:/);
        return /pixels of (\d) by (\d+)/.exec(response.snapshot.image.data)!.slice(1);
      });
      expect(shots.map(([window]) => window)).toEqual(["1", "2", "3"]);
      expect(new Set(shots.map(([, pid]) => pid)).size).toBe(1);
      const camera = Number(shots[0]![1]);
      expect(responses.map(workerPid)).not.toContain(camera);
      // A camera that died is replaced for the next request.
      process.kill(camera, "SIGKILL");
      const next = yield* driver.execute(paint(4));
      const data = next.ok ? next.snapshot?.image?.data : undefined;
      expect(data).toMatch(/^pixels of 4 by /);
      expect(data).not.toContain(`by ${camera}`);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live("tries a capture that kills the camera twice, and never one whose caller is gone", () =>
  Effect.gen(function* () {
    const { layer, captures } = yield* logged;
    yield* Effect.gen(function* () {
      const driver = yield* Driver.Driver;
      // While window 5 is captured, the caller that wants window 6 gives up.
      const slow = yield* driver.withSession(driver.execute(paint(5))).pipe(Effect.forkChild);
      yield* captures.pipe(Effect.repeat({ until: (seen) => seen.includes(" 5 ") }));
      const gone = yield* driver.withSession(driver.execute(paint(6))).pipe(Effect.forkChild);
      yield* captures.pipe(Effect.repeat({ until: (seen) => seen.includes("ask6") }));
      yield* Fiber.interrupt(gone);
      yield* Fiber.join(slow);
      const failed = yield* driver.execute(paint(666));
      expect(failed).toMatchObject({ ok: false, detail: { stage: "capture" } });
      const taken = (yield* captures).split(" ").filter((entry) => /^\d+$/.test(entry));
      expect(taken).toEqual(["5", "666", "666"]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live("ends a capture whose caller gives up, so the next one does not wait for it", () =>
  Effect.gen(function* () {
    const { layer, captures } = yield* logged;
    yield* Effect.gen(function* () {
      const driver = yield* Driver.Driver;
      const pid = (response: WorkerResponse) =>
        response.ok && / by (\d+)/.exec(response.snapshot?.image?.data ?? "")?.[1];
      const before = pid(yield* driver.execute(paint(4)));
      const gone = yield* driver.withSession(driver.execute(paint(5))).pipe(Effect.forkChild);
      yield* captures.pipe(Effect.repeat({ until: (seen) => seen.includes(" 5 ") }));
      yield* Fiber.interrupt(gone);
      const after = pid(yield* driver.execute(paint(4)));
      expect(before).toBeTruthy();
      expect(after).toBeTruthy();
      expect(after).not.toBe(before);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it("validates worker responses strictly without leaking malformed input", () => {
  const validSnapshot = {
    ok: true,
    sentBack: true,
    via: "accessibility",
    permissions: { accessibility: true, screenRecording: false },
    windows: [
      {
        id: 9,
        app: "Calculator",
        title: "Calculator",
        bounds: { x: 10, y: 20, width: 100, height: 80 },
      },
    ],
    targetBounds: { x: 0, y: 0, width: 30, height: 30 },
    snapshot: {
      app: "Calculator",
      pid: 42,
      truncated: false,
      nextOffset: 10,
      offscreen: 2,
      menus: ["File", "Edit"],
      frontmost: true,
      elements: [
        {
          ref: 1,
          role: "button",
          name: "7",
          value: null,
          enabled: true,
          editable: false,
          actions: ["press"],
          bounds: { x: 0, y: 0, width: 30, height: 30 },
          description: null,
          states: ["focused"],
          depth: 1,
          context: ["Keypad"],
          path: [0, 1],
          stableId: "seven",
        },
      ],
      image: {
        data: "AAAA",
        mimeType: "image/png",
        width: 100,
        height: 80,
        window: { id: 9, bounds: { x: 10, y: 20, width: 100, height: 80 } },
      },
    },
  };
  expect(Driver.parseWorkerResponse(JSON.stringify(validSnapshot))).toEqual(validSnapshot);

  // Accepts image/jpeg captures and wait_for delivery.
  const validJpegSnapshot = {
    ...validSnapshot,
    via: "wait_for",
    snapshot: {
      ...validSnapshot.snapshot,
      image: { ...validSnapshot.snapshot.image, mimeType: "image/jpeg" },
    },
  };
  expect(Driver.parseWorkerResponse(JSON.stringify(validJpegSnapshot))).toEqual(validJpegSnapshot);

  const validError = {
    ok: false,
    sentBack: true,
    code: "menu_not_found",
    detail: { stage: "action", reason: "native_error", output: "missing" },
    available: ["New Window"],
  };
  expect(Driver.parseWorkerResponse(JSON.stringify(validError))).toEqual(validError);

  const secret = "SECRET-NATIVE-TEXT-DO-NOT-LEAK";
  const malformedPayloads = [
    secret,
    JSON.stringify({ ok: "yes", secret }),
    JSON.stringify({ ok: true, sentBack: false, secret }),
    JSON.stringify({ ok: true, via: "invalid_via", secret }),
    JSON.stringify({ ok: true, permissions: { accessibility: true }, secret }),
    JSON.stringify({ ok: false, code: "not_a_code", secret }),
    JSON.stringify({ ok: false, code: "failed", detail: { stage: "bad", reason: "unknown" } }),
    JSON.stringify({
      ok: false,
      code: "failed",
      detail: { stage: "action", reason: "unknown", output: "x".repeat(161) },
    }),
    JSON.stringify({ ok: false, code: "menu_not_found", available: [123] }),
    JSON.stringify({
      ok: true,
      snapshot: { ...validSnapshot.snapshot, pid: 1.5 },
    }),
    JSON.stringify({
      ok: true,
      snapshot: {
        ...validSnapshot.snapshot,
        image: { ...validSnapshot.snapshot.image, mimeType: "image/webp" },
      },
    }),
    JSON.stringify({
      ok: true,
      windows: [
        { id: "bad", app: "Calculator", title: null, bounds: { x: 0, y: 0, width: 1, height: 1 } },
      ],
    }),
    JSON.stringify({
      ok: true,
      targetBounds: { x: 0, y: 0, width: "bad", height: 10 },
    }),
    JSON.stringify({
      ok: true,
      snapshot: {
        ...validSnapshot.snapshot,
        elements: [{ ...validSnapshot.snapshot.elements[0], path: ["bad"] }],
      },
    }),
  ];
  for (const payload of malformedPayloads) {
    let caught: unknown;
    try {
      Driver.parseWorkerResponse(payload);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      _tag: "ComputerUseError",
      code: "failed",
      detail: { stage: "worker_response", reason: "unknown" },
    });
    expect(JSON.stringify(caught)).not.toContain(secret);
  }
});

it("passes on every failure reason the worker can give", () => {
  for (const reason of FailureReason.literals) {
    const response = { ok: false, code: "failed", detail: { stage: "action", reason } };
    expect(Driver.parseWorkerResponse(JSON.stringify(response))).toEqual(response);
  }
});
