// Who may delete a contact (audit 2026-11-28). Not in contacts/actions.ts on
// purpose: everything exported from a "use server" module is a public POST
// endpoint, and this takes the member as an argument.

import { and, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { contact, conversation } from "@/db/schema";
import { myModules } from "@/lib/full-access";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { can } from "@/lib/permissions";
import { contactScope } from "@/lib/contact-scope";
import type { ContactEditFacts } from "@/lib/contact-edit-guard";

/**
 * Who may delete a contact: the Contacts module (Settings → Access, the page's
 * own gate) AND the Roles page's "Manage settings" (owners / admins by default,
 * editable per company) — the company-data bar Connect already uses for
 * Settings writes. The page hides Delete for everyone else.
 */
export async function mayDeleteContacts(me: { companyId: string; role: string } | null): Promise<boolean> {
  if (!me) return false;
  if (!(await myModules()).includes("contacts")) return false;
  return can(me, "settings");
}

type Editor = Parameters<typeof authorizeInboxWrite>[1];

type Scoped = { id: string; role: string; companyId: string; name: string };

/** Whether this contact is one of the person's own customers (lib/contact-scope.ts); true for anyone who sees every contact. */
export async function contactInScope(db: DB, me: Scoped, contactId: string): Promise<boolean> {
  const scope = await contactScope(db, me);
  if (!scope) return true;
  const row = await db.query.contact.findFirst({ columns: { id: true }, where: and(eq(contact.id, contactId), eq(contact.companyId, me.companyId), scope) });
  return !!row;
}

/**
 * The facts lib/contact-edit-guard.ts decides on (security audit 2026-12-15,
 * CN-06), for a contact in the person's company. null = no such contact here.
 */
export async function contactEditFacts(db: DB, me: Editor & { name: string }, contactId: string): Promise<ContactEditFacts | null> {
  const target = await db.query.contact.findFirst({ columns: { id: true }, where: and(eq(contact.id, contactId), eq(contact.companyId, me.companyId)) });
  if (!target) return null;
  const [mods, manageSettings] = await Promise.all([myModules(), can(me, "settings")]);
  const contactsModule = mods.includes("contacts") && (await contactInScope(db, me, contactId));
  let visibleConversation = false;
  if (!contactsModule) {
    const convos = await db.query.conversation.findMany({ columns: { id: true }, where: eq(conversation.contactId, contactId), limit: 50 });
    for (const c of convos) {
      if ((await authorizeInboxWrite(db, me, c.id, "other")).ok) {
        visibleConversation = true;
        break;
      }
    }
  }
  return { contactsModule, visibleConversation, manageSettings };
}
