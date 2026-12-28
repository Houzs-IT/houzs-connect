import { sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";

/*
  Who a customer chat belongs to, for the bell, the browser alerts and the
  number on Inbox. The rule is written here once.

  A chat somebody has is theirs alone. A chat nobody has belongs to the members
  of its department who may open it; with no department it belongs to the desk,
  the approvers who see every chat. Drivers open only chats given to them.

  The queries alias connect.conversation as cv and its connect.contact as ct.
*/

export type ChatViewer = {
  id: string;
  companyId: string;
  role: string;
  departmentId: string | null;
  /** "See every chat" (or an admin role): may open any chat of the company. */
  seeAll: boolean;
  /** Has the Inbox module. */
  inbox: boolean;
};

/** Still a working member. A switched-off person is told nothing about other people's chats. */
export function stillActive(memberId: string): SQL {
  return sql`exists (select 1 from connect.member self where self.id = ${memberId} and self.active and self.status <> 'disabled')`;
}

/** May open chats that are not given to them, so may be told about one, or be given one nobody has. */
export function mayOpenOthers(me: Pick<ChatViewer, "inbox" | "seeAll" | "role">): boolean {
  return me.inbox && (me.seeAll || me.role !== "DRIVER");
}

/** A chat nobody has that is for this person. `approver` puts them on the desk for chats with no department. */
export function nobodysChatForMe(me: ChatViewer, approver: boolean): SQL {
  const whose: SQL[] = [];
  if (me.departmentId) whose.push(sql`cv.assigned_department_id = ${me.departmentId}`);
  if (approver && me.seeAll) whose.push(sql`cv.assigned_department_id is null`);
  if (!whose.length || !mayOpenOthers(me)) return sql`false`;
  return sql`(cv.assigned_agent_id is null and ct.company_id = ${me.companyId} and (${sql.join(whose, sql` or `)}) and ${stillActive(me.id)})`;
}

/** Given to me, or nobody's and for me. */
export function myChat(me: ChatViewer, approver: boolean): SQL {
  return sql`(cv.assigned_agent_id = ${me.id} or ${nobodysChatForMe(me, approver)})`;
}

/** The number on Inbox: unread open chats that are mine. Team totals are the dashboard's. */
export async function myUnreadChats(db: DB, me: ChatViewer, approver: boolean): Promise<number> {
  const rows = (await db.execute(sql`
    select count(*)::int as n from connect.conversation cv
    join connect.contact ct on ct.id = cv.contact_id and ct.company_id = ${me.companyId}
    where cv.unread_count > 0 and cv.status <> 'CLOSED' and ${myChat(me, approver)} and ${bypassReadCache()}
  `)) as unknown as { n: number }[];
  return rows[0]?.n ?? 0;
}
