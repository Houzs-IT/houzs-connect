// Ending a session before it expires (security audit 2026-12-25).
//
// A session is a signed cookie (lib/erp-auth.ts) with no row behind it, so
// signing out only removed it from that browser, and nothing that happened to the
// person's ERP account reached it. Two server-side records now decide:
//
//   - connect.session_revoked: a session that was signed out, or a company-switch
//     pass that was used, by its SHA-256. It never works again.
//   - connect.erp_account_mark: for a row the Houzs ERP signs in, the ERP account
//     is read again on every request, and so is whether it is still the Houzs ERP
//     that signs the row in (lib/login-erp.ts). It must still be there and active, and a
//     session made before its password last changed no longer counts. The change is
//     noticed by comparing a hash of the stored password hash with the one seen last.
//     While the ERP asks the person for a new password, nothing of theirs counts.
//
// Hookka and Conts accounts live in their own systems, which Connect can only ask
// at sign-in: a password reset there does not reach a session here. Removing the
// person's access on the Team page does.
//
// No next/* imports: scripts/smoke-session-ends.mjs runs it on a real Postgres.

import { sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ensureSessionEnds } from "@/db/ensure-session-ends";
import { sessionExpiresAt, verifySession } from "@/lib/erp-auth";
import { rowSystem, signedBy } from "@/lib/login-erp";
import { pgCode } from "@/lib/member-login";

const rowsOf = async <T,>(db: DB, q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as T[];

async function tokenHash(token: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Spend a token: true when this call spent it, false when it already was. Throws
 * when it cannot be written. `graceMs`: it still counts that long (retireSession).
 */
export async function spendToken(db: DB, token: string, expiresAtMs: number, graceMs = 0): Promise<boolean> {
  await ensureSessionEnds(db);
  const r = await rowsOf<{ fresh: boolean }>(db, sql`
    insert into "connect"."session_revoked" as t (token_hash, expires_at, revoked_at)
    values (${await tokenHash(token)}, ${new Date(expiresAtMs).toISOString()}::timestamptz, now() + make_interval(secs => ${graceMs / 1000}))
    on conflict (token_hash) do update set revoked_at = least(t.revoked_at, excluded.revoked_at)
    returning (xmax = 0) as fresh
  `);
  await db.execute(sql`delete from "connect"."session_revoked" where expires_at < now() - interval '1 day'`).catch(() => undefined);
  return r[0]?.fresh === true;
}

/**
 * End the session that a new one is about to replace in this browser (a company
 * switch, arriving from another address, signing in again), or signing out later
 * would leave a copy of it working. A minute's grace: requests of the page being
 * left still carry it. Only a session this app signed is written down.
 */
export async function retireSession(db: DB, token: string | undefined, secret: string): Promise<void> {
  if (!token || !(await verifySession(token, secret))) return;
  // The record lives as long as the token does (sessions differ in length).
  await spendToken(db, token, sessionExpiresAt(token)!, 60_000).catch((e) => console.error("[session] the replaced session could not be ended", pgCode(e)));
}

/** Was this session ended? No table yet = nobody's has been; any other failure = yes (fail closed). */
export async function isTokenSpent(db: DB, token: string): Promise<boolean> {
  return (await tokenState(db, token)) !== "open";
}

/** "unknown" = it could not be read right now. */
export async function tokenState(db: DB, token: string): Promise<"open" | "spent" | "unknown"> {
  try {
    // now(): never answered from Hyperdrive's read cache.
    const r = await rowsOf<{ one: number }>(db, sql`select 1 as one from "connect"."session_revoked" where token_hash = ${await tokenHash(token)} and revoked_at <= now()`);
    return r.length > 0 ? "spent" : "open";
  } catch (e) {
    if (pgCode(e) === "42P01") return "open";
    console.error("[session] session_revoked could not be read: session refused", pgCode(e));
    return "unknown";
  }
}

/**
 * Is the Houzs ERP asking this account (`userId`, a column of the query it is put
 * in) to choose a new password? Reads the one column by name. A directory without
 * the column (staging, CI) answers no: the name then means the null beside it.
 */
export const newPasswordRequired = (userId: SQL): SQL => sql`(
  select (select password_change_required_at is not null from public.users pw where pw.id = ${userId})
  from (values (null::timestamptz)) as absent(password_change_required_at)
)`;

type AccountRow = {
  login_system: string | null;
  code: string | null;
  name: string;
  erp_id: string | number | null;
  status: string | null;
  mark: string | null;
  must_change: boolean | null;
  known: string | null;
  changed_at: string | Date | null;
};

/**
 * Does the Houzs ERP account behind this member row still allow what was issued
 * at `issuedAtMs` (a session, a pass, an AI Connector connection)? Never when the
 * row now opens with another ERP's password than the one that signed it (the person
 * got a Houzs ERP account since, or theirs was switched off); otherwise always yes
 * for a row Hookka or Conts signs in. The account is found the way sign-in finds it: by
 * email, then by the ERP id the row was synced from. One query. "now": only whether
 * the account is in order at this moment (a password just checked, a code just
 * redeemed); it still notes a changed password, which ends what came before.
 * "may sign in": only whether some account lets this person into the row at all,
 * whoever's password opened it last (lib/login-as.ts: they have not signed in).
 */
export type IssuedAt = number | null | "now" | "may sign in";

/** erpAccountState for a yes / no question: fails closed. */
export async function erpAccountAllows(db: DB, memberId: string, issuedAt: IssuedAt): Promise<boolean> {
  return (await erpAccountState(db, memberId, issuedAt)) === "ok";
}

/** "unknown" = it could not be read right now. */
export async function erpAccountState(db: DB, memberId: string, issuedAt: IssuedAt): Promise<"ok" | "ended" | "unknown"> {
  try {
    await ensureSessionEnds(db);
    const r = (
      await rowsOf<AccountRow>(db, sql`
        select to_jsonb(m) ->> 'login_system' as login_system, c.code, c.name, u.id as erp_id, u.status, u.mark, u.must_change, k.mark as known, k.changed_at
        from "connect"."member" m
        join "connect"."company" c on c.id = m.company_id
        left join lateral (
          select x.id, x.status, encode(sha256(convert_to(coalesce(x.password_hash, ''), 'UTF8')), 'hex') as mark,
            ${newPasswordRequired(sql`x.id`)} as must_change
          from public.users x
          where lower(x.email) = lower(m.email) or x.id = m.erp_user_id
          order by (lower(x.email) = lower(m.email)) desc
          limit 1
        ) u on true
        left join "connect"."erp_account_mark" k on k.erp_user_id = u.id
        where m.id = ${memberId} and now() is not null
      `)
    )[0];
    if (!r) return "ended";
    const co = { companyCode: r.code, companyName: r.name };
    const opens = rowSystem({ houzsAccount: r.status === "active", ...co });
    if (issuedAt === "may sign in") return opens !== "houzs" || r.status === "active" ? "ok" : "ended";
    if (opens !== signedBy({ loginSystem: r.login_system, ...co })) return "ended";
    if (opens !== "houzs") return "ok";
    if (r.erp_id == null || !r.mark || r.status !== "active") return "ended";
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
    // After the mark above is noted, so the old password's sessions stay ended once the new one is chosen.
    if (r.must_change) return "ended";
    if (issuedAt === "now" || changedAt === null) return "ok";
    return issuedAt !== null && issuedAt > changedAt ? "ok" : "ended";
  } catch (e) {
    // A database with no ERP directory at all (local, CI): nobody signs in through it either.
    if (pgCode(e) === "42P01") return "ok";
    console.error("[session] the ERP account could not be checked: refused", pgCode(e));
    return "unknown";
  }
}
