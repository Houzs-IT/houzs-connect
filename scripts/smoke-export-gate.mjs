// Pure smoke (no DB) for security audit 2026-12-15 CN-07: route handlers do not
// run their folder's layout.tsx, so each CSV export checks the page's module and
// the Roles page's capability itself. Before this they checked the sign-in only,
// and a driver could download the payment ledger by URL.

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
const R = await load("../src/lib/export-rule.ts");

assert(R.exportRefusal({ signedIn: false, hasModule: true, hasCap: true }) === 401, "signed out: 401");
assert(R.exportRefusal({ signedIn: true, hasModule: false, hasCap: true }) === 403, "without the module (a driver, or Payments unticked): 403");
assert(R.exportRefusal({ signedIn: true, hasModule: true, hasCap: false }) === 403, "without the capability: 403");
assert(R.exportRefusal({ signedIn: true, hasModule: true, hasCap: true }) === null, "with both: the file");
assert(R.EXPORTS.payments.module === "payments" && R.EXPORTS.payments.cap === "payments", "payments: Payments module + payments");
assert(R.EXPORTS.campaign.module === "campaigns" && R.EXPORTS.campaign.cap === "campaigns", "campaign: Campaigns module + campaigns");
assert(R.EXPORTS.dashboard.module === "dashboard" && R.EXPORTS.dashboard.cap === "reports", "dashboard: Dashboard module + reports");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const gate = read("src/lib/export-gate.ts");
assert(gate.includes("myModules()") && gate.includes("can(me, cap)") && gate.includes("status: 401") && gate.includes("status: 403"), "exportGate reads the modules and the capability");
for (const [file, kind, layout, mod, before] of [
  ["src/app/(app)/payments/export/route.ts", "payments", "src/app/(app)/payments/layout.tsx", "payments", ".from(payment)"],
  ["src/app/(app)/campaigns/[id]/export/route.ts", "campaign", "src/app/(app)/campaigns/layout.tsx", "campaigns", "campaignMessages("],
  ["src/app/(app)/dashboard/export/route.ts", "dashboard", "src/app/(app)/dashboard/layout.tsx", "dashboard", "replyStats("],
]) {
  const src = read(file);
  const at = src.indexOf(`exportGate("${kind}")`);
  assert(at > 0 && at < src.indexOf(before), `${file} calls exportGate("${kind}") before reading any data`);
  assert(!src.includes("getCurrentMember()"), `${file} no longer stops at the sign-in`);
  assert(read(layout).includes(`requireModule("${mod}")`), `the export needs the same module as its page (${layout})`);
}
for (const [page, kind] of [
  ["src/app/(app)/payments/page.tsx", "payments"],
  ["src/app/(app)/dashboard/page.tsx", "dashboard"],
  ["src/app/(app)/campaigns/[id]/page.tsx", "campaign"],
]) {
  const src = read(page);
  assert(src.includes(`mayExport(me, "${kind}")`) && src.includes("{canExport && <a"), `${page} shows Export only to people who may use it`);
}

console.log(`smoke-export-gate: ok (${n} assertions)`);
