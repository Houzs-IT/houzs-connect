// AI approvals inside Houzs Connect (owner rule "in-app approval of AI replies",
// 2026-12-14, and security review round 2 A). Nothing the AI connector proposes
// that reaches a customer, or that is high risk, is ever completed from the chat:
//
//   kind "reply"   a message to the customer of ONE conversation (a reply, a
//                  template, a contact card, a resend, a drip enrolment). The
//                  chat's assigned agent or a supervisor of that chat approves
//                  (a plain reply optionally edited) or rejects it on the chat.
//                  A draft expires after DRAFT_TTL_MS, or as soon as the chat is
//                  closed or handed to another agent.
//   kind "action"  any other high-risk action (deletes, money, people and
//                  access, campaigns and broadcasts, new conversations,
//                  automations going live, templates, opt-ins). Only the person
//                  who proposed it approves or rejects it, on the AI actions
//                  page; it expires after DRAFT_TTL_MS.
//
// Approval runs the app's own action as the person who clicks, with every check
// that path makes; a claim (PENDING -> SENDING / RUNNING) makes a double click
// harmless, and an expired item is never run later. No code, phrase or link
// token is handed to the AI: the only way to approve is a signed-in click.
//
// The table is connect.mcp_ai_approvals (src/db/ensure-mcp.ts, migration 0031).
// Nothing here imports a "use server" module: the run is injected by the app's
// server actions, so the connector's import ratchet still holds.

import { and, eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { contact, conversation, message } from "@/db/schema";
import { ensureMcpTables } from "@/db/ensure-mcp";
import { typedConfirmation } from "@/lib/mcp/removal";
import { bypassReadCache } from "@/db/fresh";
import { recordAuditEvent } from "@/lib/audit-trail";
import { inboxScopes, unifiedConversationWhere } from "@/lib/inbox-group";
import type { CurrentMember } from "@/lib/current-member";
import { moodScanAllowed } from "@/lib/mcp/round3";
import { DRAFTED_ACTIONS, draftPreview, editable } from "@/lib/ai-draft-rules";
import { sameTemplate, withRealTemplates } from "@/lib/mcp/real-template";
import { blockedWords } from "@/lib/mcp/refs";
import { optOutWords } from "@/lib/mcp/group-card";
import { readSwitches, switchRefusal } from "@/lib/mcp/actions";
import { hasMcpAccess } from "@/lib/mcp/store";
import { catalogEntry } from "@/lib/mcp/write-catalog";
import { describeFile } from "@/lib/mcp/ai-file-rules";
import { aiFileContent, aiFileMeta } from "@/lib/mcp/ai-files";
import { errorForLog } from "@/lib/safe-error";
import { withSendReceipt } from "@/lib/whatsapp/send-receipt";
import { NO_ANSWER, WINDOW_CLOSED, windowOpen } from "@/lib/whatsapp/window";

export { DRAFTED_ACTIONS, draftPreview, editable, needsInAppApproval } from "@/lib/ai-draft-rules";

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export type DraftStatus = "PENDING" | "SENDING" | "SENT" | "RUNNING" | "DONE" | "FAILED" | "REJECTED" | "EXPIRED";

export type Draft = {
  id: string;
  companyId: string;
  conversationId: string;
  actionId: string;
  changes: Record<string, unknown>;
  preview: string;
  draftedById: string;
  draftedByName: string;
  /** The approval rules it was made under (APPROVAL_RULES). */
  rulesVersion: number;
  /** The AI app it was proposed through (its verified name, or "… (unverified name)"). */
  viaApp: string;
  kind: "reply" | "action";
  tier: string;
  target: string | null;
  before: Record<string, unknown> | null;
  beforeFp: string | null;
  confirmationId: string;
  assignedAgentId: string | null;
  status: DraftStatus;
  createdAt: Date;
  expiresAt: Date;
  decidedByName: string | null;
  decidedAt: Date | null;
  sentText: string | null;
  note: string | null;
  /** Type of the attached file; only the list queries read it. */
  fileMime: string | null;
};

type Row = Record<string, unknown>;
const rows = async (db: DB, q: ReturnType<typeof sql>): Promise<Row[]> => (await db.execute(q)) as unknown as Row[];
const str = (v: unknown) => (v == null ? "" : String(v));
const asObj = (v: unknown): Record<string, unknown> => (typeof v === "string" ? (JSON.parse(v) as Record<string, unknown>) : ((v ?? {}) as Record<string, unknown>));
const toDraft = (r: Row): Draft => ({
  id: str(r.id),
  companyId: str(r.company_id),
  conversationId: str(r.conversation_id),
  actionId: str(r.action_id),
  changes: asObj(r.changes),
  preview: str(r.preview),
  draftedById: str(r.drafted_by_member_id),
  rulesVersion: Number(r.rules_version ?? 1),
  draftedByName: str(r.drafted_by_name),
  viaApp: str(r.via_app) || "AI app",
  kind: str(r.kind) === "action" ? "action" : "reply",
  tier: str(r.tier),
  target: (r.target as string | null) ?? null,
  before: r.before == null ? null : asObj(r.before),
  beforeFp: (r.before_fp as string | null) ?? null,
  confirmationId: str(r.confirmation_id),
  assignedAgentId: (r.assigned_agent_id as string | null) ?? null,
  status: str(r.status) as DraftStatus,
  createdAt: new Date(r.created_at as string),
  expiresAt: new Date(r.expires_at as string),
  decidedByName: (r.decided_by_name as string | null) ?? null,
  decidedAt: r.decided_at ? new Date(r.decided_at as string) : null,
  sentText: (r.sent_text as string | null) ?? null,
  note: (r.note as string | null) ?? null,
  fileMime: (r.file_mime as string | null) ?? null,
});

/** The conversation a drafted action goes to: given, or the failed message's own (resend). */
async function targetConversation(db: DB, actionId: string, c: Record<string, unknown>): Promise<string | null> {
  if (actionId !== "resend_message") return str(c.conversationId) || null;
  const m = await db.query.message.findFirst({ where: and(eq(message.id, str(c.messageId)), bypassReadCache()), columns: { conversationId: true } });
  return m?.conversationId ?? null;
}

export type CreatedDraft = { id: string; conversationId: string; approver: string; changes: Record<string, unknown>; twin: string | null };

export { templateSource } from "@/lib/mcp/real-template";

/**
 * The rules a pending approval was created under. Bumped when what an approval
 * may contain changes, so nothing stored under older rules can be approved
 * (re-review of #266, S2): version 2 = real template bodies, high tier only on
 * /ai-actions. Rows from before the column existed read as 1.
 */
export const APPROVAL_RULES = 4; // 3: removal cards + the typed confirmation (owner 2026-12-23); 4: cards name the customer and the amount
// Constant ids from ai-draft-rules (snake_case, no quotes), so a literal list is safe here.
const draftedList = `(${DRAFTED_ACTIONS.map((x) => `'${x}'`).join(", ")})`;

/**
 * What the approver reads, and what is sent, for a drafted action (reviews of
 * #266, item 4 and S1): never the AI's own wording of it. A template is shown as
 * its approved body with the variables filled, and that text is what the chat
 * log records; a resend shows the original message.
 */
async function realDraft(db: DB, drafter: { id: string; companyId: string }, actionId: string, c: Record<string, unknown>): Promise<{ changes: Record<string, unknown>; preview: string } | { error: string }> {
  if (actionId === "resend_message") {
    const m = await db.query.message.findFirst({ where: and(eq(message.id, str(c.messageId)), bypassReadCache()), columns: { body: true, type: true } });
    if (!m) return { error: "That message was not found." };
    return { changes: c, preview: `Send again (${m.type}): ${m.body ?? ""}` };
  }
  if (actionId === "send_attachment") {
    const f = await aiFileMeta(db, drafter, c.fileId);
    if (!f) return { error: "The attached file is no longer held. Attach it again and propose again." };
    return { changes: c, preview: `File: ${describeFile(f)}${str(c.caption).trim() ? `\nCaption: ${str(c.caption).trim()}` : ""}` };
  }
  if (actionId === "send_contact_card") {
    const p = await db.query.contact.findFirst({ where: and(eq(contact.id, str(c.contactId)), eq(contact.companyId, drafter.companyId)), columns: { name: true, phone: true } });
    if (!p) return { error: "The contact on the card was not found in this company." };
    return { changes: c, preview: `Contact card: ${p.name?.trim() || "no name"} (${p.phone})` };
  }
  const r = await withRealTemplates(actionId, c);
  if ("error" in r) return r;
  const off = await optOutWords(db, drafter.companyId, actionId, r.changes);
  return { changes: r.changes, preview: `${r.shown ?? draftPreview(actionId, r.changes)}${off ? `\n\nCareful: ${off}` : ""}` };
}

/**
 * At the moment of approval (review of #266, item 5): the admin's switches for
 * this action (main, module, high) and the proposer's AI Connector access, as
 * they are NOW. Switched off or access removed since: refused, nothing runs.
 */
async function stillAllowed(db: DB, d: Draft): Promise<string | null> {
  const e = catalogEntry(d.actionId);
  if (!e) return "That action is from an older version of the connector. Propose it again.";
  const off = switchRefusal(await readSwitches(db), e);
  if (off) return off;
  const who = (await rows(db, sql`select email, role, active, status from connect.member where id = ${d.draftedById}`))[0];
  if (!who || who.active !== true || who.status === "disabled" || !(await hasMcpAccess(db, str(who.email), str(who.role)))) {
    return `${d.draftedByName}'s AI Connector access was removed, so this AI proposal can no longer be carried out.`;
  }
  return null;
}

/**
 * Why WhatsApp would refuse this draft now, or null: only a template (also a
 * template sent again) goes out once the customer's 24-hour window is closed.
 */
async function windowRefusal(db: DB, conversationId: string, actionId: string, c: Record<string, unknown>): Promise<string | null> {
  if (actionId === "send_template_message") return null;
  if (actionId === "resend_message") {
    const m = await db.query.message.findFirst({ where: and(eq(message.id, str(c.messageId)), bypassReadCache()), columns: { type: true, body: true, status: true, direction: true, createdAt: true, interactivePayload: true } });
    // What the app would refuse after the approval (logs/actions.ts) is said before it.
    if (!m || m.direction !== "OUT" || m.status !== "FAILED") return "Only a failed outgoing message can be sent again, and this one did not fail.";
    if (m.type !== "TEXT" && m.type !== "TEMPLATE") return "Only a text or a template message can be sent again. Attach the file again instead.";
    if (m.type === "TEMPLATE" && !(m.interactivePayload as { template?: unknown } | null)?.template) return "This template message is from before Houzs Connect kept its details, so it cannot be repeated exactly. Send the template again instead.";
    // Sent again by hand (System Logs) leaves the first row as failed: the customer must not get it a second time.
    const again = (await rows(db, sql`
      select to_char(created_at at time zone 'Asia/Kuala_Lumpur', 'DD Mon HH24:MI') as at from connect.message
      where conversation_id = ${conversationId} and direction = 'OUT' and status <> 'FAILED' and type = ${m.type}
        and coalesce(body, '') = ${m.body ?? ""} and created_at > ${m.createdAt.toISOString()}::timestamptz and now() is not null
      order by created_at limit 1
    `))[0];
    if (again) return `This message was already sent again at ${str(again.at)}, so the customer has it.`;
    if (m.type === "TEMPLATE") return null;
  }
  const conv = await db.query.conversation.findFirst({ where: and(eq(conversation.id, conversationId), bypassReadCache()), columns: { windowExpiresAt: true } });
  return windowOpen(conv?.windowExpiresAt, Date.now()) ? null : WINDOW_CLOSED;
}

/** What was written in the chat after the draft was proposed; the approver reads it before anything goes out. */
export type NewerMessage = { id: string; from: "customer" | "us"; who: string; text: string; at: string };
const NEWER_MAX = 50;

/**
 * The chat since the draft: what is new (oldest first), how many more there are
 * than shown, and the id of the last message of all, for the claim.
 */
async function sinceDraft(db: DB, d: Draft): Promise<{ newer: NewerMessage[]; hidden: number; last: string }> {
  // before_fp of a reply draft = the chat's last message when it was proposed
  // ("" = none yet). A draft from before that was kept: the last one when it was made.
  const base =
    d.beforeFp === null
      ? sql`select created_at, id from connect.message where conversation_id = ${d.conversationId} and created_at <= (select created_at from connect.mcp_ai_approvals where id = ${d.id}) order by created_at desc, id desc limit 1`
      : sql`select created_at, id from connect.message where id = ${d.beforeFp}`;
  const r = await rows(db, sql`
    with base as (${base})
    select m.id, m.direction, m.is_bot, m.body, m.type, m.created_at, s.name as sender, count(*) over () as total
    from connect.message m left join connect.member s on s.id = m.sent_by_member_id
    where m.conversation_id = ${d.conversationId}
      and (not exists (select 1 from base) or (m.created_at, m.id) > (select created_at, id from base))
      and now() is not null
    order by m.created_at desc, m.id desc limit ${NEWER_MAX}
  `);
  const last = r.length ? str(r[0].id) : str((await rows(db, sql`select id from connect.message where conversation_id = ${d.conversationId} and now() is not null order by created_at desc, id desc limit 1`))[0]?.id);
  const newer = r.reverse().map((x) => ({
    id: str(x.id),
    from: x.direction === "IN" ? ("customer" as const) : ("us" as const),
    who: x.direction === "IN" ? "Customer" : x.is_bot ? "Automatic message" : str(x.sender) || "Colleague",
    text: str(x.body) || `[${str(x.type).toLowerCase()}]`,
    at: new Date(x.created_at as string).toISOString(),
  }));
  return { newer, hidden: Math.max(0, Number(r[0]?.total ?? 0) - newer.length), last };
}

/**
 * The same thing already waiting, or done in the last 24 hours, in words; null
 * when none. A message is the same when the same words, template or file go to
 * the same chat, whoever proposed it; any other action, when the same person
 * proposed it with the same values.
 */
export async function findTwin(db: DB, me: { id: string; companyId: string }, actionId: string, changes: Record<string, unknown>): Promise<string | null> {
  await ensureMcpTables(db);
  let same;
  if ((DRAFTED_ACTIONS as readonly string[]).includes(actionId)) {
    const real = await realDraft(db, me, actionId, changes);
    if ("error" in real) return null;
    same = sql`kind = 'reply' and preview = ${real.preview} and conversation_id = ${(await targetConversation(db, actionId, changes)) ?? ""}`;
  } else {
    const rt = await withRealTemplates(actionId, changes);
    if ("error" in rt) return null;
    same = sql`kind = 'action' and drafted_by_member_id = ${me.id} and changes - 'preview' = ${JSON.stringify(rt.changes)}::jsonb - 'preview'`;
  }
  const x = (await rows(db, sql`
    select status, drafted_by_name, drafted_by_member_id, to_char(coalesce(decided_at, created_at) at time zone 'Asia/Kuala_Lumpur', 'DD Mon HH24:MI') as at
    from connect.mcp_ai_approvals
    where company_id = ${me.companyId} and action_id = ${actionId} and created_at > now() - interval '24 hours'
      and (status in ('SENDING', 'RUNNING', 'SENT', 'DONE') or (status = 'PENDING' and expires_at > now()))
      and ${same}
    order by (status = 'PENDING') desc, created_at desc limit 1
  `))[0];
  if (!x) return null;
  const who = str(x.drafted_by_member_id) === me.id ? "you" : str(x.drafted_by_name) || "a colleague";
  return x.status === "PENDING"
    ? `the same thing, proposed by ${who} at ${str(x.at)}, is already waiting for approval. Approving both does it twice.`
    : `the same thing, proposed by ${who}, was already approved at ${str(x.at)}. Approving this does it again.`;
}

/** A reply to a resolved chat is refused before the person is asked, with the way out. */
export const closedChat = (conversationId: string): string =>
  `This chat is resolved, so nothing can be sent in it. Ask the person whether to reopen it (propose_reopen_conversation with conversationId ${conversationId}), then propose the message again.`;

type Checked = {
  c: { id: string; assignedAgentId: string | null; contactId: string; assignedAgent: { name: string } | null };
  real: { changes: Record<string, unknown>; preview: string };
};

/**
 * Whether a message to a customer could be drafted now: the chat is this
 * company's and open, WhatsApp's window allows it, the template is real. Asked
 * when it is proposed, so the person never says yes to something that cannot go
 * out, and again when the draft is stored.
 */
export async function checkDraft(db: DB, a: { actionId: string; changes: Record<string, unknown>; drafter: { id: string; companyId: string } }): Promise<{ error: string } | Checked> {
  await ensureMcpTables(db);
  const convId = await targetConversation(db, a.actionId, a.changes);
  if (!convId) return { error: "That conversation or message was not found." };
  const c = await db.query.conversation.findFirst({
    where: and(eq(conversation.id, convId), bypassReadCache()),
    columns: { id: true, status: true, assignedAgentId: true, contactId: true },
    with: { contact: { columns: { companyId: true, blocked: true, name: true, phone: true } }, assignedAgent: { columns: { name: true } } },
  });
  if (!c || c.contact.companyId !== a.drafter.companyId) return { error: "That conversation is not in this company." };
  if (c.status === "CLOSED") return { error: closedChat(convId) };
  if (c.contact.blocked) return { error: blockedWords(c.contact.name?.trim() || c.contact.phone) };
  // In full: the connector refuses a proposal with a value too large to show (catalog-actions unshowable).
  const real = await realDraft(db, a.drafter, a.actionId, a.changes);
  if ("error" in real) return { error: real.error };
  const shut = await windowRefusal(db, c.id, a.actionId, real.changes);
  if (shut) return { error: shut };
  return { c, real };
}

/**
 * confirm_action's half: store the draft (nothing goes to WhatsApp) and record
 * who drafted it via the AI connector. `drafter` is the confirming person.
 */
export async function createDraft(
  db: DB,
  a: { actionId: string; tier: string; changes: Record<string, unknown>; drafter: { id: string; name: string; email: string; companyId: string }; confirmationId: string; viaApp: string }
): Promise<CreatedDraft | { error: string }> {
  const ok = await checkDraft(db, a);
  if ("error" in ok) return ok;
  const { c, real } = ok;
  const preview = real.preview;
  const id = `aid_${crypto.randomUUID().replace(/-/g, "")}`;
  const twin = await findTwin(db, a.drafter, a.actionId, a.changes);
  // The chat as it stood when the person asked (the proposal), not when they said yes.
  const last = (await rows(db, sql`
    select id from connect.message where conversation_id = ${c.id}
      and created_at <= coalesce((select created_at from connect.mcp_pending_actions where id = ${a.confirmationId}), now())
    order by created_at desc, id desc limit 1
  `))[0];
  await db.execute(sql`
    insert into connect.mcp_ai_approvals
      (id, kind, company_id, conversation_id, action_id, tier, changes, preview, drafted_by_member_id, drafted_by_name, drafted_by_email, via_app, confirmation_id, assigned_agent_id, before_fp, expires_at, rules_version)
    values (${id}, 'reply', ${a.drafter.companyId}, ${c.id}, ${a.actionId}, ${a.tier}, ${JSON.stringify(real.changes)}::jsonb, ${preview}, ${a.drafter.id}, ${a.drafter.name},
      ${a.drafter.email}, ${a.viaApp}, ${a.confirmationId}, ${c.assignedAgentId ?? null}, ${str(last?.id)}, now() + make_interval(secs => ${DRAFT_TTL_MS / 1000}), ${APPROVAL_RULES})
  `);
  await recordAuditEvent(db, {
    table: "mcp_ai_approvals",
    recordId: id,
    action: "ai_draft_created",
    companyId: a.drafter.companyId,
    conversationId: c.id,
    contactId: c.contactId,
    after: { status: "PENDING", text: preview },
    detail: { actionId: a.actionId, confirmationId: a.confirmationId, draftedBy: a.drafter.name, viaApp: a.viaApp, via: "ai_connector" },
    actor: { kind: "member", memberId: a.drafter.id, name: a.drafter.name, email: a.drafter.email, companyId: a.drafter.companyId, via: "ai_connector", onBehalfOf: null },
  });
  const approver = c.assignedAgent?.name ? `${c.assignedAgent.name} (the chat's agent) or a supervisor` : "a supervisor (the chat has no agent)";
  return { id, conversationId: c.id, approver, changes: real.changes, twin };
}

/**
 * Pending drafts whose time is up, whose chat closed, or whose chat moved to
 * another agent become EXPIRED (one audit row each). Returns how many.
 */
export async function expireStale(db: DB, conversationId: string): Promise<number> {
  await ensureMcpTables(db);
  const gone = await rows(db, sql`
    update connect.mcp_ai_approvals d set status = 'EXPIRED', decided_at = now(),
      note = case
        when d.rules_version < ${APPROVAL_RULES} or d.action_id not in ${sql.raw(draftedList)} then 'Made under older rules for AI drafts; propose it again.'
        when c.status = 'CLOSED' then 'The chat was closed.'
        when c.assigned_agent_id is distinct from d.assigned_agent_id then 'The chat was handed to another agent.'
        else 'Not approved within 24 hours.' end
    from connect.conversation c
    where d.conversation_id = ${conversationId} and d.kind = 'reply' and c.id = d.conversation_id and d.status = 'PENDING'
      and (d.expires_at <= now() or c.status = 'CLOSED' or c.assigned_agent_id is distinct from d.assigned_agent_id
        or d.rules_version < ${APPROVAL_RULES} or d.action_id not in ${sql.raw(draftedList)})
    returning d.id, d.company_id, d.preview, d.note
  `);
  for (const g of gone) {
    await recordAuditEvent(db, {
      table: "mcp_ai_approvals",
      recordId: str(g.id),
      action: "ai_draft_expired",
      companyId: str(g.company_id),
      conversationId,
      before: { status: "PENDING", text: str(g.preview) },
      after: { status: "EXPIRED" },
      detail: { reason: str(g.note) },
    });
  }
  return gone.length;
}

/** The attached file's type, for the lists (null: no file, or it is gone). */
const fileMime = sql`(select f.mime from connect.mcp_ai_file f where f.id = a.changes->>'fileId' and f.company_id = a.company_id) as file_mime`;

/** Where the person deciding looks at the attached file, or null. */
export const approvalFileView = (d: Draft): { src: string; image: boolean } | null =>
  approvalHasFile(d) && d.fileMime ? { src: `/api/ai-file/${d.id}`, image: d.fileMime.startsWith("image/") } : null;

/** The chat's drafts, newest first (pending ones expired first if stale). */
export async function listDrafts(db: DB, conversationId: string, limit = 10): Promise<Draft[]> {
  await expireStale(db, conversationId);
  const r = await rows(db, sql`
    select a.*, ${fileMime} from connect.mcp_ai_approvals a where conversation_id = ${conversationId} and kind = 'reply'
    order by (status = 'PENDING') desc, created_at desc limit ${limit}
  `);
  return r.map(toDraft);
}

/**
 * Who may approve: the chat's assigned agent, or a supervisor (round3.moodScanAllowed:
 * Manager, Admin, Owner, Super Admin) who sees the chat in their inbox. The person
 * who drafted it is held to the same rule - no exception either way.
 */
export async function mayApprove(db: DB, me: CurrentMember, conversationId: string): Promise<boolean> {
  const c = await db.query.conversation.findFirst({
    where: and(eq(conversation.id, conversationId), bypassReadCache()),
    columns: { assignedAgentId: true },
    with: { contact: { columns: { companyId: true } } },
  });
  if (!c || c.contact.companyId !== me.companyId) return false;
  if (c.assignedAgentId && c.assignedAgentId === me.id) return true;
  if (!moodScanAllowed(me.role)) return false;
  const scope = await unifiedConversationWhere(db, await inboxScopes(db, me));
  const seen = await db.select({ id: conversation.id }).from(conversation).where(and(eq(conversation.id, conversationId), scope)).limit(1);
  return seen.length > 0;
}

/** True when the approval carries a file the person can look at first. */
const approvalHasFile = (d: Pick<Draft, "actionId" | "changes">): boolean => !!catalogEntry(d.actionId)?.file && typeof d.changes.fileId === "string";

/** The file on a WAITING approval, for someone who may decide it: the chat's approvers for a draft, the proposer for an action. */
export async function approvalFile(db: DB, me: CurrentMember, id: string) {
  await ensureMcpTables(db);
  const found = (await rows(db, sql`select * from connect.mcp_ai_approvals where id = ${id} and status = 'PENDING' and expires_at > now()`))[0];
  if (!found || str(found.company_id) !== me.companyId) return null;
  const d = toDraft(found);
  if (!approvalHasFile(d)) return null;
  const may = d.kind === "action" ? d.draftedById === me.id : await mayApprove(db, me, d.conversationId);
  return may ? aiFileContent(db, me.companyId, d.changes.fileId) : null;
}

/** One run of the app's own send, as the approver (write-registry.runBinding in the app). */
export type DraftRunner = (
  actionId: string,
  changes: Record<string, unknown>,
  as: { memberId: string; confirmationId: string }
) => Promise<{ kind: "returned"; value: unknown } | { kind: "response"; status: number; body: unknown } | { kind: "redirect"; to: string } | { kind: "threw"; message: string }>;

export type Decision = { ok: true; message: string; conversationId: string } | { ok: false; error: string; conversationId?: string; newer?: NewerMessage[]; hidden?: number };

/**
 * Approve (optionally with edited words) or reject a draft, as `me`. Double-click
 * safe: only one call claims it. `seenLast` is the id of the newest message the
 * approver was shown after being stopped; without it, anything written in the
 * chat since the proposal stops the send.
 */
export async function decideDraft(
  db: DB,
  me: CurrentMember,
  draftId: string,
  decision: "approve" | "reject",
  run: DraftRunner,
  editedText?: string | null,
  seenLast?: string | null
): Promise<Decision> {
  await ensureMcpTables(db);
  const found = (await rows(db, sql`select * from connect.mcp_ai_approvals where id = ${draftId} and kind = 'reply'`))[0];
  if (!found || str(found.company_id) !== me.companyId) return { ok: false, error: "That AI draft was not found." };
  const d = toDraft(found);
  const convId = d.conversationId;
  if (!(await mayApprove(db, me, convId))) {
    return { ok: false, error: "Only the chat's assigned agent or a supervisor of this chat can approve or reject an AI draft.", conversationId: convId };
  }
  await expireStale(db, convId);
  const actor = { kind: "member" as const, memberId: me.id, name: me.name, email: me.email, companyId: me.companyId, via: "web", onBehalfOf: null };
  const audit = (action: string, before: unknown, after: unknown, detail: Record<string, unknown> = {}) =>
    recordAuditEvent(db, { table: "mcp_ai_approvals", recordId: d.id, action, companyId: me.companyId, conversationId: convId, before, after, detail: { actionId: d.actionId, draftedBy: d.draftedByName, ...detail }, actor });

  if (decision === "reject") {
    const r = await rows(db, sql`
      update connect.mcp_ai_approvals set status = 'REJECTED', decided_by_member_id = ${me.id}, decided_by_name = ${me.name}, decided_at = now()
      where id = ${d.id} and status = 'PENDING' returning id
    `);
    if (!r.length) return { ok: false, error: stateText(await currentStatus(db, d.id)), conversationId: convId };
    await audit("ai_draft_rejected", { status: "PENDING", text: d.preview }, { status: "REJECTED" });
    return { ok: true, message: "AI draft rejected. Nothing was sent.", conversationId: convId };
  }

  // Sent, rejected or expired already: said first. "Not sent yet" about a message that went out invites a second one.
  if (d.status !== "PENDING") return { ok: false, error: stateText(await currentStatus(db, d.id)), conversationId: convId };
  const text = editedText == null ? null : String(editedText).trim();
  if (text !== null && !editable(d.actionId)) return { ok: false, error: "Only a plain reply can be edited; reject this one and send your own.", conversationId: convId };
  if (text !== null && !text) return { ok: false, error: "The edited reply is empty.", conversationId: convId };
  const edited = text !== null && text !== str(d.changes.body);
  const blocked = await stillAllowed(db, d);
  if (blocked) return { ok: false, error: blocked, conversationId: convId };
  // Re-review of #266, S2: only what is a chat draft under today's rules (a
  // high-tier action is approved by its proposer on /ai-actions instead).
  if (!(DRAFTED_ACTIONS as readonly string[]).includes(d.actionId) || catalogEntry(d.actionId)?.tier !== "normal" || d.rulesVersion < APPROVAL_RULES) {
    return { ok: false, error: "This AI draft was made under older rules and cannot be sent. Reject it and propose it again.", conversationId: convId };
  }
  // The real template again, now (S1): if Meta's approved text changed since the
  // draft was shown, the approver has not seen what would go out.
  const base = edited ? { ...d.changes, body: text } : d.changes;
  const rt = await withRealTemplates(d.actionId, base);
  if ("error" in rt) return { ok: false, error: rt.error, conversationId: convId };
  if (!sameTemplate(base, rt.changes)) {
    return { ok: false, error: "The approved template changed at WhatsApp since this draft was made, so it was not sent. Reject it and propose it again.", conversationId: convId };
  }
  const changes = rt.changes;

  const shut = await windowRefusal(db, convId, d.actionId, changes);
  if (shut) return { ok: false, error: `Not sent: ${shut}`, conversationId: convId };
  const { newer, hidden, last: lastSeen } = await sinceDraft(db, d);
  if (newer.length && lastSeen !== seenLast) {
    return { ok: false, error: "Not sent yet: someone wrote in this chat after this reply was drafted. Read the new messages, then send it anyway, edit it or reject it.", conversationId: convId, newer, hidden };
  }

  // The claim: one approval wins, a second click finds it SENDING / SENT. A
  // message that arrives between the check above and here stops it too.
  const claimed = await rows(db, sql`
    update connect.mcp_ai_approvals set status = 'SENDING', decided_by_member_id = ${me.id}, decided_by_name = ${me.name}, decided_at = now()
    where id = ${d.id} and status = 'PENDING' and expires_at > now()
      and coalesce((select id from connect.message where conversation_id = ${convId} order by created_at desc, id desc limit 1), '') = ${lastSeen}
    returning id
  `);
  if (!claimed.length) {
    const now = await currentStatus(db, d.id);
    if (now?.status === "PENDING") return { ok: false, error: "Not sent yet: a new message just arrived in this chat. Read it, then decide again.", conversationId: convId, ...(await sinceDraft(db, d)) };
    return { ok: false, error: stateText(now), conversationId: convId };
  }

  const { value: outcome, sends } = await withSendReceipt(() => run(d.actionId, changes, { memberId: me.id, confirmationId: d.id }));
  const refused = sends.find((x) => x.ok === false);
  let failed: string | null = null;
  if (refused) failed = `WhatsApp did not take it: ${refused.reason ?? "no reason given."}`;
  else if (sends.some((x) => x.ok === null)) failed = NO_ANSWER;
  else if (outcome.kind === "threw" && sends.length) console.error(`[ai-draft] ${d.actionId} threw after sending:`, errorForLog(outcome.message));
  else if (outcome.kind === "threw") {
    console.error(`[ai-draft] ${d.actionId} threw:`, errorForLog(outcome.message));
    failed = "Houzs Connect could not send it just now.";
  } else if (outcome.kind === "redirect") failed = "Houzs Connect refused it (not signed in, or no access).";
  else if (outcome.kind === "response" && (outcome.status < 200 || outcome.status >= 300)) failed = `Houzs Connect refused it (${outcome.status}).`;
  else if (outcome.kind === "returned" && outcome.value && typeof outcome.value === "object" && ((outcome.value as Row).ok === false || typeof (outcome.value as Row).error === "string")) {
    failed = str((outcome.value as Row).error) || "Houzs Connect refused it.";
  }
  // A void send says nothing: the rows it wrote decide, never another message in the thread.
  if (!failed && !sends.length && outcome.kind === "returned" && (outcome.value === undefined || outcome.value === null)) {
    failed = "Houzs Connect did not send it (its own checks refused it: permission, or a blocked customer).";
  }
  // What the customer got: the template's own text, without the "Careful" line written for the approver.
  const sentText = d.actionId === "send_message" ? str(changes.body) : (d.actionId === "send_template_message" && str(changes.preview)) || d.preview;
  await db.execute(sql`
    update connect.mcp_ai_approvals set status = ${failed ? "FAILED" : "SENT"}, sent_text = ${failed ? null : sentText}, note = ${failed ?? (edited ? "Edited before sending." : null)}
    where id = ${d.id}
  `);
  await audit(
    failed ? "ai_draft_failed" : edited ? "ai_draft_edited_sent" : "ai_draft_approved",
    { status: "PENDING", text: d.preview },
    { status: failed ? "FAILED" : "SENT", text: failed ? null : sentText },
    failed ? { reason: failed } : { edited }
  );
  if (failed) return { ok: false, error: failed === NO_ANSWER ? failed : `Not sent: ${failed}`, conversationId: convId };
  return { ok: true, message: edited ? "Your edited reply was handed to WhatsApp." : "Approved and handed to WhatsApp.", conversationId: convId };
}

async function currentStatus(db: DB, id: string): Promise<{ status: string; note: string | null } | null> {
  const r = (await rows(db, sql`select status, note from connect.mcp_ai_approvals where id = ${id} and now() is not null`))[0];
  return r ? { status: str(r.status), note: (r.note as string | null) ?? null } : null;
}

function stateText(s: { status: string; note: string | null } | null): string {
  if (!s) return "That AI draft was not found.";
  if (s.status === "EXPIRED") return `This AI draft expired and will not be sent${s.note ? `: ${s.note}` : "."}`;
  if (s.status === "SENDING" || s.status === "SENT") return "This AI draft was already approved.";
  if (s.status === "REJECTED") return "This AI draft was already rejected.";
  if (s.status === "FAILED") return `This AI draft was already approved. ${s.note === NO_ANSWER ? NO_ANSWER : "It could not be sent."}`;
  return "This AI draft can no longer be approved.";
}

// ── kind "action": high-risk actions, approved only by the person who proposed them ──

/** confirm_action's half for a high-risk action: stored for the proposer's click in the app; nothing runs. */
export async function queueAction(
  db: DB,
  a: {
    actionId: string;
    tier: string;
    target: string | null;
    changes: Record<string, unknown>;
    summary: string;
    before: Record<string, unknown> | null;
    beforeFp: string | null;
    proposer: { id: string; name: string; email: string; companyId: string };
    confirmationId: string;
    viaApp: string;
  }
): Promise<{ id: string }> {
  await ensureMcpTables(db);
  const id = `aia_${crypto.randomUUID().replace(/-/g, "")}`;
  await db.execute(sql`
    insert into connect.mcp_ai_approvals
      (id, kind, company_id, action_id, tier, target, changes, preview, before, before_fp, drafted_by_member_id, drafted_by_name, drafted_by_email, via_app, confirmation_id, expires_at, rules_version)
    values (${id}, 'action', ${a.proposer.companyId}, ${a.actionId}, ${a.tier}, ${a.target}, ${JSON.stringify(a.changes)}::jsonb, ${a.summary},
      ${a.before === null ? null : JSON.stringify(a.before)}::jsonb, ${a.beforeFp}, ${a.proposer.id}, ${a.proposer.name}, ${a.proposer.email}, ${a.viaApp},
      ${a.confirmationId}, now() + make_interval(secs => ${DRAFT_TTL_MS / 1000}), ${APPROVAL_RULES})
  `);
  await recordAuditEvent(db, {
    table: "mcp_ai_approvals",
    recordId: id,
    action: "ai_action_proposed",
    companyId: a.proposer.companyId,
    before: a.before,
    after: { status: "PENDING", changes: a.changes },
    detail: { actionId: a.actionId, confirmationId: a.confirmationId, proposedBy: a.proposer.name, viaApp: a.viaApp, via: "ai_connector" },
    actor: { kind: "member", memberId: a.proposer.id, name: a.proposer.name, email: a.proposer.email, companyId: a.proposer.companyId, via: "ai_connector", onBehalfOf: null },
  });
  return { id };
}

/** Pending high-risk actions past their 24 hours become EXPIRED (one audit row each). */
export async function expireActions(db: DB, memberId: string): Promise<number> {
  await ensureMcpTables(db);
  const gone = await rows(db, sql`
    update connect.mcp_ai_approvals set status = 'EXPIRED', decided_at = now(),
      note = case when rules_version < ${APPROVAL_RULES} then 'Made under older rules for AI actions; propose it again.' else 'Not approved within 24 hours.' end
    where kind = 'action' and drafted_by_member_id = ${memberId} and status = 'PENDING' and (expires_at <= now() or rules_version < ${APPROVAL_RULES})
    returning id, company_id, action_id
  `);
  for (const g of gone) {
    await recordAuditEvent(db, { table: "mcp_ai_approvals", recordId: str(g.id), action: "ai_action_expired", companyId: str(g.company_id), after: { status: "EXPIRED" }, detail: { actionId: str(g.action_id) } });
  }
  return gone.length;
}

/** The AI actions this person proposed: waiting ones first, then the latest decided. */
export async function listMyActions(db: DB, me: Pick<CurrentMember, "id" | "companyId">, limit = 50): Promise<Draft[]> {
  await expireActions(db, me.id);
  const r = await rows(db, sql`
    select a.*, ${fileMime} from connect.mcp_ai_approvals a where kind = 'action' and drafted_by_member_id = ${me.id} and company_id = ${me.companyId}
    order by (status = 'PENDING') desc, created_at desc limit ${limit}
  `);
  return r.map(toDraft);
}

/** How many AI actions wait for this person (the badge). */
export async function pendingActionCount(db: DB, me: Pick<CurrentMember, "id" | "companyId">): Promise<number> {
  await ensureMcpTables(db);
  const r = await rows(db, sql`
    select count(*)::int as n from connect.mcp_ai_approvals
    where kind = 'action' and drafted_by_member_id = ${me.id} and company_id = ${me.companyId} and status = 'PENDING' and expires_at > now()
  `);
  return Number(r[0]?.n ?? 0);
}

/** The approved run (catalog-actions runApproved as the signed-in person), injected by the server action. */
export type ActionRunner = (
  d: Draft
) => Promise<{ ok: boolean; text: string; status: number }>;

/** Approve or reject a high-risk action, as `me`. Only its proposer may; one call claims it. */
export async function decideAction(db: DB, me: CurrentMember, id: string, decision: "approve" | "reject", run: ActionRunner, typed?: string | null): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  await ensureMcpTables(db);
  await expireActions(db, me.id);
  const found = (await rows(db, sql`select * from connect.mcp_ai_approvals where id = ${id} and kind = 'action'`))[0];
  if (!found || str(found.company_id) !== me.companyId) return { ok: false, error: "That AI action was not found." };
  const d = toDraft(found);
  // Security review round 2 A: only the person who proposed it approves it.
  if (d.draftedById !== me.id) return { ok: false, error: "Only the person who proposed this AI action can approve or reject it." };
  const actor = { kind: "member" as const, memberId: me.id, name: me.name, email: me.email, companyId: me.companyId, via: "web", onBehalfOf: null };
  const audit = (action: string, after: unknown, detail: Record<string, unknown> = {}) =>
    recordAuditEvent(db, { table: "mcp_ai_approvals", recordId: d.id, action, companyId: me.companyId, before: d.before, after, detail: { actionId: d.actionId, viaApp: d.viaApp, ...detail }, actor });

  if (decision === "approve") {
    const blocked = await stillAllowed(db, d);
    if (blocked) return { ok: false, error: blocked };
    if (d.rulesVersion < APPROVAL_RULES) return { ok: false, error: "This AI action was made under older rules and cannot be run. Reject it and propose it again." };
    // A removal that cannot be undone: the record's own field, typed by this
    // person, on the server — not the page's disabled button (owner 2026-12-23).
    const want = typedConfirmation(catalogEntry(d.actionId) ?? ({} as never), d.before, d.changes);
    if (want && String(typed ?? "").trim() !== want.value) {
      return { ok: false, error: `Not approved: type the ${want.field} of the record exactly as the card shows it to confirm this removal. Nothing was changed.` };
    }
  }
  const status = decision === "reject" ? "REJECTED" : "RUNNING";
  const claimed = await rows(db, sql`
    update connect.mcp_ai_approvals set status = ${status}, decided_by_member_id = ${me.id}, decided_by_name = ${me.name}, decided_at = now()
    where id = ${d.id} and status = 'PENDING' and expires_at > now() returning id
  `);
  if (!claimed.length) return { ok: false, error: actionStateText(await currentStatus(db, d.id)) };
  if (decision === "reject") {
    await audit("ai_action_rejected", { status: "REJECTED" });
    return { ok: true, message: "Rejected. Nothing was changed." };
  }
  let r: { ok: boolean; text: string; status: number };
  try {
    r = await run(d);
  } catch (e) {
    console.error(`[ai-action] ${d.actionId} failed:`, errorForLog(e));
    r = { ok: false, text: "Houzs Connect could not do that just now.", status: 500 };
  }
  await db.execute(sql`update connect.mcp_ai_approvals set status = ${r.ok ? "DONE" : "FAILED"}, note = ${r.text} where id = ${d.id}`);
  await audit(r.ok ? "ai_action_approved" : "ai_action_failed", { status: r.ok ? "DONE" : "FAILED" }, { outcome: r.text });
  return r.ok ? { ok: true, message: r.text } : { ok: false, error: r.text };
}

function actionStateText(s: { status: string; note: string | null } | null): string {
  if (!s) return "That AI action was not found.";
  if (s.status === "EXPIRED" || s.status === "PENDING") return "This AI action expired (not approved within 24 hours) and will not run.";
  if (s.status === "RUNNING" || s.status === "DONE") return "This AI action was already approved.";
  if (s.status === "REJECTED") return "This AI action was already rejected.";
  if (s.status === "FAILED") return "This AI action was approved but did not go through.";
  return "This AI action can no longer be approved.";
}
