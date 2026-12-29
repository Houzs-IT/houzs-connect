-- Team chat safety: agreed chat rules, blocked people and reports.
-- Also self-applied at runtime (db/ensure-internal.ts).
CREATE TABLE IF NOT EXISTS "connect"."staff_rules_agreed" (
  "email" text PRIMARY KEY NOT NULL,
  "agreed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "connect"."staff_block" (
  "blocker_email" text NOT NULL,
  "blocked_email" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("blocker_email", "blocked_email")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "connect"."staff_report" (
  "id" text PRIMARY KEY NOT NULL,
  "company_id" text NOT NULL,
  "reporter_member_id" text NOT NULL,
  "reporter_email" text NOT NULL,
  "reported_member_id" text,
  "reported_email" text,
  "reported_company_id" text,
  "kind" text NOT NULL,
  "target" text NOT NULL,
  "channel_id" text,
  "message_id" text,
  "excerpt" text DEFAULT '' NOT NULL,
  "reason" text NOT NULL,
  "note" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "done_at" timestamp with time zone,
  "done_by_member_id" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "staff_report_open_key" ON "connect"."staff_report" ("reporter_email", "kind", "target") WHERE "done_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "staff_report_company_idx" ON "connect"."staff_report" ("company_id", "created_at");
