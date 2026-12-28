// Pure smoke for The Conts' ERP-fired automations (no DB, no network).
//
// The nine buildings added 2026-12-28 are prepared but not cleared to send, so
// the seed must insert them DRAFT / disabled although The Conts' set is marked
// `enabled`. A regression here lets a building go live before its test send, or
// puts a guest's codes in the wrong {{n}}.

import { readFileSync } from "node:fs";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { COMPANY_FLOW_SETS, validateGraph } = await import("../src/lib/automation/flows/index.ts");
const { THECONTS_CORE_TEMPLATES } = await import("../src/lib/theconts/coreTemplates.ts");
const { THECONTS_BUILDING_TEMPLATES } = await import("../src/lib/theconts/buildingTemplates.ts");

const flows = COMPANY_FLOW_SETS.find((s) => s.slug === "the-conts").flows;
const core = new Set(THECONTS_CORE_TEMPLATES.map((t) => t.automationName));

assert(flows.length === core.size + THECONTS_BUILDING_TEMPLATES.length, "every template has one automation");
assert(new Set(flows.map((f) => f.name)).size === flows.length, "automation names are unique");

const templates = new Set();
for (const f of flows) {
  assert(core.has(f.name) ? !f.draft : f.draft === true, `${f.name}: only the first four go in enabled`);
  assert(f.triggerType === "WEBHOOK", `${f.name}: fired by the ERP only`);
  const graph = f.build({});
  assert(validateGraph(graph).length === 0, `${f.name}: ${validateGraph(graph).join("; ")}`);
  const sends = graph.nodes.filter((n) => n.type === "send_template");
  assert(sends.length === 1, `${f.name}: sends exactly one template`);
  const { templateName, templateParams } = sends[0].data;
  assert(!templates.has(templateName), `${templateName} is used twice`);
  templates.add(templateName);
  assert(templateParams.every((p) => /^\{(full_name|unit_no|mailbox|mailbox_no|maindoor|maindoor2|wifi|wifi_username|checkin_date|checkout_date)\}$/.test(p)), `${f.name}: known fields only`);
  assert(new Set(templateParams).size === templateParams.length, `${f.name}: no field twice`);
}

// Rejected by Meta or deleted: a send with one of these names always fails.
for (const dead of ["theconts_trion_checkin_c_door", "theconts_trion_checkin_c_smartlock", "theconts_trion_checkin_b5205", "theconts_arte_checkin_1", "theconts_checkout_3"]) {
  assert(!templates.has(dead), `${dead} must not be used`);
}

// Agile is the one building whose wording shows the main door code before the lockbox code.
const params = (name) => flows.find((f) => f.name === name).build({}).nodes.find((n) => n.type === "send_template").data.templateParams.join();
assert(params("The Conts Check-in (Agile)").includes("{maindoor},{maindoor2}"), "Agile order");
assert(params("The Conts Check-in (Star Residences)").includes("{maindoor2},{maindoor}"), "Star order");

// The seed honours `draft` before the set's `enabled`.
assert(/flow\.draft \? false/.test(readFileSync(new URL("./seed-flows.ts", import.meta.url), "utf8")), "seed-flows.ts honours draft");

console.log(`theconts flows smoke: OK (${flows.length} automations, ${THECONTS_BUILDING_TEMPLATES.length} inserted disabled)`);
