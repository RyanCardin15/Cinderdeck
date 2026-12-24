import {
  CinderdeckNativeError,
  type CinderdeckPromoPreset,
  type CinderdeckPromoRenderRequest,
  type CinderdeckRecordControlAction,
  type CinderdeckRecordControlRequest,
  type CinderdeckRecordPreset,
  type CinderdeckRecordStartRequest,
} from "@t3tools/contracts/cinderdeckNative";
import * as Effect from "effect/Effect";

import * as CinderdeckNativeBridge from "../../../cinderdeck/NativeBridge.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ensureObjectRecord } from "./result.ts";
import {
  CinderdeckCaptureToolkit,
  CinderdeckPromoRenderToolkit,
  CinderdeckRecordInspectToolkit,
  CinderdeckStandardToolkit,
  CinderdeckToolkit,
} from "./tools.ts";

function omitUndefined(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

const RECORD_START_PRESETS: Readonly<Record<CinderdeckRecordPreset, Record<string, unknown>>> = {
  promo: {
    fps: 60,
    quality: "high",
    codec: "hevc",
    showControlsPanel: false,
    inputSourceMode: "synthetic",
    fastStart: false,
    waitForFirstFrame: true,
    deviceScaleFactor: 2,
    jpegQuality: 92,
  },
  repro: {
    fps: 30,
    quality: "medium",
    codec: "h264",
    showControlsPanel: false,
    waitForFirstFrame: true,
  },
  fast: {
    fps: 30,
    quality: "low",
    codec: "h264",
    showControlsPanel: false,
    fastStart: false,
    waitForFirstFrame: true,
  },
};

export function resolveRecordStartParams(
  input: CinderdeckRecordStartRequest,
): Record<string, unknown> {
  const presetDefaults =
    input.preset !== undefined ? RECORD_START_PRESETS[input.preset] : undefined;
  const {
    preset: _preset,
    autoSyncComputerUse: _autoSync,
    autoMarkComputerUse: _autoMark,
    ...overrides
  } = input;

  return omitUndefined({
    showControlsPanel: false,
    waitForFirstFrame: true,
    ...presetDefaults,
    ...omitUndefined(overrides),
  });
}

interface PromoPresetDefaults {
  readonly canvas?: {
    readonly aspectRatio?: string;
    readonly maxWidth?: number;
    readonly maxHeight?: number;
    readonly background?: Record<string, unknown>;
    readonly padding?: number;
    readonly cornerRadius?: number;
    readonly shadowIntensity?: number;
    readonly frameBorderOpacity?: number;
  };
  readonly autoZoom?: Record<string, unknown>;
  readonly overlays?: Record<string, unknown>;
  readonly codec?: string;
  readonly quality?: string;
  readonly fps?: number;
  readonly fastStart?: boolean;
  readonly audioMode?: string;
  readonly gifFps?: number;
  readonly gifMaxWidth?: number;
  readonly gifDedupe?: boolean;
}

const PROMO_RENDER_PRESETS: Readonly<Record<CinderdeckPromoPreset, PromoPresetDefaults>> = {
  studio: {
    canvas: {
      aspectRatio: "16:9",
      background: { kind: "gradient", preset: "tahoe-dark", angle: 135 },
      padding: 64,
      cornerRadius: 16,
      shadowIntensity: 0.65,
      frameBorderOpacity: 0.14,
    },
    autoZoom: { enabled: true, zoomLevel: 1.75, followPointer: true },
    overlays: { clickRipples: true, keystrokeHud: true, smoothCursor: true },
    codec: "h264",
    quality: "high",
    fps: 60,
    fastStart: true,
  },
  minimal: {
    canvas: {
      aspectRatio: "original",
      background: { kind: "none" },
      padding: 0,
      cornerRadius: 0,
      shadowIntensity: 0,
      frameBorderOpacity: 0,
    },
    autoZoom: { enabled: false },
    overlays: { clickRipples: false, keystrokeHud: false, smoothCursor: false },
    codec: "h264",
    quality: "high",
    fastStart: true,
  },
  social_vertical: {
    canvas: {
      aspectRatio: "9:16",
      maxWidth: 1080,
      maxHeight: 1920,
      background: { kind: "gradient", preset: "sunset-glow", angle: 135 },
      padding: 48,
      cornerRadius: 20,
      shadowIntensity: 0.7,
      frameBorderOpacity: 0.16,
    },
    autoZoom: { enabled: true, zoomLevel: 1.9, followPointer: true },
    overlays: { clickRipples: true, keystrokeHud: true, smoothCursor: true },
    codec: "h264",
    quality: "high",
    fps: 60,
    fastStart: true,
  },
  gif_demo: {
    canvas: {
      aspectRatio: "16:9",
      maxWidth: 1280,
      background: { kind: "gradient", preset: "tahoe-dark", angle: 135 },
      padding: 40,
      cornerRadius: 14,
      shadowIntensity: 0.55,
      frameBorderOpacity: 0.12,
    },
    autoZoom: { enabled: true, zoomLevel: 1.65, followPointer: true },
    overlays: { clickRipples: true, keystrokeHud: true, smoothCursor: true },
    quality: "medium",
    audioMode: "mute",
    gifFps: 15,
    gifMaxWidth: 960,
    gifDedupe: true,
  },
};

export function resolvePromoRenderParams(
  input: CinderdeckPromoRenderRequest,
): Record<string, unknown> {
  const preset = input.preset !== undefined ? PROMO_RENDER_PRESETS[input.preset] : undefined;
  const { preset: _preset, canvas, autoZoom, overlays, ...rest } = input;

  const mergedBackground =
    preset?.canvas?.background !== undefined || canvas?.background !== undefined
      ? omitUndefined({
          ...preset?.canvas?.background,
          ...omitUndefined((canvas?.background ?? {}) as Record<string, unknown>),
        })
      : undefined;

  const mergedCanvas =
    preset?.canvas !== undefined || canvas !== undefined
      ? omitUndefined({
          ...preset?.canvas,
          ...omitUndefined((canvas ?? {}) as Record<string, unknown>),
          ...(mergedBackground !== undefined ? { background: mergedBackground } : {}),
        })
      : undefined;

  const mergedAutoZoom =
    preset?.autoZoom !== undefined || autoZoom !== undefined
      ? omitUndefined({
          ...preset?.autoZoom,
          ...omitUndefined((autoZoom ?? {}) as Record<string, unknown>),
        })
      : undefined;

  const mergedOverlays =
    preset?.overlays !== undefined || overlays !== undefined
      ? omitUndefined({
          ...preset?.overlays,
          ...omitUndefined((overlays ?? {}) as Record<string, unknown>),
        })
      : undefined;

  const recordingId = input.recordingId ?? (input.sourcePath === undefined ? "latest" : undefined);

  return omitUndefined({
    codec: preset?.codec,
    quality: preset?.quality,
    fps: preset?.fps,
    fastStart: preset?.fastStart,
    audioMode: preset?.audioMode,
    gifFps: preset?.gifFps,
    gifMaxWidth: preset?.gifMaxWidth,
    gifDedupe: preset?.gifDedupe,
    ...omitUndefined(rest),
    recordingId,
    includeContactSheet: input.includeContactSheet ?? true,
    canvas: mergedCanvas,
    autoZoom: mergedAutoZoom,
    overlays: mergedOverlays,
  });
}

const READ_CONTROL_ACTIONS = new Set<CinderdeckRecordControlAction>([
  "status",
  "list",
  "summary",
  "logs",
]);

const runRecordControl = Effect.fn("CinderdeckToolkit.recordControl")(function* (
  input: CinderdeckRecordControlRequest,
) {
  const bridge = yield* CinderdeckNativeBridge.CinderdeckNativeBridge;

  switch (input.action) {
    case "status":
      return ensureObjectRecord(yield* bridge.call("status", {}));

    case "mark": {
      const label = input.label?.trim();
      if (!label) {
        return yield* new CinderdeckNativeError({
          code: "invalid_request",
          message: "action 'mark' requires a non-empty 'label'.",
        });
      }
      return ensureObjectRecord(
        yield* bridge.call(
          "recording.mark",
          omitUndefined({
            label,
            detail: input.detail,
            outcome: input.outcome,
            id: input.id,
          }),
        ),
      );
    }

    case "append_logs": {
      if (!input.lines || input.lines.length === 0) {
        return yield* new CinderdeckNativeError({
          code: "invalid_request",
          message: "action 'append_logs' requires at least one line in 'lines'.",
        });
      }
      return ensureObjectRecord(
        yield* bridge.call(
          "recording.appendLogs",
          omitUndefined({
            source: input.source,
            lines: input.lines,
            id: input.id,
          }),
        ),
      );
    }

    case "pause":
      return ensureObjectRecord(yield* bridge.call("recording.pause", {}));

    case "resume":
      return ensureObjectRecord(yield* bridge.call("recording.resume", {}));

    case "stop":
    case "cancel": {
      const method = input.action === "stop" ? "recording.stop" : "recording.cancel";
      return ensureObjectRecord(
        yield* bridge.call(method, {}).pipe(
          Effect.tap(() => Effect.sync(() => bridge.setRecordingTelemetryActive(false))),
          Effect.tapError((error) =>
            error.code === "not_recording"
              ? Effect.sync(() => bridge.setRecordingTelemetryActive(false))
              : Effect.void,
          ),
        ),
      );
    }

    case "list":
      return ensureObjectRecord(
        yield* bridge.call("recording.list", omitUndefined({ limit: input.limit })),
        "recordings",
      );

    case "summary":
      return ensureObjectRecord(
        yield* bridge.call("recording.summary", omitUndefined({ id: input.id })),
      );

    case "logs":
      return ensureObjectRecord(
        yield* bridge.call(
          "recording.logs",
          omitUndefined({
            id: input.id,
            around: input.around,
            span: input.span,
            level: input.level,
            grep: input.grep,
            limit: input.limit,
          }),
        ),
        "lines",
      );

    case "export":
      return ensureObjectRecord(
        yield* bridge.call("recording.export", omitUndefined({ id: input.id, zip: input.zip })),
      );

    case "open":
      return ensureObjectRecord(
        yield* bridge.call(
          "recording.open",
          omitUndefined({ id: input.id, videoPath: input.videoPath }),
        ),
      );
  }
});

const handlers = {
  cinderdeck_capture: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const bridge = yield* CinderdeckNativeBridge.CinderdeckNativeBridge;
      const mode = input.mode ?? "screenshot";
      if (mode === "status") {
        return yield* bridge.call("status", {});
      }
      if (mode === "windows") {
        return yield* bridge.call("windows.list", omitUndefined({ query: input.query }));
      }
      return yield* bridge.call(
        "capture.screenshot",
        omitUndefined({
          target: input.target,
          windowId: input.windowId,
          window: input.window,
          display: input.display,
          displayId: input.displayId,
          rect: input.rect,
          format: input.format ?? "jpeg",
          quality: input.quality ?? 0.85,
          maxDimension: input.maxDimension ?? 1600,
          outputPath: input.outputPath,
          showCursor: input.showCursor,
          includeBase64: true,
        }),
      );
    }),
  ),

  cinderdeck_record_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const bridge = yield* CinderdeckNativeBridge.CinderdeckNativeBridge;
      const params = resolveRecordStartParams(input);
      const result = yield* bridge.call("recording.start", params);
      const syncEnabled = input.autoSyncComputerUse !== false;
      bridge.setRecordingTelemetryActive(syncEnabled, {
        autoMark: input.autoMarkComputerUse === true,
      });
      return {
        ...ensureObjectRecord(result),
        autoSyncComputerUse: syncEnabled,
      };
    }),
  ),

  cinderdeck_record_control: McpToolAccess.either(
    (input: CinderdeckRecordControlRequest) => !READ_CONTROL_ACTIONS.has(input.action),
    McpToolAccess.actsAsCaller(runRecordControl),
    McpToolAccess.readsAsCaller(runRecordControl),
  ),

  cinderdeck_record_inspect: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const bridge = yield* CinderdeckNativeBridge.CinderdeckNativeBridge;
      const mode = input.mode ?? "contact_sheet";
      if (mode === "frames") {
        return yield* bridge.call(
          "recording.frames",
          omitUndefined({
            id: input.id,
            videoPath: input.videoPath,
            moments: input.moments,
            timestamps: input.timestamps,
            maxWidth: input.maxWidth,
          }),
        );
      }
      return yield* bridge.call(
        "recording.contactSheet",
        omitUndefined({
          id: input.id,
          videoPath: input.videoPath,
          columns: input.columns ?? 4,
          rows: input.rows ?? 3,
          width: input.width ?? 1440,
          outputPath: input.outputPath,
        }),
      );
    }),
  ),

  cinderdeck_promo_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const bridge = yield* CinderdeckNativeBridge.CinderdeckNativeBridge;
      const params = resolvePromoRenderParams(input);
      return yield* bridge.call("promo.render", params, {
        timeoutMs: CinderdeckNativeBridge.PROMO_RENDER_TIMEOUT_MS,
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof CinderdeckToolkit.tools>;

const {
  cinderdeck_capture,
  cinderdeck_record_inspect,
  cinderdeck_promo_render,
  ...standardHandlers
} = handlers;

export const layerStandard = McpToolAccess.toLayer(CinderdeckStandardToolkit, standardHandlers);

export const layerCapture = McpToolAccess.toLayer(CinderdeckCaptureToolkit, {
  cinderdeck_capture,
});

export const layerRecordInspect = McpToolAccess.toLayer(CinderdeckRecordInspectToolkit, {
  cinderdeck_record_inspect,
});

export const layerPromoRender = McpToolAccess.toLayer(CinderdeckPromoRenderToolkit, {
  cinderdeck_promo_render,
});
