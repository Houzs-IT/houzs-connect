-- The AI action switches, one set PER COMPANY (security audit 2026-12-25). The
-- first table (connect.mcp_settings, 0028) was keyed by the switch alone, so a
-- Super Admin turning AI actions on in one company turned them on in all of them.
--
-- A new table rather than a new key on the old one: the Worker version being
-- replaced still writes the old table while a deploy rolls out. Nothing is copied:
-- a missing row is OFF, so every company starts off and is turned on by itself
-- (the old table was empty in production). connect.mcp_settings is no longer read.
--
-- Audited by its own statement (src/lib/mcp/actions.ts setSwitches), so it has no
-- generic row trigger. Additive, idempotent; also applied at runtime by
-- src/db/ensure-mcp.ts, because production does not run db:migrate.
-- REVERSAL: revert the code first, then DROP TABLE IF EXISTS "connect"."mcp_action_switch";
CREATE TABLE IF NOT EXISTS "connect"."mcp_action_switch" (
  "company_id" text NOT NULL,
  "key" text NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "updated_by_member_id" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("company_id", "key")
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'houzs_connect') THEN
    EXECUTE 'ALTER TABLE "connect"."mcp_action_switch" OWNER TO houzs_connect';
  END IF;
END $$;
