-- Audit trail (owner 2026-12-13): who, when, and before / after for every change.
--
--   audit_trail          append-only: one row per insert / update / delete on the
--                        audited tables (an update keeps only the changed fields),
--                        plus sign-ins, failed sign-ins, sign-outs, WhatsApp
--                        template changes at Meta and ERP order calls (app side,
--                        src/lib/audit-trail.ts). actor_* is the signed-in person;
--                        on_behalf_of is the real person behind a shared credential
--                        (an API key's X-On-Behalf-Of, the ERP webhook's sent_by_email).
--   audit_secret_key /   mask passwords, PINs, tokens, keys, hashes and card /
--   audit_mask           bank numbers as "***" (and cut strings over 2000 chars)
--                        BEFORE a row is stored.
--   audit_row            the AFTER row trigger. The person comes from the
--                        transaction-local setting connect.actor (db/audit-actor.ts);
--                        none = the system. A failure is a WARNING, never the
--                        user's error.
--   audit_append_only    refuses UPDATE / DELETE / TRUNCATE on audit_trail.
--
-- Additive. Also self-applied at runtime by src/db/ensure-audit-trail.ts, because
-- production does not run db:migrate; the runtime copy cannot add a trigger to a
-- table the Worker role does not own, so this file must be run once by the owner
-- (SQL editor, as postgres): it adds the remaining triggers and, last, makes the
-- trail insert-only for houzs_connect.
-- REVERSAL: revert the code first, then
--   DO $$ DECLARE r record; BEGIN FOR r IN SELECT tgrelid::regclass AS t, tgname FROM pg_trigger WHERE tgname IN ('audit_trail_row','audit_trail_reply','audit_trail_message_delete') LOOP EXECUTE format('DROP TRIGGER %I ON %s', r.tgname, r.t); END LOOP; END $$;
--   DROP TABLE IF EXISTS "connect"."audit_trail";
--   DROP FUNCTION IF EXISTS "connect"."audit_row"(), "connect"."audit_append_only"(), "connect"."audit_mask"(jsonb), "connect"."audit_secret_key"(text);
--   (dropping the table loses the history: export it first)
CREATE TABLE IF NOT EXISTS "connect"."audit_trail" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "company_id" text,
  "actor_kind" text DEFAULT 'system' NOT NULL,
  "actor_member_id" text,
  "actor_name" text,
  "actor_email" text,
  "on_behalf_of" jsonb,
  "via" text,
  "table_name" text NOT NULL,
  "record_id" text,
  "conversation_id" text,
  "contact_id" text,
  "action" text NOT NULL,
  "changed" text[],
  "before" jsonb,
  "after" jsonb,
  "detail" jsonb
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_trail_record_idx" ON "connect"."audit_trail" ("table_name", "record_id", "at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_trail_company_idx" ON "connect"."audit_trail" ("company_id", "at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_trail_conversation_idx" ON "connect"."audit_trail" ("conversation_id") WHERE "conversation_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_trail_contact_idx" ON "connect"."audit_trail" ("contact_id") WHERE "contact_id" IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "connect"."audit_secret_key"(k text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT lower(regexp_replace(k, '([a-z0-9])([A-Z])', '\1_\2', 'g'))
    ~ '(^|[_. -])(password|passwd|pwd|secret|secrets|token|tokens|pin|otp|cvv|cvc|hash|salt|iban|apikey|credential|credentials|signature)([_. -]|$)'
  OR lower(regexp_replace(k, '([a-z0-9])([A-Z])', '\1_\2', 'g'))
    ~ '(api_key|access_key|private_key|card_(no|num|number)|account_(no|num|number)|bank_account|acct_no|code_challenge|code_verifier)'
$f$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "connect"."audit_mask"(j jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $f$
DECLARE k text; v jsonb; o jsonb;
BEGIN
  IF j IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(j) = 'object' THEN
    o := '{}'::jsonb;
    FOR k, v IN SELECT e.key, e.value FROM jsonb_each(j) e LOOP
      IF "connect"."audit_secret_key"(k) AND v <> 'null'::jsonb THEN
        o := o || jsonb_build_object(k, '***');
      ELSE
        o := o || jsonb_build_object(k, "connect"."audit_mask"(v));
      END IF;
    END LOOP;
    RETURN o;
  ELSIF jsonb_typeof(j) = 'array' THEN
    SELECT coalesce(jsonb_agg("connect"."audit_mask"(e.value)), '[]'::jsonb) INTO o FROM jsonb_array_elements(j) e;
    RETURN o;
  ELSIF jsonb_typeof(j) = 'string' AND length(j #>> '{}') > 2000 THEN
    RETURN to_jsonb('[' || length(j #>> '{}') || ' characters, not kept]');
  END IF;
  RETURN j;
END
$f$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "connect"."audit_row"() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE
  a jsonb; o jsonb; n jsonb; r jsonb; b jsonb; af jsonb; ch text[] := '{}'; k text; act text; st text;
BEGIN
  BEGIN
    a := nullif(current_setting('connect.actor', true), '')::jsonb;
    IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD); END IF;
    IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW); END IF;
    r := coalesce(n, o);
    IF TG_OP = 'UPDATE' THEN
      b := '{}'::jsonb; af := '{}'::jsonb;
      FOR k IN SELECT e.key FROM jsonb_each(n) e LOOP
        IF (o -> k) IS DISTINCT FROM (n -> k) AND NOT (k = ANY (ARRAY['updated_at','last_seen_at','last_message_at','last_used_at','window_expires_at','unread_count','last_alert_check_at','stats','resume_at'])) THEN
          ch := ch || k;
          b := b || jsonb_build_object(k, o -> k);
          af := af || jsonb_build_object(k, n -> k);
        END IF;
      END LOOP;
      IF cardinality(ch) = 0 THEN RETURN NULL; END IF;
      act := 'update';
      IF 'status' = ANY (ch) THEN
        st := upper(coalesce(n ->> 'status', ''));
        act := CASE WHEN st IN ('VERIFIED','APPROVED','GRANTED') THEN 'approve' WHEN st IN ('REJECTED','DENIED') THEN 'reject' ELSE 'status' END;
      ELSIF 'approved_by_member_id' = ANY (ch) AND (n ->> 'approved_by_member_id') IS NOT NULL THEN
        act := 'approve';
      ELSIF 'revoked_at' = ANY (ch) AND (n ->> 'revoked_at') IS NOT NULL THEN
        act := 'revoke';
      END IF;
    ELSIF TG_OP = 'INSERT' THEN
      act := CASE WHEN TG_TABLE_NAME = 'message' THEN 'reply' ELSE 'create' END; af := n;
    ELSE
      act := 'delete'; b := o;
    END IF;
    INSERT INTO "connect"."audit_trail"
      ("company_id","actor_kind","actor_member_id","actor_name","actor_email","on_behalf_of","via",
       "table_name","record_id","conversation_id","contact_id","action","changed","before","after")
    VALUES (
      coalesce(r ->> 'company_id', a ->> 'companyId'),
      coalesce(a ->> 'kind', 'system'), a ->> 'memberId', a ->> 'name', a ->> 'email',
      CASE WHEN a ? 'onBehalfOf' THEN a -> 'onBehalfOf' END, coalesce(a ->> 'via', 'system'),
      TG_TABLE_NAME,
      coalesce(r ->> 'id', nullif(concat_ws(':', r ->> 'company_id', r ->> 'email', r ->> 'member_id', r ->> 'conversation_id',
        r ->> 'contact_id', r ->> 'tag_id', r ->> 'channel_id', r ->> 'role', r ->> 'capability', r ->> 'module',
        r ->> 'key', r ->> 'kind', r ->> 'template_name', r ->> 'client_id'), '')),
      CASE WHEN TG_TABLE_NAME = 'conversation' THEN r ->> 'id' ELSE r ->> 'conversation_id' END,
      CASE WHEN TG_TABLE_NAME = 'contact' THEN r ->> 'id' ELSE r ->> 'contact_id' END,
      act, CASE WHEN TG_OP = 'UPDATE' THEN ch END,
      "connect"."audit_mask"(b), "connect"."audit_mask"(af));
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'audit_trail: % on %: %', TG_OP, TG_TABLE_NAME, SQLERRM;
  END;
  RETURN NULL;
END
$f$;
--> statement-breakpoint
COMMENT ON FUNCTION "connect"."audit_row"() IS 'audit_trail v1';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "connect"."audit_append_only"() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  RAISE EXCEPTION 'connect.audit_trail is append-only';
END
$f$;
--> statement-breakpoint
DO $d$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_trail_append_only' AND tgrelid = '"connect"."audit_trail"'::regclass) THEN
    CREATE TRIGGER "audit_trail_append_only" BEFORE UPDATE OR DELETE ON "connect"."audit_trail"
      FOR EACH ROW EXECUTE FUNCTION "connect"."audit_append_only"();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_trail_no_truncate' AND tgrelid = '"connect"."audit_trail"'::regclass) THEN
    CREATE TRIGGER "audit_trail_no_truncate" BEFORE TRUNCATE ON "connect"."audit_trail"
      FOR EACH STATEMENT EXECUTE FUNCTION "connect"."audit_append_only"();
  END IF;
END
$d$;
--> statement-breakpoint
DO $d$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company','member','department','team','team_member','channel','contact','contact_field','contact_tag','tag','conversation','conversation_member','conversation_tag','note','payment','campaign','drip_campaign','drip_step','automation','automation_version','auto_reply','auto_assign','template_binding','template_owner','template_media','quick_reply','form','role_permission','role_override','module_access','access_request','access_removed','api_key','notification_pref','internal_channel','internal_channel_member','internal_channel_auto','mcp_access','mcp_access_requests','mcp_settings','mcp_tokens','mcp_oauth_clients','mcp_brief_subscriptions'] LOOP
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
BEGIN
  IF to_regclass('"connect"."message"') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_trail_reply' AND tgrelid = '"connect"."message"'::regclass) THEN
      CREATE TRIGGER "audit_trail_reply" AFTER INSERT ON "connect"."message"
        FOR EACH ROW WHEN (NEW."direction"::text = 'OUT' AND NEW."is_bot" = false)
        EXECUTE FUNCTION "connect"."audit_row"();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_trail_message_delete' AND tgrelid = '"connect"."message"'::regclass) THEN
      CREATE TRIGGER "audit_trail_message_delete" AFTER DELETE ON "connect"."message"
        FOR EACH ROW EXECUTE FUNCTION "connect"."audit_row"();
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'audit_trail: no reply trigger on message: %', SQLERRM;
END
$d$;
--> statement-breakpoint
DO $d$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'houzs_connect') AND current_user <> 'houzs_connect' THEN
    EXECUTE format('ALTER TABLE "connect"."audit_trail" OWNER TO %I', current_user);
    REVOKE ALL ON "connect"."audit_trail" FROM houzs_connect;
    GRANT SELECT, INSERT ON "connect"."audit_trail" TO houzs_connect;
    GRANT USAGE ON SEQUENCE "connect"."audit_trail_id_seq" TO houzs_connect;
  END IF;
END
$d$;
