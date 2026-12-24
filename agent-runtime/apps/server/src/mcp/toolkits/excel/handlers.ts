import {
  EXCEL_EXTERNAL_APP,
  type DoctorRequest,
} from "@t3tools/contracts/excel";
import * as Effect from "effect/Effect";

import * as ExternalDebug from "../../../excel/ExternalDebug.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ExcelReadToolkit, ExcelStandardToolkit, ExcelToolkit } from "./tools.ts";

const actorForCaller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(
    scope,
    "Cinderdeck Excel tools",
  );
  return ExternalDebug.externalDebugThreadOwner(threadScope.thread.threadId);
});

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
