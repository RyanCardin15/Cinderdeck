import type { ComputerAction, ComputerStep, ComputerUseError, ElementTarget } from "./protocol.ts";
import { formatElement, recordNote, sameName } from "./snapshotTree.ts";

type Wanted = {
  readonly name?: string | undefined;
  readonly role?: string | undefined;
  readonly text?: string | undefined;
};

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;
const quoted = (text: string) => JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text);

const wantedText = ({ name, role, text }: Wanted) =>
  [
    role ?? (name === undefined ? "element" : "control"),
    ...(name === undefined ? [] : [`named ${quoted(name)}`]),
    ...(text === undefined ? [] : [`showing ${quoted(text)}`]),
  ].join(" ");

const MAX_LISTED = 5;
const listed = (elements: readonly ElementTarget[]) =>
  elements
    .slice(0, MAX_LISTED)
    .map((element) => {
      const line = { ...element, depth: 0, value: null, description: null, actions: [] };
      const note = element.record && !element.context?.length;
      return `${formatElement(line)}${note ? ` ${recordNote(element.record.text)}` : ""}`;
    })
    .join("; ");

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Controls whose names share the most words with `name`, best first. */
export function similarControls(
  elements: readonly ElementTarget[],
  name: string,
): readonly ElementTarget[] {
  const wanted = new Set(words(name));
  if (wanted.size === 0) return [];
  return elements
    .flatMap((element) => {
      if (!element.name || element.role === "window") return [];
      const own = new Set(words(element.name));
      let shared = 0;
      for (const word of wanted) if (own.has(word)) shared++;
      if (shared === 0) return [];
      const control = element.editable || element.actions.includes("press") ? 0.5 : 0;
      return [{ element, score: shared / Math.max(wanted.size, own.size) + control }];
    })
    .toSorted((a, b) => b.score - a.score)
    .slice(0, MAX_LISTED)
    .map(({ element }) => element);
}

const namesakes = (elements: readonly ElementTarget[], { name, role }: Wanted) =>
  name === undefined
    ? []
    : elements.filter(
        (element) =>
          (role === undefined || element.role === role) &&
          (element.name === name || sameName(element.name, name)),
      );

const several = ({ role }: Wanted) =>
  role === undefined ? "Add role, or use a ref." : "Use a ref.";

/** What an action cannot do without, where its parameters leave that open. */
const NEEDS: Partial<Record<ComputerStep["action"], string>> = {
  scroll:
    "one target (ref, {name, role} or x, y) and deltaY or deltaX, or text to scroll to on an element; repeat only with text",
  perform: "a target and perform, one of the actions the element lists",
  press: "key, and at most a ref or {name, role} to focus first",
  type: "text, which goes to a ref, {name, role} or whatever has focus, not to x, y (click there first); clear needs a target",
  drag: "a start (ref, {name, role} or x, y) and target, where it ends",
  menu: "path, the menu titles from the menu bar down",
  wait: "ms",
  wait_for: "name, role or text to look for, without a ref or x, y",
  stage: "width, height, x, y or center, and no target",
  click: "one target: a ref, {name, role}, or x, y",
  hover: "one target: a ref, {name, role}, or x, y",
};

/** Why a batch was refused before any step ran, in terms of the step that caused it. */
export function explainRejection(
  step: ComputerStep,
  index: number,
  code: ComputerUseError["code"],
  elements: readonly ElementTarget[],
  image?: { readonly width: number; readonly height: number },
): string | undefined {
  const nothing = `Nothing ran. Step ${index + 1}:`;
  if (code === "invalid_input") {
    const needs = NEEDS[step.action];
    return needs && `${nothing} ${step.action} needs ${needs}.`;
  }
  if (code === "invalid_point" && image)
    return `${nothing} x, y must lie inside the latest image, which is ${image.width}x${image.height} px. They are pixels of that image, not the @ points of element lines.`;
  if (code !== "invalid_ref") return undefined;
  const targets: readonly (Wanted & { readonly ref?: number | undefined })[] = [
    { ref: step.ref, name: step.name, role: step.role },
    ...(step.target && !("x" in step.target) ? [step.target] : []),
  ];
  for (const target of targets) {
    if (target.ref !== undefined) {
      if (elements.some((element) => element.ref === target.ref)) continue;
      return `${nothing} ref ${target.ref} is not in this snapshot. Use a ref it lists, or {name, role}.`;
    }
    const same = namesakes(elements, target);
    if (same.length > 1)
      return `${nothing} ${same.length} elements match ${wantedText(target)}: ${listed(same)}. ${several(target)}`;
  }
  return step.ref === undefined && step.name === undefined
    ? `${nothing} ${step.action} needs a target: a ref, {name, role}, or x, y of the latest image.`
    : undefined;
}

/** Why a step stopped its batch, with what the agent can do next. `elements` is the app as it is now. */
export function explainFailure(params: {
  readonly step: ComputerStep;
  readonly action: ComputerAction;
  readonly target: ElementTarget | null;
  readonly error: ComputerUseError;
  readonly timeoutMs: number;
  readonly elements: readonly ElementTarget[];
}): string | undefined {
  const { step, action, target, error, timeoutMs, elements } = params;
  const what =
    step.name === undefined && target
      ? formatElement({ ...target, depth: 0, value: null, actions: [], bounds: null, context: [] })
      : wantedText(step);
  switch (error.detail?.reason) {
    case "target_missing": {
      if (action.kind === "drag") return "The drag's start or end is no longer there.";
      // The control of a row that is gone is not looked for by name alone.
      if (step.name === undefined || target?.record)
        return `${what} is gone. The snapshot below shows what is there now.`;
      const similar = similarControls(elements, step.name);
      return `No ${what} appeared within ${seconds(timeoutMs)}.${
        similar.length ? ` Similar now: ${listed(similar)}.` : ""
      }`;
    }
    case "target_disabled":
      return `${what} stayed disabled for ${seconds(timeoutMs)}. Something it depends on is probably missing.`;
    case "target_ambiguous": {
      const same = namesakes(elements, step);
      return `More than one ${what} is there now${same.length ? `: ${listed(same)}` : ""}. ${several(step)}`;
    }
    case "scroll_end":
      return `Nothing more scrolled into view and no ${wantedText({ text: step.text })} showed up. Try the other direction, or another scroll area.`;
    case "scroll_limit":
      return `No ${wantedText({ text: step.text })} showed up yet. Run the same scroll step again to go on.`;
    case "timeout":
      return action.kind === "wait_for"
        ? `${step.disappear ? "An" : "No"} ${wantedText(step)} ${step.disappear ? "was still there after" : "appeared within"} ${seconds(timeoutMs)}.`
        : undefined;
    default:
      return undefined;
  }
}
