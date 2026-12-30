"use server";

import { isReviewEmail } from "@/lib/store-review";
import { demoNotice } from "@/lib/review-writes";
import { revalidatePath } from "next/cache";
import { and, asc, eq } from "drizzle-orm";
import { getCurrentMember } from "@/lib/current-member";
import { getDb } from "@/db/client";
import {
  contact,
  contactTag,
  conversationTag,
  message,
  payment,
  quickReply,
  tag,
} from "@/db/schema";
import { logActivity } from "@/lib/activity";
import { tagCompanyId } from "@/lib/tag-scope";
import { applyTag } from "@/lib/automation/stage-apply";
import { recordInbound, sendOutbound } from "@/lib/whatsapp/transport";
import {
  addConversationNoteCore,
  assignConversationCore,
  authorizeInboxWrite,
  sendReplyCore,
  setConversationStatusCore,
  type ConversationStatus,
} from "@/lib/inbox-writes";
import type { InboxWrite } from "@/lib/inbox-guard";
import { countPlaceholders, listTemplates, templateConfig } from "@/lib/whatsapp/templates";
import {
  handleCustomerReply,
  handleReceipt,
  handleInboundMessage,
  handleTagAdded,
} from "@/lib/automation/dispatch";
import { isLive } from "@/lib/whatsapp/cloud-api";
import { onPaymentVerified, paymentErpLock } from "@/lib/sync/erp-payments";
import { mayConfirmPayments } from "@/lib/payment-access";
import { myModules } from "@/lib/full-access";
import { reviewSendableTemplates } from "@/lib/review-examples";

/**
 * A signed-in member, and the conversation must be in THEIR company.
 *
 * Server actions are reachable by anyone who can POST — the (app) layout's
 * redirect only guards page rendering, not these. Every mutation below used to
 * take a conversationId and act on it with no check at all, which meant an
 * unauthenticated caller could reassign conversations, close them, retag them,
 * or mark a payment verified. The company check matters too: an id from another
 * tenant is not this member's to touch.
 */
async function authorizeConversation(conversationId: string, write: InboxWrite = "other") {
  if (!conversationId) return null;
  const me = await getCurrentMember();
  if (!me) return null;
  const db = getDb();
  // The company rule (shared with the AI Connector, lib/inbox-writes.ts), then
  // the rail's visibility and the Roles switch the write needs (lib/inbox-guard.ts).
  const r = await authorizeInboxWrite(db, me, conversationId, write);
  // Thrown, not null: null reads as "refused", and the composer puts back what was typed only on an error.
  if (!r.ok && r.unread) throw new Error(r.error);
  if (!r.ok) return null;
  // Service switched off on Settings → Access: no changes to chats either.
  if (!(await myModules()).includes("inbox")) return null;
  return { me, db, convo: r.convo };
}

/** Demo-mode send: records an outbound agent message on the conversation. */
export async function sendMessage(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const body = String(formData.get("body") ?? "").trim();
  const kind = String(formData.get("kind") ?? "reply"); // reply | note
  const replyTo = String(formData.get("replyTo") ?? "").trim();
  if (!conversationId || !body) return;

  // A note stays inside the team; anything else goes to the customer.
  const auth = await authorizeConversation(conversationId, kind === "note" ? "other" : "reply");
  if (!auth) return;
  const { me, db } = auth;
  if (kind !== "note" && isReviewEmail(me.email)) await demoNotice(); // stored on the demo channel, never sent

  if (kind === "note") {
    await addConversationNoteCore(db, conversationId, me.id, body);
  } else {
    // Go through sendOutbound, which is the only path that actually reaches
    // Meta. This used to insert the row here and stop: every reply an operator
    // typed was written to our own database, rendered in the thread with a tick,
    // stamped SENT by us — and never sent. Nothing was ever handed to WhatsApp,
    // which is also why no delivery status ever came back for one (Meta had
    // never heard of the message). Automations looked fine throughout because
    // they always called sendOutbound.
    // Only a wamid from this same thread may be quoted; anything else would be
    // refused by Meta and fail the whole reply.
    const quoted = replyTo
      ? await db.query.message.findFirst({
          where: and(eq(message.conversationId, conversationId), eq(message.waMessageId, replyTo)),
          columns: { id: true },
        })
      : null;
    // lib/inbox-writes.ts: sendOutbound + clear unread — the AI Connector's
    // confirmed reply runs this same core.
    await sendReplyCore(db, conversationId, me.id, body, quoted ? replyTo : undefined);
  }
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * Send an approved template on a conversation.
 *
 * Outside the 24-hour window this is the ONLY thing WhatsApp will deliver, so
 * it is not an advanced feature — it is how every reminder, reschedule and
 * balance-collection message gets out. `params` fill the template's {{1}},
 * {{2}}, … in order; `preview` is the resolved copy we store on the message row
 * so the inbox shows what the customer actually received.
 */
export async function sendTemplateMessage(formData: FormData): Promise<void> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const templateName = String(formData.get("templateName") ?? "").trim();
  const language = String(formData.get("language") ?? "en").trim() || "en";
  const preview = String(formData.get("preview") ?? "").trim();
  const paramsRaw = String(formData.get("params") ?? "");
  if (!conversationId || !templateName) return;

  const auth = await authorizeConversation(conversationId, "reply");
  if (!auth) return;

  // One line per {{n}}. A blank one is never dropped: every value after it would move
  // into the slot before its own, and the customer would read a wrong message.
  const params = paramsRaw ? paramsRaw.split("\n").map((s) => s.trim()) : [];
  if (params.some((p) => !p)) throw new Error("Fill in every value of the template first.");

  if (isReviewEmail(auth.me.email)) await demoNotice();
  await sendOutbound(conversationId, preview || `[template: ${templateName}]`, {
    isBot: false,
    sentByMemberId: auth.me.id,
    type: "TEMPLATE",
    template: { name: templateName, lang: language, params },
  });

  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * The approved templates an agent may send, for the composer's picker. Null when
 * WhatsApp did not give the list: that is not the same as having none.
 */
export async function listSendableTemplates(): Promise<
  { name: string; language: string; category: string; body: string; placeholders: number }[] | null
> {
  const me = await getCurrentMember();
  // The review account is never shown the business's real templates (lib/store-review.ts): invented ones instead.
  if (!me) return [];
  if (isReviewEmail(me.email)) return reviewSendableTemplates();
  const cfg = templateConfig();
  if (!cfg) return [];
  const res = await listTemplates(cfg);
  if (!res.ok) return null;
  return res.templates
    .filter((t) => t.status === "APPROVED")
    .map((t) => ({
      name: t.name,
      language: t.language,
      category: t.category,
      body: t.body,
      placeholders: countPlaceholders(t.body),
    }));
}

/** Quick replies for the "/" shortcut and the + menu. */
export async function listQuickReplies(): Promise<{ shortcut: string; body: string }[]> {
  const me = await getCurrentMember();
  if (!me) return [];
  const db = getDb();
  const rows = await db.query.quickReply.findMany({
    where: eq(quickReply.companyId, me.companyId),
    orderBy: asc(quickReply.shortcut),
  });
  return rows.map((r) => ({ shortcut: r.shortcut, body: r.body }));
}

/** Assign a conversation to an agent and/or department. */
export async function assignConversation(formData: FormData): Promise<boolean> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const agentId = String(formData.get("assignedAgentId") ?? "");
  const departmentId = String(formData.get("assignedDepartmentId") ?? "");
  if (!conversationId) return false;

  const set: { assignedAgentId?: string | null; assignedDepartmentId?: string | null } = {};
  if (formData.has("assignedAgentId")) set.assignedAgentId = agentId || null;
  if (formData.has("assignedDepartmentId")) set.assignedDepartmentId = departmentId || null;
  if (!Object.keys(set).length) return false;

  const auth = await authorizeConversation(conversationId, "assign");
  if (!auth) return false;
  if (!(await assignConversationCore(auth.db, auth.me, auth.convo, set))) return false;
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
  return true;
}

/** Change conversation status (OPEN / CLOSED / QUEUE / PENDING). */
export async function setConversationStatus(formData: FormData): Promise<boolean> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const status = String(formData.get("status") ?? "OPEN").toUpperCase();
  if (!conversationId || !["OPEN", "CLOSED", "QUEUE", "PENDING"].includes(status)) return false;

  const auth = await authorizeConversation(conversationId);
  if (!auth) return false;
  await setConversationStatusCore(auth.db, auth.me, auth.convo, status as ConversationStatus);
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
  return true;
}

/** Add or remove a tag on a conversation + its contact. */
export async function toggleConversationTag(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const tagId = String(formData.get("tagId") ?? "");
  const remove = formData.get("remove") === "1";
  if (!conversationId || !tagId) return;

  const auth = await authorizeConversation(conversationId);
  if (!auth) return;
  const { db, convo } = auth;

  if (remove) {
    await db
      .delete(conversationTag)
      .where(and(eq(conversationTag.conversationId, conversationId), eq(conversationTag.tagId, tagId)));
    await db
      .delete(contactTag)
      .where(and(eq(contactTag.contactId, convo.contactId), eq(contactTag.tagId, tagId)));
  } else {
    // Only newly-added tags should fire the TAG_ADDED automations, so detect
    // whether the contact already had this tag before inserting.
    const already = await db.query.contactTag.findFirst({
      where: and(eq(contactTag.contactId, convo.contactId), eq(contactTag.tagId, tagId)),
    });
    const [tagRow, contactRow] = await Promise.all([
      db.query.tag.findFirst({ where: eq(tag.id, tagId) }),
      db.query.contact.findFirst({ where: eq(contact.id, convo.contactId) }),
    ]);
    // The tag must belong to the contact's tag list: the contact's own company,
    // or the company it follows for tags (tag-scope.ts). Anything else is another
    // company's tag and is refused.
    if (!tagRow || !contactRow || tagRow.companyId !== (await tagCompanyId(db, contactRow.companyId))) return;
    // Same rules as a flow: a stage tag takes its line's other stages off and
    // assigns the conversation (lib/automation/stage-apply.ts).
    await applyTag({ companyId: contactRow.companyId, contactId: contactRow.id, conversationId, tag: tagRow.name });

    if (!already) await handleTagAdded(contactRow.companyId, contactRow.id, tagRow.name);
  }
  const tagName = (await db.query.tag.findFirst({ where: eq(tag.id, tagId), columns: { name: true } }))?.name ?? null;
  await logActivity(db, {
    companyId: auth.convo.contact.companyId,
    actorMemberId: auth.me.id,
    entityType: "conversation",
    entityId: conversationId,
    action: remove ? "tag_removed" : "tag_added",
    detail: { tag: tagName },
  });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * The DEMO simulators below fabricate INBOUND customer activity, which drives
 * the automation engine — and in LIVE that engine sends real WhatsApp messages
 * and calls the owner's REST endpoints. They are refused outright once the
 * Worker is LIVE, on top of the normal auth check.
 */
function demoOnly(): boolean {
  return !isLive();
}

/** DEMO: simulate the customer tapping an interactive button, driving the automation. */
export async function demoTap(formData: FormData) {
  if (!demoOnly()) return;
  const conversationId = String(formData.get("conversationId") ?? "");
  const buttonId = String(formData.get("buttonId") ?? "");
  const buttonLabel = String(formData.get("buttonLabel") ?? "");
  if (!conversationId || !buttonId) return;

  const auth = await authorizeConversation(conversationId);
  if (!auth) return;
  const { convo } = auth;
  await recordInbound(conversationId, buttonLabel || buttonId, {
    type: "INTERACTIVE",
    interactivePayload: { tapped: buttonId },
  });
  await handleCustomerReply(convo.contactId, { buttonId });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/** DEMO: simulate the customer sending a payment receipt -> OCR -> record payment. */
export async function demoSendReceipt(formData: FormData) {
  if (!demoOnly()) return;
  const conversationId = String(formData.get("conversationId") ?? "");
  const text = String(formData.get("text") ?? "").trim();
  if (!conversationId || !text) return;
  if (!(await authorizeConversation(conversationId))) return;
  await recordInbound(conversationId, `[receipt] ${text}`, { type: "IMAGE" });
  await handleReceipt(conversationId, text);
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
  revalidatePath("/payments");
}

/** Verify or reject a captured payment. */
export async function setPaymentStatus(formData: FormData) {
  const paymentId = String(formData.get("paymentId") ?? "");
  const status = String(formData.get("status") ?? "");
  if (!paymentId || !["VERIFIED", "REJECTED", "PENDING"].includes(status)) return;

  // Marking money received is exactly the action that must not be reachable
  // without a session — and only for a payment in the member's own company.
  // Same bar as the Payments page (payments/actions.ts authorize): the
  // "Confirm payments" switch, not just a session.
  const me = await getCurrentMember();
  if (!me || !(await mayConfirmPayments(me))) return;
  const db = getDb();
  const row = await db.query.payment.findFirst({
    where: eq(payment.id, paymentId),
    with: { contact: true },
  });
  if (!row || row.contact.companyId !== me.companyId) return;
  // Already in the ERP: no reopen / reject here (erp-payments-core.ts erpLockReason).
  if (status !== "VERIFIED" && status !== row.status && (await paymentErpLock(db, paymentId))) return;

  await db
    .update(payment)
    .set({ status: status as "VERIFIED" | "REJECTED" | "PENDING" })
    .where(eq(payment.id, paymentId));
  // Verifying here (from the inbox) pushes the payment to the ERP too.
  if (status === "VERIFIED") await onPaymentVerified(db, paymentId);
  revalidatePath("/payments");
}

/** DEMO: simulate the customer sending a free-text message (drives collect_input). */
export async function demoCustomerText(formData: FormData) {
  if (!demoOnly()) return;
  const conversationId = String(formData.get("conversationId") ?? "");
  const text = String(formData.get("text") ?? "").trim();
  if (!conversationId || !text) return;

  const auth = await authorizeConversation(conversationId);
  if (!auth) return;
  const { convo } = auth;
  await recordInbound(conversationId, text, { type: "TEXT" });
  await handleInboundMessage(convo.contactId, { text }, convo.channelId);
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}
