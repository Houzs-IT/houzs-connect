// What each call to Claude used, in tokens (migration 0049), self-applied at
// runtime like the other ensure-* modules: production does not run db:migrate.
// scripts/smoke-ai-usage.mjs checks the two stay in step.

import { sql } from "drizzle-orm";
import type { DB } from "./client";
import { applyOnce } from "./ensure-once";

export const AI_USAGE_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS "connect"."ai_usage" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "at" timestamp with time zone DEFAULT now() NOT NULL,
  "company_id" text,
  "feature" text NOT NULL,
  "model" text NOT NULL,
  "input_tokens" integer DEFAULT 0 NOT NULL,
  "output_tokens" integer DEFAULT 0 NOT NULL,
  "cache_read_tokens" integer DEFAULT 0 NOT NULL,
  "cache_write_5m_tokens" integer DEFAULT 0 NOT NULL,
  "cache_write_1h_tokens" integer DEFAULT 0 NOT NULL,
  "ok" boolean NOT NULL,
  "http_status" integer,
  "error" text
)`,
  `CREATE INDEX IF NOT EXISTS "ai_usage_company_at_idx" ON "connect"."ai_usage" ("company_id", "at")`,
  // The app owns the table, so this does not touch it; anyone else reads nothing. Asked first: a
  // no-op ALTER TABLE still locks and makes PostgREST reload (ensure-once.ts).
  `DO $$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = '"connect"."ai_usage"'::regclass) THEN
    ALTER TABLE "connect"."ai_usage" ENABLE ROW LEVEL SECURITY;
  END IF;
END $$`,
];

/** Another isolate creating the same table at the same moment: Postgres reports it even with IF NOT EXISTS. */
const RACED = new Set(["23505", "42710", "42P07"]);

async function create(d: DB, stmt: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await d.execute(sql.raw(stmt));
      return;
    } catch (e) {
      const x = e as { code?: string; cause?: { code?: string } };
      if (i >= 4 || !RACED.has(x.code ?? x.cause?.code ?? "")) throw e;
      await new Promise((r) => setTimeout(r, 20 * (i + 1)));
    }
  }
}

let ensured: Promise<void> | null = null;

export async function ensureAiUsage(db: DB): Promise<void> {
  if (!ensured) {
    ensured = applyOnce(db, "ai-usage", async (d) => {
      for (const stmt of AI_USAGE_DDL) await create(d, stmt);
    }).catch((e) => {
      ensured = null; // never cache a failure
      throw e;
    });
  }
  return ensured;
}
