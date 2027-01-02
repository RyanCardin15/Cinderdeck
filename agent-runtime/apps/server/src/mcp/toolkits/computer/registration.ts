import type { McpSchema } from "effect/ai";
import type * as ComputerUse from "../../../computerUse/ComputerUse.ts";
import type { NativeSnapshot } from "../../../computerUse/protocol.ts";
import { changeLines, formatChanges, formatSnapshot } from "../../../computerUse/snapshotTree.ts";

type Content = McpSchema.CallToolResult["content"][number];

interface ComputerToolContent {
  readonly content: Content[];
  readonly isError: boolean;
}

const imagePart = (image: NativeSnapshot["image"] | undefined): Content[] => {
  if (!image) return [];
  const bytes = Buffer.from(image.data, "base64");
  return [
    {
      type: "image",
      data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      mimeType: image.mimeType,
    },
  ];
};
const imageContent = (observation: ComputerUse.Observation): Content[] =>
  imagePart(observation.image);
const SENT_BACK = "The app came forward on its own and was sent back; the user's app is in front.";
// macOS fires hover tracking (NSTrackingArea) only for the window under the real pointer, so
// posted moves never reach it; Chromium and most controls depend on it.
const UNSEEN_HOVER =
  "Nothing changed after the hover. A background hover reaches only apps that accept posted pointer moves; Chrome, Electron apps and most Mac controls show hover effects only under the user's real pointer. To reveal a hover-only control, click the hover area if a click there is harmless, or use foreground: true while the app is in front.";

const FEW_CONTROLS =
  "This app shows few accessible controls, so its window image is attached. Act at x, y of that image, or on a listed seen_text ref.";
/** What waiting for the app after a batch showed, when it is not a plain change. */
const SETTLED: Partial<Record<NonNullable<NativeSnapshot["settled"]>, string>> = {
  unchanged:
    "The steps were delivered, but no element changed within 1 s of the last one. Do not repeat them; if the app is slow, wait_for what you expect.",
  changing:
    "The app was still changing when this was read: wait_for what you expect, or take another snapshot.",
};

const ELSEWHERE =
  "The app changed outside what this snapshot lists, which keeps the query, roles or root of the one you passed. Take an unfiltered computer_snapshot to see it.";
const ALREADY_FRESH = "The snapshot below was taken after this failure; use its snapshotId.";

const observationContent = (observation: ComputerUse.Observation): Content[] => [
  {
    type: "text",
    text: [
      ...(observation.sentBack ? [SENT_BACK] : []),
      ...(observation.autoImage ? [FEW_CONTROLS] : []),
      formatSnapshot(observation, observation.snapshotId),
    ].join("\n"),
  },
  ...imageContent(observation),
];

/**
 * Only what changed since `before`, unless the whole tree was asked for or is shorter.
 * Avoids formatting the entire snapshot string when a provable lower bound on the full
 * tree length already exceeds `changes.length`.
 */
function afterBatch(
  snapshot: ComputerUse.Observation,
  before: NativeSnapshot | undefined,
  full: boolean,
  precomputedChanges?: readonly string[],
) {
  if (full || !before) return formatSnapshot(snapshot, snapshot.snapshotId);
  const changes = formatChanges(before, snapshot, snapshot.snapshotId, precomputedChanges);
  // Header is identical in both outputs; compare only the body after the first newline.
  const firstNewline = changes.indexOf("\n");
  const changesExtra = firstNewline >= 0 ? changes.length - firstNewline : 0;
  let minWholeExtra = snapshot.menus?.length ? 8 + snapshot.menus.join(" | ").length : 0;
  const elements = snapshot.elements;
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i]!;
    // Minimum formatted line length: "\n" + "[ref] " + role + optional ' "name"'
    minWholeExtra += 1 + 4 + el.role.length + (el.name ? Math.min(el.name.length, 160) + 3 : 0);
    if (minWholeExtra > changesExtra) return changes;
  }
  const whole = formatSnapshot(snapshot, snapshot.snapshotId);
  return changes.length < whole.length ? changes : whole;
}

/** One line per completed step, then why the batch stopped, then the app as it is now. */
function actionContent(result: ComputerUse.ActResult, full: boolean): Content[] {
  const lines = [
    `Completed ${result.completed.length} of ${result.total} steps${
      result.completed.length ? ` (${result.completed.join(", ")})` : ""
    }.`,
    ...(result.sentBack ? [SENT_BACK] : []),
    ...(result.notes ?? []),
  ];
  if (result.error)
    lines.push(
      `Step ${result.completed.length + 1} stopped the batch: ${result.error.message}${
        result.snapshot && /fresh/.test(result.error.message) ? ` ${ALREADY_FRESH}` : ""
      }`,
    );
  if (result.snapshotError) lines.push(`No fresh snapshot: ${result.snapshotError.message}`);
  const changes =
    result.before && result.snapshot && (!full || result.postedHover)
      ? changeLines(result.before, result.snapshot)
      : undefined;
  const settled = result.snapshot?.settled && SETTLED[result.snapshot.settled];
  if (result.postedHover && changes?.length === 0) lines.push(UNSEEN_HOVER);
  else if (settled) lines.push(settled);
  else if (result.filtered && result.snapshot?.settled === "changed" && changes?.length === 0)
    lines.push(ELSEWHERE);
  if (result.snapshot?.autoImage) lines.push(FEW_CONTROLS);
  if (result.snapshot) {
    return [
      {
        type: "text",
        text: `${lines.join("\n")}\n\n${afterBatch(result.snapshot, result.before, full, changes)}`,
      },
      ...imageContent(result.snapshot),
    ];
  }
  if (result.snapshotId) {
    lines.push(`snapshotId=${result.snapshotId} (snapshot skipped)`);
  }
  if (result.image)
    lines.push(
      `The image is ${result.image.width}x${result.image.height} px: a step's x, y are its pixels.`,
    );
  return [{ type: "text", text: lines.join("\n") }, ...imagePart(result.image)];
}

/**
 * Renders a computer tool's result as text and window images. McpHttpServer
 * registers these tools, since their results are not JSON; `result` is what
 * the tool's handler in ./handlers.ts returned.
 */
export const renderComputerToolResult = (
  name: "computer_snapshot" | "computer_action" | "computer_open",
  input:
    | {
        readonly app?: string;
        readonly activate?: boolean;
        readonly fullSnapshot?: boolean;
        readonly snapshot?: "diff" | "full" | "none";
      }
    | undefined,
  result: unknown,
): ComputerToolContent => {
  switch (name) {
    case "computer_snapshot":
      return { content: observationContent(result as ComputerUse.Observation), isError: false };
    case "computer_action": {
      const acted = result as ComputerUse.ActResult;
      const full =
        input?.snapshot === "full" ||
        (input?.snapshot === undefined && input?.fullSnapshot === true);
      return {
        content: actionContent(acted, full),
        isError: acted.error !== undefined && acted.completed.length === 0,
      };
    }
    case "computer_open":
      return {
        content: [
          {
            type: "text",
            text: `Opened ${input?.app}${input?.activate ? " in front" : " in the background"}.`,
          },
          ...observationContent(result as ComputerUse.Observation),
        ],
        isError: false,
      };
  }
};
