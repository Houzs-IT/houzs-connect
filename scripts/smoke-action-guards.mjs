// Pure smoke (source pins, no DB) for the server-action guards fixed in the
// 2026-11-28 audit. A "use server" export is a public POST endpoint: hiding a
// button is not a guard, so each of these pins the check on the server side.
//   - templates/actions.ts: submit / delete / edit reached Meta with only a
//     sign-in (X4) — now the Settings module, the same as the Templates pages.
//   - contacts/actions.ts deleteContact: any member could wipe a contact and its
//     chats and payments — now lib/contact-access.ts mayDeleteContacts.
//   - campaigns/actions.ts listBroadcastContacts read every company's
//     contact-tag links (X5) — now joined to this company's tags.

import fs from "node:fs";

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const bodyOf = (src, fn) => {
  const from = src.indexOf(`export async function ${fn}(`);
  assert(from >= 0, `${fn} exists`);
  const next = src.indexOf("\nexport ", from + 10);
  return src.slice(from, next < 0 ? undefined : next);
};
const exportedFns = (src) => [...src.matchAll(/^export async function (\w+)\(/gm)].map((m) => m[1]);

// ── Templates ──
const tpl = read("src/app/(app)/templates/actions.ts");
const gate = tpl.slice(tpl.indexOf("async function requireMember()"), tpl.indexOf("const NO_ACCESS"));
assert(/myModules\(\)\)\.includes\("settings"\)/.test(gate), "templates requireMember needs the Settings module (same as settings/templates/layout.tsx)");
assert(read("src/app/(app)/settings/templates/layout.tsx").includes('requireModule("settings", "templates")'), "the Templates pages are gated on the Settings module");
for (const fn of exportedFns(tpl)) {
  if (fn === "syncTemplates") continue; // revalidatePath only — reads and writes nothing
  // requireManager() / templateGate() (security audit 2026-12-15, CN-05) start with requireMember().
  const b = bodyOf(tpl, fn);
  assert(b.includes("requireMember()") || b.includes("requireManager()") || b.includes("templateGate("), `templates/actions.ts ${fn} goes through requireMember()`);
}

// ── Contacts: delete ──
const contacts = read("src/app/(app)/contacts/actions.ts");
assert(bodyOf(contacts, "deleteContact").includes("mayDeleteContacts("), "deleteContact checks mayDeleteContacts before deleting");
const access = read("src/lib/contact-access.ts");
assert(access.includes('includes("contacts")') && access.includes('can(me, "settings")'), "mayDeleteContacts = Contacts module + the Roles page's Manage settings");
assert(!/^\s*["']use server["']/m.test(access), "mayDeleteContacts is not itself a public server action");
assert(read("src/app/(app)/contacts/page.tsx").includes("mayDeleteContacts(me)"), "the Contacts page hides Delete for everyone else");

// ── Settings library + Contacts page actions (rnd 2026-12-04 #2): a sign-in was
// the only check, so a driver could delete tags or merge contacts by POST.
const setAct = read("src/app/(app)/settings/(center)/actions.ts");
const setGate = setAct.slice(setAct.indexOf("async function ctx()"), setAct.indexOf("\n}\n", setAct.indexOf("async function ctx()")));
assert(setGate.includes('can(me, "settings")'), "settings ctx() needs the Roles page's Manage settings, like contacts/tag-actions.ts");
for (const fn of exportedFns(setAct)) assert(bodyOf(setAct, fn).includes("await ctx()"), `settings actions.ts ${fn} goes through ctx()`);
const pageGate = contacts.slice(contacts.indexOf("async function pageCtx()"), contacts.indexOf("\n}\n", contacts.indexOf("async function pageCtx()")));
assert(pageGate.includes('(await myModules()).includes("contacts")'), "pageCtx() needs the Contacts module (contacts/layout.tsx)");
for (const fn of ["ensureContactColumns", "addContact", "setContactBlocked", "mergeContacts", "previewImportPhones", "importContactsChunk", "bulkTagContacts", "bulkBlockContacts"]) {
  assert(bodyOf(contacts, fn).includes("await pageCtx()"), `contacts/actions.ts ${fn} needs the Contacts module`);
}

// ── Broadcast picker: this company's tag links only ──
const camp = read("src/app/(app)/campaigns/actions.ts");
const picker = bodyOf(camp, "listBroadcastContacts");
assert(!/contactTag\.findMany\(\{\s*columns/.test(picker), "the picker no longer reads every contact-tag link in the database");
assert(/\.innerJoin\(tagTable, eq\(tagTable\.id, contactTagTable\.tagId\)\)\s*\.where\(eq\(tagTable\.companyId, tagCo\)\)/.test(picker), "contact-tag links are joined to this company's tag list (its own, or the one it follows)");
assert(/const tagCo = await tagCompanyId\(c\.db, c\.companyId\)/.test(picker), "the picker resolves the tag owner first");

// ── Module guards on the pages the 2026-11-28 audit found open by URL ──
for (const [file, mod, screen = ""] of [
  ["src/app/(app)/inbox/layout.tsx", "inbox"],
  ["src/app/(app)/contacts/layout.tsx", "contacts"],
  ["src/app/(app)/internal/layout.tsx", "internal"],
  ["src/app/(app)/settings/(center)/auto-assign/layout.tsx", "settings", `, "autoAssign"`],
]) assert(read(file).includes(`requireModule("${mod}"${screen})`), `${file} requires the ${mod} module`);

console.log(`smoke-action-guards: ok (${n} assertions)`);
