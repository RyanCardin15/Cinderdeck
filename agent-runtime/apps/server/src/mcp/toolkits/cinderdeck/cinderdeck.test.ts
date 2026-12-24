// oxlint-disable effecttsgo/node-builtin-import -- mock AF_UNIX socket server requires synchronous temp socket setup and cleanup
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as CinderdeckNativeBridge from "../../../cinderdeck/NativeBridge.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

const environmentId = EnvironmentId.make("environment-cinderdeck-test");
const threadId = ThreadId.make("thread-cinderdeck-test");
const VALID_JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
const VALID_JPEG_BASE64 = Buffer.from(VALID_JPEG_BYTES).toString("base64");
const VALID_PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
  "base64",
);
const isInvalidParams = Schema.is(McpSchema.InvalidParams);

const threadInvocation: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider-session-cinderdeck-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-cinderdeck-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview", "device", "orchestration", "computer"]),
  issuedAt: 1,
};

const outsideClientInvocation: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "outside-client-cinderdeck-test",
  thread: undefined,
  client: {
    sessionId: "client-session-1",
    label: "CLI",
    access: "full-access",
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-cinderdeck-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-cinderdeck-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

interface RecordedRpcCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

async function startMockCinderdeckServer(token: string) {
  const socketPath = NodePath.join(
    NodeOS.tmpdir(),
    `cd-mcp-${NodeCrypto.randomBytes(6).toString("hex")}.sock`,
  );
  const calls: Array<RecordedRpcCall> = [];
  const sockets = new Set<NodeNet.Socket>();

  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          const req = JSON.parse(line) as {
            id: string;
            token: string;
            method: string;
            params: Record<string, unknown>;
          };
          if (req.token !== token) {
            socket.write(
              `${JSON.stringify({ id: req.id, ok: false, error: { code: "unauthorized", message: "bad token" } })}\n`,
            );
            continue;
          }
          calls.push({ method: req.method, params: req.params });
          let result: unknown = { ok: true };
          switch (req.method) {
            case "status":
              result = {
                state: "idle",
                isRecording: false,
                hasScreenRecordingPermission: true,
              };
              break;
            case "windows.list":
              result = {
                windows: [
                  {
                    windowId: 42,
                    ownerName: "Safari",
                    title: "Cinderdeck Docs",
                    frame: { x: 0, y: 0, width: 1280, height: 800 },
                  },
                ],
              };
              break;
            case "capture.screenshot":
              result = {
                path: req.params.outputPath ?? null,
                mimeType: req.params.format === "png" ? "image/png" : "image/jpeg",
                format: req.params.format ?? "jpeg",
                width: 1440,
                height: 900,
                scaleFactor: 2,
                byteCount: 1234,
                imageBase64: req.params.format === "png" ? VALID_PNG_BASE64 : VALID_JPEG_BASE64,
              };
              break;
            case "recording.start":
              result = {
                sessionId: "rec-123",
                title: req.params.title ?? "Demo",
                isBrowser: Boolean(req.params.headlessUrl || req.params.cdpEndpoint),
              };
              break;
            case "recording.stop":
              result = {
                sessionId: "rec-123",
                status: "stopped",
                duration: 4.5,
                videoPath: "/tmp/rec-123.mov",
              };
              break;
            case "recording.cancel":
              result = { cancelled: true, sessionId: "rec-123" };
              break;
            case "recording.mark":
              result = { sessionId: "rec-123", label: req.params.label };
              break;
            case "recording.appendLogs":
              result = {
                sessionId: "rec-123",
                linesAdded: Array.isArray(req.params.lines) ? req.params.lines.length : 0,
              };
              break;
            case "recording.list":
              result = [{ id: "rec-123", title: "Demo", duration: 4.5 }];
              break;
            case "recording.contactSheet":
              result = {
                width: 1440,
                height: 900,
                columns: req.params.columns ?? 4,
                rows: req.params.rows ?? 3,
                videoDuration: 4.5,
                cells: [{ index: 0, row: 0, column: 0, timestamp: 0.5, label: "Start" }],
                imageBase64: VALID_JPEG_BASE64,
              };
              break;
            case "recording.frames":
              result = {
                videoDuration: 4.5,
                frames: [
                  { timestamp: 0.5, width: 960, height: 600, imageBase64: VALID_JPEG_BASE64 },
                  { timestamp: 2.0, width: 960, height: 600, imageBase64: VALID_JPEG_BASE64 },
                ],
              };
              break;
            case "promo.render":
              result = {
                outputPath: req.params.outputPath ?? "/tmp/promo.mp4",
                gifPath: req.params.gifOutputPath ?? null,
                contactSheetPath: req.params.contactSheetPath ?? "/tmp/promo-qa.jpg",
                durationSeconds: 4.2,
                width: 1920,
                height: 1080,
                fps: 60,
                codec: "h264",
                fileSizeBytes: 2_500_000,
                gifSizeBytes: null,
                zoomSegmentCount: 3,
                renderTimeMs: 420,
                contactSheetBase64: VALID_JPEG_BASE64,
              };
              break;
            default:
              result = { ok: true, method: req.method };
          }
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`);
        }
        idx = buffer.indexOf("\n");
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    try {
      NodeFS.unlinkSync(socketPath);
    } catch {
      // Ignore
    }
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    socketPath,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        sockets.clear();
        server.close(() => {
          try {
            NodeFS.unlinkSync(socketPath);
          } catch {
            // Ignore
          }
          resolve();
        });
      }),
  };
}

describe("MCP Cinderdeck native toolkit", () => {
  it.live(
    "registers all 5 tools under the 8 KB deferred-proxy schema budget and executes them end-to-end",
    () =>
      Effect.gen(function* () {
        const token = "cinderdeck-mcp-token";
        const mockServer = yield* Effect.acquireRelease(
          Effect.promise(() => startMockCinderdeckServer(token)),
          (srv) => Effect.promise(() => srv.close()),
        );

        const bridgeLayer = CinderdeckNativeBridge.layerWithConfig({
          socketPath: mockServer.socketPath,
          token,
        });

        const testLayer = McpHttpServer.layerCinderdeckToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(bridgeLayer),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        );

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const bridge = yield* CinderdeckNativeBridge.CinderdeckNativeBridge;

          const names = server.tools.map(({ tool }) => tool.name).toSorted();
          expect(names).toEqual([
            "cinderdeck_capture",
            "cinderdeck_promo_render",
            "cinderdeck_record_control",
            "cinderdeck_record_inspect",
            "cinderdeck_record_start",
          ]);

          // Every advertised tool schema must define non-empty object properties.
          for (const { tool } of server.tools) {
            const schema = tool.inputSchema as { properties?: Record<string, unknown> };
            expect(Object.keys(schema.properties ?? {}).length).toBeGreaterThan(0);
          }

          // Verify ALL 5 tools + full schemas fit comfortably under MAX_PROXY_SCHEMA_BYTES (8000 B)!
          const exposure = McpToolExposure.make(
            () =>
              server.tools.map(({ tool }) => ({
                name: tool.name,
                description: tool.description ?? "",
                inputSchema: tool.inputSchema,
              })),
            () => Effect.void,
          );
          const { tools: searchResults } = yield* exposure.search("session-1", "cinderdeck", {
            mode: "deferred-proxy",
          });
          expect(searchResults.length).toBe(5);
          for (const listed of searchResults) {
            expect(
              listed.inputSchema,
              `${listed.name} lost inputSchema in deferred-proxy`,
            ).toBeDefined();
          }
          const payloadBytes = Buffer.byteLength(JSON.stringify({ tools: searchResults }), "utf8");
          expect(payloadBytes).toBeLessThan(8_000);

          const call = (name: string, args: Record<string, unknown>) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpSchema.McpServerClient, client),
                Effect.provideService(McpInvocationContext.McpInvocationContext, threadInvocation),
              );

          const parsedText = <A>(res: McpSchema.CallToolResult): A => {
            const textBlock = res.content[0];
            expect(textBlock?.type).toBe("text");
            return JSON.parse(textBlock?.type === "text" ? textBlock.text : "{}") as A;
          };

          // 1. cinderdeck_capture: status, windows, screenshot (inline JPEG + stripped base64)
          const statusRes = yield* call("cinderdeck_capture", { mode: "status" });
          expect(statusRes.isError).toBe(false);
          expect(statusRes.content.filter((b) => b.type === "image")).toHaveLength(0);
          expect(parsedText<{ state: string }>(statusRes).state).toBe("idle");

          const winRes = yield* call("cinderdeck_capture", { mode: "windows", query: "Safari" });
          expect(winRes.isError).toBe(false);
          expect(
            parsedText<{ windows: Array<{ windowId: number }> }>(winRes).windows[0]?.windowId,
          ).toBe(42);
          expect(mockServer.calls.at(-1)).toEqual({
            method: "windows.list",
            params: { query: "Safari" },
          });

          const shotRes = yield* call("cinderdeck_capture", { target: "active_window" });
          expect(shotRes.isError).toBe(false);
          const shotMeta = parsedText<Record<string, unknown>>(shotRes);
          expect(shotMeta.imageIncluded).toBe(true);
          expect(shotMeta.imageBase64).toBeUndefined();
          expect(shotMeta.width).toBe(1440);
          const shotImg = shotRes.content.find((b) => b.type === "image");
          expect(shotImg).toBeDefined();
          expect(shotImg?.type === "image" ? shotImg.mimeType : "").toBe("image/jpeg");
          expect(shotImg?.type === "image" ? Array.from(shotImg.data) : []).toEqual(
            Array.from(VALID_JPEG_BYTES),
          );
          expect(mockServer.calls.at(-1)).toEqual({
            method: "capture.screenshot",
            params: {
              target: "active_window",
              format: "jpeg",
              quality: 0.85,
              maxDimension: 1600,
              includeBase64: true,
            },
          });

          // 2. cinderdeck_record_start: promo preset + autoSyncComputerUse activates telemetry
          const startPromo = yield* call("cinderdeck_record_start", {
            preset: "promo",
            title: "Launch Demo",
            window: "Safari",
            fps: 30, // explicit override beats preset default 60
          });
          expect(startPromo.isError).toBe(false);
          expect(bridge.isRecordingTelemetryActive()).toBe(true);
          expect(mockServer.calls.at(-1)).toEqual({
            method: "recording.start",
            params: {
              title: "Launch Demo",
              window: "Safari",
              fps: 30,
              quality: "high",
              codec: "hevc",
              showControlsPanel: false,
              inputSourceMode: "synthetic",
              fastStart: false,
              waitForFirstFrame: true,
              deviceScaleFactor: 2,
              jpegQuality: 92,
            },
          });

          // 3. cinderdeck_record_control: mark, append_logs, pause, resume, stop (clears telemetry)
          const markRes = yield* call("cinderdeck_record_control", {
            action: "mark",
            label: "Opened settings",
            outcome: "pass",
          });
          expect(markRes.isError).toBe(false);
          expect(mockServer.calls.at(-1)).toEqual({
            method: "recording.mark",
            params: { label: "Opened settings", outcome: "pass" },
          });

          const missingLabelRes = yield* call("cinderdeck_record_control", { action: "mark" });
          expect(missingLabelRes.isError).toBe(true);

          const logsAppendRes = yield* call("cinderdeck_record_control", {
            action: "append_logs",
            source: "playwright",
            lines: ["step 1 ok", "step 2 ok"],
          });
          expect(logsAppendRes.isError).toBe(false);

          const pauseRes = yield* call("cinderdeck_record_control", { action: "pause" });
          expect(pauseRes.isError).toBe(false);
          const resumeRes = yield* call("cinderdeck_record_control", { action: "resume" });
          expect(resumeRes.isError).toBe(false);

          const stopRes = yield* call("cinderdeck_record_control", { action: "stop" });
          expect(stopRes.isError).toBe(false);
          expect(bridge.isRecordingTelemetryActive()).toBe(false);

          // Start with autoSyncComputerUse: false -> telemetry stays off; cancel clears cleanly.
          const startRepro = yield* call("cinderdeck_record_start", {
            preset: "repro",
            autoSyncComputerUse: false,
          });
          expect(startRepro.isError).toBe(false);
          expect(bridge.isRecordingTelemetryActive()).toBe(false);
          expect(mockServer.calls.at(-1)?.params).toMatchObject({
            fps: 30,
            quality: "medium",
            codec: "h264",
            showControlsPanel: false,
            waitForFirstFrame: true,
          });

          const cancelRes = yield* call("cinderdeck_record_control", { action: "cancel" });
          expect(cancelRes.isError).toBe(false);
          expect(bridge.isRecordingTelemetryActive()).toBe(false);

          // list wraps raw array into object structuredContent
          const listRes = yield* call("cinderdeck_record_control", { action: "list", limit: 5 });
          expect(listRes.isError).toBe(false);
          expect(parsedText<{ recordings: Array<{ id: string }> }>(listRes).recordings[0]?.id).toBe(
            "rec-123",
          );

          // 4. cinderdeck_record_inspect: contact_sheet & frames return inline images
          const sheetRes = yield* call("cinderdeck_record_inspect", { id: "rec-123" });
          expect(sheetRes.isError).toBe(false);
          const sheetMeta = parsedText<Record<string, unknown>>(sheetRes);
          expect(sheetMeta.imageIncluded).toBe(true);
          expect(sheetMeta.imageBase64).toBeUndefined();
          expect(sheetRes.content.filter((b) => b.type === "image")).toHaveLength(1);
          expect(mockServer.calls.at(-1)).toEqual({
            method: "recording.contactSheet",
            params: { id: "rec-123", columns: 4, rows: 3, width: 1440 },
          });

          const framesRes = yield* call("cinderdeck_record_inspect", {
            mode: "frames",
            id: "rec-123",
            timestamps: [0.5, 2.0],
            maxWidth: 960,
          });
          expect(framesRes.isError).toBe(false);
          const framesMeta = parsedText<{
            imagesIncluded: number;
            frames: Array<Record<string, unknown>>;
          }>(framesRes);
          expect(framesMeta.imagesIncluded).toBe(2);
          expect(framesMeta.frames[0]?.imageBase64).toBeUndefined();
          expect(framesMeta.frames[0]?.imageIncluded).toBe(true);
          expect(framesRes.content.filter((b) => b.type === "image")).toHaveLength(2);

          // 5. cinderdeck_promo_render: studio preset deep-merges overrides + returns QA contact sheet
          const promoRes = yield* call("cinderdeck_promo_render", {
            preset: "studio",
            canvas: { padding: 32 },
          });
          expect(promoRes.isError).toBe(false);
          const promoMeta = parsedText<Record<string, unknown>>(promoRes);
          expect(promoMeta.outputPath).toBe("/tmp/promo.mp4");
          expect(promoMeta.contactSheetIncluded).toBe(true);
          expect(promoMeta.contactSheetBase64).toBeUndefined();
          expect(promoRes.content.filter((b) => b.type === "image")).toHaveLength(1);
          expect(mockServer.calls.at(-1)).toEqual({
            method: "promo.render",
            params: {
              recordingId: "latest",
              includeContactSheet: true,
              codec: "h264",
              quality: "high",
              fps: 60,
              fastStart: true,
              canvas: {
                aspectRatio: "16:9",
                background: { kind: "gradient", preset: "tahoe-dark", angle: 135 },
                padding: 32,
                cornerRadius: 16,
                shadowIntensity: 0.65,
                frameBorderOpacity: 0.14,
              },
              autoZoom: { enabled: true, zoomLevel: 1.75, followPointer: true },
              overlays: { clickRipples: true, keystrokeHud: true, smoothCursor: true },
            },
          });

          // 6. Outside (non-thread) callers cannot invoke thread-bound Cinderdeck tools
          const deniedErr = yield* server
            .callTool({ name: "cinderdeck_capture", arguments: {} })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                outsideClientInvocation,
              ),
              Effect.flip,
            );
          expect(isInvalidParams(deniedErr)).toBe(true);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("surfaces clean unavailable error result when Cinderdeck host is disconnected", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const res = yield* server
        .callTool({ name: "cinderdeck_capture", arguments: { mode: "status" } })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, threadInvocation),
        );
      expect(res.isError).toBe(true);
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      expect(text).toContain("Cinderdeck.app");
    }).pipe(
      Effect.provide(
        McpHttpServer.layerCinderdeckToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(CinderdeckNativeBridge.layerUnavailable),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        ),
      ),
    ),
  );
});
