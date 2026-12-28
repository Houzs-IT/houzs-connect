// "Please type your answer": one short message to a customer who sends a voice note, a
// sticker or the like while a flow waits for a typed answer. Only words answer a typed
// question (engine.ts resumeRun), and nobody told the customer: they had answered, as
// far as they knew, until a person read the chat.
//
// Called from the WhatsApp webhook for a message no automation took, before the welcome
// and away messages: a message that is asked to type gets neither. Like them it is not
// our answer (lib/waiting.ts): the chat stays unread and the customer still waits for us.
// Test: section (11) of scripts/smoke-trigger.mjs.

import { and, eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { automationRun } from "@/db/schema";
import { AUTO_REPLY_KIND, notAutoReply } from "@/lib/waiting";
import { sendOutbound } from "@/lib/whatsapp/transport";
import { ASK_TO_TYPE } from "./flows/shared";

/**
 * What customers send in place of words, as WhatsApp names it (a video with a caption has
 * words, and the flow took it). Not a reaction: that is nobody answering. Not a photo or a
 * document (owner's choice, 2026-12-28): it may be the payment slip the same flow asked for
 * just before. Not "everything else" either: a deleted or an unsupported message has a
 * type too.
 */
const INSTEAD_OF_WORDS = ["audio", "sticker", "location", "video", "contacts"];

/**
 * Ask the customer to type, if this message stands in for a typed answer. Once for each
 * open question. True: they were asked, so this message gets no other automatic one.
 */
export async function askToType(
  db: DB,
  args: { contactId: string; conversationId: string; inboundMessageId: string; type: string }
): Promise<boolean> {
  if (!INSTEAD_OF_WORDS.includes(args.type)) return false;

  // Only while the question is the last thing we said to this customer on this number,
  // in any of their chats (one closed since is followed by a new one). After a colleague's
  // words, or another flow's, "your answer" is no longer clear, and a person may be on it.
  // A welcome or away message in between does not count. Null when the question never
  // arrived, or when this message is older than it: a voice note's file is fetched
  // first, and the words sent behind it can be answered meanwhile.
  const lastSaid = sql`(
    select case when q.status <> 'FAILED' and q.created_at < i.created_at then q.id end
    from connect.message i
    join connect.conversation here on here.id = i.conversation_id
    join connect.conversation cv on cv.contact_id = here.contact_id and cv.channel_id = here.channel_id
    join connect.message q on q.conversation_id = cv.id
    where i.id = ${args.inboundMessageId} and q.direction = 'OUT' and ${notAutoReply(sql`q.interactive_payload`)}
    order by q.created_at desc limit 1)`;

  // Found and marked in one statement: of two voice notes at the same moment, one is
  // asked. The next question starts without the mark (engine.ts writes a new context).
  const [question] = await db
    .update(automationRun)
    .set({
      context: sql`${automationRun.context} || '{"askedToType": true}'::jsonb`,
      // The run keeps its own time: an answer goes to the question asked last (dispatch.ts).
      updatedAt: sql`${automationRun.updatedAt}`,
    })
    .where(
      and(
        eq(automationRun.contactId, args.contactId),
        eq(automationRun.status, "waiting"), // a paused flow is "paused"
        sql`${automationRun.context}->>'waitingFor' = 'text'`,
        sql`${automationRun.context}->>'askedToType' is null`,
        sql`${automationRun.context}->>'askedMessageId' = ${lastSaid}`
      )
    )
    .returning({ id: automationRun.id });
  if (!question) return false;

  // Marked is asked, even if the send fails half-way: silence is better than two messages.
  await sendOutbound(args.conversationId, ASK_TO_TYPE, {
    isBot: true,
    payload: { kind: AUTO_REPLY_KIND, which: "ask_to_type" },
  }).catch((e) => console.error("ASK_TO_TYPE_FAIL", e));
  return true;
}
