// AI Connector actions: the switches and the single-use
// proposals (migration 0028, src/db/ensure-mcp.ts). Same design as Hookka's
// mcp-actions.ts (hookka-erp-testing PR #1633), widened on 2026-12-13 from
// three actions to the whole write catalog (write-catalog.ts):
//
//   - the main "Allow AI actions" switch, one switch per module
//     (mcp.write.<module>) and one for the high tier (mcp.write.high), all OFF
//     until a connector admin (Super Admin) turns them on in Settings → AI
//     Connector. A missing row is OFF. A high-tier action needs its module
//     switch AND the high switch.
//   - propose_* stores ONE pending action (nothing is written to Connect) and
//     returns its confirmationId; confirm_action claims it with a single UPDATE
//     … RETURNING (used once, 10 minutes, same token and same person), then the
//     action runs ONCE as the person. A high-tier action and a message to a
//     customer are never completed from the chat: the claim stores them for a
//     person's click inside Houzs Connect (lib/ai-drafts.ts).
//   - NO daily limit. The owner removed it on 25 Dec 2026 ("不要limit"): the
//     count of confirmed actions is not capped at all. What still holds every
//     action back is unchanged — the switches, the person's own yes in chat on
//     a card that shows before → after, and the person's own Approve inside
//     Houzs Connect for anything high-risk. The proposal claim stays SINGLE USE
//     and atomic on its own (consume: one UPDATE … RETURNING), so two parallel
//     confirms of the same confirmationId still run the action exactly once.
//     connect.mcp_daily_cap is left in place but is no longer read or written.
//
// Every comparison against time uses Postgres now() (a stable function), so
// Hyperdrive never answers it from its read cache (src/db/fresh.ts).

import { errorForLog } from "@/lib/safe-error";
import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ensureMcpTables } from "@/db/ensure-mcp";
import { ensureAuditTrail } from "@/db/ensure-audit-trail";
import { randomToken } from "./core";
import { catalogEntry, isDeleteEntry, NEVER_DELETE_REASON, WRITE_MODULES, type WriteEntry, type WriteModule } from "./write-catalog";

type Row = Record<string, unknown>;
const rows = async (db: DB, q: ReturnType<typeof sql>): Promise<Row[]> => (await db.execute(q)) as unknown as Row[];

export const ACTION_TTL_MS = 10 * 60 * 1000;
export const MAIN_SWITCH = "actions";
export const HIGH_SWITCH = "mcp.write.high";
export const moduleSwitchKey = (m: WriteModule) => `mcp.write.${m}`;
export const ACTIONS_OFF_MESSAGE = 'AI actions are switched off by your admin (Settings → AI Connector: "Allow AI actions").';

/** The admin page's words for each module switch. */
export const MODULE_LABELS: Record<WriteModule, string> = {
  dashboard: "Dashboard",
  inbox: "Service (inbox): replies, assignment, status, tags, notes",
  internal: "Internal chat",
  contacts: "Contacts",
  automations: "Automations",
  campaigns: "Campaigns",
  broadcast: "Broadcast",
  drip: "Drip campaigns",
  payments: "Payments",
  logs: "System Logs (resend a failed message)",
  settings: "Settings (templates, forms, quick replies, team and access)",
  account: "Each person's own settings (photo, notifications)",
  it_support: "IT Support requests",
  system: "System",
};

/** Each module switch's row title on the page, in the confirm dialogs and in the change history. */
export const MODULE_NAMES: Record<WriteModule, string> = {
  dashboard: "Dashboard",
  inbox: "Service (inbox)",
  internal: "Internal chat",
  contacts: "Contacts",
  automations: "Automations",
  campaigns: "Campaigns",
  broadcast: "Broadcast",
  drip: "Drip campaigns",
  payments: "Payments",
  logs: "System Logs",
  settings: "Settings",
  account: "Each person's own settings",
  it_support: "IT Support requests",
  system: "System",
};

/** The row's one-line "what it changes". */
export const MODULE_CHANGES: Record<WriteModule, string> = {
  dashboard: "Dashboard settings.",
  inbox: "Customer chats: replies and templates, assignment, status, tags, members, notes.",
  internal: "Staff channels and direct messages: posts, channels, members, join requests.",
  contacts: "Contacts and their tags: add, edit, remarks, block, merge, import, delete.",
  automations: "Automation flows: create, edit, publish, switch on or off, restore, delete.",
  campaigns: "Campaigns: create, approve, test, send, cancel, delete.",
  broadcast: "A template sent now to a hand-picked list of contacts.",
  drip: "Drip campaigns: create, edit steps, make live or pause, enrol a customer, delete.",
  payments: "Payments: record, correct, confirm (then sent to the ERP), reject, reopen.",
  logs: "Send a failed outgoing message again.",
  settings: "Forms, templates, quick replies, fields, tags, auto replies, numbers, people, roles and access.",
  account: "Each person's own photo and notification choices.",
  it_support: "The person's own IT Support requests: report, reply, confirm fixed.",
  system: "System settings.",
};

/** The name of a switch on the page, in the dialogs and in the change history. */
export function switchName(key: string): string {
  if (key === MAIN_SWITCH) return "Allow AI actions";
  if (key === HIGH_SWITCH) return "High-risk actions";
  const m = key.replace(/^mcp\.write\./, "") as WriteModule;
  return MODULE_NAMES[m] ?? key;
}

export type Switches = { main: boolean; high: boolean; modules: Partial<Record<WriteModule, boolean>> };

/** Settings → AI Connector: the one page where the switches are changed. */
export const SWITCH_PAGE = "/settings/ai-connector";
export const SWITCH_PAGE_NAME = "Settings → AI Connector";
/** Who may change them (switch-guard.ts: a Super Admin, on that page, never through the AI). */
export const SWITCH_WHO = 'a Super Admin, signed in to Houzs Connect on that page. The switches are the same for every company. A switch can never be changed through the AI Connector, by anyone.';

/**
 * While the connector cannot change anything, what exactly would have to be
 * turned on, where, and by whom (peer review, 24 Dec): "an admin must turn it
 * on" is not something the owner can act on. Returned by whoami and
 * list_modules, and said in the connector's own instructions, so the connector
 * never describes actions it cannot take. null once actions really are open.
 */
export function howToTurnActionsOn(sw: Switches): {
  whyNothingCanChange: string;
  setting: string;
  settingKey: string;
  page: string;
  who: string;
  alsoNeeded: string[];
  whatItWouldAllow: string;
} | null {
  const onModules = Object.entries(sw.modules).filter(([, v]) => v).map(([m]) => m as WriteModule);
  if (sw.main && onModules.length) return null;
  const alsoNeeded = [
    sw.main
      ? `one switch per part of Houzs Connect, e.g. "${MODULE_NAMES.inbox}" (${moduleSwitchKey("inbox")}) for the Service inbox — none is on, so nothing can be proposed yet`
      : `one switch per part of Houzs Connect, e.g. "${MODULE_NAMES.contacts}" (${moduleSwitchKey("contacts")}); each is off until it is turned on`,
  ];
  if (!sw.high) alsoNeeded.push(`"${switchName(HIGH_SWITCH)}" (${HIGH_SWITCH}) as well for anything high-risk — money, people and access, campaigns, and every removal`);
  return {
    whyNothingCanChange: sw.main
      ? '"Allow AI actions" is on, but no part of Houzs Connect has its own switch on, so every propose_* is refused.'
      : '"Allow AI actions" is off, so this connector can only read. Every propose_* is refused, and the propose tools are not even listed.',
    setting: switchName(MAIN_SWITCH),
    settingKey: MAIN_SWITCH,
    page: `${SWITCH_PAGE_NAME} (${SWITCH_PAGE}) in Houzs Connect`,
    who: SWITCH_WHO,
    alsoNeeded,
    whatItWouldAllow:
      "The propose_* tools appear and this person may propose a change. Nothing is written by proposing: the person is shown the record before → after and must say yes, and a high-risk action then waits for that same person's own Approve on their AI actions page in Houzs Connect. Sign-ins, verification codes, PINs, API keys, webhooks and the connector's own switches stay closed whatever is turned on.",
  };
}

export async function readSwitches(db: DB): Promise<Switches> {
  await ensureMcpTables(db);
  const r = await rows(db, sql`select key, enabled from connect.mcp_settings where now() is not null`);
  const on = new Map(r.map((x) => [String(x.key), x.enabled === true]));
  const modules: Partial<Record<WriteModule, boolean>> = {};
  for (const m of WRITE_MODULES) modules[m] = on.get(moduleSwitchKey(m)) === true;
  return { main: on.get(MAIN_SWITCH) === true, high: on.get(HIGH_SWITCH) === true, modules };
}

/** Every switch key the admin page may set. */
export const SWITCH_KEYS: string[] = [MAIN_SWITCH, HIGH_SWITCH, ...WRITE_MODULES.map(moduleSwitchKey)];

/** Who changed a switch, as the change history shows them. */
export type SwitchActor = { memberId: string; name?: string | null; email?: string | null; companyId?: string | null };
export type SwitchRequest = {
  keys: readonly string[];
  enabled: boolean;
  /** The exact keys the confirm dialog listed (Turn all on / off); null for a single switch. */
  expected: readonly string[] | null;
  actor: SwitchActor;
  /** Shown under the switch name in the change history ("Turn all on"). */
  note: string | null;
};
export type SwitchResult = { matches: boolean; wouldChange: string[]; changes: { key: string; before: boolean; after: boolean }[] };

/** The change history's rows in connect.audit_trail. */
export const SWITCH_AUDIT_TABLE = "ai_action_switch";

/**
 * Set one or many switches in ONE statement (owner 2026-12-14, the AI Connector
 * page spec): the switches and their audit rows commit together or not at all.
 * The rows are locked first; only the switches that differ are written, each
 * with one connect.audit_trail row (who, before, after); a switch already in
 * place writes nothing. With `expected`, the switches that would change must be
 * exactly the ones the admin was shown, or nothing is written (matches: false,
 * the route answers 409). Admin only: the callers check the person
 * (lib/mcp/switch-guard.ts).
 */
export async function setSwitches(db: DB, r: SwitchRequest): Promise<SwitchResult> {
  const unknown = r.keys.find((k) => !SWITCH_KEYS.includes(k));
  if (unknown !== undefined) throw new Error(`Unknown AI action switch: ${unknown}`);
  if (!r.keys.length) return { matches: true, wouldChange: [], changes: [] };
  await ensureMcpTables(db);
  await ensureAuditTrail(db);
  const keys = JSON.stringify([...new Set(r.keys)]);
  // A missing row reads as off, so seeding it off changes nothing; it gives the next statement a row to
  // lock, so two admins at once cannot both read "off" and both write an off-to-on audit row.
  await db.execute(sql`insert into connect.mcp_settings (key, enabled) select jsonb_array_elements_text(${keys}::jsonb), false on conflict (key) do nothing`);
  const a = r.actor;
  const out = await rows(db, sql`
    with wanted as (select distinct jsonb_array_elements_text(${keys}::jsonb) as key),
    locked as (select key, enabled from connect.mcp_settings where key in (select key from wanted) for update),
    prior as (select w.key, coalesce(l.enabled, false) as enabled from wanted w left join locked l on l.key = w.key),
    diff as (select key, enabled from prior where enabled <> ${r.enabled}::boolean),
    expected as (select jsonb_array_elements_text(${JSON.stringify(r.expected ?? [])}::jsonb) as key),
    gate as (
      select (not ${r.expected !== null}::boolean)
        or (not exists (select key from diff except select key from expected) and not exists (select key from expected except select key from diff)) as ok
    ),
    changed as (
      insert into connect.mcp_settings (key, enabled, updated_by_member_id, updated_at)
      select key, ${r.enabled}::boolean, ${a.memberId}, now() from diff where (select ok from gate)
      on conflict (key) do update set enabled = excluded.enabled, updated_by_member_id = excluded.updated_by_member_id, updated_at = now()
      returning key
    ),
    audited as (
      insert into connect.audit_trail (company_id, actor_kind, actor_member_id, actor_name, actor_email, via, table_name, record_id, action, changed, before, after, detail)
      select ${a.companyId ?? null}, 'member', ${a.memberId},
        coalesce(${a.name ?? null}::text, (select m.name from connect.member m where m.id = ${a.memberId})),
        coalesce(${a.email ?? null}::text, (select m.email from connect.member m where m.id = ${a.memberId})),
        'web', ${SWITCH_AUDIT_TABLE}, diff.key, ${r.enabled ? "switch_on" : "switch_off"}, array['enabled'],
        jsonb_build_object('enabled', diff.enabled), jsonb_build_object('enabled', ${r.enabled}::boolean),
        case when ${r.note}::text is null then null else jsonb_build_object('note', ${r.note}::text) end
      from diff join changed on changed.key = diff.key
      returning record_id
    )
    select (select ok from gate) as ok,
      (select coalesce(json_agg(key order by key), '[]') from diff)::text as would_change,
      (select coalesce(json_agg(json_build_object('key', d.key, 'before', d.enabled) order by d.key), '[]') from diff d join audited au on au.record_id = d.key)::text as changed
  `);
  const x = out[0] ?? {};
  const list = <T,>(v: unknown): T[] => {
    const p: unknown = JSON.parse(String(v ?? "[]"));
    return Array.isArray(p) ? (p as T[]) : [];
  };
  return {
    matches: x.ok === true,
    wouldChange: list<string>(x.would_change).map(String),
    changes: list<{ key: string; before: boolean }>(x.changed).map((c) => ({ key: String(c.key), before: c.before === true, after: r.enabled })),
  };
}

/** One switch (the page's single toggle): the same statement, so the same audit row in the same transaction. */
export async function setSwitch(db: DB, key: string, enabled: boolean, by: string | SwitchActor): Promise<boolean> {
  if (!SWITCH_KEYS.includes(key)) return false;
  await setSwitches(db, { keys: [key], enabled, expected: null, actor: typeof by === "string" ? { memberId: by } : by, note: null });
  return true;
}

/** The switch's name as the admin sees it. */
export function switchLabel(key: string): string {
  if (key === MAIN_SWITCH) return "Allow AI actions";
  if (key === HIGH_SWITCH) return "High-risk actions";
  const m = key.replace(/^mcp\.write\./, "") as WriteModule;
  return `AI actions: ${MODULE_LABELS[m]?.split(":")[0] ?? m}`;
}

/** May this catalog entry be proposed / confirmed now? null = yes; otherwise which switch an admin must turn on. */
export function switchRefusal(sw: Switches, e: WriteEntry): string | null {
  if (isDeleteEntry(e)) return `${e.id} is never available through the AI Connector: ${NEVER_DELETE_REASON}.`;
  if (e.tier === "excluded") return `${e.id} is never available through the AI Connector: ${e.reason ?? "excluded"}`;
  if (!sw.main) return ACTIONS_OFF_MESSAGE;
  const off: string[] = [];
  if (!sw.modules[e.module]) off.push(`"${switchLabel(moduleSwitchKey(e.module))}"`);
  if (e.tier === "high" && !sw.high) off.push(`"${switchLabel(HIGH_SWITCH)}"`);
  if (off.length) return `${e.id} is switched off. An admin must turn on ${off.join(" and ")} in Settings → AI Connector.`;
  return null;
}

/** The tier of a stored kind (a catalog id; anything else counted as normal). */
export const tierOfKind = (kind: string): "normal" | "high" => (catalogEntry(kind)?.tier === "high" ? "high" : "normal");

const newId = () => `mcpx_${randomToken(18).replace(/[^A-Za-z0-9]/g, "").slice(0, 24).padEnd(24, "0")}`;
export const CONFIRMATION_ID = /^mcpx_[A-Za-z0-9]{24}$/;

export type Pending = { kind: string; payload: Record<string, unknown>; summary: string };

export type PastConfirmation = { state: "done"; kind: string; status: number; text: string } | { state: "running" | "unrecorded" | "cancelled" | "expired"; kind: string };

/** The store a propose → confirm round trip needs; Postgres here, an in-memory fake in scripts/smoke-mcp-actions.mjs. */
export type ActionStore = {
  switches(): Promise<Switches>;
  create(a: { tokenId: string; memberId: string; email: string; kind: string; payload: Record<string, unknown>; summary: string }): Promise<string>;
  /** A pending action this token + person may still confirm, without claiming it. */
  peek(id: string, tokenId: string, memberId: string): Promise<Pending | null>;
  /**
   * Single use: ONE `update … where (still live) returning`, so the row is
   * claimed by exactly one caller. Postgres re-checks `used_at is null` on the
   * row as the first claim left it, so parallel confirms of the same
   * confirmationId cannot both come back with the proposal — the losers get
   * null and the action runs once. There is no daily cap to count any more
   * (25 Dec 2026), which is why this is a single statement and not a CTE.
   */
  consume(id: string, tokenId: string, memberId: string): Promise<Pending | null>;
  /** What became of a confirmation of THIS token + person that can no longer be confirmed; null when it is not theirs. */
  outcome(id: string, tokenId: string, memberId: string): Promise<PastConfirmation | null>;
  /** Keep the outcome, drop the payload. */
  finish(id: string, status: number, note: string): Promise<void>;
  cancel(id: string, tokenId: string, memberId: string): Promise<boolean>;
};

const asPayload = (v: unknown): Record<string, unknown> => (typeof v === "string" ? (JSON.parse(v) as Record<string, unknown>) : ((v ?? {}) as Record<string, unknown>));

export function pgActionStore(db: DB): ActionStore {
  return {
    switches: () => readSwitches(db),
    async create(a) {
      await ensureMcpTables(db);
      const id = newId();
      await db.execute(sql`
        insert into connect.mcp_pending_actions (id, token_id, member_id, email, kind, payload, summary, expires_at)
        values (${id}, ${a.tokenId}, ${a.memberId}, ${a.email.toLowerCase()}, ${a.kind}, ${JSON.stringify(a.payload)}::jsonb, ${a.summary},
          now() + make_interval(secs => ${ACTION_TTL_MS / 1000}))
      `);
      return id;
    },
    async peek(id, tokenId, memberId) {
      await ensureMcpTables(db);
      const r = await rows(db, sql`
        select kind, payload, summary from connect.mcp_pending_actions
        where id = ${id} and token_id = ${tokenId} and member_id = ${memberId} and used_at is null and cancelled_at is null and expires_at > now()
      `);
      const x = r[0];
      return x ? { kind: String(x.kind), payload: asPayload(x.payload), summary: String(x.summary ?? "") } : null;
    },
    async consume(id, tokenId, memberId) {
      await ensureMcpTables(db);
      const r = await rows(db, sql`
        update connect.mcp_pending_actions set used_at = now()
        where id = ${id} and token_id = ${tokenId} and member_id = ${memberId} and used_at is null and cancelled_at is null and expires_at > now()
        returning kind, payload, summary
      `);
      const x = r[0];
      return x ? { kind: String(x.kind), payload: asPayload(x.payload), summary: String(x.summary ?? "") } : null;
    },
    async outcome(id, tokenId, memberId) {
      await ensureMcpTables(db);
      const x = (await rows(db, sql`
        select kind, used_at is not null as used, cancelled_at is not null as cancelled, used_at > now() - interval '2 minutes' as recent, outcome_status, outcome_note
        from connect.mcp_pending_actions
        where id = ${id} and token_id = ${tokenId} and member_id = ${memberId} and now() is not null
      `))[0];
      if (!x) return null;
      const kind = String(x.kind);
      if (x.cancelled) return { state: "cancelled", kind };
      if (!x.used) return { state: "expired", kind };
      if (x.outcome_status == null) return { state: x.recent ? "running" : "unrecorded", kind };
      return { state: "done", kind, status: Number(x.outcome_status), text: String(x.outcome_note ?? "") };
    },
    async finish(id, status, note) {
      try {
        await db.execute(sql`update connect.mcp_pending_actions set payload = null, outcome_status = ${status}, outcome_note = ${note.slice(0, 4000)} where id = ${id}`);
      } catch (e) {
        console.warn("[mcp] finish action failed:", errorForLog(e));
      }
    },
    async cancel(id, tokenId, memberId) {
      await ensureMcpTables(db);
      const r = await rows(db, sql`
        update connect.mcp_pending_actions set cancelled_at = now(), payload = null
        where id = ${id} and token_id = ${tokenId} and member_id = ${memberId} and used_at is null and cancelled_at is null
        returning id
      `);
      return r.length > 0;
    },
  };
}
