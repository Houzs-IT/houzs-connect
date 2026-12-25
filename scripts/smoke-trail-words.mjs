// Pure smoke for the change history's words (lib/trail-words.ts): no stored
// action, table or field name is what a person reads, in either language.
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { DICTS } = await import("../src/lib/i18n/dict.ts");
const w = await import("../src/lib/trail-words.ts");

const id = "v9XkQ2mTzP4rL8sWc1aB";
const names = new Map([["m-1", "ZZTEST Lim"]]);
for (const lang of ["en", "zh"]) {
  const t = DICTS[lang].trail;
  assert(w.actionWords(t, "sign_in_failed") !== "sign_in_failed", `${lang}: an action is words`);
  assert(!/_/.test(w.actionWords(t, "some_new_action") + w.tableWords(t, "some_new_table") + w.fieldWords(t, "someNewField")), `${lang}: a name nobody listed is still spaced`);
  assert(w.valueWords(t, "m-1", names, "en-MY") === "ZZTEST Lim", `${lang}: a known id is the person's name`);
  assert(!w.valueWords(t, id, names, "en-MY").includes(id), `${lang}: an unknown id is not shown whole`);
  assert(w.valueWords(t, "hc_order_reminder_1", names, "en-MY") === "hc_order_reminder_1", `${lang}: a template keeps its name`);
  assert(!/_/.test(w.valueWords(t, "pending_final", names, "en-MY")), `${lang}: a stored status is spaced`);
  assert(!/T\d\d:/.test(w.valueWords(t, "2026-12-25T01:02:03.000Z", names, "en-MY")), `${lang}: a time is written out`);
  assert(!/[{}"]/.test(w.valueWords(t, { status: "OPEN", note: "" }, names, "en-MY")), `${lang}: no JSON`);
  assert(w.recordWords(t, id, { name: "ZZTEST Chair" }, names) === "ZZTEST Chair", `${lang}: a record is named`);
}

console.log("smoke-trail-words: all assertions passed");
