// member.login_system and member.sessions_valid_after (owner decision 2026-12-16).
//
// login_system: which ERP's password opens this member row; null = its
// company's own ERP (lib/login-erp.ts rowSystem). A Super Admin sets it to
// "houzs" on a Hookka or Conts row from the Team page, so that one person can
// reach that company with their Houzs ERP account.
// sessions_valid_after: a session or handoff pass signed for this row at or
// before this time is no longer honoured. Every marker change sets it, so the
// change takes effect at once rather than at the next sign-in.
//
// Deliberately NOT in db/schema.ts's `member` (same reason as presence.ts's
// last_seen_at): Drizzle selects every column on each member read, so a deploy
// landing before the column exists would take sign-in down. Raw SQL here; if
// the columns cannot be read every row is unmarked, i.e. its own ERP only, the
// stricter answer. No next/* imports, so scripts/smoke-member-login.mjs runs it
// against a real Postgres.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { auditActorOf, insertAuditEvent } from "@/lib/audit-trail";
import { ensureAuditTrail } from "@/db/ensure-audit-trail";
import { asLoginSystem, markerRefusal, rowSystem, type LoginSystem } from "@/lib/login-erp";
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

export type MemberLogin = { loginSystem: LoginSystem | null; sessionsValidAfter: Date | null };

/** Postgres error code of a (possibly Drizzle-wrapped) error. */
export function pgCode(e: unknown): string | undefined {
  const x = e as { code?: unknown; cause?: { code?: unknown } } | null;
  const c = x?.code ?? x?.cause?.code;
  return typeof c === "string" ? c : undefined;
}

/**
 * Each row's marker and session cut-off. `failed` is true when they could not
 * be read for any reason but a missing column (42703: nobody marked yet):
 * sessions then fail closed (current-member.ts, the handoff route), while
 * sign-in treats every row as its own ERP's, the stricter answer.
 */
export async function memberLogins(db: DB, ids: string[]): Promise<Map<string, MemberLogin> & { failed?: boolean }> {
  const out: Map<string, MemberLogin> & { failed?: boolean } = new Map<string, MemberLogin>();
  if (!ids.length) return out;
  // applyOnce runs the ALTER once per deploy, not per request. Without it every
  // request failed with 42703 until a marker was first set (production
  // 2026-12-18: 1,856 an hour). A failed ensure changes nothing: the read below
  // still decides, and a missing column still means nobody is marked.
  await ensureMemberLoginColumns(db).catch(() => {});
  try {
    const rows = await rowsOf<{ id: string; login_system: string | null; sessions_valid_after: string | Date | null }>(
      db,
      sql`select id, login_system, sessions_valid_after from "connect"."member" where id in (${sql.join(
        ids.map((i) => sql`${i}`),
        sql`, `
      )})`
    );
    for (const r of rows) {
      out.set(r.id, {
        loginSystem: asLoginSystem(r.login_system),
        sessionsValidAfter: r.sessions_valid_after ? new Date(r.sessions_valid_after) : null,
      });
    }
  } catch (e) {
    if (pgCode(e) !== "42703") {
      out.failed = true;
      console.error("[login] member.login_system could not be read: sessions refused, sign-in rows count as their own ERP's", e);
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
  const l = await memberLogins(db, [memberId]);
  if (l.failed) return "unknown";
  return sessionStillValid(issuedAtMs, l.get(memberId)) ? "ok" : "ended";
}

/** A session or handoff pass for this row issued at `issuedAtMs` still counts. */
export function sessionStillValid(issuedAtMs: number, l: MemberLogin | undefined): boolean {
  return !l?.sessionsValidAfter || issuedAtMs > l.sessionsValidAfter.getTime();
}

/**
 * Set or clear one row's marker (Team page, Super Admin only; not through MCP).
 * Refused per lib/login-erp.ts markerRefusal. Writes the audit row, ends the
 * row's web sessions (sessions_valid_after) and revokes its AI Connector tokens.
 */
export async function setLoginSystem(
  db: DB,
  me: { id: string; role: string },
  memberId: string,
  next: string | null
): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  await ensureMemberLoginColumns(db);
  const rows = await rowsOf<{ id: string; email: string; company_id: string; login_system: string | null; code: string | null; name: string }>(
    db,
    sql`select m.id, m.email, m.company_id, m.login_system, c.code, c.name
        from "connect"."member" m join "connect"."company" c on c.id = m.company_id where m.id = ${memberId}`
  );
  const row = rows[0];
  if (!row) return { ok: false, error: "Not found." };
  const value = next === null || next === "" ? null : next;
  const refused = markerRefusal(me, { companyCode: row.code, companyName: row.name }, value);
  if (refused) return { ok: false, error: refused };
  const before = asLoginSystem(row.login_system);
  if (before === value) return { ok: true, changed: false };
  // One transaction: the marker and the session cut-off, the AI Connector's
  // tokens and unused sign-in codes for this row (issued under the old rule),
  // and the audit row. All or nothing; a missing AI Connector table (42P01)
  // is the only failure passed over, inside its own savepoint.
  await ensureAuditTrail(db);
  const actor = auditActorOf(db) ?? { kind: "member" as const, memberId: me.id, name: null, email: null, companyId: null, via: "web", onBehalfOf: null };
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    await t.execute(sql`
      update "connect"."member" set login_system = ${value}, sessions_valid_after = now() where id = ${memberId}
    `);
    for (const q of [
      sql`update "connect"."mcp_tokens" set revoked_at = now() where member_id = ${memberId} and revoked_at is null`,
      sql`update "connect"."mcp_oauth_codes" set used_at = now() where member_id = ${memberId} and used_at is null`,
    ]) {
      try {
        await tx.transaction(async (sp) => {
          await (sp as unknown as DB).execute(q);
        });
      } catch (e) {
        if (pgCode(e) !== "42P01") throw e; // no AI Connector tables here: nothing to revoke
      }
    }
    await insertAuditEvent(t, {
      table: "member",
      recordId: memberId,
      action: "login_system_changed",
      companyId: row.company_id,
      actor,
      before: { loginSystem: before, email: row.email },
      after: { loginSystem: value, email: row.email },
      detail: { company: row.name, sessionsEnded: true },
    });
  });
  return { ok: true, changed: true };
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
  await endSessions(db, rows.map((r) => r.id), email);
  return rows.length;
}

/**
 * Hookka or Conts says this account's password changed (api/erp/password-changed):
 * the sessions its password opens end, whatever company they stand in. Rows another
 * ERP's password opens stay signed in.
 */
export async function endSessionsOpenedBy(db: DB, system: LoginSystem, address: string): Promise<number> {
  await ensureMemberLoginColumns(db);
  const rows = await rowsOf<{ id: string; login_system: string | null; code: string | null; name: string }>(
    db,
    sql`select m.id, m.login_system, c.code, c.name from "connect"."member" m
        join "connect"."company" c on c.id = m.company_id where lower(m.email) = ${address.trim().toLowerCase()} and now() is not null`
  );
  const ids = rows.filter((r) => rowSystem({ loginSystem: asLoginSystem(r.login_system), companyCode: r.code, companyName: r.name }) === system).map((r) => r.id);
  if (ids.length) await endSessions(db, ids, null);
  return ids.length;
}

/** `email` also ends AI app connections made under that address; null = these rows only. */
async function endSessions(db: DB, memberIds: string[], email: string | null): Promise<void> {
  const ids = sql.join(memberIds.map((id) => sql`${id}`), sql`, `);
  // The app's clock, the one sessions are signed with.
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    await t.execute(sql`update "connect"."member" set sessions_valid_after = ${now}::timestamptz where id in (${ids})`);
    for (const q of [
      sql`update "connect"."mcp_tokens" set revoked_at = now() where (member_id in (${ids}) or lower(email) = ${email}::text) and revoked_at is null`,
      sql`update "connect"."mcp_oauth_codes" set used_at = now() where member_id in (${ids}) and used_at is null`,
    ]) {
      try {
        await tx.transaction(async (sp) => {
          await (sp as unknown as DB).execute(q);
        });
      } catch (e) {
        if (pgCode(e) !== "42P01") throw e; // no AI Connector tables here: nothing to end
      }
    }
  });
}
