// Which ERP account signs somebody in (owner decision 2026-12-30), end to end:
// with an active Houzs ERP account, that one and nothing else, for every company
// ticked for them; with none, their own company's ERP (Hookka / Conts), for that
// company only. And the review of PR #277, M3: a Hookka password never leads into
// Houzs Century, not even when the person is given a Houzs ERP account later.
// The app's own sign-in, company switch and Team actions, real Postgres. Hookka and
// Conts are stand-ins. ZZTEST rows only, removed at the end.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-member-login.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness({
  env: { HOOKKA_LOGIN_URL: "https://hookka.example.test", HOOKKA_LOGIN_KEY: "zz", CONTS_LOGIN_URL: "https://conts.example.test", CONTS_LOGIN_KEY: "zz" },
});
const { check, done } = counter();
const { client, db, jar, id, mail } = h;
const { STAFF_TABLES_DDL, hashStaffPassword } = h.app("src/lib/staging-logins.ts");
const { login } = h.app("src/app/login/actions.ts");
const { switchCompany, createCompany } = h.app("src/app/company-actions.ts");
const { getCurrentMember } = h.app("src/lib/current-member.ts");
const { companyChoices } = h.app("src/lib/companies.ts");
const team = h.app("src/app/(app)/settings/(center)/team/actions.ts");
const { erpAccounts } = h.app("src/lib/access-accounts.ts");
const { theirsToSwitchOff } = h.app("src/lib/sync/other-erp-run.ts");
const ML = h.app("src/lib/member-login.ts");
const { SESSION_COOKIE } = h.app("src/lib/erp-auth.ts");
await h.app("src/lib/mcp/store.ts").mcpDb(db);

// Hookka and Conts: one right password each, whoever asks. Every question is counted.
const realFetch = globalThis.fetch;
const asked = [];
const contsPeople = [];
globalThis.fetch = async (url, opts) => {
  const erp = /^https:\/\/(hookka|conts)\.example\.test/.exec(String(url))?.[1];
  if (!erp) return realFetch(url, opts);
  if (String(url).endsWith("/api/connect/users")) return Response.json({ ok: true, users: erp === "conts" ? contsPeople.map((email) => ({ email, name: "ZZTEST", active: true })) : [] });
  const b = JSON.parse(opts.body);
  asked.push(`${erp}:${b.email}`);
  return b.password === `zz-${erp}` ? Response.json({ ok: true, user: { email: b.email, name: "ZZTEST person" } }) : Response.json({ error: "Wrong email or password" }, { status: 401 });
};

const [{ had }] = await client`select to_regclass('public.users') is not null as had`;
let cookie = null;
/** Sign in with this password; keeps the session it got. */
const enter = async (key, password) => {
  jar.clear();
  asked.length = 0;
  const f = new FormData();
  f.set("email", mail(key));
  f.set("password", password);
  const r = await login({}, f).catch((e) => {
    if (!e.to) throw e;
    return { in: true };
  });
  cookie = jar.get(SESSION_COOKIE) ?? null;
  return r;
};
/** The member row a session stands on, or null when it no longer counts. */
const standing = async (token = cookie) => {
  jar.clear();
  if (token) jar.set(SESSION_COOKIE, token);
  return (await getCurrentMember())?.id ?? null;
};
const choices = async (token = cookie) => {
  await standing(token);
  const me = await getCurrentMember();
  return me ? (await companyChoices(db, me)).map((c) => c.id).filter((x) => x.startsWith(h.T)).sort().join() : "signed out";
};
/** Switch company from the held session, as the top bar does. */
const go = async (key) => {
  await standing();
  const f = new FormData();
  f.set("companyId", id(key));
  await switchCompany(f).catch((e) => {
    if (!e.to) throw e;
  });
  cookie = jar.get(SESSION_COOKIE) ?? null;
  return standing();
};
const row = (key, company, extra = {}) =>
  client`insert into connect.member ${client({ id: id(`${key}-${company}`), company_id: id(company), name: `ZZTEST ${key}`, email: mail(key), role: "AGENT", status: extra.status ?? "active", login_system: extra.login_system ?? null })}`;
const account = async (key) =>
  client`insert into public.users (email, name, password_hash, status, role_id) values (${mail(key)}, ${`ZZTEST ${key}`}, ${await hashStaffPassword("zz-houzs")}, 'active', (select id from public.roles where name = 'Agent'))`;
const all = (...keys) => keys.map(id).sort().join();
const WRONG = "Wrong email or password.";

try {
  for (const ddl of STAFF_TABLES_DDL) await client.unsafe(ddl);
  await client`insert into public.roles (name) values ('Agent') on conflict do nothing`;
  // By name, as companyErp reads them: an ERP code is one company's only.
  await client`insert into connect.company (id, name, slug) values
    (${id("houzs")}, ${`ZZTEST Houzs Century ${h.T}`}, ${id("houzs")}),
    (${id("2990")}, ${`ZZTEST 2990 Home ${h.T}`}, ${id("2990")}),
    (${id("hookka")}, ${`ZZTEST Hookka ${h.T}`}, ${id("hookka")}),
    (${id("conts")}, ${`ZZTEST The Conts ${h.T}`}, ${id("conts")})`;

  // The first read creates the columns, so no request fails on a database without them.
  await client`alter table connect.member drop column if exists login_system, drop column if exists sessions_valid_after`;
  await ML.sessionCutOffs(db, [id("nobody")]);
  const cols = await client`select column_name from information_schema.columns where table_schema = 'connect' and table_name = 'member' and column_name in ('login_system', 'sessions_valid_after')`;
  check(cols.length === 2, "reading the cut-offs creates both columns");

  // ── a Conts person whose row still carries the old "Houzs ERP" mark, and no Houzs account ──
  await row("marked", "conts", { login_system: "houzs" });
  let r = await enter("marked", "zz-conts");
  check(r.in && (await standing()) === id("marked-conts"), `no Houzs ERP account: the Conts password signs in, whatever was marked before (${JSON.stringify(r)})`);
  check((await choices()) === all("conts"), "and opens The Conts only");
  check((await client`select login_system from connect.member where id = ${id("marked-conts")}`)[0].login_system === null, "the old mark is gone");
  check((await enter("marked", "zz-nope")).error === WRONG, "a wrong password does not");

  // ── somebody with both kinds of account ──
  for (const c of ["houzs", "2990", "hookka", "conts"]) await row("both", c);
  await account("both");
  r = await enter("both", "zz-houzs");
  check(r.in && (await standing()) !== null, `a Houzs ERP account signs in with its own password (${JSON.stringify(r)})`);
  check((await choices()) === all("houzs", "2990", "hookka", "conts"), "and reaches every company ticked for them");
  for (const c of ["hookka", "conts", "2990", "houzs", "hookka"]) check((await go(c)) === id(`both-${c}`), `switching to ${c} works, and the next page still knows them`);
  for (const host of ["zz.localhost", "hookka.localhost"]) {
    h.reqHeaders.host = host;
    r = await enter("both", "zz-hookka");
    check(r.error === WRONG && asked.length === 0, `their Hookka password does not, and Hookka is not even asked (${host})`);
  }
  h.reqHeaders.host = "zz.localhost";

  // ── a Hookka password never leads to Houzs Century ──
  await row("late", "hookka");
  await row("late", "houzs");
  r = await enter("late", "zz-hookka");
  check(r.in && (await standing()) === id("late-hookka") && (await choices()) === all("hookka"), "no Houzs ERP account yet: the Hookka password opens Hookka only, whatever else they hold");
  check((await go("houzs")) === id("late-hookka"), "a posted switch to Houzs Century changes nothing");
  await client`insert into connect.mcp_tokens (id, member_id, email, client_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at)
    values (${id("tok")}, ${id("late-hookka")}, ${mail("late")}, 'zztest-client', ${id("a")}, now() + interval '1 hour', ${id("r")}, now() + interval '1 day')`;
  const byHookka = cookie;
  await account("late");
  check((await standing(byHookka)) === null, "given a Houzs ERP account later: the session the Hookka password signed stops counting");
  check((await enter("late", "zz-hookka")).error === WRONG, "and the Hookka password no longer signs in");
  r = await enter("late", "zz-houzs");
  check(r.in && (await choices()) === all("houzs", "hookka"), "the Houzs ERP password does, for both companies");
  check((await go("hookka")) === id("late-hookka"), "Hookka included");
  const byHouzs = cookie;
  check((await standing(byHookka)) === null && (await standing(byHouzs)) === id("late-hookka"), "the old session stays ended beside the new one");
  check((await client`select revoked_at from connect.mcp_tokens where id = ${id("tok")}`)[0].revoked_at !== null, "and so does the AI app connected under the old password");

  // ── the Houzs ERP account is switched off ──
  await client`update public.users set status = 'disabled' where email = ${mail("late")}`;
  check((await standing(byHouzs)) === null, "their Houzs ERP account switched off: its session ends in Hookka too");
  check((await enter("late", "zz-houzs")).error === WRONG, "its password no longer signs in");
  r = await enter("late", "zz-hookka");
  check(r.in && (await choices()) === all("hookka"), "the Hookka password works again, for Hookka only");
  await client`update public.users set status = 'active' where email = ${mail("late")}`;
  check((await standing(byHouzs)) === null, "the ended session does not come back with the account");

  // ── switched off by Hookka ──
  await row("off", "houzs");
  await row("off", "hookka", { status: "disabled" });
  await account("off");
  r = await enter("off", "zz-houzs");
  check(r.in && (await choices()) === all("houzs"), "a company whose ERP switched them off is not opened by the Houzs ERP account");
  check((await client`select status from connect.member where id = ${id("off-hookka")}`)[0].status === "disabled", "and stays off");
  await h.member("super", "houzs", "SUPER_ADMIN");
  await account("super");
  for (const on of ["1", "0"]) {
    await h.as("super");
    const f = new FormData();
    for (const [k, v] of Object.entries({ email: mail("off"), name: "ZZTEST off", role: "AGENT", companyId: id("hookka"), on })) f.set(k, v);
    await team.toggleAccess(f);
  }
  await enter("off", "zz-houzs");
  check((await choices()) === all("houzs", "hookka"), "a Super Admin's new tick opens it again");
  // The daily staff list from Hookka / Conts.
  const planned = [{ id: id("both-hookka") }, { id: id("marked-conts") }];
  check((await theirsToSwitchOff(db, planned)).map((d) => d.id).join() === id("marked-conts"), "their ERP's daily list switches off its own people only, not who signs in with a Houzs ERP account");

  // ── creating a company ──
  await enter("super", "zz-houzs");
  const made = await createCompany(`ZZTEST Hookka Outlet ${h.T}`);
  cookie = jar.get(SESSION_COOKIE);
  const [there] = await client`select m.id from connect.member m join connect.company c on c.id = m.company_id where m.email = ${mail("super")} and c.name = ${`ZZTEST Hookka Outlet ${h.T}`}`;
  check(made.ok && !!there && (await standing()) === there.id, `a new company opens for who made it (${JSON.stringify(made)})`);

  // ── what an approval tells the admin ──
  contsPeople.push(mail("marked"));
  const co = [{ name: "The Conts", code: "THECONTS" }];
  let [a] = await erpAccounts(db, h.env, mail("marked"), co);
  check(a.erp === "Conts ERP" && a.found === true, "approved into The Conts without a Houzs ERP account: use the Conts password");
  [a] = await erpAccounts(db, h.env, mail("both"), co);
  check(a.erp === "Houzs ERP" && a.found === true, "with one: use the Houzs ERP password");
  [a] = await erpAccounts(db, h.env, mail("nobody"), co);
  check(a.erp === "Conts ERP" && a.found === false, "with neither: they need a Conts account");

  // ── an address the Houzs ERP changed ──
  await client`update connect.member set erp_user_id = (select id from public.users where email = ${mail("both")}), email = ${mail("before")} where id = ${id("both-2990")}`;
  check((await ML.houzsAccounts(db, [id("both-2990"), id("marked-conts")])).has(id("both-2990")), "found by the ERP's person number when the address differs");

  // ── what cannot be read ──
  const quiet = console.error;
  console.error = () => {};
  const broken = (code) => ({ execute: async () => { throw Object.assign(new Error("zztest"), { cause: { code } }); } });
  try {
    check((await ML.houzsAccounts(broken("57P01"), [id("both-houzs")])).failed === true, "a directory that cannot be read is said so");
    const none = await ML.houzsAccounts(broken("42P01"), [id("both-houzs")]);
    check(!none.failed && none.size === 0, "no directory at all: nobody has an account");
    const stopped = await theirsToSwitchOff(broken("57P01"), planned).catch((e) => e.message);
    check(/nothing was applied/.test(stopped), "then the daily staff list switches nobody off");
    check((await ML.sessionStillValidFor(broken("57P01"), id("both-houzs"), Date.now())) === false, "a cut-off that cannot be read refuses the session");
    check((await ML.sessionStillValidFor(broken("42703"), id("both-houzs"), Date.now())) === true, "a missing column does not");
    check((await ML.sessionStillValidFor(db, id("both-houzs"), null)) === false, "an unreadable issue time is refused");
    // The directory itself broken while somebody signs in with a Conts password.
    await client`alter table public.users rename column status to status_zz`;
    const said = await enter("marked", "zz-conts").catch((e) => ({ threw: String(e) }));
    await client`alter table public.users rename column status_zz to status`;
    check(!said.in && !cookie, `and nobody is signed in on a guess (${JSON.stringify(said)})`);
  } finally {
    console.error = quiet;
  }
} finally {
  const like = `${h.T}%`;
  await client`delete from connect.mcp_tokens where id like ${like}`.catch(() => {});
  await client`delete from connect.erp_account_mark where erp_user_id in (select id from public.users where email like ${like})`.catch(() => {});
  await client`delete from connect.houzs_code_attempt where key like ${`%${h.T}%`}`.catch(() => {});
  // Left behind, the tables would end the sessions of every later test that shares this database.
  if (had) await client`delete from public.users where email like ${like}`.catch(() => {});
  else await client`drop table if exists public.users, public.roles cascade`.catch(() => {});
  await client`delete from connect.member where email like ${like}`.catch(() => {});
  await client`delete from connect.company where name = ${`ZZTEST Hookka Outlet ${h.T}`}`.catch(() => {});
  await h.cleanup();
}
done("smoke-member-login");
