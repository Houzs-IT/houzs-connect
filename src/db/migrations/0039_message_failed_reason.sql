-- Why and when WhatsApp did not deliver, on the message row itself, and an index
-- over the failed outgoing ones.
--
-- The "not delivered" alert (src/lib/notifications.ts) read these from the stored
-- webhook JSON on every poll and joined the result to connect.message; the
-- planner expected 5,000 failed statuses where there was about one, and read the
-- whole message table (measured on production 2026-12-21: 210 ms a run, every
-- open tab). It now reads only connect.message.
--
-- The index is on coalesce(failed_at, created_at), the alert's time: a message
-- can fail long after it was written, and a send refused outright has no
-- failed_at.
--
-- Production does not run db:migrate (see 0033). There the columns were added by
-- hand BEFORE the code that writes them was deployed, and the index with
-- CREATE INDEX CONCURRENTLY.
--
-- REVERSAL (after reverting the code):
--   DROP INDEX IF EXISTS "connect"."message_failed_out_idx";
--   ALTER TABLE "connect"."message" DROP COLUMN "failed_code", DROP COLUMN "failed_title", DROP COLUMN "failed_at";
ALTER TABLE "connect"."message"
  ADD COLUMN IF NOT EXISTS "failed_code" text,
  ADD COLUMN IF NOT EXISTS "failed_title" text,
  ADD COLUMN IF NOT EXISTS "failed_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "message_failed_out_idx" ON "connect"."message" USING btree ((coalesce("failed_at", "created_at")) DESC) WHERE "direction" = 'OUT' AND "status" = 'FAILED';
