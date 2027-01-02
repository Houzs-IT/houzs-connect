"use server";

import { revalidatePath } from "next/cache";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { message, webhookEvent } from "@/db/schema";
import { bypassReadCache } from "@/db/fresh";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { ANSWER_SOURCE } from "@/lib/automation/answer-retry";
import { isSuperAdmin } from "@/lib/companies";
import { nothingSent, reviewer } from "@/lib/review-writes";
import { PERSON_SOURCE } from "@/lib/system-upgrade/held";
import { WINDOW_CLOSED, windowOpen } from "@/lib/whatsapp/window";
import { myModules } from "@/lib/full-access";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { approvedTemplateCategory } from "@/lib/whatsapp/templates";
import { sendOutbound, type TemplateSend } from "@/lib/whatsapp/transport";
import { isAutoReply } from "@/lib/waiting";

/**
 * Send a failed outbound message again, as a new message on the same
 * conversation. The failed row stays as the record of what went wrong.
 *
 * Text goes out as text, only while the customer's 24-hour window is open; a
 * template goes out with the same name, language and
 * parameters it was first sent with. Media and buttons are not resent here.
 */
export async function resendMessage(messageId: string): Promise<{ ok: boolean; id?: string; error?: string }> {
  if (await reviewer()) return nothingSent;
  const me = await getCurrentMember();
  if (!me) return { ok: false, error: "Not signed in." };
  if (!(await myModules()).includes("logs")) return { ok: false, error: "System Logs is not turned on for your account." };
  const db = getDb();
  const row = await db.query.message.findFirst({
    where: and(eq(message.id, messageId), bypassReadCache()),
    with: { conversation: { with: { contact: true } } },
  });
  if (!row || row.conversation.contact.companyId !== me.companyId) return { ok: false, error: "Not found." };
  // It is a reply to a customer: the same rule as the composer (the chat visible to them, "Reply to customers" on).
  const may = await authorizeInboxWrite(db, me, row.conversationId, "reply");
  if (!may.ok) return { ok: false, error: may.error };
  if (row.direction !== "OUT" || row.status !== "FAILED") return { ok: false, error: "Only a failed outgoing message can be sent again." };

  const payload = (row.interactivePayload ?? null) as { template?: TemplateSend; replyTo?: string; refused?: boolean; reason?: string } | null;
  const template = payload?.template;
  // Never given to WhatsApp at all (a flow step without a template): its reason says what to do first.
  if (payload?.refused) return { ok: false, error: payload.reason };
  if (row.type === "TEMPLATE" && !template) {
    return { ok: false, error: "This template message was sent before Connect kept its details, so it cannot be repeated exactly. Send it again from the conversation." };
  }
  if (row.type !== "TEMPLATE" && row.type !== "TEXT") {
    return { ok: false, error: "Only text and template messages can be sent again from here." };
  }

  // A customer who switched marketing off still gets service messages, not marketing ones.
  if (template && !row.conversation.contact.marketingOptIn) {
    const category = await approvedTemplateCategory(template.name);
    if (!category) return { ok: false, error: "This customer has marketing messages switched off, and it could not be checked whether this template is a marketing one. Nothing was sent. Try again in a while." };
    if (category.toUpperCase() === "MARKETING") return { ok: false, error: "This customer has marketing messages switched off, so this marketing message was not sent again." };
  }

  if (!template && !windowOpen(row.conversation.windowExpiresAt, Date.now())) return { ok: false, error: `${WINDOW_CLOSED} Nothing was sent.` };

  // A welcome or away message stays one: sent again, it is still no answer (lib/waiting.ts).
  const auto = isAutoReply(row.interactivePayload);
  const sent = await sendOutbound(row.conversationId, row.body ?? "", {
    isBot: auto,
    sentByMemberId: me.id,
    ...(auto ? { payload: { autoReply: true } } : {}),
    ...(template ? { type: "TEMPLATE" as const, template } : {}),
    replyTo: payload?.replyTo,
  });
  if (!sent) return { ok: false, error: "This customer is blocked, so nothing was sent." };
  revalidatePath("/logs");
  revalidatePath(`/inbox/${row.conversationId}`);
  if (sent.status === "FAILED") {
    const { reason: why, unknown } = (sent.interactivePayload ?? {}) as { reason?: string; unknown?: boolean };
    if (unknown) return { ok: false, error: why };
    return { ok: false, error: `WhatsApp refused it again${why ? `: ${why}` : "."}` };
  }
  return { ok: true, id: sent.id };
}

/**
 * A person has dealt with a WhatsApp delivery or a customer's answer that Connect could not
 * finish by itself. It only closes the row: nothing is sent to the customer or to the ERP.
 */
export async function closeForPerson(eventId: string): Promise<{ ok: boolean; error?: string }> {
  if (await reviewer()) return nothingSent;
  const me = await getCurrentMember();
  // The same people as the tab itself: the rows are of every company.
  if (!me || !isSuperAdmin(me.role)) return { ok: false, error: "Only a Super Admin can do this." };
  const closed = { closedBy: me.name, closedAt: new Date().toISOString() };
  const rows = await getDb()
    .update(webhookEvent)
    .set({ processed: true, payload: sql`${webhookEvent.payload} || ${JSON.stringify(closed)}::jsonb` })
    .where(
      and(
        eq(webhookEvent.id, eventId),
        eq(webhookEvent.processed, false),
        inArray(webhookEvent.source, [PERSON_SOURCE, ANSWER_SOURCE]),
        sql`(${webhookEvent.eventType} like 'check:%' or ${webhookEvent.eventType} like 'person:%')`
      )
    )
    .returning({ id: webhookEvent.id });
  revalidatePath("/logs/webhooks");
  return rows.length ? { ok: true } : { ok: false, error: "This one is closed already, or is still being tried by itself." };
}
