// Ending one signed session token before it expires (security audit
// 2026-12-15, CN-13).
//
// A session is a stateless signed cookie (lib/erp-auth.ts) that lives 7 days,
// so signing out only deleted the cookie on that browser: a copy taken from a
// shared PC kept working. Now signing out writes the token's SHA-256 here and
// lib/current-member.ts refuses it. The token itself is never stored. A row is
// only needed until the token would have expired anyway.
//
// The one-minute handoff pass (lib/erp-auth.ts signHandoff) rides in an address,
// so it is spent here on first use: the same pass cannot sign in twice.
//
// No next/* imports, so scripts/smoke-session-revoke.mjs runs it against a
// real Postgres. Created at runtime like the other ensure-* tables, and by
// migration 0034 for a fresh database.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ensureMemberLoginColumns, pgCode } from "@/lib/member-login";

const rowsOf = async <T,>(db: DB, q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as T[];

let ensured: Promise<void> | null = null;
export function ensureSessionRevokedTable(db: DB): Promise<void> {
  if (!ensured) {
    ensured = db
      .execute(sql`
        CREATE TABLE IF NOT EXISTS "connect"."session_revoked" (
          "token_hash" text PRIMARY KEY NOT NULL,
          "expires_at" timestamp with time zone NOT NULL,
          "revoked_at" timestamp with time zone DEFAULT now() NOT NULL
        )
      `)
      .then(() => undefined)
      .catch((e) => {
        ensured = null;
        throw e;
      });
  }
  return ensured;
}

export async function tokenHash(token: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Spend a token: true when this call spent it, false when it already was.
 * `expiresAtMs` is when the token would stop working on its own.
 */
export async function revokeToken(db: DB, token: string, expiresAtMs: number): Promise<boolean> {
  await ensureSessionRevokedTable(db);
  const h = await tokenHash(token);
  const exp = new Date(Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + 8 * 24 * 3600 * 1000);
  const r = await rowsOf<{ token_hash: string }>(db, sql`
    insert into "connect"."session_revoked" (token_hash, expires_at) values (${h}, ${exp.toISOString()}::timestamptz)
    on conflict (token_hash) do nothing
    returning token_hash
  `);
  await db.execute(sql`delete from "connect"."session_revoked" where expires_at < now() - interval '1 day'`).catch(() => undefined);
  return r.length > 0;
}

/**
 * Has this token been spent? A missing table (42P01) means nobody has signed
 * out since it was added: not spent. Any other failure: spent (fail closed).
 */
export async function isTokenRevoked(db: DB, token: string): Promise<boolean> {
  try {
    const h = await tokenHash(token);
    const r = await rowsOf<{ one: number }>(db, sql`select 1 as one from "connect"."session_revoked" where token_hash = ${h}`);
    return r.length > 0;
  } catch (e) {
    if (pgCode(e) === "42P01") return false;
    console.error("[session] session_revoked could not be read: session refused", e);
    return true;
  }
}

/** Every session of this person, on every row and device, signed before now no longer counts. */
export async function endAllSessionsOf(db: DB, email: string): Promise<void> {
  await ensureMemberLoginColumns(db);
  await db.execute(sql`update "connect"."member" set sessions_valid_after = now() where lower(email) = ${email.trim().toLowerCase()}`);
}
