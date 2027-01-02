// Pure smoke (no DB, no ERP): reading a Hookka / Conts user list and planning
// what to add, switch off and fill. A person absent from the list is untouched,
// and nobody is switched back on.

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
const D = await load("../src/lib/sync/other-erp-directory.ts");

assert(D.readDirectory(404, { ok: true, users: [] }) === null, "a 404 is not a list");
assert(D.readDirectory(200, { ok: false }) === null, "no ok is not a list");
const list = D.readDirectory(200, {
  ok: true,
  users: [
    { email: " New@Hookka.com ", name: "New One", role: "ADMIN", position: "Planner", department: "Planning", phone: "0123", active: true },
    { email: "gone@hookka.com", name: "Gone", active: false },
    { email: "stays@hookka.com", name: "Stays", position: "Buyer", phone: "0199", active: true },
    { email: "off@hookka.com", name: "Off", active: true },
    { email: "bad", name: "No at sign", active: true },
  ],
});
assert(list.length === 4, "an entry without a real email is dropped");
assert(list[0].email === "new@hookka.com", "emails are trimmed and lower-cased");

const rows = [
  { id: "a", email: "gone@hookka.com", status: "active", active: true, phone: null, title: null },
  { id: "b", email: "stays@hookka.com", status: "active", active: true, phone: null, title: "Boss" },
  { id: "c", email: "off@hookka.com", status: "disabled", active: true, phone: null, title: null },
  { id: "d", email: "houzs.admin@houzscentury.com", status: "active", active: true, phone: null, title: null },
];
const plan = D.planDirectory(list, rows);
assert(plan.add.length === 1 && plan.add[0].email === "new@hookka.com" && plan.add[0].title === "Planner", "a new active person is added with their position");
assert(plan.disable.length === 1 && plan.disable[0].id === "a", "an inactive person is switched off");
assert(plan.fill.length === 1 && plan.fill[0].id === "b" && plan.fill[0].phone === "0199" && plan.fill[0].title === null, "phone fills a blank, an existing position is kept");
assert(plan.stillOff.length === 1 && plan.stillOff[0] === "off@hookka.com", "a person off in Connect is reported, not switched back on");
assert(!plan.disable.some((d) => d.id === "d"), "a person absent from the list is left alone");
assert(D.planDirectory([{ email: "x@hookka.com", name: "X", role: "", position: null, department: null, phone: null, active: false }], []).add.length === 0, "an inactive person with no row is not added");
assert(D.disableBlocked(10) === false && D.disableBlocked(11) === true, "more than 10 switch-offs in a run are held back");

assert(D.heldBack({ hookka: { added: 1 }, conts: { blocked: true, disable: 12 } }) === true, "one list held back makes the run a stopped one");
assert(D.heldBack({ hookka: { added: 1 }, conts: { skipped: "no list yet" } }) === false, "a list that is not there yet does not");

console.log(`smoke-other-erp-directory: ${n} assertions passed`);
