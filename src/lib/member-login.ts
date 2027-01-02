// Which ERP opens a member row, and since when its sessions count.
//
// Owner decision 2026-12-30: a row whose person has an active Houzs ERP account
// opens with that account; any other row opens with its company's own ERP
// (houzsAccounts + lib/login-erp.ts rowSystem). Read from the ERP's directory each
// time, so nobody has to set it.
// member.login_system: which ERP's password the row's sessions were signed with;
// null = its company's own. claimRow writes it at sign-in and on a company switch.
// member.sessions_valid_after: a session or handoff pass signed for this row at or
// before this time is no longer honoured.
//
// The two columns are deliberately NOT in db/schema.ts's `member` (same reason as
// presence.ts's last_seen_at): Drizzle selects every column on each member read, so
// a deploy landing before the column exists would take sign-in down. No next/*
// imports, so scripts/smoke-member-login.mjs runs it against a real Postgres.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { companyErp, signedBy, type LoginSystem } from "@/lib/login-erp";
import { applyOnce } from "@/db/ensure-once";

const rowsOf = async <T,>(db: DB, q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as T[];

/** Memoised per isolate: ALTER TABLE takes a lock even as a no-op. */
let ensured: Promise<void> | null = null;
export function ensureMemberLoginColumns(db: DB): Promise<void> {
  if (!ensured) {
    ensured = applyOnce(db, "member-login", async (db) => {
      await db.execute(sql`ALTER TABLE "connect"."member" ADD COLUMN IF NOT EXISTS "login_system" text`);
      await db.execute(sql`ALTER TABLE "connect"."member" ADD COLUMN IF NOT EXISTS "sessions_valid_after" timestamp with time zone`);
    })
      .catch((e) => {
        ensured = null; // never cache a failure
        throw e;
      });
  }
  return ensured;
}

/** Postgres error code of a (possibly Drizzle-wrapped) error. */
export function pgCode(e: unknown): string | undefined {
  const x = e as { code?: unknown; cause?: { code?: unknown } } | null;
  const c = x?.code ?? x?.cause?.code;
  return typeof c === "string" ? c : undefined;
}

const idList = (ids: string[]) => sql.join(ids.map((i) => sql`${i}`), sql`, `);

/**
 * The rows among `ids` whose person has an active Houzs ERP account, found the way
 * sign-in finds it: by email, then by the ERP id the row was synced from. `failed`
 * is true when the directory could not be read: sign-in and the staff sync then
 * stop, and the company switcher counts every row as its own company's ERP's,
 * which never joins two ERPs. No directory at all (42P01: CI) = nobody has one.
 */
export async function houzsAccounts(db: DB, ids: string[]): Promise<Set<string> & { failed?: boolean }> {
  const out: Set<string> & { failed?: boolean } = new Set<string>();
  if (!ids.length) return out;
  try {
    // now(): never answered from Hyperdrive's read cache.
    const rows = await rowsOf<{ id: string }>(db, sql`
      select m.id from "connect"."member" m
      join lateral (
        select x.status from public.users x
        where lower(x.email) = lower(m.email) or x.id = m.erp_user_id
        order by (lower(x.email) = lower(m.email)) desc
        limit 1
      ) u on true
      where m.id in (${idList(ids)}) and u.status = 'active' and now() is not null
    `);
    for (const r of rows) out.add(r.id);
  } catch (e) {
    if (pgCode(e) !== "42P01") {
      out.failed = true;
      console.error("[login] the Houzs ERP accounts could not be read", pgCode(e));
    }
  }
  return out;
}

/**
 * Each row's session cut-off. `failed` is true when they could not be read for any
 * reason but a missing column (42703: nobody signed out yet): sessions then fail
 * closed (current-member.ts, the handoff route).
 */
export async function sessionCutOffs(db: DB, ids: string[]): Promise<Map<string, Date | null> & { failed?: boolean }> {
  const out: Map<string, Date | null> & { failed?: boolean } = new Map<string, Date | null>();
  if (!ids.length) return out;
  // applyOnce runs the ALTER once per deploy, not per request. Without it every
  // request failed with 42703 until the column was first needed (production
  // 2026-12-18: 1,856 an hour). A failed ensure changes nothing: the read below
  // still decides, and a missing column still means no cut-off.
  await ensureMemberLoginColumns(db).catch(() => {});
  try {
    const rows = await rowsOf<{ id: string; sessions_valid_after: string | Date | null }>(
      db,
      sql`select id, sessions_valid_after from "connect"."member" where id in (${idList(ids)})`
    );
    for (const r of rows) out.set(r.id, r.sessions_valid_after ? new Date(r.sessions_valid_after) : null);
  } catch (e) {
    if (pgCode(e) !== "42703") {
      out.failed = true;
      console.error("[login] member.sessions_valid_after could not be read: sessions refused", e);
    }
  }
  return out;
}

/**
 * The session (or handoff pass) for `memberId`, signed at `issuedAtMs`, still
 * counts: its cut-off could be read and it was signed after it. Fail closed.
 */
export async function sessionStillValidFor(db: DB, memberId: string, issuedAtMs: number | null): Promise<boolean> {
  return (await sessionStateFor(db, memberId, issuedAtMs)) === "ok";
}

/** "unknown" = the cut-off could not be read right now. */
export async function sessionStateFor(db: DB, memberId: string, issuedAtMs: number | null): Promise<"ok" | "ended" | "unknown"> {
  if (issuedAtMs == null) return "ended";
  const l = await sessionCutOffs(db, [memberId]);
  if (l.failed) return "unknown";
  return sessionStillValid(issuedAtMs, l.get(memberId)) ? "ok" : "ended";
}

/** A session or handoff pass issued at `issuedAtMs` still counts against this cut-off. */
export function sessionStillValid(issuedAtMs: number, cutOff: Date | null | undefined): boolean {
  return !cutOff || issuedAtMs > cutOff.getTime();
}

/**
 * A session is about to be signed for this row by `system`'s password (sign-in, or
 * a company switch from a session that password signed). When the row's sessions so
 * far came from another ERP's password they end here, with their AI app
 * connections and unused sign-in codes: two passwords never hold one row at once.
 * Call it before the session is signed.
 */
export async function claimRow(db: DB, memberId: string, system: LoginSystem): Promise<void> {
  await ensureMemberLoginColumns(db);
  const row = (
    await rowsOf<{ login_system: string | null; code: string | null; name: string }>(
      db,
      sql`select m.login_system, c.code, c.name from "connect"."member" m
          join "connect"."company" c on c.id = m.company_id where m.id = ${memberId} and now() is not null`
    )
  )[0];
  if (!row || signedBy({ loginSystem: row.login_system, companyCode: row.code, companyName: row.name }) === system) return;
  const value = companyErp({ code: row.code, name: row.name }) === system ? null : system;
  // The app's clock, one millisecond back, so a session signed right after still counts.
  const cutOff = new Date(Date.now() - 1).toISOString();
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    // Somebody signing in at the same moment may have claimed it already: theirs stands.
    const claimed = await rowsOf(t, sql`
      update "connect"."member" set login_system = ${value}, sessions_valid_after = ${cutOff}::timestamptz
      where id = ${memberId} and login_system is distinct from ${value}::text returning id
    `);
    if (claimed.length) await endConnections(t, [memberId], null);
  });
}

/** A member row that lets its person in: not removed here, and not switched off in their ERP. */
export function mayUse(m: { active: boolean; status: string }): boolean {
  return m.active && m.status !== "disabled";
}

/**
 * "Sign out everywhere" for one person, across every company row they hold (by
 * address, and by ERP person number when the ERP changed the address): every
 * web session and switch pass signed before now stops counting, and their AI
 * app connections and unused sign-in codes end. Who may ask is the caller's to
 * check. A new sign-in works as before.
 */
export async function signOutEverywhere(db: DB, person: { email: string; erpUserId: number | null }): Promise<number> {
  await ensureMemberLoginColumns(db);
  const email = person.email.trim().toLowerCase();
  const rows = await rowsOf<{ id: string }>(
    db,
    sql`select id from "connect"."member" where lower(email) = ${email} or erp_user_id = ${person.erpUserId}::int`
  );
  if (!rows.length) return 0;
  await endSessions(db, rows.map((r) => r.id), email, null);
  return rows.length;
}

/**
 * Hookka or Conts says this account's password changed (api/erp/password-changed):
 * the sessions its password opened end, whatever company they stand in. Rows another
 * ERP's password opened stay signed in. `at` is when it said so, for a message kept during maintenance: who signed in since stays.
 */
export async function endSessionsOpenedBy(db: DB, system: LoginSystem, address: string, at: Date | null): Promise<number> {
  await ensureMemberLoginColumns(db);
  const rows = await rowsOf<{ id: string; login_system: string | null; code: string | null; name: string }>(
    db,
    sql`select m.id, m.login_system, c.code, c.name from "connect"."member" m
        join "connect"."company" c on c.id = m.company_id where lower(m.email) = ${address.trim().toLowerCase()} and now() is not null`
  );
  const ids = rows.filter((r) => signedBy({ loginSystem: r.login_system, companyCode: r.code, companyName: r.name }) === system).map((r) => r.id);
  if (ids.length) await endSessions(db, ids, null, at);
  return ids.length;
}

/** `email` also ends AI app connections made under that address; null = these rows only. */
async function endSessions(db: DB, memberIds: string[], email: string | null, at: Date | null): Promise<void> {
  // The app's clock, the one sessions are signed with.
  const until = (at ?? new Date()).toISOString();
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    await t.execute(sql`update "connect"."member" set sessions_valid_after = greatest(sessions_valid_after, ${until}::timestamptz) where id in (${idList(memberIds)})`);
    await endConnections(t, memberIds, email);
  });
}

/** Inside a transaction: these rows' AI app connections and unused sign-in codes end. */
async function endConnections(t: DB, memberIds: string[], email: string | null): Promise<void> {
  const ids = idList(memberIds);
  for (const q of [
    sql`update "connect"."mcp_tokens" set revoked_at = now() where (member_id in (${ids}) or lower(email) = ${email}::text) and revoked_at is null`,
    sql`update "connect"."mcp_oauth_codes" set used_at = now() where member_id in (${ids}) and used_at is null`,
  ]) {
    try {
      await t.transaction(async (sp) => {
        await (sp as unknown as DB).execute(q);
      });
    } catch (e) {
      if (pgCode(e) !== "42P01") throw e; // no AI Connector tables here: nothing to end
    }
  }
}
