// Pure smoke (no DB, no ERP) for the independent review of PR #277, M3, and the
// owner's decision of 2026-12-30: an active Houzs ERP account opens every company
// ticked for its person; any other account opens its own ERP's company only, at
// sign-in and on every company switch; and an active Houzs ERP account's wrong
// password is never retried at Hookka or Conts.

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

// Somebody with no Houzs ERP account: each ERP's password opens its own company only.
const rows = [
  { id: "m-houzs", companyName: "Houzs Century", companyCode: "HOUZS", houzsAccount: false },
  { id: "m-2990", companyName: "2990's Home", companyCode: "2990", houzsAccount: false },
  { id: "m-hookka", companyName: "Hookka", companyCode: null, houzsAccount: false },
  { id: "m-conts", companyName: "The Conts", companyCode: "THECONTS", houzsAccount: false },
];
const ids = (rs, system) => E.rowsForSystem(rs, system).map((r) => r.id).join();
assert(ids(rows, "hookka") === "m-hookka", "a Hookka-verified sign-in gets the Hookka row only, never Houzs or 2990");
assert(ids(rows, "conts") === "m-conts", "a Conts-verified sign-in gets the Conts row only");
assert(ids(rows, "houzs") === "m-houzs,m-2990", "a Houzs-verified sign-in gets Houzs and 2990");
assert(ids(rows.slice(0, 2), "hookka") === "", "Houzs rows only + a Hookka password: no way in");

// The same person with an active Houzs ERP account: that account opens them all, and nothing else opens any.
const withAccount = rows.map((r) => ({ ...r, houzsAccount: true }));
assert(ids(withAccount, "houzs") === "m-houzs,m-2990,m-hookka,m-conts", "a Houzs ERP account opens every company they hold");
assert(ids(withAccount, "hookka") === "" && ids(withAccount, "conts") === "", "their Hookka or Conts password opens none");
// Switched off by Hookka: only Hookka letting them in turns it on again.
const off = { id: "m-hookka", companyName: "Hookka", companyCode: null, status: "disabled" };
assert(ids([{ ...off, houzsAccount: true }], "houzs") === "", "a Houzs ERP account does not open a row Hookka switched off");
assert(ids([{ ...off, houzsAccount: false }], "hookka") === "m-hookka", "Hookka letting the person in does");
assert(ids([{ id: "m-houzs", companyName: "Houzs Century", companyCode: "HOUZS", status: "disabled", houzsAccount: true }], "houzs") === "m-houzs", "nor is a Houzs row kept shut from the Houzs ERP");

// Order: Houzs first on every address, so nobody with an account there is let in by another ERP.
assert(E.loginOrder("houzs", ["hookka", "conts"]).join() === "houzs,hookka,conts", "Houzs address: Houzs first");
assert(E.loginOrder("2990", ["hookka", "conts"]).join() === "houzs,hookka,conts", "2990 address: Houzs first");
assert(E.loginOrder("hookka", ["conts", "hookka"]).join() === "houzs,hookka,conts", "Hookka address: Houzs, then Hookka");
assert(E.loginOrder("conts", ["hookka", "conts"]).join() === "houzs,conts,hookka", "The Conts address: Houzs, then Conts");
assert(E.loginOrder("conts", ["hookka"]).join() === "houzs,hookka", "an ERP not configured is never asked");

// Which password signed the row's sessions so far.
assert(E.signedBy({ companyName: "Hookka", loginSystem: null }) === "hookka" && E.signedBy({ companyName: "Hookka", loginSystem: "houzs" }) === "houzs", "nothing stored: the company's own ERP; else the stored one");
assert(E.signedBy({ companyName: "Hookka", loginSystem: "bogus" }) === "hookka", "an unknown stored value counts as none");

// Switching.
const houzsRow = { companyCode: "HOUZS", companyName: "Houzs Century", houzsAccount: false };
const row2990 = { companyCode: "2990", companyName: "2990's Home", houzsAccount: false };
const hookkaRow = { companyCode: null, companyName: "Hookka", houzsAccount: false };
const contsRow = { companyCode: "THECONTS", companyName: "The Conts", houzsAccount: false };
const mine = (r) => ({ ...r, houzsAccount: true });
assert(E.switchRefusal(hookkaRow, houzsRow) === E.OTHER_ERP_COMPANY, "a Hookka session cannot switch into Houzs");
assert(E.switchRefusal(hookkaRow, contsRow) === E.OTHER_ERP_COMPANY, "nor into The Conts");
assert(E.switchRefusal(houzsRow, row2990) === null, "Houzs <-> 2990 stays as before");
assert(E.switchRefusal(mine(houzsRow), mine(hookkaRow)) === null && E.switchRefusal(mine(hookkaRow), mine(contsRow)) === null && E.switchRefusal(mine(contsRow), mine(row2990)) === null, "with a Houzs ERP account: between all four");
assert(!/Hookka|Conts|own company/i.test(E.noCompanyFor("houzs")) && /Conts ERP/.test(E.noCompanyFor("conts")), "nobody with a Houzs ERP account is sent to try another ERP's");

// The actions apply it.
const src = (p) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const login = src("../src/app/login/actions.ts");
assert(login.includes("const opened = rowsForSystem(all, verifiedBy);") && login.includes("pickLoginRow(opened, host)") && login.includes("houzsAccount: accounts.has(r.id)") && login.includes("if (accounts.failed) return unread;"), "login() picks only among the rows the verifying ERP opens, and stops when it cannot tell");
assert(!/pickLoginRow\(rows, host\)|pickLoginRow\(all, host\)/.test(login), "never among all of the email's rows");
assert(login.includes('h.kind === "wrongPassword"') && /wrongPassword"\) \{[\s\S]{0,200}return \{ error: "Wrong email or password\." \}/.test(login), "an active Houzs account's wrong password ends the sign-in");
assert(login.includes("loginOrder(brandForHost(host).key, configuredErps(env))"), "the ERPs are asked in loginOrder");
assert((login.match(/verifiedBy = /g) ?? []).length >= 4, "every verified path records its ERP");
assert(login.indexOf("claimRow(db, m.id, verifiedBy)") > 0 && login.indexOf("claimRow(db, m.id, verifiedBy)") < login.indexOf("signHandoff(m.id") && login.indexOf("claimRow(db, m.id, verifiedBy)") < login.indexOf("signSession(m.id"), "the row is this ERP's before its session or pass is signed");
const lockAt = login.indexOf("isLockedOut(await recentFailedSignIns(db, email, ip))");
assert(lockAt > 0 && lockAt < login.indexOf("loginOrder("), "the lockout is checked before any ERP is asked");
const companies = src("../src/lib/companies.ts");
assert(companies.includes("systemOf(c) === mine") && companies.includes("houzsAccounts("), "the company switcher lists only rows the session row's ERP opens");
const actions = src("../src/app/company-actions.ts");
const sw = actions.slice(actions.indexOf("export async function switchCompany("), actions.indexOf("export async function createCompany("));
assert(/here\.system !== choice\.system\) redirect/.test(sw) && sw.indexOf("here.system !== choice.system") < sw.indexOf(".insert(member)"), "switchCompany refuses a row another ERP opens before re-signing");
assert(sw.indexOf("claimRow(db, row.id, here.system)") > 0 && sw.indexOf("claimRow(") < sw.indexOf("signHandoff(") && sw.indexOf("claimRow(") < sw.indexOf("setSessionCookie("), "and takes the row over first");
const cr = actions.slice(actions.indexOf("export async function createCompany("));
assert(cr.includes("switchRefusal(") && cr.indexOf("switchRefusal(") < cr.indexOf("createConnectCompany("), "createCompany stays inside the session's ERP");
assert(cr.indexOf("claimRow(") > 0 && cr.indexOf("claimRow(") < cr.indexOf("setSessionCookie("), "and takes the new row over first");
assert(!/^\s*["']use server["']/m.test(src("../src/lib/login-erp.ts")), "login-erp.ts is not a public server action");
// Nobody sets it per person any more: no button, no action, nothing for the AI Connector.
for (const p of ["../src/app/(app)/settings/(center)/team/actions.ts", "../src/app/(app)/settings/(center)/team/TeamClient.tsx", "../src/lib/member-login.ts", "../src/lib/i18n/dict.ts", "../src/lib/mcp/write-catalog.ts", "../src/lib/mcp/write-registry.ts"]) {
  assert(!/setHouzsLogin|setLoginSystem|set_houzs_login|houzsLogin\b|pressHouzs/.test(src(p)), `no per-person sign-in switch in ${p}`);
}
const ml = src("../src/lib/member-login.ts");
assert(!/^\s*["']use server["']/m.test(ml), "member-login.ts is not a public server action");
// The sign-in page says which password to use, in both languages.
const view = src("../src/app/login/LoginView.tsx");
assert(view.includes("{L.which}") && (src("../src/lib/i18n/dict.ts").match(/^    which: ".*Houzs ERP.*",$/gm) ?? []).length === 2, "the sign-in page says which password to use");
const cm = src("../src/lib/current-member.ts");
assert(/sessionStateFor\(db, m\.id, sessionIssuedAt\(token\)\);\s*if \(cutOff !== "ok"\) return/.test(cm), "a web session signed before its row was taken over, or whose cut-off cannot be read, is refused");
assert(/sessionStillValidFor\(db, m\.id, handoffIssuedAt\(pass\)\)/.test(src("../src/app/api/session/handoff/route.ts")), "and so is a handoff pass");
assert(!/\.catch\(\(\) => undefined\)/.test(ml) && /pgCode\(e\) !== "42P01"\) throw e/.test(ml) && /db\.transaction\(/.test(ml), "taking a row over: one transaction, only a missing table passed over");


// The AI app's Allow step survives the hand-over, and each ERP's reset page is linked.
const links = resetLinks({ ERP_API_BASE: "https://h.test/", HOOKKA_LOGIN_URL: "https://k.test" }).map((r) => r.href);
assert(links.join() === "https://h.test/#forgot,https://k.test/forgot-password,https://erp.theconts.com/", "one reset page per ERP");

const signIn = src("../src/app/login/actions.ts");
assert(signIn.includes("&mcp=${mcp}") && signIn.indexOf("MCP_RETURN_COOKIE)?.value") < signIn.indexOf("if (origin) return"), "the Allow step is read before the hand-over");
assert(src("../src/app/api/session/handoff/route.ts").includes("/api/mcp/oauth/authorize?request=${mcp}"), "and the hand-over goes on to it");
console.log(`smoke-login-erp: ok (${n} assertions)`);
