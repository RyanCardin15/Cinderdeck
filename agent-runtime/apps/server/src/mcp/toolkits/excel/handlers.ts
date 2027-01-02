import {
  EXCEL_APP_NAME,
  EXCEL_EXTERNAL_APP,
  ExternalDebugError,
  type DoctorRequest,
} from "@t3tools/contracts/excel";
import * as Effect from "effect/Effect";

import * as ExcelLive from "../../../excel/ExcelLive.ts";
import * as ExternalDebug from "../../../excel/ExternalDebug.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ExcelReadToolkit, ExcelStandardToolkit, ExcelToolkit } from "./tools.ts";

const callerThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(
    scope,
    "Cinderdeck Excel tools",
  );
  return threadScope.thread.threadId;
});
const actorForCaller = Effect.map(callerThread, ExternalDebug.externalDebugThreadOwner);

// Reading and editing any open workbook is operating a Mac app, so it takes the same permission
// as computer use, and the user's list of allowed apps applies. Settings are read on every call:
// turning access off stops the next one.
const liveCaller = Effect.gen(function* () {
  yield* McpInvocationContext.requireMcpCapability("computer").pipe(
    Effect.mapError((cause) => denied("Computer use is off for this thread.", cause)),
  );
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError((cause) => denied("The computer use settings could not be read.", cause)),
  );
  if (!settings.enableAgentComputerAccess)
    return yield* denied("The user has turned computer use off.");
  if (
    !settings.computerUseAllowAllApps &&
    !settings.computerUseAllowedApps.includes(EXCEL_APP_NAME)
  )
    return yield* denied(
      `The user has not allowed agents to use ${EXCEL_APP_NAME}. They can in Settings > Excel.`,
    );
  return yield* callerThread;
});
const denied = (detail: string, cause?: unknown) =>
  new ExternalDebugError({
    reason: "access_denied",
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
const liveActor = Effect.map(liveCaller, ExternalDebug.externalDebugThreadOwner);

const doctor = Effect.fn("ExcelToolkit.doctor")(function* (input: DoctorRequest) {
  const actor = yield* actorForCaller;
  const debug = yield* ExternalDebug.ExternalDebug;
  return yield* debug.doctor(actor, input);
});

const handlers = {
  cinderdeck_excel_window: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      const endpoint = input.endpoint?.trim() || "mac://local";
      const [sessions, permissions, targets] = yield* Effect.all([
        debug.sessions(actor),
        debug.permissions(),
        debug.discover({ endpoint }).pipe(Effect.orElseSucceed(() => [])),
      ]);
      return {
        endpoint,
        sessions,
        targets,
        permissions,
      };
    }),
  ),

  cinderdeck_excel_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      return yield* debug.open(actor, {
        endpoint: input.endpoint?.trim() || "mac://local",
        bundleId: input.bundleId?.trim() || EXCEL_EXTERNAL_APP.applicationFilter,
      });
    }),
  ),

  cinderdeck_excel_attach: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      return yield* debug.attach(actor, input);
    }),
  ),

  cinderdeck_excel_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      return yield* debug.read(actor, input);
    }),
  ),

  cinderdeck_excel_command: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      return yield* debug.command(actor, input);
    }),
  ),

  cinderdeck_excel_detach: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      yield* debug.detach(actor, input);
      return { detached: true };
    }),
  ),

  cinderdeck_excel_probe: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      return yield* debug.probe(actor, input);
    }),
  ),

  cinderdeck_excel_benchmark: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      return yield* debug.benchmark(actor, input);
    }),
  ),

  cinderdeck_excel_cells: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const live = yield* ExcelLive.ExcelLive;
      return yield* live.cells(yield* liveActor, input);
    }),
  ),

  cinderdeck_excel_edit: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* liveCaller;
      const live = yield* ExcelLive.ExcelLive;
      return yield* live.edit(ExternalDebug.externalDebugThreadOwner(threadId), threadId, input);
    }),
  ),

  cinderdeck_excel_analyze: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const live = yield* ExcelLive.ExcelLive;
      return yield* live.analyze(yield* liveActor, input);
    }),
  ),

  cinderdeck_excel_workbook: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      return yield* debug.workbook(actor, input);
    }),
  ),

  cinderdeck_excel_eval: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const actor = yield* actorForCaller;
      const debug = yield* ExternalDebug.ExternalDebug;
      return yield* debug.workbook(actor, input);
    }),
  ),

  // A check only reads; a fix changes the machine and needs a caller who may act.
  cinderdeck_excel_doctor: McpToolAccess.either(
    (input: DoctorRequest) => input.action === "fix",
    McpToolAccess.actsAsCaller(doctor),
    McpToolAccess.readsAsCaller(doctor),
  ),
} satisfies McpToolAccess.Handlers<typeof ExcelToolkit.tools>;

const { cinderdeck_excel_read, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(ExcelStandardToolkit, standardHandlers);

export const layerRead = McpToolAccess.toLayer(ExcelReadToolkit, {
  cinderdeck_excel_read,
});
