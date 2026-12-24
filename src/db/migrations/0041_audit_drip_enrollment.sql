-- The change history now covers enrolling a customer in a drip campaign
-- (connect.drip_enrollment). Until 24 Dec 2026 that table had no audit trigger,
-- so an enrolment through the AI Connector wrote nothing the connector could
-- see: the person was told "Nothing was changed - Houzs Connect refused it"
-- while the customer really was enrolled and really was about to be messaged
-- (found by running the action: scripts/smoke-mcp-db.mjs). Same class as
-- chat_reminder in 0040.
--
-- WHY THIS IS ITS OWN FILE, not an edit to 0040. 0040 was applied to production
-- on 24 Dec 2026. The migration runner decides what to apply by the journal's
-- "when" alone (node_modules/drizzle-orm/pg-core/dialect.js: it applies a file
-- only when lastDbMigration.created_at < folderMillis, and never compares the
-- file's hash to anything). Editing an applied file therefore changes nothing
-- on a database that already has it: the file is silently SKIPPED, while a
-- fresh database applies it and every test passes. An applied migration is
-- immutable; a change to the audited tables gets a NEW file with a NEWER
-- "when", always.
--
-- The statement below is the one src/db/audit-trail-ddl.ts applies at runtime,
-- word for word, with the new table in the list. It only adds triggers that are
-- missing, so running it again changes nothing.
-- REVERSAL: revert the code first, then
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
