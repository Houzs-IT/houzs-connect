-- Phase 2 (owner 2026-12-16): report_wrong_answer and the call log's new fields.
-- Additive only: four nullable columns on mcp_calls and one new table. Mirrored
-- in src/db/ensure-mcp.ts (production does not run db:migrate).
--   question_redacted  what the person asked for help with or reported (never a search
--                      text, customer name or customer message), secrets and values
--                      scrubbed, at most 300 characters; cleared after 180 days by the cron
--   metric_ids         the metric ids the answer was about, where the server knows them
--   error_class        rate_limited / forbidden / not_found / stale / bad_request / tool_error / no_guide ...
--   client_version     the MCP client's User-Agent, at most 80 characters
ALTER TABLE "connect"."mcp_calls" ADD COLUMN IF NOT EXISTS "question_redacted" text;
ALTER TABLE "connect"."mcp_calls" ADD COLUMN IF NOT EXISTS "metric_ids" text[];
ALTER TABLE "connect"."mcp_calls" ADD COLUMN IF NOT EXISTS "error_class" text;
ALTER TABLE "connect"."mcp_calls" ADD COLUMN IF NOT EXISTS "client_version" text;
CREATE TABLE IF NOT EXISTS "connect"."mcp_feedback" (
  "id" text PRIMARY KEY NOT NULL,
  "call_id" text,
  "kind" text NOT NULL,
  "metric_id" text,
  "mcp_value" text,
  "staff_value" text,
  "staff_id" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "hub_ticket_code" text,
  "status" text NOT NULL,
  "question_redacted" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "mcp_feedback_staff_idx" ON "connect"."mcp_feedback" ("staff_id", "created_at");
CREATE INDEX IF NOT EXISTS "mcp_feedback_key_idx" ON "connect"."mcp_feedback" ("idempotency_key");
CREATE INDEX IF NOT EXISTS "mcp_calls_question_idx" ON "connect"."mcp_calls" ("created_at") WHERE "question_redacted" IS NOT NULL;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'houzs_connect') THEN
    EXECUTE 'ALTER TABLE "connect"."mcp_feedback" OWNER TO houzs_connect';
  END IF;
END $$;
