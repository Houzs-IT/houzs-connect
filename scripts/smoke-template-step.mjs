// Pure smoke (no DB, no network) for the "Send template" step of the flow builder.
//
// A step nobody had chosen a template on could be published and then sent an empty
// text, which WhatsApp refuses: a weekly update never reached its customers.
// Holds, on src/lib/automation/template-step.ts and what uses it:
//   - the panel saves exactly the fields the engine reads, and the engine fills them;
//   - the lines behind the step follow the template's buttons;
//   - a step without a template is a warning that blocks publishing, on every screen;
//   - what WhatsApp's own list says about a template's buttons (a fake Meta);
//   - every flow in src/lib/automation/flows opens and saves unchanged, and is publishable.
// That publishing is refused on the server, and what the engine does with such a step,
// is run for real in scripts/smoke-template-publish.mjs.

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
const same = (a, b, msg) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: ${JSON.stringify(a)} (want ${JSON.stringify(b)})`);
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default ? m.default : m;
};

const S = await load("../src/lib/automation/template-step.ts");
const V = await load("../src/lib/automation/vars.ts");
const { fromFlow, toFlow } = await load("../src/lib/automation/flow-canvas.ts");
const { findFlowGaps, summariseSends } = await load("../src/app/(app)/automations/copy.ts");
const { COMPANY_FLOW_SETS, graphForCompany } = await load("../src/lib/automation/flows/index.ts");
const { DICTS } = await load("../src/lib/i18n/dict.ts");
const T = await load("../src/lib/whatsapp/templates.ts");

const template = (over = {}) => ({
  name: "zztest_date", language: "en", category: "UTILITY", header: "", headerFormat: null, headerFileMissing: false,
  body: "Hi {{1}}, order {{2}} comes on {{3}}.", footer: "", buttons: [], quickReplies: [],
  owner: { kind: "mine", label: "ZZTEST" }, unsendable: false,
  bindings: [
    { index: 1, source: "builtin", key: "full_name" },
    { index: 2, source: "field", key: "ref_1" },
    { index: 3, source: "literal", value: "in 2 weeks" },
  ],
  ...over,
});
// What the engine does with the saved fields (engine.ts, case "send_template").
const sent = (data, body, contact) =>
  V.applyParams(body, (data.templateParams ?? []).map((p) => V.cleanParam(V.interpolate(p, contact))));

// ── 1. What the panel saves ──
const plain = S.chooseTemplate({ nodeType: "send_template" }, template());
same(
  plain,
  {
    nodeType: "send_template", templateName: "zztest_date", templateLang: "en",
    templateParams: ["{full_name}", "{ref_1}", "in 2 weeks"],
    message: "Hi {full_name}, order {ref_1} comes on in 2 weeks.",
  },
  "a chosen template: the engine's fields and nothing else, blanks from the saved mapping, no buttons"
);
same(
  sent(plain, template().body, { full_name: "Zed Test", phone: "60100000000", attributes: { ref_1: "ZZ-1" } }),
  "Hi Zed Test, order ZZ-1 comes on in 2 weeks.",
  "the engine fills them in order"
);
const saved = fromFlow([{ id: "s", position: { x: 1.4, y: 2.6 }, data: plain }], []);
same(Object.keys(saved.nodes[0].data).sort(), ["message", "templateLang", "templateName", "templateParams"], "nothing of the panel is saved with the flow");

const asked = S.chooseTemplate({}, template({ quickReplies: ["Confirm Date", "Change Date"], buttons: ["Confirm Date", "Change Date", "Visit us"] }));
same(asked.buttons, [{ id: "Confirm Date", label: "Confirm Date" }, { id: "Change Date", label: "Change Date" }], "a tap comes back as the button's words, so they are the id; a link button is none");
assert(!("buttons" in S.chooseTemplate(asked, template({ name: "zztest_other" }))), "a template without buttons: the step stops waiting for a tap");

const unmapped = S.chooseTemplate({}, template({ bindings: [{ index: 2, source: "field", key: "ref_1" }] }));
same(unmapped.templateParams, ["", "{ref_1}", ""], "a blank nobody mapped stays in its place");
same(S.emptyBlanks(unmapped, template().body), [1, 3], "and is pointed out");
assert(S.hasEmptyBlank(unmapped) && S.hasEmptyBlank({ ...plain, templateParams: ["{full_name}", " "] }), "on the canvas too");
assert(!S.hasEmptyBlank(plain) && !S.hasEmptyBlank({ templateName: "zztest_date" }) && !S.hasEmptyBlank({ templateParams: [""] }), "a filled step is not, and one without a template says that instead");
same(sent(unmapped, template().body, { attributes: { ref_1: "ZZ-1" } }), "Hi -, order ZZ-1 comes on -.", "WhatsApp gets a dash there, never an empty value");
assert(unmapped.message === "Hi -, order {ref_1} comes on -.", "the chat's own words say the same");

const filled = S.setTemplateParam(unmapped, template().body, 3, "{delivery_date}");
same(filled.templateParams, ["", "{ref_1}", "{delivery_date}"], "filling one blank leaves the others");
assert(filled.message === "Hi -, order {ref_1} comes on {delivery_date}." && filled.templateName === "zztest_date", "the words follow; the template stays");
same(S.setTemplateParam({ templateName: "x" }, "{{1}} {{2}}", 2, "a").templateParams, ["", "a"], "a step saved without any blanks gets them all");

const choose = (data, t, lines = []) => S.replaceTemplate({ data, lines }, t, undefined);
const malay = choose(filled, template({ language: "ms", body: "Hai {{1}}, pesanan {{2}} tiba {{3}}." })).data;
same([malay.templateLang, malay.templateParams], ["ms", ["{full_name}", "{ref_1}", "{delivery_date}"]], "the same template in another language keeps what was chosen here");
same(choose(filled, template({ name: "zztest_other", body: "Hi {{1}}" })).data.templateParams, ["{full_name}"], "another template starts from its own mapping");

// ── 2. A stored value as a choice, and back ──
for (const [param, want] of [
  ["{full_name}", { index: 1, source: "builtin", key: "full_name" }],
  ["{{ ref_1 }}", { index: 1, source: "field", key: "ref_1" }],
  ["EM", { index: 1, source: "literal", value: "EM" }],
  ["Hi {full_name}", { index: 1, source: "literal", value: "Hi {full_name}" }],
  ["", undefined],
  [undefined, undefined],
]) same(S.bindingFromParam(1, param), want, `the choice behind ${JSON.stringify(param)}`);
for (const param of ["{full_name}", "{ref_1}", "in next 2 weeks", "Hi {full_name}"]) {
  assert(S.paramFromBinding(S.bindingFromParam(1, param)) === param, `${param} is saved back as it was`);
}
assert(S.paramFromBinding(null) === "" && S.paramFromBinding(undefined) === "", "nothing chosen is an empty value");
// Every field the panel offers for all contacts is one the engine fills (engine.ts varCtx).
const everyone = { full_name: "Zed Test", phone: "601", email: "z@example.test", source: "QR", sourceId: "s1", sourceUrl: "https://example.test", attributes: {} };
for (const f of V.BUILT_IN_FIELDS) assert(V.interpolate(`{${f.key}}`, everyone) !== `{${f.key}}`, `${f.key} is filled`);

// ── 3. The template changed after the step was saved ──
const now = template({ body: "Hi {{1}}, order {{2}}.", quickReplies: ["OK"] });
same(S.outOfStep(plain, template()), null, "nothing changed: no notice");
same(S.outOfStep(plain, now), { buttons: true, blanks: true }, "other buttons and another number of blanks are both said");
same(S.outOfStep(asked, template({ quickReplies: ["Change Date", "Confirm Date"] })), null, "the order of the buttons does not matter");
const matched = choose(plain, now).data;
same([matched.templateParams, matched.buttons, S.outOfStep(matched, now)], [["{full_name}", "{ref_1}"], [{ id: "OK", label: "OK" }], null], "bringing it up to date keeps what fills each blank");

// ── 4. The lines behind the step ──
const line = (sourceHandle, target) => ({ id: `${sourceHandle}-${target}`, source: "s", sourceHandle, target });
const before = [line("out", "next")];
let r = S.moveLines(before, [], ["Yes", "No"]);
same([r.lines.map((l) => [l.sourceHandle, l.target]), r.change], [[["Yes", "next"]], { kind: "moved", to: "Yes" }], "buttons appear: the one way on moves to the first of them");
assert(before[0].sourceHandle === "out", "the lines handed in are left as they were (undo puts them back)");
r = S.moveLines([line("Yes", "a"), line("out", "b")], [], ["Yes", "No"]);
same([r.lines.map((l) => l.sourceHandle), r.change], [["Yes", "No"], { kind: "moved", to: "No" }], "to the first button that has none");
r = S.moveLines([line("Yes", "a"), line("No", "b"), line("Yes", "c"), line("out", "d")], ["Yes", "No"], []);
same([r.lines, r.change], [[line("out", "d")], { kind: "removed", from: ["Yes", "No"] }], "no buttons any more: their lines go, a line of no button stays");
const four = ["Confirm Date", "Confirm All Dates", "Amend Date", "Amend Date(s)"].map((b) => line(b, "x"));
r = S.moveLines(four, ["Confirm Date", "Amend Date"], ["Confirm Date"]);
assert(r.lines === four && r.change === null, "other buttons: every line stays, customers still tap older messages");
assert(S.moveLines([], [], ["Yes"]).change === null && S.moveLines([], ["Yes"], []).change === null, "no lines: nothing to say");

// Templates tried one after another, as TemplateStepPanel.tsx useTemplateStep does it.
const canvas = ({ data, lines }) => {
  let s = { data, lines, tried: undefined };
  return {
    now: () => ({ data: s.data, lines: s.lines }),
    said: () => S.wayBack(s, s.tried)?.change ?? null,
    pick: (t) => (s = S.replaceTemplate(s, t, s.tried)),
    fill: (t, i, param) => (s = { ...s, data: S.setTemplateParam(s.data, t.body, i, param) }),
    draw: (l) => (s = { ...s, lines: [...s.lines, l] }),
    undo: () => (s = { ...S.wayBack(s, s.tried), tried: { ...s.tried, before: null } }),
  };
};
const buttons = (name, ...quickReplies) => template({ name, quickReplies, buttons: quickReplies });
const [quiet, silent, confirm, yesNo] = [template(), template({ name: "zztest_quiet" }), buttons("zztest_confirm", "Confirm Date", "Amend Date"), buttons("zztest_yes_no", "Yes", "No")];
// Saved with a blank of its own, which the mapping of the Templates page does not know.
const starts = {
  "one way on": { data: S.setTemplateParam(S.chooseTemplate({ nodeType: "send_template" }, quiet), quiet.body, 3, "in two weeks"), lines: [line("out", "next")] },
  "a line per button": { data: S.setTemplateParam(S.chooseTemplate({ nodeType: "send_template" }, confirm), confirm.body, 3, "in two weeks"), lines: [line("Confirm Date", "yes"), line("Amend Date", "no")] },
  "nothing chosen yet": { data: { nodeType: "send_template" }, lines: [line("out", "next")] },
};
const all = [quiet, silent, confirm, yesNo, template({ language: "ms" })];
const picks = (n) => (n ? picks(n - 1).flatMap((p) => all.map((t) => [...p, t])) : [[]]);
for (const [what, was] of Object.entries(starts)) {
  const isFirst = (t) => t.name === was.data.templateName && t.language === was.data.templateLang;
  for (const tried of [1, 2, 3, 4].flatMap(picks)) {
    const how = `${what}, then ${tried.map((t) => `${t.name}/${t.language}`).join(", ")}`;
    const many = canvas(was);
    tried.forEach(many.pick);
    const once = canvas(was);
    if (!isFirst(tried.at(-1))) once.pick(tried.at(-1));
    same([many.now().lines, many.said()], [once.now().lines, once.said()], `${how}: the lines are those of the last choice alone`);
    if (isFirst(tried.at(-1))) same(many.now(), was, `${how}: back at the first template, nothing has changed`);
    if (many.said()) same((many.undo(), many.now()), was, `${how}: undo leads back to the very start`);
    else same(many.now().lines, was.lines, `${how}: no word about the lines means none changed`);
  }
}
const blanks = (c) => c.now().data.templateParams;
let c = canvas(starts["one way on"]);
c.pick(yesNo);
c.fill(yesNo, 1, "{ref_1}");
same(c.said(), { kind: "moved", to: "Yes" }, "a filled blank does not take undo away");
c.draw(line("No", "elsewhere"));
assert(c.said() === null, "a line drawn by hand does: going back would take it away again");
c.pick(quiet);
same([c.now().lines, c.said()], [[], { kind: "removed", from: ["Yes", "No"] }], "and the next choice starts from there");
same(blanks(c), ["{full_name}", "{ref_1}", "in two weeks"], "what was in the first template's blanks is still known");
c.undo();
same(c.now().lines.map((l) => [l.sourceHandle, l.target]), [["Yes", "next"], ["No", "elsewhere"]], "with an undo of its own");
c.pick(confirm);
c.pick(yesNo);
same(blanks(c), ["{ref_1}", "{ref_1}", "in 2 weeks"], "a template looked at again keeps what was put in its blanks");

c = canvas(starts["one way on"]);
c.pick(template({ language: "ms" }));
c.fill(quiet, 2, "{phone}");
c.pick(quiet);
same(blanks(c), ["{full_name}", "{phone}", "in two weeks"], "another language and back: what was filled in meanwhile stays");
c.pick(confirm);
c.pick(quiet);
same(blanks(c), ["{full_name}", "{phone}", "in two weeks"], "also after a look at yet another template");

assert(S.stepExits(plain, ["out"]) === null && S.stepExits(plain, []) === null, "one plain way out is drawn like any other step");
same(S.stepExits(asked, ["Confirm Date", "Confirm All Dates"]).map((e) => [e.id, e.kind]), [["Confirm Date", "button"], ["Change Date", "button"], ["Confirm All Dates", "old"]], "a button each, then any other a line still uses");
same(S.stepExits(asked, [null]).map((e) => [e.id, e.kind]).at(-1), ["out", "plain"], "a line of no button behind a step that waits is shown as one");
same(S.stepExits(plain, ["Yes"]).map((e) => [e.id, e.kind]), [["out", "plain"], ["Yes", "old"]], "and a button's line behind a step that does not wait");

// ── 5. No template: a warning that blocks ──
for (const data of [undefined, null, {}, { templateName: "" }, { templateName: "  " }, { templateName: null }, { message: "words, no template" }]) {
  assert(!S.hasTemplate(data), `${JSON.stringify(data)} has no template`);
}
const node = (id, type, data) => ({ id, type, data });
same(S.stepsWithoutTemplate({ nodes: [node("a", "send_template"), node("b", "send_template", plain), node("c", "send_template", { templateName: " " }), node("d", "send_text")], edges: [] }), ["a", "c"], "the steps to choose one on");
const gaps = findFlowGaps([{ t: "assign" }, { t: "delay" }, { t: "send_template" }, { t: "send_template", n: "zztest_date" }, { t: "send_template", n: "" }]);
same(gaps, [{ key: "send_template", count: 2, severity: "blocks" }, { key: "delay", count: 1, severity: "stops" }, { key: "assign", count: 1, severity: "partial" }], "listed first, chosen ones not at all");
assert(summariseSends([{ t: "send_template", n: "zztest_date" }, { t: "end" }]).messageSteps === 1, "a template counts as a message to the customer");

// ── 6. Words, in both languages ──
const holes = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
const en = DICTS.en;
const zh = DICTS.zh;
const words = (L) => ({
  ...L.flow.tpl, noTemplate: L.flow.noTemplate, noTemplateRestore: L.flow.noTemplateRestore, cannotPublish: L.flow.cannotPublish, templatesMissing: L.flow.templatesMissing,
  notSaved: L.flow.notSaved, notRestored: L.flow.notRestored, needTemplate: L.autos.needTemplate, detail: L.checks.detail.send_template, severity: L.checks.severity.blocks,
  run: L.service.runStatus.failed, event: L.service.evFailed,
});
for (const [k, v] of Object.entries(words(en))) {
  const other = words(zh)[k];
  assert(v && other && v !== other, `${k} is said in English and Chinese`);
  assert(holes(v) === holes(other), `${k}: the same values go in both: ${holes(v)} / ${holes(other)}`);
}
for (const g of ["blocks", "stops", "silent", "partial"]) assert(en.checks.severity[g] && zh.checks.severity[g], `the "${g}" warning has a name`);

// ── 7. What WhatsApp's list says about buttons (a fake Meta) ──
const realFetch = globalThis.fetch;
const meta = [
  ["quick", [{ type: "BODY", text: "Hi {{1}}" }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Yes" }, { type: "URL", text: "Map", url: "https://example.test/map" }, { type: "PHONE_NUMBER", text: "Call" }] }], ["Yes"], false],
  ["none", [{ type: "BODY", text: "Hi" }], [], false],
  ["picture", [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "Hi {{1}}" }], [], false],
  ["changing_link", [{ type: "BODY", text: "Hi" }, { type: "BUTTONS", buttons: [{ type: "URL", text: "Track", url: "https://example.test/{{1}}" }] }], [], true],
  ["form", [{ type: "BODY", text: "Hi" }, { type: "BUTTONS", buttons: [{ type: "FLOW", text: "Fill in" }] }], [], true],
  ["code", [{ type: "BODY", text: "{{1}}" }, { type: "BUTTONS", buttons: [{ type: "OTP", text: "Copy" }] }], [], true],
  ["cards", [{ type: "BODY", text: "Hi" }, { type: "CAROUSEL" }], [], true],
  ["header_blank", [{ type: "HEADER", format: "TEXT", text: "Order {{1}}" }, { type: "BODY", text: "Hi" }], [], true],
  ["place", [{ type: "HEADER", format: "LOCATION" }, { type: "BODY", text: "Hi" }], [], true],
  ["named_blank", [{ type: "BODY", text: "Hi {{name}}" }], [], true],
];
try {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ data: meta.map(([name, components], i) => ({ id: String(i), name, language: "en", category: "UTILITY", status: "APPROVED", components })) }), { status: 200, headers: { "Content-Type": "application/json" } });
  const list = await T.listTemplates({ wabaId: "zztest-waba", token: "zztest-not-a-real-token" });
  assert(list.ok && list.templates.length === meta.length, "the fake list is read");
  for (const [name, , quick, unsendable] of meta) {
    const t = list.templates.find((x) => x.name === name);
    same([t.quickReplies, t.unsendable], [quick, unsendable], `${name}: its answers, and whether a flow can send it`);
  }
} finally {
  globalThis.fetch = realFetch;
}

// ── 8. Every flow in code: opened, saved, publishable, unchanged ──
let flows = 0;
let steps = 0;
for (const set of COMPANY_FLOW_SETS) {
  for (const f of set.flows) {
    const forms = Object.fromEntries((f.forms ?? []).map((x) => [x.key, `form_${x.key}`]));
    const graph = JSON.parse(JSON.stringify(graphForCompany(f.build(forms), set)));
    const where = `${set.slug} / ${f.name}`;
    const save = (g) => {
      const { nodes, edges } = toFlow(g);
      return JSON.parse(JSON.stringify(fromFlow(nodes, edges)));
    };
    const back = save(JSON.parse(JSON.stringify(graph)));
    same(back.nodes.map((x) => [x.id, x.type, x.data]), graph.nodes.map((x) => [x.id, x.type, x.data ?? {}]), `${where}: every step comes back as it was`);
    // A question's or a condition's line with no name is its "else": saved with that name, as before.
    const named = (e) => e.branch ?? (["criteria_router", "ask_buttons"].includes(graph.nodes.find((x) => x.id === e.from)?.type) ? "default" : undefined);
    same(back.edges.map((e) => [e.from, e.to, e.branch]), graph.edges.map((e) => [e.from, e.to, named(e)]), `${where}: and every line`);
    same(save(JSON.parse(JSON.stringify(back))), back, `${where}: saving it again changes nothing at all`);
    // The builder used to drop the name of a rule called "out" (Opt In Opt Out: STOP).
    const older = { ...back, edges: back.edges.map(({ branch, ...e }) => (branch === "out" || !branch ? e : { ...e, branch })) };
    same(save(older), back, `${where}: a copy saved before the fix comes back whole`);
    same(S.stepsWithoutTemplate(graph), [], `${where}: can be published`);
    const probes = graph.nodes.map((x) => ({ t: x.type, m: x.data?.memberId, d: x.data?.departmentId, n: x.data?.templateName }));
    assert(!findFlowGaps(probes).some((g) => g.severity === "blocks"), `${where}: no blocking warning`);
    flows++;
    for (const x of graph.nodes.filter((x) => x.type === "send_template")) {
      steps++;
      assert(!S.hasEmptyBlank(x.data), `${where} / ${x.id}: every blank is filled`);
      const used = graph.edges.filter((e) => e.from === x.id).map((e) => e.branch);
      const exits = S.stepExits(x.data, used);
      const shown = new Set((exits ?? [{ id: "out" }]).map((e) => e.id));
      assert(used.every((b) => shown.has(b ?? "out")), `${where} / ${x.id}: every saved line has a point to start from`);
      for (const p of x.data.templateParams ?? []) assert(S.paramFromBinding(S.bindingFromParam(1, p)) === p, `${where} / ${x.id}: ${p} is shown as a choice and saved back the same`);
    }
  }
}
assert(flows >= 40 && steps >= 50, `the flows in code were really read: ${flows} flows, ${steps} template steps`);

// A value this customer does not have: customers were sent "Driver IC: {drivers_ic}".
const bare = { full_name: "ZZTEST Lim", attributes: { ref_1: "SO-1", drivers_ic: "" } };
same(V.interpolateForCustomer("Hi {full_name}, {{ref_1}}: IC {drivers_ic}, {{brand_1}}", bare), "Hi ZZTEST Lim, SO-1: IC -, -", "a missing value is a dash for the customer");
same(V.cleanParam(V.interpolateForCustomer("{drivers_ic}", bare)), "-", "and as a template value on its own");
same(V.interpolate("{drivers_ic}", bare), "{drivers_ic}", "a flow's own wording is still shown as written elsewhere");
same(V.interpolate("{drivers_ic}", bare, ""), "", "a field is never set to the braces");
same(V.leftPlaceholders("Hi {full_name}, {{ ref_1 }} {full_name} {} {Not This} 5{"), ["full_name", "ref_1"], "what a quick reply still needs");
const engine = readFileSync(new URL("../src/lib/automation/engine.ts", import.meta.url), "utf8");
assert(!/sendOutbound\([^)]*interpolate\(/.test(engine) && !/cleanParam\(interpolate\(/.test(engine), "every text the engine sends goes through interpolateForCustomer");

console.log(`smoke-template-step: ok (${n} assertions; ${flows} flows, ${steps} template steps)`);
