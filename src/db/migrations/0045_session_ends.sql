-- Sessions that can be ended (security audit 2026-12-25).
--
-- connect.session_revoked: the SHA-256 of a session that was signed out, or of a
-- one-minute company-switch pass that was used. Never the token itself. A row is
-- only needed until the token would have expired by itself.
--
-- connect.erp_account_mark: per Houzs ERP account, a SHA-256 of the stored
-- password hash as Connect last saw it, and when Connect saw it change. A session
-- or AI Connector connection made before that moment no longer counts.
--
-- Additive, idempotent; also applied at runtime by src/db/ensure-session-ends.ts,
-- because production does not run db:migrate.
-- REVERSAL: revert the code first, then
--   DROP TABLE IF EXISTS "connect"."session_revoked", "connect"."erp_account_mark";
CREATE TABLE IF NOT EXISTS "connect"."session_revoked" (
  "token_hash" text PRIMARY KEY NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE IF NOT EXISTS "connect"."erp_account_mark" (
  "erp_user_id" bigint PRIMARY KEY NOT NULL,
  "mark" text NOT NULL,
  "changed_at" timestamp with time zone
);
DO $$
DECLARE t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'houzs_connect') THEN
    FOREACH t IN ARRAY ARRAY['session_revoked','erp_account_mark'] LOOP
      EXECUTE format('ALTER TABLE "connect".%I OWNER TO houzs_connect', t);
    END LOOP;
  END IF;
END $$;
