import { and, eq, isNull } from "drizzle-orm";
import type { DB } from "@/db/client";
import { chatReminder } from "@/db/schema";
import { ensureSettingsExtras } from "@/db/ensure-settings-extras";

/*
  "Remind me" on a chat (connect.chat_reminder, migration 0034). No auth here:
  the inbox server action setChatReminder checks the member and the
  conversation's company first. Due reminders are followUp notices
  (src/lib/notifications.ts).
*/

/**
 * When a choice from the chat header fires; null for anything else. Tomorrow is 09:00 in Kuala Lumpur (UTC+8, no DST).
 * A picked "YYYY-MM-DDTHH:MM" (the date a customer asked to be called back) is Kuala Lumpur time, within the next year.
 */
export function remindAtFor(choice: string, now: Date): Date | null {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(choice)) {
    const at = new Date(`${choice}:00+08:00`);
    if (Number.isNaN(at.getTime())) return null;
    const kl = new Date(at.getTime() + 8 * 3_600_000).toISOString().slice(0, 16);
    if (kl !== choice || at <= now || at.getTime() - now.getTime() > 366 * 86_400_000) return null;
    return at;
  }
  if (choice === "1h") return new Date(now.getTime() + 3_600_000);
  if (choice === "3d") return new Date(now.getTime() + 3 * 86_400_000);
  if (choice !== "tomorrow") return null;
  const today = now.toLocaleDateString("en-CA", { timeZone: "Asia/Kuala_Lumpur" });
  return new Date(new Date(`${today}T09:00:00+08:00`).getTime() + 86_400_000);
}

/** Set my reminder on a chat; an open one is replaced (one per member per chat). */
export async function setChatReminder(db: DB, memberId: string, conversationId: string, remindAt: Date): Promise<void> {
  await ensureSettingsExtras(db);
  await db
    .insert(chatReminder)
    .values({ memberId, conversationId, remindAt })
    .onConflictDoUpdate({
      target: [chatReminder.memberId, chatReminder.conversationId],
      targetWhere: isNull(chatReminder.clearedAt),
      set: { remindAt, createdAt: new Date() },
    });
}

export async function clearChatReminder(db: DB, memberId: string, conversationId: string): Promise<void> {
  await ensureSettingsExtras(db);
  await db
    .update(chatReminder)
    .set({ clearedAt: new Date() })
    .where(and(eq(chatReminder.memberId, memberId), eq(chatReminder.conversationId, conversationId), isNull(chatReminder.clearedAt)));
}

/** My open reminder on a chat, or null. */
export async function myChatReminder(db: DB, memberId: string, conversationId: string): Promise<Date | null> {
  await ensureSettingsExtras(db);
  const [row] = await db
    .select({ remindAt: chatReminder.remindAt })
    .from(chatReminder)
    .where(and(eq(chatReminder.memberId, memberId), eq(chatReminder.conversationId, conversationId), isNull(chatReminder.clearedAt)))
    .limit(1);
  return row?.remindAt ?? null;
}
