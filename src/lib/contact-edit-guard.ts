// Who may change a contact's profile from the inbox or the Contacts page
// (security audit 2026-12-15, CN-06). Pure, pinned by
// scripts/smoke-contact-edit.mjs; lib/contact-access.ts gathers the facts.
//
// The phone number is where every later reply, automation, payment reminder and
// campaign for that customer goes, and the wa_id an inbound message is matched
// on. Before this, any signed-in member of the company could change it (a
// driver included, for any contact id), and only an activity row was written.
// Now:
//   - name, email, remarks, star: the Contacts module, or a conversation with
//     the customer the person can see in Service (the inbox rail's own rule);
//   - the phone number, on top of that: the Contacts module AND the Roles
//     page's "Manage settings" (owners / admins by default, the same bar as
//     deleting a contact), and every change is written to the audit trail with
//     the number before and after.
// Not an approval queue: the people allowed are the ones who would approve.

export const CONTACT_NOT_VISIBLE = "Contact not found, or not one you can see.";
export const NO_PHONE_CHANGE =
  'Only someone with "Manage settings" (Settings → Roles & permissions) can change a customer\'s phone number, because every later message goes to it. Ask an admin.';

export type ContactEditFacts = {
  /** The person has the Contacts module. */
  contactsModule: boolean;
  /** One of the customer's conversations is visible to the person in Service. */
  visibleConversation: boolean;
  /** The Roles page's "Manage settings". */
  manageSettings: boolean;
};

/** Why this edit is refused, or null. `phoneChange` = the number would change. */
export function contactEditRefusal(f: ContactEditFacts, phoneChange: boolean): string | null {
  if (!f.contactsModule && !f.visibleConversation) return CONTACT_NOT_VISIBLE;
  if (phoneChange && !(f.contactsModule && f.manageSettings)) return NO_PHONE_CHANGE;
  return null;
}
