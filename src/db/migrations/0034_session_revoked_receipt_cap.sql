-- Security audit 2026-12-15, medium / low findings.
--
-- connect.session_revoked (CN-13): the SHA-256 of a session token that was
-- signed out, or of a one-minute handoff pass that was used. lib/current-member.ts
-- refuses such a token. Rows are only needed until the token would have expired.
--
-- connect.receipt_read_count (CN-16): how many images / documents of one
-- customer went to receipt reading on one day (Malaysia time), so a flood of
-- pictures cannot run up the Claude bill or fill Payments.
--
-- Both tables are also created at runtime on first use (lib/session-revoke.ts,
-- lib/receipt-intake.ts), the same as the other ensure-* tables, because
-- production does not run db:migrate. IF NOT EXISTS makes this a no-op there.
CREATE TABLE IF NOT EXISTS "connect"."session_revoked" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "connect"."receipt_read_count" (
	"contact_id" text NOT NULL,
	"day" date NOT NULL,
	"n" integer NOT NULL,
	CONSTRAINT "receipt_read_count_pkey" PRIMARY KEY ("contact_id", "day")
);
