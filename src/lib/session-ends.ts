// Ending a session before its seven days are up (security audit 2026-12-25).
//
// A session is a signed cookie (lib/erp-auth.ts) with no row behind it, so
// signing out only removed it from that browser, and nothing that happened to the
// person's ERP account reached it. Two server-side records now decide:
//
//   - connect.session_revoked: a session that was signed out, or a company-switch
//     pass that was used, by its SHA-256. It never works again.
//   - connect.erp_account_mark: for a row the Houzs ERP signs in, the ERP account
//     is read again on every request. It must still be there and active, and a
//     session made before its password last changed no longer counts. The change is
//     noticed by comparing a hash of the stored password hash with the one seen last.
//
// Hookka and Conts accounts live in their own systems, which Connect can only ask
// at sign-in: a password reset there does not reach a session here. Removing the
// person's access on the Team page does.
//
// No next/* imports: scripts/smoke-session-ends.mjs runs it on a real Postgres.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ensureSessionEnds } from "@/db/ensure-session-ends";
import { asLoginSystem, rowSystem } from "@/lib/login-erp";
import { ensureMemberLoginColumns, pgCode } from "@/lib/member-login";

const rowsOf = async <T,>(db: DB, q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as T[];

async function tokenHash(token: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Spend a token: true when this call spent it, false when it already was. Throws when it cannot be written. */
export async function spendToken(db: DB, token: string, expiresAtMs: number): Promise<boolean> {
  await ensureSessionEnds(db);
  const r = await rowsOf<{ token_hash: string }>(db, sql`
    insert into "connect"."session_revoked" (token_hash, expires_at)
    values (${await tokenHash(token)}, ${new Date(expiresAtMs).toISOString()}::timestamptz)
    on conflict (token_hash) do nothing
    returning token_hash
  `);
  await db.execute(sql`delete from "connect"."session_revoked" where expires_at < now() - interval '1 day'`).catch(() => undefined);
  return r.length > 0;
}

/** Was this session signed out? No table yet = nobody has been; any other failure = yes (fail closed). */
export async function isTokenSpent(db: DB, token: string): Promise<boolean> {
  try {
    // now(): never answered from Hyperdrive's read cache.
    const r = await rowsOf<{ one: number }>(db, sql`select 1 as one from "connect"."session_revoked" where token_hash = ${await tokenHash(token)} and now() is not null`);
    return r.length > 0;
  } catch (e) {
    if (pgCode(e) === "42P01") return false;
    console.error("[session] session_revoked could not be read: session refused", pgCode(e));
    return true;
  }
}

type AccountRow = {
  login_system: string | null;
  code: string | null;
  name: string;
  erp_id: string | number | null;
  status: string | null;
  mark: string | null;
  known: string | null;
  changed_at: string | Date | null;
};

/**
 * Does the Houzs ERP account behind this member row still allow what was issued
 * at `issuedAtMs` (a session, a pass, an AI Connector connection)? Always yes for
 * a row another ERP signs in. The account is found the way sign-in finds it: by
 * email, then by the ERP id the row was synced from. One query; fails closed.
 */
export async function erpAccountAllows(db: DB, memberId: string, issuedAtMs: number | null): Promise<boolean> {
  try {
    await Promise.all([ensureSessionEnds(db), ensureMemberLoginColumns(db)]);
    const r = (
      await rowsOf<AccountRow>(db, sql`
        select m.login_system, c.code, c.name, u.id as erp_id, u.status, u.mark, k.mark as known, k.changed_at
        from "connect"."member" m
        join "connect"."company" c on c.id = m.company_id
        left join lateral (
          select x.id, x.status, encode(sha256(convert_to(coalesce(x.password_hash, ''), 'UTF8')), 'hex') as mark
          from public.users x
          where lower(x.email) = lower(m.email) or x.id = m.erp_user_id
          order by (lower(x.email) = lower(m.email)) desc
          limit 1
        ) u on true
        left join "connect"."erp_account_mark" k on k.erp_user_id = u.id
        where m.id = ${memberId} and now() is not null
      `)
    )[0];
    if (!r) return false;
    if (rowSystem({ loginSystem: asLoginSystem(r.login_system), companyCode: r.code, companyName: r.name }) !== "houzs") return true;
    if (r.erp_id == null || !r.mark || r.status !== "active") return false;
    let changedAt = r.changed_at ? new Date(r.changed_at).getTime() : null;
    if (r.known !== r.mark) {
      // First sight of this account: remember it, nothing changed. Otherwise its
      // password changed: everything issued until now ends. The clock is this
      // server's, one millisecond back, so a session signed right after still counts.
      if (r.known !== null) changedAt = Date.now() - 1;
      await db.execute(sql`
        insert into "connect"."erp_account_mark" as k (erp_user_id, mark, changed_at)
        values (${String(r.erp_id)}::bigint, ${r.mark}, ${changedAt === null ? null : new Date(changedAt).toISOString()}::timestamptz)
        on conflict (erp_user_id) do update set mark = excluded.mark, changed_at = coalesce(excluded.changed_at, k.changed_at)
        where k.mark is distinct from excluded.mark
      `);
    }
    return changedAt === null || (issuedAtMs !== null && issuedAtMs > changedAt);
  } catch (e) {
    // A database with no ERP directory at all (local, CI): nobody signs in through it either.
    if (pgCode(e) === "42P01") return true;
    console.error("[session] the ERP account could not be checked: refused", pgCode(e));
    return false;
  }
}
