import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as ExternalDebug from "../../../excel/ExternalDebug.ts";
import type { DebugPeer, DebugTransport } from "../../../excel/ExternalDebugCDP.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("environment-excel-test");
const threadId = ThreadId.make("thread-excel-test");
const VALID_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
const FIXED_NOW = 1_700_000_000_000;
const isInvalidParams = Schema.is(McpSchema.InvalidParams);

const threadInvocation: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider-session-excel-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-excel-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview", "device", "orchestration"]),
  issuedAt: 1,
};

const outsideClientInvocation: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "outside-client-excel-test",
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
  clientInfo: { name: "mcp-excel-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-excel-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

function makeExcelTestLayer() {
  const transport: DebugTransport = {
    open: async () => undefined,
    permissions: async () => ({
      screenRecording: true,
      accessibility: true,
      helperAvailable: true,
      helperError: null,
    }),
    discover: async () => [
      {
        id: "mac:42:99",
        title: "Budget.xlsx",
        url: "com.microsoft.Excel",
        bundleId: "com.microsoft.Excel",
        app: "Microsoft Excel",
        pid: 42,
        width: 1280,
        height: 800,
        type: "mac-window",
        socketURL: "",
      },
    ],
    connect: async (): Promise<DebugPeer> => ({
      call: async (method) => {
        if (method === "Native.frame") {
          return {
            sequence: 1,
            data: VALID_JPEG_BASE64,
            stats: {
              fps: 2,
              paused: false,
              idle: false,
              skippedUnchanged: 0,
              lastEncodeMs: 2.5,
              lastBytes: 4096,
            },
          };
        }
        if (method === "Native.snapshot") {
          return { text: "[e1] Button Run", elements: 1, truncated: false };
        }
        if (method === "Native.metrics") {
          return { cpuPercent: 5.5, memoryMb: 180, processCount: 1, sampledAt: FIXED_NOW };
        }
        return { ok: true, at: FIXED_NOW };
      },
      close: () => undefined,
    }),
  };

  const layerExternalDebug = ExternalDebug.layer.pipe(
    Layer.provide(Layer.succeed(ExternalDebug.ExternalDebugTransport, transport)),
    Layer.provide(
      Layer.succeed(ExternalDebug.ExcelPerformanceOptions, {
        probePort: 0,
        reportsDirectory: null,
      }),
    ),
  );

  return McpHttpServer.layerExcelToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerExternalDebug),
    Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
  );
}

describe("MCP Excel toolkit", () => {
  it.effect("registers all 8 cinderdeck_excel_* tools with valid non-empty schemas and executes them end-to-end", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name).toSorted();
      expect(names).toEqual([
        "cinderdeck_excel_attach",
        "cinderdeck_excel_benchmark",
        "cinderdeck_excel_command",
        "cinderdeck_excel_detach",
        "cinderdeck_excel_open",
        "cinderdeck_excel_probe",
        "cinderdeck_excel_read",
        "cinderdeck_excel_window",
      ]);

      // Every advertised schema must define non-empty object properties
      for (const { tool } of server.tools) {
        const schema = tool.inputSchema as { properties?: Record<string, unknown> };
        expect(Object.keys(schema.properties ?? {}).length).toBeGreaterThan(0);
      }

      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, threadInvocation),
          );

      // 1. Discover windows and permissions
      const winRes = yield* call("cinderdeck_excel_window", { endpoint: "mac://local" });
      expect(winRes.isError).toBe(false);
      const winText = winRes.content[0]!;
      expect(winText.type).toBe("text");
      const winData = JSON.parse(winText.type === "text" ? winText.text : "{}") as {
        targets: Array<{ id: string }>;
        permissions: { screenRecording: boolean };
      };
      expect(winData.targets[0]?.id).toBe("mac:42:99");
      expect(winData.permissions.screenRecording).toBe(true);

      // 2. Open Excel
      const openRes = yield* call("cinderdeck_excel_open", {});
      expect(openRes.isError, JSON.stringify(openRes.content)).toBe(false);

      // 3. Attach
      const attachRes = yield* call("cinderdeck_excel_attach", {
        endpoint: "mac://local",
        targetId: "mac:42:99",
      });
      expect(attachRes.isError).toBe(false);
      const attached = JSON.parse(
        attachRes.content[0]?.type === "text" ? attachRes.content[0].text : "{}",
      ) as { sessionId: string };
      expect(attached.sessionId).toBeTruthy();

      // 4. Read JPEG image + metadata via imageToolRegistration
      const readRes = yield* call("cinderdeck_excel_read", {
        sessionId: attached.sessionId,
        after: 0,
        screenshot: true,
      });
      expect(readRes.isError).toBe(false);
      const imageBlock = readRes.content.find((block) => block.type === "image");
      expect(imageBlock).toBeDefined();
      expect(imageBlock?.type === "image" ? imageBlock.mimeType : "").toBe("image/jpeg");

      // 5. Command (snapshot)
      const cmdRes = yield* call("cinderdeck_excel_command", {
        sessionId: attached.sessionId,
        action: "snapshot",
      });
      expect(cmdRes.isError).toBe(false);

      // 6. Probe status
      const probeRes = yield* call("cinderdeck_excel_probe", { action: "status" });
      expect(probeRes.isError).toBe(false);

      // 7. Benchmark list
      const benchRes = yield* call("cinderdeck_excel_benchmark", { action: "list" });
      expect(benchRes.isError).toBe(false);

      // 8. Detach
      const detachRes = yield* call("cinderdeck_excel_detach", {
        sessionId: attached.sessionId,
      });
      expect(detachRes.isError).toBe(false);

      // Outside (non-thread) callers cannot see or invoke thread-bound Excel tools
      const deniedErr = yield* server
        .callTool({ name: "cinderdeck_excel_window", arguments: {} })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            outsideClientInvocation,
          ),
          Effect.flip,
        );
      expect(isInvalidParams(deniedErr)).toBe(true);
    }).pipe(Effect.provide(makeExcelTestLayer())),
  );
});
