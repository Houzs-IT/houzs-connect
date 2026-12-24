// The audit trail (owner 2026-12-13): who, when and what changed, before and
// after, for every row of the tables below. Migration 0030 is the record;
// these are its statements, all idempotent, and ensure-audit-trail.ts applies
// them at runtime because production does not run `pnpm db:migrate`.
// scripts/smoke-audit-trail.mjs checks the two stay in step.
//
// How it works: an AFTER row trigger on each audited table writes one
// connect.audit_trail row with the old / new row as JSON (an update keeps only
// the fields that changed). The person comes from the transaction setting
// `connect.actor`, which db/client.ts sets on every write of a request whose
// person is known (lib/audit/actor.ts). No setting = the system (webhook, cron).
// Secrets are masked and long blobs cut by connect.audit_mask BEFORE the row is
// stored, so no password, token, PIN or card number is ever in the trail.
// A failure inside the trigger is a WARNING, never the user's error.

/** message is not in this list: the human replies (and any delete) have their own triggers below; inbound and bot messages are the message log itself. */
/** Tables whose every insert / update / delete is recorded. Ledgers that are their own log (message, webhook_event, automation_run, mcp_calls, ...) are left out. */
export const AUDITED_TABLES = [
  "company", "member", "department", "team", "team_member", "channel",
  "contact", "contact_field", "contact_tag", "tag",
  "conversation", "conversation_member", "conversation_tag", "note",
  "payment", "campaign", "drip_campaign", "drip_step", "drip_enrollment",
  "automation", "automation_version", "auto_reply", "auto_assign",
  "template_binding", "template_owner", "template_media", "quick_reply", "form",
  "role_permission", "role_override", "module_access", "access_request", "access_removed",
  "api_key", "notification_pref", "chat_reminder", "internal_channel", "internal_channel_member", "internal_channel_auto",
  "mcp_access", "mcp_access_requests", "mcp_tokens", "mcp_oauth_clients", "mcp_brief_subscriptions",
] as const;

/**
 * Tables with an audit of their own, written in the same statement as the change, so the generic
 * trigger is dropped from them (owner 2026-12-14): connect.mcp_settings, the AI action switches,
 * whose one row per switch that changed is written by lib/mcp/actions.ts setSwitches
 * (table_name 'ai_action_switch'). The generic trigger would add a second row per change, and a
 * row for the seed insert that changes nothing.
 */
export const OWN_AUDIT_TABLES = ["mcp_settings"] as const;

/** Columns that move on their own (clocks, counters, leases): a change to only these is not recorded. */
export const IGNORED_COLUMNS = [
  "updated_at", "last_seen_at", "last_message_at", "last_used_at", "window_expires_at",
  "unread_count", "last_alert_check_at", "stats", "resume_at",
] as const;

/** Stamped on connect.audit_row(); a different stamp makes ensure-audit-trail.ts re-apply. */
export const AUDIT_VERSION = "audit_trail v2";

const list = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(",");

export const AUDIT_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS "connect"."audit_trail" (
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
)`,
  `CREATE INDEX IF NOT EXISTS "audit_trail_record_idx" ON "connect"."audit_trail" ("table_name", "record_id", "at")`,
  `CREATE INDEX IF NOT EXISTS "audit_trail_company_idx" ON "connect"."audit_trail" ("company_id", "at")`,
  `CREATE INDEX IF NOT EXISTS "audit_trail_conversation_idx" ON "connect"."audit_trail" ("conversation_id") WHERE "conversation_id" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "audit_trail_contact_idx" ON "connect"."audit_trail" ("contact_id") WHERE "contact_id" IS NOT NULL`,
  `CREATE OR REPLACE FUNCTION "connect"."audit_secret_key"(k text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT lower(regexp_replace(k, '([a-z0-9])([A-Z])', '\\1_\\2', 'g'))
    ~ '(^|[_. -])(password|passwd|pwd|secret|secrets|token|tokens|pin|otp|cvv|cvc|hash|salt|iban|apikey|credential|credentials|signature)([_. -]|$)'
  OR lower(regexp_replace(k, '([a-z0-9])([A-Z])', '\\1_\\2', 'g'))
    ~ '(api_key|access_key|private_key|card_(no|num|number)|account_(no|num|number)|bank_account|acct_no|code_challenge|code_verifier)'
$f$`,
  `CREATE OR REPLACE FUNCTION "connect"."audit_mask"(j jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $f$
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
$f$`,
  `CREATE OR REPLACE FUNCTION "connect"."audit_row"() RETURNS trigger LANGUAGE plpgsql AS $f$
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
        IF (o -> k) IS DISTINCT FROM (n -> k) AND NOT (k = ANY (ARRAY[${list(IGNORED_COLUMNS)}])) THEN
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
$f$`,
  `COMMENT ON FUNCTION "connect"."audit_row"() IS '${AUDIT_VERSION}'`,
  `CREATE OR REPLACE FUNCTION "connect"."audit_append_only"() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  RAISE EXCEPTION 'connect.audit_trail is append-only';
END
$f$`,
  `DO $d$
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
$d$`,
  `DO $d$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${list(AUDITED_TABLES)}] LOOP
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
$d$`,
  `DO $d$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${list(OWN_AUDIT_TABLES)}] LOOP
    BEGIN
      IF to_regclass(format('"connect".%I', t)) IS NOT NULL THEN
        EXECUTE format('DROP TRIGGER IF EXISTS "audit_trail_row" ON "connect".%I', t);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'audit_trail: could not drop the trigger on %: %', t, SQLERRM;
    END;
  END LOOP;
END
$d$`,
  `DO $d$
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
$d$`,
];

/** Run by the owner with the database owner role (migration 0030 only): the Worker role may add rows and read, never change or remove them. */
export const AUDIT_HARDEN_SQL = `DO $d$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'houzs_connect') AND current_user <> 'houzs_connect' THEN
    EXECUTE format('ALTER TABLE "connect"."audit_trail" OWNER TO %I', current_user);
    REVOKE ALL ON "connect"."audit_trail" FROM houzs_connect;
    GRANT SELECT, INSERT ON "connect"."audit_trail" TO houzs_connect;
    GRANT USAGE ON SEQUENCE "connect"."audit_trail_id_seq" TO houzs_connect;
  END IF;
END
$d$`;
