// Who may OPEN a customer chat: the thread page, its files, and linking it into
// the staff chat. Not a "use server" module: these take the member as an argument.
//
//   1. whoever sees it in Service (lib/inbox-guard.ts, the rule writes use);
//   2. someone it was shared with in Internal (a message carrying the chat's
//      card, in a channel or DM they are a member of);
//   3. the customer's Sales person, if they have the Contacts page, which lists
//      their own customers and links to the chat (lib/contact-scope.ts);
//   4. whoever sent something there in the last days that failed: the bell tells
//      them and links to the chat (lib/notifications.ts failedSend, syncFailed).

import { and, eq, inArray, or, sql, type InferSelectModel, type SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import { contact, conversation, conversationMember, member } from "@/db/schema";
import { ensureConversationMemberTable } from "@/db/ensure-conversation-member";
import { ensureInternalTables } from "@/db/ensure-internal";
import { conversationCompanyWhere, conversationVisibilityWhere, getVisibility } from "@/lib/access";
import { myModules } from "@/lib/full-access";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { SYNC_FAILED_DAYS } from "@/lib/sla";
import { can } from "@/lib/permissions";
import { AccessUnreadError } from "@/lib/saved-access";

type Reader = Pick<InferSelectModel<typeof member>, "id" | "role" | "companyId" | "departmentId" | "name">;

/** The customer's Sales person field is this person's name. */
const soldBy = (me: Reader): SQL | undefined =>
  me.name.trim()
    ? sql`exists (select 1 from connect.contact sp where sp.id = ${conversation.contactId} and lower(btrim(sp.attributes ->> 'sales_person')) = ${me.name.trim().toLowerCase()})`
    : undefined;

export async function mayReadChat(db: DB, me: Reader, conversationId: string): Promise<boolean> {
  const inService = await authorizeInboxWrite(db, me, conversationId, "read");
  if (inService.ok) return true;
  if (inService.unread) throw new AccessUnreadError(inService.error);
  const [own] = await db
    .select({ id: conversation.id })
    .from(conversation)
    .innerJoin(contact, eq(contact.id, conversation.contactId))
    .where(and(eq(conversation.id, conversationId), eq(contact.companyId, me.companyId)))
    .limit(1);
  if (!own) return false;
  const modules = await myModules();
  if (modules.includes("internal")) {
    await ensureInternalTables(db);
    const shared = (await db.execute(sql`
      select 1 from connect.internal_message m
      join connect.internal_channel_member x on x.channel_id = m.channel_id and x.member_id = ${me.id} and x.state = 'member'
      where m.conversation_id = ${conversationId} limit 1
    `)) as unknown as unknown[];
    if (shared.length) return true;
  }
  const mine = modules.includes("contacts") ? soldBy(me) : undefined;
  if (mine) {
    const [sold] = await db.select({ id: conversation.id }).from(conversation).where(and(eq(conversation.id, conversationId), mine)).limit(1);
    if (sold) return true;
  }
  return toldItFailed(db, me, conversationId);
}

/** The bell told this person that what they sent here failed: a message, or a flow whose answer did not reach the ERP. */
async function toldItFailed(db: DB, me: Reader, conversationId: string): Promise<boolean> {
  const from = sql`now() - make_interval(days => ${SYNC_FAILED_DAYS})`;
  const found = (await db.execute(sql`
    select 1 where exists (
      select 1 from connect.message m
      where m.conversation_id = ${conversationId} and m.sent_by_member_id = ${me.id}
        and m.direction = 'OUT' and m.status = 'FAILED' and coalesce(m.failed_at, m.created_at) > ${from})
    or exists (
      select 1 from connect.conversation cv join connect.automation_run r on r.contact_id = cv.contact_id
      where cv.id = ${conversationId} and r.updated_at > ${from}
        and r.context->>'conversationId' = cv.id and r.context->>'sentByMemberId' = ${me.id}
        and jsonb_path_exists(coalesce(r.log, '[]'::jsonb), '$[*] ? (@.type == "call_rest_api" && @.ok == false)'))
  `)) as unknown as unknown[];
  return found.length > 0;
}

/**
 * The same rule as a query, for a search or list over chats: 1 and 3 above, in the
 * signed-in company. A chat that reached the person only as a shared card is
 * not searchable.
 */
export async function readableChatIds(db: DB, me: Reader) {
  const [seeAll, members, modules] = await Promise.all([
    can(me, "seeAll"),
    db.query.member.findMany({ where: eq(member.companyId, me.companyId), columns: { id: true, managerId: true } }),
    myModules(),
  ]);
  const visible = conversationVisibilityWhere(getVisibility(me, members, seeAll));
  let who: SQL | undefined;
  if (visible) {
    await ensureConversationMemberTable(db).catch(() => {});
    who = or(
      visible,
      sql`exists (select 1 from ${conversationMember} where ${conversationMember.conversationId} = ${conversation.id} and ${conversationMember.memberId} = ${me.id})`,
      modules.includes("contacts") ? soldBy(me) : undefined
    );
  }
  // Wrapped: a bare query builder returned from an async function would run here.
  return sql`${db.select({ id: conversation.id }).from(conversation).where(and(conversationCompanyWhere(db, me.companyId), who))}`;
}

/** Which of these chats the person may open, by the query above. */
export async function readableAmong(db: DB, me: Reader, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db.select({ id: conversation.id }).from(conversation).where(and(inArray(conversation.id, ids), sql`${conversation.id} in ${await readableChatIds(db, me)}`));
  return new Set(rows.map((r) => r.id));
}
