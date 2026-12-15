// Real-Postgres smoke for signing in with a Houzs ERP account (security audit
// 2026-12-15, CN-01): the ERP's two-step code (TOTP) and its failed-login
// lockout are enforced by Connect too.
//   - an account with totp_enabled gets the code step, never a session on the
//     password alone; a wrong, reused or expired code is refused;
//   - a secret the ERP sealed opens with TOTP_ENCRYPTION_KEY, and without it
//     the sign-in is refused, never let through;
//   - 10 failed tries for one email from one address in 15 minutes (Connect's
//     own plus the ERP's auth_failed_logins) stop the sign-in before any
//     password is checked; another address is not stopped; a success resets it.
// ZZTEST accounts on a throwaway database. LOCALHOST ONLY.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-houzs-login.mjs

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { webcrypto } from "node:crypto";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");
let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default ? m.default : m;
};

const L = await load("../src/lib/houzs-login.ts");

// ── pure: the ERP's TOTP, byte for byte ──
// RFC 6238 appendix B, SHA-1 secret "12345678901234567890" (base32 below), 8-digit
// codes there; the last 6 digits are what a 6-digit authenticator shows.
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
assert((await L.totpCodeAt(RFC_SECRET, 59_000)) === "287082", "RFC 6238 vector at T=59 (94287082 -> 287082)");
assert((await L.totpCodeAt(RFC_SECRET, 1_111_111_109_000)) === "081804", "RFC 6238 vector at T=1111111109 (07081804)");
const now = 1_765_000_000_000;
const code = await L.totpCodeAt(RFC_SECRET, now);
assert((await L.matchTotpStep(RFC_SECRET, code, 1, now)) === Math.floor(now / 30_000), "a current code matches its step");
assert((await L.matchTotpStep(RFC_SECRET, code, 1, now + 30_000)) !== null, "one step of drift is allowed");
assert((await L.matchTotpStep(RFC_SECRET, code, 1, now + 90_000)) === null, "three steps later it is not");
assert((await L.matchTotpStep(RFC_SECRET, "12345", 1, now)) === null, "five digits never match");
assert(L.totpOn("1") && L.totpOn(1) && L.totpOn(true) && !L.totpOn("0") && !L.totpOn(null) && !L.totpOn(0), "totp_enabled read in every spelling");

// The ERP's sealed secret (services/totpSecret.ts): AES-GCM, aad houzs-totp:<id>.
const keyBytes = webcrypto.getRandomValues(new Uint8Array(32));
const keyB64 = Buffer.from(keyBytes).toString("base64");
async function seal(userId, plain) {
  const key = await webcrypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const c = new Uint8Array(await webcrypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(`houzs-totp:${userId}`) }, key, new TextEncoder().encode(plain)));
  return `enc:v1:${Buffer.from(iv).toString("base64")}:${Buffer.from(c).toString("base64")}`;
}
const sealed = await seal(42, RFC_SECRET);
assert((await L.openTotpSecret(keyB64, 42, sealed)) === RFC_SECRET, "a sealed secret opens with the ERP's key");
assert((await L.openTotpSecret(undefined, 42, sealed)) === null, "no key: cannot open (the sign-in is refused, not skipped)");
assert((await L.openTotpSecret(keyB64, 43, sealed)) === null, "another user's sealed secret does not open");
assert((await L.openTotpSecret(undefined, 42, RFC_SECRET)) === RFC_SECRET, "a plain (not yet sealed) secret is used as is");

// The challenge: signed, short-lived, never a session.
const SECRET = "zztest-session-secret";
const ch = await L.signHouzsChallenge(42, SECRET, now);
assert((await L.readHouzsChallenge(ch, SECRET, now + 60_000)) === 42, "the challenge carries the user");
assert((await L.readHouzsChallenge(ch, SECRET, now + 6 * 60_000)) === null, "expired after 5 minutes");
assert((await L.readHouzsChallenge(ch, "other", now)) === null, "another secret's challenge is refused");
assert((await L.readHouzsChallenge(ch.replace("hz2.42.", "hz2.43."), SECRET, now)) === null, "a changed user id is refused");
const erpAuth = await load("../src/lib/erp-auth.ts");
assert((await erpAuth.verifySession(ch, SECRET)) === null, "a challenge never passes as a session");
assert(L.isLockedOut(10) && !L.isLockedOut(9) && L.LOCKOUT_WINDOW_MINUTES === 15, "the ERP's numbers: 10 in 15 minutes");

// ── the login action goes through it ──
const login = readFileSync(resolve(projectRoot, "src/app/login/actions.ts"), "utf8");
assert(login.includes("houzsPasswordStep(") && login.includes("houzsCodeStep("), "login() uses the Houzs password and code steps");
assert(!login.includes("verifyErpPassword"), "login() no longer checks a Houzs password by itself");
assert(/system === "houzs"/.test(login) && login.includes('system: "houzs"'), "the Houzs code step comes back to its own handler");

// ── real Postgres ──
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };

const { scriptDb } = await load("./_env.ts");
const { db: plain, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(plain, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const { getDb } = await load("../src/db/client.ts");
const { ensureAuditTrail } = await load("../src/db/ensure-audit-trail.ts");
const { recordAuditEvent } = await load("../src/lib/audit-trail.ts");
const { STAFF_TABLES_DDL, hashStaffPassword } = await load("../src/lib/staging-logins.ts");
const db = getDb();
await ensureAuditTrail(db);
for (const q of STAFF_TABLES_DDL) await client.unsafe(q);
// The ERP's columns and failed-login table (migrations 0007, 20261110T2100, 20261016T0910).
await client.unsafe(`ALTER TABLE public.users ADD COLUMN IF NOT EXISTS totp_secret text`);
await client.unsafe(`ALTER TABLE public.users ADD COLUMN IF NOT EXISTS totp_enabled integer NOT NULL DEFAULT 0`);
await client.unsafe(`ALTER TABLE public.users ADD COLUMN IF NOT EXISTS totp_last_step bigint`);
await client.unsafe(`CREATE TABLE IF NOT EXISTS public.auth_failed_logins (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), email text, user_id bigint, ip text, reason text NOT NULL)`);

const T = `zztest${Date.now().toString(36)}`;
const mail = (x) => `${T}-${x}@example.test`;
const PW = "ZZTEST-pass-1";
const failed = (email, ip) =>
  recordAuditEvent(db, { table: "auth", recordId: email, action: "sign_in_failed", actor: { kind: "system", email, via: "web" }, detail: { reason: "wrong email or password", ip } });

try {
  await client.unsafe(`insert into public.roles (name) values ('Admin') on conflict (name) do nothing`);
  const hash = await hashStaffPassword(PW);
  const mk = async (who, extra = {}) => {
    const r = await client`insert into public.users (email, name, password_hash, status, role_id, totp_secret, totp_enabled)
      values (${mail(who)}, ${"ZZTEST " + who}, ${hash}, 'active', (select id from public.roles where name = 'Admin'), ${extra.secret ?? null}, ${extra.on ? 1 : 0}) returning id`;
    return Number(r[0].id);
  };
  await mk("plain");
  const twoId = await mk("two", { secret: RFC_SECRET, on: true });
  const sealedId = await mk("sealed", { on: true, secret: "pending" });
  await client`update public.users set totp_secret = ${await seal(sealedId, RFC_SECRET)} where id = ${sealedId}`;

  // No two-step: signed in on the password, as before.
  let r = await L.houzsPasswordStep(db, { email: mail("plain"), password: PW, ip: "203.0.113.1" }, SECRET);
  assert(r.kind === "ok" && r.who.email === mail("plain") && r.who.roleName === "Admin", `no two-step: ok (${r.kind})`);
  r = await L.houzsPasswordStep(db, { email: mail("plain"), password: "wrong", ip: "203.0.113.1" }, SECRET);
  assert(r.kind === "wrongPassword" && r.email === mail("plain"), "an active Houzs account's wrong password is final, never retried at Hookka / Conts (review of #277, M3)");
  r = await L.houzsPasswordStep(db, { email: mail("nobody"), password: PW, ip: "203.0.113.1" }, SECRET);
  assert(r.kind === "notHouzs", "no Houzs account: Hookka / Conts are asked next");

  // Two-step on: the password alone is NOT a sign-in (main signed this in).
  r = await L.houzsPasswordStep(db, { email: mail("two"), password: PW, ip: "203.0.113.1" }, SECRET);
  assert(r.kind === "twoStep" && typeof r.challenge === "string", `two-step on: the code is asked for (${r.kind})`);
  const challenge = r.challenge;
  const t0 = Date.now();
  const good = await L.totpCodeAt(RFC_SECRET, t0);
  const bad = good === "000000" ? "111111" : "000000";
  r = await L.houzsCodeStep(db, { challenge, code: bad, ip: "203.0.113.1" }, SECRET, undefined, t0);
  assert(r.kind === "wrongCode", "a wrong code is refused");
  r = await L.houzsCodeStep(db, { challenge, code: "a1b2c3d4", ip: "203.0.113.1" }, SECRET, undefined, t0);
  assert(r.kind === "wrongCode" && /Backup codes/.test(r.message), "a backup code is pointed at the ERP");
  r = await L.houzsCodeStep(db, { challenge, code: good, ip: "203.0.113.1" }, SECRET, undefined, t0);
  assert(r.kind === "ok" && r.who.email === mail("two"), `the right code signs in (${r.kind})`);
  r = await L.houzsCodeStep(db, { challenge, code: good, ip: "203.0.113.1" }, SECRET, undefined, t0);
  assert(r.kind === "wrongCode" && /already used/.test(r.message), "the same code twice is refused");
  // The ERP accepted a later step already: an older code is used up there too.
  await client`update public.users set totp_last_step = ${Math.floor(t0 / 30_000) + 5} where id = ${twoId}`;
  r = await L.houzsCodeStep(db, { challenge, code: await L.totpCodeAt(RFC_SECRET, t0 + 30_000), ip: "203.0.113.1" }, SECRET, undefined, t0 + 30_000);
  assert(r.kind === "wrongCode", "a code at or before the ERP's last accepted step is refused");
  r = await L.houzsCodeStep(db, { challenge, code: good, ip: "203.0.113.1" }, SECRET, undefined, t0 + 6 * 60_000);
  assert(r.kind === "stopped" && /expired/.test(r.message), "an expired challenge is refused");

  // Sealed secret: opens with the key; without it the sign-in stops.
  r = await L.houzsPasswordStep(db, { email: mail("sealed"), password: PW, ip: "203.0.113.1" }, SECRET);
  assert(r.kind === "twoStep", "sealed: the code is asked for");
  const sealedChallenge = r.challenge;
  const t1 = t0 + 60_000;
  r = await L.houzsCodeStep(db, { challenge: sealedChallenge, code: await L.totpCodeAt(RFC_SECRET, t1), ip: "203.0.113.1" }, SECRET, undefined, t1);
  assert(r.kind === "stopped" && r.message === L.TOTP_UNAVAILABLE, "sealed and no key: refused, never let through");
  r = await L.houzsCodeStep(db, { challenge: sealedChallenge, code: await L.totpCodeAt(RFC_SECRET, t1), ip: "203.0.113.1" }, SECRET, keyB64, t1);
  assert(r.kind === "ok", `sealed with the key: signed in (${r.kind})`);

  // Lockout: 10 failures for one email from one address.
  const ipA = "198.51.100.7";
  for (let i = 0; i < 6; i++) await failed(mail("plain"), ipA);
  for (let i = 0; i < 4; i++) await client`insert into public.auth_failed_logins (email, ip, reason) values (${mail("plain")}, ${ipA}, 'wrong_password')`;
  assert((await L.recentFailedSignIns(db, mail("plain"), ipA)) === 10, "Connect's and the ERP's failures both count");
  r = await L.houzsPasswordStep(db, { email: mail("plain"), password: PW, ip: ipA }, SECRET);
  assert(r.kind === "stopped" && r.message === L.TOO_MANY_ATTEMPTS, `locked out: even the right password is refused (${r.kind})`);
  r = await L.houzsPasswordStep(db, { email: mail("plain"), password: PW, ip: "198.51.100.8" }, SECRET);
  assert(r.kind === "ok", "another address is not locked out (the ERP's key is email + address)");
  // Old failures fall out of the window (the trail is append-only, so they are written old).
  for (let i = 0; i < 10; i++) {
    await client`insert into "connect"."audit_trail" (at, table_name, record_id, action, detail) values (now() - interval '20 minutes', 'auth', ${mail("old")}, 'sign_in_failed', ${JSON.stringify({ ip: ipA })}::jsonb)`;
    await client`insert into public.auth_failed_logins (created_at, email, ip, reason) values (now() - interval '20 minutes', ${mail("old")}, ${ipA}, 'wrong_password')`;
  }
  assert((await L.recentFailedSignIns(db, mail("old"), ipA)) === 0, "failures older than 15 minutes do not count");
  // A success since resets Connect's count (the ERP's 4 above still count).
  await recordAuditEvent(db, { table: "auth", recordId: "m1", action: "sign_in", actor: { kind: "member", memberId: "m1", name: "x", email: mail("plain"), via: "web" } });
  assert((await L.recentFailedSignIns(db, mail("plain"), ipA)) === 4, "a successful Connect sign-in resets Connect's count");
  // The code step is locked out too.
  for (let i = 0; i < 10; i++) await failed(mail("two"), ipA);
  r = await L.houzsCodeStep(db, { challenge, code: await L.totpCodeAt(RFC_SECRET, t0 + 600_000), ip: ipA }, SECRET, undefined, t0 + 240_000);
  assert(r.kind === "stopped" && r.message === L.TOO_MANY_ATTEMPTS, "the code step is locked out too");

  // Two-step code guessing (review of #277): 5 wrong codes per challenge, 10 per account from any IP.
  const brute = await mk("brute", { secret: RFC_SECRET, on: true });
  assert(brute > 0, "a second two-step account");
  const wrongCode = async (tag, ip) =>
    recordAuditEvent(db, { table: "auth", recordId: mail("brute"), action: "sign_in_failed", actor: { kind: "system", email: mail("brute"), via: "web" }, detail: { reason: L.WRONG_CODE_REASON, challenge: tag, ip } });
  r = await L.houzsPasswordStep(db, { email: mail("brute"), password: PW, ip: "192.0.2.1" }, SECRET);
  const c1 = r.challenge;
  const tag1 = await L.challengeTag(c1);
  assert(typeof tag1 === "string" && tag1.length === 16 && !c1.includes(tag1), "the audit trail keeps a fingerprint, not the challenge");
  for (let i = 0; i < 5; i++) await wrongCode(tag1, `192.0.2.${10 + i}`); // five IPs: the IP lockout never trips
  const t2 = Date.now();
  r = await L.houzsCodeStep(db, { challenge: c1, code: await L.totpCodeAt(RFC_SECRET, t2), ip: "192.0.2.99" }, SECRET, undefined, t2);
  assert(r.kind === "stopped" && r.message === L.TOO_MANY_CODES, `5 wrong codes on one challenge: even the right code is refused (${r.kind})`);
  r = await L.houzsPasswordStep(db, { email: mail("brute"), password: PW, ip: "192.0.2.1" }, SECRET);
  const c2 = r.challenge;
  const tag2 = await L.challengeTag(c2);
  assert(tag2 !== tag1, "a new password step, a new challenge");
  for (let i = 0; i < 4; i++) await wrongCode(tag2, `192.0.2.${30 + i}`);
  r = await L.houzsCodeStep(db, { challenge: c2, code: "000000" === (await L.totpCodeAt(RFC_SECRET, t2)) ? "111111" : "000000", ip: "192.0.2.98" }, SECRET, undefined, t2);
  assert(r.kind === "wrongCode" && r.tag === tag2, "a wrong code carries its challenge's fingerprint for the trail");
  await wrongCode(tag2, "192.0.2.98");
  r = await L.houzsCodeStep(db, { challenge: c2, code: await L.totpCodeAt(RFC_SECRET, t2), ip: "192.0.2.97" }, SECRET, undefined, t2);
  assert(r.kind === "stopped" && r.message === L.TOO_MANY_ATTEMPTS, `10 wrong codes for the account from 10 IPs: locked (${r.kind})`);
  const f = await L.recentCodeFailures(db, mail("brute"), tag2);
  assert(f.challenge === 5 && f.user === 10, `counted per challenge and per account across IPs (${JSON.stringify(f)})`);

  // A lockout read that fails is logged, never silent.
  const errs = [];
  const orig = console.error;
  console.error = (...a) => errs.push(a.join(" "));
  try {
    L.lockoutReadFailed("public.auth_failed_logins", Object.assign(new Error("permission denied"), { code: "42501" }));
  } finally {
    console.error = orig;
  }
  assert(errs.some((e) => /LOCKOUT DEGRADED/.test(e) && /42501/.test(e)), "a refused read is an error line with its code");

  console.log(`OK smoke-houzs-login: ${n} assertions`);
} finally {
  await client`delete from "connect"."houzs_totp_step" where user_id in (select id from public.users where email like ${T + "-%"})`.catch(() => {});
  await client`delete from public.auth_failed_logins where email like ${T + "-%"}`.catch(() => {});
  await client`delete from public.users where email like ${T + "-%"}`.catch(() => {});
  await client.end();
  await db.$client.end?.().catch?.(() => {});
}
