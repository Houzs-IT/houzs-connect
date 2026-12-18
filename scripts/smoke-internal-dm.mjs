// Pure smoke (no DB): DMs may cross companies (owner decision 2026-12-18) but a
// customer conversation never reaches someone outside its company.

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
const D = await load("../src/lib/internal-dm.ts");

const ann = { id: "m-aaa", companyId: "c-houzs" };
const bob = { id: "m-bbb", companyId: "c-hookka" };
const cy = { id: "m-ccc", companyId: "c-houzs" };

assert(D.dmKey(ann.id, bob.id) === D.dmKey(bob.id, ann.id), "one key per pair, whoever opens it");
assert(D.dmHome(ann, bob) === D.dmHome(bob, ann), "both people file the DM under the same company");
assert(D.dmHome(ann, bob) === "c-houzs", "the company of the member whose id sorts first");
assert(D.dmHome(ann, cy) === "c-houzs" && D.dmHome(cy, ann) === "c-houzs", "two people in one company: that company, as before");

assert(D.conversationLinkAllowed("channel", ["c-houzs", "c-houzs"], "c-houzs") === true, "a channel is company-scoped already");
assert(D.conversationLinkAllowed("dm", ["c-houzs", "c-houzs"], "c-houzs") === true, "a same-company DM may carry its company's customer");
assert(D.conversationLinkAllowed("dm", ["c-houzs", "c-hookka"], "c-houzs") === false, "a cross-company DM may not carry a customer conversation");
assert(D.conversationLinkAllowed("dm", ["c-hookka", "c-houzs"], "c-hookka") === false, "...whichever side owns the customer");

console.log(`smoke-internal-dm: ${n} assertions passed`);
