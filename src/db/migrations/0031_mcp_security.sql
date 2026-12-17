-- AI Connector security review (items 11-13, round 2) and the owner rule "in-app
-- approval of AI replies". Additive only; the runtime ensure (src/db/ensure-mcp.ts)
-- applies the same statements, because production does not run db:migrate.
--
--   mcp_oauth_clients.registered_ip  a hash of the registering caller's address,
--                                    to throttle /register per caller and in total
--   mcp_ai_approvals                 what the AI connector proposed and the person
--                                    confirmed, waiting for a click inside Houzs
--                                    Connect: a message to a customer (kind reply:
--                                    the chat's agent or a supervisor approves) or a
--                                    high-risk action (kind action: the proposer approves)
--   mcp_daily_cap                    the confirms of the last 24 hours per person and
--                                    tier; counted and claimed in one statement
ALTER TABLE "connect"."mcp_oauth_clients" ADD COLUMN IF NOT EXISTS "registered_ip" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_oauth_clients_created_idx" ON "connect"."mcp_oauth_clients" ("created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "connect"."mcp_ai_approvals" (
  "id" text PRIMARY KEY NOT NULL,
  "kind" text NOT NULL,
  "company_id" text NOT NULL,
  "conversation_id" text,
  "action_id" text NOT NULL,
  "tier" text NOT NULL,
  "target" text,
  "changes" jsonb NOT NULL,
  "preview" text NOT NULL,
  "before" jsonb,
  "before_fp" text,
  "drafted_by_member_id" text NOT NULL,
  "drafted_by_name" text,
  "drafted_by_email" text,
  "via_app" text,
  "confirmation_id" text,
  "assigned_agent_id" text,
  "status" text DEFAULT 'PENDING' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "decided_by_member_id" text,
  "decided_by_name" text,
  "decided_at" timestamp with time zone,
  "sent_text" text,
  "note" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_ai_approvals_conversation_idx" ON "connect"."mcp_ai_approvals" ("conversation_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_ai_approvals_member_idx" ON "connect"."mcp_ai_approvals" ("drafted_by_member_id", "status");
--> statement-breakpoint
-- The approval rules a row was made under; rows from older rules (1) are expired, never approved.
ALTER TABLE "connect"."mcp_ai_approvals" ADD COLUMN IF NOT EXISTS "rules_version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "connect"."mcp_daily_cap" (
  "email" text NOT NULL,
  "tier" text NOT NULL,
  "used" timestamp with time zone[] DEFAULT '{}' NOT NULL,
  PRIMARY KEY ("email", "tier")
);
