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
export const VIEWER_READ_ONLY_CONTACTS = "Viewers can look at contacts but not change them. Ask an admin if you need more.";

/** A viewer only reads; one an admin gave "Manage settings" keeps what that grants. */
export function readOnlyRefusal(role: string, manageSettings: boolean): string | null {
  return role === "VIEWER" && !manageSettings ? VIEWER_READ_ONLY_CONTACTS : null;
}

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

/**
 * A typed number as the digits WhatsApp uses (contacts/actions.ts normalisePhone):
 * the leading 0 of a Malaysian number becomes 60. Here so the AI connector's card
 * shows the very number that will be saved.
 */
export function waDigits(raw: string): string {
  const d = raw.replace(/[^\d]/g, "");
  return d.startsWith("0") ? `60${d.slice(1)}` : d;
}

// ── Merging two contacts (independent review of #277, M2) ──
// A merge moves the loser's conversations, payments, automation runs and form
// answers onto the keeper, and so onto the keeper's phone number: merging a
// customer into a contact that carries another number is a phone change for
// every one of those records. Same bar as changing the number directly.

export const NO_MERGE_PHONE =
  'These two contacts have different phone numbers, so merging them moves one customer\'s chats and payments to the other number. Only someone with "Manage settings" (Settings → Roles & permissions) can do that. Ask an admin.';

/** Why this merge is refused, or null. The Contacts module is the page's own gate, checked first. */
export function mergeRefusal(f: { contactsModule: boolean; manageSettings: boolean }, keepPhone: string, loserPhone: string): string | null {
  if (!f.contactsModule) return CONTACT_NOT_VISIBLE;
  if (keepPhone !== loserPhone && !f.manageSettings) return NO_MERGE_PHONE;
  return null;
}
