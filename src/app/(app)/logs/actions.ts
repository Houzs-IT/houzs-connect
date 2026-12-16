"use server";

import { revalidatePath } from "next/cache";
import { eq, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { message } from "@/db/schema";
import { getCurrentMember } from "@/lib/current-member";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { sendOutbound, type TemplateSend } from "@/lib/whatsapp/transport";

/**
 * Send a failed outbound message again, as a new message on the same
 * conversation. The failed row stays as the record of what went wrong.
 *
 * Text goes out as text (Meta refuses it outside the 24-hour window — the new
 * row then says so); a template goes out with the same name, language and
 * parameters it was first sent with. Media and buttons are not resent here.
 */
export async function resendMessage(messageId: string): Promise<{ ok: boolean; id?: string; error?: string }> {
  const me = await getCurrentMember();
  if (!me) return { ok: false, error: "Not signed in." };
  const db = getDb();
  const row = await db.query.message.findFirst({
    where: eq(message.id, messageId),
    with: { conversation: { with: { contact: true } } },
  });
  if (!row || row.conversation.contact.companyId !== me.companyId) return { ok: false, error: "Not found." };
  if (row.direction !== "OUT" || row.status !== "FAILED") return { ok: false, error: "Only a failed outgoing message can be sent again." };
  // It reaches the customer: the inbox's own rule for a reply (security audit
  // 2026-12-15, CN-10) — the chat visible to this person in Service and "Reply
  // to customers" — not just any failed message of the company.
  const auth = await authorizeInboxWrite(db, me, row.conversationId, "reply");
  if (!auth.ok) return { ok: false, error: auth.error };
  // A campaign message is marketing: never again to a customer who has since opted out.
  if (!row.conversation.contact.marketingOptIn && (await sentByCampaign(db, row.id))) {
    return { ok: false, error: "This customer has marketing messages switched off, so a campaign message is not sent again." };
  }

  const payload = (row.interactivePayload ?? null) as { template?: TemplateSend; replyTo?: string } | null;
  const template = payload?.template;
  if (row.type === "TEMPLATE" && !template) {
    return { ok: false, error: "This template message was sent before Connect kept its details, so it cannot be repeated exactly. Send it again from the conversation." };
  }
  if (row.type !== "TEMPLATE" && row.type !== "TEXT") {
    return { ok: false, error: "Only text and template messages can be sent again from here." };
  }

  const sent = await sendOutbound(row.conversationId, row.body ?? "", {
    isBot: false,
    sentByMemberId: me.id,
    ...(template ? { type: "TEMPLATE" as const, template } : {}),
    replyTo: payload?.replyTo,
  });
  if (!sent) return { ok: false, error: "This customer is blocked, so nothing was sent." };
  revalidatePath("/logs");
  revalidatePath(`/inbox/${row.conversationId}`);
  return { ok: true, id: sent.id };
}

/** Did a campaign send this message (connect.message.campaign_id, lib/campaign-messages.ts)? Unreadable = yes, the careful answer. */
async function sentByCampaign(db: ReturnType<typeof getDb>, messageId: string): Promise<boolean> {
  try {
    const r = (await db.execute(sql`select campaign_id from "connect"."message" where id = ${messageId}`)) as unknown as { campaign_id: string | null }[];
    return !!r[0]?.campaign_id;
  } catch (e) {
    const code = (e as { code?: unknown; cause?: { code?: unknown } })?.code ?? (e as { cause?: { code?: unknown } })?.cause?.code;
    return code !== "42703";
  }
}
