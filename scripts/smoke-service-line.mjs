// Pure smoke for the service-line copies (no DB, no network).
//
// Pins src/lib/automation/service-line.ts — which automation an ERP send for a
// Service Case leg runs — and the seeded copies it relies on. A regression here
// puts a Service Case's driver card, reminders or postpone back on the delivery
// number, or (worse) moves a normal delivery's message onto the after-sales one.
//
// Runs under tsx (same hooks as smoke-delay.mjs) so it imports the real .ts.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { serviceLineCandidate, serviceLineName } = await import("../src/lib/automation/service-line.ts");
const { COMPANY_FLOW_SETS, REBUILD_FLOWS, validateGraph } = await import("../src/lib/automation/flows/index.ts");

const leg = { service_job: "inspection visit", assr_no: "ASSR/0000-001" };

// A Service Case leg looks for the copy first.
assert(serviceLineCandidate("Driver Info", leg) === "Service Driver Info", "driver info leg → copy");
assert(serviceLineCandidate(" Postpone ", leg) === "Service Postpone", "name is trimmed");
assert(serviceLineName("Reminder 2") === "Service Reminder 2", "copy name");

// A Sales Order send never does: the ERP sends service_job empty there.
assert(serviceLineCandidate("Driver Info", { service_job: "" }) === null, "empty service_job → shared flow");
assert(serviceLineCandidate("Driver Info", { service_job: "   " }) === null, "blank service_job → shared flow");
assert(serviceLineCandidate("Driver Info", { ref_1: "SO-1" }) === null, "no service_job → shared flow");
assert(serviceLineCandidate("Driver Info", undefined) === null, "no attributes → shared flow");

// Nothing to prefer without a name, and a flow that is already a service flow
// is not doubled ("Service Service Arrangement").
assert(serviceLineCandidate(undefined, leg) === null, "no automation named");
assert(serviceLineCandidate("", leg) === null, "empty automation name");
assert(serviceLineCandidate("Service Arrangement", leg) === null, "already a service flow");
assert(serviceLineCandidate("Service Case Received", leg) === null, "already a service flow (2)");

// Every message kind the ERP can send for a Service Case leg through a SHARED
// flow (Houzs-ERP ASSR_LEG_SEND_KINDS) has a copy the dispatcher can find.
const SHARED_LEG_FLOWS = ["Driver Info", "Postpone", "Reminder 1", "Reminder 2", "Reminder 3"];
const byName = new Map(REBUILD_FLOWS.map((f) => [f.name, f]));
const formIds = new Proxy({}, { get: () => "form-id" });
for (const shared of SHARED_LEG_FLOWS) {
  const base = byName.get(shared);
  const copy = byName.get(serviceLineName(shared));
  assert(base, `shared flow "${shared}" is seeded`);
  assert(copy, `"${shared}" has a service-line copy`);
  assert(copy.line === "service", `"${copy.name}" is marked for the service line`);
  assert(base.line === undefined, `"${shared}" itself stays on the default line`);
  assert(copy.triggerType === "WEBHOOK", `"${copy.name}" is fired by name`);
  assert(
    JSON.stringify(copy.triggerConfig) === JSON.stringify(base.triggerConfig),
    `"${copy.name}" answers the same ERP event as "${shared}"`
  );
  const graph = copy.build(formIds);
  const problems = validateGraph(graph);
  assert(problems.length === 0, `"${copy.name}" graph is valid: ${problems.join("; ")}`);
  // A copy only ever runs for a Service Case leg, so it carries no delivery
  // branch and no job router to fall through.
  assert(!graph.nodes.some((n) => n.id === "job_router"), `"${copy.name}" has no job router`);
  const templates = graph.nodes.filter((n) => n.type === "send_template").map((n) => n.data.templateName);
  assert(templates.length === 1, `"${copy.name}" sends exactly one template, got ${templates.join(", ")}`);
}

// The copies' templates are the ones the shared flows already send for a leg.
const tpl = (name) => byName.get(name).build(formIds).nodes.filter((n) => n.type === "send_template").map((n) => n.data.templateName);
assert(tpl("Service Driver Info")[0] === "hc_order_driver_info", "driver info copy keeps the approved template");
assert(tpl("Service Postpone")[0] === "hc_service_postpone", "postpone copy sends the service opener");
for (const n of [1, 2, 3]) {
  assert(tpl(`Service Reminder ${n}`)[0] === `hc_service_reminder_${n}`, `reminder ${n} copy sends the service reminder`);
  assert(tpl(`Reminder ${n}`).includes(`hc_service_reminder_${n}`), `shared reminder ${n} keeps its service branch as the fallback`);
}

// Only flows marked for the service line are copies, and only Houzs has them:
// 2990 and The Conts run no after-sales flows.
// (The silent ERP signals also run on the service line; they are not copies.)
const marked = REBUILD_FLOWS.filter((f) => f.line === "service" && !f.silent).map((f) => f.name).sort();
assert(
  JSON.stringify(marked) === JSON.stringify(SHARED_LEG_FLOWS.map(serviceLineName).sort()),
  `service-line copies are exactly the shared leg flows, got ${marked.join(", ")}`
);
for (const set of COMPANY_FLOW_SETS.filter((s) => s.slug !== "houzs-century")) {
  assert(!set.flows.some((f) => f.line === "service"), `${set.slug} has no service-line copy`);
}

// The copies come after Service Arrangement in seed order (the seed reads its
// number and published state for them).
const names = REBUILD_FLOWS.map((f) => f.name);
for (const m of marked) {
  assert(names.indexOf(m) > names.indexOf("Service Arrangement"), `"${m}" is seeded after Service Arrangement`);
}

console.log(`SMOKE PASS: service-line (${marked.length} copies)`);
