// What the Houzs TMS asked to send and what came of it (migration 0048),
// self-applied at runtime like the other ensure-* modules.

import { sql } from "drizzle-orm";
import type { DB } from "./client";
import { applyOnce } from "./ensure-once";

export const TMS_REQUEST_DDL = `CREATE TABLE IF NOT EXISTS "connect"."tms_request" (
  "request_id" text PRIMARY KEY NOT NULL,
  "state" text NOT NULL,
  "sends" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
)`;

let ensured: Promise<void> | null = null;

export async function ensureTmsRequest(db: DB): Promise<void> {
  if (!ensured) {
    ensured = applyOnce(db, "tms-request", async (d) => {
      await d.execute(sql.raw(TMS_REQUEST_DDL));
    }).catch((e) => {
      ensured = null; // never cache a failure
      throw e;
    });
  }
  return ensured;
}
