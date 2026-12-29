// Pure smoke for the list of a flow's steps a phone shows instead of the builder
// (src/lib/automation/step-words.ts stepList): the order, each way on in words, the
// engine's own rule for which line is taken, steps that never run, and no address
// or formula in it. No DB, no network.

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
  return m.default ?? m;
};
const { stepList } = await load("../src/lib/automation/step-words.ts");
const { DICTS } = await load("../src/lib/i18n/dict.ts");
const en = DICTS.en.flow;

const node = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
const graph = {
  layout: "tb",
  nodes: [
    node("late", "send_text", { message: "Never sent" }),
    node("t", "trigger"),
    node("r", "criteria_router", { rules: [{ field: "house_type", op: "eq", value: "Condo", branch: "condo" }, { field: "email", op: "unset", branch: "noline" }] }),
    node("q", "ask_buttons", { message: "Which day?", buttons: [{ id: "sat", label: "Saturday" }, { id: "sun", label: "Sunday" }] }),
    node("api", "call_rest_api", { url: "https://secret.invalid/hook?key=zz" }),
    node("e", "end"),
  ],
  edges: [
    { from: "t", to: "r" },
    { from: "r", to: "q", branch: "condo" },
    { from: "r", to: "e", branch: "default" },
    { from: "q", to: "api", branch: "sat" },
    { from: "api", to: "r" },
  ],
};
const list = stepList(en, graph, { event: "NEW_INCOMING_MESSAGE" });
assert(list.map((x) => x.id).join() === "t,r,q,api,e,late", `each step is followed by what comes after it (${list.map((x) => x.id)})`);
assert(list.every((x, i) => x.n === i + 1 && x.label && x.text), "numbered from 1, each with a name and a line of words");
const by = Object.fromEntries(list.map((x) => [x.id, x]));
assert(by.r.next.length === 3 && by.r.next[0].when.startsWith("house_type") && by.r.next[0].when.endsWith("Condo") && by.r.next[0].to === 3, `a rule is said in words (${JSON.stringify(by.r.next)})`);
assert(by.r.next[1].to === 5 && by.r.next[2].to === 5 && by.r.next[2].when === en.otherwise, "a rule with no line of its own goes where everything else goes, as the engine does");
assert(JSON.stringify(by.q.next) === JSON.stringify([{ when: "Saturday", to: 4 }, { when: "Sunday", to: null }]), `a button with no line leads nowhere (${JSON.stringify(by.q.next)})`);
assert(by.api.next[0].to === 2, "a line back up names the step it returns to");
assert(!JSON.stringify(list).includes("secret.invalid"), "an address is not shown");
assert(by.e.next.length === 0 && by.late.loose && list.filter((x) => x.loose).length === 1, "a step nothing leads to is said to be one");
assert(stepList(en, { nodes: [], edges: [] }).length === 0, "an empty flow is an empty list");
assert(stepList(en, { nodes: [node("t", "trigger")], edges: [{ from: "t", to: "gone" }] })[0].next[0].to === null, "a line to a step that is gone leads nowhere");
assert(stepList(DICTS.zh.flow, graph)[0].label !== list[0].label, "in the reader's language");
for (const words of [DICTS.en.autos, DICTS.zh.autos]) assert(words.stepsWhen.includes("{when}") && words.stepsWhen.includes("{n}") && words.stepsNext.includes("{n}") && words.stepsWhenEnd.includes("{when}"), "the sentences carry their numbers");

// The list itself: a step nothing leads to says that it does not run, and not also that the flow stops there.
const React = (await import("react")).default;
globalThis.React = React;
const { renderToStaticMarkup } = await import("react-dom/server");
const { FlowSteps } = await load("../src/app/(app)/automations/[id]/FlowSteps.tsx");
const draw = (g) => renderToStaticMarkup(React.createElement(FlowSteps, { name: "zz", live: false, when: "zz", steps: stepList(en, g), L: DICTS.en.autos }));
const times = (html, words) => html.split(words).length - 1;
const two = { nodes: [node("t", "trigger"), node("a", "send_text", { message: "One" }), node("z", "send_text", { message: "Loose" })], edges: [{ from: "t", to: "a" }] };
const drawn = draw(two);
assert(times(drawn, DICTS.en.autos.stepsLoose) === 1 && times(drawn, DICTS.en.autos.stepsEnd) === 1 && drawn.indexOf(DICTS.en.autos.stepsEnd) < drawn.indexOf("Loose"), "the last step says the flow stops there, a loose one only that it does not run");

// The demo company's invented flow (scripts/lib/review-screen-rows.ts): every step is reached.
const { WELCOME_FLOW } = await load("./lib/review-screen-rows.ts");
const demo = stepList(en, WELCOME_FLOW);
assert(demo.length === 5 && demo.every((x) => !x.loose) && demo[1].next.length === 2, `the invented flow has its steps, all joined (${JSON.stringify(demo.map((x) => x.next))})`);

console.log(`smoke-flow-steps: ${n} assertions passed`);
