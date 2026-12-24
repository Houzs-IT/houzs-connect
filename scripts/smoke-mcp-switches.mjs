// AI Connector switches (owner 2026-12-14, the AI Connector page spec shared by
// every system): "Turn all on / off" and the single switch, against a real
// Postgres.
//   - atomicity: a forced failure on one switch leaves every switch unchanged
//   - the audit row is written in the same statement: a forced audit failure
//     leaves the switches unchanged (Turn all and the single switch)
//   - idempotence: nothing to change writes 0 rows
//   - `expected` mismatch: nothing changes (the route answers 409); two Turn all
//     at once: one wins, the other is refused, one audit row per switch
//   - permission, connector-token and cross-origin refusal (lib/mcp/switch-guard.ts),
//     and the routes / server action really use that guard
//   - the change history read: newest first, who, which switch, before → after
//   - the page renders the four sections in order, with the spec's labels
// LOCALHOST ONLY — it refuses any other DATABASE_URL.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-mcp-switches.mjs

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(resolve(root, p), "utf8");
let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
// A TS module tsx loads as CommonJS comes back under `default`.
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default ? m.default : m;
};

// ── pure: who may change the switches, and from where ──
const G = await load("../src/lib/mcp/switch-guard.ts");
const own = G.ownOriginsOf("chat.houzscentury.com", "https://chat.houzscentury.com/api/ai-connector/admin/actions/all");
const base = { method: "POST", authorization: null, secFetchSite: "same-origin", origin: "https://chat.houzscentury.com", ownOrigins: own, viaConnector: false, role: "SUPER_ADMIN" };
const refusal = (over) => G.switchRefusal({ ...base, ...over });
assert(refusal({}) === null, "a Super Admin on the page itself may");
assert(refusal({ secFetchSite: null }) === null, "no Sec-Fetch-Site: an Origin equal to the site's own is accepted");
// permission: the same as the single switch (isMcpAdminRole)
for (const role of ["ADMIN", "OWNER", "MANAGER", "AGENT", "VIEWER"]) assert(refusal({ role })?.status === 403 && refusal({ role }).error === G.ADMIN_ONLY, `permission refusal: ${role}`);
assert(refusal({ role: null })?.status === 401, "nobody signed in: 401");
// connector tokens, and anything run inside a confirmed AI action
assert(refusal({ authorization: "Bearer hcmcp_abc" })?.error === G.NOT_THROUGH_AI, "connector token refused, even for a Super Admin");
assert(refusal({ authorization: "bearer anything" })?.status === 403, "any bearer token refused");
assert(refusal({ method: "GET", authorization: "Bearer hcmcp_abc" })?.status === 403, "the history read refuses a connector token too");
assert(refusal({ viaConnector: true })?.error === G.NOT_THROUGH_AI, "inside a confirmed AI action: refused");
// other origins
assert(refusal({ secFetchSite: "cross-site" })?.error === G.OWN_PAGE_ONLY, "cross-site refused");
assert(refusal({ secFetchSite: "same-site", origin: "https://other.houzscentury.com" })?.error === G.OWN_PAGE_ONLY, "same-site (another subdomain) refused");
assert(refusal({ secFetchSite: "none" })?.error === G.OWN_PAGE_ONLY, "typed into the address bar / no initiator: refused");
assert(refusal({ secFetchSite: null, origin: "https://evil.example" })?.error === G.OWN_PAGE_ONLY, "another Origin refused");
assert(refusal({ secFetchSite: null, origin: "http://chat.houzscentury.com" })?.error === G.OWN_PAGE_ONLY, "plain http Origin for a public host refused");
assert(refusal({ secFetchSite: null, origin: null })?.error === G.OWN_PAGE_ONLY, "a write with neither header refused");
assert(refusal({ method: "GET", secFetchSite: null, origin: null }) === null, "the history read (GET) needs no Origin");
assert(G.ownOriginsOf("localhost:3000", null).includes("http://localhost:3000"), "local dev server over http is its own origin");

// The routes and the server action really go through that guard; the route is excluded from the write catalog.
const allRoute = read("src/app/api/ai-connector/admin/actions/all/route.ts");
const histRoute = read("src/app/api/ai-connector/admin/switch-history/route.ts");
const serverAction = read("src/app/(app)/settings/(center)/ai-connector/actions.ts");
const access = read("src/lib/mcp/switch-access.ts");
assert(/switchAdmin\("POST", req\.url\)/.test(allRoute) && /status === 409|, 409\)/.test(allRoute) && /expected/.test(allRoute), "Turn all route: the guard, expected, 409");
assert(/switchAdmin\("GET", req\.url\)/.test(histRoute), "history route: the guard");
const single = serverAction.slice(serverAction.indexOf("export async function setMcpActionSwitch"));
assert(/switchAdmin\("POST"\)/.test(single.slice(0, 600)) && /setSwitches\(/.test(single.slice(0, 1200)), "the single switch: the same guard, the same statement");
assert(/actingMember\(\)/.test(access) && /authorization/.test(access) && /sec-fetch-site/.test(access) && /"origin"/.test(access), "the guard reads the connector context and the request's headers");
const cat = await load("../src/lib/mcp/write-catalog.ts");
const entry = cat.WRITE_CATALOG.find((e) => e.kind === "route" && e.method === "POST" && e.path === "/api/ai-connector/admin/actions/all");
assert(entry && entry.tier === "excluded", "the Turn all route is excluded from the write catalog (the AI can never propose it)");
assert(cat.WRITE_CATALOG.find((e) => e.path.endsWith("#setMcpActionSwitch"))?.tier === "excluded", "the single switch stays excluded");
assert(!read("src/lib/mcp/write-registry.ts").includes("/api/ai-connector"), "no write binding reaches the switch routes");

// What Turn all changes is exactly every switch the AI checks.
const A = await load("../src/lib/mcp/actions.ts");
const R = await load("../src/lib/mcp/switch-rows.ts");
const all = R.allSwitchKeys();
assert(all.length === new Set(all).size && all.length === A.SWITCH_KEYS.length && A.SWITCH_KEYS.every((k) => all.includes(k)), "Turn all covers the main, every module and the high-risk switch, once each");
assert(all[0] === A.MAIN_SWITCH && all.at(-1) === A.HIGH_SWITCH, "in page order: main first, high-risk last");
const rows = R.switchRows({ main: false, high: false, modules: {} });
assert(rows.at(-1).isHighRisk && rows.at(-1).name === "High-risk actions" && rows.filter((x) => x.isHighRisk).length === 1, "one high-risk row, last");
assert(rows.every((x) => x.name && x.changes && x.needs), "every row has a name, what it changes and its permission");
assert(rows.find((x) => x.key === "mcp.write.payments").needs.includes('"Confirm payments"'), "payments needs Confirm payments");
assert(/some actions: .*Owner \/ Admin/.test(rows.find((x) => x.key === "mcp.write.settings").needs), "settings: some actions need Owner / Admin");
assert(A.switchName(A.MAIN_SWITCH) === "Allow AI actions", "the main switch's name in the dialogs and history");

// ── the page: four sections in order, the spec's labels ──
const page = read("src/app/(app)/settings/(center)/ai-connector/page.tsx");
const cards = read("src/app/(app)/settings/(center)/ai-connector/AiActionSwitches.tsx");
const turnAll = read("src/app/(app)/settings/(center)/ai-connector/TurnAllSwitches.tsx");
const history = read("src/app/(app)/settings/(center)/ai-connector/SwitchHistory.tsx");
const at = (src, s) => {
  const i = src.indexOf(s);
  assert(i >= 0, `the page has ${s}`);
  return i;
};
assert(at(page, "<AiActionSwitches") < at(page, 'testId="ai-section-approvals"') && at(page, 'testId="ai-section-approvals"') < at(page, "<SwitchHistory") && at(page, "<SwitchHistory") < at(page, "<AiConnectorClient"), "page order: switches, approvals, change history, then everything else");
assert(at(cards, 'testId="ai-section-main"') < at(cards, 'testId="ai-section-modules"'), "card 1 before card 2");
for (const [src, label] of [
  [cards, 'title="Allow AI actions"'],
  [cards, "The main switch. While it is off, the AI can only look things up. Off by default."],
  [cards, 'title="AI write actions"'],
  [cards, "One switch per module. Each action still needs the person's own permission"],
  [cards, "Needs permission: {row.needs}"],
  [cards, "Works only while Allow AI actions is on."],
  [cards, ">High risk<"],
  [turnAll, "Turn all on"],
  [turnAll, "Turn all off"],
  [turnAll, "Turn all AI actions on?"],
  [turnAll, "Turn all AI actions off?"],
  [turnAll, "only. Other companies keep their own switches."],
  [cards, "only. Every other company has its own and is not changed from here."],
  [turnAll, "This turns on:"],
  [turnAll, "This turns off:"],
  [turnAll, "High-risk actions still need Approve on this page. Every action still uses the person&apos;s own permissions and needs their yes. There is no daily limit on actions."],
  [turnAll, "The AI can then only look things up."],
  [turnAll, "The switches changed since you opened this. Check the list again."],
  [turnAll, "Nothing changed: every switch was already"],
  [page, "AI actions waiting for your approval"],
  [read("src/app/(app)/ai-actions/AiActionsList.tsx"), "Nothing is waiting for your approval."],
  [history, 'title="Change history"'],
  [history, "Every AI action switch change, newest first: who, when, which switch, before and after. ${company} only."],
  [history, "No switch has been changed yet."],
  [history, "Newer"],
  [history, "Older"],
]) assert(src.includes(label), `label: ${label}`);

// ── real Postgres ──
const url = process.env.DATABASE_URL ?? "";
if (!/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) throw new Error("smoke-mcp-switches only runs against a local throwaway Postgres (DATABASE_URL on localhost / 127.0.0.1).");
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };
const { scriptDb } = await load("./_env.ts");
const { db: plain, sql } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(plain, { migrationsFolder: resolve(root, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const { getDb } = await load("../src/db/client.ts");
const db = getDb();
const { ensureMcpTables } = await load("../src/db/ensure-mcp.ts");
const { ensureAuditTrail } = await load("../src/db/ensure-audit-trail.ts");
await ensureMcpTables(db);
assert(await ensureAuditTrail(db), "the audit trail is installed");
const admin = await load("../src/lib/mcp/admin.ts");

const T = `sw${Date.now().toString(36)}`;
await sql.unsafe(`insert into connect.company (id, name, slug) values ('${T}-co', 'Switch Co ${T}', '${T}-co')`);
await sql.unsafe(`insert into connect.member (id, company_id, name, email, role) values ('${T}-own', '${T}-co', 'Owner ${T}', '${T}-own@example.com', 'SUPER_ADMIN')`);
const actor = { memberId: `${T}-own`, name: `Owner ${T}`, email: `${T}-own@example.com`, companyId: `${T}-co` };

const state = async (co = actor.companyId) => Object.fromEntries((await sql.unsafe(`select key, enabled from connect.mcp_action_switch where company_id = '${co}'`)).map((r) => [r.key, r.enabled]));
// Every audit_trail row, whatever its table: a switch change must add exactly one, a no-op none
// (the generic row trigger is not on mcp_settings; the seed insert records nothing).
const audits = async () => Number((await sql.unsafe(`select count(*)::int as n from connect.audit_trail`))[0].n);
// This company's only, as the page shows: other tests leave changes of other companies behind.
const switchAudits = async () => Number((await sql.unsafe(`select count(*)::int as n from connect.audit_trail where table_name = '${A.SWITCH_AUDIT_TABLE}' and company_id = '${actor.companyId}'`))[0].n);
const genericTrigger = async () => Number((await sql.unsafe(`select count(*)::int as n from pg_trigger where tgname = 'audit_trail_row' and tgrelid = 'connect.mcp_settings'::regclass`))[0].n);
assert((await genericTrigger()) === 0, "no generic audit trigger on mcp_settings (migration 0032 / the runtime ensure)");
{
  const ddl = await load("../src/db/audit-trail-ddl.ts");
  const drop = ddl.AUDIT_DDL.find((x) => x.includes("DROP TRIGGER IF EXISTS"));
  await sql.unsafe(`create trigger "audit_trail_row" after insert or update or delete on connect.mcp_settings for each row execute function connect.audit_row()`);
  assert((await genericTrigger()) === 1, "(a stray trigger, as production has before this deploy)");
  await sql.unsafe(drop);
  await sql.unsafe(drop);
  assert((await genericTrigger()) === 0, "the runtime ensure's statement drops it, and runs twice harmlessly");
}
const isAll = (st, v) => all.every((k) => (st[k] === true) === v);
const set = (over) => A.setSwitches(db, { companyId: actor.companyId, keys: all, enabled: true, expected: all, actor, note: "Turn all on", ...over });

// 1. Turn all on: every switch, one audit row each, in one statement.
let a0 = await audits();
let r = await set({});
assert(r.matches && r.changes.length === all.length, `Turn all on changes every switch (${r.changes.length})`);
assert(isAll(await state(), true), "every switch is on");
assert((await audits()) - a0 === all.length, "exactly one audit_trail row per switch that changed, in all of audit_trail (the seed added none)");
const rowsNow = await sql.unsafe(`select * from connect.audit_trail where table_name = '${A.SWITCH_AUDIT_TABLE}' order by id desc limit ${all.length}`);
assert(rowsNow.every((x) => x.actor_member_id === actor.memberId && x.actor_name === actor.name && x.before?.enabled === false && x.after?.enabled === true && x.detail?.note === "Turn all on" && x.action === "switch_on"), "each row: who, before off, after on, the Turn all note");

// 2. Idempotence: nothing to change writes 0 rows.
a0 = await audits();
r = await set({ expected: [] });
assert(r.matches && r.changes.length === 0 && (await audits()) === a0, "Turn all on again: nothing changes, 0 audit_trail rows of any kind");
assert(!(await A.setSwitch(db, "nope", true, actor)), "an unknown key is refused");
assert(await A.setSwitch(db, A.MAIN_SWITCH, true, actor), "single switch already on");
assert((await audits()) === a0, "a switch already in place writes no row");

// 3. expected mismatch → nothing changes (the route answers 409).
await A.setSwitch(db, "mcp.write.inbox", false, actor);
a0 = await audits();
r = await set({ expected: [] }); // the dialog showed "nothing to turn on", but inbox is off now
assert(!r.matches && r.wouldChange.length === 1 && r.wouldChange[0] === "mcp.write.inbox" && r.changes.length === 0, "a stale dialog: refused, says what would change");
assert((await state())["mcp.write.inbox"] === false && (await audits()) === a0, "a refused Turn all changes nothing and writes no row");
r = await set({ expected: ["mcp.write.inbox", "mcp.write.high"] });
assert(!r.matches && (await state())["mcp.write.inbox"] === false, "an expected list with an extra key is refused too");
r = await set({ expected: ["mcp.write.inbox"] });
assert(r.matches && r.changes.length === 1 && (await state())["mcp.write.inbox"] === true, "the exact list goes through");

// 4. Two Turn all off at once with the same dialog: one wins, the other is refused; one row per switch.
a0 = await audits();
const [x1, x2] = await Promise.all([set({ enabled: false, expected: all, note: "Turn all off" }), set({ enabled: false, expected: all, note: "Turn all off" })]);
assert([x1.matches, x2.matches].filter(Boolean).length === 1, `parallel Turn all: exactly one goes through (${x1.matches}/${x2.matches})`);
assert(isAll(await state(), false) && (await audits()) - a0 === all.length, "every switch off, one audit row each, never two");

// 5. Atomicity: a forced failure on one switch leaves every switch unchanged.
await sql.unsafe(`create or replace function connect.zz_switch_fail() returns trigger language plpgsql as $f$ begin if new.key = '${A.HIGH_SWITCH}' then raise exception 'forced switch failure'; end if; return new; end $f$`);
await sql.unsafe(`create trigger zz_switch_fail before update on connect.mcp_action_switch for each row execute function connect.zz_switch_fail()`);
a0 = await audits();
let threw = false;
try {
  await set({});
} catch {
  threw = true;
}
assert(threw && isAll(await state(), false) && (await audits()) === a0, "atomicity: one switch failing leaves every switch off and writes no row");
await sql.unsafe(`drop trigger zz_switch_fail on connect.mcp_action_switch`);

// 6. The audit row is in the same statement: a forced audit failure leaves the switches unchanged.
await sql.unsafe(`create or replace function connect.zz_audit_fail() returns trigger language plpgsql as $f$ begin if new.table_name = '${A.SWITCH_AUDIT_TABLE}' then raise exception 'forced audit failure'; end if; return new; end $f$`);
await sql.unsafe(`create trigger zz_audit_fail before insert on connect.audit_trail for each row execute function connect.zz_audit_fail()`);
threw = false;
try {
  await set({});
} catch {
  threw = true;
}
assert(threw && isAll(await state(), false), "Turn all: a failed audit row leaves every switch off");
threw = false;
try {
  await A.setSwitch(db, A.MAIN_SWITCH, true, actor);
} catch {
  threw = true;
}
assert(threw && (await state())[A.MAIN_SWITCH] === false, "single switch: a failed audit row leaves it off");
await sql.unsafe(`drop trigger zz_audit_fail on connect.audit_trail`);
a0 = await audits();
await A.setSwitch(db, A.MAIN_SWITCH, true, actor.memberId); // the old call shape: the name comes from connect.member
const last = (await sql.unsafe(`select * from connect.audit_trail where table_name = '${A.SWITCH_AUDIT_TABLE}' order by id desc limit 1`))[0];
assert((await audits()) - a0 === 1 && last.record_id === A.MAIN_SWITCH && last.actor_name === actor.name && last.detail === null && last.action === "switch_on", "single switch: one row, the person's name, no note");

// 7. The change history read: newest first, 25 a page.
const h = await admin.switchHistory(db, actor.companyId, "1");
assert(h.page === 1 && h.pageSize === 25 && h.total === (await switchAudits()) && h.total > 0, "history: page 1, 25 a page, the total");
assert(h.changes[0].key === A.MAIN_SWITCH && h.changes[0].name === "Allow AI actions" && h.changes[0].before === false && h.changes[0].after === true && h.changes[0].by === actor.name && h.changes[0].note === "", "history: the newest change first, Off → On, who");
assert(h.changes.some((c) => c.note === "Turn all off" && c.before === true && c.after === false), "history: the Turn all note under the switch");
const ats = h.changes.map((c) => Date.parse(c.at));
assert(ats.every((t, i) => i === 0 || t <= ats[i - 1]), "history: newest first");
const h2 = await admin.switchHistory(db, actor.companyId, "2");
assert(h2.page === 2 && h2.changes.length === Math.max(0, Math.min(25, h.total - 25)) && (h2.changes.length === 0 || h2.changes[0].id !== h.changes[0].id), "history: page 2 continues");
assert((await admin.switchHistory(db, actor.companyId, "abc")).page === 1 && (await admin.switchHistory(db, actor.companyId, "-4")).page === 1, "history: a bad page reads page 1");


// 8. One company's switches are that company's only (security audit 2026-12-25).
await sql.unsafe(`insert into connect.company (id, name, slug) values ('${T}-co2', 'Second Co ${T}', '${T}-co2')`);
await sql.unsafe(`insert into connect.member (id, company_id, name, email, role) values ('${T}-own2', '${T}-co2', 'Owner ${T}', '${T}-own@example.com', 'SUPER_ADMIN')`);
const co2 = `${T}-co2`;
await set({ enabled: false, expected: [A.MAIN_SWITCH], note: "Turn all off" });
await set({});
const none = (sw) => !sw.main && !sw.high && Object.values(sw.modules).every((v) => !v);
const on1 = await A.readSwitches(db, actor.companyId);
assert(on1.main && on1.high && Object.values(on1.modules).every(Boolean), "company 1: everything on");
assert(none(await A.readSwitches(db, co2)) && Object.keys(await state(co2)).length === 0, "company 2 is untouched: every switch still off");
const send = cat.catalogEntry("send_message");
assert(A.switchRefusal(on1, send) === null && A.switchRefusal(await A.readSwitches(db, co2), send) === A.ACTIONS_OFF_MESSAGE, "the same action is open in company 1 and refused in company 2");
assert(none(await A.pgActionStore(db, co2).switches()) && (await A.pgActionStore(db, actor.companyId).switches()).main, "propose / confirm read the acting person's company");
assert((await admin.switchHistory(db, co2, "1")).total === 0, "company 2's change history has none of company 1's changes");
await A.setSwitch(db, A.MAIN_SWITCH, true, `${T}-own2`); // the same email, the row of company 2
assert((await A.readSwitches(db, co2)).main, "company 2 turned on by itself");
await set({ enabled: false, note: "Turn all off" });
assert(none(await A.readSwitches(db, actor.companyId)) && (await A.readSwitches(db, co2)).main, "turning company 1 off leaves company 2 on");
const h3 = await admin.switchHistory(db, co2, "1");
assert(h3.total === 1 && h3.changes[0].key === A.MAIN_SWITCH, "its own history has its own change");
// The old, company-less table opens nothing.
await sql.unsafe(`insert into connect.mcp_settings (key, enabled) select k, true from jsonb_array_elements_text('${JSON.stringify(all)}'::jsonb) k on conflict (key) do update set enabled = true`);
assert(none(await A.readSwitches(db, actor.companyId)), "a switch left on in the old table counts for nobody");
await sql.unsafe(`delete from connect.mcp_settings`);
threw = false;
try {
  await set({ companyId: "" });
} catch {
  threw = true;
}
assert(threw, "no company given: refused");
const ov = await admin.adminOverview(db, co2);
assert(ov.actions.company.id === co2 && ov.actions.company.name === `Second Co ${T}` && ov.actions.switches.main && !ov.actions.switches.high, "the page shows the current company's name and its switches");
// Both write paths compare the company the page showed with the session's, and pass the session's.
for (const [what, src] of [["single switch", single], ["Turn all", allRoute]]) {
  const cmp = src.search(/companyId !== g\.me\.companyId/);
  assert(cmp > 0 && cmp < src.indexOf("setSwitches(db") && /setSwitches\(db, \{\s*companyId: g\.me\.companyId/.test(src), `${what}: a page left open on another company changes nothing`);
}
assert(!/mcp_settings/.test(read("src/lib/mcp/actions.ts") + read("src/lib/mcp/admin.ts") + read("src/lib/ai-drafts.ts")), "nothing reads the old table");

await sql.unsafe(`delete from connect.mcp_action_switch where company_id in ('${T}-co', '${T}-co2')`);
await sql.end();
console.log(`smoke-mcp-switches: ok (${n} assertions)`);
process.exit(0);
