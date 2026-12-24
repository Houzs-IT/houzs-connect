// Drill, 25 Dec: staff ask in Chinese, Malay and mixed English. A question must
// lead to the right guide first, a general word alone to none, and every refusal
// the connector itself gives must be explained. No DB, no network.
import fs from "node:fs";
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
  return m.default && Object.keys(m).length === 1 ? m.default : m;
};
const H = await load("../src/lib/mcp/howto.ts");
const T = await load("../src/lib/mcp/howto-types.ts");
const M = await load("../src/lib/module-access.ts");

const viewer = { role: "SUPER_ADMIN", modules: [...M.MODULES], caps: T.capsFor("SUPER_ADMIN", []), company: "Demo Co" };
const ask = (question) => JSON.parse(H.runHowtoTool({ viewer, origin: "https://connect.example" }, "how_to", { question }).result.content[0].text);

// ── question → the first guide ──
const QUESTIONS = {
  "check-payment": ["怎么确认顾客的付款单", "macam mana nak sahkan resit bayaran pelanggan", "how do I confirm a payment slip", "顾客send payment slip了，怎么check", "cara tolak resit palsu", "怎么拒绝付款"],
  "correct-payment": ["付款金额错了怎么改", "macam mana nak tukar jumlah bayaran, salah jumlah", "the slip was read with the wrong amount"],
  "record-payment": ["顾客付现金，怎么记录付款", "macam mana nak rekod bayaran tunai", "how to record a cash payment"],
  "payment-in-erp": ["为什么付款没进ERP", "kenapa bayaran tak masuk ERP", "is the payment in ERP"],
  "send-template": ["顾客超过24小时了，怎么回复他？", "pelanggan dah lebih 24 jam, macam mana nak balas", "how to reply after 24 hours", "怎么发模板", "macam mana nak hantar templat"],
  "stop-promotions": ["pelanggan tak nak terima promosi lagi, macam mana nak stop", "顾客说不要再发推广给他", "customer wants to stop promotions", "how do I opt out a customer", "顾客不想收到广告"],
  "reply-to-customer": ["怎么回复客户", "macam mana nak balas pelanggan", "how do I reply to a customer"],
  "assign-conversation": ["怎么转给别的同事", "how do I transfer a chat"],
  "resolve-conversation": ["how do I resolve a chat", "怎么关闭对话"],
  "contact-remarks": ["客户备注在哪里写"],
};
let asked = 0;
for (const [want, list] of Object.entries(QUESTIONS))
  for (const question of list) {
    asked++;
    const r = ask(question);
    assert(r.guides?.[0]?.id === want, `"${question}" → ${want} (got ${r.guides?.map((g) => g.id) ?? "no guide"})`);
  }
// A general word alone is not an answer: the person gets the list, and the question is logged as a gap.
for (const question of ["pelanggan", "customer", "ada masalah dengan pelanggan", "customers customers"]) {
  asked++;
  assert(ask(question).matched === false, `"${question}" matches no guide (got ${ask(question).guides?.map((g) => g.id)})`);
}

// ── every refusal of the connector is explained ──
const FILES = ["catalog-actions.ts", "write-actions.ts", "actions.ts", "real-template.ts", "refs.ts", "group-card.ts"].map((f) => `src/lib/mcp/${f}`).concat("src/lib/ai-drafts.ts");
const STRING = String.raw`("(?:[^"\\]|\\.)*"|` + "`(?:[^`\\\\]|\\\\.)*`)";
// Not a person's problem to fix: a tool name that does not exist.
const SKIP = [/^Unknown tool: /];
let refusals = 0;
const unexplained = [];
for (const f of FILES) {
  const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  for (const m of src.matchAll(new RegExp(String.raw`(?:\bfail\(|\bdone\(|\berror: |const [A-Z_]+ = |=>\s*)` + STRING, "g"))) {
    if (/const [A-Z_]+ = /.test(m[0]) && !/Nothing was done|cannot|Not available|only/i.test(m[1])) continue;
    if (/=>\s*/.test(m[0]) && !/nothing can be sent/.test(m[1])) continue;
    const said = m[1].slice(1, -1).replace(/\\(["'`])/g, "$1");
    // What is left without the inserted parts; a line that only passes another refusal on has nothing of its own.
    const own = said.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, " ").replace(/^(Not done|Not proposed|Not sent|Step)\b[\s—:.]*/, "").trim();
    if (own.replace(/[^A-Za-z]/g, "").length < 12 || SKIP.some((x) => x.test(said))) continue;
    refusals++;
    const shown = said.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "ZZ");
    if (!H.matchErrors(shown).length) unexplained.push(`${f}: ${shown.slice(0, 160)}`);
  }
}
assert(refusals > 40, `the refusals were found in the source (${refusals})`);
assert(unexplained.length === 0, `every refusal has an entry in ERRORS (howto-ref.ts):\n  ${unexplained.join("\n  ")}`);
// The one the drill pasted.
const E = JSON.parse(H.runHowtoTool({ viewer, origin: "x" }, "explain_error", { text: "Not done — the record changed since the proposal (someone else updated it). Read it again and propose again." }).result.content[0].text);
assert(E.errors[0].id === "ai-record-changed" && /propose again/.test(E.errors[0].fix), "the record-changed refusal says to propose again");

// ── what the connector says about itself does not contradict itself ──
{
  const text = (f) => fs.readFileSync(new URL(`../src/lib/mcp/${f}`, import.meta.url), "utf8");
  const all = ["server.ts", "write-actions.ts", "howto-guides-admin.ts", "howto-guides-payments.ts"].map(text).join("\n");
  assert(!/tag off is never done|deletes and imports are never possible|the reply goes out anyway/.test(all), "nothing offered with a card is called never possible");
  assert(/convert them to Malaysia time \(\+8 hours\)/.test(text("server.ts")) && /add 8 hours for Malaysia time/.test(text("audit-trail.ts")), "UTC times are to be converted before they are told");
  assert(!/default en"/.test(text("server.ts")), "a template's language is not said to default to en");
}

console.log(`smoke-mcp-help-search: ok (${n} assertions; ${asked} questions, ${refusals} refusals)`);
