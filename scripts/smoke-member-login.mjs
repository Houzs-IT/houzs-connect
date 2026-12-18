// Real-Postgres smoke for the owner's M3 decision (2026-12-16): only a Super
// Admin can let one person's Hookka / Conts row open with their Houzs ERP
// account (member.login_system = "houzs"); every change is audited and ends
// that row's sessions; sign-in and the company switcher follow the marker.
// ZZTEST companies and people only, removed at the end (the audit trail is
// append-only, so its rows stay).
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-member-login.mjs

import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default ? m.default : m;
};
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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
const { ensureMcpTables } = await load("../src/db/ensure-mcp.ts");
const ML = await load("../src/lib/member-login.ts");
const E = await load("../src/lib/login-erp.ts");
const { companyChoices } = await load("../src/lib/companies.ts");
const db = getDb();
await ensureAuditTrail(db);
await ensureMcpTables(db);

const T = `zztest${Date.now().toString(36)}`;
const id = (s) => `${T}_${s}`;
const email = `${T}-person@example.test`;
const audits = async (memberId) =>
  client`select before, after from "connect"."audit_trail" where table_name = 'member' and action = 'login_system_changed' and record_id = ${memberId} order by id`;

try {
  // Houzs Century, 2990's Home and Hookka (Connect-only, no code), by name.
  await client.unsafe(`insert into connect.company (id, name, slug) values
    ('${id("houzs")}', 'ZZTEST Houzs Century ${T}', '${id("houzs")}'),
    ('${id("2990")}', 'ZZTEST 2990 Home ${T}', '${id("2990")}'),
    ('${id("hookka")}', 'ZZTEST Hookka ${T}', '${id("hookka")}')`);
  await client.unsafe(`insert into connect.member (id, company_id, name, email, role) values
    ('${id("m-houzs")}', '${id("houzs")}', 'ZZTEST Person', '${email}', 'AGENT'),
    ('${id("m-2990")}', '${id("2990")}', 'ZZTEST Person', '${email}', 'AGENT'),
    ('${id("m-hookka")}', '${id("hookka")}', 'ZZTEST Person', '${email}', 'AGENT'),
    ('${id("super")}', '${id("houzs")}', 'ZZTEST Super', '${T}-super@example.test', 'SUPER_ADMIN'),
    ('${id("owner")}', '${id("hookka")}', 'ZZTEST Owner', '${T}-owner@example.test', 'OWNER')`);
  const sup = { id: id("super"), role: "SUPER_ADMIN" };
  const owner = { id: id("owner"), role: "OWNER" };
  const asHouzs = { id: id("m-houzs"), companyId: id("houzs"), email, role: "AGENT" };
  const asHookka = { id: id("m-hookka"), companyId: id("hookka"), email, role: "AGENT" };
  const choiceIds = async (me) => (await companyChoices(db, me)).map((c) => c.id).filter((x) => x.startsWith(T)).sort().join();
  const loginRows = async (system) => {
    const rows = await client`select m.id, c.name as "companyName", c.code as "companyCode" from connect.member m join connect.company c on c.id = m.company_id where m.email = ${email}`;
    const marks = await ML.memberLogins(db, rows.map((r) => r.id));
    return E.rowsForSystem(rows.map((r) => ({ ...r, loginSystem: marks.get(r.id)?.loginSystem ?? null })), system).map((r) => r.id).sort().join();
  };

  // The first read creates the columns, so no request fails with 42703 on a database nobody has set a marker on.
  await client`alter table connect.member drop column if exists login_system, drop column if exists sessions_valid_after`;
  await ML.memberLogins(db, [id("m-houzs")]);
  const cols = await client`select column_name from information_schema.columns where table_schema = 'connect' and table_name = 'member' and column_name in ('login_system', 'sessions_valid_after')`;
  assert(cols.length === 2, "reading the markers creates both columns");

  // Unmarked: each ERP its own rows.
  assert((await loginRows("houzs")) === [id("m-2990"), id("m-houzs")].sort().join(), "a Houzs login does not reach the unmarked Hookka row");
  assert((await loginRows("hookka")) === id("m-hookka"), "a Hookka login reaches its own unmarked row");
  assert((await choiceIds(asHouzs)) === [id("2990"), id("houzs")].sort().join(), "the Houzs session's switcher has no Hookka");

  // Only a Super Admin can set it, and never on a Houzs row.
  let r = await ML.setLoginSystem(db, owner, id("m-hookka"), "houzs");
  assert(!r.ok && r.error === E.MARKER_ONLY_SUPER, "an owner cannot set the marker");
  r = await ML.setLoginSystem(db, sup, id("m-houzs"), "houzs");
  assert(!r.ok && r.error === E.MARKER_NOT_HERE, "not on a Houzs row");
  assert((await audits(id("m-hookka"))).length === 0, "a refused change writes nothing");

  // An AI Connector token and a web session issued before the change.
  await client`insert into connect.mcp_tokens (id, member_id, email, client_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at)
    values (${id("tok")}, ${id("m-hookka")}, ${email}, 'zztest-client', 'zztest-a', now() + interval '1 hour', 'zztest-r', now() + interval '1 day')`;
  await client`insert into connect.mcp_oauth_codes (code_hash, client_id, member_id, redirect_uri, code_challenge, expires_at)
    values (${id("code")}, 'zztest-client', ${id("m-hookka")}, 'https://zztest.invalid/cb', 'zztest-challenge', now() + interval '10 minutes')`;
  const issuedBefore = Date.now() - 1000;

  r = await ML.setLoginSystem(db, sup, id("m-hookka"), "houzs");
  assert(r.ok && r.changed, "a Super Admin marks the Hookka row houzs");
  let a = await audits(id("m-hookka"));
  assert(a.length === 1 && a[0].before.loginSystem === null && a[0].after.loginSystem === "houzs" && a[0].after.email === email, "audited, before and after");
  const lg = (await ML.memberLogins(db, [id("m-hookka")])).get(id("m-hookka"));
  assert(lg.loginSystem === "houzs" && lg.sessionsValidAfter instanceof Date, "marker stored, sessions cut off");
  assert(!ML.sessionStillValid(issuedBefore, lg) && ML.sessionStillValid(Date.now() + 1000, lg), "a session signed before the change ends; one signed after stands");
  const tok = await client`select revoked_at from connect.mcp_tokens where id = ${id("tok")}`;
  assert(tok[0].revoked_at !== null, "the row's AI Connector tokens are revoked");
  const code = await client`select used_at from connect.mcp_oauth_codes where code_hash = ${id("code")}`;
  assert(code[0].used_at !== null, "and its unused AI Connector sign-in codes are voided");
  assert(!(await ML.sessionStillValidFor(db, id("m-hookka"), issuedBefore)) && (await ML.sessionStillValidFor(db, id("m-hookka"), Date.now() + 1000)), "sessionStillValidFor: before the change refused, after it accepted");
  assert(!(await ML.sessionStillValidFor(db, id("m-hookka"), null)), "an unreadable issue time is refused");
  r = await ML.setLoginSystem(db, sup, id("m-hookka"), "houzs");
  assert(r.ok && !r.changed && (await audits(id("m-hookka"))).length === 1, "setting the same value again changes and audits nothing");

  // Marked: the Houzs login reaches it, the Hookka login does not.
  assert((await loginRows("houzs")) === [id("m-2990"), id("m-hookka"), id("m-houzs")].sort().join(), "a Houzs login reaches the marked Hookka row");
  assert((await loginRows("hookka")) === "", "a Hookka login cannot reach the Hookka row marked houzs");
  // Switching back and forth among same-marker rows.
  const all3 = [id("2990"), id("hookka"), id("houzs")].sort().join();
  assert((await choiceIds(asHouzs)) === all3, "from Houzs: Houzs, 2990 and the marked Hookka row");
  assert((await choiceIds(asHookka)) === all3, "from the marked Hookka row: back to Houzs and 2990");
  const ch = await companyChoices(db, asHookka);
  assert(ch.find((c) => c.id === id("hookka")).system === "houzs" && ch.find((c) => c.id === id("houzs")).system === "houzs", "every choice carries the row's login system");

  // Cleared: back to Hookka's own, audited again.
  r = await ML.setLoginSystem(db, sup, id("m-hookka"), null);
  a = await audits(id("m-hookka"));
  assert(r.ok && a.length === 2 && a[1].before.loginSystem === "houzs" && a[1].after.loginSystem === null, "clearing is audited too");
  assert((await choiceIds(asHouzs)) === [id("2990"), id("houzs")].sort().join() && (await loginRows("hookka")) === id("m-hookka"), "and the row is Hookka's again");

  // Fail closed: a cut-off that cannot be read ends the session; a missing column (nobody marked yet) does not.
  const broken = (code) => ({ execute: async () => { throw Object.assign(new Error(`zztest ${code}`), { code }); } });
  const quiet = console.error;
  console.error = () => {};
  try {
    const f = await ML.memberLogins(broken("57P01"), [id("m-houzs")]);
    assert(f.failed === true, "a read error is flagged");
    assert((await ML.sessionStillValidFor(broken("57P01"), id("m-houzs"), Date.now())) === false, "and the session is refused");
    assert((await ML.sessionStillValidFor({ execute: async () => { throw Object.assign(new Error("wrapped"), { cause: { code: "42501" } }); } }, id("m-houzs"), Date.now())) === false, "a wrapped permission error too");
    const missing = await ML.memberLogins(broken("42703"), [id("m-houzs")]);
    assert(!missing.failed && (await ML.sessionStillValidFor(broken("42703"), id("m-houzs"), Date.now())) === true, "a missing column is nobody marked: the session stands");
  } finally {
    console.error = quiet;
  }

  console.log(`OK smoke-member-login: ${n} assertions`);
} finally {
  await client`delete from connect.mcp_tokens where id = ${id("tok")}`.catch(() => {});
  await client`delete from connect.mcp_oauth_codes where code_hash = ${id("code")}`.catch(() => {});
  await client`delete from connect.member where id like ${T + "_%"}`.catch(() => {});
  await client`delete from connect.company where id like ${T + "_%"}`.catch(() => {});
  await client.end();
  await db.$client?.end?.().catch?.(() => {});
}
