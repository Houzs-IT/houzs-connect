// The red line: actions the AI Connector never offers, whatever a later edit to
// the write catalogue says. Same list as Houzs ERP #6778 and The Conts #1880,
// in Connect's own terms (owner 2026-12-23).
//
// Opening removals (removal.ts) took the blanket "never delete" rule away, so
// the catalogue is no longer self-policing: a one-word change to a catalogue
// line could offer a sign-in, a one-time code or the connector's own switches.
// applyRedLine() is called where WRITE_CATALOG is built, so an entry named here
// is forced back to excluded at module load, and the ratchet
// (scripts/smoke-mcp-removal.mjs) fails the build if one of them is offered.

import type { WriteEntry } from "./write-catalog";

/** id -> why it is never offered. Sensitive classes, never opened. */
export const MUST_NEVER_OPEN: Record<string, string> = {
  // Sign-in and the session itself.
  login: "Sign-in endpoint: credentials are never typed through the AI chat.",
  logout: "Sign-out endpoint: changes the browser session, not business data.",
  switch_company: "Changes the browser session (which company the person is in), not business data.",
  create_company: "Creates another tenant outside the company the person connected from, and signs the creator in.",
  create_staging_login: "Staging / test endpoint that creates a sign-in.",
  submit_access_request: "Public sign-up request, made before sign-in.",
  set_houzs_login: "Who may sign in with which ERP account: a Super Admin's call on the Team page, never through the AI connector (owner 2026-12-16).",
  // One-time codes, PINs and two-step.
  send_number_verification_code: "Part of a verification-code (OTP) sign-up flow: codes are credentials.",
  confirm_number_verification_code: "Takes a verification code (OTP): a credential is never typed through the AI chat.",
  register_number_cloud_api: "Takes the number's two-step PIN: a credential is never typed through the AI chat.",
  // Tokens and keys.
  new_api_key: "Creates a secret token: a token is never minted or shown through the AI chat.",
  // Machine-facing routes: no person's session behind them.
  api_webhook_whatsapp: "Third-party webhook.",
  api_webhook_erp: "Third-party webhook.",
  api_webhook_driver: "Third-party webhook.",
  api_cron: "Cron endpoint.",
  api_admin_sync_org: "Internal ops endpoint behind a shared secret header, not a person's session.",
  api_v1_messages: "API-key integration endpoint, not a person's session.",
  api_demo_reply: "Demo / test endpoint (refused in LIVE).",
  api_mcp: "The MCP endpoint itself.",
  api_mcp_delete: "The MCP endpoint itself.",
  api_mcp_oauth_authorize: "OAuth endpoint of the connector itself.",
  api_mcp_oauth_register: "OAuth endpoint of the connector itself.",
  api_mcp_oauth_token: "Token endpoint of the connector itself.",
  api_mcp_unsubscribe: "Connector email unsubscribe link (token, no session).",
  // The connector's own switches, access and approvals: it never changes itself.
  turn_on_mcp: "The AI Connector's own access and settings: never changed through the connector itself.",
  set_mcp_action_switch: "The AI Connector's own action switches: never changed through the connector itself.",
  remove_mcp_access: "The AI Connector's own access: never changed through the connector itself.",
  request_mcp_access: "The AI Connector's own access: never changed through the connector itself.",
  decide_mcp_request: "A person's own decision on AI Connector access, inside Houzs Connect.",
  disconnect_connection: "The AI Connector's own connections: never changed through the connector itself.",
  disconnect_person: "The AI Connector's own connections: never changed through the connector itself.",
  disconnect_my_app: "The AI Connector's own connections: never changed through the connector itself.",
  mcp_leak_check: "The AI Connector's own self-test.",
  set_all_mcp_action_switches: "The AI Connector's own action switches: never changed through the connector itself.",
  approve_ai_action: "A person's own approval inside Houzs Connect of something proposed through the AI connector: the connector can never approve its own proposals.",
  reject_ai_action: "A person's own decision inside Houzs Connect on something proposed through the AI connector.",
};

/**
 * Offered actions whose handler deletes rows but which need no removal card,
 * each with the reason, established by reading that handler. Kept HERE and not
 * only in the CI ratchet (scripts/smoke-mcp-write-catalog.mjs), so an action
 * that starts deleting rows is shut at run time and not merely at build time:
 * The Conts #1880 found the same gap and closed it the same way.
 *
 * Everything in common: the delete either PUTS SOMETHING BACK, or replaces a row
 * with the very value the card already shows in full. Nothing the person owns
 * goes away unannounced.
 */
export const DELETES_WITHOUT_A_CARD: Record<string, string> = {
  restore_member_access: "deletes the access_removed row: that IS giving the access back",
  set_member_role: "replaces the person's role override with the new role the card shows",
  toggle_module_access: "replaces one module row for this person with the on / off the card shows",
  reset_module_access: "clears this person's own module choices back to their role's default, which the card reads and shows",
  set_template_owner: "replaces which company owns the template with the owner the card shows",
  save_automation_graph: "trims the oldest saved versions of the flow it is saving; the flow itself is the change the card shows",
  restore_automation_version: "same version trimming; the steps it puts back are read and checked first (checkRead)",
  create_automation: "same version trimming, on a brand-new automation",
  duplicate_automation: "same version trimming, on the copy",
  save_drip: "replaces the drip's steps; keepCount refuses any send with fewer steps than are on file",
  test_run_automation: "a test run on the company's own test contact may take a stage tag off that test contact, as a real run would",
  decide_join_request: "approving deletes the request row and makes it a membership; declining (approve:false) is refused by the entry's own never rule",
  set_contact_tag: "the removal is the point of it, and it carries a removal card for on:false",
  toggle_conversation_tag: "taking the tag off carries a removal card; putting one on carries the stage disclosure (catalog-actions.ts stageDisclosure), which names every tag that add takes off and is refused when the tag cannot be named",
};

/** Keys in a change body that are credentials: never accepted, on any action. */
// A bare "code" is NOT one of them: an IT Support ticket's number is a code
// (it_support_reply_ticket, it_support_confirm_fixed), and matching it here
// refused every one of those proposals with "that is a credential". Only the
// codes that are one-time secrets are listed.
export const CREDENTIAL_KEYS =
  /^(password|passcode|pin|otp|otpCode|otp_code|verificationCode|verification_code|smsCode|sms_code|authCode|auth_code|token|secret|apiKey|api_key|twoFactor|twofa|2fa)$/i;

/** Force every red-line entry back to excluded, whatever its catalogue line says. */
export function applyRedLine(list: WriteEntry[]): WriteEntry[] {
  return list.map((e) => {
    const why = MUST_NEVER_OPEN[e.id];
    if (!why) return e;
    // Also for one already excluded: the red line is the single place that says
    // why these are never offered, so the catalogue cannot drift from it.
    return { ...e, tier: "excluded" as const, effect: "none" as const, body: {}, removal: undefined, reason: why };
  });
}

/** A credential key anywhere in a change body (the write fence calls this). */
export function credentialRefusal(changes: unknown, depth = 0): string | null {
  if (depth > 8 || changes === null || typeof changes !== "object") return null;
  if (Array.isArray(changes)) {
    for (const x of changes) {
      const hit = credentialRefusal(x, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(changes as Record<string, unknown>)) {
    if (CREDENTIAL_KEYS.test(k)) return `Not done: "${k}" is a credential, and a credential is never typed through the AI chat. Do it in Houzs Connect.`;
    const hit = credentialRefusal(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}
