// The removal card (owner 2026-12-23, after the pre-merge review of Houzs ERP
// #6778 and The Conts #1880).
//
// Until now the AI connector never removed anything at all: every delete,
// remove, leave, merge and "take the tag off" was excluded outright, and the
// one line the card produced for a removal was
//
//     tagId "t1": exists → deleted
//
// which tells the person approving it nothing about WHICH tag, what it is
// called, or what hangs off it. The owner's rule for the three systems is the
// other way round: the action is offered, and the card shows the row's OWN
// CONTENTS, field by field, so the person sees exactly what goes.
//
// Three rules hold here, and the ratchet (scripts/smoke-mcp-removal.mjs) pins
// each of them:
//
//   1. A removal is never proposed without the record actually read, as the
//      person, from its own page. No row read, no removal: the proposal is
//      refused, never waved through with "Houzs Connect has no read for this
//      record" (defect 2 of the Houzs review, in its Connect shape).
//   2. The card lists every own field of the row that was read, each marked
//      (removed) or — for a removal that takes only part of the record —
//      (stays), so "part of it" can never read as "all of it" (defect 1).
//   3. Whether an action REMOVES ROWS is decided by what its handler does
//      (scripts/lib/customer-reach.mjs deletesOf), not by whether its id or
//      path happens to contain the word "delete" (defect 4): an action called
//      toggle_… or save_… that deletes rows needs a removal card just the same.

import { label, say } from "./words";
import { stageLine, tagEffect } from "@/lib/automation/stages";
import type { Changes, WriteEntry } from "./write-catalog";

/** How a removal is shown and how far it goes. */
export type RemovalRule = {
  /** What goes, in the person's words: "the tag, and every contact and chat it is on". */
  what: string;
  /**
   * Set when the action removes only PART of the record and the record itself
   * stays: the words for what stays ("the contact itself stays in Houzs
   * Connect"). The row's fields are then marked (stays), not (removed).
   */
  part?: string;
  /** "none" = nothing brings it back; otherwise how it is undone, in words. */
  undo: "none" | string;
  /**
   * Set when ONE entry both adds and removes (taking a tag off a chat is the
   * same server action as putting one on, with one key flipped). The card is a
   * removal card only when the change carries this key with this value; any
   * other change goes through the ordinary before → after diff.
   */
  when?: { key: string; value: unknown };
  /**
   * The row field whose value the person must TYPE on the Approve page before
   * Approve is enabled. For the removals that cannot be undone and take other
   * records with them (a contact with its chats, a template at Meta).
   */
  typed?: string;
};

/** Is this change, on this entry, a removal? */
export function isRemoval(e: { removal?: RemovalRule; body?: Record<string, string> }, changes: Changes): boolean {
  const r = e.removal;
  if (!r) return false;
  if (!r.when) return true;
  return (changes as Record<string, unknown>)[r.when.key] === r.when.value;
}

const s = (v: unknown): string => (v === undefined || v === null ? "" : v instanceof Date ? v.toISOString() : String(v));

/** One value as the card prints it. */
function show(v: unknown): string {
  if (v === undefined) return "(not shown)";
  if (v === null || v === "") return "(empty)";
  if (Array.isArray(v)) return v.length ? v.map((x) => s(typeof x === "object" ? JSON.stringify(x) : x)).join(", ") : "(none)";
  if (typeof v === "object") return JSON.stringify(v);
  return typeof v === "string" ? `"${v}"` : String(v);
}

/** Fields of a read row that say nothing to the person approving (ids, internals). */
const SKIP = /^(companyId|company_id|createdAt|updatedAt|__|_)/;

/**
 * The card for a removal: a first line naming what goes and whether it can be
 * undone, then the row's own fields, then what the action sends.
 *
 * `before` is the row as `readBefore` read it. It is REQUIRED: see rule 1.
 */
export function removalLines(
  e: WriteEntry,
  changes: Changes,
  before: Record<string, unknown>,
  labels: Record<string, unknown> = {}
): string[] {
  const r = e.removal;
  if (!r || !isRemoval(e, changes)) return [];
  // The NAME of the thing being taken away, when the connector already knows it
  // (write-actions.ts resolves a tag to `add tag "VIP"`). Without it a partial
  // removal could only say "one of these goes" — see the mark below.
  const named = namedPart(changes, labels, e.target);
  // "Stays" is said once, above the list, not on every field.
  const lines = [
    `Removes: ${r.what}${named ? ` — ${named}` : ""}.`,
    r.part ? `${r.part} — only the part named above goes.` : "The record itself goes.",
    r.undo === "none" ? "This cannot be undone." : `Undo: ${r.undo}.`,
    !r.part ? "The record as Houzs Connect has it now:" : named ? "The record as Houzs Connect has it now (the rest stays):" : "The record as Houzs Connect has it now (all of it stays, apart from the part named above):",
  ];
  const empty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);
  const own = Object.entries(before).filter(([k, v]) => !SKIP.test(k) && !/^id$|Id$|_id$/.test(k) && !empty(v));
  if (!own.length) lines.push("(the record was read but has no fields to show)");
  for (const [k, v] of own) lines.push(`${label(k)}: ${say(v, k)}${mark(r, named, v)}`);
  // What the action SENDS beyond the record's own id: a merge's "into", a
  // member's email. Hidden in a plain diff, and the person must see it. A raw
  // id says nothing, so the connector's own label for that key wins.
  const sent = Object.entries(changes).filter(([k]) => k !== e.target && k !== r.when?.key); // the switch itself is what the first line says
  for (const [k, v] of sent) lines.push(`Also: ${label(k)}: ${labels[k] === undefined ? say(v, k) : s(labels[k])}`);
  const typed = typedConfirmation(e, before, changes);
  if (typed) lines.push(`To approve this you must type the ${label(typed.field).toLowerCase()} (${say(typed.value)}) on the AI actions page.`);
  return lines;
}

/** The name inside a connector label (`add tag "VIP"` → `"VIP"`), or null. */
function namedPart(changes: Changes, labels: Record<string, unknown>, target?: string): string | null {
  for (const [k, v] of Object.entries(labels)) {
    if (k === target) continue;
    if (!(k in changes)) continue;
    const m = /"([^"]+)"/.exec(s(v));
    if (m) return `"${m[1]}"`;
  }
  return null;
}

/**
 * What is said after one field of the read row. A whole-record removal: every field goes. A PARTIAL removal takes
 * something that is usually one entry inside a field (a tag inside `tags`), so the field holding it says so.
 */
function mark(r: RemovalRule, named: string | null, v: unknown): string {
  if (!r.part) return " (removed)";
  if (!named) return "";
  const needle = named.slice(1, -1);
  const holds = Array.isArray(v)
    ? v.some((x) => s(typeof x === "object" ? JSON.stringify(x) : x) === needle)
    : show(v).includes(needle);
  return holds ? ` (the part that goes, ${named}, is in here)` : "";
}

/**
 * What putting a STAGE tag on also takes away (lib/automation/stages.ts).
 *
 * `toggle_conversation_tag` is one action for both directions, and the ADD
 * direction is not a plain add: a stage tag takes its line's other stages off
 * the customer AND off every chat they have, hands the chat to the role that
 * works that stage, and may add a watcher. None of that is in the change the AI
 * sends, so without these lines the person approves a hidden removal (the
 * reviewer's C1). Pure: the stage table is a constant, no read needed.
 */
/**
 * The words the stage lines use for the tags they take off. The Approve page
 * looks for them in the stored card (ai-actions/views.ts) to put the removal
 * banner over an ADD that removes: the approvals row keeps the card's text, not
 * the entry's removal rule.
 */
export const STAGE_REMOVAL_MARK = "TAKES THESE TAGS OFF";

export function stageSideLines(tagName: string | null | undefined): string[] {
  const name = (tagName ?? "").trim();
  if (!name) return [];
  const effect = tagEffect(name);
  const lines: string[] = [];
  if (effect.remove.length) {
    lines.push(`Putting "${name}" on also ${STAGE_REMOVAL_MARK} the customer and every chat they have: ${effect.remove.join(", ")}.`);
  }
  if (effect.owner === "none") lines.push(`"${name}" takes this chat off whoever has it now (no one is left on it).`);
  else if (effect.owner) lines.push(`"${name}" hands this chat to the ${effect.owner} account.`);
  if (effect.watcher) lines.push(`"${name}" adds the ${effect.watcher} account to this chat's members.`);
  if (stageLine(name)) lines.push(`"${name}" is a stage of the ${stageLine(name)} line, so the chat keeps only this one stage.`);
  if (lines.length) lines.push("Putting a tag on can also start an automation that messages the customer.");
  return lines;
}

/**
 * Rule 1: a removal with no record read is never proposed. `path` is the read
 * the catalogue planned (null when the entry has no read, or its id was
 * missing), `view` the row it produced.
 */
export function removalReadRefusal(e: WriteEntry, changes: Changes, path: string | null, view: Record<string, unknown> | null): string | null {
  if (!isRemoval(e, changes)) return null;
  if (!path) {
    return "Not done: this removes something, and there is no page the connector can read first to show it to you. Do it in Houzs Connect.";
  }
  if (!view) {
    return "Not done: this removes something and the record could not be read, so there is nothing to show you. Nothing was changed.";
  }
  // A removal that is only safe behind a typed confirmation is not proposed at
  // all when the record's own field is empty: with nothing to type, both the
  // server gate (ai-drafts.ts) and the disabled button fall away and the worst
  // removals in the catalogue would go on one click (the reviewer's C2).
  const field = e.removal?.typed;
  if (field && !s(view[field]).trim()) {
    return `Not done: this is approved by typing the record's ${label(field).toLowerCase()} back, and this record has none, so there is nothing to type. Do it in Houzs Connect.`;
  }
  return null;
}

/**
 * What the person must TYPE on the Approve page before Approve does anything,
 * or null when the action needs no typing.
 *
 * This is the last gate on a removal that cannot be undone and takes other
 * records with it (a contact with its chats, messages and payments; a template
 * at Meta). The value is the record's OWN field as it was read — the person has
 * to look at the card and copy it, so a mis-aimed removal cannot be approved by
 * one reflex click. It is checked on the server (ai-drafts.ts decideAction);
 * the disabled button is only the courtesy.
 */
export function typedConfirmation(e: WriteEntry, before: Record<string, unknown> | null, changes: Changes = {}): { field: string; value: string } | null {
  const field = e.removal?.typed;
  if (!field || !isRemoval(e, changes)) return null;
  const value = s(before?.[field]).trim();
  return value ? { field, value } : null;
}
