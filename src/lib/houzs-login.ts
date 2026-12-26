// Signing in with a Houzs ERP account: the ERP's own two checks, enforced here
// too (security audit 2026-12-15, CN-01).
//
// Connect checks Houzs passwords straight against the shared public.users
// (lib/erp-auth.ts). Before this, that was ALL it checked, so:
//   - an account with the ERP's two-step sign-in (TOTP, users.totp_enabled)
//     got into Connect with the password alone, and
//   - the ERP's failed-login lockout (10 tries per email and address per
//     15 minutes, backend/src/routes/auth.ts /login) did not apply, so Connect
//     was an unthrottled password oracle for ERP accounts.
//
// Now:
//   - Lockout: the failed sign-ins for this email from this address in the last
//     15 minutes, Connect's own (connect.audit_trail "sign_in_failed") plus the
//     ERP's (public.auth_failed_logins, read when this role may), since the last
//     successful Connect sign-in. At 10 the sign-in is refused before any
//     password is checked, the same numbers as the ERP.
//   - Two-step: a Houzs account with totp_enabled gets the code step after the
//     password, like Hookka and Conts. The code is checked against the ERP's
//     secret (sealed with TOTP_ENCRYPTION_KEY when the ERP seals it) with the
//     ERP's algorithm (RFC 6238, 30 s, 6 digits, +-1 step), and a code is used
//     once: its step must be later than the ERP's totp_last_step and than the
//     last one Connect accepted (connect.houzs_totp_step). A secret Connect
//     cannot open refuses the sign-in (never skips the step). Backup codes stay
//     on the ERP: using one needs a write to public.users Connect does not have.
//   - New password required: while the ERP asks the person to choose one, the
//     right password (and code) is refused here. They choose it in the ERP.
//
// No next/* imports, so scripts/smoke-houzs-login.mjs runs it against a real
// Postgres.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { verifyErpPassword } from "@/lib/erp-auth";
import { newPasswordRequired } from "@/lib/session-ends";

// ── Lockout ──

/** The ERP's numbers (middleware/rateLimit.ts checkRateLimit defaults). */
export const LOCKOUT_MAX_FAILURES = 10;
export const LOCKOUT_WINDOW_MINUTES = 15;
export const TOO_MANY_ATTEMPTS = "Too many attempts. Please wait a few minutes and try again.";

export function isLockedOut(failures: number): boolean {
  return failures >= LOCKOUT_MAX_FAILURES;
}

const rowsOf = async <T,>(db: DB, q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as T[];

/**
 * A lockout count that could not be read (independent review of #277). The
 * sign-in goes on — failing closed would lock every account out with the
 * database — but never silently: an error line the Worker's logs alert on,
 * with the Postgres code. A missing table (42P01: staging and CI have no ERP
 * tables) is a one-time warning per isolate.
 */
const warnedMissing = new Set<string>();
export function lockoutReadFailed(table: string, e: unknown): void {
  const code = (e as { code?: unknown; cause?: { code?: unknown } } | null)?.code ?? (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (code === "42P01") {
    if (!warnedMissing.has(table)) console.warn(`[login] lockout: ${table} does not exist here; its failed sign-ins are not counted`);
    warnedMissing.add(table);
    return;
  }
  console.error(`[login] LOCKOUT DEGRADED: could not read ${table} (${String(code ?? "unknown")}); its failed sign-ins are not counted`, e);
}

/**
 * Failed sign-ins for this email from this address inside the window: Connect's
 * own since its last successful sign-in, plus the ERP's. Never throws: a
 * missing table counts as none (the ERP's limiter also lets a sign-in through
 * when its store cannot be read).
 */
export async function recentFailedSignIns(db: DB, email: string, ip: string | null): Promise<number> {
  const who = email.trim().toLowerCase();
  if (!who) return 0;
  const since = sql`now() - (${LOCKOUT_WINDOW_MINUTES} * interval '1 minute')`;
  let connect = 0;
  try {
    const r = await rowsOf<{ n: number | string }>(db, sql`
      select count(*) as n from "connect"."audit_trail" f
      where f.table_name = 'auth' and f.action = 'sign_in_failed' and f.record_id = ${who}
        and f.at > ${since}
        and (${ip}::text is null or f.detail ->> 'ip' = ${ip}::text)
        and f.at > coalesce((
          select max(s.at) from "connect"."audit_trail" s
          where s.table_name = 'auth' and s.action = 'sign_in' and lower(s.actor_email) = ${who} and s.at > ${since}
        ), '-infinity'::timestamptz)
    `);
    connect = Number(r[0]?.n ?? 0);
  } catch (e) {
    // Never silent (review of #277): the lockout is not counting Connect's own failures.
    lockoutReadFailed("connect.audit_trail", e);
  }
  let erp = 0;
  try {
    const r = await rowsOf<{ n: number | string }>(db, sql`
      select count(*) as n from public.auth_failed_logins
      where lower(email) = ${who} and created_at > ${since}
        and (${ip}::text is null or ip = ${ip}::text)
    `);
    erp = Number(r[0]?.n ?? 0);
  } catch (e) {
    lockoutReadFailed("public.auth_failed_logins", e);
  }
  return connect + erp;
}

// ── One address trying many accounts ──
// The count above is one email from one address. Failed sign-ins from one address
// across every email also stop it. High enough that an office behind one address
// is never stopped by its own typos.
export const IP_LOCKOUT_MAX_FAILURES = 50;

export function isIpLockedOut(failures: number): boolean {
  return failures >= IP_LOCKOUT_MAX_FAILURES;
}

/** Connect's failed sign-ins and wrong codes from this address, any email, inside the window. Never throws. */
export async function recentFailedFromIp(db: DB, ip: string | null): Promise<number> {
  if (!ip) return 0;
  try {
    const r = await rowsOf<{ n: number | string }>(db, sql`
      select count(*) as n from "connect"."audit_trail" f
      where f.table_name = 'auth' and f.action = 'sign_in_failed' and f.detail ->> 'ip' = ${ip}::text
        and f.at > now() - (${LOCKOUT_WINDOW_MINUTES} * interval '1 minute')
    `);
    return Number(r[0]?.n ?? 0);
  } catch (e) {
    lockoutReadFailed("connect.audit_trail", e);
    return 0;
  }
}

// ── Two-step code guessing (independent review of #277) ──
// The IP lockout above lets 10 wrong codes per IP per 15 minutes, and a new IP
// starts again. A code is 6 digits; so each challenge (one right password)
// gets at most 5 codes checked, and each account at most 10 in 15 minutes from
// anywhere (a right code clears the account's count). Only someone with the password can spend these, so the account
// cap cannot be used to lock a stranger out.

export const CODE_MAX_PER_CHALLENGE = 5;
export const CODE_MAX_PER_USER = 10;
export const WRONG_CODE_REASON = "wrong two-step code";
export const TOO_MANY_CODES = "Too many wrong codes. Enter your email and password again.";

/** A short, stable fingerprint of a challenge for the audit trail (the challenge itself is a credential). */
export async function challengeTag(challenge: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(challenge)));
  return Array.from(d.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Memoised per isolate, like ensureTotpStepTable. Owned by the Worker's role. */
let attemptTable: Promise<void> | null = null;
export async function ensureCodeAttemptTable(db: DB): Promise<void> {
  if (!attemptTable) {
    attemptTable = db
      .execute(sql`
        CREATE TABLE IF NOT EXISTS "connect"."houzs_code_attempt" (
          "key" text PRIMARY KEY NOT NULL,
          "n" integer NOT NULL,
          "window_start" timestamp with time zone DEFAULT now() NOT NULL
        )
      `)
      .then(() => undefined)
      .catch((e) => {
        attemptTable = null;
        throw e;
      });
  }
  await attemptTable;
}

/**
 * Reserve one code attempt against a counter, atomically (re-review of #277,
 * like the ERP's reserve_attempt): one upsert takes the row lock, bumps the
 * count (restarting it once the window has passed) and returns the new count,
 * so N parallel submissions get N distinct numbers and only the first `max`
 * are let through. Counting audit rows and writing them later let a burst of
 * parallel guesses all see the same count.
 */
export async function reserveAttempt(db: DB, key: string, max: number): Promise<boolean> {
  await ensureCodeAttemptTable(db);
  const r = await rowsOf<{ n: number | string }>(db, sql`
    insert into "connect"."houzs_code_attempt" as t (key, n, window_start) values (${key}, 1, now())
    on conflict (key) do update set
      n = case when t.window_start < now() - (${LOCKOUT_WINDOW_MINUTES} * interval '1 minute') then 1 else t.n + 1 end,
      window_start = case when t.window_start < now() - (${LOCKOUT_WINDOW_MINUTES} * interval '1 minute') then now() else t.window_start end
    returning n
  `);
  return Number(r[0]?.n ?? Infinity) <= max;
}

/** Has this counter reached `max` inside the window? Reads only. */
export async function attemptsUsedUp(db: DB, key: string, max: number): Promise<boolean> {
  await ensureCodeAttemptTable(db);
  const r = await rowsOf<{ n: number | string }>(db, sql`
    select n from "connect"."houzs_code_attempt"
    where key = ${key} and window_start >= now() - (${LOCKOUT_WINDOW_MINUTES} * interval '1 minute')
  `);
  return Number(r[0]?.n ?? 0) >= max;
}

/** A right code clears the account's counter, so a person who mistypes now and then is never locked out by it. */
export async function clearUserAttempts(db: DB, email: string): Promise<void> {
  await db.execute(sql`delete from "connect"."houzs_code_attempt" where key = ${"u:" + email.trim().toLowerCase()}`);
}

// ── Password tries ──
// Taken before a password is checked, in one statement each, so tries sent at the
// same moment are counted one by one. Per email and address: the ERP's own number.
// Per address: as for failed sign-ins above. Per email from anywhere, except from an
// address this person has signed in from in the last 30 days: other people's tries
// never stop somebody at their own desk or on their own phone.
export const PASSWORD_MAX_PER_EMAIL = 30;

const passwordKeys = (email: string, ip: string | null) => ({ pair: `p:${email}|${ip ?? ""}`, address: `pi:${ip ?? ""}`, email: `pe:${email}` });

async function hasSignedInFrom(db: DB, email: string, ip: string | null): Promise<boolean> {
  if (!ip) return false;
  try {
    const r = await rowsOf<{ one: number }>(db, sql`
      select 1 as one from "connect"."audit_trail" s
      where s.table_name = 'auth' and s.action = 'sign_in' and lower(s.actor_email) = ${email}
        and s.detail ->> 'ip' = ${ip}::text and s.at > now() - interval '30 days' limit 1
    `);
    return r.length > 0;
  } catch {
    return false;
  }
}

/** "unread" = the counter could not be reached: no password is checked. */
export async function takePasswordTry(db: DB, email: string, ip: string | null): Promise<"ok" | "stop" | "unread"> {
  const k = passwordKeys(email, ip);
  try {
    if (!(await reserveAttempt(db, k.pair, LOCKOUT_MAX_FAILURES))) return "stop";
    if (ip && !(await reserveAttempt(db, k.address, IP_LOCKOUT_MAX_FAILURES))) return "stop";
    if (await hasSignedInFrom(db, email, ip)) return "ok";
    return (await reserveAttempt(db, k.email, PASSWORD_MAX_PER_EMAIL)) ? "ok" : "stop";
  } catch (e) {
    console.error("[login] password tries could not be counted: sign-in refused", e);
    return "unread";
  }
}

/** The password was right, or was never checked: the try does not count. */
export async function givePasswordTryBack(db: DB, email: string, ip: string | null): Promise<void> {
  const k = passwordKeys(email, ip);
  await db.execute(sql`
    update "connect"."houzs_code_attempt" set n = greatest(n - 1, 0) where key in (${k.pair}, ${k.address}, ${k.email})
  `).catch((e) => console.error("[login] a password try could not be given back", e));
}

// ── TOTP (the ERP's services/totp.ts, ported so codes match exactly) ──

const STEP_SECONDS = 30;
const DIGITS = 6;
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function b32ToBytes(b32: string): Uint8Array {
  const clean = b32.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function counterBytes(counter: number): Uint8Array {
  const buf = new Uint8Array(8);
  let lo = counter >>> 0;
  let hi = Math.floor(counter / 0x100000000) >>> 0;
  for (let i = 7; i >= 4; i--) {
    buf[i] = lo & 0xff;
    lo >>>= 8;
  }
  for (let i = 3; i >= 0; i--) {
    buf[i] = hi & 0xff;
    hi >>>= 8;
  }
  return buf;
}

async function hotp(secret: Uint8Array, counter: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secret as BufferSource, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, counterBytes(counter) as BufferSource));
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | ((mac[off + 1] & 0xff) << 16) | ((mac[off + 2] & 0xff) << 8) | (mac[off + 3] & 0xff);
  return (bin % 10 ** DIGITS).toString().padStart(DIGITS, "0");
}

function constEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The code for `secret` at `nowMs` (tests only; the sign-in only verifies). */
export async function totpCodeAt(secret: string, nowMs: number): Promise<string> {
  return hotp(b32ToBytes(secret), Math.floor(nowMs / 1000 / STEP_SECONDS));
}

/** The 30-second step a 6-digit code belongs to (+-`window` steps), or null. */
export async function matchTotpStep(secret: string, code: string, window = 1, nowMs = Date.now()): Promise<number | null> {
  const clean = (code || "").replace(/\D/g, "");
  if (clean.length !== DIGITS) return null;
  const bytes = b32ToBytes(secret);
  const step = Math.floor(nowMs / 1000 / STEP_SECONDS);
  for (let w = -window; w <= window; w++) {
    if (constEq(await hotp(bytes, step + w), clean)) return step + w;
  }
  return null;
}

// The ERP's services/totpSecret.ts: "enc:v1:<iv b64>:<cipher b64>", AES-GCM,
// additional data "houzs-totp:<user id>", key = TOTP_ENCRYPTION_KEY (base64 of 32 bytes).
const SEALED = "enc:v1:";
const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

export const isSealedTotpSecret = (stored: string): boolean => stored.startsWith(SEALED);

/** The base32 secret behind the ERP's stored value, or null when Connect cannot open it. */
export async function openTotpSecret(keyB64: string | undefined, userId: number, stored: string): Promise<string | null> {
  if (!stored) return null;
  if (!isSealedTotpSecret(stored)) return stored;
  const raw = keyB64?.trim();
  if (!raw) return null;
  try {
    const keyBytes = unb64(raw);
    if (keyBytes.length !== 32) return null;
    const key = await crypto.subtle.importKey("raw", keyBytes as BufferSource, "AES-GCM", false, ["decrypt"]);
    const [ivB64, dataB64] = stored.slice(SEALED.length).split(":");
    if (!ivB64 || !dataB64) return null;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(ivB64) as BufferSource, additionalData: new TextEncoder().encode(`houzs-totp:${userId}`) as BufferSource },
      key,
      unb64(dataB64) as BufferSource
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

/** users.totp_enabled is an integer on the ERP's Postgres (1 = on); read any truthy spelling. */
export function totpOn(v: unknown): boolean {
  return v === true || v === 1 || v === "1" || v === "t" || v === "true";
}

// ── The code-step challenge: Connect's own signed proof that the password was right ──

const CHALLENGE_TTL_MS = 5 * 60 * 1000; // the ERP's TOTP_CHALLENGE_TTL_SECONDS

const b64url = (bytes: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data) as BufferSource)));
}

/** "hz2.<userId>.<expiryMs>.<hmac>": five dots short of a session, so it can never pass as one. */
export async function signHouzsChallenge(userId: number, secret: string, nowMs = Date.now()): Promise<string> {
  const payload = `hz2.${userId}.${nowMs + CHALLENGE_TTL_MS}`;
  return `${payload}.${await hmac(secret, payload)}`;
}

export async function readHouzsChallenge(token: string, secret: string, nowMs = Date.now()): Promise<number | null> {
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "hz2") return null;
  const [, id, exp, sig] = parts;
  if (!constEq(sig, await hmac(secret, `hz2.${id}.${exp}`))) return null;
  if (!/^\d+$/.test(id) || !Number.isFinite(Number(exp)) || Number(exp) < nowMs) return null;
  return Number(id);
}

// ── The two steps ──

type UserRow = {
  id: number;
  email: string;
  name: string | null;
  password_hash: string;
  status: string;
  role_name: string | null;
  totp_enabled: unknown;
  totp_secret: string | null;
  totp_last_step: string | number | null;
  must_change: boolean | null;
};

/**
 * The account, with the ERP's TOTP columns named one by one (a column-level
 * grant that leaves them out fails here, and the sign-in fails closed, never
 * without two-step). Only a database that has no such columns at all (staging,
 * CI: SQLSTATE 42703 undefined_column) reads them as "two-step off".
 * Fresh (db/fresh.ts): a password chosen in the ERP a moment ago must work now.
 */
async function readUser(db: DB, where: ReturnType<typeof sql>): Promise<UserRow | undefined> {
  try {
    return (
      await rowsOf<UserRow>(db, sql`
        select u.id, u.email, u.name, u.password_hash, u.status, r.name as role_name,
          u.totp_enabled, u.totp_secret, u.totp_last_step, ${newPasswordRequired(sql`u.id`)} as must_change
        from public.users u join public.roles r on r.id = u.role_id
        where ${where} and ${bypassReadCache()} limit 1`)
    )[0];
  } catch (e) {
    const code = (e as { code?: string; cause?: { code?: string } })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
    if (code !== "42703") throw e;
    return (
      await rowsOf<UserRow>(db, sql`
        select u.id, u.email, u.name, u.password_hash, u.status, r.name as role_name,
          null as totp_enabled, null as totp_secret, null as totp_last_step, ${newPasswordRequired(sql`u.id`)} as must_change
        from public.users u join public.roles r on r.id = u.role_id
        where ${where} and ${bypassReadCache()} limit 1`)
    )[0];
  }
}

export type HouzsVerified = { id: number; email: string; name: string; roleName: string | null };

export type HouzsStep =
  /** Password (and code, when the account has two-step) right. */
  | { kind: "ok"; who: HouzsVerified }
  /** Password right, the account has two-step: ask for the code with this challenge. */
  | { kind: "twoStep"; challenge: string }
  /** No active Houzs ERP account with this email: try Hookka and Conts. */
  | { kind: "notHouzs" }
  /** An active Houzs ERP account, wrong password. Final: never retried at another ERP (review of #277, M3). */
  | { kind: "wrongPassword"; email: string }
  /** Wrong code (or a code already used). */
  | { kind: "wrongCode"; email: string; message: string; tag: string }
  /** Stop here with this message. `reason` is what the audit trail records; null = record nothing. */
  | { kind: "stopped"; email: string | null; message: string; reason: string | null }
  /** The staff directory could not be read. */
  | { kind: "directoryDown" };

export const TOTP_UNAVAILABLE = "Two-step sign-in cannot be checked here right now. Sign in to the Houzs ERP, or ask IT.";
export const BACKUP_CODE_HINT = "Enter the 6-digit code from your authenticator app. Backup codes work on the Houzs ERP only.";

export const CHOOSE_NEW_PASSWORD = "Choose a new password in the Houzs ERP first, then sign in here with it.";

/** Everything asked for was right: signed in, unless the ERP wants a new password first. */
function passed(u: UserRow, email: string): HouzsStep {
  if (u.must_change) return { kind: "stopped", email, message: CHOOSE_NEW_PASSWORD, reason: "a new password is required in the ERP" };
  return { kind: "ok", who: { id: Number(u.id), email, name: u.name ?? email, roleName: u.role_name } };
}

/** The email + password step for a Houzs ERP account. Lockout first, then the password, then two-step. */
export async function houzsPasswordStep(
  db: DB,
  input: { email: string; password: string; ip: string | null },
  secret: string
): Promise<HouzsStep> {
  const email = input.email.trim().toLowerCase();
  if (isLockedOut(await recentFailedSignIns(db, email, input.ip))) {
    return { kind: "stopped", email, message: TOO_MANY_ATTEMPTS, reason: "locked out (too many attempts)" };
  }
  let u: UserRow | undefined;
  try {
    u = await readUser(db, sql`lower(u.email) = ${email}`);
  } catch {
    return { kind: "directoryDown" };
  }
  if (!u || u.status !== "active") return { kind: "notHouzs" };
  if (!(await verifyErpPassword(input.password, u.password_hash))) return { kind: "wrongPassword", email };
  if (totpOn(u.totp_enabled)) return { kind: "twoStep", challenge: await signHouzsChallenge(Number(u.id), secret) };
  return passed(u, email);
}

/** Memoised per isolate; CREATE TABLE IF NOT EXISTS still takes a lock. Owned by the Worker's role, so no GRANT is needed. */
let stepTable: Promise<void> | null = null;
export async function ensureTotpStepTable(db: DB): Promise<void> {
  if (!stepTable) {
    stepTable = db
      .execute(sql`
        CREATE TABLE IF NOT EXISTS "connect"."houzs_totp_step" (
          "user_id" bigint PRIMARY KEY NOT NULL,
          "last_step" bigint NOT NULL,
          "updated_at" timestamp with time zone DEFAULT now() NOT NULL
        )
      `)
      .then(() => undefined)
      .catch((e) => {
        stepTable = null;
        throw e;
      });
  }
  await stepTable;
}

/** The code step for a Houzs ERP account: the challenge from the password step, then the code. */
export async function houzsCodeStep(
  db: DB,
  input: { challenge: string; code: string; ip: string | null },
  secret: string,
  totpKey: string | undefined,
  nowMs = Date.now()
): Promise<HouzsStep> {
  const userId = await readHouzsChallenge(input.challenge, secret, nowMs);
  if (userId == null) return { kind: "stopped", email: null, message: "This sign-in attempt expired. Enter your email and password again.", reason: "two-step challenge expired" };
  let u: UserRow | undefined;
  try {
    u = await readUser(db, sql`u.id = ${userId}`);
  } catch {
    return { kind: "directoryDown" };
  }
  if (!u || u.status !== "active") return { kind: "stopped", email: u?.email ?? null, message: "Enter your email and password again.", reason: "account not active at the code step" };
  const email = u.email.trim().toLowerCase();
  if (isLockedOut(await recentFailedSignIns(db, email, input.ip))) {
    return { kind: "stopped", email, message: TOO_MANY_ATTEMPTS, reason: "locked out (too many attempts)" };
  }
  // Two-step switched off on the ERP between the two steps: the password was right.
  if (!totpOn(u.totp_enabled)) return passed(u, email);
  const tag = await challengeTag(input.challenge);
  const plain = u.totp_secret ? await openTotpSecret(totpKey, Number(u.id), u.totp_secret) : null;
  if (!plain) {
    console.error("[login] a Houzs two-step secret could not be opened (TOTP_ENCRYPTION_KEY unset or wrong?) for user", u.id);
    return { kind: "stopped", email, message: TOTP_UNAVAILABLE, reason: "two-step secret could not be opened" };
  }
  const digits = input.code.replace(/\D/g, "");
  if (digits.length !== DIGITS) return { kind: "wrongCode", email, tag, message: BACKUP_CODE_HINT };
  // Every code checked is reserved first, atomically: CODE_MAX_PER_CHALLENGE per
  // challenge, CODE_MAX_PER_USER per account in the window from any IP.
  if (!(await reserveAttempt(db, "c:" + tag, CODE_MAX_PER_CHALLENGE))) {
    return { kind: "stopped", email, message: TOO_MANY_CODES, reason: "too many wrong codes for one sign-in" };
  }
  if (!(await reserveAttempt(db, "u:" + email, CODE_MAX_PER_USER))) {
    return { kind: "stopped", email, message: TOO_MANY_ATTEMPTS, reason: "locked out (too many attempts)" };
  }
  const step = await matchTotpStep(plain, digits, 1, nowMs);
  if (step == null) return { kind: "wrongCode", email, tag, message: "That code is not right." };
  // Once only: later than the ERP's last accepted step and Connect's own, claimed atomically.
  const erpLast = u.totp_last_step == null || u.totp_last_step === "" ? null : Number(u.totp_last_step);
  if (erpLast != null && Number.isFinite(erpLast) && step <= erpLast) return { kind: "wrongCode", email, tag, message: "That code was already used. Wait for the next one." };
  await ensureTotpStepTable(db);
  const won = await rowsOf<{ user_id: string }>(db, sql`
    insert into "connect"."houzs_totp_step" (user_id, last_step) values (${userId}, ${step})
    on conflict (user_id) do update set last_step = excluded.last_step, updated_at = now()
      where "connect"."houzs_totp_step".last_step < excluded.last_step
    returning user_id
  `);
  if (!won.length) return { kind: "wrongCode", email, tag, message: "That code was already used. Wait for the next one." };
  await clearUserAttempts(db, email);
  return passed(u, email);
}
