// Real-Postgres smoke: what a Super Admin closed on Team and Access is about a
// PERSON. The ERP changing their email, in any order, half way, twice at once or
// back again, never opens it. The app's own sync,
// checks and Team / Access actions run; only the cookie jar and redirect() are
// stand-ins. ZZTEST rows only, removed at the end.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-access-person.mjs

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";

registerCjs();
const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let n = 0;
const bad = [];
function assert(cond, msg) {
  n++;
  if (!cond) bad.push(msg);
}

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname)) throw new Error("Refusing a non-localhost database.");
process.env.WHATSAPP_MODE = "DEMO";
const SECRET = "zztest-session-secret";
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url, SESSION_SECRET: SECRET, WHATSAPP_MODE: "DEMO" } };

const jar = new Map();
const stub = (name, exports) => {
  const path = require.resolve(name);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};
stub("next/headers", {
  cookies: async () => ({ get: (k) => (jar.has(k) ? { name: k, value: jar.get(k) } : undefined), set: (k, v) => void jar.set(k, v), delete: (k) => void jar.delete(k) }),
  headers: async () => new Headers({ host: "zz.localhost" }),
});
stub("next/navigation", { redirect: (to) => { throw Object.assign(new Error("redirect"), { to }); } });
stub("next/cache", { revalidatePath: () => {}, unstable_cache: (f) => f, revalidateTag: () => {} });

const { scriptDb } = require("./_env.ts");
const { db: plain, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(plain, { migrationsFolder: resolve(root, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const { getDb } = require("../src/db/client.ts");
const { ensureAccessTables } = require("../src/db/ensure-access.ts");
const { ensureAuditTrail } = require("../src/db/ensure-audit-trail.ts");
const auth = require("../src/lib/erp-auth.ts");
const { moduleChoices } = require("../src/lib/full-access.ts");
const { erpIdOfEmail, isAccessRemoved, keepForFormerHolder, roleOverride } = require("../src/lib/team-access.ts");
const { planOrgSync, applyOrgSync, loadExistingOrg } = require("../src/lib/sync/erp-org.ts");
const { checkAccessToken, issueTokens } = require("../src/lib/mcp/store.ts");
const { ensureMcpTables } = require("../src/db/ensure-mcp.ts");
const team = require("../src/app/(app)/settings/(center)/team/actions.ts");
const access = require("../src/app/(app)/settings/(center)/access/actions.ts");
const { approveFinal } = require("../src/app/(app)/settings/(center)/team/access-actions.ts");
const { getCurrentMember } = require("../src/lib/current-member.ts");
const { STAFF_TABLES_DDL, hashStaffPassword } = require("../src/lib/staging-logins.ts");
const { login } = require("../src/app/login/actions.ts");
const handoff = require("../src/app/api/session/handoff/route.ts");
const oauth = require("../src/lib/mcp/oauth.ts");
const { NextRequest } = require("next/server");
const db = getDb();
await ensureAuditTrail(db);
await ensureAccessTables(db);
await ensureMcpTables(db);

const X = "zz-person-x", Y = "zz-person-y", BOSS = "zz-person-boss";
const at = (k) => `zz-person-${k}@example.com`;
const P1 = 995001, P2 = 995002, P3 = 995003, P_BOSS = 995009;
const SAVED = ["access_removed", "role_override", "module_access"];
const wipe = async () => {
  for (const q of [
    ...SAVED.map((t) => `delete from connect.${t} where email like 'zz-person-%' or email like 'erp:99500%'`),
    "delete from connect.department where id = 'zz-person-dept'", "delete from connect.mcp_access where email like 'zz-person-%'", "delete from connect.access_request where email like 'zz-person-%'", "delete from connect.mcp_tokens where email like 'zz-person-%'", "delete from connect.mcp_oauth_clients where client_id = 'zz-person-client'",
    "delete from connect.member where email like 'zz-person-%' or erp_user_id between 995001 and 995003",
  ]) await client.unsafe(q);
};
const [{ had }] = await client`select to_regclass('public.users') is not null as had`;
const cleanup = async () => {
  await wipe();
  await client`delete from connect.erp_account_mark where erp_user_id in (${P1}, ${P2}, ${P_BOSS})`.catch(() => {});
  if (had) await client`delete from public.users where id in (${P1}, ${P2}, ${P_BOSS})`;
  else await client.unsafe("drop table if exists public.users, public.roles cascade");
  await client`delete from connect.company where id in (${X}, ${Y})`;
};
await cleanup();
// The ERP's own accounts: sessions and sign-in check them.
for (const q of STAFF_TABLES_DDL) await client.unsafe(q);
await client`insert into public.roles (name) values ('Sales') on conflict (name) do nothing`;
for (const [id, k] of [[P1, "one"], [P2, "two"], [P_BOSS, "boss"]]) await client`insert into public.users (id, email, name, password_hash, status, role_id)
  values (${id}, ${at(k)}, 'ZZ', ${await hashStaffPassword("ZZTEST-pass-1")}, 'active', (select id from public.roles where name = 'Sales'))`;
await client`insert into connect.company (id, name, slug, code, erp_company_id) values (${X}, 'ZZ X', 'zz-person-x', 'ZZPX', 995101), (${Y}, 'ZZ Y', 'zz-person-y', 'ZZPY', 995102)`;

const sales = (id, k, companies = [995101], role = "Sales") => ({ id, k, companies, role });
/** The ERP's list, applied by the app's sync. */
const plan = async (...people) =>
  planOrgSync({
    companies: [{ id: 995101, code: "ZZPX", name: "ZZ X" }, { id: 995102, code: "ZZPY", name: "ZZ Y" }],
    users: people.map((p) => ({ id: p.id, email: at(p.k), name: `ZZ ${p.id}`, phone: null, status: "active", role_name: p.role })),
    grants: Object.fromEntries(people.map((p) => [p.id, p.companies])),
  }, await loadExistingOrg(db));
const sync = async (...people) => applyOrgSync(db, await plan(...people));
const rowsOf = (id) => client`select id, email, role::text as role, active, company_id from connect.member where erp_user_id = ${id}`;
const roleNow = async (id) => [...new Set((await rowsOf(id)).filter((r) => r.active).map((r) => r.role))].join();
/** Nothing about them is open: no active row, and every live check says removed. */
const closed = async (id) => {
  const r = await rowsOf(id);
  return r.length > 0 && r.every((x) => !x.active) && (await Promise.all(r.map((x) => isAccessRemoved(db, x.email, id)))).every(Boolean);
};
const open = async (id) => (await rowsOf(id)).some((r) => r.active);
const form = (o) => Object.entries(o).reduce((f, [k, v]) => (f.set(k, v), f), new FormData());
const setRole = (k, role) => team.setRoleForm(form({ email: at(k), role }));
const remove = async (k) => {
  const r = await team.removeAccess(at(k));
  if (!r.ok) throw new Error(`removeAccess ${k}: ${r.error}`);
};
/** A clean start: the boss signed in, and these people synced. */
const start = async (...people) => {
  await wipe();
  await client`insert into connect.member (id, company_id, name, email, role) values (${BOSS}, ${X}, 'ZZ Boss', ${at("boss")}, 'SUPER_ADMIN')`;
  jar.set("hc_session", await auth.signSession(BOSS, SECRET));
  await sync(...people);
  // The admins below work the Team page, which needs the Settings module.
  for (const k of ["boss", "adm"]) await client`insert into connect.module_access (company_id, email, module, allowed) values (${X}, ${at(k)}, 'settings', true), (${Y}, ${at(k)}, 'settings', true)`;
};

const quiet = [console.error, console.warn];
try {
  // ── One person, a new address ──
  await start(sales(P1, "a"), sales(P2, "q"));
  await remove("a");
  await setRole("q", "VIEWER");
  await access.toggleModule(form({ email: at("q"), module: "contacts", on: "1" }));
  const contacts = async (k, id) => (await moduleChoices(X, at(k), id)).find((c) => c.module === "contacts")?.allowed;
  assert((await closed(P1)) && (await roleNow(P2)) === "VIEWER" && (await contacts("q", P2)) === false, "the starting point");
  for (const again of ["", ", and synced again"]) {
    await sync(sales(P1, "b"), sales(P2, "r"));
    assert((await rowsOf(P1))[0].email === at("b") && (await closed(P1)), `removed access holds under a new address${again}`);
    assert((await roleNow(P2)) === "VIEWER" && (await roleOverride(db, at("r"), P2)) === "VIEWER", `so does the role picked in Connect${again}`);
    assert((await contacts("r", P2)) === false, `and a module taken away${again}`);
  }
  assert((await access.fetchAccess()).people.find((p) => p.email === at("r"))?.modules.includes("contacts") === false, "Settings → Access shows it");
  const page = await team.fetchTeam();
  assert(page.removed.some((r) => r.email === at("a")) && !page.people.some((p) => p.email === at("b")) && page.people.find((p) => p.email === at("r"))?.roleSetHere === true, "Settings → Team shows both");
  await client`insert into connect.mcp_oauth_clients (client_id, client_name, redirect_uris) values ('zz-person-client', 'ZZ', '[]'::jsonb)`;
  const token = async (id) => checkAccessToken(db, (await issueTokens(db, (await rowsOf(id))[0], "zz-person-client")).accessToken);
  const [t1, t2] = [await token(P1), await token(P2)];
  assert(t1.removed === true && t2.removed === false && t2.moduleChoices.some((c) => c.module === "contacts" && c.allowed === false), "the AI Connector sees the same");
  await sync(sales(P1, "a"), sales(P2, "q"));
  assert((await closed(P1)) && (await roleNow(P2)) === "VIEWER", "back to the first address: still closed");

  // Saved before the ERP id was kept: the sync fills it in before it changes anybody.
  await start(sales(P1, "a"), sales(P2, "q"));
  await remove("a");
  await setRole("q", "VIEWER");
  await access.toggleModule(form({ email: at("q"), module: "contacts", on: "1" }));
  for (const t of SAVED) await client.unsafe(`update connect.${t} set erp_user_id = null where email like 'zz-person-%'`);
  await sync(sales(P1, "b"), sales(P2, "r"));
  assert((await closed(P1)) && (await roleNow(P2)) === "VIEWER", "a choice saved before this change holds too");

  // Undone under the new address: undone, not left behind.
  await client`insert into connect.access_removed (email, name, member_ids, removed_by_member_id, erp_user_id) values (${at("z")}, 'ZZ', '[]'::jsonb, ${BOSS}, ${P1})`;
  await setRole("r", "ERP");
  await access.resetAccess(form({ email: at("r") }));
  await team.restoreAccess(form({ email: at("a") }));
  assert((await open(P1)) && !(await isAccessRemoved(db, at("b"), P1)), "Restore gives it back");
  await sync(sales(P1, "b"), sales(P2, "r"));
  assert((await open(P1)) && (await roleNow(P2)) === "SALES" && (await moduleChoices(X, at("r"), P2)).length === 0, "and it stays so after a sync");

  // ── Swaps and chains ──
  for (const [what, before, after] of [
    ["a swap across companies", [sales(P1, "a"), sales(P2, "b", [995102])], [sales(P1, "b"), sales(P2, "a", [995102])]],
    ["a chain across companies", [sales(P1, "a"), sales(P2, "b", [995102])], [sales(P1, "b"), sales(P2, "c", [995102])]],
    ["a chain in one company", [sales(P2, "b"), sales(P1, "a")], [sales(P2, "c"), sales(P1, "b")]],
  ]) {
    await start(...before);
    await remove("a");
    for (let i = 0; i < 3; i++) {
      await sync(...after);
      assert(await closed(P1), `${what}: the removed person stays out (sync ${i + 1})`);
    }
    if (after[1].k !== "a" && after[0].k !== "a") assert(await open(P2), `${what}: the other one stays in`);
  }
  // In one company a swap clashes and the sync fails; every retry leaves what was saved alone.
  await start(sales(P1, "a"), sales(P2, "b"));
  await remove("a");
  for (let i = 0; i < 3; i++) {
    await sync(sales(P1, "b"), sales(P2, "a")).catch(() => {});
    const saved = await client`select email, erp_user_id from connect.access_removed where email like 'zz-person-%'`;
    assert(saved.length === 1 && saved[0].email === at("a") && saved[0].erp_user_id === P1, `a failed swap moves nothing (try ${i + 1})`);
  }

  // ── Stopped half way, and two syncs planned from the same moment ──
  await start(sales(P1, "a"), sales(P2, "q"));
  await remove("a");
  await setRole("q", "VIEWER");
  let writes = 0;
  const breaks = new Proxy(db, {
    get(o, k) {
      if (k === "update") return (t) => {
        if (writes++ === 2) throw new Error("the database went away");
        return o.update(t);
      };
      if (k === "execute") return (q) => (writes > 2 ? Promise.reject(new Error("the database went away")) : o.execute(q));
      const v = o[k];
      return typeof v === "function" ? v.bind(o) : v;
    },
  });
  await applyOrgSync(breaks, await plan(sales(P1, "b"), sales(P2, "r"), sales(P3, "z"))).catch(() => {});
  assert((await closed(P1)) && (await roleNow(P2)) === "VIEWER", "stopped half way: still closed");
  await start(sales(P1, "a"), sales(P2, "b", [995102]));
  await remove("a");
  const two = [await plan(sales(P1, "b"), sales(P2, "c", [995102])), await plan(sales(P1, "b"), sales(P2, "c", [995102]))];
  await Promise.all(two.map((p) => applyOrgSync(db, p)));
  assert((await closed(P1)) && (await open(P2)), "two syncs at once: the right one is out");

  // ── Somebody else on the old address ──
  await start(sales(P1, "a", [995101], "Admin"));
  await setRole("a", "VIEWER");
  await sync(sales(P1, "b", [995101], "Admin"));
  await sync(sales(P2, "a", [995102]), sales(P1, "b", [995101], "Admin"));
  await setRole("a", "MANAGER");
  await sync(sales(P2, "a", [995102]), sales(P1, "b", [995101], "Admin"));
  assert((await roleNow(P2)) === "MANAGER" && (await roleNow(P1)) === "VIEWER", `a choice for the new holder does not replace the first person's (${await roleNow(P1)})`);
  await setRole("a", "ERP");
  await sync(sales(P2, "a", [995102]), sales(P1, "b", [995101], "Admin"));
  assert((await roleNow(P2)) === "SALES" && (await roleNow(P1)) === "VIEWER", "nor does forgetting it");
  // An old row of the first person must not hand them the new holder's role.
  await start(sales(P1, "a", [995101, 995102]));
  await sync(sales(P1, "a", [995102]));
  await sync(sales(P1, "b", [995102]));
  await sync(sales(P1, "b", [995102]), sales(P3, "a", [995102]));
  await setRole("a", "ADMIN");
  await sync(sales(P1, "d", [995102]), sales(P3, "a", [995102]));
  assert((await roleNow(P1)) === "SALES" && (await roleNow(P3)) === "ADMIN", "an old row brings nobody else's role");
  // Removed, and the address given to somebody the Super Admin then lets in.
  await start(sales(P1, "a"));
  await remove("a");
  await sync(sales(P1, "b"));
  await client`insert into connect.access_request (id, company_id, name, email, status) values ('zz-person-req', ${X}, 'ZZ Two', ${at("a")}, 'pending_final')`;
  assert((await approveFinal("zz-person-req", "AGENT", [Y], true)).ok, "the new holder is approved");
  await sync(sales(P1, "b"));
  assert(!(await isAccessRemoved(db, at("a"), null)) && (await closed(P1)), "which does not let the first person back in");
  const shown = (await team.fetchTeam()).removed.find((r) => r.name === `ZZ ${P1}`);
  assert(shown?.address === at("b"), `and the Team page lists them under their address (${shown?.address})`);
  await team.restoreAccess(form({ email: shown.email }));
  assert(await open(P1), "where Restore still works");
  // A role saved for the new address already counts there, as before.
  await start(sales(P1, "a"));
  await client`insert into connect.member (id, company_id, name, email, role) values ('zz-person-man', ${Y}, 'ZZ One', ${at("b")}, 'AGENT')`;
  await setRole("b", "VIEWER");
  await setRole("a", "ADMIN");
  await sync(sales(P1, "b"));
  assert((await roleNow(P1)) === "VIEWER" && (await roleOverride(db, at("b"), P1)) === "VIEWER", "the new address's own role wins over the old one's");

  // ── One module changed says nothing about the others ──
  // A manual grant beside the ERP rows, one of them old and under an earlier address.
  await start(sales(P1, "a"));
  await client`insert into connect.member (id, company_id, name, email, role, erp_user_id, active) values
    ('zz-person-grant', ${Y}, 'ZZ One', ${at("a")}, 'SALES', null, true), ('zz-person-old', ${Y}, 'ZZ One', ${at("z")}, 'SALES', ${P1}, false)`;
  await client`update connect.member set company_id = ${Y} where id = ${BOSS}`;
  await access.toggleModule(form({ email: at("a"), module: "contacts", on: "1" }));
  await sync(sales(P1, "a"));
  await access.toggleModule(form({ email: at("a"), module: "inbox", on: "1" }));
  const off = (await moduleChoices(Y, at("a"), null)).filter((c) => !c.allowed).map((c) => c.module).sort().join();
  assert(off === "contacts,inbox", `closing one more module keeps the first closed (${off})`);
  await client`update connect.member set company_id = ${X} where id = ${BOSS}`;
  // Somebody new on the address: closing a module for them leaves the first person's closed, twice over.
  for (const round of [1, 2]) {
    await start(sales(P1, "a"));
    await access.toggleModule(form({ email: at("a"), module: "contacts", on: "1" }));
    await sync(sales(P1, "b"));
    await sync(sales(P2, "a"), sales(P1, "b"));
    for (let i = 0; i < round; i++) await access.toggleModule(form({ email: at("a"), module: "contacts", on: "0" }));
    assert((await contacts("b", P1)) === false, `the first person's module stays closed (${round})`);
  }

  // ── An old row under an address the person has left is not theirs to answer for ──
  // P1 had two companies, lost one, then moved to b. Somebody the ERP does not know yet gets a.
  const newcomer = async () => {
    await sync(sales(P1, "a", [995102]));
    await sync(sales(P1, "b", [995102]));
    await client`insert into connect.access_request (id, company_id, name, email, status) values ('zz-person-new', ${X}, 'ZZ New', ${at("a")}, 'pending_final')`;
    assert((await approveFinal("zz-person-new", "SALES", [X], true)).ok, "the newcomer is approved");
    assert((await rowsOf(P1)).every((r) => r.email === at("b") || (!r.active && r.email.startsWith("left:"))), "no row of the first person still has the address they left");
  };
  const later = () => sync(sales(P1, "b", [995102]));
  // The same while the old row still has the address (saved before this change, no sync yet).
  for (const stuck of [false, true]) {
    const how = stuck ? " (old row stuck)" : "";
    const begin = () => start(sales(P1, "a", [995101, 995102]));
    const arrive = stuck
      ? async () => {
          await sync(sales(P1, "a", [995102]));
          await later();
          await client`update connect.member set email = ${at("a")} where erp_user_id = ${P1} and not active`;
          await client`insert into connect.member (id, company_id, name, email, role) values ('zz-person-new', ${Y}, 'ZZ New', ${at("a")}, 'SALES')`;
          assert((await rowsOf(P1)).some((r) => r.email === at("a") && !r.active), "the old row is stuck");
        }
      : newcomer;
    await begin();
    await arrive();
    await remove("b");
    await client`insert into connect.access_request (id, company_id, name, email, status) values ('zz-person-again', ${X}, 'ZZ New', ${at("a")}, 'pending_final')`;
    const again = await approveFinal("zz-person-again", "SALES", [Y], true);
    assert(again.ok, `the approval went through${how} (${again.error})`);
    await later();
    assert(await closed(P1), `approving the newcomer does not let the first person back in${how}`);

    await begin();
    await arrive();
    await setRole("a", "ADMIN");
    await later();
    assert((await roleNow(P1)) === "SALES", `the newcomer's role is not the first person's${how} (${await roleNow(P1)})`);
    await client`update connect.role_override set erp_user_id = null where email = ${at("a")}`;
    await later();
    assert((await roleNow(P1)) === "SALES", `nor when it was saved without an id${how}`);
    await setRole("b", "VIEWER");
    await setRole("a", "ERP");
    await later();
    assert((await roleNow(P1)) === "VIEWER", `nor is theirs forgotten with the newcomer's${how}`);

    // Settings → Access works in the company the viewer is in.
    await client`update connect.member set company_id = ${Y} where id = ${BOSS}`;
    await client`insert into connect.member (id, company_id, name, email, role) values ('zz-person-new-y', ${Y}, 'ZZ New', ${at("a")}, 'SALES') on conflict do nothing`;
    const theirs = async () => (await moduleChoices(Y, at("b"), P1)).map((c) => `${c.module}:${c.allowed}`).sort().join();
    await setRole("b", "ERP");
    await access.toggleModule(form({ email: at("b"), module: "contacts", on: "1" }));
    assert((await theirs()) === "contacts:false", `one module closed for them${how}`);
    for (const on of ["1", "0"]) await access.toggleModule(form({ email: at("a"), module: "contacts", on }));
    await access.toggleModule(form({ email: at("a"), module: "campaigns", on: "0" }));
    assert((await theirs()) === "contacts:false", `the newcomer's modules change nothing of theirs${how} (${await theirs()})`);
    await access.resetAccess(form({ email: at("a") }));
    assert((await theirs()) === "contacts:false", `nor does resetting them${how}`);
    await remove("a");
    await later();
    assert(await open(P1), `removing the newcomer leaves the first person in${how}`);
  }

  // Their choice still under the address, and the newcomer's reset: set aside, in this company only.
  await start(sales(P1, "a", [995101, 995102]));
  await access.toggleModule(form({ email: at("a"), module: "contacts", on: "1" }));
  await sync(sales(P1, "b", [995101, 995102]));
  await client`insert into connect.member (id, company_id, name, email, role) values ('zz-person-new', ${X}, 'ZZ New', ${at("a")}, 'SALES')`;
  await access.resetAccess(form({ email: at("a") }));
  assert((await contacts("b", P1)) === false, "resetting the newcomer's modules keeps the first person's");
  // Opened again under the new address: gone from the earlier one too.
  await access.toggleModule(form({ email: at("b"), module: "contacts", on: "0" }));
  assert((await moduleChoices(X, at("b"), P1)).length === 0, "a module opened again is open, wherever it was closed");
  // Set aside twice: the later choice is the one that counts.
  for (const [k, role] of [["a", "VIEWER"], ["d", "MANAGER"]]) {
    await sync(sales(P1, k, [995102]));
    await setRole(k, role);
    await sync(sales(P1, "b", [995102]));
    await client`insert into connect.member (id, company_id, name, email, role) values (${`zz-person-set-${k}`}, ${X}, 'ZZ New', ${at(k)}, 'SALES') on conflict (company_id, email) do nothing`;
    await setRole(k, "AGENT");
  }
  assert((await client`select 1 from connect.role_override where email like 'erp:99500%'`).length === 2 && (await roleOverride(db, at("b"), P1)) === "MANAGER", "two choices set aside: the later one counts");

  // Gone from the ERP, the address given to somebody it does not know, then back under another.
  await start(sales(P1, "a"), sales(P3, "z"));
  await sync(sales(P3, "z"));
  await client`insert into connect.member (id, company_id, name, email, role) values ('zz-person-new', ${Y}, 'ZZ New', ${at("a")}, 'SALES')`;
  await setRole("a", "ADMIN");
  await sync(sales(P1, "c"), sales(P3, "z"));
  assert((await roleNow(P1)) === "SALES", `somebody who comes back does not get the newcomer's role (${await roleNow(P1)})`);

  // Old rows never stand in the way of a sync: an address passed on, and one two people share.
  await start(sales(P1, "a", [995101, 995102]), sales(P2, "e"), sales(P3, "z"));
  await sync(sales(P1, "a", [995102]), sales(P2, "e"), sales(P3, "z"));
  await sync(sales(P1, "b", [995102]), sales(P2, "e"), sales(P3, "z"));
  const passedOn = await sync(sales(P1, "c", [995102]), sales(P2, "b")).then(() => "ok", (e) => e.message);
  assert(passedOn === "ok" && !(await open(P3)) && (await rowsOf(P2))[0].email === at("b"), `an address passed on to a colleague (${passedOn})`);
  await start(sales(P1, "a", [995101, 995102]));
  await client`insert into connect.member (id, company_id, name, email, role, erp_user_id, active) values ('zz-person-third', ${Y}, 'ZZ Two', ${at("d")}, 'SALES', ${P2}, false)`;
  await sync(sales(P1, "a", [995101]));
  const shared = await sync(sales(P1, "g", [995101])).then(() => sync(sales(P1, "g", [995101]), sales(P2, "g", [995102]))).then(() => "ok", (e) => e.message);
  assert(shared === "ok", `one address on two ERP users (${shared})`);
  // The company comes back: the same row, with the address they have now.
  await sync(sales(P1, "g", [995101]), sales(P2, "h", [995102]));
  await sync(sales(P1, "g", [995101, 995102]), sales(P2, "h", [995102]));
  assert((await rowsOf(P1)).filter((r) => r.active && r.email === at("g")).length === 2, "a company given back finds its old row again");
  // Restore gives back what the ERP still gives, not a company it took away.
  await start(sales(P1, "a", [995101, 995102]));
  await sync(sales(P1, "a", [995101]));
  await sync(sales(P1, "b", [995101]));
  await remove("b");
  await team.restoreAccess(form({ email: at("b") }));
  assert((await rowsOf(P1)).filter((r) => r.active).length === 1, "Restore does not reopen a company the ERP took away");

  // ── A company the ERP took away, and an address that changes back ──
  const awayAndBack = async () => {
    await start(sales(P1, "a", [995101, 995102]));
    await client`update connect.member set role = 'SUPER_ADMIN' where erp_user_id = ${P1}`;
    await sync(sales(P1, "a", [995101]));
    await sync(sales(P1, "b", [995101]));
    await sync(sales(P1, "a", [995101]));
  };
  await awayAndBack();
  await setRole("a", "VIEWER");
  await sync(sales(P1, "a", [995101, 995102]));
  assert((await rowsOf(P1)).length === 2 && (await roleNow(P1)) === "VIEWER", `stepped down as Super Admin: in the company given back too (${await roleNow(P1)})`);
  await awayAndBack();
  const others = await client`update connect.member set role = 'ADMIN' where role::text = 'SUPER_ADMIN' and erp_user_id is distinct from ${P1} returning id`;
  jar.set("hc_session", await auth.signSession((await rowsOf(P1)).find((r) => r.active).id, SECRET));
  await setRole("a", "VIEWER");
  assert((await roleNow(P1)) === "SUPER_ADMIN", "the last Super Admin cannot step down, whatever is left over");
  for (const o of others) await client`update connect.member set role = 'SUPER_ADMIN' where id = ${o.id}`;
  // The only Super Admin moved company and changed address: an admin still cannot take the role.
  await start(sales(P1, "a"));
  await client`update connect.member set role = 'SUPER_ADMIN' where erp_user_id = ${P1}`;
  const rest = await client`update connect.member set role = 'ADMIN' where role::text = 'SUPER_ADMIN' and erp_user_id is distinct from ${P1} returning id`;
  await sync(sales(P1, "a", [995102]));
  await sync(sales(P1, "b", [995102]));
  const [bossRow] = await client`select email, role from connect.member where id = ${BOSS}`;
  assert(bossRow.role === "ADMIN", "the boss is only an admin here");
  await team.setRoleForm(form({ email: bossRow.email, role: "SUPER_ADMIN" }));
  assert((await client`select role from connect.member where id = ${BOSS}`)[0].role === "ADMIN", "an admin cannot name themselves Super Admin over a leftover row");
  await sync(sales(P1, "b", [995101]));
  assert((await rowsOf(P1)).some((r) => r.active && r.role === "SUPER_ADMIN"), "and the Super Admin has the role again when the company comes back");
  for (const o of rest) await client`update connect.member set role = 'SUPER_ADMIN' where id = ${o.id}`;
  // Moved company as a Super Admin, an ordinary role there, then a lower one picked: that one in both.
  await start(sales(P1, "a"), sales(P2, "r", [995101, 995102]));
  await client`update connect.member set role = 'SUPER_ADMIN' where erp_user_id = ${P1}`;
  await sync(sales(P1, "a", [995102]), sales(P2, "r", [995101]));
  await sync(sales(P1, "b", [995102]), sales(P2, "s", [995101]));
  await sync(sales(P1, "a", [995102]), sales(P2, "s", [995101]));
  await setRole("a", "VIEWER");
  assert((await rowsOf(P2)).every((r) => r.role === "SALES") && (await rowsOf(P2)).some((r) => r.email.startsWith("left:")), "a role picked reaches nobody else's leftover row");
  await sync(sales(P1, "a", [995101, 995102]), sales(P2, "s", [995101, 995102]));
  assert((await rowsOf(P1)).length === 2 && (await roleNow(P1)) === "VIEWER", `the role picked goes to the company given back too (${await roleNow(P1)})`);
  // Two people swapping addresses in one company never swap rows: an open session names a row.
  await start(sales(P1, "a"), sales(P2, "r"));
  const rowIds = async () => JSON.stringify(await client`select id, erp_user_id from connect.member where erp_user_id in (${P1}, ${P2}) order by id`);
  const beforeSwap = await rowIds();
  await sync(sales(P1, "r"), sales(P2, "a")).catch(() => {});
  assert((await rowIds()) === beforeSwap, "a swap of addresses never gives one person's row to the other");
  // Linking one row lets go of leftover ones only, and only in that company.
  await start(sales(P1, "a", [995101, 995102]));
  await sync(sales(P1, "a", [995101]));
  await sync(sales(P1, "b", [995101]));
  await sync(sales(P1, "b", [995101]));
  assert((await rowsOf(P1)).length === 2, "a sync of one company leaves the leftover row of another linked");
  // Ticked by hand meanwhile, then given back by the ERP: one row, and the sync goes on.
  await awayAndBack();
  await client`insert into connect.member (id, company_id, name, email, role) values ('zz-person-tick', ${Y}, 'ZZ One', ${at("a")}, 'SALES')`;
  const givenBack = await sync(sales(P1, "a", [995101, 995102])).then(() => "ok", (e) => e.message);
  assert(givenBack === "ok" && (await rowsOf(P1)).filter((r) => r.active).length === 2, `a company ticked by hand and then given back (${givenBack.slice(0, 80)})`);
  jar.set("hc_session", await auth.signSession(BOSS, SECRET));
  await client`update connect.member set manager_id = (select id from connect.member where email like 'left:%' limit 1) where erp_user_id = ${P1} and company_id = ${X}`;
  assert((await client`select 1 from connect.member where erp_user_id = ${P1} and manager_id is not null`).length === 1, "their manager is a leftover row");
  assert(!JSON.stringify(await team.fetchTeam()).includes("left:"), "the Team page never shows a leftover row");
  // Approved again with a company ticked by hand: every row of theirs opens.
  await start(sales(P1, "a", [995101, 995102]));
  await sync(sales(P1, "a", [995101]));
  await sync(sales(P1, "b", [995101]));
  await remove("b");
  await client`insert into connect.member (id, company_id, name, email, role) values ('zz-person-tick', ${Y}, 'ZZ One', ${at("b")}, 'SALES')`;
  await client`insert into connect.access_request (id, company_id, name, email, status) values ('zz-person-both', ${X}, 'ZZ One', ${at("b")}, 'pending_final')`;
  await approveFinal("zz-person-both", "SALES", [X], true);
  await sync(sales(P1, "b", [995101]));
  assert(await open(P1), "approving them opens their ERP rows too");

  // ── Whose address it is ──
  await start(sales(P1, "a"), sales(P2, "b", [995102]));
  await client`update connect.member set email = ${at("a")} where erp_user_id = ${P2}`;
  await setRole("a", "VIEWER");
  await client`update connect.role_override set erp_user_id = ${P1} where email = ${at("a")}`;
  assert((await erpIdOfEmail(db, at("a"))) === null, "two people active on one address: neither");
  await keepForFormerHolder(db, "role_override", at("a"), null);
  assert((await client`select 1 from connect.role_override where email = ${at("a")}`).length === 1, "and a choice of one still on it stays there");
  await client`update connect.member set active = false where erp_user_id = ${P1}`;
  assert((await erpIdOfEmail(db, at("a"))) === P2, "the active one of two");
  await client`update connect.member set active = false where erp_user_id = ${P2}`;
  assert((await erpIdOfEmail(db, at("a"))) === null, "two who left: neither");
  // Removed, with a row left behind in a company the ERP took away: still theirs to approve and to set.
  await start(sales(P1, "a", [995101, 995102]));
  await sync(sales(P1, "a", [995101]));
  await sync(sales(P1, "b", [995101]));
  await remove("b");
  await setRole("b", "VIEWER");
  assert((await client`select erp_user_id as id from connect.role_override where email = ${at("b")}`)[0].id === P1, "a role picked while they are out is theirs");
  await client`update connect.access_removed set email = ${at("a")} where erp_user_id = ${P1}`;
  await client`insert into connect.access_request (id, company_id, name, email, status) values ('zz-person-back', ${X}, 'ZZ One', ${at("b")}, 'pending_final')`;
  assert((await approveFinal("zz-person-back", "SALES", [X], true)).ok && !(await isAccessRemoved(db, at("b"), P1)), "approving them clears a removal saved under the earlier address");

  // ── A choice saved before the ERP id was kept, on an address two people have had ──
  await start(sales(P3, "a", [995102]));
  await client`insert into connect.role_override (email, role) values (${at("a")}, 'ADMIN')`;
  await client`update connect.member set active = false where erp_user_id = ${P3}`;
  await client`insert into connect.member (id, company_id, name, email, role, erp_user_id) values ('zz-person-two', ${X}, 'ZZ Two', ${at("a")}, 'SALES', ${P1})`;
  await sync(sales(P1, "a"));
  await sync(sales(P1, "e"));
  assert((await roleNow(P1)) === "SALES", `is not tied to either of them (${await roleNow(P1)})`);

  // ── Every way in asks by ERP id, not only the row's active flag ──
  await start(sales(P1, "a"), sales(P2, "q"));
  for (const [id, k] of [[P1, "b"], [P2, "r"]]) await client`update public.users set email = ${at(k)} where id = ${id}`;
  await setRole("q", "VIEWER");
  await sync(sales(P1, "b"), sales(P2, "r"));
  const mine = (await rowsOf(P1))[0];
  await client`insert into connect.mcp_oauth_clients (client_id, client_name, redirect_uris) values ('zz-person-client', 'ZZ', '[]'::jsonb)`;
  await client`insert into connect.mcp_access (email) values (${at("b")}) on conflict do nothing`;
  const ways = {
    "an open session": async () => {
      jar.clear();
      jar.set("hc_session", await auth.signSession(mine.id, SECRET));
      return (await getCurrentMember()) !== null;
    },
    "a pass to another company's address": async () => {
      const res = await handoff.GET(new NextRequest(`http://zz.localhost/api/session/handoff?t=${encodeURIComponent(await auth.signHandoff(mine.id, SECRET))}&next=/inbox`));
      return new URL(res.headers.get("location")).pathname === "/inbox";
    },
    "renewing an AI connection": async () => {
      const { refreshToken } = await issueTokens(db, mine, "zz-person-client");
      const body = JSON.stringify({ grant_type: "refresh_token", client_id: "zz-person-client", refresh_token: refreshToken });
      return (await oauth.handleToken(db, new Request("http://zz.localhost/api/mcp/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body }))).status === 200;
    },
    "signing in": () => enter("b"),
  };
  const enter = async (k) => {
    jar.clear();
    return (await login({}, form({ email: at(k), password: "ZZTEST-pass-1" })).catch((e) => e)).to === "/";
  };
  for (const [what, go] of Object.entries(ways)) assert(await go(), `${what} works before`);
  // Removed under the earlier address, and the row still marked active.
  await client`insert into connect.access_removed (email, name, member_ids, erp_user_id) values (${at("a")}, 'ZZ One', '[]'::jsonb, ${P1})`;
  for (const [what, go] of Object.entries(ways)) assert(!(await go()), `${what} is refused once removed`);
  await client`update connect.member set role = 'SALES' where erp_user_id = ${P2}`;
  assert((await enter("r")) && (await roleNow(P2)) === "VIEWER", "signing in puts the role picked in Connect back");
  // The column not there yet: by email, as before, and nothing fails.
  await client`update connect.access_removed set email = ${at("b")} where erp_user_id = ${P1}`;
  await client.unsafe("alter table connect.access_removed rename column erp_user_id to zz_hidden");
  const early = await isAccessRemoved(db, at("b"), P1).catch((e) => e.message);
  await client.unsafe("alter table connect.access_removed rename column zz_hidden to erp_user_id");
  assert(early === true, `before the column is there the email still answers (${early})`);
  // Approved again under the new address: let in, the old removal gone.
  await client`update connect.access_removed set email = ${at("a")} where erp_user_id = ${P1}`;
  jar.set("hc_session", await auth.signSession(BOSS, SECRET));
  await client`insert into connect.access_request (id, company_id, name, email, status) values ('zz-person-req2', ${X}, 'ZZ One', ${at("b")}, 'pending_final')`;
  assert((await approveFinal("zz-person-req2", "AGENT", [X], true)).ok && !(await isAccessRemoved(db, at("b"), P1)), "approving them again lets them in");

  // ── A company's own admin stays inside their company ──
  await start(sales(P1, "a"));
  await client`insert into connect.member (id, company_id, name, email, role, erp_user_id) values ('zz-person-far', ${Y}, 'ZZ One', ${at("z")}, 'SALES', ${P1})`;
  await client`update connect.member set role = 'ADMIN' where id = ${BOSS}`;
  assert(/another company/.test((await team.removeAccess(at("a"))).error ?? "") && (await rowsOf(P1)).every((r) => r.active), "someone who also works elsewhere under another address is not theirs to remove");
  await client`update connect.member set role = 'SUPER_ADMIN' where id = ${BOSS}`;
  await remove("a");
  await client`update connect.access_removed set removed_by_member_id = 'zz-person-adm' where erp_user_id = ${P1}`;
  await client`insert into connect.member (id, company_id, name, email, role) values ('zz-person-adm', ${X}, 'ZZ Adm', ${at("adm")}, 'ADMIN')`;
  await client`update connect.member set role = 'ADMIN' where id = ${BOSS}`;
  await team.restoreAccess(form({ email: at("a") }));
  assert(await closed(P1), "nor theirs to restore");
  await client`delete from connect.access_removed where erp_user_id = ${P1}`;
  await client`update connect.member set active = true where erp_user_id = ${P1}`;
  await client`delete from connect.member where id = 'zz-person-far'`;
  await client`insert into connect.member (id, company_id, name, email, role) values ('zz-person-super', ${X}, 'ZZ Super', ${at("super")}, 'SUPER_ADMIN')`;
  await remove("a");
  await client`insert into connect.access_removed (email, name, member_ids, removed_by_member_id, erp_user_id) values (${at("z")}, 'ZZ One', '[]'::jsonb, 'zz-person-super', ${P1})`;
  assert((await team.fetchTeam()).removed.filter((x) => x.canRestore).length === 0, "and the Team page offers no Restore for them");
  await team.restoreAccess(form({ email: at("a") }));
  assert(await closed(P1), "a Super Admin's removal of the same person is not undone with their own");

  // ── Roles: the picker, a company added, an approval ──
  await start(sales(P1, "a"));
  const overrides = async (k) => (await client`select role from connect.role_override where email = ${at(k)}`).map((r) => r.role).join();
  await team.setRoleForm(form({ email: at("a"), role: "SALES", was: "SALES" }));
  assert((await overrides("a")) === "" && (await roleNow(P1)) === "SALES", "picking the role they already have changes nothing");
  await client`update connect.member set role = 'OWNER' where erp_user_id = ${P1}`;
  await setRole("a", "OWNER");
  assert((await roleNow(P1)) === "OWNER" && (await overrides("a")) === "", "picking Owner again does not turn an Owner into staff");
  await team.toggleAccess(form({ email: at("a"), name: "ZZ One", role: "OWNER", companyId: Y, on: "0" }));
  assert((await roleNow(P1)) === "OWNER" && (await client`select role::text as role from connect.member where email = ${at("a")} and company_id = ${Y}`)[0]?.role === "OWNER", "a company added for an Owner keeps Owner");
  await client`insert into connect.access_request (id, company_id, name, email, status) values ('zz-person-role', ${X}, 'ZZ New', ${at("new")}, 'pending_final')`;
  assert((await approveFinal("zz-person-role", "MANAGER", [X], true)).ok && (await overrides("new")) === "MANAGER", "the role chosen at approval is Connect's own choice");
  await client`update connect.member set erp_user_id = ${P2} where email = ${at("new")}`;
  await sync(sales(P1, "a"), sales(P2, "new"));
  assert((await roleNow(P2)) === "MANAGER", "so the nightly copy keeps it");
  await client`update connect.member set erp_user_id = null, title = null where email = ${at("new")}`;
  const unknown = async (title) => {
    await client`update connect.member set erp_user_id = ${P2}, title = ${title}, role = 'VIEWER' where email = ${at("new")}`;
    return (await team.fetchTeam()).people.find((p) => p.email === at("new"))?.erpRoleUnknown;
  };
  assert((await unknown("Zz Unheard Of")) === false, "a role picked here needs no note");
  await client`delete from connect.role_override where email = ${at("new")}`;
  assert((await unknown("Zz Unheard Of")) === true && (await unknown("Viewer")) === false, "an ERP role Connect does not know is marked; a real viewer is not");

  // ── Who sees which access request ──
  await start(sales(P1, "a"));
  const { openRequests } = require("../src/lib/access-requests.ts");
  await client`insert into connect.department (id, company_id, name) values ('zz-person-dept', ${Y}, 'ZZ Delivery')`;
  await client`insert into connect.member (id, company_id, name, email, role, department_id, erp_user_id) values
    ('zz-person-mgr', ${Y}, 'ZZ Mgr', ${at("two")}, 'MANAGER', 'zz-person-dept', ${P2})`;
  await client`insert into connect.access_request (id, company_id, name, email, department, status) values
    ('zz-person-r1', ${X}, 'ZZ R1', ${at("r1")}, ' zz delivery ', 'pending_manager'),
    ('zz-person-r2', ${X}, 'ZZ R2', ${at("r2")}, 'ZZ Accounts', 'pending_manager')`;
  const seen = async (who, all) => (await openRequests(who, all)).map((r) => r.id).filter((x) => x.startsWith("zz-person-r")).sort().join();
  assert((await seen("zz-person-mgr", false)) === "zz-person-r1", "a manager sees their department's requests, whichever company they are in");
  assert((await seen(BOSS, true)) === "zz-person-r1,zz-person-r2", "an admin sees them all");
  const { approveAsManager } = require("../src/app/(app)/settings/(center)/team/access-actions.ts");
  jar.set("hc_session", await auth.signSession("zz-person-mgr", SECRET));
  assert((await approveAsManager("zz-person-r2")).ok === false && (await approveAsManager("zz-person-r1")).ok === true, "and decides only those");
  jar.set("hc_session", await auth.signSession(BOSS, SECRET));
  const decided = await approveFinal("zz-person-r1", "AGENT", [X], true);
  assert(decided.ok && decided.accounts.length === 1 && decided.accounts[0].erp === "Houzs ERP" && decided.accounts[0].found === false, "approval says when the ERP has no account for the address");

  // ── A refused tick says why; a turned-down AI request is said, and alerts only its approver ──
  await start(sales(P1, "a"));
  assert((await team.toggleAccess(form({ email: at("boss"), companyId: X, on: "1" }))).why === "ownCompany", "no leaving your own company");
  assert((await access.toggleModule(form({ email: "", module: "contacts", on: "1" }))).ok === false, "a tick for nobody is refused");
  const store = require("../src/lib/mcp/store.ts");
  const { myConnector } = require("../src/lib/mcp/admin.ts");
  const { getDb } = require("../src/db/client.ts");
  const { noticesSince } = require("../src/lib/notifications.ts");
  await myConnector(getDb(), { email: at("a"), role: "SALES" });
  await store.requestAccess(getDb(), { id: "zz", email: at("a"), companyId: X, name: "ZZ A" }, "");
  const [adm] = await client`select id, company_id as "companyId", role, email from connect.member where id = ${BOSS}`;
  const alerts = async (aiAdmin) => (await noticesSince(adm, new Date(Date.now() - 60_000), { approver: true, aiAdmin })).filter((n) => n.href === "/settings/ai-connector");
  assert((await alerts(true)).length === 1 && (await alerts(false)).length === 0, "the AI request alerts its approver only");
  const [asked] = await client`select id from connect.mcp_access_requests where email = ${at("a")} and status = 'pending'`;
  await store.decideRequest(getDb(), asked.id, false, BOSS);
  assert((await myConnector(getDb(), { email: at("a"), role: "SALES" })).declinedOn, "the person is told it was turned down");
  await client`delete from connect.mcp_access_requests where email = ${at("a")}`;

  // ── An address changed in the ERP, before the next copy ──
  await start(sales(P1, "a"));
  await client`update public.users set email = ${at("moved")} where id = ${P1}`;
  const signIn = (address) => {
    jar.clear();
    return login({}, form({ email: address, password: "ZZTEST-pass-1" })).catch((e) => e);
  };
  assert((await signIn(at("moved"))).to === "/", "sign-in finds them by their ERP person number");
  await client`delete from connect.member where erp_user_id = ${P1}`;
  const none = await signIn(at("moved"));
  assert(none.canRequest?.email === at("moved") && /Request access/.test(none.error), "a right password with no access is offered the request form");
  assert(!(await login({}, form({ email: at("moved"), password: "wrong" }))).canRequest, "a wrong password is not");
  await client`update public.users set email = ${at("one")} where id = ${P1}`;

  // ── The Sync button keeps the nightly copy's limits ──
  await start();
  for (let i = 0; i < 11; i++) await client`insert into connect.member (id, company_id, name, email, erp_user_id) values (${`zz-person-bulk${i}`}, ${X}, 'ZZ', ${at(`bulk${i}`)}, ${996000 + i})`;
  const { syncFromErp } = require("../src/app/(app)/settings/(center)/sync-actions.ts");
  const env = globalThis[Symbol.for("__cloudflare-context__")].env;
  assert((await syncFromErp()).kind === "notSetUp", "with no service key it says so");
  env.ERP_SERVICE_TOKEN = "zztest";
  const realFetch = globalThis.fetch;
  let users = [];
  globalThis.fetch = async (u) => Response.json(/companies$/.test(String(u)) && !/users/.test(String(u)) ? { companies: [] } : /\/api\/users$/.test(String(u)) ? { users } : { companies: [] });
  const stillOn = async () => Number((await client`select count(*)::int as n from connect.member where id like 'zz-person-bulk%' and active`)[0].n);
  assert((await syncFromErp()).kind === "failed" && (await stillOn()) === 11, "an empty user list changes nothing");
  users = [{ id: P2, email: at("two"), name: "ZZ Two", status: "active", role_name: "Sales" }];
  const held = await syncFromErp();
  assert(held.kind === "held" && held.wouldSwitchOff >= 11 && (await stillOn()) === 11, `more than the limit: held back (${held.kind})`);
  globalThis.fetch = realFetch;
  delete env.ERP_SERVICE_TOKEN;
  await client`delete from connect.member where id like 'zz-person-bulk%' or id = 'zz-person-mgr'`;
  await client`delete from connect.department where id = 'zz-person-dept'`;
  await client`delete from connect.webhook_event where source = 'erp-org'`;

  // ── The Team page and a sync at the same moment ──
  await start(sales(P1, "a"));
  const old = db.query.member.findMany.bind(db.query.member);
  db.query.member.findMany = async (...a) => {
    const rows = await old(...a);
    db.query.member.findMany = old;
    await sync(sales(P1, "b"));
    return rows;
  };
  await remove("a");
  assert(await closed(P1), "removed while the sync renames them: out");
  await sync(sales(P1, "b"));
  assert(await closed(P1), "and still out after the next one");
} finally {
  [console.error, console.warn] = quiet;
  await cleanup();
  await client.end();
}
if (bad.length) throw new Error(`ASSERT FAILED:\n- ${bad.join("\n- ")}`);
console.log(`smoke-access-person: ${n} assertions passed`);
process.exit(0);
