// Whose customers a person sees on the Contacts page (owner 2026-12-18): owners,
// admins and anyone whose role has "See every chat" see every contact in the
// company; everyone else sees only their own customers. Pure rule here (pinned
// by scripts/smoke-contact-scope.mjs); the SQL below is the same rule.
//
// A contact is "mine" when a conversation with that customer is assigned to me
// or to someone who reports up to me, or when the customer's Sales person field
// is my name or theirs. Whoever sees a contact this way may also change it
// (contactInScope / contactIdsInScope). Whether they may open the customer's chat
// is lib/chat-read.ts. Department chats are deliberately NOT counted: the
// department sees the chat in Service, but the customer list stays personal.

import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import { contact, member } from "@/db/schema";
import { subtreeMemberIds } from "@/lib/access";
import { can, isAdminRole } from "@/lib/permissions";
import { isReviewEmail } from "@/lib/store-review";

export type ContactScopeKind = "all" | "own";
type ScopedMember = { id: string; role: string; companyId: string; name: string; /** Absent: no wider than anyone else. */ email?: string };

/** Everyone in the company, or only their own customers. */
export function contactScopeKind(role: string | null | undefined, seeAll: boolean): ContactScopeKind {
  return isAdminRole(role) || seeAll ? "all" : "own";
}

/** The SQL predicate for `contact`, or undefined when the person sees every contact. */
export async function contactScope(db: DB, me: ScopedMember): Promise<SQL | undefined> {
  // The store review account: every invented contact of its demo company (each caller also asks for the company).
  const seeAll = isAdminRole(me.role) || isReviewEmail(me.email) || (await can(me, "seeAll"));
  if (contactScopeKind(me.role, seeAll) === "all") return undefined;
  const members = await db.query.member.findMany({ where: eq(member.companyId, me.companyId), columns: { id: true, managerId: true, name: true } });
  const ids = subtreeMemberIds(me.id, members);
  const under = new Set(ids);
  const names = [me.name, ...members.filter((m) => under.has(m.id)).map((m) => m.name)].map((n) => n.trim().toLowerCase()).filter(Boolean);
  const bySales = names.length ? inArray(sql`lower(btrim(${contact.attributes} ->> 'sales_person'))`, names) : undefined;
  return or(
    // Raw aliased columns: inside db.query.contact.findMany drizzle rewrites schema column references to the outer table's alias.
    sql`exists (select 1 from connect.conversation cv where cv.contact_id = ${contact.id} and cv.assigned_agent_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}))`,
    bySales
  );
}

/** The ids among `ids` this person may touch, in the same company. */
export async function contactIdsInScope(db: DB, me: ScopedMember, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const scope = await contactScope(db, me);
  const rows = await db
    .select({ id: contact.id })
    .from(contact)
    .where(and(eq(contact.companyId, me.companyId), inArray(contact.id, ids), scope));
  return rows.map((r) => r.id);
}
