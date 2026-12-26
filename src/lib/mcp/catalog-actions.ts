// The generic write path over the catalog (owner 2026-12-13), on the existing
// confirm-first framework (actions.ts store + switches, confirm_action /
// cancel_action):
//
//   list_write_actions(module?)        what this person can do now: the catalog
//                                      filtered by the switches, their modules
//                                      and the role rules the action checks.
//   propose_change(action_id, target?, changes)
//                                      switches → module → role rule → the
//                                      write fence → the record BEFORE, read
//                                      as the person (Connect's own visibility
//                                      and company scope) → ONE pending row
//                                      with the summary (before → after per
//                                      field). Writes no business data.
//   confirm_action(confirmationId)    switches → the claim (single use, in
//                                      ONE statement) → the fence
//                                      again → module → re-read BEFORE as the
//                                      person and refuse if it changed → then:
//                                      a message to a customer becomes an AI
//                                      reply draft and a HIGH-tier action an
//                                      in-app approval (lib/ai-drafts.ts):
//                                      nothing runs, nothing is sent, and no
//                                      code or phrase reaches the AI; a normal
//                                      action runs ONCE (runApproved): the app's
//                                      own server action / route as the person
//                                      (write-registry.ts) → the AFTER, read as
//                                      the person → an audit row (via
//                                      ai_connector, before / after,
//                                      confirmationId, action_id).
//   in-app approval (Houzs Connect)    the same runApproved, as the signed-in
//                                      person who clicks Approve.
//
// Pure, or I/O through `CatalogDeps`, so the whole path is tested with fakes
// (scripts/smoke-mcp-actions.mjs) and end to end against Postgres with the
// real server actions (scripts/smoke-mcp-db.mjs).

import { alsoHappens } from "./also";
import { recordName, title } from "./titles";
import type { Module } from "@/lib/module-access";
import { needsInAppApproval } from "@/lib/ai-draft-rules";
import { isRemoval, removalLines, removalReadRefusal, typedConfirmation, stageSideLines } from "./removal";
import { hiddenTemplateText, sameTemplate, withRealTemplates } from "./real-template";
import type { Capability } from "@/lib/permissions";
import { BUILT_IN_FIELDS } from "@/lib/automation/vars";
import { profileProblem } from "@/lib/whatsapp/profile-limits";
import { countPlaceholders, normaliseTemplateName } from "@/lib/whatsapp/templates";
import { CONFIRMATION_ID, switchRefusal, type ActionStore, type Switches } from "./actions";
import { redactSecrets } from "./core";
import type { BindingOutcome } from "./write-registry";
import {
  beforeView,
  catalogEntry,
  hasLiteralBinding,
  entryDeleteRefusal,
  entryModules,
  fingerprint,
  pickRow,
  readPlan,
  keepCountRefusal,
  checkReadPath,
  neverDeleteRefusal,
  shapeWords,
  validateChanges,
  WRITE_CATALOG,
  type Changes,
  type WriteEntry,
} from "./write-catalog";
import { describeFile, fileRefusal, type AiFileMeta } from "./ai-file-rules";
import { approveWords, goesOnByItself, readSchedule, RESUME_WITHIN_HOURS, whenWords } from "@/app/(app)/campaigns/spec";
import { parseAmount } from "@/lib/amount";
import type { GroupCard } from "./group-card";
import type { Refs } from "./refs";
import { errorForLog } from "@/lib/safe-error";
import { withSendReceipt } from "@/lib/whatsapp/send-receipt";
import { NO_ANSWER } from "@/lib/whatsapp/window";
import { listDiff } from "./list-diff";
import { manyLines } from "./safe-text";
import { label, say } from "./words";
import { NO_PHONE_CHANGE, waDigits } from "@/lib/contact-edit-guard";
import { PHOTO_UPLOAD_MAX_BYTES } from "@/lib/member-photo-limits";

type Obj = Record<string, unknown>;

export type ReadReply = { status: number; body: unknown; message: string };

export type CatalogDeps = {
  store: ActionStore;
  tokenId: string;
  me: { id: string; email: string; name: string; role: string; companyId: string };
  modules: Module[];
  /** A catalogue read as the person (server.ts readEndpoint). */
  read: (path: string, query?: Obj) => Promise<ReadReply>;
  /** The role matrix for the person (lib/permissions.ts can). */
  can: (cap: Capability) => Promise<boolean>;
  /** ONE call of the entry's binding as the person (write-registry.ts runBinding). */
  run: (e: WriteEntry, changes: Changes, confirmationId: string) => Promise<BindingOutcome>;
  /** The database's clock now (ISO), taken just before the call. */
  clock: () => Promise<string>;
  /** Rows the audit trail recorded for this person via the connector since `sinceIso` (null = the trail cannot say). */
  writesSince: (sinceIso: string) => Promise<number | null>;
  /** One audit trail row for the confirmed action. Never throws. */
  audit: (e: { entry: WriteEntry; confirmationId: string; before: unknown; after: unknown; changes: Changes; status: number; outcome: string }) => Promise<void>;
  /**
   * A send to a customer: store it as an AI reply draft for approval inside
   * Houzs Connect (lib/ai-drafts.ts createDraft). Absent, such a send is refused:
   * confirm_action never sends to a customer by itself.
   */
  /** One contact of the person's company (id, name, phone), for the card's first line; null when there is none. */
  contact?: (id: string) => Promise<{ name: string; phone: string } | null>;
  /** The person's company by the name on screen, for the card. */
  companyName?: () => Promise<string>;
  /** One outgoing message of the person's company, for a resend's card. */
  message?: (id: string) => Promise<{ conversationId: string; type: string; body: string; at?: Date } | null>;
  /** The same action with the same values already waiting, or done in the last 24 hours, in words; null when none. */
  twin?: (e: WriteEntry, changes: Changes) => Promise<string | null>;
  draft?: (e: WriteEntry, changes: Changes, confirmationId: string) => Promise<{ id: string; approver: string; changes?: Changes; twin?: string | null } | { error: string }>;
  /**
   * A high-tier action: store it for the proposer's own click inside Houzs
   * Connect (lib/ai-drafts.ts queueAction), with the summary and the BEFORE it
   * was proposed against. Absent, a high-tier confirm is refused.
   */
  queue?: (e: WriteEntry, changes: Changes, confirmationId: string, summary: string, before: Obj | null, beforeFp: string | null) => Promise<{ id: string; twin?: string | null } | { error: string }>;
  /** Why this message to a customer could not go out now, or null (ai-drafts.ts checkDraft). */
  draftCheck?: (e: WriteEntry, changes: Changes) => Promise<string | null>;
  /** The other records the action names, found in the person's company, by name (refs.ts). */
  refs?: (e: WriteEntry, changes: Changes) => Promise<Refs>;
  /** Who and what an action on many people reaches (group-card.ts). */
  group?: (e: WriteEntry, changes: Changes) => Promise<GroupCard | null>;
  /** Name, type and size of a file this person gave (ai-files.ts). Absent, an action that takes a file is refused. */
  file?: (id: unknown, withBytes: boolean) => Promise<(AiFileMeta & { bytes?: Uint8Array }) | null>;
  now?: () => number;
};

export type Outcome = { ok: boolean; text: string; status: number; target: string; structured?: Obj };

const s = (v: unknown): string => (v === undefined || v === null ? "" : v instanceof Date ? v.toISOString() : String(v));
/**
 * A value in a summary, IN FULL (security review round 2 B): what the person
 * approves is exactly what runs. Strings are shown as JSON strings, so line
 * breaks and spaces are visible rather than folded away.
 */
const show = (v: unknown, key = ""): string => say(v, key);

/** Past this, a value cannot be read on a summary or an approval screen: the proposal is refused instead of cut. */
export const MAX_SHOWN_CHARS = 4000;

/** The first change value too large (or binary) to show in full, or null. */
export function unshowable(changes: Changes): string | null {
  for (const [k, v] of Object.entries(changes)) {
    if (typeof v === "string" && /[\u0000-\u0008\u000e-\u001f]/.test(v)) return `${label(k)} looks like binary data`;
    const t = v === undefined ? "" : JSON.stringify(v) ?? "";
    if (t.length > MAX_SHOWN_CHARS) return `${label(k)} is ${t.length} characters`;
  }
  return null;
}

const ADMIN_ROLES = ["SUPER_ADMIN", "OWNER", "ADMIN"];

/** The role rule and capability the action itself checks, asked up front so a proposal it would refuse is never made. */
async function roleRefusal(deps: Pick<CatalogDeps, "me" | "can">, e: WriteEntry): Promise<string | null> {
  if (e.role === "super" && deps.me.role !== "SUPER_ADMIN") return "Not available to your role: this is for a Super Admin only. Ask one to do it.";
  if (e.role === "admin" && !ADMIN_ROLES.includes(deps.me.role)) return "Not available to your role: this is for an owner or admin only. Ask one to do it.";
  if (e.caps?.length) {
    for (const c of e.caps) if (await deps.can(c)) return null;
    // Owners and admins see every contact whatever the matrix says (contact-scope.ts).
    if (e.caps.includes("seeAll") && ADMIN_ROLES.includes(deps.me.role)) return null;
    return "Not available to your role. Ask an owner or admin to allow it under Settings → Roles & permissions.";
  }
  return null;
}

function moduleRefusal(modules: Module[], e: WriteEntry): string | null {
  const need = entryModules(e);
  if (!need.length || need.some((m) => modules.includes(m))) return null;
  return `Not available to your role: ${need.join(" or ")} is not turned on for this account in Houzs Connect.`;
}

/** The entries this person may propose right now. */
export async function usableEntries(deps: Pick<CatalogDeps, "me" | "can" | "modules">, sw: Switches, module?: string): Promise<WriteEntry[]> {
  const out: WriteEntry[] = [];
  for (const e of WRITE_CATALOG) {
    if (module && e.module !== module) continue;
    if (switchRefusal(sw, e) || moduleRefusal(deps.modules, e)) continue;
    if (await roleRefusal(deps, e)) continue;
    out.push(e);
  }
  return out;
}

/** list_write_actions: the catalog as this person may use it now. */
export async function listWriteActions(deps: Pick<CatalogDeps, "me" | "can" | "modules" | "store">, module?: unknown): Promise<Outcome> {
  const mod = typeof module === "string" ? module.trim() : "";
  const sw = await deps.store.switches();
  const target = `list_write_actions${mod ? `:${mod}` : ""}`;
  if (!sw.main) return { ok: true, status: 200, target, text: JSON.stringify({ actions: [], note: "AI actions are switched off by your admin: the connector is read-only." }) };
  const list = await usableEntries(deps, sw, mod || undefined);
  const off = [...new Set(WRITE_CATALOG.filter((e) => e.tier !== "excluded" && (!mod || e.module === mod) && switchRefusal(sw, e)).map((e) => (e.tier === "high" && sw.modules[e.module] ? `${e.module} (high-risk)` : e.module)))];
  const actions = list.map((e) => ({
    action_id: e.id,
    module: e.module,
    tier: e.tier,
    summary: e.summary,
    takes: Object.fromEntries(Object.entries(e.body).map(([k, v]) => [k, `${shapeWords(v)}${v.endsWith("!") ? " (required)" : ""}`])),
    ...(e.target ? { target: e.target } : {}),
    showsBefore: !!e.read,
    ...(e.openWorld ? { sendsOutsideTheCompany: true } : {}),
    ...(e.tier === "high" || needsInAppApproval(e.id, {}) ? { approvedInHouzsConnect: true } : {}),
  }));
  return {
    ok: true,
    status: 200,
    target,
    text: JSON.stringify({
      actions,
      ...(off.length ? { switchedOff: off, note: "These modules' actions are switched off by the admin (Settings → AI Connector)." } : {}),
      how: "propose_change {action_id, target?, changes} returns a summary and a confirmationId; nothing is done until confirm_action. High-tier actions and messages to customers are then approved by a person inside Houzs Connect, never from the chat.",
    }),
  };
}

/**
 * One summary line per change: field: before → after.
 *
 * A removal (an entry with a removal card) is NOT a one-liner: it lists the
 * row's own contents (lib/mcp/removal.ts). Before 2026-12-23 every removal
 * produced the single line `tagId "t1": exists → deleted`, which threw away
 * the row that had just been read, so the person approved blind.
 */
function audience(view: Obj): string {
  const members = Array.isArray(view.members) ? (view.members as Obj[]).filter((m) => m.state === "member") : [];
  const names = members.slice(0, 12).map((m) => `${s(m.name)}${m.company ? ` (${s(m.company)})` : ""}`);
  const who = names.length ? `: ${names.join(", ")}${members.length > names.length ? ` and ${members.length - names.length} more` : ""}` : "";
  return `${view.kind === "dm" ? "direct message" : `channel ${s(view.name)}`}, ${s(view.memberCount)} people${who}`;
}

const NUMBER_ACTIONS = new Set(["release_number_cloud_api", "assign_number_to_company", "save_business_profile", "submit_display_name"]);

const NEW_TEMPLATE_KEYS = ["name", "language", "category", "header", "body", "footer", "examples", "buttons", "kind"];

/** Which field fills each {{n}}: every row must be one the app keeps as given (asBindings drops the others silently). */
function bindingsProblem(v: unknown): string | null {
  if (v === undefined) return null;
  const good = (x: unknown): boolean => {
    const r = (x ?? {}) as Obj;
    if (typeof x !== "object" || Array.isArray(x) || !Number.isInteger(r.index) || (r.index as number) < 1 || typeof r.key !== "string" || !r.key.trim()) return false;
    return r.source === "field" || (r.source === "builtin" && BUILT_IN_FIELDS.some((f) => f.key === r.key));
  };
  return Array.isArray(v) && v.every(good) ? null : "Say which field fills each blank of the template, choosing from the fields on the New template page.";
}

/**
 * Why a template or profile change cannot do what its card would say, or null.
 * The app and Meta drop or cut parts silently (a fourth button, a link, a
 * malformed row), so anything that would not arrive as shown is refused here.
 */
export function templateRefusal(e: WriteEntry, changes: Changes, view: Obj | null): string | null {
  if (e.id === "save_business_profile") {
    if (Object.keys(changes).length < 2) return "Say what to change: about, address, description, email, websites or vertical.";
    if (Array.isArray(changes.websites) && changes.websites.some((w) => typeof w !== "string" || !w.trim())) return "websites must be a list of full web addresses, each as text.";
    if ("vertical" in changes && !s(changes.vertical)) return "WhatsApp has no way to clear the business category; pick another one.";
    const { phoneId: _id, ...rest } = changes;
    void _id;
    return profileProblem(Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v === null ? "" : v])));
  }
  if (e.id === "save_template_binding") return bindingsProblem(changes.bindings);
  if (e.id === "submit_starter_templates") {
    return ((view?.starterSet ?? []) as Obj[]).some((t) => t.atMeta === null) ? "WhatsApp's own template list could not be read, so it is not known which of the set are already there. Try again in a minute." : null;
  }
  const isNew = e.id === "submit_template" || e.id === "submit_template_with_binding";
  if (!isNew && e.id !== "edit_template") return null;
  const t = isNew ? ((changes.draft ?? changes.payload ?? {}) as Obj) : (changes as Obj);
  const texts = isNew ? ["name", "language", "category", "body"] : [];
  if (isNew) {
    const missing = texts.filter((k) => typeof t[k] !== "string" || !s(t[k]).trim());
    if (missing.length) return `Give the template's ${missing.join(", ")} (${changes.draft ? "draft" : "payload"}: { name, language, category, body, header?, footer?, examples?, buttons? }).`;
    if (t.cards || t.headerMedia || t.headerFormat || t.kind === "carousel") return "A template with a picture, a file or cards is made in Houzs Connect (Settings → Templates → New).";
    const known = e.id === "submit_template_with_binding" ? [...NEW_TEMPLATE_KEYS, "bindings"] : NEW_TEMPLATE_KEYS;
    const odd = Object.keys(t).filter((k) => !known.includes(k));
    if (odd.length) return `A template here has no ${odd.join(", ")}. It takes: ${known.join(", ")}.${odd.includes("bindings") ? " For bindings use submit_template_with_binding." : ""}`;
    if (t.kind !== undefined && t.kind !== "standard" && t.kind !== "call_permission") return 'kind must be "standard" or "call_permission".';
    if (!normaliseTemplateName(s(t.name))) return "The template's name needs letters or numbers (a to z, 0 to 9).";
  } else {
    if (view?.editBlocked) return s(view.editBlocked);
    if (Object.keys(changes).length < 2) return "Say what to change: header, body, footer, buttons, examples or bindings.";
    if ("body" in changes && !s(changes.body).trim()) return "A template cannot have an empty body.";
  }
  for (const k of ["header", "footer"]) if (t[k] !== undefined && t[k] !== null && typeof t[k] !== "string") return `${k} must be text.`;
  for (const k of ["buttons", "examples"]) if (t[k] !== undefined && !Array.isArray(t[k])) return `${k} must be a list.`;
  const buttons = (t.buttons ?? []) as unknown[];
  if (buttons.length && t.kind === "call_permission") return "A call request template has no buttons of its own.";
  for (const x of buttons) {
    const o = (x && typeof x === "object" ? x : { text: x }) as Obj;
    if ((o.type ?? "QUICK_REPLY") !== "QUICK_REPLY" || Object.keys(o).some((k) => k !== "text" && k !== "type")) return "Only quick-reply buttons can be set here; make a link or call button in WhatsApp Manager.";
    if (typeof o.text !== "string" || !o.text.trim() || o.text.length > 25) return "A template takes at most 3 buttons, each with 1 to 25 letters.";
  }
  if (buttons.length > 3) return "A template takes at most 3 buttons, each with 1 to 25 letters.";
  const slots = countPlaceholders(s(t.body ?? view?.body));
  const examples = (t.examples ?? (isNew ? [] : view?.examples) ?? []) as unknown[];
  if (examples.some((x) => typeof x !== "string" || !x.trim())) return "examples must be a list of texts, one sample for each {{n}} in the body.";
  if (t.examples !== undefined ? examples.length !== slots : examples.length < slots) return `The body has ${slots} {{n}}, so give examples: a list of ${slots} sample value${slots === 1 ? "" : "s"}, in order.`;
  return bindingsProblem(t.bindings);
}

export function diffLines(e: WriteEntry, changes: Changes, view: Obj | null, labels: Record<string, unknown> = {}): string[] {
  if (isRemoval(e, changes)) return view ? removalLines(e, changes, view, labels) : [];
  if (e.effect === "delete") return [`${label(e.target ?? "record")}: there now → removed`];
  const ALIAS: Record<string, string> = { assignedAgentId: "assignedTo", assignedDepartmentId: "department", blocked: "blocked", body: "", remarks: "remarks" };
  const lines: string[] = [];
  // Who will read it: a channel id says nothing to the person approving.
  if ((e.id === "post_internal_message" || e.id === "post_internal_attachment") && view) lines.push(`To: ${audience(view)}`);
  // Which number: its Meta id says nothing to the person approving either.
  if (NUMBER_ACTIONS.has(e.id) && view) {
    lines.push(`Number: ${s(view.number)}, ${show(view.name)}, chats go to ${view.company ? s(view.company) : "no company"}`);
    if (e.id === "release_number_cloud_api") lines.push(`Status: ${show(view.status, "status")} → Released (it stops sending and receiving)`);
  }
  if (e.id === "submit_starter_templates" && view) {
    const set = (Array.isArray(view.starterSet) ? view.starterSet : []) as Obj[];
    for (const t of set) {
      const has = (k: string) => (Array.isArray(t[k]) ? (t[k] as unknown[]).length > 0 : !!t[k]);
      const more = ["header", "footer", "buttons", "examples"].filter(has).map((k) => `${label(k)}: ${show(t[k])}`);
      lines.push(t.atMeta ? `${s(t.name)}: already at Meta, not sent again` : [`${s(t.name)} (${s(t.language)}, ${say(t.category, "category")}): ${show(t.body)}`, ...more].join(" | "));
      if (has("bindings")) lines.push(`${s(t.name)}, field for each {{n}} (only when none is saved yet): ${show(t.bindings)}`);
    }
  }
  if (e.id === "edit_template" && view) lines.push(`Template: ${s(view.name)} (${s(view.language)}), used by ${s(view.company)}`);
  for (const [k, v] of Object.entries(changes)) {
    if (k === e.target && e.effect !== "create") continue;
    // A new template, one line per part instead of one line of code.
    if ((e.id === "submit_template" || e.id === "submit_template_with_binding") && v && typeof v === "object") {
      for (const [part, x] of Object.entries(v as Obj)) lines.push(`${label(part)}: ${show(x, part)}`);
      continue;
    }
    if (e.id === "assign_number_to_company" && k === "target") {
      const t = (v ?? {}) as Obj;
      const to = ((view?.companies ?? []) as Obj[]).find((c) => c.id === t.companyId);
      lines.push(`Company: ${show(view?.company)} → ${t.companyId ? (to ? s(to.name) : `unknown company ${s(t.companyId)}`) : `a NEW company, ${show(t.newCompanyName)}`}`);
      continue;
    }
    // The attached file by name, type and size; there is no "before" to compare a file with.
    if (k === "fileId" && e.file) {
      lines.push(`File: ${show(labels[k] ?? v)}`);
      continue;
    }
    if (k === "amount" && (e.id === "update_payment_fields" || e.id === "record_payment")) {
      lines.push(e.effect === "create" ? `Amount: ${money(v, "MYR")}` : `Amount: ${money(view?.amount, view?.currency)} → ${money(v, view?.currency)}`);
      continue;
    }
    // A saved campaign or drip: only what differs from what is on file, in words.
    if (CAMPAIGN_SAVE.has(e.id) && k === "scheduleAt") {
      const when = (x: unknown) => (x ? whenWords(new Date(s(x))) : "none");
      if (when(view?.scheduleAt) !== when(v)) lines.push(view ? `Send time: ${when(view.scheduleAt)} → ${when(v)}` : `Send time: ${when(v)}`);
      continue;
    }
    if (view && CAMPAIGN_SAVE.has(e.id)) {
      if (k === "id" || fingerprint(view[k]) === fingerprint(v)) continue;
      if (k === "spec") {
        const [was, will] = [(view.spec ?? {}) as Obj, (v ?? {}) as Obj];
        for (const part of Object.keys(will)) if (part !== "templateBody" && part !== "v" && fingerprint(was[part]) !== fingerprint(will[part])) lines.push(`${label(part)}: ${show(was[part], part)} → ${show(will[part], part)}`);
        continue;
      }
    }
    if (e.id === "save_drip" && k === "steps" && view && Array.isArray(view.steps) && Array.isArray(v)) {
      const noText = (list: Obj[]) => list.map(({ templateBody: _t, ...x }, i) => (void _t, { ...x, n: i + 1 }));
      lines.push(...listDiff("Step", noText(view.steps as Obj[]), noText(v as Obj[]), (x) => s(x.n)));
      continue;
    }
    // A message's body has no "before"; a record that has a body of its own (a template, a quick reply) does.
    const key = k === "body" && view && typeof view.body === "string" ? "body" : k in ALIAS ? ALIAS[k] : k;
    const before = e.effect === "create" || e.effect === "send" || !view ? undefined : key ? view[key] : undefined;
    const after = labels[k] ?? v;
    const will = show(after, k);
    lines.push(e.effect === "create" || e.effect === "send" ? `${label(k)}: ${will}` : `${label(k)}: ${show(before, k)} → ${will}`);
  }
  return lines;
}

/** "RM 1,200.50", from what is stored. */
export function money(amount: unknown, currency: unknown): string {
  const n = typeof amount === "number" ? amount : Number(s(amount) || NaN);
  if (!Number.isFinite(n)) return "no amount";
  const [i, d] = Math.abs(n).toFixed(2).split(".");
  const cur = s(currency).trim().toUpperCase();
  return `${n < 0 ? "-" : ""}${!cur || cur === "MYR" ? "RM" : cur} ${i.replace(/\B(?=(\d{3})+$)/g, ",")}.${d}`;
}

/**
 * Who and what this is about, in words, from Houzs Connect's own records and
 * never from what the AI gave: an id says nothing to the person approving. The
 * lines open the summary, so the chat and the Approve page show the same.
 */
export async function aboutLines(deps: Pick<CatalogDeps, "read" | "contact" | "message">, e: WriteEntry, changes: Changes, path: string | null, view: Obj | null): Promise<string[]> {
  // One line whatever a customer put in their name.
  const flat = (v: unknown) => s(v).replace(/\s+/g, " ").trim();
  const person = (name: unknown, phone: unknown) => [flat(name) || "no name", s(phone).trim() && s(phone) !== s(name) ? `(${s(phone)})` : ""].filter(Boolean).join(" ");
  const NOT_READ = "could not be read with your access; check it in Houzs Connect before you say yes";
  if (path?.startsWith("/payments/") && view) {
    const extra = [view.orderRef ? `order ${flat(view.orderRef)}` : "no order number", view.referenceNo ? `reference ${flat(view.referenceNo)}` : "", flat(view.method)].filter(Boolean);
    return [`Payment: ${money(view.amount, view.currency)} from ${person(view.customer, view.phone)}, ${extra.join(", ")}`];
  }
  const chat = async (id: string): Promise<string> => {
    if (path === `/conversations/${id}` && view) return person(view.customer, view.customerPhone);
    const r = await deps.read(`/conversations/${id}`, { limit: 1 });
    const c = ((r.body as Obj | null)?.customer ?? {}) as Obj;
    return r.status === 200 ? person(c.name, c.phone) : NOT_READ;
  };
  const contact = async (id: string): Promise<string> => {
    if (path === `/contacts/${id}` && view) return person(view.name, view.phone);
    const c = await deps.contact?.(id);
    return c ? person(c.name, c.phone) : NOT_READ;
  };
  if (e.id === "resend_message") {
    const m = await deps.message?.(s(changes.messageId));
    return m ? [`Customer: ${await chat(m.conversationId)}`, `Message to send again (${m.type.toLowerCase()}${m.at ? `, first tried ${whenWords(m.at)}` : ""}): ${m.body}`] : [`Message: ${NOT_READ}`];
  }
  if (e.id === "merge_contacts") return [`Goes away: ${await contact(s(changes.mergeId))}`, `Is kept: ${await contact(s(changes.keepId))}`];
  if (s(changes.conversationId)) return [`Customer: ${await chat(s(changes.conversationId))}`, ...(s(changes.contactId) ? [`Contact card of: ${await contact(s(changes.contactId))}`] : [])];
  if (s(changes.contactId)) return [`Customer: ${await contact(s(changes.contactId))}`];
  const noun = e.target === "id" ? e.id.split("_").slice(1).join(" ") : s(e.target);
  if (e.effect !== "create" && e.target && view && s(view.name).trim()) return [`${noun.replace(/Id$/, "").replace(/([A-Z])/g, " $1").replace(/^./, (x) => x.toUpperCase())}: ${s(view.name)}`];
  return [];
}

const PAYMENT_STATUS = new Set(["review_payment", "set_payment_status"]);

/** What happens to this payment in the ERP, said before (card) and after (result). Connect's own Confirm promises nothing more. */
export function erpNote(e: WriteEntry, changes: Changes, view: Obj | null, when: "before" | "after"): string | null {
  if (e.id === "record_payment") {
    return `Saved in Connect only. It will not reach the ERP, because it has no slip image${changes.confirmed === true ? "" : " (also after it is confirmed)"}: enter it in the ERP too.`;
  }
  if (!PAYMENT_STATUS.has(e.id) || changes.status !== "VERIFIED" || !view) return null;
  if (s((view.erp as Obj | undefined)?.state).startsWith("in the ERP")) return "The ERP already has this payment.";
  const missing = [view.orderRef ? "" : "no order number", view.slipImage === false ? "no slip image" : ""].filter(Boolean).join(" and ");
  if (missing) return `Confirmed in Connect only: the ERP does not take it, because it has ${missing}. ${view.orderRef ? "Enter it in the ERP too." : "Add the order number first (while it is still To check), or enter it in the ERP too."}`;
  return when === "before"
    ? "After Approve it is sent to the ERP in the background. The ERP can still refuse it, so check it again a minute later."
    : "Confirmed in Connect and being sent to the ERP now. The ERP can still refuse it: open the payment again in a minute before saying it is in the ERP.";
}

/** Amounts as the figure that is saved, never as typed. Returns why it cannot be, or null. */
export function payAmount(e: WriteEntry, given: Changes): string | null {
  if (e.id !== "update_payment_fields" && e.id !== "record_payment") return null;
  if (e.id === "update_payment_fields" && !["amount", "referenceNo", "method", "orderRef"].some((k) => given[k] !== undefined)) return "Say what to change: amount, referenceNo, method or orderRef.";
  if (given.amount === undefined && e.id === "update_payment_fields") return null;
  const r = parseAmount(given.amount);
  if (!r.ok) return r.error;
  if (!r.amount) return "The amount cannot be blank or zero.";
  given.amount = r.amount.toFixed(2);
  return null;
}

const AS_SENT = "The message as WhatsApp will send it (approved template, not the AI's text):";

/** This company's own templates with a like name, for a name that was not found. */
async function templateHint(deps: Pick<CatalogDeps, "read" | "modules">, changes: Changes): Promise<string> {
  const name = s(changes.templateName ?? (changes.spec as Obj | undefined)?.templateName).toLowerCase();
  if (!name || !deps.modules.includes("inbox")) return "";
  const r = await deps.read("/inbox/templates", {});
  const all = r.status === 200 ? (((r.body as Obj | null)?.templates ?? []) as Obj[]) : [];
  if (all.some((t) => s(t.name).toLowerCase() === name)) return "";
  const words = name.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const like = [...new Set(all.map((t) => s(t.name)))].filter((n) => words.some((w) => n.toLowerCase().includes(w))).slice(0, 8);
  return like.length ? ` Templates of this company with a like name: ${like.join(", ")}.` : " The approved templates are listed under Message templates in Houzs Connect.";
}

const CAMPAIGN_SAVE = new Set(["save_campaign", "prepare_campaign_send"]);

/** What a campaign's message has; anything else would be dropped without a word (v and templateBody come back from the read). */
const SPEC_KEYS = new Set(["v", "templateName", "templateLang", "templateBody", "bindings", "audience"]);

/**
 * A campaign save as the whole campaign: what was not given is filled from the
 * saved one (the app's own save overwrites everything), and the send time is
 * read as Malaysia time. Returns why it cannot be, or null.
 */
export async function campaignSave(read: CatalogDeps["read"], e: WriteEntry, given: Changes): Promise<string | null> {
  if (!CAMPAIGN_SAVE.has(e.id)) return null;
  const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
  const odd = isObj(given.spec) ? Object.keys(given.spec).filter((k) => !SPEC_KEYS.has(k)) : [];
  if (odd.length) return `spec takes templateName, templateLang, bindings and audience, not ${odd.join(", ")}.`;
  if (s(given.id)) {
    if (!["name", "channelId", "spec", "scheduleAt", "requiresApproval"].some((k) => given[k] !== undefined)) return "Say what to change: name, channelId, spec, scheduleAt or requiresApproval.";
    if (given.name !== undefined && !s(given.name).trim()) return "A campaign's name cannot be blank.";
    const r = await read(`/campaigns/${encodeURIComponent(s(given.id))}`, { count: "no" });
    if (r.status !== 200) return r.message;
    const was = r.body as Obj;
    if (!["draft", "scheduled"].includes(s(was.status))) return `This campaign is ${s(was.status)} already and cannot be changed. Duplicate it instead.`;
    const old = isObj(was.spec) ? was.spec : null;
    if (given.spec === undefined) {
      if (!old) return "This campaign has no stored message: give the whole spec.";
      given.spec = old;
    } else if (isObj(given.spec) && old) {
      // Another template has other blanks: the old mapping does not carry over.
      const other = given.spec.templateName !== undefined && given.spec.templateName !== old.templateName;
      given.spec = { ...old, ...(other ? { bindings: [], templateLang: "" } : {}), ...given.spec };
    }
    // The whole campaign is saved again, so what the AI may not set or show stops the save, whoever put it there.
    if (hasLiteralBinding(given)) return "This campaign has fixed text in a template variable, which cannot be saved through the AI Connector. Change it on the Campaigns page.";
    if (unshowable({ spec: given.spec })) return "This campaign's saved audience or message is too long to show in full on a card, so it cannot be changed from here. Change it on the Campaigns page.";
    for (const k of ["name", "channelId", "requiresApproval"]) if (given[k] === undefined) given[k] = was[k];
    if (given.scheduleAt === undefined) given.scheduleAt = was.scheduleAt ? new Date(s(was.scheduleAt)).toISOString() : "";
  } else {
    if (!s(given.name).trim()) return "Give the campaign a name.";
    if (!isObj(given.spec)) return "Give the campaign's spec: templateName, templateLang, audience.";
  }
  const when = readSchedule(given.scheduleAt);
  if (!when.ok) return when.error;
  if (when.at && when.at.getTime() <= Date.now()) return `The send time ${whenWords(when.at)} has already passed. Give a later one, or "" to keep it as a draft.`;
  if (given.scheduleAt !== undefined) given.scheduleAt = when.at ? when.at.toISOString() : "";
  return null;
}

/** What a group send, a campaign save or an approval really did, in numbers; null for any other action. */
export function campaignResult(e: WriteEntry, value: unknown, after: Obj | null, changes: Changes = {}, unknown = 0): { ok: boolean; text: string } | null {
  const v = (value && typeof value === "object" ? value : {}) as Obj;
  const n = (k: string) => Number(v[k] ?? 0);
  if (e.id === "send_campaign_now" || e.id === "send_broadcast") {
    if (v.unknown === true) return { ok: false, text: s(v.error) };
    if (v.ok !== true && !(n("sent") + n("failed"))) return null;
    const left = n("remaining");
    const missed = n("recipients") - n("sent") - n("failed") - left;
    // The app counts "no answer from WhatsApp" as failed; those people may well have it.
    const figures = `${n("sent")} sent, ${Math.max(0, n("failed") - unknown)} failed${unknown ? `, ${unknown} not known (WhatsApp did not answer, so they may have it: check with them before sending it again)` : ""}${missed > 0 ? `, ${missed} not sent` : ""}`;
    if (v.ok !== true) return { ok: false, text: `Partly done: ${s(v.error)}.` };
    if (left > 0 && !goesOnByItself(s(v.startedAt)))
      return { ok: true, text: `Not finished: ${figures}, ${left} not written to yet. It started more than ${RESUME_WITHIN_HOURS} hours ago, so the rest does NOT go out by itself. To go on, send it again (send_campaign_now) or press Resume on the Campaigns page: only those ${left} get it.` };
    if (left > 0) return { ok: true, text: `Started, not finished: ${figures}, ${left} still going out by themselves. Check campaign_summary in a few minutes, and do not send it again.` };
    if (!n("sent") && unknown) return { ok: false, text: `It is not known whether this was sent: ${figures}.` };
    if (!n("sent")) return { ok: false, text: `Not sent: nobody got it (${figures}). See message_delivery for the reasons.` };
    return { ok: true, text: `Finished: ${figures}.` };
  }
  if (e.id === "save_campaign" && v.ok === true) {
    // A new campaign has no read back: what was saved is what was given.
    const row = after ?? changes;
    const at = row.scheduleAt ? new Date(s(row.scheduleAt)) : null;
    if (v.status !== "scheduled") return { ok: true, text: "Saved as a draft. It has no send time, so nothing goes out." };
    return { ok: true, text: `Saved and scheduled${at ? ` for ${whenWords(at)}` : ""}.${row.requiresApproval ? " It waits for a manager to approve it first." : ""}` };
  }
  // It saves first and counts after: the save stands even when nobody would get it.
  if (e.id === "prepare_campaign_send" && v.ok !== true && s(v.id)) return { ok: false, text: `Partly done: the campaign was saved, but it cannot be sent as it is: ${s(v.error).replace(/\.$/, "")}.` };
  if (e.id === "approve_campaign" && after) return { ok: true, text: `Approved. ${approveWords({ status: s(after.status), scheduleAt: after.scheduleAt ? new Date(s(after.scheduleAt)) : null }).replace(/^Once approved it/, "It").replace("once approved it", "it")}` };
  return null;
}

/** The record before, read as the person; null view when the entry has no read. */
async function readBefore(deps: Pick<CatalogDeps, "read">, e: WriteEntry, changes: Changes): Promise<{ ok: true; path: string | null; view: Obj | null } | { ok: false; status: number; error: string }> {
  const plan = readPlan(e, changes);
  if (!plan) return { ok: true, path: null, view: null };
  const r = await deps.read(plan.path, plan.pick ? { limit: 200 } : { limit: 10, ...(plan.path.startsWith("/campaigns/") ? { count: "no" } : {}) });
  if (r.status !== 200) return { ok: false, status: r.status, error: r.message }; // Connect's own visibility / company refusal
  if (plan.pick) {
    const row = pickRow(r.body, plan.pick);
    if (!row) return { ok: false, status: 404, error: `That ${e.target ?? "record"} is not one you can see in this company.` };
    return { ok: true, path: plan.path, view: row };
  }
  return { ok: true, path: plan.path, view: beforeView(plan.path, r.body) };
}

/** Owner rule, with the record read: no child rows dropped (keepCount), nothing removing in what a restore puts back (checkRead). */
async function readDeleteRefusal(deps: Pick<CatalogDeps, "read">, e: WriteEntry, changes: Changes, view: Obj | null): Promise<string | null> {
  const short = keepCountRefusal(e, changes, view);
  if (short) return short;
  if (!e.checkRead) return null;
  const path = checkReadPath(e, changes);
  if (!path) return "Not done: say which record and version would be put back.";
  const r = await deps.read(path, { limit: 10 });
  if (r.status !== 200) return `Not done — ${r.message}`;
  const removing = neverDeleteRefusal(e.method, "", r.body);
  return removing ? `${removing} (in the version that would be put back)` : null;
}

export type ProposeOutcome = Outcome & { confirmationId?: string; summary?: string; tier?: string };

/**
 * What putting a stage tag on ALSO takes away, for the entries whose add
 * direction runs lib/automation/stage-apply.ts (`stageTag`).
 *
 * The change the AI sends carries only a tag id, so the card must first learn
 * which tag that is — from the connector's own label, or by reading the
 * person's tag list. If it cannot, the proposal is refused rather than carded
 * as a plain add: that add can delete every other stage of the line off the
 * customer and off every chat they have.
 */
async function stageDisclosure(
  deps: Pick<CatalogDeps, "read">,
  e: WriteEntry,
  changes: Changes,
  labels: Record<string, string>
): Promise<{ lines: string[] } | { refusal: string } | null> {
  const key = e.stageTag;
  if (!key || isRemoval(e, changes)) return null;
  const id = s(changes[key]);
  if (!id) return null;
  const quoted = /"([^"]+)"/.exec(s(labels[key]));
  let name = quoted ? quoted[1] : "";
  if (!name) {
    const r = await deps.read("/tags", { limit: 200 });
    const row = r.status === 200 ? pickRow(r.body, { rowsKey: "tags", key: "id", id }) : null;
    name = s(row?.name);
  }
  if (!name) {
    return {
      refusal: `Not done: the connector could not read which tag ${id} is, and putting a stage tag on takes that line's other stages off the customer and off every chat they have. Nothing can be shown to you, so nothing is proposed. Do it in Houzs Connect.`,
    };
  }
  return { lines: stageSideLines(name) };
}

/**
 * propose_change: nothing is written to Connect; one pending row is stored.
 * `labels` (from a named wrapper) show a person's or department's name in the
 * summary instead of an id.
 */
export async function proposeChange(deps: CatalogDeps, actionId: unknown, targetArg: unknown, rawChanges: unknown, labels: Record<string, string> = {}, warnings: string[] = []): Promise<ProposeOutcome> {
  const e = catalogEntry(actionId);
  let target = `propose:${s(actionId).slice(0, 60)}`;
  const fail = (text: string, status: number): ProposeOutcome => ({ ok: false, text, status, target });
  if (!e) return fail("Unknown action_id. Call list_write_actions to see what you can do.", 404);
  const off = switchRefusal(await deps.store.switches(), e);
  if (off) return fail(off, 403);
  const noModule = moduleRefusal(deps.modules, e);
  if (noModule) return fail(noModule, 403);
  const noRole = await roleRefusal(deps, e);
  if (noRole) return fail(noRole, 403);

  const given: Changes = rawChanges && typeof rawChanges === "object" && !Array.isArray(rawChanges) ? { ...(rawChanges as Changes) } : rawChanges === undefined ? {} : (rawChanges as Changes);
  if (e.target && typeof targetArg === "string" && targetArg.trim() && given && typeof given === "object" && !(e.target in given)) given[e.target] = targetArg.trim();
  const badAmount = given && typeof given === "object" ? payAmount(e, given) : null;
  if (badAmount) return fail(badAmount, 400);
  const badSave = given && typeof given === "object" && !entryDeleteRefusal(e, given) ? await campaignSave(deps.read, e, given) : null;
  if (badSave) return fail(badSave, 400);
  const v = validateChanges(e, given);
  if (!v.ok) return fail(v.error, 400);
  const changes = v.changes;
  const targetValue = e.target ? s(changes[e.target]) : "";
  target = `${e.id}${targetValue ? ` ${targetValue}` : ""}`;

  const tooBig = unshowable(changes);
  if (tooBig) return fail(`Not proposed: ${tooBig}, too large to show in full for the person to check (at most ${MAX_SHOWN_CHARS}). Do it in Houzs Connect instead.`, 413);

  if (e.file) {
    const f = deps.file ? await deps.file(changes.fileId, e.file.use === "photo") : null;
    if (!f) return fail("That is not a file you attached in the last 24 hours. Attach the file first, then propose again.", 404);
    const no = fileRefusal(e.file, f, changes, PHOTO_UPLOAD_MAX_BYTES, f.bytes);
    if (no) return fail(no, 400);
    // The card says what the file IS, never only an id.
    labels = { ...labels, fileId: describeFile(f) };
  }

  // The card must show the number that will be saved, not the way it was typed.
  if (e.id === "update_contact_profile" && "phone" in changes) {
    const digits = waDigits(s(changes.phone));
    if (/^\s*00/.test(s(changes.phone)) || digits.length < 8 || digits.length > 15) return fail("Give the full phone number with its country code, e.g. +60 12-345 6789. A phone number cannot be cleared.", 400);
    changes.phone = digits;
  }

  const b = await readBefore(deps, e, changes);
  if (!b.ok) return fail(b.error, b.status);
  if (e.id === "update_contact_profile" && "phone" in changes && changes.phone !== b.view?.phone && !(deps.modules.includes("contacts") && (await deps.can("settings")))) return fail(NO_PHONE_CHANGE, 403);
  const badTemplate = templateRefusal(e, changes, b.view);
  if (badTemplate) return fail(badTemplate, 400);
  // Meta stores a cleaned name: the card shows that one.
  for (const k of ["draft", "payload"] as const) {
    if (e.id.startsWith("submit_template") && changes[k]) changes[k] = { ...(changes[k] as Obj), name: normaliseTemplateName(s((changes[k] as Obj).name)) };
  }
  if (e.id === "assign_number_to_company") {
    const t = { ...(changes.target as Obj) };
    // The app reads "companyId" as soon as the key is there, even empty.
    if (!t.companyId) delete t.companyId;
    else if (t.newCompanyName) return fail("Give one of companyId and newCompanyName, not both.", 400);
    changes.target = t;
    const known = ((b.view?.companies ?? []) as Obj[]).some((c) => c.id === t.companyId);
    if (t.companyId ? !known : !s(t.newCompanyName).trim()) return fail("Say which company the number goes to: one of the companies listed on the number's page, or the name of a new company.", 400);
  }
  // A removal is never proposed without its record actually read and shown.
  const noRecord = removalReadRefusal(e, changes, b.path, b.view);
  if (noRecord) return fail(noRecord, 403);
  const readRefusal = await readDeleteRefusal(deps, e, changes, b.view);
  if (readRefusal) return fail(readRefusal, 403);
  const refs = await deps.refs?.(e, changes);
  if (refs && "error" in refs) return fail(`Not proposed: ${refs.error}`, 409);
  if (refs) labels = { ...refs.labels, ...labels };
  // The AI's own template text is not shown next to the real one (re-review of #266).
  if (e.id === "resend_message") {
    // The card shows the message's words: only to someone who may open that chat (the log hides them from others).
    const m = await deps.message?.(s(changes.messageId));
    const chat = m ? await deps.read(`/conversations/${m.conversationId}`, { limit: 1 }) : null;
    if (chat?.status !== 200) return fail("That message was not found, or it is in a chat you cannot open.", 404);
  }
  // Found out now, not after the person has said yes: a resolved chat, a closed
  // 24-hour window, a template that is not approved or takes other values.
  const rt = await withRealTemplates(e.id, changes);
  if ("error" in rt) return fail(`Not proposed: ${rt.error}${await templateHint(deps, changes)}`, 409);
  if (rt.shown && unshowable({ message: rt.shown })) return fail("Not proposed: the message is too large to show in full on the approval screen.", 413);
  const cannot = needsInAppApproval(e.id, changes) ? await deps.draftCheck?.(e, changes) : null;
  if (cannot) return fail(`Not proposed: ${cannot}`, 409);
  const stage = await stageDisclosure(deps, e, changes, labels);
  if (stage && "refusal" in stage) return fail(stage.refusal, 403);
  const lines = [...diffLines(e, changes, b.view, { ...labels, ...hiddenTemplateText(e.id, changes) }), ...(stage?.lines ?? [])];
  // The same thing asked twice (a lost answer, a second try) is said before anyone says yes to it.
  const twin = e.tier === "high" || needsInAppApproval(e.id, changes) ? await deps.twin?.(e, changes) : null;
  if (twin) warnings = [...warnings, twin];
  const group = (await deps.group?.(e, changes)) ?? null;
  if (group && "error" in group) return fail(group.error, 409);
  const about = group?.lines.length ? group.lines : await aboutLines(deps, e, changes, b.path, b.view);
  const erp = erpNote(e, changes, b.view, "before");
  const isNew = CAMPAIGN_SAVE.has(e.id) && !s(changes.id);
  const firm = (await deps.companyName?.().catch(() => "")) ?? "";
  // The stage lines already say a tag can start an automation.
  const also = e.id === "toggle_conversation_tag" && lines.some((x) => x.includes("start an automation")) ? [] : alsoHappens(e.id, changes, b.view);
  // Names and phone numbers reach the card outside say(), so the whole card is made safe to read here.
  const summary = manyLines(
    `${title(e.id, changes, recordName(about, b.view, changes), e.summary)}\n` +
    (firm ? `Company: ${firm}\n` : "") +
    (about.length ? `${about.join("\n")}\n` : "") +
    (e.openWorld ? "This goes outside the company.\n" : "") +
    (lines.length ? `Changes:\n${lines.map((l) => `- ${isNew ? l.replace(": (not shown) → ", ": ") : l}`).join("\n")}\n` : "") +
    (b.view ? "" : e.effect === "create" || isNew ? "This is a new record.\n" : "The current values cannot be shown here, so check them in Houzs Connect first.\n") +
    (needsInAppApproval(e.id, changes)
      ? "A message to the customer: saying yes only drafts it. It is sent after the chat's agent or a supervisor approves it inside Houzs Connect.\n"
      : e.tier === "high"
        ? "High risk: saying yes does not run it. To do it, open AI actions and click Approve inside Houzs Connect within 24 hours.\n"
        : "") +
    also.map((l) => `${l}\n`).join("") +
    (rt.shown ? `${AS_SENT}\n${rt.shown}\n` : "") +
    (erp ? `ERP: ${erp}\n` : "") +
    (twin ? `Careful: ${twin}\n` : "") +
    (group?.warnings ?? []).map((w) => `Careful: ${w}\n`).join("") +
    "Nothing has been done yet. It runs as you, with your own access. To go ahead, say yes here.",
  );
  const typed = typedConfirmation(e, b.view, changes);
  // The red "This removes…" banner on the Approve page. A stage tag going ON is
  // not a removal of its own record, but it does take other tags away, so it
  // carries the banner too, with its own words.
  const removal = isRemoval(e, changes) && e.removal
    ? { lines: lines.map(manyLines), what: e.removal.what, part: e.removal.part ?? null, undo: e.removal.undo }
    : stage && "lines" in stage && stage.lines.length
      ? {
          lines: lines.map(manyLines),
          what: "the other stages of this tag's line, off the customer AND off every chat they have (listed above)",
          part: "The customer, this chat and the tag being put on all stay",
          undo: "put those tags back by hand, one by one",
        }
      : null;
  // Kept with the record as it was, so the Approve page can say when the audience has moved since.
  // The other records the card names (who is kept, which drip, which colleague) are marked too, and looked at again before it runs.
  const mark = refsMark(refs);
  const before = group?.counts || mark ? { ...(b.view ?? {}), ...(group?.counts ? { audienceWhenProposed: group.counts } : {}), ...(mark ? { refsWhenProposed: mark } : {}) } : b.view;
  // Stored with the approved text and language, so a template changed at WhatsApp before the yes is noticed.
  const payload = { changes: rt.changes, path: b.path, before, beforeFp: b.view ? fingerprint(b.view) : null, tier: e.tier, ...(removal ? { removal } : {}), ...(typed ? { typed } : {}) };
  const id = await deps.store.create({ tokenId: deps.tokenId, memberId: deps.me.id, email: deps.me.email, kind: e.id, payload, summary });
  return { ok: true, text: "", status: 200, target, confirmationId: id, summary, tier: e.tier, structured: { before: b.view, changes, warnings, proposal: e.summary } };
}

const REFS_CHANGED = "Not done — a customer, colleague, tag or drip named on the card was changed since it was proposed. Look at it again and propose again.";
const refsMark = (r: Refs | undefined) => (r && "labels" in r && (Object.keys(r.labels).length || r.mark) ? fingerprint({ labels: r.labels, mark: r.mark ?? null }) : null);

/** startConversation's own short codes, in words. */
const START_REFUSED: Record<string, string> = {
  forbidden: 'Not done — this customer was not found in this company, or your role does not have "Reply to customers".',
  blocked: "Not done — this customer is blocked in Houzs Connect — unblock them on the Contacts page first.",
  no_channel: "Not done — this company has no WhatsApp number to send from.",
};

/** An error partway: never "not done, try again", which would send twice. */
const UNKNOWN_END =
  "It is not known whether this was done: Houzs Connect stopped with an error, and part of it may already be in. Look at the record in Houzs Connect before trying again, and never send a message again before checking who already got it.";

/** What the call did, in words: done, refused by the action itself, or failed. */
export function interpretOutcome(e: WriteEntry, o: BindingOutcome, wrote: number | null): { ok: boolean; status: number; text: string; value?: unknown } {
  if (o.kind === "redirect") {
    if (e.successRedirect && new RegExp(e.successRedirect).test(o.to)) return { ok: true, status: 200, text: `Done in Houzs Connect (${o.to}).`, value: { opened: o.to } };
    return { ok: false, status: 403, text: "Not done. Houzs Connect refused it: you are not signed in, or your role cannot open that page." };
  }
  // The error itself can carry SQL, ids or a stack: logged server-side, never returned (security review 13).
  if (o.kind === "threw") {
    console.error(`[mcp] action ${e.id} threw:`, errorForLog(o.message));
    return { ok: false, status: 500, text: UNKNOWN_END };
  }
  if (o.kind === "response") {
    const body = o.body && typeof o.body === "object" ? (o.body as Obj) : {};
    if (o.status >= 200 && o.status < 300) return { ok: true, status: 200, text: "Done.", value: o.body };
    if (o.status >= 500) {
      console.error(`[mcp] action ${e.id} answered ${o.status}`);
      return { ok: false, status: o.status, text: UNKNOWN_END };
    }
    return { ok: false, status: o.status, text: `Not done — ${s(body.error) || "Houzs Connect refused it. Try it in Houzs Connect, and tell IT if it keeps happening"}.` };
  }
  const v = o.value;
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const r = v as Obj;
    if (r.ok === false || (typeof r.error === "string" && r.ok !== true)) return { ok: false, status: 409, text: `Not done — ${s(r.error) || "Houzs Connect refused it"}.`, value: v };
    return { ok: true, status: 200, text: "Done.", value: v };
  }
  if (Array.isArray(v)) {
    // One answer per item (the starter templates): a refused item is said, never folded into "Done".
    const bad = (v as Obj[]).filter((x) => x && typeof x === "object" && x.ok === false);
    if (bad.length) {
      const why = bad.map((x) => `${s(x.name) || "item"}: ${s(x.error) || "refused"}`).join("; ");
      return { ok: false, status: 409, text: `${bad.length === v.length ? "Not done" : `Partly done (${v.length - bad.length} of ${v.length})`} — ${why}.`, value: v };
    }
    return { ok: true, status: 200, text: "Done.", value: v };
  }
  // A void server action says nothing either way: what the audit trail recorded decides.
  if (wrote === null) return { ok: true, status: 200, text: "Done (Houzs Connect did not report back; check the record)." };
  if (wrote > 0) return { ok: true, status: 200, text: "Done." };
  // An action the change history cannot show (write-catalog.ts `unlogged`):
  // saying "refused" here would be a lie, and so would "done" — say which.
  if (e.unlogged) {
    return {
      ok: true,
      status: 200,
      text: "Houzs Connect did not report back, and this change is not one the change history records, so the connector cannot confirm it either way — open the record in Houzs Connect to be sure.",
    };
  }
  return { ok: false, status: 409, text: "Nothing was changed — Houzs Connect refused it (its own permission or state check), or it was already so." };
}

/** A send to the customer of a conversation (not an internal note). */
export function customerReply(e: WriteEntry, changes: Changes): boolean {
  return e.effect === "send" && e.target === "conversationId" && !(e.id === "send_message" && changes.kind === "note");
}

/** Where the person approves a high-risk action in the app. */
export const APPROVALS_PAGE = "/ai-actions";

/** confirm_action for a catalog proposal. */
export async function confirmChange(deps: CatalogDeps, rawId: unknown): Promise<Outcome> {
  const cid = s(rawId).trim();
  let target = `confirm:${cid.slice(0, 40)}`;
  const fail = (text: string, status: number): Outcome => ({ ok: false, text, status, target });
  if (!CONFIRMATION_ID.test(cid)) return fail("Give the confirmationId from propose_change (or a propose_… tool).", 400);
  // A repeated "yes" (a dropped connection, a double click) gets the first one's
  // result and runs nothing; only the same person on the same connection learns it.
  const past = async (): Promise<Outcome> => {
    const o = await deps.store.outcome(cid, deps.tokenId, deps.me.id);
    if (!o) return fail("Houzs Connect has no such confirmation for you on this connection. If the proposal came from another system or another person, it is confirmed there.", 404);
    target = o.kind;
    if (o.state === "done") {
      const good = o.status < 400;
      return { ok: good, status: o.status, target, text: `Already confirmed, so nothing was run again. The result was: ${o.text}`, ...(good ? { structured: { repeated: true, action_id: o.kind } } : {}) };
    }
    if (o.state === "cancelled") return fail("You cancelled that proposal; nothing was done. Propose it again only if the person still wants it.", 409);
    if (o.state === "expired") return fail("That confirmation expired after 10 minutes; nothing was done. Propose it again.", 410);
    if (o.state === "running") return fail("That was already confirmed and is still running. Do not propose it again: confirm once more in a minute to get its result.", 409);
    return fail("That was already confirmed, but how it ended was not recorded. Do not propose it again before checking the record in Houzs Connect.", 409);
  };
  const peek = await deps.store.peek(cid, deps.tokenId, deps.me.id);
  if (!peek) return past();
  const e = catalogEntry(peek.kind);
  if (!e) return fail("That proposal is from an older version of the connector. Propose it again.", 409);
  target = `${e.id} ${e.target ? s((peek.payload.changes as Obj | undefined)?.[e.target]) : ""}`.trim();
  // Switched off since the proposal: refused, and the confirmation is not used up.
  const off = switchRefusal(await deps.store.switches(), e);
  if (off) return fail(off, 403);
  // There is no daily cap (25 Dec 2026, the owner's "不要limit"). The claim
  // below is still the guard that matters: ONE statement, so two parallel
  // confirms of this confirmationId cannot both get the proposal.
  const act = await deps.store.consume(cid, deps.tokenId, deps.me.id);
  if (!act) return past();
  const done = async (text: string, status: number, ok = false, structured?: Obj): Promise<Outcome> => {
    await deps.store.finish(cid, status, text);
    return { ok, text, status, target, ...(structured ? { structured } : {}) };
  };
  // The write fence again, on what was stored.
  const v = validateChanges(e, act.payload.changes);
  if (!v.ok) return done("Not done — the request was blocked by the AI connector's write fence.", 400);
  const changes = v.changes;
  const fp = (act.payload.beforeFp as string | null) ?? null;

  if (needsInAppApproval(e.id, changes) || e.tier === "high") {
    // Nothing runs from the chat. Access and the record are checked now, so a
    // draft is never stored for something already refused or changed.
    const noModule = moduleRefusal(deps.modules, e);
    if (noModule) return done(`Not done — ${noModule}`, 403);
    const b = await readBefore(deps, e, changes);
    if (!b.ok) return done(`Not done — ${b.error}`, b.status);
    const readRefusal = await readDeleteRefusal(deps, e, changes, b.view);
    if (readRefusal) return done(readRefusal, 403);
    if (customerReply(e, changes) && b.view && b.view.status === "CLOSED") {
      return done("Not done — that conversation is CLOSED now. Reopen it first (propose_reopen_conversation), then propose the reply again.", 409);
    }
    if (fp !== null && (!b.view || fingerprint(b.view) !== fp)) {
      return done("Not done — the record changed since the proposal (someone else updated it). Read it again and propose again.", 409, false, { before: act.payload.before ?? null, now: b.view });
    }
    const rt = await withRealTemplates(e.id, changes);
    if ("error" in rt) return done(`Not done — ${rt.error}`, 409);
    if (!sameTemplate(changes, rt.changes)) return done("Not done — the approved template changed at WhatsApp since the card was shown. Propose it again to see the new wording.", 409);
    if (needsInAppApproval(e.id, changes)) {
      // Owner rule: a message to a customer is approved by a person INSIDE
      // Houzs Connect before it is sent.
      const dr = deps.draft ? await deps.draft(e, changes, cid) : { error: "AI drafts are not available here, so nothing was sent." };
      if ("error" in dr) return done(`Not done — ${dr.error}`, 409);
      const msg = `Drafted. It will be sent only after ${dr.approver} approves it in Houzs Connect.${dr.twin ? ` Careful: ${dr.twin}` : ""}`;
      await deps.audit({ entry: e, confirmationId: cid, before: b.view, after: { draftId: dr.id, status: "PENDING_APPROVAL" }, changes: dr.changes ?? changes, status: 202, outcome: msg });
      return done(msg, 202, true, { done: false, drafted: true, pendingApproval: true, draftId: dr.id, approver: dr.approver, action_id: e.id });
    }
    // Security review round 2 A: a high-risk action is never completed from the
    // chat. It waits for the proposer's own click in the app; no code or phrase
    // is handed to the AI.
    // Re-review of #266, S1: a template send is queued with the approved body
    // Meta holds (not the AI's text), and the card shows it in full.
    const card = peek.summary;
    const q = deps.queue ? await deps.queue(e, rt.changes, cid, card, (act.payload.before as Obj | null) ?? b.view, fp) : { error: "In-app approval is not available here, so nothing was done." };
    if ("error" in q) return done(`Not done — ${q.error}`, 409);
    const msg = `Not done yet: high-risk actions are approved only inside Houzs Connect. Open Houzs Connect > AI actions and click Approve. It waits there for 24 hours; nothing has been changed.${q.twin ? ` Careful: ${q.twin}` : ""}`;
    await deps.audit({ entry: e, confirmationId: cid, before: b.view, after: { approvalId: q.id, status: "PENDING_APPROVAL" }, changes: rt.changes, status: 202, outcome: msg });
    return done(msg, 202, true, { done: false, pendingApproval: true, approvalId: q.id, approveAt: APPROVALS_PAGE, action_id: e.id });
  }

  const r = await runApproved(deps, e, changes, cid, fp, act.payload.before ?? null);
  return done(r.text, r.status, r.ok, r.structured);
}

/**
 * The in-app Approve of a high-risk action (/ai-actions): the stored changes go
 * through the write fence again, a template send is re-read from Meta (and
 * refused if its approved text changed since the card was shown; re-review of
 * #266, S1), then ONE run as the person. decideAction has already checked the
 * proposer, the switches, their access, the expiry and the single-use claim.
 */
export async function runQueued(
  deps: Parameters<typeof runApproved>[0],
  d: { id: string; actionId: string; changes: Changes; preview: string; beforeFp: string | null; before: unknown }
): Promise<{ ok: boolean; text: string; status: number; structured?: Obj }> {
  const e = catalogEntry(d.actionId);
  if (!e) return { ok: false, status: 409, text: "That action is from an older version of the connector. Propose it again." };
  const v = validateChanges(e, d.changes);
  if (!v.ok) return { ok: false, status: 400, text: "Blocked by the AI connector's write fence." };
  const rt = await withRealTemplates(e.id, v.changes);
  if ("error" in rt) return { ok: false, status: 409, text: rt.error };
  if (!sameTemplate(v.changes, rt.changes)) {
    return { ok: false, status: 409, text: "The approved template changed at WhatsApp since this was proposed, so nothing was run. Reject it and propose it again." };
  }
  return runApproved(deps, e, rt.changes, d.id, d.beforeFp, d.before);
}

/**
 * ONE run of a confirmed (normal tier) or approved (in the app) action as the
 * person: module gate → re-read BEFORE and refuse if it changed → the app's own
 * action → AFTER → audit. Used by confirm_action and by the in-app Approve.
 */
export async function runApproved(
  deps: Pick<CatalogDeps, "modules" | "read" | "run" | "clock" | "writesSince" | "audit" | "me" | "refs">,
  e: WriteEntry,
  changes: Changes,
  cid: string,
  fp: string | null,
  proposedBefore: unknown
): Promise<{ ok: boolean; text: string; status: number; structured?: Obj }> {
  // Owner rule, the last gate before the app's own action: never a delete.
  const neverDelete = entryDeleteRefusal(e, changes);
  if (neverDelete) return { ok: false, status: 403, text: neverDelete };
  // Access may have changed since the proposal: the module gate again (the
  // role rules are the action's own, and it checks them itself below).
  const noModule = moduleRefusal(deps.modules, e);
  if (noModule) return { ok: false, status: 403, text: `Not done — ${noModule}` };
  // The record again, as the person: refused when it changed since the proposal.
  const b = await readBefore(deps, e, changes);
  if (!b.ok) return { ok: false, status: b.status, text: `Not done — ${b.error}` };
  const readRefusal = await readDeleteRefusal(deps, e, changes, b.view);
  if (readRefusal) return { ok: false, status: 403, text: readRefusal };
  if (fp !== null && (!b.view || fingerprint(b.view) !== fp)) {
    return { ok: false, status: 409, text: "Not done — the record changed since the proposal (someone else updated it). Read it again and propose again.", structured: { before: proposedBefore, now: b.view } };
  }

  const refs = await deps.refs?.(e, changes);
  if (refs && "error" in refs) return { ok: false, status: 409, text: `Not done — ${refs.error}` };
  const marked = (proposedBefore as Obj | null)?.refsWhenProposed;
  if (refs && marked && marked !== refsMark(refs)) return { ok: false, status: 409, text: REFS_CHANGED };

  // Approve can come hours later: the app would quietly drop a send time that has passed.
  if (CAMPAIGN_SAVE.has(e.id) && s(changes.scheduleAt) && !(new Date(s(changes.scheduleAt)).getTime() > Date.now())) {
    return { ok: false, status: 409, text: `Not done — the send time on the card, ${whenWords(new Date(s(changes.scheduleAt)))}, has already passed. Propose it again with a later time.` };
  }

  const since = await deps.clock();
  const { value: outcome, sends } = await withSendReceipt(() => deps.run(e, changes, cid));
  // The record after, as the person (a delete: gone when the read now refuses it).
  const a = b.path ? await readBefore(deps, e, changes) : null;
  const afterView = a && a.ok ? a.view : null;
  const vanished = !!a && !a.ok;
  // A server action that returns nothing says nothing either way. Evidence that it
  // wrote: rows the audit trail recorded for this person via the connector since the
  // call, or the record read differently afterwards (a sent message is not an audited
  // row, but the conversation's newest reply from us moves).
  let wrote: number | null = null;
  if (outcome.kind === "returned" && (outcome.value === undefined || outcome.value === null)) {
    wrote = await deps.writesSince(since);
    const changedView = b.view !== null && (e.effect === "delete" ? vanished : !!afterView && fingerprint(afterView) !== fingerprint(b.view));
    if (changedView) wrote = Math.max(wrote ?? 0, 1);
    else if (wrote === 0 && b.view === null && !e.read) wrote = null; // no read to check against: not provable either way
  }
  const r = interpretOutcome(e, outcome, wrote);
  const real = outcome.kind === "returned" && (r.ok || e.id === "send_broadcast" || e.id === "prepare_campaign_send") ? campaignResult(e, outcome.value, afterView, changes, sends.filter((x) => x.ok === null).length) : null;
  if (real) Object.assign(r, { ok: real.ok, status: real.ok ? 200 : 409, text: real.text });
  // The app says only "not_sent": what WhatsApp answered is on the receipt, and no answer is not a no.
  if (e.id === "start_conversation" && !r.ok && outcome.kind === "returned") {
    const no = sends.find((x) => x.ok === false);
    if (sends.some((x) => x.ok === null)) r.text = NO_ANSWER;
    else if (no) r.text = `Not sent: WhatsApp did not take it: ${no.reason ?? "no reason given."}`;
    else r.text = START_REFUSED[s((outcome.value as Obj | null)?.error)] ?? r.text;
  }
  const erp = r.ok ? erpNote(e, changes, b.view, "after") : null;
  if (erp) r.text = `${r.text} ${erp}`;
  const after: unknown = !r.ok ? null : e.effect === "delete" ? { deleted: true } : (afterView ?? changes);
  await deps.audit({ entry: e, confirmationId: cid, before: b.view, after: r.ok ? after : null, changes, status: r.status, outcome: r.text });
  const value = r.value === undefined ? undefined : redactSecrets(r.value).value;
  return { ok: r.ok, status: r.status, text: r.ok ? `${r.text} It ran as ${deps.me.name}.` : r.text, structured: { done: r.ok, action_id: e.id, before: b.view, after, ...(value !== undefined ? { result: value } : {}) } };
}
