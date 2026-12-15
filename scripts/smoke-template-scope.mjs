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
assert(helper("templateGate").includes("requireManager()") && helper("templateGate").includes("templateWriteRefusal("), "templateGate = requireManager + the template's company");
for (const [fn, before] of [
  ["removeTemplate", "deleteTemplate("],
  ["editTemplateAction", "updateTemplate("],
  ["setTemplateHeaderFile", "saveTemplateMedia("],
]) {
  const b = bodyOf(fn);
  assert(b.includes("templateGate(") && b.indexOf("templateGate(") < b.indexOf(before), `${fn} checks the template's company before ${before}`);
}
const own = bodyOf("setTemplateOwnerAction");
assert(own.includes("ownerChangeRefusal(") && own.indexOf("ownerChangeRefusal(") < own.indexOf("setTemplateOwnerOverride("), "setTemplateOwnerAction checks before re-pinning");
for (const fn of ["submitTemplate", "submitTemplateWithBinding", "submitMediaHeaderTemplate", "submitCarouselTemplate", "submitStarterSet"]) {
  assert(bodyOf(fn).includes("requireManager()"), `${fn} needs "Manage settings"`);
}
const side = readFileSync(new URL("../src/app/(app)/templates/TemplateSide.tsx", import.meta.url), "utf8");
assert(side.includes("{canChange && (") && side.includes("disabled={pending || !canChange}"), "the Templates page hides Edit / Delete and locks the company picker when not allowed");

console.log(`smoke-template-scope: ok (${n} assertions)`);
