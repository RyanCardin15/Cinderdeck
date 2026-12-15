import { McpSchema } from "effect/ai";

type ContentBlock = McpSchema.CallToolResult["content"][number];

const MAX_INLINE_FRAME_IMAGES = 6;

const IMAGE_BASE64_KEYS = [
  "imageBase64",
  "contactSheetBase64",
  "jpegBase64",
  "base64",
  "data",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ensureObjectRecord(value: unknown, arrayKey = "items"): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (Array.isArray(value)) return { [arrayKey]: value };
  return { result: value };
}

function inferMimeType(record: Record<string, unknown>, fallback = "image/jpeg"): string {
  if (typeof record.mimeType === "string" && record.mimeType.trim().length > 0) {
    return record.mimeType.trim();
  }
  const format = typeof record.format === "string" ? record.format.trim().toLowerCase() : "";
  if (format === "png") return "image/png";
  if (format === "webp") return "image/webp";
  if (format === "jpg" || format === "jpeg") return "image/jpeg";
  return fallback;
}

function extractImageBase64(
  record: Record<string, unknown>,
  keys: ReadonlyArray<string> = IMAGE_BASE64_KEYS,
): {
  readonly base64: string | undefined;
  readonly cleaned: Record<string, unknown>;
} {
  let base64: string | undefined;
  const cleaned: Record<string, unknown> = {};
  const keySet = new Set(keys);
  for (const [key, value] of Object.entries(record)) {
    if (keySet.has(key)) {
      if (base64 === undefined && typeof value === "string" && value.length > 0) {
        base64 = value;
      }
      continue;
    }
    cleaned[key] = value;
  }
  return { base64, cleaned };
}

function makeImageBlock(base64: string, mimeType: string): ContentBlock {
  const bytes = Buffer.from(base64, "base64");
  return {
    type: "image" as const,
    mimeType,
    data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  };
}

/**
 * Formats a `cinderdeck_capture` response (screenshot, windows list, or status)
 * with concise JSON metadata and an inline MCP image block when image bytes are present.
 */
export function cinderdeckCaptureMcpResult(value: unknown): McpSchema.CallToolResult {
  const record = ensureObjectRecord(value, "windows");
  const { base64, cleaned } = extractImageBase64(record);
  const isScreenshotPayload =
    base64 !== undefined || typeof record.mimeType === "string" || typeof record.width === "number";

  const metadata = isScreenshotPayload
    ? { ...cleaned, imageIncluded: base64 !== undefined }
    : cleaned;

  const content: Array<ContentBlock> = [{ type: "text", text: JSON.stringify(metadata) }];
  if (base64 !== undefined) {
    content.push(makeImageBlock(base64, inferMimeType(record, "image/jpeg")));
  }

  return new McpSchema.CallToolResult({
    isError: false,
    structuredContent: metadata,
    content,
  });
}

/**
 * Formats a `cinderdeck_record_inspect` response (`contact_sheet` or `frames`)
 * with concise JSON metadata (timestamps, cells, dimensions, duration) and inline image block(s).
 */
export function cinderdeckRecordInspectMcpResult(value: unknown): McpSchema.CallToolResult {
  const record = ensureObjectRecord(value, "frames");

  if (Array.isArray(record.frames)) {
    const imageBlocks: Array<ContentBlock> = [];
    const cleanedFrames = record.frames.map((frame) => {
      if (!isRecord(frame)) return frame;
      const { base64, cleaned } = extractImageBase64(frame);
      let included = false;
      if (base64 !== undefined && imageBlocks.length < MAX_INLINE_FRAME_IMAGES) {
        imageBlocks.push(makeImageBlock(base64, inferMimeType(frame, "image/jpeg")));
        included = true;
      }
      return { ...cleaned, imageIncluded: included };
    });

    const { frames: _frames, ...rest } = record;
    const metadata = {
      ...rest,
      frames: cleanedFrames,
      imagesIncluded: imageBlocks.length,
    };

    return new McpSchema.CallToolResult({
      isError: false,
      structuredContent: metadata,
      content: [{ type: "text", text: JSON.stringify(metadata) }, ...imageBlocks],
    });
  }

  const { base64, cleaned } = extractImageBase64(record);
  const metadata = {
    ...cleaned,
    imageIncluded: base64 !== undefined,
  };
  const content: Array<ContentBlock> = [{ type: "text", text: JSON.stringify(metadata) }];
  if (base64 !== undefined) {
    content.push(makeImageBlock(base64, inferMimeType(record, "image/jpeg")));
  }

  return new McpSchema.CallToolResult({
    isError: false,
    structuredContent: metadata,
    content,
  });
}

/**
 * Formats a `cinderdeck_promo_render` response with concise render metrics/paths
 * and an inline QA contact sheet image block when returned.
 */
export function cinderdeckPromoRenderMcpResult(value: unknown): McpSchema.CallToolResult {
  const record = ensureObjectRecord(value);
  const { base64, cleaned } = extractImageBase64(record, [
    "contactSheetBase64",
    "contactSheetJpegBase64",
    "imageBase64",
    "jpegBase64",
  ]);
  const metadata = {
    ...cleaned,
    contactSheetIncluded: base64 !== undefined,
  };
  const content: Array<ContentBlock> = [{ type: "text", text: JSON.stringify(metadata) }];
  if (base64 !== undefined) {
    content.push(makeImageBlock(base64, inferMimeType(record, "image/jpeg")));
  }

  return new McpSchema.CallToolResult({
    isError: false,
    structuredContent: metadata,
    content,
  });
}
