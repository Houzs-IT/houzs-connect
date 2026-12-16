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

// The AI Connector reads the same ledger (review of #277, nit): /payments and
// /payments/:id need the "payments" capability as well as the module, checked in
// readEndpoint, the one door connect_get, export_excel, get_document and
// daily_brief all read through; get_document's own search checks it too.
const reads = read("src/lib/mcp/reads.ts");
for (const path of ["/payments", "/payments/:id"]) {
  const at = reads.indexOf(`path: "${path}",`);
  assert(at > 0 && /^\s*module: "payments",\s*cap: "payments",/.test(reads.slice(at + `path: "${path}",`.length)), `MCP ${path} needs the "payments" capability`);
}
assert(reads.includes('ctx.modules.includes("payments") && (await can(me, "payments"))'), "get_document's payment search needs the capability too");
const server = read("src/lib/mcp/server.ts");
const re = server.slice(server.indexOf("export async function readEndpoint("));
assert(re.includes("found.ep.cap && !(await can(id.me, found.ep.cap))") && re.indexOf("found.ep.cap") < re.indexOf("found.ep.run("), "readEndpoint checks the capability before running the read");
const ex = server.slice(server.indexOf("async function exportExcel("));
assert(ex.includes("readEndpoint(db, id, cfg.path"), "export_excel reads through readEndpoint");

console.log(`smoke-export-gate: ok (${n} assertions)`);
