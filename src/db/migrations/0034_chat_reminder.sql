-- "Remind me" on a chat: a member asks to be reminded about a conversation at a
-- time; when it is due it is a followUp notification (src/lib/notifications.ts).
-- One open reminder per member per chat (setting again replaces it); Clear sets
-- cleared_at. Also self-applied at runtime by src/db/ensure-settings-extras.ts,
-- because production does not run db:migrate.
-- REVERSAL: revert the code first, then
--   DROP TABLE IF EXISTS "connect"."chat_reminder";
CREATE TABLE IF NOT EXISTS "connect"."chat_reminder" (
  "id" text PRIMARY KEY NOT NULL,
  "conversation_id" text NOT NULL REFERENCES "connect"."conversation"("id") ON DELETE CASCADE,
  "member_id" text NOT NULL REFERENCES "connect"."member"("id") ON DELETE CASCADE,
  "remind_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "cleared_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "chat_reminder_open_key" ON "connect"."chat_reminder" ("member_id", "conversation_id") WHERE "cleared_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_reminder_due_idx" ON "connect"."chat_reminder" ("member_id", "remind_at") WHERE "cleared_at" IS NULL;
