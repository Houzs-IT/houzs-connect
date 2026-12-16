// Real-Postgres smoke for the medium / low findings of the 2026-12-15 Connect
// security audit that live in the database: CN-08 (a drip of another company),
// CN-13 (a signed-out session, a reused handoff pass, sign out everywhere),
// CN-15 (failed sign-ins counted per address) and CN-16 (the receipt reading
// cap, under a parallel burst). ZZTEST companies, people and contacts only,
// removed at the end (the audit trail is append-only, so its rows stay).
// Failures are listed by finding ID, so a run on the commit before the fix
// shows which findings were open.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-security-medlow-db.mjs

import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
const failed = new Map();
function check(id, cond, msg) {
  n++;
  if (!cond) failed.set(id, [...(failed.get(id) ?? []), msg]);
}
const load = async (p) => {
  try {
    const m = await import(p);
    return Object.keys(m).length === 1 && m.default ? m.default : m;
  } catch {
    return {};
  }
};
const call = async (fn, ...args) => {
  try {
    return typeof fn === "function" ? await fn(...args) : undefined;
  } catch (e) {
    return { thrown: e };
  }
};
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
if ((process.env.WHATSAPP_MODE ?? "").trim().toUpperCase() === "LIVE") throw new Error("Refusing WHATSAPP_MODE=LIVE.");
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url, WHATSAPP_MODE: "DEMO" } };

const { scriptDb } = await load("./_env.ts");
const { db: plain, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(plain, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const { getDb } = await load("../src/db/client.ts");
const { ensureAuditTrail } = await load("../src/db/ensure-audit-trail.ts");
const { ensureDripTables } = await load("../src/db/ensure-drip.ts");
const Drip = await load("../src/lib/drip.ts");
const SR = await load("../src/lib/session-revoke.ts");
const ML = await load("../src/lib/member-login.ts");
const H = await load("../src/lib/houzs-login.ts");
const R = await load("../src/lib/receipt-intake.ts");
const db = getDb();
await ensureAuditTrail(db);
await ensureDripTables(db);
await ML.ensureMemberLoginColumns(db);

const T = `zztest${Date.now().toString(36)}`;
const id = (s) => `${T}_${s}`;
const email = `${T}-person@example.test`;
const ip = `2001:db8::${Date.now().toString(16).slice(-4)}:${Math.floor(Math.random() * 0xffff).toString(16)}`;
const token = `${id("m-a")}.${Date.now() + 3600_000}.zztestsig`;

try {
  await client.unsafe(`insert into connect.company (id, name, slug) values
    ('${id("a")}', 'ZZTEST A ${T}', '${id("a")}'),
    ('${id("b")}', 'ZZTEST B ${T}', '${id("b")}')`);
  await client.unsafe(`insert into connect.channel (id, company_id, display_name, phone) values
    ('${id("ch-a")}', '${id("a")}', 'ZZTEST A', '60000000001'),
    ('${id("ch-b")}', '${id("b")}', 'ZZTEST B', '60000000002')`);
  await client.unsafe(`insert into connect.contact (id, company_id, name, phone) values
    ('${id("cust-a")}', '${id("a")}', 'ZZTEST Customer', '60000000009')`);
  await client.unsafe(`insert into connect.member (id, company_id, name, email, role) values
    ('${id("m-a")}', '${id("a")}', 'ZZTEST Person', '${email}', 'AGENT'),
    ('${id("m-b")}', '${id("b")}', 'ZZTEST Person', '${email}', 'AGENT')`);
  for (const [d, co, ch] of [["drip-a", "a", "ch-a"], ["drip-b", "b", "ch-b"]]) {
    await client.unsafe(`insert into connect.drip_campaign (id, company_id, channel_id, name, status) values ('${id(d)}', '${id(co)}', '${id(ch)}', 'ZZTEST ${d}', 'live')`);
    await client.unsafe(`insert into connect.drip_step (id, drip_id, position, after_unit, after_amount, template_name) values ('${id(d + "-s")}', '${id(d)}', 0, 'days', 1, 'zztest')`);
  }

  // ── CN-08: a contact is never enrolled in another company's drip ──
  const foreign = await call(Drip.enrollContactInDrip, db, id("drip-b"), id("cust-a"));
  check("CN-08", foreign === "not_found", `company B's drip refused for company A's customer (got ${String(foreign)})`);
  const rows = await client`select count(*)::int as n from connect.drip_enrollment where drip_id = ${id("drip-b")}`;
  check("CN-08", rows[0].n === 0, "and nothing was enrolled");
  check("CN-08", (await call(Drip.enrollContactInDrip, db, id("drip-a"), id("cust-a"))) === "enrolled", "the customer's own company's drip still enrols");

  // ── CN-13: a signed-out token stays out; a pass signs in once ──
  check("CN-13", (await call(SR.isTokenRevoked, db, token)) === false, "a live token is not revoked");
  check("CN-13", (await call(SR.revokeToken, db, token, Date.now() + 3600_000)) === true, "signing out spends it");
  check("CN-13", (await call(SR.isTokenRevoked, db, token)) === true, "a copy of the signed-out token is refused");
  check("CN-13", (await call(SR.revokeToken, db, token, Date.now() + 3600_000)) === false, "a pass already used cannot be used again");
  const stored = await client`select token_hash from connect.session_revoked where token_hash = ${await SR.tokenHash?.(token)}`.catch(() => []);
  const raw = await client`select count(*)::int as n from connect.session_revoked where token_hash = ${token}`.catch(() => [{ n: 1 }]);
  check("CN-13", stored.length === 1 && raw[0].n === 0, "only the hash is stored, never the token");
  const before = Date.now() - 1000;
  await call(SR.endAllSessionsOf, db, email.toUpperCase());
  check("CN-13", (await call(ML.sessionStillValidFor, db, id("m-a"), before)) === false && (await call(ML.sessionStillValidFor, db, id("m-b"), before)) === false, "sign out everywhere ends every row's older sessions");
  await new Promise((r) => setTimeout(r, 20));
  check("CN-13", (await call(ML.sessionStillValidFor, db, id("m-a"), Date.now())) === true, "a session signed afterwards works");
  const quiet = console.error;
  console.error = () => {};
  const broken = (code) => ({ execute: async () => { throw Object.assign(new Error(`zztest ${code}`), { code }); } });
  check("CN-13", (await call(SR.isTokenRevoked, broken("42P01"), token)) === false, "no table yet = nobody signed out");
  check("CN-13", (await call(SR.isTokenRevoked, broken("57P01"), token)) === true, "an unreadable table refuses the session");
  console.error = quiet;

  // ── CN-15: failed sign-ins from one address, across emails ──
  for (let i = 0; i < 3; i++) {
    await client`insert into connect.audit_trail (actor_kind, via, table_name, record_id, action, detail)
      values ('system', 'web', 'auth', ${`${T}-spray${i}@example.test`}, 'sign_in_failed', ${JSON.stringify({ ip, reason: "zztest" })}::jsonb)`;
  }
  check("CN-15", (await call(H.recentFailedFromIp, db, ip)) === 3, "failures of three different emails from one address all count");
  check("CN-15", (await call(H.recentFailedFromIp, db, null)) === 0, "no address, nothing counted");

  // ── CN-16: at most RECEIPT_READS_PER_DAY intakes per customer per day, even in a burst ──
  const cap = R.RECEIPT_READS_PER_DAY;
  check("CN-16", Number.isInteger(cap) && cap > 0 && cap <= 50, `a daily cap exists (${String(cap)})`);
  if (Number.isInteger(cap)) {
    const burst = await Promise.all(Array.from({ length: cap + 7 }, () => call(R.takeReceiptRead, db, id("cust-a"))));
    check("CN-16", burst.filter((x) => x === true).length === cap && burst.filter((x) => x === false).length === 7, `a parallel burst of ${cap + 7}: exactly ${cap} let through`);
    check("CN-16", (await call(R.takeReceiptRead, db, id("cust-b"))) === true, "another customer has their own count");
  }
} finally {
  await client`delete from connect.drip_enrollment where contact_id like ${T + "_%"}`.catch(() => {});
  await client`delete from connect.drip_step where id like ${T + "_%"}`.catch(() => {});
  await client`delete from connect.drip_campaign where id like ${T + "_%"}`.catch(() => {});
  await client`delete from connect.receipt_read_count where contact_id like ${T + "_%"}`.catch(() => {});
  if (SR.tokenHash) await client`delete from connect.session_revoked where token_hash = ${await SR.tokenHash(token)}`.catch(() => {});
  await client`delete from connect.contact where id like ${T + "_%"}`.catch(() => {});
  await client`delete from connect.member where id like ${T + "_%"}`.catch(() => {});
  await client`delete from connect.channel where id like ${T + "_%"}`.catch(() => {});
  await client`delete from connect.company where id like ${T + "_%"}`.catch(() => {});
  await client.end();
  await db.$client?.end?.().catch?.(() => {});
}

if (failed.size) {
  for (const [fid, msgs] of failed) console.error(`${fid}: ${msgs.length} failed — ${msgs.join("; ")}`);
  console.error(`smoke-security-medlow-db: FAILED ${[...failed.keys()].join(", ")} (${n} checks)`);
  process.exit(1);
}
console.log(`smoke-security-medlow-db: all ${n} checks passed`);
