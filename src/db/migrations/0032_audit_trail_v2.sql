-- Audit trail v2 (owner 2026-12-14, the AI Connector page spec): the AI action
-- switches (connect.mcp_settings) have an audit of their own, one connect.audit_trail
-- row per switch that changed (table_name 'ai_action_switch'), written in the same
-- statement as the change by src/lib/mcp/actions.ts setSwitches. The generic row
-- trigger is dropped from mcp_settings so a change is not recorded twice and the
-- seed insert that changes nothing records nothing.
--
-- Idempotent. Also self-applied at runtime by src/db/ensure-audit-trail.ts (the
-- version stamp moves to v2, so the first request after deploy re-applies the DDL);
-- connect.mcp_settings is owned by houzs_connect (0028), so the Worker may drop it.
-- REVERSAL: revert the code first, then
--   CREATE TRIGGER "audit_trail_row" AFTER INSERT OR UPDATE OR DELETE ON "connect"."mcp_settings" FOR EACH ROW EXECUTE FUNCTION "connect"."audit_row"();
--   COMMENT ON FUNCTION "connect"."audit_row"() IS 'audit_trail v1';
COMMENT ON FUNCTION "connect"."audit_row"() IS 'audit_trail v2';
--> statement-breakpoint
DO $d$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company','member','department','team','team_member','channel','contact','contact_field','contact_tag','tag','conversation','conversation_member','conversation_tag','note','payment','campaign','drip_campaign','drip_step','automation','automation_version','auto_reply','auto_assign','template_binding','template_owner','template_media','quick_reply','form','role_permission','role_override','module_access','access_request','access_removed','api_key','notification_pref','internal_channel','internal_channel_member','internal_channel_auto','mcp_access','mcp_access_requests','mcp_tokens','mcp_oauth_clients','mcp_brief_subscriptions'] LOOP
    BEGIN
      IF to_regclass(format('"connect".%I', t)) IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgname = 'audit_trail_row' AND tgrelid = to_regclass(format('"connect".%I', t))
      ) THEN
        EXECUTE format('CREATE TRIGGER "audit_trail_row" AFTER INSERT OR UPDATE OR DELETE ON "connect".%I FOR EACH ROW EXECUTE FUNCTION "connect"."audit_row"()', t);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'audit_trail: no trigger on %: %', t, SQLERRM;
    END;
  END LOOP;
END
$d$;
--> statement-breakpoint
DO $d$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['mcp_settings'] LOOP
    BEGIN
      IF to_regclass(format('"connect".%I', t)) IS NOT NULL THEN
        EXECUTE format('DROP TRIGGER IF EXISTS "audit_trail_row" ON "connect".%I', t);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'audit_trail: could not drop the trigger on %: %', t, SQLERRM;
    END;
  END LOOP;
END
$d$;
