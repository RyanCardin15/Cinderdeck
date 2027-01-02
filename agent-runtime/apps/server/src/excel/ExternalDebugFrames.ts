// oxlint-disable effecttsgo/global-date -- stamps frames in plain synchronous code
// Window frames from the Mac helper: the framing of its output stream, and the one
// current picture a debugging session holds.
import { externalDebugFailure, number, record, string } from "./ExternalDebugCDP.ts";

export const MAX_HELPER_LINE = 512_000;
export const MAX_HELPER_BLOB = 600_000;
// A JPEG this size still fits the snapshot contract once base64 encoded.
export const MAX_FRAME_BYTES = 520_000;
const MAX_FRAME_BASE64 = 800_000;
// Beyond this an announced length is treated as a corrupt stream, not skipped. A block of
// workbook cells may use all of it.
const MAX_SKIPPED_BLOB = 64_000_000;

export type HelperOutput =
  | { readonly kind: "message"; readonly message: Record<string, unknown> }
  // A line over the limit was discarded; the stream itself is still in step.
  | { readonly kind: "oversized" }
  // The stream can no longer be followed.
  | { readonly kind: "invalid" };

type Blob = {
  message: Record<string, unknown>;
  result: Record<string, unknown>;
  remaining: number;
  // Null while skipping bytes that are over the limit.
  parts: Buffer[] | null;
};

// Splits the helper's stdout into JSON-line messages. A result whose `binary` field is a
// byte count is followed by exactly that many raw bytes, delivered as `result.bytes`.
export class HelperStream {
  private line: Buffer[] = [];
  private lineSize = 0;
  private skippingLine = false;
  private blob: Blob | null = null;

  push(chunk: Buffer): HelperOutput[] {
    const output: HelperOutput[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      const blob = this.blob;
      if (blob) {
        const take = Math.min(blob.remaining, chunk.length - offset);
        blob.parts?.push(chunk.subarray(offset, offset + take));
        blob.remaining -= take;
        offset += take;
        if (blob.remaining === 0) {
          this.blob = null;
          output.push({
            kind: "message",
            message: blob.parts
              ? { ...blob.message, result: { ...blob.result, bytes: Buffer.concat(blob.parts) } }
              : { id: blob.message.id, error: "too_large" },
          });
        }
        continue;
      }
      const newline = chunk.indexOf(10, offset);
      const piece = chunk.subarray(offset, newline < 0 ? chunk.length : newline);
      offset = newline < 0 ? chunk.length : newline + 1;
      if (this.skippingLine) {
        if (newline >= 0) this.skippingLine = false;
        continue;
      }
      if (this.lineSize + piece.length > MAX_HELPER_LINE) {
        this.line = [];
        this.lineSize = 0;
        this.skippingLine = newline < 0;
        output.push({ kind: "oversized" });
        continue;
      }
      if (newline < 0) {
        this.line.push(piece);
        this.lineSize += piece.length;
        continue;
      }
      const text = (this.line.length ? Buffer.concat([...this.line, piece]) : piece).toString(
        "utf8",
      );
      this.line = [];
      this.lineSize = 0;
      if (!text.trim()) continue;
      let message: Record<string, unknown>;
      try {
        message = record(JSON.parse(text));
      } catch {
        output.push({ kind: "invalid" });
        continue;
      }
      const result = record(message.result);
      if (result.binary === undefined) {
        output.push({ kind: "message", message });
        continue;
      }
      const length = result.binary;
      if (
        typeof length !== "number" ||
        !Number.isInteger(length) ||
        length <= 0 ||
        length > MAX_SKIPPED_BLOB
      ) {
        output.push({ kind: "invalid" });
        continue;
      }
      this.blob = {
        message,
        result,
        remaining: length,
        parts: length > MAX_HELPER_BLOB && result.encoding !== "json" ? null : [],
      };
    }
    return output;
  }
}

const isJpeg = (bytes: Uint8Array) =>
  bytes.length >= 4 &&
  bytes[0] === 0xff &&
  bytes[1] === 0xd8 &&
  bytes[bytes.length - 2] === 0xff &&
  bytes[bytes.length - 1] === 0xd9;

// The latest picture of a session's window. Helper frames arrive as JPEG bytes and are
// base64 encoded only when a reader actually takes the picture, once per frame.
export class FrameCache {
  private bytes: Buffer | null = null;
  private encoded: string | null = null;
  // When the picture was captured, in epoch milliseconds.
  at: number | null = null;

  get available() {
    return this.bytes !== null || this.encoded !== null;
  }
  clear() {
    this.bytes = null;
    this.encoded = null;
  }
  get base64(): string | null {
    if (this.encoded === null && this.bytes) this.encoded = this.bytes.toString("base64");
    return this.encoded;
  }
  // Takes a capture reply: JPEG `bytes`, or base64 `data` from a CDP runtime or an older
  // helper. Returns whether the picture differs from the one held.
  accept(value: Record<string, unknown>): boolean {
    const at = number(value.at) || Date.now();
    const raw = value.bytes;
    if (raw instanceof Uint8Array) {
      if (raw.length > MAX_FRAME_BYTES || !isJpeg(raw))
        throw externalDebugFailure("too_large", "The window frame is too large or not a JPEG.");
      const bytes = Buffer.isBuffer(raw)
        ? raw
        : Buffer.from(raw.buffer, raw.byteOffset, raw.length);
      const changed = this.bytes ? !this.bytes.equals(bytes) : true;
      this.bytes = bytes;
      if (changed) this.encoded = null;
      this.at = at;
      return changed;
    }
    const image = string(value.data);
    if (!image || image.length > MAX_FRAME_BASE64 || !/^[A-Za-z0-9+/=]+$/.test(image))
      throw externalDebugFailure("too_large", "The window frame is missing or too large.");
    const changed = image !== this.base64;
    this.bytes = null;
    this.encoded = image;
    this.at = at;
    return changed;
  }
}
