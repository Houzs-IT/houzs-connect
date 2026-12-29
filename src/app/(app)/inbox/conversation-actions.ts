"use server";

import { revalidatePath } from "next/cache";
import { and, asc, desc, eq, ne } from "drizzle-orm";
import { getCurrentMember } from "@/lib/current-member";
import { can } from "@/lib/permissions";
import { NO_INBOX, NO_REPLY } from "@/lib/inbox-guard";
import { myModules } from "@/lib/full-access";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { mayMessageContact, NOT_MINE, notMine } from "@/lib/contact-access";
import { getDb } from "@/db/client";
import { channel, contact, conversation } from "@/db/schema";
import { getOrCreateConversation, sendOutbound } from "@/lib/whatsapp/transport";
import { NO_ANSWER } from "@/lib/whatsapp/window";
import { demoNotice } from "@/lib/review-writes";
import { isReviewEmail } from "@/lib/store-review";

/**
 * Start (or reopen) a conversation with a contact by sending an approved
 * template — the only thing WhatsApp delivers to someone who has not written
 * in the last 24 hours. Uses the company's default number; an existing open
 * conversation with the contact is reused rather than duplicated.
 */
export async function startConversation(formData: FormData): Promise<{ ok: true; id: string } | { ok: false; error: string; unknown?: true }> {
  const me = await getCurrentMember();
  if (!me) return { ok: false, error: "forbidden" };
  if (!(await myModules()).includes("inbox")) return { ok: false, error: NO_INBOX };
  // It sends a template to the customer: the Roles page's "Reply to customers"
  // (lib/inbox-guard.ts), like every other send from the inbox.
  if (!(await can(me, "reply"))) return { ok: false, error: NO_REPLY };
  const contactId = String(formData.get("contactId") ?? "");
  const templateName = String(formData.get("templateName") ?? "").trim();
  const language = String(formData.get("language") ?? "en").trim() || "en";
  const preview = String(formData.get("preview") ?? "").trim();
  const params = String(formData.get("params") ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!contactId || !templateName) return { ok: false, error: "missing" };

  const db = getDb();
  const target = await db.query.contact.findFirst({
    where: and(eq(contact.id, contactId), eq(contact.companyId, me.companyId)),
    columns: { id: true, blocked: true },
  });
  if (!target) return { ok: false, error: "forbidden" };
  if (target.blocked) return { ok: false, error: "blocked" };

  const ch = await db.query.channel.findFirst({
    where: eq(channel.companyId, me.companyId),
    orderBy: [desc(channel.isDefault), asc(channel.id)],
    columns: { id: true },
  });
  if (!ch) return { ok: false, error: "no_channel" };

  // Theirs to message: a chat they may already reply in, or their own customer
  // (lib/contact-access.ts). An open chat somebody else holds stays theirs.
  const open = await db.query.conversation.findFirst({
    where: and(eq(conversation.channelId, ch.id), eq(conversation.contactId, contactId), ne(conversation.status, "CLOSED")),
    orderBy: desc(conversation.createdAt),
    columns: { id: true, assignedAgentId: true, assignedDepartmentId: true },
  });
  const inChat = open ? await authorizeInboxWrite(db, me, open.id, "reply") : null;
  if (!inChat?.ok) {
    // Could not be checked is not "a colleague's customer".
    if (inChat?.unread) return { ok: false, error: inChat.error };
    if (!(await mayMessageContact(db, me, contactId))) return { ok: false, error: NOT_MINE[await notMine(db, contactId)] };
    if (open?.assignedAgentId || open?.assignedDepartmentId) return { ok: false, error: NOT_MINE.colleague };
  }
  const convo = await getOrCreateConversation(ch.id, contactId);
  // A new conversation started by an agent is theirs to follow up. Taking one a
  // department holds is assigning it.
  if (!convo.assignedAgentId && (!convo.assignedDepartmentId || (await can(me, "assign")))) {
    await db.update(conversation).set({ assignedAgentId: me.id }).where(eq(conversation.id, convo.id));
  }
  // The store review account: kept in its demo company, and transport.ts sends nothing for that.
  if (isReviewEmail(me.email)) await demoNotice();
  const sent = await sendOutbound(convo.id, preview || `[template: ${templateName}]`, {
    isBot: false,
    sentByMemberId: me.id,
    type: "TEMPLATE",
    template: { name: templateName, lang: language, params },
  });
  revalidatePath("/inbox");
  const stopped = sent?.interactivePayload as { optedOut?: boolean; reason?: string } | null;
  if (stopped?.optedOut) return { ok: false, error: stopped.reason ?? "not_sent" };
  // No answer from WhatsApp is not a refusal: the customer may have it, and a second try would send it twice.
  if (sent?.status === "FAILED" && (sent.interactivePayload as { unknown?: boolean } | null)?.unknown) return { ok: false, error: NO_ANSWER, unknown: true };
  if (!sent || sent.status === "FAILED") return { ok: false, error: "not_sent" };
  return { ok: true, id: convo.id };
}
