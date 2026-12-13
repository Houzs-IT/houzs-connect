// AI Connector actions: the switches, the daily limits and the single-use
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
//   - ONE daily limit rule per person (DAILY_LIMITS, dailyLimitRefusal).
//
// Every comparison against time uses Postgres now() (a stable function), so
// Hyperdrive never answers it from its read cache (src/db/fresh.ts).

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ensureMcpTables } from "@/db/ensure-mcp";
import { randomToken } from "./core";
import { catalogEntry, WRITE_MODULES, type Tier, type WriteEntry, type WriteModule } from "./write-catalog";

type Row = Record<string, unknown>;
const rows = async (db: DB, q: ReturnType<typeof sql>): Promise<Row[]> => (await db.execute(q)) as unknown as Row[];

export const ACTION_TTL_MS = 10 * 60 * 1000;
export const MAIN_SWITCH = "actions";
export const HIGH_SWITCH = "mcp.write.high";
export const moduleSwitchKey = (m: WriteModule) => `mcp.write.${m}`;
export const ACTIONS_OFF_MESSAGE = 'AI actions are switched off by your admin (Settings → AI Connector: "Allow AI actions").';

/** The only daily limit on confirmed actions: per person, over the last 24 hours, by tier. */
export const DAILY_LIMITS: Record<Exclude<Tier, "excluded">, number> = { normal: 30, high: 10 };
const DAY_MS = 24 * 3600_000;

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

export type Switches = { main: boolean; high: boolean; modules: Partial<Record<WriteModule, boolean>> };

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

/** Admin only — the caller (Settings → AI Connector actions.ts) checks the role. */
export async function setSwitch(db: DB, key: string, enabled: boolean, byMemberId: string): Promise<boolean> {
  if (!SWITCH_KEYS.includes(key)) return false;
  await ensureMcpTables(db);
  await db.execute(sql`
    insert into connect.mcp_settings (key, enabled, updated_by_member_id, updated_at) values (${key}, ${enabled}, ${byMemberId}, now())
    on conflict (key) do update set enabled = excluded.enabled, updated_by_member_id = excluded.updated_by_member_id, updated_at = now()
  `);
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
  if (e.tier === "excluded") return `${e.id} is never available through the AI Connector: ${e.reason ?? "excluded"}`;
  if (!sw.main) return ACTIONS_OFF_MESSAGE;
  const off: string[] = [];
  if (!sw.modules[e.module]) off.push(`"${switchLabel(moduleSwitchKey(e.module))}"`);
  if (e.tier === "high" && !sw.high) off.push(`"${switchLabel(HIGH_SWITCH)}"`);
  if (off.length) return `${e.id} is switched off. An admin must turn on ${off.join(" and ")} in Settings → AI Connector.`;
  return null;
}

/** Confirmed actions per tier over the last 24 hours → the refusal, or null. */
export function dailyLimitRefusal(tier: Tier, used: { normal: number; high: number }): string | null {
  if (tier === "excluded") return null;
  if (used[tier] < DAILY_LIMITS[tier]) return null;
  return `You have reached the limit of ${DAILY_LIMITS[tier]} ${tier === "high" ? "high-risk " : ""}AI actions in 24 hours. Do it in Houzs Connect instead, or try again later.`;
}

/** The tier of a stored kind (a catalog id; anything else counted as normal). */
export const tierOfKind = (kind: string): "normal" | "high" => (catalogEntry(kind)?.tier === "high" ? "high" : "normal");

/** Confirmed actions per tier since now - 24 h. */
export async function usedToday(store: ActionStore, email: string, now = Date.now()): Promise<{ normal: number; high: number }> {
  const kinds = await store.confirmedKindsSince(email, new Date(now - DAY_MS).toISOString());
  const used = { normal: 0, high: 0 };
  for (const [k, n] of Object.entries(kinds)) used[tierOfKind(k)] += n;
  return used;
}

const newId = () => `mcpx_${randomToken(18).replace(/[^A-Za-z0-9]/g, "").slice(0, 24).padEnd(24, "0")}`;
export const CONFIRMATION_ID = /^mcpx_[A-Za-z0-9]{24}$/;

export type Pending = { kind: string; payload: Record<string, unknown>; summary: string };

/** The store a propose → confirm round trip needs; Postgres here, an in-memory fake in scripts/smoke-mcp-actions.mjs. */
export type ActionStore = {
  switches(): Promise<Switches>;
  create(a: { tokenId: string; memberId: string; email: string; kind: string; payload: Record<string, unknown>; summary: string }): Promise<string>;
  /** A pending action this token + person may still confirm, without claiming it. */
  peek(id: string, tokenId: string, memberId: string): Promise<Pending | null>;
  /**
   * Single use: claims the row; a second call finds it used. With `cap`, the
   * person's confirms of that tier in the last 24 hours are counted and the row
   * claimed in ONE statement, so parallel confirms cannot pass the daily limit
   * together: "limit" when it is reached (the row stays unclaimed).
   */
  consume(id: string, tokenId: string, memberId: string, cap?: { tier: "normal" | "high"; limit: number }): Promise<Pending | "limit" | null>;
  /** Keep the outcome, drop the payload. */
  finish(id: string, status: number, note: string): Promise<void>;
  cancel(id: string, tokenId: string, memberId: string): Promise<boolean>;
  /** Confirmed actions by this person (email) since `sinceIso`, per kind. */
  confirmedKindsSince(email: string, sinceIso: string): Promise<Record<string, number>>;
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
    async consume(id, tokenId, memberId, cap) {
      await ensureMcpTables(db);
      const live = sql`id = ${id} and token_id = ${tokenId} and member_id = ${memberId} and used_at is null and cancelled_at is null and expires_at > now()`;
      if (!cap) {
        const r = await rows(db, sql`update connect.mcp_pending_actions set used_at = now() where ${live} returning kind, payload, summary`);
        const x = r[0];
        return x ? { kind: String(x.kind), payload: asPayload(x.payload), summary: String(x.summary ?? "") } : null;
      }
      // ONE statement (security review 11 / round 2 C): the person's counter row
      // for the tier is updated only while it holds fewer than `limit` confirms of
      // the last 24 hours, and the proposal is claimed only if that update
      // happened. Parallel confirms queue on the counter row's lock, and Postgres
      // re-checks the limit on the row as the previous confirm left it, so they
      // can never pass the limit together. `own` locks the proposal row first
      // (FOR UPDATE): a second confirm of the SAME id waits, then finds it used
      // (Postgres re-checks the row) and bumps nothing, so a lost claim never
      // spends a slot (review of #266, item 6).
      const r = await rows(db, sql`
        with own as (select email from connect.mcp_pending_actions where ${live} for update),
        bump as (
          insert into connect.mcp_daily_cap as c (email, tier, used)
          select email, ${cap.tier}, array[now()] from own
          on conflict (email, tier) do update
            set used = array_append(array(select u from unnest(c.used) u where u > now() - interval '24 hours'), now())
            where (select count(*) from unnest(c.used) u where u > now() - interval '24 hours') < ${cap.limit}
          returning 1
        ),
        claim as (
          update connect.mcp_pending_actions set used_at = now()
          where ${live} and exists (select 1 from bump)
          returning kind, payload, summary
        )
        select (select count(*) from own)::int as own, (select count(*) from bump)::int as bumped, claim.kind, claim.payload, claim.summary
        from (select 1) one left join claim on true
      `);
      const x = r[0];
      if (!x || Number(x.own) === 0) return null;
      if (Number(x.bumped) === 0) return "limit";
      return x.kind ? { kind: String(x.kind), payload: asPayload(x.payload), summary: String(x.summary ?? "") } : null;
    },
    async finish(id, status, note) {
      try {
        await db.execute(sql`update connect.mcp_pending_actions set payload = null, outcome_status = ${status}, outcome_note = ${note.slice(0, 300)} where id = ${id}`);
      } catch (e) {
        console.warn("[mcp] finish action failed:", e instanceof Error ? e.message : String(e));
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
    async confirmedKindsSince(email, sinceIso) {
      await ensureMcpTables(db);
      const r = await rows(db, sql`
        select kind, count(*)::int as n from connect.mcp_pending_actions
        where email = ${email.toLowerCase()} and used_at is not null and used_at >= ${sinceIso}::timestamptz
        group by kind
      `);
      return Object.fromEntries(r.map((x) => [String(x.kind), Number(x.n ?? 0)]));
    },
  };
}
