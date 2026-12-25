// Pure smoke (no DB) for security audit 2026-12-15 CN-03: removing or restoring
// someone's Connect sign-in is global, so a company owner / admin may do it only
// for a person wholly in their own company, never for a Super Admin, and never
// undo a Super Admin's removal. A Super Admin may do either for anyone.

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
const S = await load("../src/lib/team-scope.ts");

const contsAdmin = { role: "ADMIN", companyId: "conts" };
const houzsOwner = { role: "OWNER", companyId: "houzs" };
const superAdmin = { role: "SUPER_ADMIN", companyId: "houzs" };
const houzsStaff = [{ companyId: "houzs", role: "AGENT" }];
const twoCompanies = [{ companyId: "houzs", role: "AGENT" }, { companyId: "conts", role: "AGENT" }];
const houzsSuper = [{ companyId: "houzs", role: "SUPER_ADMIN" }];

// Remove.
assert(S.removeAccessRefusal(contsAdmin, houzsStaff) === S.OTHER_COMPANY, "a Conts admin cannot remove a Houzs person (the audit's exploit)");
assert(S.removeAccessRefusal(houzsOwner, houzsStaff) === null, "a Houzs owner can remove their own company's person");
assert(S.removeAccessRefusal(houzsOwner, twoCompanies) === S.OTHER_COMPANY, "not someone who also works in another company");
assert(S.removeAccessRefusal(houzsOwner, houzsSuper) === S.ONLY_SUPER_FOR_SUPER, "never a Super Admin");
assert(S.removeAccessRefusal(superAdmin, twoCompanies) === null && S.removeAccessRefusal(superAdmin, houzsSuper) === null, "a Super Admin can remove anyone");

// Restore.
assert(S.restoreAccessRefusal(contsAdmin, houzsStaff, "ADMIN") === S.OTHER_COMPANY, "a Conts admin cannot restore a Houzs person");
assert(S.restoreAccessRefusal(houzsOwner, houzsStaff, "ADMIN") === null, "an owner can undo an admin's removal in their own company");
assert(S.restoreAccessRefusal(houzsOwner, houzsStaff, "SUPER_ADMIN") === S.REMOVED_BY_SUPER, "not a removal a Super Admin made (a dismissed employee)");
assert(S.restoreAccessRefusal(houzsOwner, houzsStaff, null) === S.UNKNOWN_REMOVER, "not when who removed them is unknown");
assert(S.restoreAccessRefusal(houzsOwner, houzsSuper, "ADMIN") === S.ONLY_SUPER_FOR_SUPER, "never a removed Super Admin");
assert(S.restoreAccessRefusal(superAdmin, twoCompanies, "SUPER_ADMIN") === null, "a Super Admin can restore anyone");

// The actions apply it.
const src = readFileSync(new URL("../src/app/(app)/settings/(center)/team/actions.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const body = (fn) => {
  const from = src.indexOf(`export async function ${fn}(`);
  assert(from >= 0, `${fn} exists`);
  const next = src.indexOf("\nexport ", from + 10);
  return src.slice(from, next < 0 ? undefined : next);
};
const rm = body("removeAccess");
assert(rm.indexOf("removeAccessRefusal(me, [...rs, ...elsewhere])") > 0 && rm.indexOf("removeAccessRefusal(me, [...rs, ...elsewhere])") < rm.indexOf("insert into connect.access_removed"), "removeAccess checks the scope before removing anything");
const rs = body("restoreAccess");
assert(rs.indexOf("restoreAccessRefusal(") > 0 && rs.indexOf("restoreAccessRefusal(") < rs.indexOf("delete from connect.access_removed"), "restoreAccess checks the scope before restoring anything");
assert(/removed_by_role/.test(body("fetchTeam")) && /canRestore: removedRows[\s\S]{0,200}every\(\(x\) => !restoreAccessRefusal\(/.test(body("fetchTeam")), "the Team page shows Restore only when it would be allowed");
// Review of #277: the person's rows are found whatever the stored email's case. With
// eq(member.email, …), "Alice@…" in another company was missed, so the scope check
// saw only one company and an owner removed someone who also works elsewhere.
for (const [fn, b] of [["removeAccess", rm], ["restoreAccess", rs]]) {
  assert(!/eq\(member\.email, target\)/.test(b), `${fn} never compares the email case-sensitively`);
  assert(/lower\(\$\{member\.email\}\) = \$\{target\}/.test(b), `${fn} compares lower(member.email)`);
}
assert(/set\(\{ active: false \}\)\.where\(sql`lower\(\$\{member\.email\}\) = \$\{target\} or \$\{member\.erpUserId\} = \$\{erpId\}::int`\)/.test(rm), "removeAccess deactivates every row of the person, by email and by ERP id");
assert(/update connect\.member set active = true\s+where \(lower\(email\) = \$\{target\} or \(erp_user_id = \$\{saved\.id\}::int and email not like/.test(rs), "restoreAccess reactivates by lower(email) and ERP id");
assert(!/^\s*["']use server["']/m.test(readFileSync(new URL("../src/lib/team-scope.ts", import.meta.url), "utf8")), "the scope rule is not itself a public server action");

// A refused choice is not left standing on the picker: the form starts over from what is saved.
const said = readFileSync(new URL("../src/components/SaidForm.tsx", import.meta.url), "utf8");
assert(/if \(!r\.ok\) setRefusals\(/.test(said) && /<Fragment key=\{refusals\}>\{children\}<\/Fragment>/.test(said), "a refused settings form goes back to the saved values");

console.log(`smoke-team-scope: ok (${n} assertions)`);
