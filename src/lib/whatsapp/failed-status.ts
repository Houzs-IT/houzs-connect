import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";

/** The first error Meta puts on a `failed` delivery status. */
export type StatusError = { code?: number | string; title?: string };

/**
 * Keep why and when WhatsApp did not deliver on the message row itself
 * (connect.message.failed_*, migration 0039), so the "not delivered" alert reads
 * one table instead of expanding stored webhook JSON. The first report wins:
 * Meta redelivers, and a later copy must not alert the same person again.
 *
 * The columns are not in db/schema.ts on purpose (like campaign_id): Drizzle
 * selects every listed column, so a database that lacks them would break every
 * message read, not only this.
 */
export async function recordFailure(db: DB, waMessageId: string, error: StatusError | undefined): Promise<void> {
  const code = error?.code == null ? null : String(error.code);
  await db.execute(sql`
    update connect.message
    set failed_at = coalesce(failed_at, now()),
        failed_code = coalesce(failed_code, ${code}),
        failed_title = coalesce(failed_title, ${error?.title ?? null})
    where wa_message_id = ${waMessageId}
  `);
}
