/**
 * Text that an app draws without exposing it to accessibility (canvases, games, remote desktops),
 * read on this Mac with Apple's Vision framework. Nothing leaves the machine.
 */
import type * as Koffi from "koffi";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";

const requireNative = NodeModule.createRequire(import.meta.url);

export type Box = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};
/** One recognized line and its box, in the unit square of the recognized image, from its top left. */
export type SeenText = { readonly text: string; readonly box: Box };
type Ref = object;

/** Below this, a line is more often a misread icon or texture than text. */
const MIN_CONFIDENCE = 0.45;

function createRecognizer() {
  const koffi = requireNative("koffi") as typeof Koffi;
  const objc = koffi.load("/usr/lib/libobjc.A.dylib");
  koffi.load("/System/Library/Frameworks/Foundation.framework/Foundation");
  koffi.load("/System/Library/Frameworks/Vision.framework/Vision");
  const Rect = koffi.struct({ x: "double", y: "double", width: "double", height: "double" });
  const getClass = objc.func("objc_getClass", "void *", ["str"]) as (name: string) => Ref;
  const registerName = objc.func("sel_registerName", "void *", ["str"]) as (name: string) => Ref;
  // objc_msgSend has the signature of the method it calls, so each shape is its own binding.
  const send = (result: string | Koffi.TypeObject, ...args: Array<string | Koffi.TypeObject>) =>
    objc.func("objc_msgSend", result, ["void *", "void *", ...args]) as Koffi.KoffiFunc<
      (...values: unknown[]) => unknown
    >;
  const object = send("void *") as unknown as (target: Ref, selector: Ref) => Ref | null;
  const objectWithObject = send("void *", "void *") as unknown as (
    target: Ref,
    selector: Ref,
    value: Ref,
  ) => Ref;
  const objectWithIndex = send("void *", "uint64_t") as unknown as (
    target: Ref,
    selector: Ref,
    index: number,
  ) => Ref | null;
  const initImage = send("void *", "void *", "void *") as unknown as (
    target: Ref,
    selector: Ref,
    image: Ref,
    options: Ref,
  ) => Ref;
  const setInteger = send("void", "int64_t") as unknown as (t: Ref, s: Ref, v: number) => void;
  const setBoolean = send("void", "bool") as unknown as (t: Ref, s: Ref, v: boolean) => void;
  const setRect = send("void", Rect) as unknown as (t: Ref, s: Ref, v: Box) => void;
  const unsigned = send("uint64_t") as unknown as (t: Ref, s: Ref) => number | bigint;
  const float = send("float") as unknown as (t: Ref, s: Ref) => number;
  const utf8 = send("str") as unknown as (t: Ref, s: Ref) => string | null;
  // x86_64 returns a CGRect through memory, which is a separate entry point there.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The worker has no Effect runtime.
  const boxOf = objc.func(process.arch === "x64" ? "objc_msgSend_stret" : "objc_msgSend", Rect, [
    "void *",
    "void *",
  ]) as (target: Ref, selector: Ref) => Box;
  const perform = send("bool", "void *", "void *");

  const selectors = new Map<string, Ref>();
  const sel = (name: string) => {
    const known = selectors.get(name);
    if (known) return known;
    const created = registerName(name);
    selectors.set(name, created);
    return created;
  };
  const make = (name: string) => object(object(getClass(name), sel("alloc"))!, sel("init"))!;

  /**
   * Reads the text in `region` of a CGImage, or in all of it. Fast reading takes about a quarter of
   * the time and confuses similar characters, so it is only for finding where text is.
   */
  return async (
    image: Ref,
    options: { readonly region?: Box | undefined; readonly fast?: boolean } = {},
  ): Promise<SeenText[]> => {
    const request = make("VNRecognizeTextRequest");
    let handler: Ref | undefined;
    let requests: Ref | undefined;
    try {
      // VNRequestTextRecognitionLevel: 0 is accurate, 1 is fast.
      setInteger(request, sel("setRecognitionLevel:"), options.fast ? 1 : 0);
      // Correction rewrites labels, codes and names into dictionary words, and doubles the time.
      setBoolean(request, sel("setUsesLanguageCorrection:"), false);
      // Without this only Latin text is read. macOS 13 (Darwin 22) added it.
      if (Number.parseInt(NodeOS.release(), 10) >= 22)
        setBoolean(request, sel("setAutomaticallyDetectsLanguage:"), true);
      const region = options.region ?? { x: 0, y: 0, width: 1, height: 1 };
      // Vision measures from the bottom left.
      setRect(request, sel("setRegionOfInterest:"), {
        ...region,
        y: Math.max(0, 1 - region.y - region.height),
      });
      const noOptions = make("NSDictionary");
      handler = initImage(
        object(getClass("VNImageRequestHandler"), sel("alloc"))!,
        sel("initWithCGImage:options:"),
        image,
        noOptions,
      );
      object(noOptions, sel("release"));
      requests = make("NSMutableArray");
      objectWithObject(requests, sel("addObject:"), request);
      // Off the JS thread, so the focus guard keeps its 50 ms watch.
      const done = await new Promise<boolean>((resolve, reject) => {
        perform.async(
          handler,
          sel("performRequests:error:"),
          requests,
          null,
          (error: unknown, result: unknown) => {
            if (error) reject(error);
            else resolve(result === true);
          },
        );
      });
      if (!done) return [];
      const pool = make("NSAutoreleasePool");
      try {
        const results = object(request, sel("results"));
        const count = results ? Number(unsigned(results, sel("count"))) : 0;
        const seen: SeenText[] = [];
        for (let index = 0; index < count; index++) {
          const line = objectWithIndex(results!, sel("objectAtIndex:"), index);
          const best =
            line && object(objectWithIndex(line, sel("topCandidates:"), 1)!, sel("firstObject"));
          if (!line || !best || float(best, sel("confidence")) < MIN_CONFIDENCE) continue;
          const text = utf8(object(best, sel("string"))!, sel("UTF8String"))?.trim();
          if (!text) continue;
          // Boxes are relative to the region, as the region is to the image.
          const box = boxOf(line, sel("boundingBox"));
          seen.push({
            text,
            box: {
              x: region.x + box.x * region.width,
              y: region.y + (1 - box.y - box.height) * region.height,
              width: box.width * region.width,
              height: box.height * region.height,
            },
          });
        }
        return seen;
      } finally {
        object(pool, sel("drain"));
      }
    } finally {
      for (const owned of [requests, handler, request]) if (owned) object(owned, sel("release"));
    }
  };
}

let recognizer: ReturnType<typeof createRecognizer> | undefined;
/** Loading Vision takes time, so it waits until an app first needs it. */
export const recognizeText = (
  ...args: Parameters<ReturnType<typeof createRecognizer>>
): Promise<SeenText[]> => (recognizer ??= createRecognizer())(...args);

const COLUMNS = 32;
const ROWS = 24;
/** Smaller gaps are margins, spacing and an app's empty space. */
const MIN_BLIND_SHARE = 0.25;

/**
 * Large areas of `window` that no accessibility element covers, where an app may draw its own
 * content. `covered` holds the elements that show something, not the containers around them.
 */
export function blindRegions(window: Box, covered: readonly Box[]): Box[] {
  if (window.width < 1 || window.height < 1) return [];
  const taken = new Uint8Array(COLUMNS * ROWS);
  const column = (x: number) => ((x - window.x) / window.width) * COLUMNS;
  const row = (y: number) => ((y - window.y) / window.height) * ROWS;
  for (const box of covered) {
    const left = Math.max(0, Math.floor(column(box.x)));
    const right = Math.min(COLUMNS, Math.ceil(column(box.x + box.width)));
    const top = Math.max(0, Math.floor(row(box.y)));
    const bottom = Math.min(ROWS, Math.ceil(row(box.y + box.height)));
    for (let y = top; y < bottom; y++)
      taken.fill(1, y * COLUMNS + left, y * COLUMNS + Math.max(left, right));
  }
  const regions: Box[] = [];
  for (let start = 0; start < taken.length; start++) {
    if (taken[start]) continue;
    taken[start] = 1;
    const open = [start];
    let cells = 0;
    let [left, top, right, bottom] = [COLUMNS, ROWS, 0, 0];
    while (open.length) {
      const cell = open.pop()!;
      const x = cell % COLUMNS;
      const y = (cell - x) / COLUMNS;
      cells++;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
      for (const next of [
        x > 0 ? cell - 1 : -1,
        x < COLUMNS - 1 ? cell + 1 : -1,
        y > 0 ? cell - COLUMNS : -1,
        y < ROWS - 1 ? cell + COLUMNS : -1,
      ])
        if (next >= 0 && !taken[next]) {
          taken[next] = 1;
          open.push(next);
        }
    }
    if (cells < MIN_BLIND_SHARE * COLUMNS * ROWS) continue;
    regions.push({
      x: window.x + (left / COLUMNS) * window.width,
      y: window.y + (top / ROWS) * window.height,
      width: ((right - left) / COLUMNS) * window.width,
      height: ((bottom - top) / ROWS) * window.height,
    });
  }
  return regions;
}

/** Recognized text compares without case or spacing, which recognition gets wrong most often. */
export const sameSeenText = (a: string, b: string) => {
  const plain = (text: string) => text.toLowerCase().replace(/[\s\p{P}]+/gu, "");
  const [left, right] = [plain(a), plain(b)];
  return left || right ? left === right : a.trim() !== "" && a.trim() === b.trim();
};
