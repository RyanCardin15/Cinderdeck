// oxlint-disable effecttsgo/node-builtin-import -- Runs in the isolated worker, before an Effect runtime exists.
/**
 * Window pixels and the text in them. macOS 26 lets one process per executable capture at a time:
 * while it lives, a capture from a second one never returns. So the driver keeps one worker for
 * this, and every other worker asks it instead of capturing.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { MacNative } from "./macNative.ts";
import type { WorkerRequest, WorkerResponse } from "./protocol.ts";
import { recognizeText, type SeenText } from "./visionText.ts";

export type PixelRequest = Extract<WorkerRequest, { kind: "pixels" }>;
export type Camera = (request: PixelRequest) => Promise<WorkerResponse>;
export type OwnCamera = {
  readonly take: Camera;
  /** Ends a capture command that would otherwise outlive this process. */
  readonly stop: () => void;
};

/** A good capture takes 8-130 ms; a stalled one never returns. */
const STALLED_MS = 500;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_LINES = 1_000;
const MAX_READ_AREAS = 32;

const captureFileName = (pid: number, windowId: number) => `t3-computer-${pid}-${windowId}.png`;

export function makeCamera(
  native: Pick<
    MacNative,
    "windowImage" | "imageFromPng" | "encodeImage" | "drawnRegions" | "canCaptureScreen"
  >,
  recognize: typeof recognizeText = recognizeText,
): OwnCamera {
  let stopped = false;
  const commands = new Map<string, NodeChildProcess.ChildProcess>();
  // What was read last in an area whose pixels have not changed since.
  const read = new Map<string, readonly SeenText[]>();
  // A stalled call holds its thread for good, so this process does not try again.
  let stalled = false;
  const capture = async (windowId: number) => {
    if (!stalled) {
      const image = await native.windowImage(windowId, STALLED_MS);
      if (image !== "stalled") return image;
      stalled = true;
    }
    const file = NodePath.join(NodeOS.tmpdir(), captureFileName(process.pid, windowId));
    if (stopped) return undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const command = NodeChildProcess.execFile(
          "/usr/sbin/screencapture",
          ["-x", "-o", "-t", "png", `-l${windowId}`, file],
          { timeout: 5_000, killSignal: "SIGKILL" },
          (error) => (error ? reject(error) : resolve()),
        );
        commands.set(file, command);
      });
      return native.imageFromPng(await NodeFSP.readFile(file));
    } finally {
      commands.delete(file);
      await NodeFSP.rm(file, { force: true });
    }
  };
  const failed = (): WorkerResponse => ({
    ok: false,
    code: "failed",
    // The driver replaces a stalled camera, as only a new process can capture again.
    detail: { stage: "capture", reason: stalled ? "timeout" : "native_error" },
  });
  const take: Camera = async (request) => {
    if (!native.canCaptureScreen())
      return {
        ok: false,
        code: "permissions",
        detail: { stage: "capture", reason: "screen_recording_permission" },
      };
    const image = await capture(request.windowId).catch(() => undefined);
    if (!image) return failed();
    try {
      const encoded = request.image && (await native.encodeImage(image.ref, request.image));
      if (request.image && (!encoded || encoded.data.length > MAX_IMAGE_BYTES)) return failed();
      const lines = [];
      if (request.text)
        for (const { region, mark } of native.drawnRegions(image.ref, request.text)) {
          const key =
            mark &&
            [request.windowId, mark, region.x, region.y, region.width, region.height].join();
          const seen = (key && read.get(key)) || (await recognize(image.ref, { region }));
          lines.push(...seen);
          if (!key) continue;
          read.delete(key);
          read.set(key, seen);
          if (read.size > MAX_READ_AREAS) read.delete(read.keys().next().value!);
        }
      return {
        ok: true,
        pixels: {
          ...(encoded ? { image: { ...encoded, data: encoded.data.toString("base64") } } : {}),
          ...(request.text ? { lines: lines.slice(0, MAX_LINES) } : {}),
          ...(stalled ? { stalled: true as const } : {}),
        },
      };
    } catch {
      return failed();
    } finally {
      image.release();
    }
  };
  const stop = () => {
    stopped = true;
    for (const [file, command] of commands) {
      // One that lingers after a polite request would write its file later.
      command.kill("SIGKILL");
      NodeFS.rmSync(file, { force: true });
    }
  };
  return { take, stop };
}
