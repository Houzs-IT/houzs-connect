// Who may let whom in, and how often: password tries, access requests, approving
// somebody who is already here, removal, sign-out and the ERPs' "password changed".
// The app's own actions and routes, real Postgres. ZZTEST rows only.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-access-limits.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const KEY = "zztest-hookka-key-0123456789";
const h = await harness({ env: { HOOKKA_LOGIN_URL: "https://hookka.example.test", HOOKKA_LOGIN_KEY: KEY } });
const { check, done } = counter();
const { client, db } = h;
const limits = h.app("src/lib/houzs-login.ts");
const login = h.app("src/app/login/actions.ts");
const { submitAccessRequest } = h.app("src/app/login/request-actions.ts");
const access = h.app("src/app/(app)/settings/(center)/team/access-actions.ts");
const team = h.app("src/app/(app)/settings/(center)/team/actions.ts");
const roles = h.app("src/app/(app)/settings/(center)/roles/actions.ts");
const staging = h.app("src/app/(app)/settings/(center)/team/staging-login-actions.ts");
const store = h.app("src/lib/mcp/store.ts");
const ends = h.app("src/lib/session-ends.ts");
const { STAFF_TABLES_DDL } = h.app("src/lib/staging-logins.ts");
const auth = h.app("src/lib/erp-auth.ts");
const { POST: passwordChanged } = h.app("src/app/api/erp/password-changed/route.ts");
const ip = (n) => `zz-${h.T}-${n}`;
const request = (key, over = {}) => submitAccessRequest({ name: `ZZTEST ${key}`, email: h.mail(key), phone: "", department: "ZZ Sales", note: "", ...over });
const pendingId = async (key) => (await client`select id from connect.access_request where email = ${h.mail(key)} order by created_at desc limit 1`)[0]?.id;

let staffTableIsOurs = false;
try {
  await store.mcpDb(db);
  await h.company("a");
  await h.company("b");
  await client`insert into connect.company (id, name, slug, code) values (${h.id("hk")}, ${`ZZTEST Hookka ${h.T}`}, ${h.id("hk")}, 'HOOKKA') on conflict do nothing`;
  await h.member("super", "a", "SUPER_ADMIN");
  await h.member("admin", "a", "ADMIN");
  // Removing a person and editing roles sit behind the Settings pages.
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${h.id("a")}, ${h.mail("admin")}, 'settings', true)`;
  await h.member("sales", "a", "SALES");

  // ── password tries ──
  const who = h.mail("target");
  const burst = await Promise.all(Array.from({ length: 25 }, () => limits.takePasswordTry(db, who, ip(1))));
  check(burst.filter((x) => x === "ok").length === 10, "25 at once from one address: ten are checked");
  let let_ = 0;
  for (let i = 2; i < 40; i++) if ((await limits.takePasswordTry(db, who, ip(i))) === "ok") let_++;
  check(let_ === 20, "one email from many addresses: thirty in all");
  await client`insert into connect.audit_trail (table_name, action, record_id, actor_kind, actor_email, detail)
    values ('auth', 'sign_in', ${h.id("sales")}, 'member', ${who}, ${JSON.stringify({ ip: ip("desk") })}::jsonb)`;
  check((await limits.takePasswordTry(db, who, ip("desk"))) === "ok", "an address the person has signed in from is not stopped by other people's tries");
  const other = h.mail("careful");
  for (let i = 0; i < 40; i++) {
    if ((await limits.takePasswordTry(db, other, ip("office"))) !== "ok") check(false, "a right password is not a try");
    await limits.givePasswordTryBack(db, other, ip("office"));
  }

  // ── access requests ──
  h.reqHeaders["cf-connecting-ip"] = ip("form");
  const sent = await Promise.all(Array.from({ length: 14 }, (_x, i) => request(`r${i}`)));
  check(sent.filter((r) => r.ok).length === 10 && sent.some((r) => r.error === "rate"), "ten requests from one address, however fast they come");
  h.reqHeaders["cf-connecting-ip"] = ip("form2");
  await request("r-again");
  await request("r-again", { name: "ZZTEST Real Name", department: "ZZ Stock" });
  await request("r-again", { name: "ZZTEST Real Name", department: "ZZ Stock" });
  const [asked] = await client`select note, (select count(*)::int from connect.access_request where email = ${h.mail("r-again")}) as n from connect.access_request where email = ${h.mail("r-again")}`;
  check(asked.n === 1 && asked.note === "Asked again as ZZTEST Real Name, ZZ Stock", "asked again with other details: one request, both sets of details on it");

  // ── approving ──
  await h.as("super");
  await client`insert into connect.access_request (id, company_id, name, email, department) values (${h.id("req-admin")}, ${h.id("a")}, 'ZZTEST', ${h.mail("admin")}, 'ZZ')`;
  let r = await access.approveFinal(h.id("req-admin"), "VIEWER", [h.id("a")], false);
  check(!r.ok && /already has access/.test(r.error), "somebody already here is not changed without saying so");
  check((await client`select role::text from connect.member where id = ${h.id("admin")}`)[0].role === "ADMIN", "and keeps their role");
  r = await access.approveFinal(h.id("req-admin"), "MANAGER", [h.id("a")], true);
  check(r.ok, "with the box ticked it goes through");
  await client`update connect.member set role = 'ADMIN' where id = ${h.id("admin")}`;
  await client`delete from connect.role_override where email = ${h.mail("admin")}`;

  // ── somebody else who may approve ──
  await client`insert into connect.role_permission (company_id, role, capability, allowed) values (${h.id("a")}, 'ADMIN', 'approveFinal', true), (${h.id("a")}, 'ADMIN', 'manageSys', true)`;
  await h.as("admin");
  const id = await pendingId("r-again");
  r = await access.approveFinal(id, "AGENT", [h.id("a"), h.id("b")], false);
  check(!r.ok && /your own companies/.test(r.error), "only into companies they hold");
  r = await access.approveFinal(id, "AGENT", [h.id("a")], false);
  check(r.ok, "their own company is fine");
  r = await roles.setPermission("AGENT", "approveFinal", true);
  check(!r.ok && /Super Admin/.test(r.error), "the right to approve is handed on by a Super Admin only");
  check((await roles.setPermission("AGENT", "reports", true)).ok, "the other rights as before");

  // ── removal ends the AI approval ──
  await h.as("super");
  await store.grantAccess(db, h.mail("sales"), h.id("super"));
  const gone = await team.removeAccess(h.mail("sales"));
  check(gone.ok, `removed (${gone.error})`);
  check(!(await store.hasMcpAccess(db, h.mail("sales"), "SALES")), "the approval to connect an AI app goes with it");

  // ── sign-out that did not reach the server ──
  await h.as("super");
  await client`alter table connect.session_revoked rename to session_revoked_zz`;
  const away = await login.logout().catch((e) => e.to);
  await client`alter table connect.session_revoked_zz rename to session_revoked`;
  check(away === "/login?signout=unfinished" && !h.jar.size, "a sign-out that could not be saved says so, and the browser is signed out");
  await h.as("super");
  check((await login.logout().catch((e) => e.to)) === "/login", "a saved one goes to the sign-in page");

  // ── a check that cannot be read ──
  const sess = await auth.signSession(h.id("super"), "zztest-session-secret");
  await client`alter table connect.session_revoked rename column token_hash to token_hash_zz`;
  const unread = await ends.tokenState(db, sess);
  await client`alter table connect.session_revoked rename column token_hash_zz to token_hash`;
  check(unread === "unknown" && (await ends.tokenState(db, sess)) === "open", "a session that cannot be checked is not called ended");

  // ── the ERPs say a password changed ──
  await client`insert into connect.member (id, company_id, name, email, role) values (${h.id("hkman")}, ${h.id("hk")}, 'ZZTEST hk', ${h.mail("both")}, 'SALES'), (${h.id("hzman")}, ${h.id("a")}, 'ZZTEST hz', ${h.mail("both")}, 'SALES')`;
  const tell = (key, email) => passwordChanged(new Request("https://x/api/erp/password-changed", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ email }) }));
  check((await tell("wrong", h.mail("both"))).status === 401, "only an ERP's own key");
  check((await tell(KEY, h.mail("both"))).status === 200, "Hookka's key is taken");
  const marks = Object.fromEntries((await client`select id, sessions_valid_after from connect.member where email = ${h.mail("both")}`).map((x) => [x.id, x.sessions_valid_after]));
  check(marks[h.id("hkman")] && !marks[h.id("hzman")], "its own session ends, the Houzs one stays");

  // ── the answer to a request, told at sign-in ──
  // The Houzs ERP is asked first who has an account there, so the staff table is needed
  // from here on; every session check then reads it, hence the two accounts.
  staffTableIsOurs = !(await client`select to_regclass('public.users') as t`)[0].t;
  for (const ddl of STAFF_TABLES_DDL) await client.unsafe(ddl);
  await client`insert into public.roles (name) values ('Admin') on conflict do nothing`;
  for (const key of ["super", "admin"]) await client`insert into public.users (email, name, password_hash, role_id) values (${h.mail(key)}, 'ZZTEST', 'zz', (select id from public.roles where name = 'Admin'))`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) =>
    String(url).startsWith("https://hookka.example.test")
      ? new Response(JSON.stringify({ ok: true, user: { email: JSON.parse(opts.body).email, name: "ZZTEST asker" } }), { status: 200 })
      : realFetch(url, opts);
  const signIn = async (key) => {
    h.jar.clear();
    const form = new FormData();
    form.set("email", h.mail(key));
    form.set("password", "zz");
    try {
      return await login.login({}, form);
    } catch (e) {
      if (!e.to) throw e;
      return { to: e.to };
    }
  };
  const asks = (key) => client`insert into connect.access_request (id, company_id, name, email, department) values (${h.id(`req-${key}`)}, ${h.id("a")}, 'ZZTEST', ${h.mail(key)}, 'ZZ')`;
  const answerFlag = () => h.jar.has("hc_access_answer");
  h.reqHeaders.host = "hookka.localhost";
  h.reqHeaders["cf-connecting-ip"] = ip("asker");

  await asks("waits");
  r = await signIn("waits");
  check(r.answer?.status === "waiting" && !r.canRequest && !r.error, "waiting for an answer: sign-in says so");

  await asks("refused");
  await h.as("super");
  check((await access.rejectRequest(h.id("req-refused"), "ZZ wrong department")).ok, "refused");
  r = await signIn("refused");
  check(r.answer?.status === "refused" && r.answer.reason === "ZZ wrong department" && r.canRequest, "refused: sign-in says so, with the reason, and they may ask again");

  await client`insert into connect.access_removed (email, removed_at) values (${h.mail("back")}, now() - interval '1 hour')`;
  await client`insert into connect.access_request (id, company_id, name, email, status, created_at) values (${h.id("req-back-old")}, ${h.id("a")}, 'ZZTEST', ${h.mail("back")}, 'rejected', now() - interval '2 hours')`;
  r = await signIn("back");
  check(!r.answer && /was removed/.test(r.error), "removed: a request from before the removal is not its answer");
  await asks("back");
  r = await signIn("back");
  check(r.answer?.status === "waiting" && !r.error, "removed and asked again: told it is waiting");

  await asks("yes");
  await h.as("super");
  check((await access.approveFinal(h.id("req-yes"), "AGENT", [h.id("hk")], false)).ok, "approved");
  r = await signIn("yes");
  check(r.to === "/" && answerFlag(), "approved: the first sign-in after it goes in and says so");
  r = await signIn("yes");
  check(r.to === "/" && !answerFlag(), "and is not told again");
  await client`insert into connect.access_request (id, company_id, name, email, department) values (${h.id("req-more")}, ${h.id("a")}, 'ZZTEST', ${h.mail("yes")}, 'ZZ')`;
  await h.as("super");
  await access.rejectRequest(h.id("req-more"), "");
  r = await signIn("yes");
  check(r.to === "/" && answerFlag(), "refused while having access: told at the next sign-in");

  // Switching company while signed in is not a sign-in that told them anything.
  await client`insert into connect.access_request (id, company_id, name, email, department) values (${h.id("req-switch")}, ${h.id("a")}, 'ZZTEST', ${h.mail("yes")}, 'ZZ')`;
  await h.as("super");
  await access.rejectRequest(h.id("req-switch"), "");
  await client`insert into connect.audit_trail (table_name, action, record_id, actor_kind, actor_email, detail)
    values ('auth', 'sign_in', ${h.id("yes")}, 'member', ${h.mail("yes")}, jsonb_build_object('how', 'carried over'))`;
  r = await signIn("yes");
  check(r.to === "/" && answerFlag(), "switching company first does not use the answer up");

  // On another company's address, with only Hookka to go to.
  h.reqHeaders.host = "conts.localhost";
  await client`insert into connect.member (id, company_id, name, email, role) values (${h.id("away")}, ${h.id("hk")}, 'ZZTEST away', ${h.mail("away")}, 'SALES')`;
  await asks("away");
  await h.as("super");
  await access.rejectRequest(h.id("req-away"), "");
  r = await signIn("away");
  check(r.go?.includes("&answer=1"), "the address handed to the other site carries the answer flag");
  const { NextRequest } = h.require("next/server");
  const arrived = await h.app("src/app/api/session/handoff/route.ts").GET(new NextRequest(r.go));
  check(arrived.cookies.get("hc_access_answer")?.value === "1", "and arriving there keeps it");

  globalThis.fetch = realFetch;
  h.reqHeaders.host = "zz.localhost";

  // ── staging sign-ins ──
  await h.as("admin");
  h.env.CONNECT_STAGING = "1";
  r = await staging.createStagingLogin({ email: h.mail("super"), name: "ZZ", role: "ADMIN" });
  check(!r.ok && /Super Admin/.test(r.error), "a staging password of a Super Admin is set by a Super Admin");
  delete h.env.CONNECT_STAGING;
} finally {
  // Left behind, it would end the sessions of every later test that shares this database.
  if (staffTableIsOurs) await client`drop table if exists public.users`.catch(() => {});
  else await client`delete from public.users where email like ${`${h.T}%`}`.catch(() => {});
  await client`delete from connect.houzs_code_attempt where key like ${`%${h.T}%`}`.catch(() => {});
  await client`delete from connect.access_request where email like ${`${h.T}%`}`.catch(() => {});
  await client`delete from connect.access_removed where email like ${`${h.T}%`}`.catch(() => {});
  await client`delete from connect.role_override where email like ${`${h.T}%`}`.catch(() => {});
  await client`delete from connect.member where email like ${`${h.T}%`}`.catch(() => {});
  await h.cleanup();
}
done("smoke-access-limits");
