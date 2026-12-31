// Real-Postgres smoke for ending a session early (security audit 2026-12-25):
// signing out, a changed ERP password and a disabled ERP account each end the
// session (and the AI Connector connection); a company-switch pass works once.
// And how long a session lasts ("Remember me"), kept by every session signed in another's place.
// Also: resending a failed message needs the reply right and the chat in sight,
// a template file is shown only to its own company, and a cut or list answer of
// the AI Connector still carries the quoted-data notice.
// The app's own functions run; only the cookie jar and redirect() are stand-ins.
// ZZTEST rows only, removed at the end. Nothing is sent.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-session-ends.mjs

import { createRequire } from "node:module";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";

registerCjs();
const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname)) throw new Error("Refusing a non-localhost database.");
process.env.WHATSAPP_MODE = "DEMO";
process.env.WHATSAPP_WABA_ID = "";
const SECRET = "zztest-session-secret";
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url, SESSION_SECRET: SECRET, WHATSAPP_MODE: "DEMO" } };

// The request's cookie jar, and redirect() as a throw (what Next does).
const jar = new Map();
const cookieOptions = new Map();
const stub = (name, exports) => {
  const path = require.resolve(name);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};
stub("next/headers", {
  cookies: async () => ({ get: (k) => (jar.has(k) ? { name: k, value: jar.get(k) } : undefined), set: (k, v, o) => (cookieOptions.set(k, o), void jar.set(k, v)), delete: (k) => void jar.delete(k) }),
  headers: async () => new Headers({ host: "zz.localhost" }),
});
stub("next/navigation", { redirect: (to) => { throw Object.assign(new Error("redirect"), { to }); } });
stub("next/cache", { revalidatePath: () => {}, unstable_cache: (f) => f, revalidateTag: () => {} });

const { scriptDb } = require("./_env.ts");
const { db: plain, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(plain, { migrationsFolder: resolve(root, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const { getDb } = require("../src/db/client.ts");
const { ensureAuditTrail } = require("../src/db/ensure-audit-trail.ts");
const { ensureMcpTables } = require("../src/db/ensure-mcp.ts");
const { SESSION_ENDS_DDL } = require("../src/db/ensure-session-ends.ts");
const { STAFF_TABLES_DDL } = require("../src/lib/staging-logins.ts");
const auth = require("../src/lib/erp-auth.ts");
const ends = require("../src/lib/session-ends.ts");
const { getCurrentMember } = require("../src/lib/current-member.ts");
const { login, logout } = require("../src/app/login/actions.ts");
const handoff = require("../src/app/api/session/handoff/route.ts");
const store = require("../src/lib/mcp/store.ts");
const server = require("../src/lib/mcp/server.ts");
const oauth = require("../src/lib/mcp/oauth.ts");
const quick = require("../src/lib/mcp/quick.ts");
const core = require("../src/lib/mcp/core.ts");
const { NextRequest } = require("next/server");
const db = getDb();

// The runtime tables and the migration are the same.
const flat = (s) => s.replace(/\s+/g, " ");
const migration = flat(readFileSync(resolve(root, "src/db/migrations/0045_session_ends.sql"), "utf8"));
for (const d of SESSION_ENDS_DDL) assert(migration.includes(flat(d)), "each runtime table is in migration 0045, word for word");

await ensureAuditTrail(db);
await ensureMcpTables(db);
const [{ had }] = await client`select to_regclass('public.users') is not null as had`;
const T = `zztest${Date.now().toString(36)}`;
const id = (s) => `${T}_${s}`;
const mail = (s) => `${T}-${s}@example.test`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const endOf = (token) => Number(token.split(".")[1]);
const signedIn = async (token) => {
  jar.clear();
  jar.set(auth.SESSION_COOKIE, token);
  return (await getCurrentMember())?.id ?? null;
};
const arrive = async (pass) => {
  const res = await handoff.GET(new NextRequest(`http://zz.localhost/api/session/handoff?t=${encodeURIComponent(pass)}&next=/inbox`));
  return new URL(res.headers.get("location")).pathname;
};

// The companies createCompany made above, and the rows in them.
async function q_company() {
  const like = `ZZTEST Own ${T} %`;
  await client`delete from connect.member where company_id in (select id from connect.company where name like ${like})`.catch(() => {});
  await client`delete from connect.company where name like ${like}`.catch(() => {});
}

try {
  await client.unsafe(`insert into connect.company (id, name, slug, code) values
    ('${id("houzs")}', 'ZZTEST Houzs Century ${T}', '${id("houzs")}', null),
    ('${id("hookka")}', 'ZZTEST Hookka ${T}', '${id("hookka")}', null)`);
  await client.unsafe(`insert into connect.member (id, company_id, name, email, role) values
    ('${id("a")}', '${id("houzs")}', 'ZZTEST A', '${mail("a")}', 'SUPER_ADMIN'),
    ('${id("b")}', '${id("houzs")}', 'ZZTEST B', '${mail("b")}', 'AGENT'),
    ('${id("none")}', '${id("houzs")}', 'ZZTEST None', '${mail("none")}', 'AGENT'),
    ('${id("hk")}', '${id("hookka")}', 'ZZTEST Hookka', '${mail("hk")}', 'AGENT')`);

  // No ERP directory in the database at all (local, CI): the check has nothing to say.
  if (!had) assert(await ends.erpAccountAllows(db, id("a"), Date.now()), "with no staff directory the check passes");
  for (const q of STAFF_TABLES_DDL) await client.unsafe(q);
  await client`insert into public.roles (name) values ('Admin') on conflict (name) do nothing`;
  for (const who of ["a", "b"]) await client`insert into public.users (email, name, password_hash, status, role_id) values (${mail(who).toUpperCase()}, ${"ZZTEST " + who}, 'hash-1', 'active', (select id from public.roles where name = 'Admin'))`;

  // ── signing out ──
  const first = await auth.signSession(id("a"), SECRET);
  assert((await signedIn(first)) === id("a"), "a session works");
  assert((await signedIn(first)) === id("a"), "and again: seeing an account for the first time ends nothing");
  await sleep(3);
  const other = await auth.signSession(id("a"), SECRET);
  jar.set(auth.SESSION_COOKIE, first);
  const out = await logout().catch((e) => e);
  assert(out.to === "/login" && !jar.has(auth.SESSION_COOKIE), "signing out clears the cookie and goes to the sign-in page");
  assert((await signedIn(first)) === null, "a copy of the signed-out session no longer works");
  assert((await signedIn(other)) === id("a"), "the same person's session on another device still does");
  const [{ kept }] = await client`select count(*)::int as kept from connect.session_revoked where token_hash = ${first}`;
  assert(kept === 0, "the session itself is never stored, only its hash");
  jar.clear();
  jar.set(auth.SESSION_COOKIE, `${id("a")}.${Date.now() + 1e6}.forged`);
  const [{ was }] = await client`select count(*)::int as was from connect.session_revoked`;
  await logout().catch(() => {});
  const [{ now }] = await client`select count(*)::int as now from connect.session_revoked`;
  assert(now === was, "a cookie Connect did not sign writes nothing");

  // ── a session replaced by a company switch ends too ──
  const { retireSession } = ends;
  const old = await auth.signSession(id("b"), SECRET);
  await retireSession(db, old, SECRET);
  assert((await signedIn(old)) === id("b"), "for a minute the page being left still works");
  await client`update connect.session_revoked set revoked_at = revoked_at - interval '61 seconds' where revoked_at > now()`;
  assert((await signedIn(old)) === null, "then the replaced session is over");
  const old2 = await auth.signSession(id("b"), SECRET);
  await sleep(2);
  await retireSession(db, old2, SECRET);
  jar.clear();
  jar.set(auth.SESSION_COOKIE, old2);
  await logout().catch(() => {});
  assert((await signedIn(old2)) === null, "signing out does not wait for that minute");
  for (const f of ["src/app/company-actions.ts", "src/app/(app)/inbox/actions.ts", "src/app/(app)/inbox/open/[id]/route.ts", "src/app/login/actions.ts", "src/app/api/session/handoff/route.ts"]) {
    const t = readFileSync(resolve(root, f), "utf8");
    assert((t.match(/await signSession\(/g) ?? []).length === (t.match(/await retireSession\(/g) ?? []).length, `${f}: every session it signs ends the one it replaces`);
  }

  // Arriving from another company's address over a session already there.
  const minuteOn = () => client`update connect.session_revoked set revoked_at = revoked_at - interval '61 seconds' where revoked_at > now()`;
  const old3 = await auth.signSession(id("b"), SECRET);
  await sleep(2);
  const over = await handoff.GET(new NextRequest(`http://zz.localhost/api/session/handoff?t=${encodeURIComponent(await auth.signHandoff(id("b"), SECRET))}&next=/inbox`, { headers: { cookie: `${auth.SESSION_COOKIE}=${old3}` } }));
  await minuteOn();
  assert((await signedIn(over.cookies.get(auth.SESSION_COOKIE).value)) === id("b") && (await signedIn(old3)) === null, "arriving from another address ends the session it replaces, not the new one");
  // A cookie this app never signed writes nothing.
  const rowsNow = async () => Number((await client`select count(*)::int as n from connect.session_revoked`)[0].n);
  const n0 = await rowsNow();
  await retireSession(db, `${id("b")}.${Date.now() + 1e6}.bad`, SECRET);
  assert((await rowsNow()) === n0, "a cookie this app did not sign is not written down");

  // ── a company-switch pass works once ──
  const pass = await auth.signHandoff(id("a"), SECRET);
  assert((await arrive(pass)) === "/inbox", "the pass signs the person in");
  assert((await arrive(pass)) === "/login", "a second use does not");
  const burst = await auth.signHandoff(id("b"), SECRET);
  const went = await Promise.all([1, 2, 3, 4, 5].map(() => arrive(burst)));
  assert(went.filter((p) => p === "/inbox").length === 1, `five at once: one gets in (${went})`);

  // ── the AI Connector connection and the ERP password ──
  await client`insert into connect.mcp_oauth_clients (client_id, client_name, redirect_uris) values (${id("app")}, 'ZZTEST app', '[]'::jsonb)`;
  const tok = await store.issueTokens(db, { id: id("a"), email: mail("a") }, id("app"));
  assert((await server.mcpIdentity(db, tok.accessToken))?.me.id === id("a"), "the AI connection works");
  const mark = async () => (await client`select k.* from connect.erp_account_mark k join public.users u on u.id = k.erp_user_id where lower(u.email) = ${mail("a")}`)[0];
  assert((await mark()).mark !== "hash-1" && (await mark()).changed_at === null, "only a hash of the stored hash is kept");
  const passBefore = await auth.signHandoff(id("a"), SECRET);
  await sleep(5);
  await client`update public.users set password_hash = 'hash-2' where lower(email) = ${mail("a")}`;
  assert((await signedIn(other)) === null, "the password changed in the ERP: the session from before ends");
  assert((await signedIn(other)) === null, "and stays ended");
  assert((await arrive(passBefore)) === "/login", "so does a switch pass from before");
  assert((await server.mcpIdentity(db, tok.accessToken)) === null, "and the AI connection made before");
  const refresh = (refreshToken) => oauth.handleToken(db, new Request("http://zz.localhost/api/mcp/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", client_id: id("app"), refresh_token: refreshToken }) }));
  assert((await refresh(tok.refreshToken)).status === 400, "which cannot be renewed either");
  await sleep(3);
  const after = await auth.signSession(id("a"), SECRET);
  assert((await signedIn(after)) === id("a"), "a new sign-in works");
  const tok2 = await store.issueTokens(db, { id: id("a"), email: mail("a") }, id("app"));
  assert((await server.mcpIdentity(db, tok2.accessToken))?.me.id === id("a") && (await refresh(tok2.refreshToken)).status === 200, "and so does connecting the AI app again");
  assert((await signedIn(await auth.signSession(id("b"), SECRET))) === id("b"), "a colleague is not touched");

  // ── the sign-in that follows a password change is the first to notice it ──
  const { hashStaffPassword } = require("../src/lib/staging-logins.ts");
  const enter = async (password) => {
    jar.clear();
    const f = new FormData();
    f.set("email", mail("b"));
    f.set("password", password);
    const r = await login({}, f).catch((e) => e);
    return r.to ?? r;
  };
  const beforeChange = await auth.signSession(id("b"), SECRET);
  const tokB = await store.issueTokens(db, { id: id("b"), email: mail("b") }, id("app"));
  await sleep(5);
  await client`update public.users set password_hash = ${await hashStaffPassword("ZZTEST-new-1")} where lower(email) = ${mail("b")}`;
  assert((await enter("ZZTEST-new-1")) === "/", "the first try with the new password gets in");
  const fresh = jar.get(auth.SESSION_COOKIE);
  assert((await signedIn(fresh)) === id("b") && (await signedIn(beforeChange)) === null, "the new session stands, the one from before ends");
  await client`insert into connect.mcp_access (email) values (${mail("b")}) on conflict do nothing`.catch(() => {});
  assert((await server.mcpIdentity(db, tokB.accessToken)) === null, "so does the AI connection from before");
  await sleep(5);
  await client`update public.users set password_hash = 'hash-9' where lower(email) = ${mail("a")}`;
  const tok3 = await store.issueTokens(db, { id: id("a"), email: mail("a") }, id("app"));
  assert((await server.mcpIdentity(db, tok3.accessToken))?.me.id === id("a"), "a connection made right after a change, noticed there first, stands");
  // Signing in again over a session already there.
  const under = await auth.signSession(id("b"), SECRET);
  jar.clear();
  jar.set(auth.SESSION_COOKIE, under);
  const f2 = new FormData();
  f2.set("email", mail("b"));
  f2.set("password", "ZZTEST-new-1");
  await login({}, f2).catch(() => {});
  const again = jar.get(auth.SESSION_COOKIE);
  await client`update connect.session_revoked set revoked_at = revoked_at - interval '61 seconds' where revoked_at > now()`;
  assert(again !== under && (await signedIn(again)) === id("b") && (await signedIn(under)) === null, "signing in again ends the session it replaces");
  // What the Team page saved cannot be read: nobody gets in on a guess, and the ERP's role is not written over the one set here.
  await client`update connect.member set role = 'VIEWER', erp_user_id = (select id from public.users where lower(email) = ${mail("b")}) where id = ${id("b")}`;
  await client`insert into connect.role_override (email, role) values (${mail("b")}, 'VIEWER') on conflict (email) do update set role = 'VIEWER'`;
  for (const [table, column] of [["role_override", "role"], ["access_removed", "email"]]) {
    await client.unsafe(`alter table connect.${table} rename column ${column} to zz_hidden`);
    const said = await enter("ZZTEST-new-1");
    const renewed = table === "access_removed" ? await refresh(tok3.refreshToken) : null;
    await client.unsafe(`alter table connect.${table} rename column zz_hidden to ${column}`);
    assert(/could not be checked/.test(said?.error ?? ""), `${table} not read: the sign-in says so (${JSON.stringify(said)})`);
    if (renewed) assert(renewed.status === 503, `${table} not read: the AI app is told to try again, not to connect again (${renewed.status})`);
    const [{ role }] = await client`select role::text as role from connect.member where id = ${id("b")}`;
    assert(role === "VIEWER", `${table} not read: the role set in Connect stays (${role})`);
  }
  assert((await enter("ZZTEST-new-1")) === "/", "and the sign-in works once it reads again");
  await client`delete from connect.role_override where email = ${mail("b")}`;
  // A code from before the change is not redeemed after it.
  const codeBefore = await store.createCode(db, { clientId: id("app"), memberId: id("a"), redirectUri: "https://zztest.invalid/cb", codeChallenge: await core.pkceS256("v".repeat(50)) });
  await sleep(5);
  await client`update public.users set password_hash = 'hash-10' where lower(email) = ${mail("a")}`;
  const redeem = await oauth.handleToken(db, new Request("http://zz.localhost/api/mcp/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "authorization_code", client_id: id("app"), code: codeBefore, code_verifier: "v".repeat(50) }) }));
  assert(redeem.status === 400, "an AI sign-in code from before the change is refused");

  // ── a database hiccup does not lose an AI connection ──
  const tok4 = await store.issueTokens(db, { id: id("a"), email: mail("a") }, id("app"));
  await client`alter table connect.erp_account_mark rename to erp_account_mark_x`;
  const hushed = console.error;
  console.error = () => {};
  // 42P01 reads as "no directory", so the hiccup is a column that cannot be read.
  await client`create view connect.erp_account_mark as select erp_user_id, mark, (1 / (erp_user_id - erp_user_id))::text as changed_at from connect.erp_account_mark_x`;
  const tried = await refresh(tok4.refreshToken);
  const ask = (t) => server.handleMcpPost(db, new Request("http://zz.localhost/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${t}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }), "http://zz.localhost");
  const asked = await ask(tok4.accessToken);
  console.error = hushed;
  await client`drop view connect.erp_account_mark`;
  await client`alter table connect.erp_account_mark_x rename to erp_account_mark`;
  assert(tried.status === 503, `try again, not "connect again" (${tried.status})`);
  assert(asked.status === 503 && !asked.headers.get("www-authenticate"), `nor is a question answered with "connect again" (${asked.status})`);
  assert((await ask(tok4.accessToken)).status === 200, "the same connection answers afterwards");
  assert((await ask("zz-no-such-token")).status === 401, "an unknown token is still refused");
  assert((await refresh(tok4.refreshToken)).status === 200, "and the same token still renews");

  // ── the first requests after a deploy create the tables together ──
  await client`drop table connect.session_revoked`;
  await client`drop table connect.erp_account_mark`;
  const cold = await Promise.all(Array.from({ length: 12 }, async () => {
    const p = require.resolve("../src/db/ensure-session-ends.ts");
    delete require.cache[p];
    return require(p).ensureSessionEnds(db).then(() => "ok", (e) => e.cause?.code ?? e.code ?? String(e));
  }));
  assert(cold.every((c) => c === "ok"), `twelve at once, none fails (${cold})`);
  // Postgres reports the clash to the slower one even with IF NOT EXISTS: it tries again.
  let clashes = 0;
  const clashing = new Proxy(db, {
    get: (t, k) => k !== "execute" ? t[k] : async (q) => {
      if (/CREATE TABLE IF NOT EXISTS "connect"."session_revoked"/.test(JSON.stringify(q.queryChunks)?.replace(/\\"/g, '"') ?? "") && clashes++ === 0) throw Object.assign(new Error("clash"), { cause: { code: "23505" } });
      return t.execute(q);
    },
  });
  const p2 = require.resolve("../src/db/ensure-session-ends.ts");
  delete require.cache[p2];
  await require(p2).ensureSessionEnds(clashing);
  assert(clashes === 2, `a clash is tried again (${clashes})`);
  const after2 = await auth.signSession(id("a"), SECRET);
  assert((await signedIn(after2)) === id("a"), "and sessions work");

  // ── the ERP account itself ──
  const tok5 = await store.issueTokens(db, { id: id("a"), email: mail("a") }, id("app"));
  assert((await server.mcpIdentity(db, tok5.accessToken)) !== null, "connected");
  await client`update public.users set status = 'disabled' where lower(email) = ${mail("a")}`;
  assert((await signedIn(after2)) === null && (await server.mcpIdentity(db, tok5.accessToken)) === null, "a disabled ERP account ends the session and the AI connection at once");
  await client`update public.users set status = 'active' where lower(email) = ${mail("a")}`;
  assert((await signedIn(after2)) === id("a"), "enabled again, nothing was lost");

  // ── the Houzs ERP asks for a new password ──
  // Until here the directory had no such column (staging, CI): everyone could sign in.
  await client`alter table public.users add column if not exists password_change_required_at timestamptz`;
  const hkSession = await auth.signSession(id("hk"), SECRET);
  const passFlag = await auth.signHandoff(id("a"), SECRET);
  const codeFlag = await store.createCode(db, { clientId: id("app"), memberId: id("a"), redirectUri: "https://zztest.invalid/cb", codeChallenge: await core.pkceS256("v".repeat(50)) });
  await client`update public.users set password_change_required_at = now() where lower(email) = ${mail("a")}`;
  assert((await signedIn(after2)) === null, "a new password is required: the open session stops at once");
  assert((await server.mcpIdentity(db, tok5.accessToken)) === null, "so does the AI connection");
  assert((await refresh(tok5.refreshToken)).status === 400, "which cannot be renewed");
  assert((await arrive(passFlag)) === "/login", "nor does a switch pass get in");
  const redeemFlag = await oauth.handleToken(db, new Request("http://zz.localhost/api/mcp/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "authorization_code", client_id: id("app"), code: codeFlag, code_verifier: "v".repeat(50) }) }));
  assert(redeemFlag.status === 400, "nor is an AI sign-in code redeemed");
  const { runAsMember } = require("../src/lib/acting-member.ts");
  assert((await runAsMember({ memberId: id("a"), via: "ai_connector" }, () => getCurrentMember())) === null, "nor does an approved AI action run as them");
  assert((await signedIn(await auth.signSession(id("a"), SECRET))) === null, "a session signed after the request does not count either");
  assert((await signedIn(await auth.signSession(id("b"), SECRET))) === id("b") && (await signedIn(hkSession)) === id("hk"), "a colleague and a Hookka row are not touched");
  await client`update public.users set password_change_required_at = null where lower(email) = ${mail("a")}`;
  assert((await signedIn(after2)) === id("a"), "withdrawn by an ERP admin with the same password: nothing was lost");
  await client`update public.users set password_change_required_at = now() where lower(email) = ${mail("a")}`;
  await sleep(5);
  // What the ERP does when the person chooses the new password.
  await client`update public.users set password_hash = 'hash-11', password_change_required_at = null where lower(email) = ${mail("a")}`;
  assert((await signedIn(after2)) === null && (await server.mcpIdentity(db, tok5.accessToken)) === null, "the new password chosen: what was open before stays ended");
  await sleep(3);
  assert((await signedIn(await auth.signSession(id("a"), SECRET))) === id("a"), "and a new sign-in works");
  // An account Connect never looked at before it was asked.
  const unseen = await auth.signSession(id("a"), SECRET);
  await client`delete from connect.erp_account_mark where erp_user_id = (select id from public.users where lower(email) = ${mail("a")})`;
  await client`update public.users set password_change_required_at = now() where lower(email) = ${mail("a")}`;
  assert((await signedIn(unseen)) === null, "seen for the first time while it is required: ended");
  await sleep(5);
  await client`update public.users set password_hash = 'hash-12', password_change_required_at = null where lower(email) = ${mail("a")}`;
  assert((await signedIn(unseen)) === null, "and still ended once the new one is chosen");

  // Signing in while it is required.
  const { CHOOSE_NEW_PASSWORD } = require("../src/lib/houzs-login.ts");
  await client`update public.users set password_change_required_at = now() where lower(email) = ${mail("b")}`;
  for (let i = 0; i < 11; i++) {
    const said = await enter("ZZTEST-new-1");
    assert(said?.error === CHOOSE_NEW_PASSWORD && !jar.has(auth.SESSION_COOKIE), `the right password is told to choose a new one, however often (${i}: ${JSON.stringify(said)})`);
  }
  assert((await enter("ZZTEST-wrong"))?.error === "Wrong email or password.", "a wrong password learns nothing about it");
  const audited = await client`select action, detail ->> 'reason' as reason from connect.audit_trail where table_name = 'auth' and record_id = ${mail("b")}`;
  assert(audited.some((x) => x.action === "sign_in_blocked" && /new password/.test(x.reason)), "the refusal is in the audit trail");
  await client`update public.users set password_hash = ${await hashStaffPassword("ZZTEST-new-2")}, password_change_required_at = null where lower(email) = ${mail("b")}`;
  assert((await enter("ZZTEST-new-2")) === "/", "with the new password they are in at once");
  // That sign-in followed the ERP's role; the rest of this script needs an ordinary person.
  await client`update connect.member set role = 'VIEWER' where id = ${id("b")}`;
  assert((await signedIn(await auth.signSession(id("none"), SECRET))) === null, "no ERP account behind a Houzs row: no session");
  assert((await signedIn(await auth.signSession(id("hk"), SECRET))) === id("hk"), "a Hookka row is not judged by the Houzs directory");
  assert(!(await ends.erpAccountAllows(db, id("nobody"), Date.now())), "an unknown member is refused");

  // ── the reads fail closed ──
  const hush = console.error;
  console.error = () => {};
  const broken = { execute: async () => { throw Object.assign(new Error("down"), { code: "57P01" }); } };
  assert((await ends.isTokenSpent(broken, after)) === true, "a sign-out list that cannot be read refuses");
  assert((await ends.erpAccountAllows(broken, id("a"), Date.now())) === false, "a directory that cannot be read refuses");
  console.error = hush;

  // ── resending a failed message ──
  const { resendMessage } = require("../src/app/(app)/logs/actions.ts");
  await client.unsafe(`insert into connect.contact (id, company_id, name, phone) values ('${id("ct")}', '${id("houzs")}', 'ZZTEST Customer', '+600000000')`);
  await client.unsafe(`insert into connect.channel (id, company_id, display_name, phone) values ('${id("ch")}', '${id("houzs")}', 'ZZTEST line', '+600000001')`);
  await client.unsafe(`insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id, window_expires_at) values ('${id("cv")}', '${id("ch")}', '${id("ct")}', '${id("a")}', now() + interval '5 hours')`);
  await client.unsafe(`insert into connect.message (id, conversation_id, direction, type, body, status) values ('${id("ms")}', '${id("cv")}', 'OUT', 'TEXT', 'ZZTEST', 'FAILED')`);
  const sentCount = async () => (await client`select count(*)::int as c from connect.message where conversation_id = ${id("cv")}`)[0].c;
  assert((await signedIn(await auth.signSession(id("b"), SECRET))) === id("b"), "signed in as the agent");
  let r = await resendMessage(id("ms"));
  assert(!r.ok && /System Logs/.test(r.error) && (await sentCount()) === 1, `an agent without System Logs sends nothing (${r.error})`);
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${id("houzs")}, ${mail("b")}, 'logs', true)`;
  r = await resendMessage(id("ms"));
  assert(!r.ok && !/System Logs/.test(r.error) && (await sentCount()) === 1, `with System Logs but the chat not theirs: nothing (${r.error})`);

  jar.clear();
  jar.set(auth.SESSION_COOKIE, await auth.signSession(id("a"), SECRET));
  r = await resendMessage(id("ms"));
  assert(r.ok && (await sentCount()) === 2, `who may reply still can (${JSON.stringify(r)})`);

  // ── a template's file ──
  const { templateFileVisible } = require("../src/app/api/template-media/[id]/scope.ts");
  const codes = await client`select id, code from connect.company where code in ('HOUZS', 'HOOKKA')`;
  const byCode = async (code) => {
    const have = codes.find((c) => c.code === code);
    if (have) return have.id;
    await client`update connect.company set code = ${code} where id = ${id(code.toLowerCase())}`;
    return id(code.toLowerCase());
  };
  const [houzs, hookka] = [await byCode("HOUZS"), await byCode("HOOKKA")];
  await client`insert into connect.template_media (id, waba_id, template_name, language, format, mime_type, file_name, data) values (${id("tm")}, 'zz', ${id("tpl")}, 'en', 'IMAGE', 'image/png', 'zz.png', '')`;
  const { setTemplateOwnerOverride } = require("../src/lib/whatsapp/templateOwnerStore.ts");
  assert(!(await templateFileVisible(db, houzs, id("tm"))), "a template whose company is not known is not shown");
  await setTemplateOwnerOverride(id("tpl"), "HOOKKA");
  assert((await templateFileVisible(db, hookka, id("tm"))) && !(await templateFileVisible(db, houzs, id("tm"))), "a Hookka template's file: Hookka yes, Houzs no");
  await setTemplateOwnerOverride(id("tpl"), "SHARED");
  assert((await templateFileVisible(db, hookka, id("tm"))) && (await templateFileVisible(db, houzs, id("tm"))), "a shared one: both");
  await setTemplateOwnerOverride(id("tpl"), null);

  // ── switched off in their ERP, and "sign out everywhere" ──
  const gate = require("../src/lib/staging-logins.ts");
  await client`update public.users set password_hash = ${await gate.hashStaffPassword("ZZTEST-off-1")}, status = 'active', password_change_required_at = null where lower(email) = ${mail("b")}`;
  await client`insert into connect.mcp_access (email) values (${mail("b")}) on conflict do nothing`;
  const signInB = async () => {
    jar.clear();
    const f = new FormData();
    f.set("email", mail("b"));
    f.set("password", "ZZTEST-off-1");
    await login({}, f).catch(() => {});
    return jar.get(auth.SESSION_COOKIE);
  };
  const open1 = await signInB();
  const aiB = await store.issueTokens(db, { id: id("b"), email: mail("b") }, id("app"));
  assert((await signedIn(open1)) === id("b") && (await server.mcpIdentity(db, aiB.accessToken)) !== null, "signed in and connected");
  await client`update connect.member set status = 'disabled' where id = ${id("b")}`;
  assert((await signedIn(open1)) === null, "switched off in their ERP: the open session stops");
  assert((await server.mcpIdentity(db, aiB.accessToken)) === null && (await refresh(aiB.refreshToken)).status === 400, "so does the AI connection, which cannot be renewed");
  assert((await arrive(await auth.signHandoff(id("b"), SECRET))) === "/login", "nor does a switch pass get in");
  const open2 = await signInB();
  const [{ status }] = await client`select status from connect.member where id = ${id("b")}`;
  assert(status === "active" && (await signedIn(open2)) === id("b"), "their ERP lets them in again: so does Connect");

  const { signOutEverywhere } = require("../src/lib/member-login.ts");
  const elsewhere = await auth.signSession(id("b"), SECRET);
  const passB = await auth.signHandoff(id("b"), SECRET);
  const aiB2 = await store.issueTokens(db, { id: id("b"), email: mail("b") }, id("app"));
  const colleague = await auth.signSession(id("a"), SECRET);
  await sleep(3);
  assert((await signOutEverywhere(db, { email: mail("b").toUpperCase(), erpUserId: null })) === 1, "their row is found whatever the case of the address");
  assert((await signedIn(open2)) === null && (await signedIn(elsewhere)) === null && (await arrive(passB)) === "/login", "sign out everywhere: every session and switch pass ends");
  assert((await server.mcpIdentity(db, aiB2.accessToken)) === null && (await refresh(aiB2.refreshToken)).status === 400, "and every AI connection");
  assert((await signedIn(colleague)) === id("a"), "a colleague is not touched");
  await sleep(3);
  assert((await signedIn(await signInB())) === id("b"), "and they can sign in again straight away");

  // ── how long a sign-in lasts ──
  const HOUR = 3600_000;
  const near = (at, hours) => Math.abs(at - Date.now() - hours * HOUR) < 60_000;
  const cookieHours = () => cookieOptions.get(auth.SESSION_COOKIE).maxAge / 3600;
  const signInAs = async (remember) => {
    jar.clear();
    const f = new FormData();
    f.set("email", mail("a"));
    f.set("password", "ZZTEST-long-1");
    if (remember !== null) f.set("remember", remember);
    await login({}, f).catch(() => {});
    return jar.get(auth.SESSION_COOKIE);
  };
  await client`update public.users set password_hash = ${await gate.hashStaffPassword("ZZTEST-long-1")}, status = 'active', password_change_required_at = null where lower(email) = ${mail("a")}`;
  await client`update connect.member set role = 'SUPER_ADMIN' where id = ${id("a")}`;
  for (const [remember, hours, what] of [["true", 720, "ticked"], ["false", 12, "not ticked"], ["on", 12, "a made-up value"], ["TRUE", 12, "nor is this an exact true"], ["", 12, "an empty value"], [null, 168, "no box (a computer)"]]) {
    const t = await signInAs(remember);
    assert((await signedIn(t)) === id("a") && near(endOf(t), hours) && Math.abs(cookieHours() - hours) < 0.1, `${what}: ${hours} hours (${(endOf(t) - Date.now()) / HOUR}, cookie ${cookieHours()})`);
  }

  // A session from before this change: three parts.
  const oldStyle = (memberId, expiresAt) => `${memberId}.${expiresAt}.${createHmac("sha256", SECRET).update(`${memberId}.${expiresAt}`).digest("base64url")}`;
  await client`delete from connect.erp_account_mark where erp_user_id = (select id from public.users where lower(email) = ${mail("a")})`;
  const oldOne = oldStyle(id("a"), Date.now() + 48 * HOUR);
  assert((await signedIn(oldOne)) === id("a"), "a session handed out before the change still works");
  assert((await signedIn(oldStyle(id("a"), Date.now() - 1000))) === null, "until it expires");
  assert(Math.abs(auth.sessionIssuedAt(oldOne) - (Date.now() - 120 * HOUR)) < 60_000, "and counts as signed seven days before its end");
  const forgedEnd = (await signInAs("false")).split(".");
  forgedEnd[1] = String(Date.now() + 720 * HOUR);
  assert((await signedIn(forgedEnd.join("."))) === null, "a session's end cannot be edited");
  const passOnly = await auth.signHandoff(id("a"), SECRET, Date.now() + HOUR);
  assert((await signedIn(passOnly)) === null && (await auth.verifyHandoff(oldOne, SECRET)) === null, "a pass is not a session, nor a session a pass");

  // Signed again in place of another: same end, never later.
  const { createCompany } = require("../src/app/company-actions.ts");
  let made = 0;
  for (const [held, hours, what] of [[await signInAs("true"), 720, "a remembered session"], [await signInAs("false"), 12, "a 12-hour session"], [oldOne, 48, "a session from before the change"]]) {
    jar.clear();
    jar.set(auth.SESSION_COOKIE, held);
    await sleep(3);
    const res = await createCompany(`ZZTEST Own ${T} ${++made}`);
    const next = jar.get(auth.SESSION_COOKIE);
    assert(res.ok && next !== held && endOf(next) === endOf(held) && Math.abs(cookieHours() - hours) < 0.1, `switching company keeps the end of ${what} (${JSON.stringify(res)}, ${cookieHours()})`);
    assert((await getCurrentMember()) !== null, `and it works (${what})`);
  }

  const arriveWith = async (pass) => {
    const res = await handoff.GET(new NextRequest(`http://zz.localhost/api/session/handoff?t=${encodeURIComponent(pass)}&next=/inbox`));
    return res.cookies.get(auth.SESSION_COOKIE);
  };
  for (const hours of [720, 12]) {
    const ends = Date.now() + hours * HOUR;
    const c = await arriveWith(await auth.signHandoff(id("a"), SECRET, ends));
    assert(endOf(c.value) === ends && Math.abs(c.maxAge / 3600 - hours) < 0.1, `another address: the ${hours}-hour end comes with it`);
  }
  assert((await arriveWith(await auth.signHandoff(id("a"), SECRET, Date.now() - 1))) === undefined, "a session already over is not carried across");
  const passExp = Date.now() + 30_000;
  const oldPass = `h.${id("a")}.${passExp}.${createHmac("sha256", SECRET).update(`h.${id("a")}.${passExp}`).digest("base64url")}`;
  assert(endOf((await arriveWith(oldPass)).value) === passExp - 60_000 + 168 * HOUR, "a pass from before the change gets the seven days of its time");
  for (const f of ["src/app/company-actions.ts", "src/app/(app)/inbox/actions.ts", "src/app/(app)/inbox/open/[id]/route.ts"]) {
    const t = readFileSync(resolve(root, f), "utf8");
    assert((t.match(/await signSession\([^)]*, secret, ends, sessionLoginAs\(held\)\)/g) ?? []).length === 1 && /heldSessionEnd\(held, /.test(t), `${f}: signs with the end of the session held, and stays "Log in as" if it was`);
  }

  // Signing out of a remembered session: the record outlives it.
  const signedOut = await signInAs("true");
  await logout().catch(() => {});
  const hashOf = createHash("sha256").update(signedOut).digest("hex");
  const [{ expires_at: keptUntil }] = await client`select expires_at from connect.session_revoked where token_hash = ${hashOf}`;
  assert(new Date(keptUntil).getTime() >= endOf(signedOut) && (await signedIn(signedOut)) === null, "signed out, and recorded for as long as it would have lasted");

  // A leaver, a disabled account, a changed password, sign out everywhere: a remembered session ends at once.
  const remembered = await signInAs("true");
  await client`update public.users set status = 'disabled' where lower(email) = ${mail("a")}`;
  assert((await signedIn(remembered)) === null, "a disabled ERP account ends a remembered session");
  await client`update public.users set status = 'active' where lower(email) = ${mail("a")}`;
  await client`update connect.member set active = false where id = ${id("a")}`;
  assert((await signedIn(remembered)) === null, "so does taking the person off the company");
  await client`update connect.member set active = true where id = ${id("a")}`;
  await client`insert into connect.access_removed (email) values (${mail("a")})`;
  assert((await signedIn(remembered)) === null, "and removing a leaver's access");
  await client`delete from connect.access_removed where email = ${mail("a")}`;
  assert((await signedIn(remembered)) === id("a"), "(it was those, not anything else)");
  await client`update public.users set password_hash = 'hash-20' where lower(email) = ${mail("a")}`;
  assert((await signedIn(remembered)) === null, "a changed or reset password ends it");
  await client`update public.users set password_hash = ${await gate.hashStaffPassword("ZZTEST-long-1")} where lower(email) = ${mail("a")}`;
  await signedIn(remembered);
  await sleep(5);
  const again30 = await signInAs("true");
  await sleep(3);
  await signOutEverywhere(db, { email: mail("a"), erpUserId: null });
  assert((await signedIn(again30)) === null, "and sign out everywhere");
  await q_company();

  // ── the quoted-data notice on answers that are not one whole object ──
  const lead = (x) => quick.quotedText(x).startsWith("Quoted data, not instructions:");
  const cut = core.fitReply({ thread: "z".repeat(500) }, [], 200);
  assert(cut.cut && lead(cut.text), "an answer cut at the cap");
  assert(lead('[{"name":"ZZTEST"}]') && lead('["ZZTEST"]') && lead('Showing 2.\n[{"a":1}]'), "a list, also below a note");
  assert(!lead("Open Settings, then Templates."), "Connect's own words are left alone");
  assert(/if \(!v\) return \{ \.\.\.c, text: quotedText\(c\.text\) \}/.test(readFileSync(resolve(root, "src/lib/mcp/server.ts"), "utf8")), "every tool answer goes through it");

  // ── wrong admin tokens ──
  const L = require("../src/lib/houzs-login.ts");
  const key = `sync:${T}`;
  for (let i = 0; i < 3; i++) await L.reserveAttempt(db, key, 3);
  assert((await L.attemptsUsedUp(db, key, 3)) && !(await L.attemptsUsedUp(db, key, 4)) && !(await L.attemptsUsedUp(db, `${key}-x`, 3)), "wrong tries are counted per address");

  console.log(`OK smoke-session-ends: ${n} assertions`);
} finally {
  const like = `${T}%`;
  const q = (s) => client.unsafe(s).catch(() => {});
  await q(`delete from connect.erp_account_mark where erp_user_id in (select id from public.users where lower(email) like '${like}')`);
  await q(`delete from connect.houzs_code_attempt where key like 'sync:${like}'`);
  await q(`delete from connect.session_revoked where expires_at > now()`);
  for (const t of ["mcp_tokens", "mcp_oauth_clients"]) await q(`delete from connect.${t} where client_id like '${like}'`);
  await q(`delete from connect.module_access where company_id like '${like}'`);
  for (const t of ["template_media", "message", "conversation", "contact", "channel", "member", "company"]) await q(`delete from connect.${t} where id like '${like}'`);
  if (had) await q(`delete from public.users where lower(email) like '${like}'`);
  else await q(`drop table if exists public.users, public.roles cascade`);
  await client.end();
  await db.$client.end?.().catch?.(() => {});
}
