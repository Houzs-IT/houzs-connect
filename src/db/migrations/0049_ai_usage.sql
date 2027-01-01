-- What each call to Claude used, so a company can be billed for its own: one row
-- per request sent, a retry or a failed one included (src/lib/ai-usage.ts).
-- Tokens as Claude reported them, never money, never what was written or read.
--
--   company_id             the company it was for; NULL when not known. No foreign
--                          key: what was used stays on record when a company goes
--   cache_write_5m / _1h   kept apart, because they are priced differently
--   error                  Claude's error type or the error's name, never its text
--
-- Row level security is on with no policy: the app owns the table and is not
-- limited by it, any other role reads nothing.
--
-- Additive, idempotent; also applied at runtime by src/db/ensure-ai-usage.ts,
-- because production does not run db:migrate.
-- REVERSAL: revert the code first, then DROP TABLE IF EXISTS "connect"."ai_usage";
CREATE TABLE IF NOT EXISTS "connect"."ai_usage" (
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
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_usage_company_at_idx" ON "connect"."ai_usage" ("company_id", "at");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = '"connect"."ai_usage"'::regclass) THEN
    ALTER TABLE "connect"."ai_usage" ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'houzs_connect') THEN
    EXECUTE 'ALTER TABLE "connect"."ai_usage" OWNER TO houzs_connect';
  END IF;
END $$;
