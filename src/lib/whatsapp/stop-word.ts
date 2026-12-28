// A customer switches promotional messages off, or on again, by replying with one
// word: STOP or START. Only for the companies listed here, and only when the word is
// all they wrote: "please stop at the guard house first" is about a lorry.
//
// In code and not a flow in the builder: a flow can be left switched off, or have its
// rule edited into one that matches a whole sentence. What an opted-out customer may
// still be sent is decided in opt-out.ts.

import { and, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { company, contact } from "@/db/schema";
import { getOrCreateConversation, sendOutbound } from "@/lib/whatsapp/transport";

/**
 * Companies (by ERP code) whose customers can do it. Owner decision 2026-12-28: only
 * Hookka for now. In any other company the words are an ordinary message, as before.
 */
export const STOP_WORD_COMPANIES: readonly string[] = ["HOOKKA"];

// "Stop promotions" is the usual label of the opt-out button on a promotional template.
const OFF: readonly string[] = ["stop", "unsubscribe", "stop promotion", "stop promotions"];
const ON: readonly string[] = ["start"];

/** What a message asks for when one of the words is all it says; else null. */
export function stopWord(said: string | null | undefined): "off" | "on" | null {
  const word = (said ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (OFF.includes(word)) return "off";
  return ON.includes(word) ? "on" : null;
}

/**
 * Do what the message asks and say so in the chat it was said in. False: it is an
 * ordinary message, and nothing was done.
 */
export async function takeStopWord(
  db: DB,
  from: { contactId: string; companyId: string; channelId: string },
  input: { text?: string; buttonId?: string }
): Promise<boolean> {
  // A tapped button can only switch off: "Start" under a question of ours answers the question.
  const asks = stopWord(input.text) ?? (stopWord(input.buttonId) === "off" ? "off" : null);
  if (!asks) return false;
  const co = await db.query.company.findFirst({ where: eq(company.id, from.companyId), columns: { name: true, code: true } });
  if (!co?.code || !STOP_WORD_COMPANIES.includes(co.code)) return false;

  const on = asks === "on";
  const [switched] = await db
    .update(contact)
    .set({ marketingOptIn: on })
    .where(and(eq(contact.id, from.contactId), eq(contact.marketingOptIn, !on)))
    .returning({ id: contact.id });
  // "start" from somebody who never stopped is an ordinary message. A second STOP is
  // answered again: they want to know that it worked.
  if (on && !switched) return false;

  const chat = await getOrCreateConversation(from.channelId, from.contactId);
  await sendOutbound(
    chat.id,
    on
      ? `You will get promotional messages from ${co.name} again. To stop them at any time, reply *STOP*.`
      : `You will no longer get promotional messages from ${co.name}. We will still message you about any order you have with us. To get promotions again, reply *START*.`
  );
  return true;
}
