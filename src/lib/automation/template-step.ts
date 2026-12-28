// The "Send template" step as data: what it holds, and what choosing a template,
// filling a blank or a change of buttons does to it and to the lines behind it.
//
// A step without a template sent an empty text, WhatsApp refused it, and nobody was
// told: a weekly update never reached its customers. So the builder's
// panel (TemplateStepPanel.tsx), the warnings (automations/copy.ts), publishing
// (automations/actions.ts) and the engine all ask this file.
//
// Pure: no React, no words, no database. Pinned by scripts/smoke-template-step.mjs.

import { BUILT_IN_FIELDS, applyParams, paramCount, type VarBinding } from "./vars";
import type { FlowButton, FlowGraph } from "./types";

/** The fields of the step the engine reads (engine.ts, case "send_template"). */
export type TemplateStep = {
  templateName?: string;
  templateLang?: string;
  /** One per {{n}}, in order: "{full_name}" or fixed text; "" while nothing is chosen. */
  templateParams?: string[];
  /** The same message in words, kept in the chat when the approved wording cannot be read. */
  message?: string;
  /** The template's quick replies: with any, the run waits for a tap. */
  buttons?: FlowButton[];
};

/** An approved template, as the panel offers it. */
export type TemplateChoice = {
  name: string;
  language: string;
  category: string;
  header: string;
  headerFormat: string | null;
  /** A picture, PDF or video on top, and no file to attach: WhatsApp refuses the send. */
  headerFileMissing: boolean;
  body: string;
  footer: string;
  /** Every button on it, for the preview. */
  buttons: string[];
  /** The buttons whose tap comes back as an answer. */
  quickReplies: string[];
  /** Whose wording it is. `label` is that company's name; none for a shared one. */
  owner: { kind: "mine" | "shared" | "other"; label: string | null };
  /** WhatsApp wants something with every send that Connect does not give. */
  unsendable: boolean;
  /** Where each {{n}} comes from by default (template_binding). */
  bindings: VarBinding[];
};

/** Has somebody chosen a template on this step? */
export function hasTemplate(data: { templateName?: unknown } | null | undefined): boolean {
  return typeof data?.templateName === "string" && data.templateName.trim() !== "";
}

/** The "Send template" steps nobody chose a template on; a flow with one is not published. */
export function stepsWithoutTemplate(graph: FlowGraph): string[] {
  return graph.nodes.filter((n) => n.type === "send_template" && !hasTemplate(n.data)).map((n) => n.id);
}

// ───────────────────────────── the blanks ─────────────────────────────

const BUILT_IN = new Set(BUILT_IN_FIELDS.map((f) => f.key));
/** A whole "{key}" or "{{key}}", the way vars.ts reads one inside a text. */
const ONE_FIELD = /^\{\{?\s*([a-zA-Z0-9_]+)\s*\}?\}$/;
/** What a blank with nothing in it sends (vars.ts cleanParam). */
const DASH = "-";

/** A stored parameter as the choice it stands for; undefined while nothing is chosen. */
export function bindingFromParam(index: number, param: string | undefined): VarBinding | undefined {
  if (!param) return undefined;
  const key = ONE_FIELD.exec(param)?.[1];
  // Words around a field ("Hi {full_name}") are filled in too, but only typed text says that.
  if (!key) return { index, source: "literal", value: param };
  return { index, source: BUILT_IN.has(key) ? "builtin" : "field", key };
}

/** The choice as the engine reads it. */
export function paramFromBinding(b: VarBinding | null | undefined): string {
  if (b?.source === "literal") return b.value ?? "";
  return b?.key ? `{${b.key}}` : "";
}

const isBlank = (param: string | undefined) => !param || param.trim() === "";

/** Is a template chosen here while one of its blanks still has nothing in it? */
export function hasEmptyBlank(data: TemplateStep): boolean {
  return hasTemplate(data) && !!data.templateParams?.some(isBlank);
}

/** The blanks of this wording that would go out as a dash. */
export function emptyBlanks(data: TemplateStep, body: string): number[] {
  return Array.from({ length: paramCount(body) }, (_, i) => i + 1).filter((n) => isBlank(data.templateParams?.[n - 1]));
}

const wording = (body: string, params: string[]) => applyParams(body, params.map((p) => (isBlank(p) ? DASH : p)));

// ───────────────────────────── changing the step ─────────────────────────────

/**
 * Put this template on the step. Its blanks take what was already put in them here
 * (`filled`), and the mapping saved on the Templates page for the rest.
 */
export function chooseTemplate<D extends TemplateStep>(data: D, t: TemplateChoice, filled: string[] = []): D {
  const saved = new Map(t.bindings.map((b) => [b.index, b]));
  const params = Array.from({ length: paramCount(t.body) }, (_, i) => filled[i] || paramFromBinding(saved.get(i + 1)));
  const next: D = {
    ...data,
    templateName: t.name,
    templateLang: t.language,
    templateParams: params,
    message: wording(t.body, params),
  };
  // A tap comes back as the button's own words, so the words are the id.
  if (t.quickReplies.length) next.buttons = t.quickReplies.map((text) => ({ id: text, label: text }));
  else delete next.buttons;
  return next;
}

/** Fill one blank; the others stay as they are. */
export function setTemplateParam<D extends TemplateStep>(data: D, body: string, index: number, param: string): D {
  const params = Array.from({ length: paramCount(body) }, (_, i) => (i === index - 1 ? param : (data.templateParams?.[i] ?? "")));
  return { ...data, templateParams: params, message: wording(body, params) };
}

export const buttonIds = (data: TemplateStep): string[] => (data.buttons ?? []).map((b) => b.id);

/** What the template asks for today that this step was not saved with, or null. */
export function outOfStep(data: TemplateStep, t: TemplateChoice): { buttons: boolean; blanks: boolean } | null {
  const now = new Set(t.quickReplies);
  const saved = new Set(buttonIds(data));
  const buttons = now.size !== saved.size || [...now].some((b) => !saved.has(b));
  const blanks = (data.templateParams?.length ?? 0) !== paramCount(t.body);
  return buttons || blanks ? { buttons, blanks } : null;
}

// ───────────────────────────── the lines behind the step ─────────────────────────────

/** A line that leaves the step, as far as this file cares. */
type Line = { sourceHandle?: string | null; target: string };

/** The way out that belongs to no button. */
const isPlain = (handle: string | null | undefined) => !handle || handle === "out" || handle === "default";

export type LineChange = { kind: "moved"; to: string } | { kind: "removed"; from: string[] };

/**
 * The step's lines after its buttons changed from `before` to `after`.
 *
 * - It had none: the step now waits for a tap, and a line that belongs to no button is
 *   never followed (engine.ts resumeRun). It moves to the first button without one.
 * - It has none any more: every line belonged to a button nobody can tap, and the engine
 *   would follow the first of them unasked. They go; which step comes next is a person's choice.
 * - Other buttons: every line stays. A customer may still tap a button on a message they
 *   got before the change, and that line is how their answer is dealt with.
 */
export function moveLines<L extends Line>(lines: L[], before: string[], after: string[]): { lines: L[]; change: LineChange | null } {
  if (!before.length && after.length) {
    const plain = lines.find((l) => isPlain(l.sourceHandle));
    const free = after.find((b) => !lines.some((l) => l.sourceHandle === b));
    if (!plain || !free) return { lines, change: null };
    return { lines: lines.map((l) => (l === plain ? { ...l, sourceHandle: free } : l)), change: { kind: "moved", to: free } };
  }
  if (before.length && !after.length) {
    const gone = lines.filter((l) => !isPlain(l.sourceHandle));
    if (!gone.length) return { lines, change: null };
    return {
      lines: lines.filter((l) => !gone.includes(l)),
      change: { kind: "removed", from: [...new Set(gone.map((l) => l.sourceHandle as string))] },
    };
  }
  return { lines, change: null };
}

// ───────────────────────────── one template after another ─────────────────────────────

/** The step and the lines that leave it. */
type StepNow<D, L> = { data: D; lines: L[] };

/** What is remembered of a step while templates are tried on it. */
export type Tried<D, L> = {
  /** By template name: what was in its blanks when it was last on the step. */
  filled: Record<string, string[]>;
  /** The step before the first choice, what the last one did to its lines, and how it left them. */
  before: (StepNow<D, L> & { change: LineChange | null; after: string }) | null;
};

const mark = ({ data, lines }: StepNow<TemplateStep, Line>) =>
  JSON.stringify([data.templateName, data.templateLang, lines.map((l) => [l.sourceHandle, l.target])]);

/** What was there before the first choice; null once somebody changed a line by hand, which going back would undo too. */
export function wayBack<D extends TemplateStep, L extends Line>(now: StepNow<D, L>, tried: Tried<D, L> | undefined) {
  return tried?.before?.after === mark(now) ? tried.before : null;
}

/**
 * Put this template on the step, and its lines in step with the buttons.
 *
 * People try one template after another. Every choice starts from what was there before
 * the first: the second one would otherwise take away for good a line the first had only
 * moved, and undo would no longer lead back to the start. Choosing the first template
 * again is the same as undo.
 */
export function replaceTemplate<D extends TemplateStep, L extends Line>(
  now: StepNow<D, L>,
  t: TemplateChoice,
  tried: Tried<D, L> | undefined
): StepNow<D, L> & { tried: Tried<D, L> } {
  const before = wayBack(now, tried);
  const from = before ?? now;
  const filled = { ...tried?.filled, ...(now.data.templateName ? { [now.data.templateName]: now.data.templateParams ?? [] } : {}) };
  const first = from.data.templateName === t.name && (from.data.templateLang ?? "en") === t.language;
  const untouched = JSON.stringify(filled[t.name]) === JSON.stringify(from.data.templateParams ?? []);
  const data = before && first && untouched ? before.data : chooseTemplate(now.data, t, filled[t.name]);
  const { lines, change } = moveLines(from.lines, buttonIds(from.data), buttonIds(data));
  return {
    data,
    lines,
    tried: { filled, before: first && !change ? null : { data: from.data, lines: from.lines, change, after: mark({ data, lines }) } },
  };
}

/** One way out of the step. `kind`: a button on the template, a button it no longer has, or neither. */
export type StepExit = { id: string; label: string; kind: "button" | "old" | "plain" };

/**
 * The ways out to draw: one per button, plus any a saved line still uses. Null for a
 * step with a single plain way out, drawn like any other step.
 */
export function stepExits(data: TemplateStep, used: (string | null | undefined)[]): StepExit[] | null {
  const buttons: StepExit[] = (data.buttons ?? []).map((b) => ({ id: b.id, label: b.label || b.id, kind: "button" }));
  const known = new Set(buttons.map((b) => b.id));
  const rest: StepExit[] = [...new Set(used.map((h) => h || "out"))]
    .filter((h) => !known.has(h))
    .map((h) => (isPlain(h) ? { id: h, label: "", kind: "plain" } : { id: h, label: h, kind: "old" }));
  if (!buttons.length) {
    if (rest.every((r) => r.id === "out")) return null;
    if (!rest.some((r) => r.id === "out")) rest.unshift({ id: "out", label: "", kind: "plain" });
  }
  return [...buttons, ...rest];
}
