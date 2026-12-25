-- The ERP user id of the person a saved access choice is about, beside their
-- email: the ERP may change the email, and what was closed must stay closed
-- (src/lib/team-access.ts). Filled by the org sync before it changes anyone, and
-- whenever a choice is saved. Self-applied at runtime by src/db/ensure-access.ts,
-- the only place module_access is created.

ALTER TABLE "connect"."access_removed" ADD COLUMN IF NOT EXISTS "erp_user_id" integer;
--> statement-breakpoint
ALTER TABLE "connect"."role_override" ADD COLUMN IF NOT EXISTS "erp_user_id" integer;
--> statement-breakpoint
ALTER TABLE IF EXISTS "connect"."module_access" ADD COLUMN IF NOT EXISTS "erp_user_id" integer;
