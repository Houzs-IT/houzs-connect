import { and, eq, inArray } from "drizzle-orm";
import type { DB } from "@/db/client";
import { message } from "@/db/schema";
import { recordFailure, type StatusError } from "./failed-status";

type MessageStatus = (typeof message.$inferSelect)["status"];

/**
 * How far along a message is, lowest first. Meta delivers status webhooks out of
 * order (2026-12-28: `delivered` came 0.3 to 0.8 s before `sent`), so a report only
 * ever moves a row to the right and the outcome is the same in any order.
 *
 * FAILED sits between SENT and DELIVERED on purpose: a late `sent` must not hide a
 * failure, while a delivered or read report proves the customer has the message,
 * whichever of the two came first (scripts/backfill-failed-reason.ts agrees).
 */
const ORDER: readonly MessageStatus[] = ["QUEUED", "SENT", "FAILED", "DELIVERED", "READ"];

const FROM_META = new Map<string, MessageStatus>([
  ["sent", "SENT"],
  ["delivered", "DELIVERED"],
  ["read", "READ"],
  ["failed", "FAILED"],
]);

/**
 * Apply one entry of a webhook's `statuses[]` to our message row. The comparison is
 * in the UPDATE itself, not a read before it: two webhooks for one message run at
 * the same time, and Postgres checks the WHERE again after waiting for the other.
 */
export async function applyDeliveryStatus(db: DB, s: { id: string; status: string; errors?: StatusError[] }): Promise<void> {
  const status = FROM_META.get(s.status);
  if (!status) return;
  await db
    .update(message)
    .set({ status })
    .where(and(eq(message.waMessageId, s.id), inArray(message.status, ORDER.slice(0, ORDER.indexOf(status)))));
  // Meta's reason is kept even on a message that was delivered; everything that
  // shows it reads FAILED rows only. Never allowed to fail the delivery.
  if (status === "FAILED") {
    await recordFailure(db, s.id, s.errors?.[0]).catch((e) => console.error("FAILED_REASON_FAIL", e));
  }
}
