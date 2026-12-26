// Pure smoke (no DB, no ERP) for the independent review of PR #277, M3: a
// sign-in verified by one ERP opens only that ERP's companies, at sign-in and
// on every company switch, and an active Houzs ERP account's wrong password is
// never retried at Hookka or Conts.

import { readFileSync } from "node:fs";
import { resetLinks } from "../src/lib/reset-links.ts";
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
const E = await load("../src/lib/login-erp.ts");

// Which ERP opens which company.
assert(E.companyErp({ code: "HOUZS", name: "Houzs Century" }) === "houzs", "HOUZS: Houzs ERP");
assert(E.companyErp({ code: "2990", name: "2990's Home" }) === "houzs", "2990: Houzs ERP");
assert(E.companyErp({ code: null, name: "Hookka" }) === "hookka", "Hookka (Connect-only, no code): Hookka ERP");
assert(E.companyErp({ code: "THECONTS", name: "The Conts" }) === "conts", "THECONTS: Conts ERP");
assert(E.companyErp({ code: null, name: "ZZTEST Pop-up" }) === "houzs", "an unknown Connect-only company: the strictest (Houzs ERP)");

// The exploit: a Hookka password, and the same email holds Houzs, 2990 and Hookka rows.
const rows = [
  { id: "m-houzs", companyName: "Houzs Century", companyCode: "HOUZS" },
  { id: "m-2990", companyName: "2990's Home", companyCode: "2990" },
  { id: "m-hookka", companyName: "Hookka", companyCode: null },
  { id: "m-conts", companyName: "The Conts", companyCode: "THECONTS" },
];
assert(E.rowsForSystem(rows, "hookka").map((r) => r.id).join() === "m-hookka", "a Hookka-verified sign-in gets the Hookka row only, never Houzs or 2990");
assert(E.rowsForSystem(rows, "conts").map((r) => r.id).join() === "m-conts", "a Conts-verified sign-in gets the Conts row only");
assert(E.rowsForSystem(rows, "houzs").map((r) => r.id).join() === "m-houzs,m-2990", "a Houzs-verified sign-in gets Houzs and 2990");
assert(E.rowsForSystem(rows.slice(0, 2), "hookka").length === 0, "Houzs rows only + a Hookka password: no way in");

// Order: Houzs first, except on Hookka's / Conts's own address.
assert(E.loginOrder("houzs", ["hookka", "conts"]).join() === "houzs,hookka,conts", "Houzs address: Houzs first");
assert(E.loginOrder("2990", ["hookka", "conts"]).join() === "houzs,hookka,conts", "2990 address: Houzs first");
assert(E.loginOrder("hookka", ["hookka", "conts"]).join() === "hookka,houzs,conts", "Hookka address: Hookka first");
assert(E.loginOrder("conts", ["hookka"]).join() === "houzs,hookka", "an ERP not configured is never asked");

// Owner decision 2026-12-16: a Super Admin may mark one person's Hookka / Conts row "houzs".
const marked = [
  { id: "m-houzs", companyName: "Houzs Century", companyCode: "HOUZS", loginSystem: null },
  { id: "m-hookka-marked", companyName: "Hookka", companyCode: null, loginSystem: "houzs" },
  { id: "m-conts", companyName: "The Conts", companyCode: "THECONTS", loginSystem: null },
];
assert(E.rowsForSystem(marked, "houzs").map((r) => r.id).join() === "m-houzs,m-hookka-marked", "a Houzs login reaches a Hookka row marked houzs");
assert(!E.rowsForSystem(rows, "houzs").some((r) => r.id === "m-hookka"), "a Houzs login does not reach an unmarked Hookka row");
assert(E.rowsForSystem(marked, "hookka").length === 0, "a Hookka login cannot reach a Hookka row marked houzs");
assert(E.rowsForSystem(marked, "conts").map((r) => r.id).join() === "m-conts", "Conts reaches its own unmarked row");
assert(E.rowsForSystem([{ id: "x", companyName: "Hookka", loginSystem: "hookka" }], "hookka").length === 1, "a row marked with its own ERP is its own");
assert(E.rowSystem({ companyName: "Hookka", loginSystem: "bogus" }) === "hookka", "an unknown stored marker counts as none");

// Switching: by the two rows' markers, not the two companies.
const houzsRow = { companyCode: "HOUZS", companyName: "Houzs Century", loginSystem: null };
const row2990 = { companyCode: "2990", companyName: "2990's Home", loginSystem: null };
const hookkaRow = { companyCode: null, companyName: "Hookka", loginSystem: null };
const hookkaMarked = { ...hookkaRow, loginSystem: "houzs" };
assert(E.switchRefusal(hookkaRow, houzsRow) === E.OTHER_ERP_COMPANY, "an unmarked Hookka session cannot switch into Houzs");
assert(E.switchRefusal(houzsRow, hookkaRow) === E.OTHER_ERP_COMPANY, "a Houzs session cannot switch into an unmarked Hookka row");
assert(E.switchRefusal(houzsRow, row2990) === null, "Houzs <-> 2990 stays as before");
assert(E.switchRefusal(houzsRow, hookkaMarked) === null && E.switchRefusal(hookkaMarked, row2990) === null && E.switchRefusal(hookkaMarked, houzsRow) === null, "Houzs -> marked Hookka -> 2990 / Houzs and back");

// Who may set it.
const sup = { role: "SUPER_ADMIN" };
assert(E.markerRefusal({ role: "OWNER" }, { companyName: "Hookka" }, "houzs") === E.MARKER_ONLY_SUPER, "an owner cannot set it");
assert(E.markerRefusal({ role: "ADMIN" }, { companyName: "Hookka" }, null) === E.MARKER_ONLY_SUPER, "nor clear it");
assert(E.markerRefusal(sup, { companyName: "Hookka" }, "houzs") === null && E.markerRefusal(sup, { companyCode: "THECONTS", companyName: "The Conts" }, null) === null, "a Super Admin sets and clears it on Hookka / Conts");
assert(E.markerRefusal(sup, { companyCode: "HOUZS", companyName: "Houzs Century" }, "houzs") === E.MARKER_NOT_HERE, "never on a Houzs / 2990 row");
assert(E.markerRefusal(sup, { companyName: "Hookka" }, "conts") === E.MARKER_NOT_HERE, "only to houzs or back to its own ERP");

// The actions apply it.
const src = (p) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const login = src("../src/app/login/actions.ts");
assert(login.includes("const opened = rowsForSystem(all, verifiedBy);") && login.includes("pickLoginRow(opened, host)") && /loginSystem: marks\.get\(r\.id\)\?\.loginSystem/.test(login), "login() picks only among the verifying ERP's rows, markers included");
assert(!/pickLoginRow\(rows, host\)|pickLoginRow\(all, host\)/.test(login), "never among all of the email's rows");
assert(login.includes('h.kind === "wrongPassword"') && /wrongPassword"\) \{[\s\S]{0,200}return \{ error: "Wrong email or password\." \}/.test(login), "an active Houzs account's wrong password ends the sign-in");
assert(login.includes("loginOrder(brandForHost(host).key, configuredErps(env))"), "the ERPs are asked in loginOrder");
assert((login.match(/verifiedBy = /g) ?? []).length >= 4, "every verified path records its ERP");
const lockAt = login.indexOf("isLockedOut(await recentFailedSignIns(db, email, ip))");
assert(lockAt > 0 && lockAt < login.indexOf("loginOrder("), "the lockout is checked before any ERP is asked");
const companies = src("../src/lib/companies.ts");
assert(companies.includes("systemOf(c) === mine") && companies.includes("memberLogins("), "the company switcher lists only rows with the session row's ERP, by marker");
const actions = src("../src/app/company-actions.ts");
const sw = actions.slice(actions.indexOf("export async function switchCompany("), actions.indexOf("export async function createCompany("));
assert(/here\.system !== choice\.system\) redirect/.test(sw) && sw.indexOf("here.system !== choice.system") < sw.indexOf(".insert(member)"), "switchCompany refuses a row of another login system before re-signing");
const cr = actions.slice(actions.indexOf("export async function createCompany("));
assert(cr.includes("switchRefusal(") && cr.indexOf("switchRefusal(") < cr.indexOf("createConnectCompany("), "createCompany stays inside the session's ERP");
assert(!/^\s*["']use server["']/m.test(src("../src/lib/login-erp.ts")), "login-erp.ts is not a public server action");
// The marker is set from the Team page only: Super Admin, audited, never through the AI Connector.
const team = src("../src/app/(app)/settings/(center)/team/actions.ts");
const sh = team.slice(team.indexOf("export async function setHouzsLogin("));
assert(/me\.role !== "SUPER_ADMIN"\) return;/.test(sh) && sh.indexOf('"SUPER_ADMIN"') < sh.indexOf("setLoginSystem("), "setHouzsLogin is a Super Admin's, checked before the change");
const ml = src("../src/lib/member-login.ts");
assert(/markerRefusal\(me,/.test(ml) && /action: "login_system_changed"/.test(ml) && /sessions_valid_after = now\(\)/.test(ml) && /mcp_oauth_codes" set used_at = now\(\)/.test(ml), "setLoginSystem re-checks, audits, ends the row's sessions and voids its sign-in codes");
assert(!/^\s*["']use server["']/m.test(ml), "member-login.ts is not a public server action");
assert(/no\(TEAM, "setHouzsLogin", "set_houzs_login"/.test(src("../src/lib/mcp/write-catalog.ts")) && !/setHouzsLogin|setLoginSystem|set_houzs_login/.test(src("../src/lib/mcp/write-registry.ts")), "excluded from the AI Connector's catalogue and absent from its registry");
const cm = src("../src/lib/current-member.ts");
assert(/sessionStateFor\(db, m\.id, sessionIssuedAt\(token\)\);\s*if \(cutOff !== "ok"\) return/.test(cm), "a web session signed before a marker change, or whose cut-off cannot be read, is refused");
assert(/sessionStillValidFor\(db, m\.id, handoffIssuedAt\(pass\)\)/.test(src("../src/app/api/session/handoff/route.ts")), "and so is a handoff pass");
assert(!/\.catch\(\(\) => undefined\)/.test(ml) && /pgCode\(e\) !== "42P01"\) throw e/.test(ml) && /db\.transaction\(/.test(ml) && /insertAuditEvent\(t,/.test(ml), "setLoginSystem: one transaction, audit inside it, only a missing table passed over");


// The AI app's Allow step survives the hand-over, and each ERP's reset page is linked.
const links = resetLinks({ ERP_API_BASE: "https://h.test/", HOOKKA_LOGIN_URL: "https://k.test" }).map((r) => r.href);
assert(links.join() === "https://h.test/#forgot,https://k.test/forgot-password,https://erp.theconts.com/", "one reset page per ERP");

const signIn = src("../src/app/login/actions.ts");
assert(signIn.includes("&mcp=${mcp}") && signIn.indexOf("MCP_RETURN_COOKIE)?.value") < signIn.indexOf("if (origin) return"), "the Allow step is read before the hand-over");
assert(src("../src/app/api/session/handoff/route.ts").includes("/api/mcp/oauth/authorize?request=${mcp}"), "and the hand-over goes on to it");
console.log(`smoke-login-erp: ok (${n} assertions)`);
