// Pure smoke (no DB, no ERP) for the independent review of PR #277, M3: a
// sign-in verified by one ERP opens only that ERP's companies, at sign-in and
// on every company switch, and an active Houzs ERP account's wrong password is
// never retried at Hookka or Conts.

import { readFileSync } from "node:fs";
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

// Switching.
const houzs = { code: "HOUZS", name: "Houzs Century" };
const n2990 = { code: "2990", name: "2990's Home" };
const hookka = { code: null, name: "Hookka" };
assert(E.switchRefusal(hookka, houzs) === E.OTHER_ERP_COMPANY, "a Hookka session cannot switch into Houzs");
assert(E.switchRefusal(houzs, hookka) === E.OTHER_ERP_COMPANY, "a Houzs session cannot switch into Hookka");
assert(E.switchRefusal(houzs, n2990) === null, "Houzs <-> 2990 stays as before");

// The actions apply it.
const src = (p) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const login = src("../src/app/login/actions.ts");
assert(login.includes("pickLoginRow(rowsForSystem(all, verifiedBy), host)"), "login() picks only among the verifying ERP's rows");
assert(!/pickLoginRow\(rows, host\)|pickLoginRow\(all, host\)/.test(login), "never among all of the email's rows");
assert(login.includes('h.kind === "wrongPassword"') && /wrongPassword"\) \{[\s\S]{0,200}return \{ error: "Wrong email or password\." \}/.test(login), "an active Houzs account's wrong password ends the sign-in");
assert(login.includes("loginOrder(brandForHost(host).key, configuredErps(env))"), "the ERPs are asked in loginOrder");
assert((login.match(/verifiedBy = /g) ?? []).length >= 4, "every verified path records its ERP");
const lockAt = login.indexOf("isLockedOut(await recentFailedSignIns(db, email, ip))");
assert(lockAt > 0 && lockAt < login.indexOf("loginOrder("), "the lockout is checked before any ERP is asked");
const companies = src("../src/lib/companies.ts");
assert(companies.includes("companyErp(c) === companyErp(own)"), "the company switcher lists only the same ERP's companies");
const actions = src("../src/app/company-actions.ts");
const sw = actions.slice(actions.indexOf("export async function switchCompany("), actions.indexOf("export async function createCompany("));
assert(sw.includes("switchRefusal(") && sw.indexOf("switchRefusal(") < sw.indexOf(".insert(member)"), "switchCompany refuses another ERP's company before re-signing");
const cr = actions.slice(actions.indexOf("export async function createCompany("));
assert(cr.includes("switchRefusal(") && cr.indexOf("switchRefusal(") < cr.indexOf("createConnectCompany("), "createCompany stays inside the session's ERP");
assert(!/^\s*["']use server["']/m.test(src("../src/lib/login-erp.ts")), "login-erp.ts is not a public server action");

console.log(`smoke-login-erp: ok (${n} assertions)`);
