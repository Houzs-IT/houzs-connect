// Pure smoke (no DB) for security audit 2026-12-15 CN-06: a customer's phone
// number is where every later message goes, so changing it needs the Contacts
// module AND "Manage settings", and is written to the audit trail; name, email,
// remarks and star need the Contacts module or a conversation with the customer
// the person can see in Service, not just any contact id in the company.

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
const G = await load("../src/lib/contact-edit-guard.ts");

// A driver: no Contacts module, no Manage settings; sees only their own chats.
const driverOwnChat = { contactsModule: false, visibleConversation: true, manageSettings: false };
const driverOtherChat = { contactsModule: false, visibleConversation: false, manageSettings: false };
const agent = { contactsModule: true, visibleConversation: false, manageSettings: false };
const admin = { contactsModule: true, visibleConversation: false, manageSettings: true };

assert(G.contactEditRefusal(driverOtherChat, true) === G.CONTACT_NOT_VISIBLE, "the audit's exploit: a driver cannot redirect a customer they cannot see");
assert(G.contactEditRefusal(driverOtherChat, false) === G.CONTACT_NOT_VISIBLE, "nor rename them");
assert(G.contactEditRefusal(driverOwnChat, true) === G.NO_PHONE_CHANGE, "a driver cannot change the number even on their own chat");
assert(G.contactEditRefusal(driverOwnChat, false) === null, "a driver can fix the name on their own chat");
assert(G.contactEditRefusal(agent, true) === G.NO_PHONE_CHANGE && G.contactEditRefusal(agent, false) === null, "an agent with Contacts edits names, not numbers");
assert(G.contactEditRefusal(admin, true) === null, "an owner / admin with Contacts changes the number");
assert(G.contactEditRefusal({ contactsModule: false, visibleConversation: true, manageSettings: true }, true) === G.NO_PHONE_CHANGE, "Manage settings without the Contacts module is not enough");

// The actions apply it, and the change is audited.
const src = readFileSync(new URL("../src/app/(app)/contacts/actions.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
// Merge (review of #277, M2): the loser's chats move to the keeper's number.
assert(G.mergeRefusal({ contactsModule: true, manageSettings: false }, "60123456789", "60198765432") === G.NO_MERGE_PHONE, "an agent cannot merge two contacts with different numbers");
assert(G.mergeRefusal({ contactsModule: true, manageSettings: false }, "60123456789", "60123456789") === null, "an agent can merge true duplicates (same number)");
assert(G.mergeRefusal({ contactsModule: true, manageSettings: true }, "60123456789", "60198765432") === null, "Manage settings can merge different numbers");
assert(G.mergeRefusal({ contactsModule: false, manageSettings: true }, "1", "1") === G.CONTACT_NOT_VISIBLE, "no Contacts module: refused");
const bodyOf = (fn) => {
  const from = src.indexOf(`export async function ${fn}(`);
  assert(from >= 0, `${fn} exists`);
  const next = src.indexOf("\nexport ", from + 10);
  return src.slice(from, next < 0 ? undefined : next);
};
const mg = bodyOf("mergeContacts");
assert(mg.includes("mergeRefusal(") && mg.includes('can(c.me, "settings")') && mg.indexOf("mergeRefusal(") < mg.indexOf("c.db.transaction("), "mergeContacts checks the numbers before moving anything");
assert(/recordAuditEvent\(c\.db, \{[\s\S]*before: \{ contactId: mergeId, phone: loser\.phone[\s\S]*after: \{ contactId: keepId, phone: keep\.phone/.test(mg), "the merge is written to the audit trail with the number before and after");
// Re-review of #277: the audit row is written only after the merge has committed, so a
// failed merge (the transaction throws) leaves none.
const txEnd = mg.indexOf("await tx.delete(contact).where(eq(contact.id, mergeId));\n  });");
assert(txEnd > 0 && mg.indexOf("recordAuditEvent(") > txEnd && mg.indexOf("recordAuditEvent(") === mg.lastIndexOf("recordAuditEvent("), "mergeContacts writes its audit row after the transaction commits, never before or inside it");
// The column sets itself to now on every update: moved without this, a flow that finished months
// ago reads as finished today and pushes the customer's own lines out of the thread.
assert(/\.update\(automationRun\)\.set\(\{ contactId: keepId, updatedAt: sql`\$\{automationRun\.updatedAt\}` \}\)/.test(mg), "the flows that move to the kept contact keep their own time");
const up = bodyOf("updateContactProfile");
assert(up.includes("editRefusal(c, id, false)") && up.indexOf("editRefusal(c, id, false)") < up.indexOf(".update(contact)"), "updateContactProfile checks visibility before writing");
assert(up.includes("editRefusal(c, id, true)") && up.indexOf("editRefusal(c, id, true)") < up.indexOf("phoneChange = { from"), "a phone change is checked before it is accepted");
assert(/recordAuditEvent\(c\.db, \{\s*table: "contact",\s*recordId: id,\s*action: "phone_changed"[\s\S]*before: \{ phone: phoneChange\.from \},\s*after: \{ phone: phoneChange\.to \}/.test(up), "the phone change is written to the audit trail, before and after");
for (const fn of ["setContactRemarks", "setContactStarred"]) {
  const b = bodyOf(fn);
  assert(b.includes("editRefusal(c, id, false)"), `${fn} checks the contact is visible to the person`);
}
const access = readFileSync(new URL("../src/lib/contact-access.ts", import.meta.url), "utf8");
assert(access.includes('includes("contacts")') && access.includes('can(me, "settings")') && access.includes('authorizeInboxWrite(db, me, c.id, "read")'), "the facts: Contacts module, Manage settings, the inbox rail's visibility");
assert(!/^\s*["']use server["']/m.test(access) && !/^\s*["']use server["']/m.test(readFileSync(new URL("../src/lib/contact-edit-guard.ts", import.meta.url), "utf8")), "neither helper is a public server action");

console.log(`smoke-contact-edit: ok (${n} assertions)`);
