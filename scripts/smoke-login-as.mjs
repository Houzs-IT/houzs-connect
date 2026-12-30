// "Log in as" (owner request 2026-12-30, the same as in the Houzs ERP), end to end:
// a Super Admin opens Connect as somebody else for an hour, every change carries both
// names, they get no company they could not open themselves, and the way back needs no
// password. The app's own actions, real Postgres. Hookka is a stand-in. ZZTEST rows only.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-login-as.mjs

import { createRequire } from "node:module";
import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness({ env: { HOOKKA_LOGIN_URL: "https://hookka.example.test", HOOKKA_LOGIN_KEY: "zz" } });
const { check, done } = counter();
const { client, db, jar, id, mail, app } = h;
const { NextRequest } = createRequire(import.meta.url)("next/server");
const { STAFF_TABLES_DDL, hashStaffPassword } = app("src/lib/staging-logins.ts");
const { login, logout } = app("src/app/login/actions.ts");
const { logInAs, backToMyAccount } = app("src/app/login-as-actions.ts");
const { switchCompany } = app("src/app/company-actions.ts");
const { getCurrentMember } = app("src/lib/current-member.ts");
const { companyChoices } = app("src/lib/companies.ts");
const { pingPresence } = app("src/app/presence-actions.ts");
const { signOutAll } = app("src/app/(app)/settings/(center)/security/actions.ts");
const aiSettings = app("src/app/(app)/settings/(center)/ai-connector/actions.ts");
const aiDrafts = app("src/app/(app)/inbox/ai-draft-actions.ts");
const authorize = app("src/app/api/mcp/oauth/authorize/route.ts");
const handoff = app("src/app/api/session/handoff/route.ts");
const { actorLabel, auditActorOf } = app("src/lib/audit-trail.ts");
const { getDb } = app("src/db/client.ts");
const { signOutEverywhere } = app("src/lib/member-login.ts");
const { ONLY_THEY } = app("src/lib/own-only.ts");
const { SESSION_COOKIE, sessionExpiresAt, sessionLoginAs } = app("src/lib/erp-auth.ts");
await app("src/lib/mcp/store.ts").mcpDb(db);

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith("https://hookka.example.test")) return realFetch(url, opts);
  const b = JSON.parse(opts.body);
  return b.password === "zz-hookka" ? Response.json({ ok: true, user: { email: b.email, name: "ZZTEST person" } }) : Response.json({ error: "Wrong email or password" }, { status: 401 });
};

const [{ had }] = await client`select to_regclass('public.users') is not null as had`;
const HOUR = 3600_000;
const cookie = () => jar.get(SESSION_COOKIE) ?? null;
const hold = (token) => {
  jar.clear();
  if (token) jar.set(SESSION_COOKIE, token);
};
/** Sign in with a password; the session it got. */
const enter = async (key, password) => {
  jar.clear();
  const f = new FormData();
  f.set("email", mail(key));
  f.set("password", password);
  const r = await login({}, f).catch((e) => {
    if (!e.to) throw e;
  });
  if (r?.error) throw new Error(`${key} could not sign in: ${r.error}`);
  return cookie();
};
const who = async (token = cookie()) => {
  hold(token);
  return getCurrentMember();
};
const at = async (token) => (await who(token))?.id ?? null;
const choices = async () => (await companyChoices(db, await getCurrentMember())).map((c) => c.id).filter((x) => x.startsWith(h.T)).sort().join();
const all = (...keys) => keys.map(id).sort().join();
const go = async (key) => {
  const f = new FormData();
  f.set("companyId", id(key));
  await switchCompany(f).catch((e) => {
    if (!e.to) throw e;
  });
  return at();
};
const person = async (key, role, companies, houzs) => {
  for (const c of companies) await client`insert into connect.member (id, company_id, name, email, role) values (${id(`${key}-${c}`)}, ${id(c)}, ${`ZZTEST ${key}`}, ${mail(key)}, ${role})`;
  if (houzs) await client`insert into public.users (email, name, password_hash, status, role_id) values (${mail(key)}, ${`ZZTEST ${key}`}, ${await hashStaffPassword("zz-houzs")}, 'active', (select id from public.roles where name = 'Agent'))`;
};
/** Follow a move to another address, as the browser does: a fresh cookie jar there. */
const arrive = async (url) => {
  const host = new URL(url).host;
  jar.clear();
  h.reqHeaders.host = host;
  const res = await handoff.GET(new NextRequest(url, { headers: { host } }));
  const got = res.cookies.get(SESSION_COOKIE)?.value ?? null;
  hold(got);
  return { to: new URL(res.headers.get("location")).pathname, got };
};

try {
  for (const ddl of STAFF_TABLES_DDL) await client.unsafe(ddl);
  await client`insert into public.roles (name) values ('Agent') on conflict do nothing`;
  await client`insert into connect.company (id, name, slug) values
    (${id("houzs")}, ${`ZZTEST Houzs Century ${h.T}`}, ${id("houzs")}),
    (${id("hookka")}, ${`ZZTEST Hookka ${h.T}`}, ${id("hookka")}),
    (${id("conts")}, ${`ZZTEST The Conts ${h.T}`}, ${id("conts")})`;
  await person("boss", "SUPER_ADMIN", ["houzs", "hookka"], true);
  await person("lim", "AGENT", ["houzs", "hookka", "conts"], true);
  await person("mei", "AGENT", ["hookka"], false);
  await person("tan", "AGENT", ["conts"], false);
  await person("left", "AGENT", ["houzs"], false);
  await person("admin", "ADMIN", ["houzs"], true);
  await person("hboss", "SUPER_ADMIN", ["hookka"], false);

  // ── who may, and as whom ──
  hold(null);
  check((await logInAs(mail("lim"))).ok === false, "nobody signed in: refused");
  await enter("admin", "zz-houzs");
  check(/Super Admin/.test((await logInAs(mail("lim"))).error ?? "") && (await at()) === id("admin-houzs"), "an admin may not");
  const boss = await enter("boss", "zz-houzs");
  const bossEnds = sessionExpiresAt(boss);
  for (const [key, words] of [["boss", /That is you/], ["nobody", /Not found/], ["left", /cannot use Connect/], ["tan", /cannot open this person's companies/]]) {
    const r = await logInAs(mail(key));
    check(!r.ok && words.test(r.error) && cookie() === boss, `not as ${key} (${JSON.stringify(r)})`);
  }
  process.env.STORE_REVIEW_EMAIL = mail("lim");
  check(/Not found/.test((await logInAs(mail("lim"))).error ?? ""), "nor as the store review account");
  delete process.env.STORE_REVIEW_EMAIL;
  await client`alter table connect.audit_trail rename column detail to detail_zz`;
  const quiet = console.error;
  console.error = () => {};
  const unrecorded = await logInAs(mail("lim"));
  console.error = quiet;
  await client`alter table connect.audit_trail rename column detail_zz to detail`;
  check(!unrecorded.ok && cookie() === boss, `not when it cannot be recorded (${JSON.stringify(unrecorded)})`);

  // ── as Lim ──
  const limOwn = await enter("lim", "zz-houzs");
  await client`update connect.member set last_seen_at = null where email = ${mail("lim")}`.catch(() => {});
  hold(boss);
  let r = await logInAs(` ${mail("lim").toUpperCase()} `);
  const asLim = cookie();
  let me = await who();
  check(r.ok && r.go === "/" && me?.id === id("lim-houzs") && me.role === "AGENT", `the session stands on their row, in the company I was in, with their role (${JSON.stringify(r)})`);
  check(me.loginAs?.memberId === id("boss-houzs") && me.loginAs.email === mail("boss"), "and knows who is behind it");
  const left = sessionExpiresAt(asLim) - Date.now();
  check(left > HOUR - 60_000 && left <= HOUR && me.loginAs.endsAtMs === sessionExpiresAt(asLim), "for one hour");
  check(sessionLoginAs(asLim).byEndsAtMs === bossEnds, "and remembers when my own session ends");
  check((await client`select count(*)::int as n from connect.session_revoked where token_hash = encode(sha256(convert_to(${boss}, 'UTF8')), 'hex')`)[0].n === 1, "my own session is put away, not left behind");
  const forged = asLim.replace(id("boss-houzs"), id("hboss-hookka"));
  check(forged !== asLim && (await at(forged)) === null, "a changed name behind it is refused");
  const plain = [...asLim.split(".").slice(0, 3), asLim.split(".")[5]].join(".");
  check((await at(plain)) === null, "nor can it be cut down to their own session");
  hold(asLim);
  check((await logInAs(mail("mei"))).error === ONLY_THEY, "not from one person to the next: go back first");

  // ── both names on every change ──
  await who(asLim);
  const mine = getDb();
  check(auditActorOf(mine)?.memberId === id("lim-houzs") && auditActorOf(mine)?.onBehalfOf?.email === mail("boss"), "the request writes as them, with my name beside it");
  await mine.insert(app("src/db/schema.ts").contact).values({ id: id("ct"), companyId: id("houzs"), name: "ZZTEST", phone: `60${Date.now()}` });
  const [wrote] = await client`select actor_kind, actor_name, actor_email, on_behalf_of, via from connect.audit_trail where record_id = ${id("ct")} and action = 'create'`;
  check(wrote?.actor_email === mail("lim") && wrote.on_behalf_of?.email === mail("boss"), `and the change history keeps both (${JSON.stringify(wrote)})`);
  check(actorLabel({ actorKind: wrote.actor_kind, actorName: wrote.actor_name, actorEmail: wrote.actor_email, onBehalfOf: wrote.on_behalf_of, via: wrote.via }) === "ZZTEST boss (logged in as ZZTEST lim)", "said in words");
  const [began] = await client`select actor_email, record_id, company_id, detail from connect.audit_trail where action = 'log_in_as' and record_id = ${id("lim-houzs")} order by at desc limit 1`;
  check(began?.actor_email === mail("boss") && began.company_id === id("houzs") && began.detail.email === mail("lim"), "so is the start of it");

  // ── Lim notices nothing ──
  await pingPresence("/inbox");
  check((await client`select last_seen_at from connect.member where id = ${id("lim-houzs")}`)[0].last_seen_at === null, "they do not show as online");
  check((await at(limOwn)) === id("lim-houzs") && (await who(limOwn)).loginAs === null, "their own session goes on, as their own");

  // ── what stays theirs ──
  hold(asLim);
  check((await signOutAll().catch((e) => e.to)) === "/settings/security" && (await at(limOwn)) === id("lim-houzs"), "signing them out everywhere");
  hold(asLim);
  check((await aiSettings.requestMcpAccess("zz")).error === ONLY_THEY && (await aiDrafts.approveAiAction(`aia_${"0".repeat(32)}`)).error === ONLY_THEY, "AI Connector settings and approvals");
  await client`insert into connect.mcp_clients (client_id, client_name, redirect_uris) values (${id("app")}, 'zztest', ${JSON.stringify(["https://claude.ai/api/mcp/auth_callback"])}::jsonb)`.catch(() => {});
  const form = new FormData();
  form.set("request", `mcpa_${"z".repeat(20)}`);
  form.set("decision", "allow");
  const said = await (await authorize.POST(new Request("http://zz.localhost/api/mcp/oauth/authorize", { method: "POST", body: form, headers: { host: "zz.localhost" } }))).text();
  check(/logged in as somebody else/.test(said), "connecting an AI app to their account");

  // ── only companies I may open myself ──
  hold(asLim);
  check((await choices()) === all("houzs", "hookka"), "they also have The Conts, I do not: it is not offered");
  check((await go("conts")) === id("lim-houzs"), "nor opened by a posted switch");
  const before = await client`select login_system, sessions_valid_after from connect.member where id = ${id("lim-hookka")}`;
  check((await go("hookka")) === id("lim-hookka") && (await getCurrentMember()).loginAs?.memberId === id("boss-houzs"), "a company we both have opens, still as them");
  check(sessionExpiresAt(cookie()) === sessionExpiresAt(asLim), "and ends when it would have");
  check(JSON.stringify(await client`select login_system, sessions_valid_after from connect.member where id = ${id("lim-hookka")}`) === JSON.stringify(before), "without counting as their own sign-in there");
  await client`update connect.member set active = false where id = ${id("boss-hookka")}`;
  check((await at()) === null, "I lose that company: the session in it ends");
  await client`update connect.member set active = true where id = ${id("boss-hookka")}`;

  // ── back ──
  hold(asLim);
  r = await backToMyAccount();
  me = await who();
  check(r.ok && r.go === "/settings/team" && me?.id === id("boss-houzs") && me.loginAs === null && me.role === "SUPER_ADMIN", `back to my own account (${JSON.stringify(r)})`);
  check(sessionExpiresAt(cookie()) === bossEnds, "which ends when it would have");
  check((await client`select count(*)::int as n from connect.audit_trail where action = 'log_in_as_ended' and actor_email = ${mail("boss")} and on_behalf_of is null`)[0].n === 1, "recorded as mine");
  check((await backToMyAccount()).ok === false && (await at()) === id("boss-houzs"), "there is nothing further back");

  // ── it ends with my own rights ──
  const again = async () => {
    await enter("boss", "zz-houzs");
    check((await logInAs(mail("lim"))).ok && (await at()) === id("lim-houzs"), "as them again");
    return cookie();
  };
  let s = await again();
  await client`update connect.member set role = 'ADMIN' where email = ${mail("boss")}`;
  check((await at(s)) === null, "no longer a Super Admin: over");
  await client`update connect.member set role = 'SUPER_ADMIN' where email = ${mail("boss")}`;
  await client`update connect.member set active = false where id = ${id("lim-houzs")}`;
  check((await at(s)) === null, "they lose their access: over");
  await client`update connect.member set active = true where id = ${id("lim-houzs")}`;
  await client`update public.users set status = 'disabled' where email = ${mail("lim")}`;
  check((await at(s)) === null, "their ERP account is switched off: over");
  await client`update public.users set status = 'active' where email = ${mail("lim")}`;
  check((await at(s)) === id("lim-houzs"), "(and it was those, nothing else)");
  await signOutEverywhere(db, { email: mail("boss"), erpUserId: null });
  check((await at(s)) === null, "I sign out everywhere: over");
  s = await again();
  await client`update public.users set password_hash = ${await hashStaffPassword("zz-other")} where email = ${mail("boss")}`;
  check((await at(s)) === null, "my password changes: over");
  await client`update public.users set password_hash = ${await hashStaffPassword("zz-houzs")} where email = ${mail("boss")}`;
  s = await again();
  await logout().catch(() => {});
  check(cookie() === null && (await at(s)) === null, "signing out ends it, for a copy of it too");

  // ── somebody whose company lives on another address ──
  h.reqHeaders.host = "localhost:3000";
  await enter("boss", "zz-houzs");
  r = await logInAs(mail("mei"));
  check(r.ok && r.go.startsWith("http://hookka.localhost:3000/api/session/handoff?t=") && cookie() === null, `moves to their company's address (${JSON.stringify(r).slice(0, 90)})`);
  const there = await arrive(r.go);
  me = await getCurrentMember();
  check(there.to === "/" && me?.id === id("mei-hookka") && me.loginAs?.memberId === id("boss-houzs"), "and arrives as them, with my name behind it: no Houzs ERP account needed for that");
  check((await client`select count(*)::int as n from connect.audit_trail where action = 'sign_in' and actor_email = ${mail("mei")}`)[0].n === 0, "never counted as a sign-in of theirs");
  check((await arrive(r.go)).got === null, "the pass works once");
  hold(there.got);
  r = await backToMyAccount();
  check(r.ok && r.go.startsWith("http://localhost:3000/api/session/handoff?t="), "the way back crosses over again");
  const home = await arrive(r.go);
  check(home.to === "/settings" && (await getCurrentMember())?.id === id("boss-houzs") && sessionLoginAs(home.got) === null, "to my own account at home");
  h.reqHeaders.host = "zz.localhost";
  await enter("boss", "zz-houzs");
  h.reqHeaders.host = "localhost:3000";
  check((await logInAs(mail("mei"), true)).go === "/" && (await at()) === id("mei-hookka"), "the phone app stays where it is");

  // ── a Hookka password still never leads into Houzs Century ──
  h.reqHeaders.host = "zz.localhost";
  await enter("hboss", "zz-hookka");
  r = await logInAs(mail("lim"));
  check(r.ok && (await at()) === id("lim-hookka") && (await choices()) === all("hookka"), "a Super Admin of Hookka alone gets their Hookka side only");
  check((await go("houzs")) === id("lim-hookka"), "and cannot switch to Houzs Century as them");
} finally {
  const like = `${h.T}%`;
  await client`delete from connect.mcp_clients where client_id like ${like}`.catch(() => {});
  await client`delete from connect.erp_account_mark where erp_user_id in (select id from public.users where email like ${like})`.catch(() => {});
  if (had) await client`delete from public.users where email like ${like}`.catch(() => {});
  else await client`drop table if exists public.users, public.roles cascade`.catch(() => {});
  await client`delete from connect.member where email like ${like}`.catch(() => {});
  await h.cleanup();
}
done("smoke-login-as");
