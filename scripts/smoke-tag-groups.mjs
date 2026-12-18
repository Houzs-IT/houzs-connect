// Pure smoke for the Service inbox's grouped tag list (src/lib/tag-groups.ts).
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";
registerCjs();
registerEsm();

let n = 0;
const assert = (c, m) => { n++; if (!c) throw new Error(`ASSERT FAILED: ${m}`); };
const { groupTags, splitTagName } = await import("../src/lib/tag-groups.ts");

assert(JSON.stringify(splitTagName("Delivery · Awaiting Confirm")) === JSON.stringify({ prefix: "Delivery", rest: "Awaiting Confirm" }), "prefix split");
assert(splitTagName("vip").prefix === null && splitTagName("vip").rest === "vip", "no prefix");
assert(splitTagName("Delivery · ").prefix === null, "an empty remainder is not a prefix");

const t = (id, name, companyId = "hc") => ({ id, name, color: "#000", companyId });
const shared = [t("1", "Service · Completed"), t("2", "Delivery · Confirmed"), t("3", "vip"), t("4", "Delivery · Awaiting Confirm"), t("5", "Payment · Balance Due"), t("6", "Zeta · x")];
const g = groupTags(shared, () => "HOUZS");
assert(JSON.stringify(g.map((x) => x.title)) === JSON.stringify(["Delivery", "Service", "Payment", "Zeta", "Other"]), `group order, got ${g.map((x) => x.title)}`);
assert(g[0].items.map((i) => i.label).join("|") === "Awaiting Confirm|Confirmed", "labels drop the prefix and sort");
assert(g.every((x) => x.items.every((i) => !i.label.includes("HOUZS"))), "a shared list (one company's rows) has no company suffix");
assert(g[4].items[0].label === "vip", "a tag with no prefix is under Other");

const mixed = groupTags([t("1", "Delivery · Confirmed", "hc"), t("2", "Delivery · Confirmed", "hookka")], (id) => (id === "hc" ? "HOUZS" : "HOOKKA"));
assert(mixed[0].items.map((i) => i.label).sort().join("|") === "Confirmed · HOOKKA|Confirmed · HOUZS", "tags of different companies keep the company suffix");
console.log(`smoke-tag-groups: ${n} assertions passed`);
