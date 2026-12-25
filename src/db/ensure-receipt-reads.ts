// How many receipts were read with AI per company and day (migration 0047),
// self-applied at runtime like the other ensure-* modules.

import { sql } from "drizzle-orm";
import type { DB } from "./client";
import { applyOnce } from "./ensure-once";

export const RECEIPT_READS_DDL = `CREATE TABLE IF NOT EXISTS "connect"."receipt_read_count" (
  "company_id" text NOT NULL,
  "day" date NOT NULL,
  "n" integer NOT NULL,
  CONSTRAINT "receipt_read_count_pkey" PRIMARY KEY ("company_id", "day")
)`;

let ensured: Promise<void> | null = null;

export async function ensureReceiptReads(db: DB): Promise<void> {
  if (!ensured) {
    ensured = applyOnce(db, "receipt-reads", async (d) => {
      await d.execute(sql.raw(RECEIPT_READS_DDL));
    }).catch((e) => {
      ensured = null; // never cache a failure
      throw e;
    });
  }
  return ensured;
}
