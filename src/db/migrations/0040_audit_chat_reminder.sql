-- The change history covers two more tables a person's own action writes:
-- "Remind me" on a chat (connect.chat_reminder, 0034) and enrolling a customer
-- in a drip campaign (connect.drip_enrollment). Until 24 Dec 2026 neither had an
-- audit trigger, so a write through the AI Connector left nothing the connector
-- could see and the person was told "Nothing was changed - Houzs Connect refused
-- it" while the reminder was set, or the customer really was enrolled and about
-- to be messaged (both found by running the actions: scripts/smoke-mcp-db.mjs).
-- The statement below is the same one src/db/audit-trail-ddl.ts applies at
-- runtime, word for word, with the new tables in the list; it only adds triggers
-- that are missing, so running it again changes nothing.
-- REVERSAL: revert the code first, then
--   DROP TRIGGER IF EXISTS "audit_trail_row" ON "connect"."chat_reminder";
--   DROP TRIGGER IF EXISTS "audit_trail_row" ON "connect"."drip_enrollment";
DO $d$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company','member','department','team','team_member','channel','contact','contact_field','contact_tag','tag','conversation','conversation_member','conversation_tag','note','payment','campaign','drip_campaign','drip_step','drip_enrollment','automation','automation_version','auto_reply','auto_assign','template_binding','template_owner','template_media','quick_reply','form','role_permission','role_override','module_access','access_request','access_removed','api_key','notification_pref','chat_reminder','internal_channel','internal_channel_member','internal_channel_auto','mcp_access','mcp_access_requests','mcp_tokens','mcp_oauth_clients','mcp_brief_subscriptions'] LOOP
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
