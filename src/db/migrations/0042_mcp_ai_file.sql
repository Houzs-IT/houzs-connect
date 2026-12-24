-- A file the person gave the AI connector (attach_file), held while its proposal
-- waits for approval (25 Dec 2026). Rows older than 50 hours are deleted by the
-- cron tick and the next attach_file (src/lib/mcp/ai-files.ts).
-- REVERSAL: revert the code first, then
--   DROP TABLE IF EXISTS "connect"."mcp_ai_file";
CREATE TABLE IF NOT EXISTS "connect"."mcp_ai_file" (
  "id" text PRIMARY KEY NOT NULL,
  "company_id" text NOT NULL,
  "member_id" text NOT NULL,
  "name" text NOT NULL,
  "mime" text NOT NULL,
  "size" integer NOT NULL,
  "data" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_ai_file_created_idx" ON "connect"."mcp_ai_file" ("created_at");
