// The AI Connector tables (migrations 0027 + 0028 + 0029 + 0031 + 0042 + 0043 + 0044), self-applied at runtime.
//
// Same reason as the other ensure* modules: production does not run
// `pnpm db:migrate` (tasks/HANDOFF.md §0). Migrations 0027 / 0028 / 0029 are the record; these
// are its statements, all IF NOT EXISTS. scripts/smoke-mcp.mjs checks the two
// stay in step.

import { sql } from "drizzle-orm";
import type { DB } from "./client";
import { applyOnce } from "./ensure-once";

export const MCP_DDL: string[] = [
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_access\" (\n  \"email\" text PRIMARY KEY NOT NULL,\n  \"approved_by_member_id\" text,\n  \"approved_at\" timestamp with time zone DEFAULT now() NOT NULL\n)",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_access_requests\" (\n  \"id\" text PRIMARY KEY NOT NULL,\n  \"email\" text NOT NULL,\n  \"member_id\" text,\n  \"company_id\" text,\n  \"name\" text,\n  \"reason\" text,\n  \"status\" text DEFAULT 'pending' NOT NULL,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL,\n  \"decided_by_member_id\" text,\n  \"decided_at\" timestamp with time zone\n)",
  "CREATE INDEX IF NOT EXISTS \"mcp_access_requests_status_idx\" ON \"connect\".\"mcp_access_requests\" (\"status\", \"created_at\")",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_oauth_clients\" (\n  \"client_id\" text PRIMARY KEY NOT NULL,\n  \"client_name\" text,\n  \"redirect_uris\" jsonb DEFAULT '[]'::jsonb NOT NULL,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL\n)",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_auth_requests\" (\n  \"id\" text PRIMARY KEY NOT NULL,\n  \"client_id\" text NOT NULL,\n  \"redirect_uri\" text NOT NULL,\n  \"state\" text,\n  \"code_challenge\" text NOT NULL,\n  \"expires_at\" timestamp with time zone NOT NULL\n)",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_oauth_codes\" (\n  \"code_hash\" text PRIMARY KEY NOT NULL,\n  \"client_id\" text NOT NULL,\n  \"member_id\" text NOT NULL,\n  \"redirect_uri\" text NOT NULL,\n  \"code_challenge\" text NOT NULL,\n  \"expires_at\" timestamp with time zone NOT NULL,\n  \"used_at\" timestamp with time zone\n)",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_tokens\" (\n  \"id\" text PRIMARY KEY NOT NULL,\n  \"member_id\" text NOT NULL,\n  \"email\" text NOT NULL,\n  \"client_id\" text NOT NULL,\n  \"access_hash\" text NOT NULL,\n  \"access_expires_at\" timestamp with time zone NOT NULL,\n  \"refresh_hash\" text NOT NULL,\n  \"refresh_expires_at\" timestamp with time zone NOT NULL,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL,\n  \"last_used_at\" timestamp with time zone,\n  \"revoked_at\" timestamp with time zone\n)",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"mcp_tokens_access_key\" ON \"connect\".\"mcp_tokens\" (\"access_hash\")",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"mcp_tokens_refresh_key\" ON \"connect\".\"mcp_tokens\" (\"refresh_hash\")",
  "CREATE INDEX IF NOT EXISTS \"mcp_tokens_email_idx\" ON \"connect\".\"mcp_tokens\" (\"email\")",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_calls\" (\n  \"id\" text PRIMARY KEY NOT NULL,\n  \"token_id\" text,\n  \"member_id\" text NOT NULL,\n  \"email\" text,\n  \"company_id\" text,\n  \"client_id\" text,\n  \"tool\" text NOT NULL,\n  \"target\" text,\n  \"status\" integer,\n  \"ok\" boolean NOT NULL,\n  \"note\" text,\n  \"ms\" integer,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL\n)",
  "CREATE INDEX IF NOT EXISTS \"mcp_calls_created_idx\" ON \"connect\".\"mcp_calls\" (\"created_at\")",
  "CREATE INDEX IF NOT EXISTS \"mcp_calls_email_idx\" ON \"connect\".\"mcp_calls\" (\"email\", \"created_at\")",
  // Round 4b (migration 0028): the admin's action switches + pending proposals.
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_settings\" (\n  \"key\" text PRIMARY KEY NOT NULL,\n  \"enabled\" boolean DEFAULT false NOT NULL,\n  \"updated_by_member_id\" text,\n  \"updated_at\" timestamp with time zone DEFAULT now() NOT NULL\n)",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_pending_actions\" (\n  \"id\" text PRIMARY KEY NOT NULL,\n  \"token_id\" text NOT NULL,\n  \"member_id\" text NOT NULL,\n  \"email\" text NOT NULL,\n  \"kind\" text NOT NULL,\n  \"payload\" jsonb,\n  \"summary\" text,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL,\n  \"expires_at\" timestamp with time zone NOT NULL,\n  \"used_at\" timestamp with time zone,\n  \"cancelled_at\" timestamp with time zone,\n  \"outcome_status\" integer,\n  \"outcome_note\" text\n)",
  "CREATE INDEX IF NOT EXISTS \"mcp_pending_actions_email_idx\" ON \"connect\".\"mcp_pending_actions\" (\"email\", \"used_at\")",
  // Round 4d (migration 0029): morning brief + urgent alerts — opt-ins, the debounce ledger, the send log.
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_brief_subscriptions\" (\n  \"member_id\" text PRIMARY KEY NOT NULL,\n  \"email\" text NOT NULL,\n  \"brief_enabled\" boolean DEFAULT false NOT NULL,\n  \"brief_time\" text DEFAULT '08:00' NOT NULL,\n  \"brief_days\" text DEFAULT 'weekdays' NOT NULL,\n  \"alerts_enabled\" boolean DEFAULT false NOT NULL,\n  \"unsub_token\" text NOT NULL,\n  \"last_alert_check_at\" timestamp with time zone,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL,\n  \"updated_at\" timestamp with time zone DEFAULT now() NOT NULL\n)",
  "CREATE UNIQUE INDEX IF NOT EXISTS \"mcp_brief_subscriptions_unsub_key\" ON \"connect\".\"mcp_brief_subscriptions\" (\"unsub_token\")",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_proactive_keys\" (\n  \"member_id\" text NOT NULL,\n  \"alert_key\" text NOT NULL,\n  \"day\" text NOT NULL,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL,\n  PRIMARY KEY (\"member_id\", \"alert_key\", \"day\")\n)",
  "CREATE INDEX IF NOT EXISTS \"mcp_proactive_keys_day_idx\" ON \"connect\".\"mcp_proactive_keys\" (\"alert_key\", \"day\")",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_proactive_sends\" (\n  \"id\" text PRIMARY KEY NOT NULL,\n  \"member_id\" text NOT NULL,\n  \"email\" text NOT NULL,\n  \"kind\" text NOT NULL,\n  \"day\" text NOT NULL,\n  \"items\" integer,\n  \"provider_id\" text,\n  \"status\" text NOT NULL,\n  \"note\" text,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL\n)",
  "CREATE INDEX IF NOT EXISTS \"mcp_proactive_sends_member_idx\" ON \"connect\".\"mcp_proactive_sends\" (\"member_id\", \"created_at\")",
  // Security review + owner rules (migration 0031): /register throttle, AI approvals (replies and
  // high-risk actions wait for a click inside Houzs Connect), the per-person daily cap counter (unused since 25 Dec 2026, when the cap was removed).
  "ALTER TABLE \"connect\".\"mcp_oauth_clients\" ADD COLUMN IF NOT EXISTS \"registered_ip\" text",
  "CREATE INDEX IF NOT EXISTS \"mcp_oauth_clients_created_idx\" ON \"connect\".\"mcp_oauth_clients\" (\"created_at\")",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_ai_approvals\" (\n  \"id\" text PRIMARY KEY NOT NULL,\n  \"kind\" text NOT NULL,\n  \"company_id\" text NOT NULL,\n  \"conversation_id\" text,\n  \"action_id\" text NOT NULL,\n  \"tier\" text NOT NULL,\n  \"target\" text,\n  \"changes\" jsonb NOT NULL,\n  \"preview\" text NOT NULL,\n  \"before\" jsonb,\n  \"before_fp\" text,\n  \"drafted_by_member_id\" text NOT NULL,\n  \"drafted_by_name\" text,\n  \"drafted_by_email\" text,\n  \"via_app\" text,\n  \"confirmation_id\" text,\n  \"assigned_agent_id\" text,\n  \"status\" text DEFAULT 'PENDING' NOT NULL,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL,\n  \"expires_at\" timestamp with time zone NOT NULL,\n  \"decided_by_member_id\" text,\n  \"decided_by_name\" text,\n  \"decided_at\" timestamp with time zone,\n  \"sent_text\" text,\n  \"note\" text\n)",
  "CREATE INDEX IF NOT EXISTS \"mcp_ai_approvals_conversation_idx\" ON \"connect\".\"mcp_ai_approvals\" (\"conversation_id\", \"status\")",
  "CREATE INDEX IF NOT EXISTS \"mcp_ai_approvals_member_idx\" ON \"connect\".\"mcp_ai_approvals\" (\"drafted_by_member_id\", \"status\")",
  // Re-review of #266, S2: the approval rules a row was made under; older rows (1) are never approved.
  "ALTER TABLE \"connect\".\"mcp_ai_approvals\" ADD COLUMN IF NOT EXISTS \"rules_version\" integer DEFAULT 1 NOT NULL",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_daily_cap\" (\n  \"email\" text NOT NULL,\n  \"tier\" text NOT NULL,\n  \"used\" timestamp with time zone[] DEFAULT '{}' NOT NULL,\n  PRIMARY KEY (\"email\", \"tier\")\n)",
  // Migration 0042: a file the person gave the AI, held until its proposal is decided.
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_ai_file\" (\n  \"id\" text PRIMARY KEY NOT NULL,\n  \"company_id\" text NOT NULL,\n  \"member_id\" text NOT NULL,\n  \"name\" text NOT NULL,\n  \"mime\" text NOT NULL,\n  \"size\" integer NOT NULL,\n  \"data\" text NOT NULL,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL\n)",
  "CREATE INDEX IF NOT EXISTS \"mcp_ai_file_created_idx\" ON \"connect\".\"mcp_ai_file\" (\"created_at\")",
  // Migration 0044: the action switches, one set per company (mcp_settings above is no longer read).
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_action_switch\" (\n  \"company_id\" text NOT NULL,\n  \"key\" text NOT NULL,\n  \"enabled\" boolean DEFAULT false NOT NULL,\n  \"updated_by_member_id\" text,\n  \"updated_at\" timestamp with time zone DEFAULT now() NOT NULL,\n  PRIMARY KEY (\"company_id\", \"key\")\n)",
  // Phase 2 (migration 0043): report_wrong_answer's mcp_feedback + the call log's question_redacted / metric_ids / error_class / client_version.
  "ALTER TABLE \"connect\".\"mcp_calls\" ADD COLUMN IF NOT EXISTS \"question_redacted\" text",
  "ALTER TABLE \"connect\".\"mcp_calls\" ADD COLUMN IF NOT EXISTS \"metric_ids\" text[]",
  "ALTER TABLE \"connect\".\"mcp_calls\" ADD COLUMN IF NOT EXISTS \"error_class\" text",
  "ALTER TABLE \"connect\".\"mcp_calls\" ADD COLUMN IF NOT EXISTS \"client_version\" text",
  "CREATE TABLE IF NOT EXISTS \"connect\".\"mcp_feedback\" (\n  \"id\" text PRIMARY KEY NOT NULL,\n  \"call_id\" text,\n  \"kind\" text NOT NULL,\n  \"metric_id\" text,\n  \"mcp_value\" text,\n  \"staff_value\" text,\n  \"staff_id\" text NOT NULL,\n  \"idempotency_key\" text NOT NULL,\n  \"hub_ticket_code\" text,\n  \"status\" text NOT NULL,\n  \"question_redacted\" text,\n  \"created_at\" timestamp with time zone DEFAULT now() NOT NULL\n)",
  "CREATE INDEX IF NOT EXISTS \"mcp_feedback_staff_idx\" ON \"connect\".\"mcp_feedback\" (\"staff_id\", \"created_at\")",
  "CREATE INDEX IF NOT EXISTS \"mcp_feedback_key_idx\" ON \"connect\".\"mcp_feedback\" (\"idempotency_key\")",
  "CREATE INDEX IF NOT EXISTS \"mcp_calls_question_idx\" ON \"connect\".\"mcp_calls\" (\"created_at\") WHERE \"question_redacted\" IS NOT NULL",
];

let ensured: Promise<void> | null = null;

async function run(db: DB): Promise<void> {
  for (const stmt of MCP_DDL) await db.execute(sql.raw(stmt));
}

export async function ensureMcpTables(db: DB): Promise<void> {
  if (!ensured) {
    ensured = applyOnce(db, "mcp", run).catch((e) => {
      ensured = null; // never cache a failure
      throw e;
    });
  }
  return ensured;
}
