// Pure smoke (no DB, no Meta) for security audit 2026-12-15 CN-04: every
// company's WhatsApp numbers sit on one shared WABA, so a company's owner /
// admin may change only the numbers assigned to their company, and adding a
// number or moving one between companies (which can create a company) is a
// Super Admin's call.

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
const S = await load("../src/lib/whatsapp/number-scope.ts");

const hookkaAdmin = { role: "ADMIN", companyId: "hookka" };
const houzsOwner = { role: "OWNER", companyId: "houzs" };
const superAdmin = { role: "SUPER_ADMIN", companyId: "hookka" };
const agent = { role: "AGENT", companyId: "houzs" };

assert(S.numberRefusal(hookkaAdmin, "houzs") === S.NOT_YOUR_NUMBER, "a Hookka admin cannot touch a Houzs number (the audit's exploit)");
assert(S.numberRefusal(houzsOwner, "houzs") === null, "a Houzs owner manages a Houzs number");
assert(S.numberRefusal(houzsOwner, null) === S.NOT_YOUR_NUMBER, "an unassigned number is a Super Admin's");
assert(S.numberRefusal(agent, "houzs") === S.NUMBERS_DENIED && S.numberRefusal(null, "houzs") === S.NUMBERS_DENIED, "an agent or nobody: denied");
assert(S.numberRefusal(superAdmin, "houzs") === null && S.numberRefusal(superAdmin, null) === null, "a Super Admin manages any number");
assert(S.mayManageWaba(superAdmin) && !S.mayManageWaba(houzsOwner) && !S.mayManageWaba(hookkaAdmin) && !S.mayManageWaba(null), "adding / assigning numbers: Super Admin only");

// Every write goes through the gate before reaching Meta or the routing table.
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const bodyOf = (src, fn) => {
  const from = src.indexOf(`export async function ${fn}(`);
  assert(from >= 0, `${fn} exists`);
  const next = src.indexOf("\nexport ", from + 10);
  return src.slice(from, next < 0 ? undefined : next);
};
const acts = read("src/app/(app)/settings/(center)/numbers/actions.ts");
for (const [fn, gate, before] of [
  ["addPhoneNumber", "await wabaGate()", "addNumber("],
  ["assignNumberToCompany", "await wabaGate()", "assignNumber("],
  ["sendVerificationCode", "await numberGate(phoneId)", "requestCode("],
  ["confirmVerificationCode", "await numberGate(phoneId)", "verifyCode("],
  ["registerForCloudApi", "await numberGate(phoneId)", "registerNumber("],
  ["releaseFromCloudApi", "await numberGate(phoneId)", "deregisterNumber("],
]) {
  const b = bodyOf(acts, fn);
  assert(b.includes(gate) && b.indexOf(gate) < b.indexOf(before), `${fn}: ${gate} before ${before}`);
  assert(!b.includes("requireAdmin()"), `${fn} no longer relies on the admin gate alone`);
}
const fetchBody = bodyOf(acts, "fetchNumbers");
assert(/numbers: res\.data\.filter\(\(x\) => mine\(x\.id\)\)/.test(fetchBody) && fetchBody.includes("wabaAdmin"), "an owner / admin is shown only their company's numbers");
const prof = read("src/app/(app)/settings/(center)/numbers/profile-actions.ts");
for (const fn of ["loadBusinessProfile", "saveBusinessProfile", "uploadBusinessPhoto", "submitDisplayName"]) {
  const b = bodyOf(prof, fn);
  assert(b.includes("await numberGate(phoneId)"), `${fn} checks the number's company`);
  assert(b.indexOf("await numberGate(phoneId)") < b.indexOf("wabaConfig()"), `${fn} checks before reaching Meta`);
}
const client = read("src/app/(app)/settings/(center)/numbers/NumbersClient.tsx");
assert(client.includes("{wabaAdmin && <CompanyAssignment") && client.includes("{wabaAdmin ? ("), "the page offers Add number and company assignment to Super Admins only");

console.log(`smoke-number-scope: ok (${n} assertions)`);
