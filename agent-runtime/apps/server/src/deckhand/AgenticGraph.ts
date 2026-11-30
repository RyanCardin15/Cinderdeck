import {
  AgenticGraphScanError,
  type AgenticGraphScanInput,
  type AgenticGraphSnapshot,
} from "@cinderdeck/contracts/deckhand/agenticGraph";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { scanWorkspaceAgenticGraph } from "./AgenticGraphScanner.ts";

export class AgenticGraph extends Context.Service<
  AgenticGraph,
  {
    readonly scan: (
      input: AgenticGraphScanInput,
    ) => Effect.Effect<AgenticGraphSnapshot, AgenticGraphScanError>;
  }
>()("@cinderdeck/server/deckhand/AgenticGraph") {}

const make = Effect.gen(function* () {
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return AgenticGraph.of({
    scan: Effect.fn("AgenticGraph.scan")(function* (input) {
      const normalizedRoot = yield* workspacePaths.normalizeWorkspaceRoot(input.cwd).pipe(
        Effect.mapError(
          (cause) =>
            new AgenticGraphScanError({
              reason: cause.message,
              code: cause._tag,
            }),
        ),
      );
      return yield* scanWorkspaceAgenticGraph({
        cwd: normalizedRoot,
        ...(input.includeContentPreview !== undefined
          ? { includeContentPreview: input.includeContentPreview }
          : {}),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    }),
  });
});

export const layer = Layer.effect(AgenticGraph, make);
export const layerLive = layer.pipe(Layer.provide(WorkspacePaths.layer));
