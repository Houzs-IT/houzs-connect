// The two tables that let a session end early (migration 0045), self-applied at
// runtime like the other ensure-* modules: production does not run db:migrate.
// scripts/smoke-session-ends.mjs checks the two stay in step.

import { sql } from "drizzle-orm";
import type { DB } from "./client";
import { applyOnce } from "./ensure-once";

export const SESSION_ENDS_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS "connect"."session_revoked" (
  "token_hash" text PRIMARY KEY NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone DEFAULT now() NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS "connect"."erp_account_mark" (
  "erp_user_id" bigint PRIMARY KEY NOT NULL,
  "mark" text NOT NULL,
  "changed_at" timestamp with time zone
)`,
];

let ensured: Promise<void> | null = null;

export async function ensureSessionEnds(db: DB): Promise<void> {
  if (!ensured) {
    ensured = applyOnce(db, "session-ends", async (d) => {
      for (const stmt of SESSION_ENDS_DDL) await d.execute(sql.raw(stmt));
    }).catch((e) => {
      ensured = null; // never cache a failure
      throw e;
    });
  }
  return ensured;
}
