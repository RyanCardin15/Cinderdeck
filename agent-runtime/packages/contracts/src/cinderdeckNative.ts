import * as Schema from "effect/Schema";

const FiniteNumber = Schema.Finite;

export const CinderdeckNativeErrorCode = Schema.Literals([
  "unavailable",
  "unauthorized",
  "invalid_request",
  "permission_denied",
  "busy",
  "not_recording",
  "not_found",
  "timeout",
  "failed",
]);
export type CinderdeckNativeErrorCode = typeof CinderdeckNativeErrorCode.Type;

export class CinderdeckNativeError extends Schema.TaggedError<CinderdeckNativeError>()(
  "CinderdeckNativeError",
  {
    code: CinderdeckNativeErrorCode,
    message: Schema.String,
  },
) {}

export const CinderdeckRect = Schema.Struct({
  x: FiniteNumber,
  y: FiniteNumber,
  width: FiniteNumber,
  height: FiniteNumber,
});
export type CinderdeckRect = typeof CinderdeckRect.Type;

export const CinderdeckCaptureMode = Schema.Literals(["screenshot", "windows", "status"]);
export type CinderdeckCaptureMode = typeof CinderdeckCaptureMode.Type;

export const CinderdeckCaptureTarget = Schema.Literals([
  "window",
  "display",
  "area",
  "active_window",
]);
export type CinderdeckCaptureTarget = typeof CinderdeckCaptureTarget.Type;

export const CinderdeckImageFormat = Schema.Literals(["jpeg", "png", "webp"]);
export type CinderdeckImageFormat = typeof CinderdeckImageFormat.Type;

export const CinderdeckCaptureRequest = Schema.Struct({
  mode: Schema.optionalKey(CinderdeckCaptureMode),
  target: Schema.optionalKey(CinderdeckCaptureTarget),
  windowId: Schema.optionalKey(Schema.Int),
  window: Schema.optionalKey(Schema.String),
  display: Schema.optionalKey(Schema.String),
  displayId: Schema.optionalKey(Schema.Int),
  rect: Schema.optionalKey(CinderdeckRect),
  format: Schema.optionalKey(CinderdeckImageFormat),
  quality: Schema.optionalKey(FiniteNumber.check(Schema.isBetween({ minimum: 0.1, maximum: 1 }))),
  maxDimension: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 320, maximum: 3840 })),
  ),
  outputPath: Schema.optionalKey(Schema.String),
  showCursor: Schema.optionalKey(Schema.Boolean),
  query: Schema.optionalKey(Schema.String),
});
export type CinderdeckCaptureRequest = typeof CinderdeckCaptureRequest.Type;

export const CinderdeckRecordPreset = Schema.Literals(["promo", "repro", "fast"]);
export type CinderdeckRecordPreset = typeof CinderdeckRecordPreset.Type;

export const CinderdeckVideoQuality = Schema.Literals(["low", "medium", "high"]);
export type CinderdeckVideoQuality = typeof CinderdeckVideoQuality.Type;

export const CinderdeckVideoCodec = Schema.Literals(["auto", "h264", "hevc"]);
export type CinderdeckVideoCodec = typeof CinderdeckVideoCodec.Type;

export const CinderdeckInputSourceMode = Schema.Literals(["hardware", "synthetic", "hybrid"]);
export type CinderdeckInputSourceMode = typeof CinderdeckInputSourceMode.Type;

export const CinderdeckRecordStartRequest = Schema.Struct({
  preset: Schema.optionalKey(CinderdeckRecordPreset),
  title: Schema.optionalKey(Schema.String),
  windowId: Schema.optionalKey(Schema.Int),
  window: Schema.optionalKey(Schema.String),
  display: Schema.optionalKey(Schema.String),
  displayId: Schema.optionalKey(Schema.Int),
  rect: Schema.optionalKey(CinderdeckRect),
  headlessUrl: Schema.optionalKey(Schema.String),
  cdpEndpoint: Schema.optionalKey(Schema.String),
  fps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 }))),
  quality: Schema.optionalKey(CinderdeckVideoQuality),
  codec: Schema.optionalKey(CinderdeckVideoCodec),
  showCursor: Schema.optionalKey(Schema.Boolean),
  systemAudio: Schema.optionalKey(Schema.Boolean),
  inputSourceMode: Schema.optionalKey(CinderdeckInputSourceMode),
  exceptedWindowIds: Schema.optionalKey(Schema.Array(Schema.Int)),
  showControlsPanel: Schema.optionalKey(Schema.Boolean),
  fastStart: Schema.optionalKey(Schema.Boolean),
  waitForFirstFrame: Schema.optionalKey(Schema.Boolean),
  maxSeconds: Schema.optionalKey(FiniteNumber),
  note: Schema.optionalKey(Schema.String),
  autoSyncComputerUse: Schema.optionalKey(Schema.Boolean),
  autoMarkComputerUse: Schema.optionalKey(Schema.Boolean),
  deviceScaleFactor: Schema.optionalKey(FiniteNumber),
  jpegQuality: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 100 })),
  ),
});
export type CinderdeckRecordStartRequest = typeof CinderdeckRecordStartRequest.Type;

export const CinderdeckRecordControlAction = Schema.Literals([
  "status",
  "mark",
  "append_logs",
  "pause",
  "resume",
  "stop",
  "cancel",
  "list",
  "summary",
  "logs",
  "export",
  "open",
]);
export type CinderdeckRecordControlAction = typeof CinderdeckRecordControlAction.Type;

export const CinderdeckMarkerOutcome = Schema.Literals(["pass", "fail"]);
export type CinderdeckMarkerOutcome = typeof CinderdeckMarkerOutcome.Type;

export const CinderdeckRecordControlRequest = Schema.Struct({
  action: CinderdeckRecordControlAction,
  id: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(CinderdeckMarkerOutcome),
  source: Schema.optionalKey(Schema.String),
  lines: Schema.optionalKey(Schema.Array(Schema.String)),
  around: Schema.optionalKey(Schema.String),
  span: Schema.optionalKey(FiniteNumber),
  level: Schema.optionalKey(Schema.String),
  grep: Schema.optionalKey(Schema.String),
  zip: Schema.optionalKey(Schema.Boolean),
  videoPath: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Int),
});
export type CinderdeckRecordControlRequest = typeof CinderdeckRecordControlRequest.Type;

export const CinderdeckRecordInspectMode = Schema.Literals(["contact_sheet", "frames"]);
export type CinderdeckRecordInspectMode = typeof CinderdeckRecordInspectMode.Type;

export const CinderdeckRecordInspectRequest = Schema.Struct({
  mode: Schema.optionalKey(CinderdeckRecordInspectMode),
  id: Schema.optionalKey(Schema.String),
  videoPath: Schema.optionalKey(Schema.String),
  columns: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 }))),
  rows: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 }))),
  width: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 480, maximum: 2400 }))),
  outputPath: Schema.optionalKey(Schema.String),
  moments: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(6))),
  timestamps: Schema.optionalKey(Schema.Array(FiniteNumber).check(Schema.isMaxLength(6))),
  maxWidth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 320, maximum: 2400 }))),
});
export type CinderdeckRecordInspectRequest = typeof CinderdeckRecordInspectRequest.Type;

export const CinderdeckPromoPreset = Schema.Literals([
  "studio",
  "minimal",
  "social_vertical",
  "gif_demo",
]);
export type CinderdeckPromoPreset = typeof CinderdeckPromoPreset.Type;

export const CinderdeckPromoAspectRatio = Schema.Literals([
  "original",
  "16:9",
  "9:16",
  "1:1",
  "4:3",
  "3:2",
]);
export type CinderdeckPromoAspectRatio = typeof CinderdeckPromoAspectRatio.Type;

export const CinderdeckPromoBackgroundKind = Schema.Literals([
  "none",
  "solid",
  "gradient",
  "wallpaper",
  "blur",
  "image",
]);
export type CinderdeckPromoBackgroundKind = typeof CinderdeckPromoBackgroundKind.Type;

export const CinderdeckPromoAudioMode = Schema.Literals(["keep", "mute"]);
export type CinderdeckPromoAudioMode = typeof CinderdeckPromoAudioMode.Type;

export const CinderdeckPromoBackground = Schema.Struct({
  kind: Schema.optionalKey(CinderdeckPromoBackgroundKind),
  preset: Schema.optionalKey(Schema.String),
  colors: Schema.optionalKey(Schema.Array(Schema.String)),
  angle: Schema.optionalKey(FiniteNumber),
  imagePath: Schema.optionalKey(Schema.String),
  blurRadius: Schema.optionalKey(FiniteNumber),
});
export type CinderdeckPromoBackground = typeof CinderdeckPromoBackground.Type;

export const CinderdeckPromoCanvas = Schema.Struct({
  aspectRatio: Schema.optionalKey(CinderdeckPromoAspectRatio),
  maxWidth: Schema.optionalKey(Schema.Int),
  maxHeight: Schema.optionalKey(Schema.Int),
  background: Schema.optionalKey(CinderdeckPromoBackground),
  padding: Schema.optionalKey(FiniteNumber),
  cornerRadius: Schema.optionalKey(FiniteNumber),
  shadowIntensity: Schema.optionalKey(FiniteNumber),
  frameBorderOpacity: Schema.optionalKey(FiniteNumber),
});
export type CinderdeckPromoCanvas = typeof CinderdeckPromoCanvas.Type;

export const CinderdeckPromoTitleCard = Schema.Struct({
  title: Schema.String,
  subtitle: Schema.optionalKey(Schema.String),
  startTime: Schema.optionalKey(FiniteNumber),
  duration: Schema.optionalKey(FiniteNumber),
  position: Schema.optionalKey(Schema.String),
});
export type CinderdeckPromoTitleCard = typeof CinderdeckPromoTitleCard.Type;

export const CinderdeckPromoOverlays = Schema.Struct({
  clickRipples: Schema.optionalKey(Schema.Boolean),
  keystrokeHud: Schema.optionalKey(Schema.Boolean),
  smoothCursor: Schema.optionalKey(Schema.Boolean),
  titleCard: Schema.optionalKey(CinderdeckPromoTitleCard),
});
export type CinderdeckPromoOverlays = typeof CinderdeckPromoOverlays.Type;

export const CinderdeckPromoAutoZoom = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  zoomLevel: Schema.optionalKey(FiniteNumber),
  leadInSeconds: Schema.optionalKey(FiniteNumber),
  holdSeconds: Schema.optionalKey(FiniteNumber),
  panLinkGapSeconds: Schema.optionalKey(FiniteNumber),
  tailOutSeconds: Schema.optionalKey(FiniteNumber),
  transitionSeconds: Schema.optionalKey(FiniteNumber),
  followPointer: Schema.optionalKey(Schema.Boolean),
});
export type CinderdeckPromoAutoZoom = typeof CinderdeckPromoAutoZoom.Type;

export const CinderdeckPromoSpeedSegment = Schema.Struct({
  startTime: FiniteNumber,
  duration: Schema.optionalKey(FiniteNumber),
  endTime: Schema.optionalKey(FiniteNumber),
  rate: FiniteNumber,
});
export type CinderdeckPromoSpeedSegment = typeof CinderdeckPromoSpeedSegment.Type;

export const CinderdeckPromoZoomSegment = Schema.Struct({
  startTime: FiniteNumber,
  duration: Schema.optionalKey(FiniteNumber),
  endTime: Schema.optionalKey(FiniteNumber),
  zoomLevel: Schema.optionalKey(FiniteNumber),
  x: Schema.optionalKey(FiniteNumber),
  y: Schema.optionalKey(FiniteNumber),
});
export type CinderdeckPromoZoomSegment = typeof CinderdeckPromoZoomSegment.Type;

export const CinderdeckPromoActionEvent = Schema.Struct({
  time: FiniteNumber,
  kind: Schema.String,
  x: Schema.optionalKey(FiniteNumber),
  y: Schema.optionalKey(FiniteNumber),
  endX: Schema.optionalKey(FiniteNumber),
  endY: Schema.optionalKey(FiniteNumber),
  label: Schema.optionalKey(Schema.String),
  keys: Schema.optionalKey(Schema.String),
});
export type CinderdeckPromoActionEvent = typeof CinderdeckPromoActionEvent.Type;

export const CinderdeckPromoRenderRequest = Schema.Struct({
  sourcePath: Schema.optionalKey(Schema.String),
  recordingId: Schema.optionalKey(Schema.String),
  preset: Schema.optionalKey(CinderdeckPromoPreset),
  outputPath: Schema.optionalKey(Schema.String),
  gifOutputPath: Schema.optionalKey(Schema.String),
  contactSheetPath: Schema.optionalKey(Schema.String),
  includeContactSheet: Schema.optionalKey(Schema.Boolean),
  trimStart: Schema.optionalKey(FiniteNumber),
  trimEnd: Schema.optionalKey(FiniteNumber),
  speedSegments: Schema.optionalKey(Schema.Array(CinderdeckPromoSpeedSegment)),
  zoomSegments: Schema.optionalKey(Schema.Array(CinderdeckPromoZoomSegment)),
  autoZoom: Schema.optionalKey(CinderdeckPromoAutoZoom),
  canvas: Schema.optionalKey(CinderdeckPromoCanvas),
  overlays: Schema.optionalKey(CinderdeckPromoOverlays),
  actionEvents: Schema.optionalKey(Schema.Array(CinderdeckPromoActionEvent)),
  codec: Schema.optionalKey(CinderdeckVideoCodec),
  quality: Schema.optionalKey(CinderdeckVideoQuality),
  fps: Schema.optionalKey(Schema.Int),
  fastStart: Schema.optionalKey(Schema.Boolean),
  audioMode: Schema.optionalKey(CinderdeckPromoAudioMode),
  gifFps: Schema.optionalKey(Schema.Int),
  gifMaxWidth: Schema.optionalKey(Schema.Int),
  gifDedupe: Schema.optionalKey(Schema.Boolean),
});
export type CinderdeckPromoRenderRequest = typeof CinderdeckPromoRenderRequest.Type;

export const CinderdeckNativeObjectResult = Schema.Record(Schema.String, Schema.Unknown);
export type CinderdeckNativeObjectResult = typeof CinderdeckNativeObjectResult.Type;

export const CinderdeckCaptureScreenshotResult = Schema.Struct({
  path: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mimeType: Schema.String,
  format: Schema.optionalKey(Schema.String),
  width: Schema.Int,
  height: Schema.Int,
  scaleFactor: Schema.optionalKey(Schema.Number),
  byteCount: Schema.optionalKey(Schema.Int),
  imageIncluded: Schema.Boolean,
});
export type CinderdeckCaptureScreenshotResult = typeof CinderdeckCaptureScreenshotResult.Type;

export const CinderdeckRecordStartResult = Schema.Struct({
  sessionId: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  capture: Schema.optionalKey(Schema.NullOr(Schema.String)),
  startedAt: Schema.optionalKey(Schema.String),
  captureRect: Schema.optionalKey(Schema.NullOr(CinderdeckRect)),
  isBrowser: Schema.optionalKey(Schema.Boolean),
  autoSyncComputerUse: Schema.optionalKey(Schema.Boolean),
});
export type CinderdeckRecordStartResult = typeof CinderdeckRecordStartResult.Type;

export const CinderdeckRecordControlResult = CinderdeckNativeObjectResult;
export type CinderdeckRecordControlResult = typeof CinderdeckRecordControlResult.Type;

export const CinderdeckRecordInspectResult = CinderdeckNativeObjectResult;
export type CinderdeckRecordInspectResult = typeof CinderdeckRecordInspectResult.Type;

export const CinderdeckPromoRenderResult = Schema.Struct({
  outputPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  gifPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  contactSheetPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  durationSeconds: Schema.optionalKey(Schema.Number),
  width: Schema.optionalKey(Schema.Int),
  height: Schema.optionalKey(Schema.Int),
  fps: Schema.optionalKey(Schema.Number),
  codec: Schema.optionalKey(Schema.String),
  fileSizeBytes: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  gifSizeBytes: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  zoomSegmentCount: Schema.optionalKey(Schema.Int),
  renderTimeMs: Schema.optionalKey(Schema.Int),
  contactSheetIncluded: Schema.optionalKey(Schema.Boolean),
});
export type CinderdeckPromoRenderResult = typeof CinderdeckPromoRenderResult.Type;
