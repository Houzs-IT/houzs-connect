// Pure smoke (no DB) for staging's "view as" (PR #230), hardened 2026-12-16:
//   1. lib/current-member.ts viewAsTarget re-checks the cookie's member: same
//      company as the signer, active, access not removed.
//   2. Nobody below Super Admin may view as a Super Admin (lib/permissions.ts
//      mayViewAs), checked when the cookie is set and on every read.
//   3. Switching / creating a company and signing out read the real signer
//      (getSignedInMember), never the member viewed as, and drop the cookie.

import fs from "node:fs";

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const bodyOf = (src, head) => {
  const from = src.indexOf(head);
  assert(from >= 0, `${head} exists`);
  const end = src.indexOf("\n}\n", from);
  return src.slice(from, end < 0 ? undefined : end);
};

// ── Rule 2: rank, run for real on the function's own expression ──
const perms = read("src/lib/permissions.ts");
const expr = bodyOf(perms, "export function mayViewAs(").match(/return ([^;]+);/)?.[1];
assert(expr, "mayViewAs has a single return expression");
const mayViewAs = new Function("signer", "target", `return ${expr};`);
const ROLES = ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "AGENT", "SALES", "VIEWER", "DRIVER"];
for (const signer of ["SUPER_ADMIN", "OWNER", "ADMIN"]) {
  for (const target of ROLES) {
    const want = signer === "SUPER_ADMIN" || target !== "SUPER_ADMIN";
    assert(mayViewAs(signer, target) === want, `${signer} viewing as ${target}: ${want ? "allowed" : "refused"}`);
  }
}

const cm = read("src/lib/current-member.ts");
const target = bodyOf(cm, "async function viewAsTarget(");
// ── Rule 1: same company, active, access not removed ──
assert(/eq\(member\.id, id\)/.test(target) && /eq\(member\.companyId, real\.companyId\)/.test(target), "viewAsTarget looks the cookie's id up in the signer's company only");
assert(/!m\.active/.test(target), "viewAsTarget refuses an inactive member");
assert(/isAccessRemoved\(db, m\.email\)/.test(target), "viewAsTarget refuses a member whose access was removed");
// ── Rule 2 in both places ──
assert(/mayViewAs\(real\.role, m\.role\)/.test(target), "viewAsTarget refuses a higher-ranked member");
const va = read("src/app/view-as-actions.ts");
const viewAs = bodyOf(va, "export async function viewAs(");
assert(read("src/components/shell/StagingViewAs.tsx").includes("mayViewAs(real.role, p.role)"), "the picker lists only people the signer may view as");
assert(/columns: \{[^}]*role: true/.test(viewAs) && /mayViewAs\(real\.role, target\.role\)/.test(viewAs), "viewAs refuses to set the cookie for a higher-ranked member");

// ── Rule 3: session-minting actions use the real signer and drop the cookie ──
const co = read("src/app/company-actions.ts");
assert(!co.includes("getCurrentMember"), "company-actions.ts never reads the viewed-as member");
for (const fn of ["switchCompany", "createCompany"]) {
  assert(bodyOf(co, `export async function ${fn}(`).includes("await getSignedInMember()"), `${fn} mints the session from getSignedInMember()`);
}
assert(bodyOf(co, "async function setSessionCookie(").includes("jar.delete(VIEW_AS_COOKIE)"), "re-signing the session drops the view-as cookie");
const handoff = read("src/app/api/session/handoff/route.ts");
assert(handoff.includes("res.cookies.delete(VIEW_AS_COOKIE)"), "a switch carried to another address drops the view-as cookie there");
const login = read("src/app/login/actions.ts");
const logout = bodyOf(login, "export async function logout(");
assert(logout.includes("await getSignedInMember()") && !logout.includes("getCurrentMember"), "logout audits the real signer");
assert(logout.includes("jar.delete(VIEW_AS_COOKIE)"), "logout drops the view-as cookie");

console.log(`view-as smoke: ${n} assertions passed`);
