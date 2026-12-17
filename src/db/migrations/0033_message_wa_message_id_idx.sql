-- connect.message is looked up by the WhatsApp message id on every delivery-status
-- webhook, on the duplicate check for each inbound message, and when a button tap
-- names the message it was on. There was no index, so each one read the whole
-- table (about 157,000 rows in production on 2026-12-14).
--
-- Production does not run db:migrate: the index was created there by hand on
-- 2026-12-14 with CREATE INDEX CONCURRENTLY. This file is for staging and for a
-- fresh database; IF NOT EXISTS makes it a no-op where the index already exists.
CREATE INDEX IF NOT EXISTS "message_wa_message_id_idx" ON "connect"."message" USING btree ("wa_message_id");
