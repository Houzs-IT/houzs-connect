// Send a company's automatic reply for one customer message, if one is due.
//
// Called from the WhatsApp webhook after the message is saved and only when no
// automation took it. The decision is ./decide.ts; this file only reads what it
// needs and sends through the normal transport, so the reply goes out from the
// conversation's own number and is recorded like any other message.

import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ensureAutoReplyTable } from "@/db/ensure-auto-reply";
import { bypassReadCache } from "@/db/fresh";
import { autoReply, message } from "@/db/schema";
import { REACTION_WORDS } from "@/lib/whatsapp/inbound-text";
import { sendOutbound } from "@/lib/whatsapp/transport";
import { isReviewCompany } from "@/lib/store-review";
import { AUTO_REPLY_KIND } from "@/lib/waiting";
import { decideAutoReply, type WeekHours } from "./decide";

export async function maybeAutoReply(
  db: DB,
  args: { conversationId: string; companyId: string; inboundMessageId: string; now?: Date }
): Promise<"away" | "welcome" | null> {
  if (await isReviewCompany(db, args.companyId)) return null; // lib/store-review.ts
  await ensureAutoReplyTable(db);
  const settings = await db.query.autoReply.findFirst({
    where: and(eq(autoReply.companyId, args.companyId), bypassReadCache()),
  });
  if (!settings || (!settings.welcomeEnabled && !settings.awayEnabled)) return null;

  // Every chat this customer has had on this number, not only this one: a message
  // after somebody pressed Resolve opens a new chat (transport.ts
  // getOrCreateConversation), and its customer is not writing in fresh.
  const theirChats = sql`${message.conversationId} in (
    select cv.id from connect.conversation cv join connect.conversation here on here.id = ${args.conversationId}
    where cv.contact_id = here.contact_id and cv.channel_id = here.channel_id)`;
  // Two messages sent together may both be saved before either is looked at: the
  // first is still the one that found the chat quiet. Compared in SQL, because a
  // JS Date drops the microseconds that tell the two apart.
  const before = sql`(${message.createdAt}, ${message.id}) < (select i.created_at, i.id from connect.message i where i.id = ${args.inboundMessageId})`;

  const [previousInbound, lastOutbound, recentAutos] = await Promise.all([
    db.query.message.findFirst({
      columns: { createdAt: true },
      where: and(
        theirChats,
        eq(message.direction, "IN"),
        before,
        // A thumbs-up is nobody writing in: it gets no welcome, and does not use up
        // the one their first words get.
        sql`coalesce(${message.body}, '') not like ${`${REACTION_WORDS}%`}`,
        // Fresh (db/fresh.ts): the reply sent a minute ago must count, or a
        // customer who writes twice hears the away message twice.
        bypassReadCache()
      ),
      orderBy: desc(message.createdAt),
    }),
    db.query.message.findFirst({
      columns: { createdAt: true },
      where: and(
        theirChats,
        eq(message.direction, "OUT"),
        // The customer never saw one that failed.
        ne(message.status, "FAILED"),
        bypassReadCache()
      ),
      orderBy: desc(message.createdAt),
    }),
    db
      .select({ createdAt: message.createdAt, payload: message.interactivePayload })
      .from(message)
      .where(
        and(
          theirChats,
          eq(message.direction, "OUT"),
          sql`${message.interactivePayload}->>'kind' = ${AUTO_REPLY_KIND}`,
          bypassReadCache()
        )
      )
      .orderBy(desc(message.createdAt))
      .limit(20),
  ]);
  const lastOf = (which: string) =>
    recentAutos.find((r) => (r.payload as { which?: string } | null)?.which === which)?.createdAt ?? null;

  const which = decideAutoReply({
    settings: { ...settings, hours: (settings.hours as WeekHours | null) ?? null },
    now: args.now ?? new Date(),
    previousInboundAt: previousInbound?.createdAt ?? null,
    lastOutboundAt: lastOutbound?.createdAt ?? null,
    lastWelcomeAt: lastOf("welcome"),
    lastAwayAt: lastOf("away"),
  });
  if (!which) return null;

  await sendOutbound(args.conversationId, which === "away" ? settings.awayText : settings.welcomeText, {
    isBot: true,
    payload: { kind: AUTO_REPLY_KIND, which },
  });
  return which;
}
