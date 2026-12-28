// Is the customer waiting for us? One rule for the row timers and the Overdue tab
// in Service, the reply-time notice, the dashboard's waiting list and reply rate, the
// Contacts filter, the chat card in Internal and the AI connector: the last message
// that counts is the customer's.
//
// Our own automatic messages do not count: the welcome, the away message and "please
// type your answer" (automation/ask-to-type.ts). "We have your message" is not an answer,
// and counting it would take a customer who has just written in off every one of those
// lists. What a flow sends does count: it answered something.

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** `interactive_payload.kind` of an automatic message (auto-reply/run.ts, automation/ask-to-type.ts). */
export const AUTO_REPLY_KIND = "auto_reply";

/**
 * Is this `interactive_payload` that of one of those automatic messages? One that
 * WhatsApp refused has the reason in `kind`'s place and says `autoReply` beside it
 * (whatsapp/transport.ts): the customer got nothing, so it is an answer even less.
 */
export const isAutoReply = (payload: unknown): boolean => {
  const p = payload as { kind?: unknown; autoReply?: unknown } | null | undefined;
  return p?.kind === AUTO_REPLY_KIND || p?.autoReply === true;
};

/** The same in SQL, turned round: this message is not one. Takes the row's interactive_payload. */
export const notAutoReply = (payload: SQLWrapper): SQL =>
  sql`(coalesce(${payload}->>'kind', '') <> ${AUTO_REPLY_KIND} and ${payload}->>'autoReply' is null)`;

/**
 * SQL: when the customer last wrote, if nobody has answered since; else null. Takes the
 * chat's id as a column of the outer query. `m` leaves out the message's own id: in a
 * read of one table drizzle writes a column without its table, and a bare "id" must
 * still be the chat's.
 */
export const waitingSince = (conversationId: SQLWrapper): SQL<string | null> => sql<string | null>`(
  select case when m.direction = 'IN' then m.created_at end
  from (select conversation_id, direction, interactive_payload, created_at from connect.message) m
  where m.conversation_id = ${conversationId} and ${notAutoReply(sql`m.interactive_payload`)}
  order by m.created_at desc limit 1)`;
