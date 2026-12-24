// The named write tools (round 4b, owner 2026-11-26; on the catalog since
// 2026-12-13): the things staff do most, with a friendly schema. Each one is a
// THIN layer over propose_change (catalog-actions.ts): it finds the record the
// way a person names it (a conversation by customer name / phone / order, a
// person or department by name, a tag by name), as the person, and turns the
// request into ONE catalog action with its changes. The proposal, the
// confirmation, the switches, the limits and the call of the app's own server
// action are all propose_change / confirm_action's.
//
//   propose_chat_reply            send_message (kind reply) — SENDS TO THE CUSTOMER
//   propose_conversation_assign   assign_conversation, or set_conversation_status
//   propose_contact_note          send_message (kind note), or set_contact_remarks
//   propose_close_conversation    set_conversation_status CLOSED
//   propose_reopen_conversation   set_conversation_status OPEN
//   propose_unassign_conversation unassign_conversation
//   propose_tag_conversation      toggle_conversation_tag
//   propose_send_template         send_template_message — SENDS TO THE CUSTOMER
//   propose_update_contact        update_contact_profile
//   propose_block_contact         set_contact_blocked
//   propose_confirm_payment       review_payment VERIFIED (high; then sent to the ERP)
//   propose_reject_payment        review_payment REJECTED (high)
//   propose_record_payment        record_payment (high)
//   propose_resend_message        resend_message — SENDS TO THE CUSTOMER
//
// Pure, or I/O through `WrapperDeps`.

import { OTHER_COMPANY } from "./refs";
import { windowOpen } from "@/lib/whatsapp/window";
import type { Module } from "@/lib/module-access";
import type { Changes } from "./write-catalog";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? (v as unknown[]).map(obj) : []);
const s = (v: unknown): string => (v === undefined || v === null ? "" : v instanceof Date ? v.toISOString() : String(v));
const cut = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();

export const MAX_REPLY = 4096; // WhatsApp's text limit
export const MAX_NOTE = 1000;
export const REMARKS_MAX = 2000; // lib/inbox-writes.ts REMARKS_MAX
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type ReadReply = { status: number; body: unknown; message: string };

/** The conversation as the write code sees it (after the inbox's company rule). */
export type ConvoState = {
  id: string;
  status: string;
  contactId: string;
  contactBlocked: boolean;
  windowExpiresAt: string | null;
  assignedAgentId: string | null;
  assignedDepartmentId: string | null;
};

/** Company-scoped lookups a wrapper needs to turn names into ids (write-exec.ts). */
export type LookupPort = {
  /** inbox-writes.ts authorizeConversationFor as the person; null = not in their company. */
  conversation(id: string): Promise<ConvoState | null>;
  members(): Promise<{ id: string; name: string; email: string }[]>;
  departments(): Promise<{ id: string; name: string }[]>;
  tags(): Promise<{ id: string; name: string }[]>;
  /** A contact of the person's company with its current Remarks, or null. */
  contact(id: string): Promise<{ id: string; name: string; remarks: string } | null>;
};

export type WrapperDeps = {
  me: { id: string; name: string };
  modules: Module[];
  /** A catalogue read as the person (server.ts readEndpoint). */
  read: (path: string, query?: Obj) => Promise<ReadReply>;
  exec: LookupPort;
  now?: () => number;
};

export type WrapperPlan =
  | { ok: true; actionId: string; changes: Changes; labels?: Record<string, string>; warnings?: string[] }
  | { ok: false; error: string; status: number };

// ── pure helpers ────────────────────────────────────────────────────────────

const myDate = (now: number) => new Date(now + 8 * 3600_000).toISOString().slice(0, 10);

/** Is the 24-hour customer-service window open at `now`? (the composer's own test) */
export { windowOpen };

/** Pick one row by exact email, exact name, or the only name containing the text (case-insensitive). */
export function pickByName<T extends { name: string; email?: string }>(list: T[], raw: string): { ok: true; item: T } | { ok: false; error: string } {
  const q = raw.trim().toLowerCase();
  if (!q) return { ok: false, error: "Give a name." };
  const exact = list.filter((m) => (m.email ?? "").toLowerCase() === q || m.name.trim().toLowerCase() === q);
  if (exact.length === 1) return { ok: true, item: exact[0] };
  const part = exact.length > 1 ? exact : list.filter((m) => m.name.toLowerCase().includes(q));
  if (part.length === 1) return { ok: true, item: part[0] };
  if (part.length === 0) return { ok: false, error: `No one called "${raw.trim()}".` };
  return { ok: false, error: `"${raw.trim()}" matches ${part.length}: ${part.slice(0, 8).map((m) => m.name).join(", ")} — give the full name.` };
}

/** The conversation detail read (/conversations/:id) → what a summary shows. */
export function readThread(body: unknown) {
  const b = obj(body);
  const customer = obj(b.customer);
  const msgs = arr(b.messages);
  const lastIn = [...msgs].reverse().find((m) => s(m.from) === "customer");
  return {
    id: s(b.id),
    status: s(b.status),
    assignedTo: s(b.assignedTo) || null,
    department: s(b.department) || null,
    customerId: s(customer.id),
    customer: s(customer.name) || "the customer",
    lastCustomerMessage: lastIn ? cut(oneLine(s(lastIn.text)), 300) : "",
  };
}
export type ThreadView = ReturnType<typeof readThread>;

/** One dated Remarks line: "[2026-11-27 Lim Wei, via AI Connector] …". */
export function remarksLine(text: string, who: string, today: string): string {
  return `[${today} ${who || "staff"}, via AI Connector] ${text}`;
}

/** The Remarks with one line appended; null when it would pass the 2,000-character limit. */
export function appendRemarks(existing: string, line: string): string | null {
  const next = existing.trim() ? `${existing.trim()}\n${line}` : line;
  return next.length > REMARKS_MAX ? null : next;
}

/** The note text the person asked for: one paragraph, capped. */
export function noteText(args: Obj): { ok: true; text: string } | { ok: false; error: string } {
  const text = oneLine(s(args.note ?? args.text));
  if (!text) return { ok: false, error: "Write the note." };
  if (text.length > MAX_NOTE) return { ok: false, error: `The note is too long (at most ${MAX_NOTE} characters).` };
  return { ok: true, text };
}

const STATUS_WORDS: Record<string, string> = { OPEN: "OPEN", REOPEN: "OPEN", PENDING: "PENDING", RESOLVED: "CLOSED", RESOLVE: "CLOSED", CLOSE: "CLOSED", CLOSED: "CLOSED" };

// ── finding the record as the person ─────────────────────────────────────────

/** Most matches a lookup lists for the person to pick from. */
export const MAX_CHOICES = 25;
type Choice = { id: string; contact: string | null; date: string | null; amount: string | null; status: string | null } & Obj;
/**
 * Live test 12 (owner 2026-12-14): a name / reference / number that matches more
 * than one record never picks one. Every match is listed with what tells them
 * apart (date, amount, contact, status) and nothing is proposed until the person
 * names one.
 */
function several(q: string, what: string, giveKey: string, matches: Choice[]): { ok: false; error: string; status: number } {
  const n = matches.length >= MAX_CHOICES ? `${MAX_CHOICES} or more` : String(matches.length);
  return {
    ok: false,
    status: 409,
    error: `"${q}" matches ${n} ${what}; none was picked. Ask the person which one, then call again with the ${giveKey}. Matches: ${JSON.stringify(matches)}`,
  };
}

const NO_INBOX = "Not available to your role: Service (the inbox) is not turned on for this account in Houzs Connect.";

/** The conversation, as the person: Connect's visibility (read) then the company rule (exec). */
export async function conversationAsPerson(deps: WrapperDeps, args: Obj): Promise<{ ok: true; t: ThreadView; c: ConvoState } | { ok: false; error: string; status: number }> {
  if (!deps.modules.includes("inbox")) return { ok: false, error: NO_INBOX, status: 403 };
  let id = s(args.conversationId ?? args.conversation_id).trim();
  if (!id) {
    const q = s(args.query).trim().slice(0, 100);
    if (!q) return { ok: false, error: "Give the conversationId (from waiting_now, search or another answer), or a customer name / phone / order number (query).", status: 400 };
    // A change is made to the chat OF that customer: a chat whose messages merely mention the name is never picked.
    const r = await deps.read("/conversations", { q, match: "customer", limit: MAX_CHOICES });
    if (r.status !== 200) return { ok: false, error: r.message, status: r.status };
    // The phone too: two customers of the same name would read the same.
    const who = (v: Obj) => [...new Set([s(v.customer), s(v.phone)])].filter(Boolean).join(" ") || null;
    const list = arr(obj(r.body).conversations);
    if (list.length === 0) {
      const m = await deps.read("/conversations", { q, limit: MAX_CHOICES });
      const said = m.status === 200 ? arr(obj(m.body).conversations) : [];
      if (!said.length) return { ok: false, error: `No conversation you can see in Service matches "${q}".`, status: 404 };
      return { ok: false, status: 409, error: `No customer you can see in Service has "${q}" as name, phone or order number, so none was picked. It is only written in the messages of these chats; ask the person whether they mean one of them, then call again with its conversationId. Chats: ${JSON.stringify(said.map((v) => ({ id: s(v.id), contact: who(v), status: s(v.status) || null })))}` };
    }
    if (list.length > 1)
      return several(q, "conversations", "conversationId", list.map((v) => ({ id: s(v.id), contact: who(v), date: s(obj(v.lastMessage).at ?? v.lastMessageAt) || null, amount: null, status: s(v.status) || null, assignedTo: s(v.assignedTo) || null })));
    id = s(list[0].id);
  }
  if (!SAFE_ID.test(id)) return { ok: false, error: "That conversationId cannot be read.", status: 400 };
  const r = await deps.read(`/conversations/${id}`, { limit: 10 });
  if (r.status !== 200) return { ok: false, error: r.message, status: r.status }; // Connect's own visibility refusal
  const c = await deps.exec.conversation(id);
  if (!c) return { ok: false, error: OTHER_COMPANY, status: 403 };
  return { ok: true, t: readThread(r.body), c };
}

/** One contact by id, or a name / phone that matches exactly one (the Contacts page's search, as the person). */
async function contactAsPerson(deps: WrapperDeps, raw0: unknown): Promise<{ ok: true; id: string } | { ok: false; error: string; status: number }> {
  if (!deps.modules.includes("contacts")) return { ok: false, error: "Not available to your role: Contacts is not turned on for this account in Houzs Connect.", status: 403 };
  const raw = s(raw0).trim().slice(0, 100);
  if (!raw) return { ok: false, error: "Give the contact (name, phone or id).", status: 400 };
  if (SAFE_ID.test(raw)) {
    const direct = await deps.read(`/contacts/${raw}`);
    if (direct.status === 200) return { ok: true, id: raw };
  }
  const r = await deps.read("/contacts", { q: raw, limit: MAX_CHOICES });
  if (r.status !== 200) return { ok: false, error: r.message, status: r.status };
  const list = arr(obj(r.body).contacts);
  if (list.length === 0) return { ok: false, error: `No contact matches "${raw}".`, status: 404 };
  if (list.length > 1)
    return several(raw, "contacts", "contact (its id)", list.map((x) => ({ id: s(x.id), contact: [s(x.name), s(x.phone)].filter(Boolean).join(" ") || null, date: s(x.lastMessageAt ?? x.updatedAt ?? x.createdAt) || null, amount: null, status: x.blocked === true ? "blocked" : null })));
  return { ok: true, id: s(list[0].id) };
}

/** One payment by id, or a reference / order / customer that matches exactly one (the Payments page's search, as the person). */
async function paymentAsPerson(deps: WrapperDeps, raw0: unknown): Promise<{ ok: true; id: string } | { ok: false; error: string; status: number }> {
  if (!deps.modules.includes("payments")) return { ok: false, error: "Not available to your role: Payments is not turned on for this account in Houzs Connect.", status: 403 };
  const raw = s(raw0).trim().slice(0, 100);
  if (!raw) return { ok: false, error: "Give the payment (its id, reference, order number or customer).", status: 400 };
  if (SAFE_ID.test(raw)) {
    const direct = await deps.read(`/payments/${raw}`);
    if (direct.status === 200) return { ok: true, id: raw };
  }
  const r = await deps.read("/payments", { q: raw, limit: MAX_CHOICES });
  if (r.status !== 200) return { ok: false, error: r.message, status: r.status };
  const list = arr(obj(r.body).payments);
  if (list.length === 0) return { ok: false, error: `No payment matches "${raw}".`, status: 404 };
  if (list.length > 1)
    return several(raw, "payments", "payment (its id)", list.map((x) => ({ id: s(x.id), contact: s(x.customer) || null, date: s(x.createdAt) || null, amount: `${s(x.currency)} ${s(x.amount)}`.trim() || null, status: s(x.status) || null, reference: s(x.referenceNo) || null, order: s(x.orderRef) || null })));
  return { ok: true, id: s(list[0].id) };
}

// ── the wrappers ────────────────────────────────────────────────────────────

type Wrapper = (deps: WrapperDeps, args: Obj) => Promise<WrapperPlan>;
const fail = (error: string, status = 400): WrapperPlan => ({ ok: false, error, status });

async function viaConversation(deps: WrapperDeps, args: Obj, then: (t: ThreadView, c: ConvoState) => WrapperPlan | Promise<WrapperPlan>): Promise<WrapperPlan> {
  const cv = await conversationAsPerson(deps, args);
  if (!cv.ok) return fail(cv.error, cv.status);
  return then(cv.t, cv.c);
}

const status = (to: "OPEN" | "CLOSED"): Wrapper => (deps, args) => viaConversation(deps, args, (_t, c) => ({ ok: true, actionId: "set_conversation_status", changes: { conversationId: c.id, status: to } }));

export const WRAPPERS: Record<string, Wrapper> = {
  async propose_chat_reply(deps, args) {
    const now = deps.now?.() ?? Date.now();
    const text = s(args.text ?? args.message).trim();
    if (!text) return fail("Write the reply (text).");
    if (text.length > MAX_REPLY) return fail(`The reply is too long (WhatsApp allows ${MAX_REPLY} characters).`);
    return viaConversation(deps, args, (t, c) => {
      if (c.contactBlocked) return fail(`${t.customer} is blocked in Houzs Connect — unblock them on the Contacts page first. Nothing was sent.`, 409);
      // The composer refuses typed text outside the window (WhatsApp would refuse it): say so before proposing.
      if (!windowOpen(c.windowExpiresAt, now)) return fail(`The 24-hour reply window with ${t.customer} is closed, so WhatsApp refuses a typed reply. Send an approved template instead (propose_send_template). Nothing was sent.`, 409);
      return { ok: true, actionId: "send_message", changes: { conversationId: c.id, body: text, kind: "reply" }, labels: { body: `${text} (FOR ${t.customer.toUpperCase()} on WhatsApp: sent only after the chat's agent or a supervisor approves it in Houzs Connect)` } };
    });
  },

  async propose_conversation_assign(deps, args) {
    const who = s(args.assign_to ?? args.assignTo).trim();
    const dept = s(args.department).trim();
    const st0 = s(args.status).trim().toUpperCase();
    if ((who || dept) && st0) return fail("One change per proposal: propose the assignment first, then the status (propose_close_conversation / propose_reopen_conversation).");
    if (!who && !dept && !st0) return fail('Say what to change: assign_to (a person, "me" or "nobody"), department, or status (open, pending, resolved).');
    return viaConversation(deps, args, async (t, c) => {
      if (st0) {
        const st = STATUS_WORDS[st0];
        if (!st) return fail("status must be open, pending or resolved.");
        return { ok: true, actionId: "set_conversation_status", changes: { conversationId: c.id, status: st } };
      }
      const changes: Changes = { conversationId: c.id };
      const labels: Record<string, string> = {};
      if (who) {
        const w = who.toLowerCase();
        if (["nobody", "none", "unassign", "no one"].includes(w)) {
          changes.assignedAgentId = "";
          labels.assignedAgentId = "nobody";
        } else {
          const members = await deps.exec.members();
          const m = w === "me" ? { ok: true as const, item: members.find((x) => x.id === deps.me.id) ?? { id: deps.me.id, name: deps.me.name, email: "" } } : pickByName(members, who);
          if (!m.ok) return fail(`${m.error} Only active people of this company can have a chat.`);
          changes.assignedAgentId = m.item.id;
          labels.assignedAgentId = m.item.name;
        }
      }
      if (dept) {
        if (["none", "no department", "nobody"].includes(dept.toLowerCase())) {
          changes.assignedDepartmentId = "";
          labels.assignedDepartmentId = "none";
        } else {
          const departments = await deps.exec.departments();
          const d = pickByName(departments, dept);
          if (!d.ok) return fail(`${d.error} Departments: ${departments.map((x) => x.name).join(", ") || "none"}.`);
          changes.assignedDepartmentId = d.item.id;
          labels.assignedDepartmentId = d.item.name;
        }
      }
      void t;
      return { ok: true, actionId: "assign_conversation", changes, labels };
    });
  },

  async propose_contact_note(deps, args) {
    const now = deps.now?.() ?? Date.now();
    const nt = noteText(args);
    if (!nt.ok) return fail(nt.error);
    const as = s(args.as).trim() || "remarks";
    if (as !== "remarks" && as !== "internal_note") return fail('as must be "remarks" (the contact\'s Remarks) or "internal_note" (a staff-only note on a chat).');
    if (as === "internal_note") return viaConversation(deps, args, (_t, c) => ({ ok: true, actionId: "send_message", changes: { conversationId: c.id, body: nt.text, kind: "note" }, labels: { body: `${nt.text} (staff-only note, never sent to the customer)` } }));
    // Remarks: the whole Remarks with one dated line appended. If anyone changes them before the
    // confirmation, the before check refuses it, so nobody's line is lost.
    let contactId = "";
    if (s(args.conversationId ?? args.conversation_id).trim() || (!s(args.contact ?? args.contactId).trim() && s(args.query).trim())) {
      const cv = await conversationAsPerson(deps, args);
      if (!cv.ok) return fail(cv.error, cv.status);
      contactId = cv.c.contactId;
    } else {
      const ct = await contactAsPerson(deps, args.contact ?? args.contactId ?? args.query);
      if (!ct.ok) return fail(ct.error, ct.status);
      contactId = ct.id;
    }
    const ct = await deps.exec.contact(contactId);
    if (!ct) return fail("That customer could not be read.", 404);
    const next = appendRemarks(ct.remarks, remarksLine(nt.text, deps.me.name, myDate(now)));
    if (next === null) return fail(`${ct.name}'s Remarks are full (${REMARKS_MAX} characters). Tidy them on the Contacts page first.`, 409);
    return { ok: true, actionId: "set_contact_remarks", changes: { contactId, remarks: next } };
  },

  propose_close_conversation: status("CLOSED"),
  propose_reopen_conversation: status("OPEN"),
  propose_unassign_conversation: (deps, args) => viaConversation(deps, args, (_t, c) => ({ ok: true, actionId: "unassign_conversation", changes: { conversationId: c.id } })),

  async propose_tag_conversation(deps, args) {
    const name = s(args.tag).trim();
    if (!name) return fail("Give the tag's name.");
    if ("remove" in args) return fail("To take a tag off, use propose_change with action_id toggle_conversation_tag and changes { conversationId, tagId, remove: true } (tag ids: /tags). Its card lists what goes, and it waits for the person's own Approve.", 403);
    return viaConversation(deps, args, async (_t, c) => {
      const tags = await deps.exec.tags();
      const tg = pickByName(tags, name);
      if (!tg.ok) return fail(`${tg.error.replace("No one called", "No tag called")} Tags: ${tags.map((x) => x.name).slice(0, 30).join(", ") || "none"}.`);
      return { ok: true, actionId: "toggle_conversation_tag", changes: { conversationId: c.id, tagId: tg.item.id }, labels: { tagId: `add tag "${tg.item.name}"` } };
    });
  },

  async propose_send_template(deps, args) {
    const name = s(args.template ?? args.templateName).trim();
    if (!name) return fail("Give the approved template's name.");
    const params = Array.isArray(args.params) ? (args.params as unknown[]).map((p) => oneLine(s(p))) : [];
    return viaConversation(deps, args, (t, c) => {
      if (c.contactBlocked) return fail(`${t.customer} is blocked in Houzs Connect — unblock them on the Contacts page first. Nothing was sent.`, 409);
      return {
        ok: true,
        actionId: "send_template_message",
        changes: { conversationId: c.id, templateName: name, ...(s(args.language).trim() ? { language: s(args.language).trim() } : {}), ...(params.length ? { params: params.join("\n") } : {}), ...(s(args.preview).trim() ? { preview: s(args.preview).trim() } : {}) },
        labels: { templateName: `${name} (FOR ${t.customer.toUpperCase()} on WhatsApp: sent only after the chat's agent or a supervisor approves it in Houzs Connect)` },
      };
    });
  },

  async propose_update_contact(deps, args) {
    const ct = await contactAsPerson(deps, args.contact ?? args.contactId);
    if (!ct.ok) return fail(ct.error, ct.status);
    const changes: Changes = { contactId: ct.id };
    for (const k of ["name", "email", "phone"]) if (typeof args[k] === "string") changes[k] = s(args[k]).trim();
    if (Object.keys(changes).length === 1) return fail("Say what to change: name, email and/or phone.");
    return { ok: true, actionId: "update_contact_profile", changes };
  },

  async propose_block_contact(deps, args) {
    const ct = await contactAsPerson(deps, args.contact ?? args.contactId);
    if (!ct.ok) return fail(ct.error, ct.status);
    return { ok: true, actionId: "set_contact_blocked", changes: { contactId: ct.id, blocked: args.blocked !== false } };
  },

  async propose_confirm_payment(deps, args) {
    const p = await paymentAsPerson(deps, args.payment ?? args.paymentId);
    if (!p.ok) return fail(p.error, p.status);
    return { ok: true, actionId: "review_payment", changes: { paymentId: p.id, status: "VERIFIED" } };
  },

  async propose_reject_payment(deps, args) {
    const p = await paymentAsPerson(deps, args.payment ?? args.paymentId);
    if (!p.ok) return fail(p.error, p.status);
    return { ok: true, actionId: "review_payment", changes: { paymentId: p.id, status: "REJECTED" } };
  },

  async propose_record_payment(deps, args) {
    const ct = await contactAsPerson(deps, args.contact ?? args.contactId);
    if (!ct.ok) return fail(ct.error, ct.status);
    const amount = s(args.amount).trim();
    if (!amount) return fail("Give the amount.");
    return {
      ok: true,
      actionId: "record_payment",
      changes: { contactId: ct.id, amount, method: s(args.method).trim(), referenceNo: s(args.reference ?? args.referenceNo).trim(), orderRef: s(args.order ?? args.orderRef).trim(), confirmed: args.confirmed === true },
    };
  },

  async propose_resend_message(deps, args) {
    const id = s(args.messageId).trim();
    if (id) return SAFE_ID.test(id) ? { ok: true, actionId: "resend_message", changes: { messageId: id } } : fail("That messageId cannot be read. message_delivery, /logs/messages and /conversations/:id give the messageId of a failed message.");
    // "Resend what failed to Mr Tan": the newest failed message of that customer's chat. The card shows its words and time.
    const cv = await conversationAsPerson(deps, args);
    if (!cv.ok) return fail(cv.error, cv.status);
    const r = await deps.read(`/conversations/${cv.c.id}`, { limit: 50 });
    if (r.status !== 200) return fail(r.message, r.status);
    const all = arr(obj(r.body).messages);
    // One sent again by hand stays "failed" in the log; a later copy that went out means the customer has it.
    const open = (m: Obj, i: number) => !all.slice(i + 1).some((x) => x.from !== "customer" && s(x.status) !== "FAILED" && s(x.type) === s(m.type) && s(x.text) === s(m.text));
    const broken = all.filter((m) => s(m.messageId));
    const failed = all.filter((m, i) => s(m.messageId) && ["TEXT", "TEMPLATE"].includes(s(m.type)) && open(m, i));
    if (!failed.length && broken.length) return fail(`What failed in the chat with ${cv.t.customer} was already sent again, or is a file, which has to be attached again. So there is nothing to resend.`, 404);
    if (!failed.length) return fail(`No failed message in the last 50 of the chat with ${cv.t.customer}, so there is nothing to send again.`, 404);
    return {
      ok: true,
      actionId: "resend_message",
      changes: { messageId: s(failed[failed.length - 1].messageId) },
      ...(failed.length > 1 ? { warnings: [`This is the newest of ${failed.length} failed messages in that chat.`] } : {}),
    };
  },
};

/** The catalog action each named tool proposes (for the tool list's switches). */
export const WRAPPER_ACTION: Record<string, string> = {
  propose_chat_reply: "send_message",
  propose_conversation_assign: "assign_conversation",
  propose_contact_note: "set_contact_remarks",
  propose_close_conversation: "set_conversation_status",
  propose_reopen_conversation: "set_conversation_status",
  propose_unassign_conversation: "unassign_conversation",
  propose_tag_conversation: "toggle_conversation_tag",
  propose_send_template: "send_template_message",
  propose_update_contact: "update_contact_profile",
  propose_block_contact: "set_contact_blocked",
  propose_confirm_payment: "review_payment",
  propose_reject_payment: "review_payment",
  propose_record_payment: "record_payment",
  propose_resend_message: "resend_message",
};

export const isWrapper = (name: string): boolean => name in WRAPPERS;

/** A named tool's request → ONE catalog action and its changes. */
export async function planWrapper(deps: WrapperDeps, name: string, args: Obj): Promise<WrapperPlan> {
  const w = WRAPPERS[name];
  if (!w) return fail(`Unknown tool: ${name}`, 404);
  return w(deps, args);
}
