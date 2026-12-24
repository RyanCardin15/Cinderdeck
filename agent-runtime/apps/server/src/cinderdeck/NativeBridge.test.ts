// oxlint-disable effecttsgo/node-builtin-import -- mock AF_UNIX socket server requires synchronous temp socket setup and cleanup
// oxlint-disable effecttsgo/global-timers -- mock UDS socket server simulates delayed and chunked frames outside Effect
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as PlatformNodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { CinderdeckNativeError } from "@t3tools/contracts/cinderdeckNative";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ComputerUse from "../computerUse/ComputerUse.ts";
import * as ComputerDriver from "../computerUse/Driver.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NativeBridge from "./NativeBridge.ts";

interface ReceivedFrame {
  readonly id: string;
  readonly token: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface MockNativeServer {
  readonly socketPath: string;
  readonly connections: () => number;
  readonly received: Array<ReceivedFrame>;
  readonly destroyClients: () => void;
  readonly close: () => Promise<void>;
  readonly restart: () => Promise<void>;
}

async function startMockNativeServer(
  handler: (frame: ReceivedFrame, socket: NodeNet.Socket) => void | Promise<void>,
): Promise<MockNativeServer> {
  const socketPath = NodePath.join(
    NodeOS.tmpdir(),
    `cd-nb-${NodeCrypto.randomBytes(6).toString("hex")}.sock`,
  );
  const received: Array<ReceivedFrame> = [];
  const sockets = new Set<NodeNet.Socket>();
  let connectionCount = 0;

  const createServer = () =>
    NodeNet.createServer((socket) => {
      connectionCount += 1;
      sockets.add(socket);
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.length > 0) {
            const frame = JSON.parse(line) as ReceivedFrame;
            received.push(frame);
            void handler(frame, socket);
          }
          idx = buffer.indexOf("\n");
        }
      });
      socket.on("close", () => {
        sockets.delete(socket);
      });
    });

  let server = createServer();
  const listen = () =>
    new Promise<void>((resolve, reject) => {
      try {
        NodeFS.unlinkSync(socketPath);
      } catch {
        // Ignore ENOENT
      }
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });

  await listen();

  const closeServer = () =>
    new Promise<void>((resolve) => {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      server.close(() => resolve());
    });

  return {
    socketPath,
    connections: () => connectionCount,
    received,
    destroyClients: () => {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
    },
    close: async () => {
      await closeServer();
      try {
        NodeFS.unlinkSync(socketPath);
      } catch {
        // Ignore ENOENT
      }
    },
    restart: async () => {
      await closeServer();
      server = createServer();
      await listen();
    },
  };
}

function writeJsonLine(socket: NodeNet.Socket, payload: unknown): void {
  if (!socket.destroyed) {
    socket.write(`${JSON.stringify(payload)}\n`, "utf8");
  }
}

describe("CinderdeckNativeBridge", () => {
  it("formats macOS key chords cleanly", () => {
    expect(NativeBridge.formatShortcut(["meta", "shift"], "p")).toBe("⇧⌘P");
    expect(NativeBridge.formatShortcut(["ctrl", "alt", "cmd"], "return")).toBe("⌃⌥⌘↩");
    expect(NativeBridge.formatShortcut([], "escape")).toBe("⎋");
    expect(NativeBridge.formatShortcut(["option"], "ArrowRight")).toBe("⌥→");
  });

  it.effect("returns clean unavailable error when socket path is unset", () =>
    Effect.gen(function* () {
      const bridge = yield* NativeBridge.CinderdeckNativeBridge;
      expect(yield* bridge.isAvailable).toBe(false);
      const error = yield* bridge.call<Record<string, unknown>>("status").pipe(Effect.flip);
      expect(error).toBeInstanceOf(CinderdeckNativeError);
      expect(error.code).toBe("unavailable");
      expect(error.message).toContain("Cinderdeck.app");
    }).pipe(Effect.provide(NativeBridge.layerUnavailable)),
  );

  it.live(
    "validates bearer token, pipelines concurrent calls on one persistent socket, and handles large UTF-8 frames",
    () =>
      Effect.gen(function* () {
        const expectedToken = "secret-token-42";
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockNativeServer((frame, socket) => {
              if (frame.token !== expectedToken) {
                writeJsonLine(socket, {
                  id: frame.id,
                  ok: false,
                  error: { code: "unauthorized", message: "Invalid native bridge token" },
                });
                return;
              }
              if (frame.method === "ping") {
                writeJsonLine(socket, { id: frame.id, ok: true, result: { pong: true } });
                return;
              }
              if (frame.method === "echo.delayed") {
                const delayMs = Number(frame.params.delayMs ?? 0);
                setTimeout(() => {
                  writeJsonLine(socket, {
                    id: frame.id,
                    ok: true,
                    result: { seq: frame.params.seq, label: frame.params.label },
                  });
                }, delayMs);
                return;
              }
              if (frame.method === "echo.large") {
                const blob = "⌘".repeat(80_000);
                const raw = Buffer.from(
                  `${JSON.stringify({ id: frame.id, ok: true, result: { blob } })}\n`,
                  "utf8",
                );
                // Split intentionally mid-UTF-8 byte sequence across chunks.
                socket.write(raw.subarray(0, 35));
                setTimeout(() => {
                  socket.write(raw.subarray(35, 1024));
                  socket.write(raw.subarray(1024));
                }, 5);
                return;
              }
              writeJsonLine(socket, { id: frame.id, ok: true, result: frame.params });
            }),
          ),
          (srv) => Effect.promise(() => srv.close()),
        );

        // 1. Unauthorized token check
        const badAuthError = yield* Effect.gen(function* () {
          const bridge = yield* NativeBridge.CinderdeckNativeBridge;
          return yield* bridge.call<Record<string, unknown>>("ping").pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            NativeBridge.layerWithConfig({ socketPath: server.socketPath, token: "wrong-token" }),
          ),
        );
        expect(badAuthError.code).toBe("unauthorized");

        // 2. Persistent socket pipelining + large multi-chunk UTF-8 frame
        const connectionsBefore = server.connections();
        yield* Effect.gen(function* () {
          const bridge = yield* NativeBridge.CinderdeckNativeBridge;
          expect(yield* bridge.isAvailable).toBe(true);

          const results = yield* Effect.all(
            [
              bridge.call<{ seq: number; label: string }>("echo.delayed", {
                seq: 1,
                delayMs: 30,
                label: "first",
              }),
              bridge.call<{ seq: number; label: string }>("echo.delayed", {
                seq: 2,
                delayMs: 5,
                label: "second",
              }),
              bridge.call<{ seq: number; label: string }>("echo.delayed", {
                seq: 3,
                delayMs: 15,
                label: "third",
              }),
            ],
            { concurrency: "unbounded" },
          );

          expect(results[0]).toEqual({ seq: 1, label: "first" });
          expect(results[1]).toEqual({ seq: 2, label: "second" });
          expect(results[2]).toEqual({ seq: 3, label: "third" });

          // Large multi-chunk UTF-8 frame over the exact same persistent socket.
          const large = yield* bridge.call<{ blob: string }>("echo.large", {});
          expect(large.blob.length).toBe(80_000);
          expect(large.blob.startsWith("⌘⌘⌘")).toBe(true);
        }).pipe(
          Effect.provide(
            NativeBridge.layerWithConfig({ socketPath: server.socketPath, token: expectedToken }),
          ),
        );

        // All calls within the second scope reused exactly ONE socket connection.
        expect(server.connections() - connectionsBefore).toBe(1);
      }),
  );

  it.live(
    "drains pending calls on disconnect, reconnects cleanly after server restart, and enforces timeouts",
    () =>
      Effect.gen(function* () {
        let dropNext = false;
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockNativeServer((frame, socket) => {
              if (frame.method === "hang") {
                // Deliberately never respond to exercise timeout.
                return;
              }
              if (frame.method === "crash" && dropNext) {
                dropNext = false;
                socket.destroy();
                return;
              }
              writeJsonLine(socket, { id: frame.id, ok: true, result: { method: frame.method } });
            }),
          ),
          (srv) => Effect.promise(() => srv.close()),
        );

        yield* Effect.gen(function* () {
          const bridge = yield* NativeBridge.CinderdeckNativeBridge;

          // Initial call establishes connection #1.
          expect(yield* bridge.call("status")).toEqual({ method: "status" });
          expect(server.connections()).toBe(1);

          // Timeout fails cleanly without breaking the persistent socket.
          const timeoutErr = yield* bridge
            .call<Record<string, unknown>>("hang", {}, { timeoutMs: 40 })
            .pipe(Effect.flip);
          expect(timeoutErr.code).toBe("timeout");
          expect(yield* bridge.call("status")).toEqual({ method: "status" });
          expect(server.connections()).toBe(1);

          // Simulated server crash drops socket -> fails pending call -> next call reconnects!
          dropNext = true;
          const disconnectErr = yield* bridge
            .call<Record<string, unknown>>("crash")
            .pipe(Effect.flip);
          expect(disconnectErr.code).toBe("unavailable");

          yield* Effect.promise(() => server.restart());
          expect(yield* bridge.call("status")).toEqual({ method: "status" });
          expect(server.connections()).toBe(2);
        }).pipe(
          Effect.provide(
            NativeBridge.layerWithConfig({ socketPath: server.socketPath, token: "tok" }),
          ),
        );
      }),
  );

  it.live(
    "streams Computer Use telemetry events fire-and-forget when recording telemetry is active and wires into ComputerUse.layer",
    () =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockNativeServer((frame, socket) => {
              writeJsonLine(socket, { id: frame.id, ok: true, result: { accepted: true } });
            }),
          ),
          (srv) => Effect.promise(() => srv.close()),
        );

        const bridgeLayer = NativeBridge.layerWithConfig({
          socketPath: server.socketPath,
          token: "telemetry-token",
        });
        const sinkLayer = NativeBridge.layerComputerTelemetrySink.pipe(
          Layer.provideMerge(bridgeLayer),
        );

        // Mirror McpHttpServer.ts wrapping ComputerUse.layer with ComputerDriver.layer
        // to confirm ambient ComputerActionTelemetrySink propagates into ComputerUse.layer!
        const stubDriver = Layer.succeed(
          ComputerDriver.Driver,
          ComputerDriver.Driver.of({
            withSession: (effect) => effect,
            execute: (request) => {
              if (request.kind === "snapshot") {
                return Effect.succeed({
                  ok: true as const,
                  snapshot: {
                    app: request.app,
                    pid: 101,
                    truncated: false,
                    offscreen: 0,
                    frontmost: false,
                    window: {
                      title: "Demo",
                      bounds: { x: 100, y: 100, width: 800, height: 600 },
                    },
                    elements: [
                      {
                        ref: 1,
                        role: "button",
                        name: "Save",
                        value: null,
                        enabled: true,
                        editable: false,
                        actions: ["press"],
                        path: [0],
                        stableId: "save-btn",
                        bounds: { x: 140, y: 160, width: 80, height: 30 },
                        description: null,
                        states: [],
                        depth: 1,
                      },
                    ],
                  },
                });
              }
              return Effect.succeed({ ok: true as const, via: "accessibility" as const });
            },
          }),
        );

        const computerLayer = ComputerUse.layer.pipe(
          Layer.provide(stubDriver),
          Layer.provide(
            ServerSettings.layerTest({
              enableAgentComputerAccess: true,
              computerUseAllowAllApps: true,
            }),
          ),
          Layer.provide(DesktopTelemetryReceiver.layerTest()),
          Layer.provide(PlatformNodeCrypto.layer),
          Layer.provide(PlatformNodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const bridge = yield* NativeBridge.CinderdeckNativeBridge;
          const computer = yield* ComputerUse.ComputerUse;

          // While inactive, telemetry is a zero-cost no-op.
          bridge.notifyTelemetry({
            kind: "move",
            timestampMs: 1,
            app: "Demo",
            pid: 101,
            screenPoint: { x: 10, y: 20 },
            durationMs: 50,
          });
          expect(server.received.length).toBe(0);

          // Activate recording telemetry with autoMark enabled.
          bridge.setRecordingTelemetryActive(true, { autoMark: true });
          expect(bridge.isRecordingTelemetryActive()).toBe(true);

          // Emit every supported telemetry kind directly.
          bridge.notifyTelemetry({
            kind: "move",
            timestampMs: 2,
            app: "Demo",
            pid: 101,
            screenPoint: { x: 50, y: 60 },
            durationMs: 40,
          });
          bridge.notifyTelemetry({
            kind: "click",
            timestampMs: 3,
            app: "Demo",
            pid: 101,
            screenPoint: { x: 120, y: 130 },
            targetRect: { x: 100, y: 110, width: 40, height: 40 },
            button: "left",
            clickCount: 1,
            label: "Export",
          });
          bridge.notifyTelemetry({
            kind: "drag",
            timestampMs: 4,
            app: "Demo",
            pid: 101,
            from: { x: 10, y: 10 },
            to: { x: 200, y: 200 },
            durationMs: 120,
            label: "Slider",
          });
          bridge.notifyTelemetry({
            kind: "key",
            timestampMs: 5,
            app: "Demo",
            pid: 101,
            key: "k",
            modifiers: ["cmd", "shift"],
          });
          bridge.notifyTelemetry({
            kind: "type",
            timestampMs: 6,
            app: "Demo",
            pid: 101,
            text: "abcdefghijklmnopqrstuvwxyz",
          });
          bridge.notifyTelemetry({
            kind: "stage",
            timestampMs: 7,
            app: "Demo",
            pid: 101,
            windowBounds: { x: 20, y: 30, width: 1200, height: 800 },
            requested: { width: 1200, height: 800 },
          });

          // Also run a real ComputerUse action to verify the sink layer wiring end-to-end!
          const snap = yield* computer.snapshot("caller-1", { app: "Demo", includeImage: false });
          yield* computer.act("caller-1", {
            snapshotId: snap.snapshotId,
            steps: [{ action: "click", ref: 1 }],
            snapshot: "none",
            cursorMode: "instant",
          });

          // Flush UDS deliveries by performing a synchronized ping on the same socket.
          yield* bridge.call("ping");

          const events = server.received.filter((f) => f.method === "recording.injectEvent");
          const marks = server.received.filter((f) => f.method === "recording.mark");

          expect(events.map((e) => e.params)).toEqual(
            expect.arrayContaining([
              { kind: "pointer", screenPoint: { x: 50, y: 60 }, isInside: true },
              {
                kind: "click",
                screenPoint: { x: 120, y: 130 },
                button: "left",
                clickCount: 1,
                label: "Export",
                targetScreenRect: { x: 100, y: 110, width: 40, height: 40 },
              },
              { kind: "pointer", screenPoint: { x: 10, y: 10 }, isInside: true },
              {
                kind: "click",
                screenPoint: { x: 10, y: 10 },
                button: "left",
                clickCount: 1,
                label: "Slider",
              },
              { kind: "pointer", screenPoint: { x: 200, y: 200 }, isInside: true },
              { kind: "keystroke", display: "⇧⌘K", key: "k", modifiers: ["cmd", "shift"] },
              { kind: "keystroke", display: "abcdefghijklmnopqrstu…" },
              {
                kind: "focus",
                screenRect: { x: 20, y: 30, width: 1200, height: 800 },
                label: "Stage window",
              },
              // Emitted through ComputerUse.act via layerComputerTelemetrySink!
              expect.objectContaining({
                kind: "click",
                button: "left",
                clickCount: 1,
                label: "Save",
              }),
            ]),
          );

          expect(marks.map((m) => m.params)).toEqual(
            expect.arrayContaining([{ label: "Click Export" }, { label: "Click Save" }]),
          );

          bridge.setRecordingTelemetryActive(false);
          expect(bridge.isRecordingTelemetryActive()).toBe(false);
        }).pipe(Effect.provide(computerLayer.pipe(Layer.provideMerge(sinkLayer))));
      }),
  );
});
