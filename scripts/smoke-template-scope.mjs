// Pure smoke (no DB, no Meta) for security audit 2026-12-15 CN-05: every
// company's templates sit on one shared WhatsApp account and Meta deletes and
// edits them by name, so changing one needs "Manage settings" AND the template
// to be the person's company's. Shared (brand-free) templates, and anything for
// an unclassified company, are a Super Admin's.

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
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default ? m.default : m;
};
const S = await load("../src/lib/whatsapp/template-scope.ts");

const admin = { role: "ADMIN" };
const sup = { role: "SUPER_ADMIN" };
// The audit's exploit: someone at The Conts deletes or edits a Houzs template.
assert(S.templateWriteRefusal(admin, "THECONTS", "HOUZS") === S.NOT_YOUR_TEMPLATE, "The Conts cannot change a Houzs template");
assert(S.templateWriteRefusal(admin, "HOOKKA", "2990") === S.NOT_YOUR_TEMPLATE, "Hookka cannot change a 2990 template");
assert(S.templateWriteRefusal(admin, "HOUZS", "HOUZS") === null && S.templateWriteRefusal(admin, "HOUZS", "2990") === null, "Houzs and 2990's Home manage theirs together");
assert(S.templateWriteRefusal(admin, "THECONTS", "THECONTS") === null, "The Conts manages its own");
assert(S.templateWriteRefusal(admin, "HOUZS", "SHARED") === S.SHARED_TEMPLATE, "a shared template is a Super Admin's");
assert(S.templateWriteRefusal(admin, null, "HOUZS") === S.NOT_YOUR_TEMPLATE && S.templateWriteRefusal(admin, "ACME", "HOUZS") === S.NOT_YOUR_TEMPLATE, "an unclassified company changes nothing");
assert(S.templateWriteRefusal(sup, "THECONTS", "HOUZS") === null && S.templateWriteRefusal(sup, null, "SHARED") === null, "a Super Admin changes any template");
// Re-pinning: only your own, and only to keep it yours or share it.
assert(S.ownerChangeRefusal(admin, "THECONTS", "HOUZS", "THECONTS") === S.NOT_YOUR_TEMPLATE, "cannot claim another company's template (then delete it)");
assert(S.ownerChangeRefusal(admin, "THECONTS", "SHARED", "THECONTS") === S.SHARED_TEMPLATE, "cannot claim a shared template");
assert(S.ownerChangeRefusal(admin, "HOUZS", "HOUZS", "HOOKKA") === S.NOT_YOUR_TEMPLATE, "cannot hand one to another company");
assert(S.ownerChangeRefusal(admin, "HOUZS", "HOUZS", "2990") === null && S.ownerChangeRefusal(admin, "HOUZS", "HOUZS", "SHARED") === null, "can move within the group or share it");
assert(S.ownerChangeRefusal(sup, "HOOKKA", "HOUZS", "THECONTS") === null, "a Super Admin re-pins anything");

// Review of #277: every language variant, the id an edit really posts to, and taken names.
const own = (t) => (/houzs/i.test(t.body ?? "") ? "HOUZS" : /conts/i.test(t.body ?? "") ? "THECONTS" : "SHARED");
const list = [
  { id: "111", name: "zztest_delivery", language: "en", body: "Houzs delivery" },
  { id: "112", name: "zztest_delivery", language: "ms", body: "The Conts penghantaran" },
  { id: "221", name: "zztest_conts_hello", language: "en", body: "The Conts hello" },
];
assert(JSON.stringify(S.variantOwners(list, "zztest_delivery", undefined, own)) === '["HOUZS","THECONTS"]', "each variant's own owner");
assert(JSON.stringify(S.variantOwners(list, "zztest_delivery", "HOUZS", own)) === '["HOUZS","HOUZS"]', "a manual override covers every variant");
assert(S.variantsWriteRefusal(admin, "HOUZS", S.variantOwners(list, "zztest_delivery", undefined, own)) === S.NOT_YOUR_TEMPLATE, "one variant of another company's: refused (deleting by name would delete it too)");
assert(S.variantsWriteRefusal(admin, "HOUZS", []) === S.TEMPLATE_GONE, "no such template: refused");
assert(S.variantsWriteRefusal(sup, "HOUZS", S.variantOwners(list, "zztest_delivery", undefined, own)) === null, "a Super Admin: any");
assert(S.nameTakenRefusal(admin, "HOUZS", S.variantOwners(list, "zztest_conts_hello", undefined, own)) === S.NAME_TAKEN, "cannot create under a name The Conts uses");
assert(S.nameTakenRefusal(admin, "HOUZS", S.variantOwners(list, "zztest_new", undefined, own)) === null, "a free name is fine");
assert(S.nameTakenRefusal(admin, "THECONTS", S.variantOwners(list, "zztest_conts_hello", undefined, own)) === null, "a new language under your own name is fine");
// The M1 exploit: The Conts sends its own name with a Houzs id. The id decides.
const hit = S.templateById(list, "111");
assert(hit && hit.name === "zztest_delivery" && hit.language === "en", "the id resolves the real name and language");
assert(S.templateById(list, "999") === null && S.templateById(list, "") === null, "an unknown id is refused");

// Re-review of #277: the whole list, every page (a fake Meta, no network).
const T = await load("../src/lib/whatsapp/templates.ts");
const realFetch = globalThis.fetch;
const tpl = (id, name) => ({ id, name, language: "en", category: "UTILITY", status: "APPROVED", components: [{ type: "BODY", text: "x" }] });
const G = "https://graph.facebook.com/v21.0";
let calls = [];
const serveMeta = (pages) => {
  calls = [];
  globalThis.fetch = async (u) => {
    calls.push(String(u));
    const i = calls.length - 1;
    const p = pages(i);
    return new Response(JSON.stringify(p), { status: 200, headers: { "Content-Type": "application/json" } });
  };
};
const cfgT = { wabaId: "zztest-waba", token: "zztest-not-a-real-token" };
try {
  serveMeta((i) => (i === 0 ? { data: [tpl("1", "zztest_one")], paging: { next: `${G}/zztest-waba/message_templates?after=A` } } : { data: [tpl("2", "zztest_two_on_page_two")] }));
  let lt = await T.listTemplates(cfgT);
  assert(lt.ok && lt.complete === true && lt.templates.map((t) => t.name).join() === "zztest_one,zztest_two_on_page_two" && calls.length === 2, "page 2 is read too");
  serveMeta(() => ({ data: [tpl("3", "zztest_x")], paging: { next: "https://attacker.example/next" } }));
  lt = await T.listTemplates(cfgT);
  assert(lt.ok && lt.complete === false && calls.length === 1, "a next page off Meta's host is never followed, and the list is marked incomplete");
  serveMeta((i) => ({ data: [tpl(String(i), `zztest_${i}`)], paging: { next: `${G}/zztest-waba/message_templates?after=${i}` } }));
  lt = await T.listTemplates(cfgT);
  assert(lt.ok && lt.complete === false && calls.length === T.MAX_TEMPLATE_PAGES, "an endless list stops at MAX_TEMPLATE_PAGES, marked incomplete");
} finally {
  globalThis.fetch = realFetch;
}

// The actions apply it.
const src = readFileSync(new URL("../src/app/(app)/templates/actions.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const bodyOf = (fn) => {
  const from = src.indexOf(`export async function ${fn}(`);
  assert(from >= 0, `${fn} exists`);
  const next = src.indexOf("\nexport ", from + 10);
  return src.slice(from, next < 0 ? undefined : next);
};
const helper = (name) => src.slice(src.indexOf(`async function ${name}(`), src.indexOf("\n}\n", src.indexOf(`async function ${name}(`)));
assert(helper("requireManager").includes("requireMember()") && helper("requireManager").includes('can(me, "settings")'), 'requireManager = Settings module + "Manage settings"');
assert(helper("templateGate").includes("requireManager()") && helper("templateGate").includes("variantsWriteRefusal("), "templateGate = requireManager + every variant's company");
for (const [fn, before] of [
  ["removeTemplate", "deleteTemplate("],
  ["editTemplateAction", "updateTemplate(cfg"],
  ["setTemplateHeaderFile", "saveTemplateMedia("],
]) {
  const b = bodyOf(fn);
  assert(b.includes("templateGate(") && b.indexOf("templateGate(") < b.indexOf(before), `${fn} checks the template's company before ${before}`);
}
assert(/if \(!list\.complete\) return \{ error: LIST_INCOMPLETE \}/.test(helper("ownersAndCode")), "ownership (edit, delete, header file, owner pin, taken names) is never decided on part of the list");
const edit = bodyOf("editTemplateAction");
assert(edit.includes("templateById(list.templates, payload.templateId)") && edit.indexOf("templateById(") < edit.indexOf("templateGate(target.name)"), "editTemplateAction gates on the template the id names");
assert(edit.includes("updateTemplate(cfg, target.id, target.status") && !edit.includes("payload.templateName") && !edit.includes("payload.language"), "the edit never uses the browser's name or language");
assert(helper("templateGate").includes("variantsWriteRefusal("), "templateGate checks every language variant");
const sub = bodyOf("submitTemplate");
assert(helper("nameGate").includes("nameTakenRefusal("), "nameGate = the taken-name rule");
assert(sub.includes("nameGate(") && sub.indexOf("nameGate(") < sub.indexOf("createTemplate("), "submitTemplate refuses a name another company uses");
for (const [fn, first] of [["submitTemplateWithBinding", "saveComposerBinding("], ["submitMediaHeaderTemplate", "uploadForHandle("], ["submitCarouselTemplate", "uploadForHandle("]]) {
  const b = bodyOf(fn);
  assert(b.includes("nameGate(") && b.indexOf("nameGate(") < b.indexOf(first), `${fn} refuses a taken name before ${first}`);
}
const ownSrc = bodyOf("setTemplateOwnerAction");
assert(ownSrc.includes("ownerChangeRefusal(") && ownSrc.includes("variantsWriteRefusal(") && ownSrc.indexOf("ownerChangeRefusal(") < ownSrc.indexOf("setTemplateOwnerOverride("), "setTemplateOwnerAction checks every variant before re-pinning");
for (const fn of ["submitTemplate", "submitTemplateWithBinding", "submitMediaHeaderTemplate", "submitCarouselTemplate", "submitStarterSet"]) {
  assert(bodyOf(fn).includes("requireManager()"), `${fn} needs "Manage settings"`);
}
const side = readFileSync(new URL("../src/app/(app)/templates/TemplateSide.tsx", import.meta.url), "utf8");
assert(side.includes("{canChange && (") && side.includes("disabled={pending || !canChange}"), "the Templates page hides Edit / Delete and locks the company picker when not allowed");

console.log(`smoke-template-scope: ok (${n} assertions)`);
