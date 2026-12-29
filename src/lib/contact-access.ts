// Who may delete a contact (audit 2026-11-28). Not in contacts/actions.ts on
// purpose: everything exported from a "use server" module is a public POST
// endpoint, and this takes the member as an argument.

import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import { contact, conversation, member } from "@/db/schema";
import { subtreeMemberIds } from "@/lib/access";
import { myModules } from "@/lib/full-access";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { can } from "@/lib/permissions";
import { contactScope } from "@/lib/contact-scope";
import { PICKER_NOT_MINE } from "@/lib/contact-picker";
import { waDigits, type ContactEditFacts } from "@/lib/contact-edit-guard";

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
 * The customers a person may pick to message: their own (contactScope), those
 * whose Sales person is someone who reports up to them (a customer with no chat
 * yet is held by that name alone), plus, for a driver, the customers whose
 * delivery carries the driver's name (Drivers Name, set by the driver app).
 * undefined = every contact.
 */
export async function messagingScope(db: DB, me: Scoped): Promise<SQL | undefined> {
  const scope = await contactScope(db, me);
  if (!scope) return undefined;
  const members = await db.query.member.findMany({ where: eq(member.companyId, me.companyId), columns: { id: true, managerId: true, name: true } });
  const under = new Set(subtreeMemberIds(me.id, members));
  const team = members.filter((m) => under.has(m.id)).map((m) => m.name.trim().toLowerCase()).filter(Boolean);
  const name = me.name.trim().toLowerCase();
  return or(
    scope,
    team.length ? inArray(sql`lower(btrim(${contact.attributes} ->> 'sales_person'))`, team) : undefined,
    me.role === "DRIVER" && name ? sql`lower(btrim(${contact.attributes} ->> 'drivers_name')) = ${name}` : undefined
  );
}

export async function mayMessageContact(db: DB, me: Scoped, contactId: string): Promise<boolean> {
  const scope = await messagingScope(db, me);
  if (!scope) return true;
  const row = await db.query.contact.findFirst({ columns: { id: true }, where: and(eq(contact.id, contactId), eq(contact.companyId, me.companyId), scope) });
  return !!row;
}

export type NotMine = keyof typeof PICKER_NOT_MINE.en;

/** What a refused send says. */
export const NOT_MINE: Record<NotMine, string> = PICKER_NOT_MINE.en;

/** Which of the two to say about a customer who is not the person's. Names nobody. */
export async function notMine(db: DB, contactId: string): Promise<NotMine> {
  const row = await db.query.contact.findFirst({ columns: { attributes: true }, where: eq(contact.id, contactId) });
  if (String((row?.attributes as Record<string, unknown> | null)?.sales_person ?? "").trim()) return "colleague";
  const chats = await db.query.conversation.findMany({ columns: { assignedAgentId: true, assignedDepartmentId: true }, where: eq(conversation.contactId, contactId) });
  return chats.some((c) => c.assignedAgentId || c.assignedDepartmentId) ? "colleague" : "unassigned";
}

/** A whole phone number typed into the picker that is a customer the person may not message; null otherwise. */
export async function numberNotMine(db: DB, me: Scoped, typed: string): Promise<NotMine | null> {
  if (!/^[\d\s+().-]+$/.test(typed.trim())) return null;
  const phone = waDigits(typed);
  if (phone.length < 9) return null;
  const row = await db.query.contact.findFirst({ columns: { id: true }, where: and(eq(contact.companyId, me.companyId), eq(contact.phone, phone)) });
  if (!row || (await mayMessageContact(db, me, row.id))) return null;
  return notMine(db, row.id);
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
      if ((await authorizeInboxWrite(db, me, c.id, "read")).ok) {
        visibleConversation = true;
        break;
      }
    }
  }
  return { contactsModule, visibleConversation, manageSettings };
}
