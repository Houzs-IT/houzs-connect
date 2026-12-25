// What a person reads on an AI Connector card: every action that is open is
// walked with sample values, and no card (or refusal) may carry a code: a read
// path, a snake_case or camelCase name as a label, an HTTP number, null,
// undefined, [object, or an ISO time stamp. Pure: no DB, no network.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";
import { writeFileSync } from "node:fs";

registerCjs();
registerEsm();

const load = async (p) => {
  const m = await import(p);
  return m.default && Object.keys(m).length === 1 ? m.default : m;
};
const K = await load("../src/lib/mcp/catalog-actions.ts");
const CAT = await load("../src/lib/mcp/write-catalog.ts");
const { MODULES } = await load("../src/lib/module-access.ts");

const sample = (key, shape) => {
  const t = shape.replace(/!$/, "");
  if (t.startsWith("enum:")) return t.slice(5).split("|")[0];
  if (t === "id") return "r1";
  if (t === "ids") return ["r1", "r2"];
  if (t === "bool") return true;
  if (t === "num") return 3;
  if (t === "email") return "a@example.com";
  if (t === "arr") return ["One"];
  if (t === "obj") return { name: "One" };
  return /At$|_at$/.test(key) ? "2027-01-15T04:00:00Z" : "Sample text";
};

const all = {};
for (const e of CAT.WRITE_CATALOG) for (const k of Object.keys(e.body)) all[k] = "Old";
const view = { ...all, id: "r1", name: "ZZTEST Lim", phone: "60123456789", status: "OPEN", amount: 50, currency: "MYR", createdAt: "2026-12-20T02:30:00Z" };

async function cardOf(e) {
  let summary = "";
  const deps = {
    store: {
      switches: async () => ({ main: true, high: true, modules: new Proxy({}, { get: () => true }) }),
      create: async (a) => ((summary = a.summary), "mcpx_000000000000000000000001"),
    },
    tokenId: "t",
    me: { id: "r1", email: "a@example.com", name: "ZZTEST Tan", role: "SUPER_ADMIN", companyId: "c1" },
    companyName: async () => "ZZTEST Company",
    modules: [...MODULES],
    read: async () => ({ status: 200, message: "", body: { ...view, rows: [view], tags: [view] } }),
    can: async () => true,
    contact: async () => ({ name: "ZZTEST Lim", phone: "60123456789" }),
    message: async () => ({ conversationId: "r1", type: "TEXT", body: "Hello" }),
  };
  const changes = Object.fromEntries(Object.entries(e.body).map(([k, v]) => [k, sample(k, v)]));
  const r = await K.proposeChange(deps, e.id, undefined, changes);
  return r.ok ? summary : r.text;
}

const CODE = /\/(payments|contacts|conversations|campaigns|settings|ai-actions|api)\/?|\b[a-z]+_[a-z0-9_]+\b|(^|\n)-? ?[a-z]+[A-Z]\w*:|HTTP \d|[a-z]=[a-z]|(^|\s)\/[a-z]+\/[a-z]|\bnull\b|\bundefined\b|\[object|\d{4}-\d{2}-\d{2}T/;

const open = CAT.WRITE_CATALOG.filter((e) => e.tier !== "excluded");
const bad = [];
const cards = [];
for (const e of open) {
  const text = await cardOf(e);
  cards.push(`=== ${e.id}\n${text}`);
  // What somebody typed (quoted) and web addresses are not the card's own words.
  const hit = text.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/https?:\/\/\S+/g, "").match(CODE);
  if (hit) bad.push(`${e.id}: ${hit[0].trim()}`);
}
if (process.env.CARDS_OUT) writeFileSync(process.env.CARDS_OUT, cards.join("\n\n") + "\n");
if (bad.length) {
  console.error(`Codes on ${bad.length} of ${open.length} cards:\n${bad.join("\n")}`);
  process.exit(1);
}
console.log(`mcp words: ${open.length} open actions, no codes on any card.`);

// A card's first line says this change on this record, what else it does, and what became of it once decided.
{
  const T = await import("../src/lib/mcp/titles.ts");
  const A = await import("../src/lib/mcp/also.ts");
  const W = await import("../src/lib/mcp/words.ts");
  const C = await import("../src/lib/mcp/write-catalog.ts");
  const Y = await import("../src/app/(app)/automations/copy.ts");
  const open = Object.values(C).find(Array.isArray).filter((e) => e.tier !== "excluded");
  const need = (ok, what) => { if (!ok) throw new Error("ASSERT FAILED: " + what); };
  const missing = open.filter((e) => !T.TITLES[e.id]).map((e) => e.id);
  need(!missing.length, `every open action has a title of its own (${missing})`);
  for (const e of open) for (const name of ["", "ZZ Tan"]) {
    const t = T.title(e.id, {}, name, "");
    need(t && !/[{}|:/_]|\(/.test(t), `a plain first line for ${e.id}: ${t}`);
  }
  need(T.title("set_conversation_status", {}, "ZZ Tan", "") === "Change the status of the chat with ZZ Tan", "the chat is named");
  need(T.title("set_conversation_status", {}, "", "") === "Change the status of this chat", "no name, no placeholder");
  need(T.recordName(["Customer: ZZ Tan (+60123)"], null, {}) === "ZZ Tan", "the name, without the number");
  need(Object.keys(A.EFFECTS).every((id) => open.some((e) => e.id === id)), "effects only for open actions");
  need(A.alsoHappens("set_automation_enabled", { enabled: true }, null)[0].startsWith("It starts messaging"), "switching on says it messages");
  need(!A.alsoHappens("unschedule_campaign", {}, { status: "draft" }).length, "nothing said when nothing changes");
  need(W.decidedWords("T\nNothing has been done yet. To go ahead, say yes here.\nHigh risk: saying yes does not run it. x") === "T", "a decided card asks for nothing");
  need(W.outcomeWords("EXPIRED", null).label === "Expired, nothing was changed" && W.outcomeWords("FAILED", "No.").next, "what became of it");
  need(!/[A-Za-z]{4,}/.test(Y.triggerSentence("PAYMENT_RECEIVED", "x", null, "zh")), "the Chinese sentence is Chinese");
  console.log("ok   first lines, what else happens, decided cards, Chinese trigger sentence");
}

{
  const { noAccessWords } = await import("../src/app/(app)/no-access/words.ts");
  const en = noAccessWords("en", "Campaigns", false), zh = noAccessWords("zh", "群发", false);
  if (en.title !== "You cannot open Campaigns" || !en.ask.includes("admin") || !zh.title.includes("群发") || !noAccessWords("en", null, true).title.includes("Team")) throw new Error("ASSERT FAILED: a closed page names itself and whom to ask");
  console.log("ok   a closed page names itself and whom to ask");
}
