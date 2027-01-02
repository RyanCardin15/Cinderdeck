/* oxlint-disable effecttsgo/node-builtin-import -- paths of a folder that must not exist */
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ExcelLive from "../../../excel/ExcelLive.ts";
import { fakeExcel } from "../../../excel/ExcelLive.testkit.ts";
import * as ExternalDebug from "../../../excel/ExternalDebug.ts";
import type { DebugPeer, DebugTransport } from "../../../excel/ExternalDebugCDP.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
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
  capabilities: new Set(["preview", "device", "orchestration", "excel"]),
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

function makeExcelTestLayer(settings: Parameters<typeof ServerSettings.layerTest>[0] = {}) {
  const transport: DebugTransport = {
    open: async () => undefined,
    permissions: async () => ({
      screenRecording: true,
      accessibility: true,
      helperAvailable: true,
      helperError: null,
    }),
    appInfo: async () => ({
      installed: true,
      path: "/Applications/Microsoft Excel.app",
      version: "16.90",
      build: "24121212",
      isAppStore: false,
      runningPids: [],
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
        // The Doctor never reads this machine's real home folder or runs its tools here.
        doctor: {
          homeDir: NodePath.join(NodeOS.tmpdir(), "cinderdeck-doctor-absent-home"),
          applicationsDir: NodePath.join(NodeOS.tmpdir(), "cinderdeck-doctor-absent-apps"),
          stateDir: null,
          platform: "darwin",
          execFile: async () => ({ code: 1, stdout: "", stderr: "" }),
          reach: async () => false,
        },
      }),
    ),
  );

  return McpHttpServer.layerExcelToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerExternalDebug),
    Layer.provide(
      ExcelLive.layer.pipe(
        Layer.provide(
          Layer.succeed(ExcelLive.ExcelTransport, {
            call: fakeExcel({ Sheet1: [["Price", 10]] }).call,
          }),
        ),
      ),
    ),
    Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(ServerSettings.layerTest(settings)),
  );
}

describe("MCP Excel toolkit", () => {
  it.effect(
    "registers all 14 cinderdeck_excel_* tools with valid non-empty schemas and executes them end-to-end",
    () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const names = server.tools.map(({ tool }) => tool.name).toSorted();
        expect(names).toEqual([
          "cinderdeck_excel_analyze",
          "cinderdeck_excel_attach",
          "cinderdeck_excel_benchmark",
          "cinderdeck_excel_cells",
          "cinderdeck_excel_command",
          "cinderdeck_excel_detach",
          "cinderdeck_excel_doctor",
          "cinderdeck_excel_edit",
          "cinderdeck_excel_eval",
          "cinderdeck_excel_open",
          "cinderdeck_excel_probe",
          "cinderdeck_excel_read",
          "cinderdeck_excel_window",
          "cinderdeck_excel_workbook",
        ]);

        // The read and eval tools split one request: neither advertises the other's actions.
        const actionsOf = (name: string) => {
          const schema = server.tools.find(({ tool }) => tool.name === name)?.tool.inputSchema as
            | { properties?: Record<string, unknown> }
            | undefined;
          const action = schema?.properties?.action as { enum?: ReadonlyArray<string> } | undefined;
          return (action?.enum ?? []).toSorted();
        };
        expect(actionsOf("cinderdeck_excel_workbook")).toEqual([
          "clients",
          "domSummary",
          "readRange",
          "snapshot",
        ]);
        expect(actionsOf("cinderdeck_excel_eval")).toEqual(["eval", "reload"]);
        const hints = (name: string) =>
          server.tools.find(({ tool }) => tool.name === name)?.tool.annotations;
        expect(hints("cinderdeck_excel_workbook")).toMatchObject({ readOnlyHint: true });
        expect(hints("cinderdeck_excel_eval")).toMatchObject({
          readOnlyHint: false,
          destructiveHint: true,
        });

        // Every advertised schema must define non-empty object properties
        for (const { tool } of server.tools) {
          const schema = tool.inputSchema as { properties?: Record<string, unknown> };
          expect(Object.keys(schema.properties ?? {}).length).toBeGreaterThan(0);
        }

        // A client that finds tools by searching still gets the whole schema of an edit.
        const exposure = McpToolExposure.make(
          () =>
            server.tools.map(({ tool }) => ({
              name: tool.name,
              description: tool.description ?? "",
              inputSchema: tool.inputSchema,
            })),
          () => Effect.void,
        );
        const found = yield* exposure.search("session-1", "cinderdeck_excel_edit", {
          mode: "deferred-proxy",
        });
        expect(
          found.tools.find(({ name }) => name === "cinderdeck_excel_edit")?.inputSchema,
        ).toBeDefined();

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

        const parsed = <A>(result: typeof benchRes) =>
          JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}") as A;

        // 8. Probe review and benchmark export of a report that does not exist
        const reviewRes = yield* call("cinderdeck_excel_probe", { action: "diagnose" });
        expect(reviewRes.isError).toBe(false);
        expect(parsed<{ diagnostics: unknown }>(reviewRes).diagnostics).toBeNull();
        const exportRes = yield* call("cinderdeck_excel_benchmark", {
          action: "export",
          runId: "bench-missing",
          format: "csv",
        });
        expect(exportRes.isError).toBe(true);

        // 9. Workbook reads answer without a connected add-in page, and say so
        const clientsRes = yield* call("cinderdeck_excel_workbook", { action: "clients" });
        expect(clientsRes.isError, JSON.stringify(clientsRes.content)).toBe(false);
        expect(parsed<{ ok: boolean; clients: unknown[] }>(clientsRes)).toMatchObject({
          ok: true,
          clients: [],
        });
        // The read tool does not accept the eval tool's actions.
        const smuggled = yield* call("cinderdeck_excel_workbook", {
          action: "eval",
          code: "1 + 1",
        }).pipe(Effect.result);
        expect(
          smuggled._tag === "Failure" || smuggled.success.isError,
          JSON.stringify(smuggled),
        ).toBe(true);

        // 10. Eval reports a missing page as a result, not a transport failure
        const evalRes = yield* call("cinderdeck_excel_eval", {
          action: "eval",
          mode: "expression",
          code: "1 + 1",
          timeoutMs: 500,
        });
        expect(evalRes.isError, JSON.stringify(evalRes.content)).toBe(false);
        expect(parsed<{ ok: boolean; error: { code: string } }>(evalRes)).toMatchObject({
          ok: false,
          error: { code: "no_client" },
        });

        // 11. Doctor check runs against the disposable home, and a fix needs its fixId
        const doctorRes = yield* call("cinderdeck_excel_doctor", { action: "check" });
        expect(doctorRes.isError, JSON.stringify(doctorRes.content)).toBe(false);
        const report = parsed<{
          excel: { installed: boolean; version: string };
          permissions: Record<string, unknown>;
          sideloads: unknown[];
          checks: Array<{ id: string }>;
        }>(doctorRes);
        expect(report.excel).toMatchObject({ installed: true, version: "16.90" });
        expect(report.permissions).toEqual({ screenRecording: true, accessibility: true });
        expect(report.sideloads).toEqual([]);
        expect(report.checks.map((check) => check.id)).toContain("excel.inspector");
        const fixRes = yield* call("cinderdeck_excel_doctor", { action: "fix" });
        expect(fixRes.isError).toBe(true);

        // Live workbooks answer in plain text, not JSON, and remember what this thread has read.
        const textOf = (result: typeof benchRes) =>
          result.content[0]?.type === "text" ? result.content[0].text : "";
        const edit = {
          action: "apply",
          ops: [{ op: "set", range: "Sheet1!B1", rows: [[12]] }],
        };
        const unread = yield* call("cinderdeck_excel_edit", edit);
        expect(unread.isError).toBe(true);
        expect(textOf(unread)).toContain("have not read");
        const cellsRes = yield* call("cinderdeck_excel_cells", {
          action: "read",
          ranges: ["Sheet1"],
        });
        expect(cellsRes.structuredContent).toBeUndefined();
        expect(textOf(cellsRes)).toMatch(/Price.*10/);
        const editRes = yield* call("cinderdeck_excel_edit", edit);
        expect(editRes.isError, textOf(editRes)).toBe(false);
        const changesRes = yield* call("cinderdeck_excel_analyze", { action: "changes" });
        expect(textOf(changesRes)).toContain("applied");

        // 12. Detach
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

  it.effect("keeps open workbooks from agents once the user turns them off", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const books = (capabilities: McpInvocationContext.McpInvocationScope["capabilities"]) =>
        server.callTool({ name: "cinderdeck_excel_cells", arguments: { action: "books" } }).pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...threadInvocation,
            capabilities,
          }),
          Effect.result,
        );
      // Computer use is another permission: having it does not open workbooks.
      const withoutExcel = yield* books(new Set(["orchestration", "computer"]));
      expect(withoutExcel._tag).toBe("Failure");
      const turnedOff = yield* books(threadInvocation.capabilities);
      expect(JSON.stringify(turnedOff)).toContain("does not let agents use open workbooks");
    }).pipe(Effect.provide(makeExcelTestLayer({ enableAgentExcelAccess: false }))),
  );
});
