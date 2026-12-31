"use server";

import { isReviewChannel, reviewMaySee } from "@/lib/store-review";
import { revalidatePath } from "next/cache";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { getCurrentMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import type { InboxWrite } from "@/lib/inbox-guard";
import { getDb, type DB } from "@/db/client";
import { automationRun, contact, conversation, conversationMember, conversationTag, member, message } from "@/db/schema";
import { SLA_MINUTES } from "@/lib/sla";
import { notAutoReply, waitingSince } from "@/lib/waiting";
import { senderForChannel } from "@/lib/whatsapp/channels";
import { markRead } from "@/lib/whatsapp/cloud-api";
import { ensureConversationMemberTable } from "@/db/ensure-conversation-member";
import { getInboxScopes, scopeLabel, unifiedConversationWhere, type InboxScope } from "@/lib/inbox-group";
import type { ConversationListItem } from "@/components/inbox/ConversationList";
import { bypassReadCache } from "@/db/fresh";
import { photoSrcs } from "@/lib/member-photo";
import { attrs, displayName, mediaCaption } from "@/lib/format";
import { enrollContactInDrip } from "@/lib/drip";
import { logActivity } from "@/lib/activity";
import { clearChatReminder, remindAtFor, setChatReminder as setChatReminderCore } from "@/lib/chat-reminder";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { retireSession } from "@/lib/session-ends";
import { heldSessionEnd, SESSION_COOKIE, sessionCookieOptions, sessionLoginAs, signSession } from "@/lib/erp-auth";

/**
 * Open another company's conversation from the unified inbox without a full
 * page load: the same checks as /inbox/open/[id], then the session is re-signed
 * in that company and the server-action redirect re-renders the whole shell
 * (top bar, menu, counts) as that company.
 */
export async function openConversationInScope(conversationId: string, search: string): Promise<void> {
  const me = await getCurrentMember();
  if (!me) redirect("/login");
  const db = getDb();
  const convo = await db.query.conversation.findFirst({
    where: eq(conversation.id, conversationId),
    columns: { id: true },
    with: { contact: { columns: { companyId: true } } },
  });
  if (!convo) redirect("/inbox");

  const qs = search.startsWith("?") ? search : "";
  const target = `/inbox/${convo.id}${qs}`;
  if (convo.contact.companyId === me.companyId) redirect(target);

  const scope = (await getInboxScopes()).find((s) => s.companyId === convo.contact.companyId);
  const secret = getCloudflareContext().env.SESSION_SECRET;
  if (!scope || !secret) redirect("/inbox");

  const jar = await cookies();
  const held = jar.get(SESSION_COOKIE)?.value;
  const ends = await heldSessionEnd(held, secret);
  if (ends === null) redirect("/login");
  await retireSession(db, held, secret);
  jar.set(SESSION_COOKIE, await signSession(scope.memberId, secret, ends, sessionLoginAs(held)), sessionCookieOptions(ends));
  redirect(target);
}

/**
 * A signed-in member, and the conversation must be in THEIR company.
 *
 * Same guard as src/app/actions.ts: everything exported from a "use server"
 * module is a POST endpoint, reachable by anyone who can find the action id.
 * Without this, an unauthenticated caller could re-queue or unassign any
 * conversation by id, and an id from another tenant is not this member's to
 * touch either.
 */
async function authorizeConversation(conversationId: string, write: InboxWrite = "other") {
  if (!conversationId) return null;
  const me = await getCurrentMember();
  if (!me) return null;
  const db = getDb();
  // Company rule + the rail's visibility + the Roles switch the write needs
  // (lib/inbox-guard.ts) — not just the company, as before the 2026-11-28 audit.
  const r = await authorizeInboxWrite(db, me, conversationId, write);
  // Thrown, not null: null reads as "refused", and the composer puts back what was typed only on an error.
  if (!r.ok && r.unread) throw new Error(r.error);
  if (!r.ok) return null;
  // Service switched off on Settings → Access: no changes to chats either.
  if (!(await myModules()).includes("inbox")) return null;
  return { me, db, convo: r.convo };
}

/** How many conversations the rail loads per page — newest first. */
const PAGE_SIZE = 200;

/** Cap on how many matches a search returns in one go. */
const SEARCH_LIMIT = 50;

/**
 * The contact attributes the rail shows, out of the dozens a contact can carry.
 * Attributes saved as JSON text come back whole, for attrs() to parse.
 */
const railAttributes = (a: SQLWrapper) =>
  sql<unknown>`case when jsonb_typeof(${a}) = 'object' then jsonb_strip_nulls(jsonb_build_object('ref_1', ${a} -> 'ref_1', 'delivery_date_1', ${a} -> 'delivery_date_1', 'starred', ${a} -> 'starred')) else ${a} end`;

/**
 * The one relational shape the rail renders, so the paged list, "Load more" and
 * search all return identical rows. Loaded by id: which conversations, and in
 * what order, is convoPage's job.
 *
 * Only what toListItems uses: 200 rows are read on every rail refresh, and whole
 * contacts and messages made this the largest Supabase read in Connect.
 */
function convoRows(db: DB, ids: string[]) {
  return db.query.conversation.findMany({
    where: and(inArray(conversation.id, ids), bypassReadCache()),
    columns: {
      id: true,
      status: true,
      contactId: true,
      assignedAgentId: true,
      assignedDepartmentId: true,
      lastMessageAt: true,
      unreadCount: true,
    },
    with: {
      contact: { columns: { name: true, phone: true }, extras: (c) => ({ attributes: railAttributes(c.attributes).as("rail_attributes") }) },
      // Which number (and so which company) the customer wrote to — the rail's
      // origin chip, and how a row of another company is told apart.
      channel: { columns: { companyId: true, phone: true } },
      assignedAgent: { columns: { name: true } },
      assignedDepartment: { columns: { name: true } },
      tagLinks: { columns: {}, with: { tag: { columns: { id: true, name: true, color: true } } } },
      memberLinks: { columns: { memberId: true } },
      messages: {
        columns: { type: true, body: true, createdAt: true },
        extras: (m) => ({ fileName: sql<string | null>`${m.interactivePayload} ->> 'fileName'`.as("file_name") }),
        orderBy: (m, { desc }) => desc(m.createdAt),
        limit: 1,
      },
    },
    // Not read off the message above: an automatic welcome is the newest message
    // of a chat whose customer is still waiting.
    extras: { waitingSince: waitingSince(conversation.id).as("waiting_since") },
  });
}

/**
 * One page of conversations, newest first, in two reads: first only the ids of
 * the page, then convoRows for those ids.
 *
 * As a single query Postgres built the contact, tags, watchers and latest
 * message of EVERY conversation in scope and only then sorted and cut to the
 * page (about 7,800 conversations for a 200-row page, on every rail refresh).
 * `where` carries the scope (company + visibility + freshness) and, for search,
 * the match predicate. One id over `limit` is read to answer "is there more"
 * without a COUNT.
 */
async function convoPage(
  db: DB,
  where: SQL | undefined,
  opts: { limit: number; offset?: number }
): Promise<{ page: ConvoRow[]; hasMore: boolean }> {
  const found = await db.query.conversation.findMany({
    where,
    columns: { id: true },
    orderBy: [desc(conversation.lastMessageAt), desc(conversation.createdAt)],
    limit: opts.limit + 1,
    offset: opts.offset,
  });
  const hasMore = found.length > opts.limit;
  const ids = found.slice(0, opts.limit).map((c) => c.id);
  if (!ids.length) return { page: [], hasMore: false };
  // The first read decides the order; the second returns rows in any order.
  const byId = new Map((await convoRows(db, ids)).map((c) => [c.id, c]));
  return { page: ids.flatMap((id) => byId.get(id) ?? []), hasMore };
}
type ConvoRow = Awaited<ReturnType<typeof convoRows>>[number];

/** Where the rail's rows come from, for labelling them. */
interface RailContext {
  /** companyId → short label, only when the rail spans several companies. */
  labels: Map<string, string> | null;
  /** The store review account is named no assignee but its own people (lib/store-review.ts). */
  mayName: (memberId: string | null) => boolean;
}

/**
 * Turn conversation rows into the rail's list items. Factored out of
 * fetchConversations so search returns the exact same shape — one mapper, no
 * drift between the paged list and a search result.
 */
async function toListItems(db: DB, page: ConvoRow[], ctx: RailContext): Promise<ConversationListItem[]> {
  // Customers a flow is currently waiting on — the "Bot handling" filter. One
  // read for the whole page (automation_run is indexed by contact_id, mig 0008).
  const contactIds = [...new Set(page.map((c) => c.contactId))];
  const botRows = contactIds.length
    ? await db
        .selectDistinct({ contactId: automationRun.contactId })
        .from(automationRun)
        .where(and(inArray(automationRun.contactId, contactIds), eq(automationRun.status, "waiting")))
    : [];
  const botActive = new Set(botRows.map((r) => r.contactId));

  // One lookup for every assignee on the page (lib/member-photo.ts).
  const agentPhotos = await photoSrcs(page.map((c) => c.assignedAgentId));

  return page.map((c) => {
    const latest = c.messages[0];
    const a = attrs(c.contact.attributes);
    return {
      id: c.id,
      name: displayName(c.contact.name, c.contact.phone),
      phone: c.contact.phone,
      status: c.status,
      unread: c.unreadCount,
      // A picture / file shows as "Photo" or its file name (plus any caption),
      // not as the "[attachment]" placeholder its body carries.
      lastMessage: latest && (latest.type === "IMAGE" || latest.type === "DOCUMENT") ? mediaCaption(latest.body) : (latest?.body ?? ""),
      lastMedia:
        latest && (latest.type === "IMAGE" || latest.type === "DOCUMENT")
          ? {
              kind: latest.type as "IMAGE" | "DOCUMENT",
              fileName: latest.fileName,
            }
          : null,
      lastAt: (latest?.createdAt ?? c.lastMessageAt)?.toISOString() ?? null,
      // The moment anyone replies, the row stops counting (lib/waiting.ts).
      waitingSince: c.waitingSince ? new Date(c.waitingSince).toISOString() : null,
      agent: ctx.mayName(c.assignedAgentId) ? (c.assignedAgent?.name ?? null) : null,
      agentId: c.assignedAgentId,
      agentPhoto: (ctx.mayName(c.assignedAgentId) && c.assignedAgentId && agentPhotos.get(c.assignedAgentId)) || null,
      departmentId: c.assignedDepartmentId,
      department: c.assignedDepartment?.name ?? null,
      tags: c.tagLinks.map((t) => ({ id: t.tag.id, name: t.tag.name, color: t.tag.color })),
      watcherIds: c.memberLinks.map((l) => l.memberId),
      // The ERP order event writes these onto the contact (api/webhooks/erp).
      orderRef: a.ref_1 || null,
      deliveryDate: a.delivery_date_1 || null,
      starred: a.starred === "1",
      lastType: latest?.type ?? null,
      botActive: botActive.has(c.contactId),
      companyLabel: ctx.labels?.get(c.channel.companyId) ?? null,
      companyId: c.channel.companyId,
      channelPhone: c.channel.phone,
    };
  });
}

/**
 * The member's conversation scope: every company in their inbox group they hold
 * a row in (lib/inbox-group.ts), each with that row's role visibility. A company
 * in no group is just its own company — the scope this used to be.
 */
async function conversationScope(db: DB): Promise<{ where: SQL | undefined; ctx: RailContext }> {
  const scopes: InboxScope[] = await getInboxScopes();
  // The Service module switched off: no chats, from the list, Overdue, search or the top bar.
  const service = (await myModules()).includes("inbox");
  const me = await getCurrentMember();
  return {
    where: service ? await unifiedConversationWhere(db, scopes) : sql`false`,
    ctx: {
      labels: scopes.length > 1 ? new Map(scopes.map((s) => [s.companyId, scopeLabel(s)])) : null,
      mayName: (memberId: string | null) => !!me && reviewMaySee(me, memberId),
    },
  };
}

/**
 * An offset this deep is already tens of thousands of conversations back; the
 * value arrives from the browser, so cap it rather than let a hand-made call
 * ask Postgres to walk an unbounded scan.
 */
const MAX_OFFSET = 20_000;

/**
 * One page of the conversation rail. The inbox layout awaits this for the first
 * page and the rail calls it again for each "Load more" — one query, one shape,
 * so the appended rows cannot drift from the rendered ones.
 *
 * Paging is by offset, not by a keyset cursor on lastMessageAt: that column is
 * nullable, and in a DESC order Postgres puts those NULLs first, which no
 * "older than X" cursor can express. The rail dedupes by id, so the one row
 * that can shift while paging is absorbed rather than shown twice.
 */
export async function fetchConversations(
  offset = 0
): Promise<{ items: ConversationListItem[]; hasMore: boolean }> {
  const me = await getCurrentMember();
  if (!me) return { items: [], hasMore: false };
  const db = getDb();

  const off = Math.min(Math.max(0, Math.floor(Number(offset) || 0)), MAX_OFFSET);

  // The watcher links are read by convoRows; on a deploy that lands before the
  // migration the table may not exist yet (see ensure-conversation-member.ts).
  await ensureConversationMemberTable(db).catch(() => {});

  // Fresh (db/fresh.ts): the rail refreshes every few seconds, so a cached page
  // would sit a minute behind.
  const scope = await conversationScope(db);
  const { page, hasMore } = await convoPage(db, and(scope.where, bypassReadCache()), { limit: PAGE_SIZE, offset: off });
  return { items: await toListItems(db, page, scope.ctx), hasMore };
}

/** What narrows the Overdue tab: the menu's view / status / tag and the funnel's filters. */
export interface OverdueFilters {
  view: string | null;
  status: string | null;
  tag: string | null;
  starred: boolean;
  unread: boolean;
  bot: boolean;
  tagIds: string[];
  agentId: string;
  deptId: string;
  msgType: string;
}

/** The most the Overdue tab draws at once; the longest waits come first. */
const OVERDUE_LIMIT = 1000;

/**
 * The Overdue tab, longest wait first, over EVERY conversation the person may
 * see. The rail holds only the chats with the newest messages, and the longest
 * waits are the ones with old messages, so both the order and the count are the
 * database's. Same scope as the rail (conversationScope); overdue is the same
 * rule as SlaTimer.isOverdue.
 */
export async function fetchOverdueChats(
  filters: OverdueFilters,
  limit: number
): Promise<{ items: ConversationListItem[]; total: number }> {
  const me = await getCurrentMember();
  if (!me) return { items: [], total: 0 };
  const db = getDb();
  await ensureConversationMemberTable(db).catch(() => {});
  const scope = await conversationScope(db);
  const myIds = (await getInboxScopes()).map((s) => s.memberId);

  const latest = db
    .select({ direction: message.direction, type: message.type, createdAt: message.createdAt })
    .from(message)
    .where(and(eq(message.conversationId, conversation.id), notAutoReply(message.interactivePayload)))
    .orderBy(desc(message.createdAt))
    .limit(1)
    .as("latest");

  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const status = text(filters.status);
  const tagged = (tagIds: string[]) =>
    sql`exists (select 1 from ${conversationTag} where ${conversationTag.conversationId} = ${conversation.id} and ${inArray(conversationTag.tagId, tagIds)})`;
  const tagIds = Array.isArray(filters.tagIds) ? filters.tagIds.filter((t) => typeof t === "string") : [];

  const where = and(
    scope.where,
    eq(latest.direction, "IN"),
    lte(latest.createdAt, new Date(Date.now() - SLA_MINUTES * 60_000)),
    status ? sql`${conversation.status}::text = ${status}` : sql`${conversation.status} <> 'CLOSED'`,
    filters.view === "mine" ? inArray(conversation.assignedAgentId, myIds) : undefined,
    filters.view === "unassigned" ? isNull(conversation.assignedAgentId) : undefined,
    filters.view === "watching"
      ? sql`exists (select 1 from ${conversationMember} where ${conversationMember.conversationId} = ${conversation.id} and ${inArray(conversationMember.memberId, myIds)})`
      : undefined,
    text(filters.tag) ? tagged([text(filters.tag)]) : undefined,
    tagIds.length ? tagged(tagIds) : undefined,
    filters.starred
      ? sql`exists (select 1 from ${contact} where ${contact.id} = ${conversation.contactId} and ${contact.attributes} ->> 'starred' = '1')`
      : undefined,
    filters.unread ? gt(conversation.unreadCount, 0) : undefined,
    filters.bot
      ? sql`exists (select 1 from ${automationRun} where ${automationRun.contactId} = ${conversation.contactId} and ${automationRun.status} = 'waiting')`
      : undefined,
    text(filters.agentId) ? eq(conversation.assignedAgentId, filters.agentId) : undefined,
    text(filters.deptId) ? eq(conversation.assignedDepartmentId, filters.deptId) : undefined,
    text(filters.msgType) ? sql`${latest.type}::text = ${filters.msgType}` : undefined,
    bypassReadCache()
  );

  const found = await db
    .select({ id: conversation.id, total: sql<number>`(count(*) over())::int` })
    .from(conversation)
    .innerJoinLateral(latest, sql`true`)
    .where(where)
    .orderBy(asc(latest.createdAt), asc(conversation.id))
    .limit(Math.min(Math.max(1, Math.floor(Number(limit) || 0)), OVERDUE_LIMIT));
  if (!found.length) return { items: [], total: 0 };

  const ids = found.map((c) => c.id);
  const byId = new Map((await convoRows(db, ids)).map((c) => [c.id, c]));
  const page = ids.flatMap((id) => byId.get(id) ?? []);
  return { items: await toListItems(db, page, scope.ctx), total: found[0].total };
}

/**
 * Search the WHOLE conversation book — not just the loaded rail — by customer
 * name, phone, order (SO) number, or message text. Returns the same row shape as
 * the rail, so a search for an order number finds an older or even closed
 * conversation that was never paged in (the exact gap the rail's client-side
 * filter had). Case-insensitive substring, scoped to the member's company and
 * visibility, newest first, capped at SEARCH_LIMIT (the caller is told when the
 * cap was hit so it can say "refine your search" instead of implying these are
 * all of them).
 */
export async function searchConversations(
  term: string
): Promise<{ items: ConversationListItem[]; truncated: boolean }> {
  const me = await getCurrentMember();
  if (!me) return { items: [], truncated: false };
  // Strip the LIKE wildcards so a stray % / _ in the term is a literal, not a
  // match-everything.
  const cleaned = (term ?? "").replace(/[%_\\]/g, "").trim();
  if (!cleaned) return { items: [], truncated: false };
  const db = getDb();
  await ensureConversationMemberTable(db).catch(() => {});

  const like = `%${cleaned}%`;
  const digits = cleaned.replace(/\D/g, "");
  // Match the contact (name / any order reference / phone) OR any message body.
  // "Order reference" is every attribute whose key starts with `ref` — the SO
  // number (ref_1, ref_2, …) AND the separate "Ref No." (ref_no_1, ref_no_2, …)
  // shown on the order panel, so a search by either finds the thread. EXISTS so
  // one conversation is one row however many messages hit.
  const match = or(
    sql`exists (select 1 from connect.contact c where c.id = ${conversation.contactId} and (
      c.name ilike ${like}
      or exists (select 1 from jsonb_each_text(c.attributes) kv where kv.key like 'ref%' and kv.value ilike ${like})
      ${digits ? sql`or c.phone like ${`%${digits}%`}` : sql``}
    ))`,
    sql`exists (select 1 from connect.message m where m.conversation_id = ${conversation.id} and m.body ilike ${like})`
  );

  const scope = await conversationScope(db);
  const { page, hasMore: truncated } = await convoPage(db, and(scope.where, match, bypassReadCache()), { limit: SEARCH_LIMIT });
  return { items: await toListItems(db, page, scope.ctx), truncated };
}

/**
 * Put a conversation back in the unread state.
 *
 * The count is set to 1 rather than restored to what it was: the original
 * number is gone by the time an agent asks for this, and the only thing the
 * action promises is that the row comes back under the Unread tab.
 */
export async function markConversationUnread(formData: FormData): Promise<boolean> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const auth = await authorizeConversation(conversationId);
  if (!auth) return false;

  await auth.db
    .update(conversation)
    .set({ unreadCount: 1 })
    .where(eq(conversation.id, conversationId));
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
  return true;
}

/**
 * Clear the unread badge when a conversation is opened — standard inbox
 * behaviour. Before this, unread only cleared on a reply, so a thread whose
 * 24-hour window has closed (you cannot reply, only send a template) stayed
 * marked unread forever after you read it. Only writes when there is something
 * to clear, so re-opening an already-read thread is a no-op and never churns
 * the rail.
 */
export async function markConversationRead(conversationId: string): Promise<void> {
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;
  const [changed] = await auth.db
    .update(conversation)
    .set({ unreadCount: 0 })
    .where(and(eq(conversation.id, conversationId), gt(conversation.unreadCount, 0)))
    .returning({ id: conversation.id });
  // Only when a thread was genuinely unread: re-opening an already-read thread
  // (every poll re-renders it) stays a no-op, so the read receipt fires once per
  // batch of unread messages, not on every render.
  if (changed) {
    revalidatePath("/inbox");
    await markLatestInboundRead(auth.db, conversationId, auth.convo.channelId);
  }
}

/**
 * Blue ticks: tell Meta we read the customer's latest message. WhatsApp shows
 * the blue double tick only when the app marks a message read, and marking one
 * id marks every earlier inbound in that conversation too, so the newest inbound
 * wamid covers the whole thread. Sent from the conversation's own number; skips
 * silently when there is no inbound wamid (DEMO / pre-receipt messages) or the
 * channel has no number assigned. markRead() is LIVE-only and best-effort.
 */
async function markLatestInboundRead(db: DB, conversationId: string, channelId: string): Promise<void> {
  const latest = await db.query.message.findFirst({
    where: and(
      eq(message.conversationId, conversationId),
      eq(message.direction, "IN"),
      isNotNull(message.waMessageId)
    ),
    orderBy: desc(message.createdAt),
    columns: { waMessageId: true },
  });
  if (!latest?.waMessageId) return;
  if (await isReviewChannel(db, channelId)) return; // never to Meta (lib/store-review.ts)
  const from = await senderForChannel(db, channelId);
  if (from) await markRead(latest.waMessageId, from);
}

/** Hand a conversation back to the shared queue. */
export async function pushConversationToQueue(formData: FormData): Promise<boolean> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const auth = await authorizeConversation(conversationId);
  if (!auth) return false;

  await auth.db
    .update(conversation)
    .set({ status: "QUEUE" })
    .where(eq(conversation.id, conversationId));
  await logActivity(auth.db, {
    companyId: auth.convo.contact.companyId,
    actorMemberId: auth.me.id,
    entityType: "conversation",
    entityId: conversationId,
    action: "queued",
  });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
  return true;
}

/** Enrol this conversation's contact into a drip campaign (the inbox menu). */
export async function enrollConversationInDrip(formData: FormData): Promise<boolean> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const dripId = String(formData.get("dripId") ?? "");
  const auth = await authorizeConversation(conversationId);
  if (!auth || !dripId) return false;
  const result = await enrollContactInDrip(auth.db, dripId, auth.convo.contactId);
  revalidatePath(`/inbox/${conversationId}`);
  return result === "enrolled";
}

/**
 * Record whether this customer still wants marketing messages.
 *
 * The contact panel rendered this as a switch that showed the current value and
 * swallowed every click. The flag is not decoration: createAndSendCampaign
 * filters the audience on it, so when a customer told an agent "stop sending me
 * promotions" there was nothing in the UI that could write that down, and the
 * next broadcast went to them anyway. The automation engine's opt_in / opt_out
 * nodes already set the same column — this is the manual path to it.
 */
export async function setContactMarketingOptIn(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const optIn = String(formData.get("optIn") ?? "") === "1";
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  await auth.db
    .update(contact)
    .set({ marketingOptIn: optIn })
    .where(eq(contact.id, auth.convo.contactId));
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * Pull a colleague into this conversation as a watcher.
 *
 * Deliberately NOT assignment: assignedAgentId stays exactly as it was, because
 * "the manager is watching this escalation" and "the manager now owns the reply"
 * are different statements and the panel used to be able to make only the second
 * one. Adding the same person twice is a no-op — two agents on a slow panel both
 * pressing Add is ordinary, not an error — which is what the non-partial unique
 * index (conversation_id, member_id) is the ON CONFLICT target for.
 */
export async function addChatMember(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const memberId = String(formData.get("memberId") ?? "");
  if (!memberId) return;
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  // The member id comes from the browser. Being allowed to touch THIS
  // conversation is not permission to attach an arbitrary id: without this,
  // a member of another tenant could be written into this company's thread
  // (and would then be named in its panel and its header).
  const target = await auth.db.query.member.findFirst({
    where: eq(member.id, memberId),
    columns: { id: true, companyId: true, name: true },
  });
  if (!target || target.companyId !== auth.me.companyId) return;

  await ensureConversationMemberTable(auth.db);
  await auth.db
    .insert(conversationMember)
    .values({ conversationId, memberId, addedByMemberId: auth.me.id })
    .onConflictDoNothing({
      target: [conversationMember.conversationId, conversationMember.memberId],
    });
  await logActivity(auth.db, {
    companyId: auth.convo.contact.companyId,
    actorMemberId: auth.me.id,
    entityType: "conversation",
    entityId: conversationId,
    action: "watcher_added",
    detail: { to: target.name },
  });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * Take a watcher back off the conversation.
 *
 * No company check on `memberId` beyond the conversation guard: the delete is
 * keyed by (this conversation, that member), so the worst a forged id can do is
 * match no row. The row could only have been created through addChatMember,
 * which does check.
 */
export async function removeChatMember(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const memberId = String(formData.get("memberId") ?? "");
  if (!memberId) return;
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  await ensureConversationMemberTable(auth.db);
  await auth.db
    .delete(conversationMember)
    .where(
      and(
        eq(conversationMember.conversationId, conversationId),
        eq(conversationMember.memberId, memberId)
      )
    );
  const removed = await auth.db.query.member.findFirst({ where: eq(member.id, memberId), columns: { name: true } });
  await logActivity(auth.db, {
    companyId: auth.convo.contact.companyId,
    actorMemberId: auth.me.id,
    entityType: "conversation",
    entityId: conversationId,
    action: "watcher_removed",
    detail: { to: removed?.name ?? null },
  });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * Drop the agent assignment, leaving the department alone — "unassign" here
 * means "nobody owns this right now", not "take it out of the department".
 */
export async function unassignConversation(formData: FormData): Promise<boolean> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const auth = await authorizeConversation(conversationId, "assign");
  if (!auth) return false;

  await auth.db
    .update(conversation)
    .set({ assignedAgentId: null })
    .where(eq(conversation.id, conversationId));
  await logActivity(auth.db, {
    companyId: auth.convo.contact.companyId,
    actorMemberId: auth.me.id,
    entityType: "conversation",
    entityId: conversationId,
    action: "unassigned",
  });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
  return true;
}

/**
 * Pause or resume the customer's automation run from the Service panel.
 *
 * Paused is a status the engine already ignores: resumeRun only advances a
 * `waiting` run, so a customer's reply to a paused flow goes to the agent
 * instead of the bot. The dedupe in dispatch.ts counts `paused` as active, so
 * the same flow does not simply start over on the next message. Resume puts
 * the run back to `waiting` on the step it stopped at.
 *
 * Only a run that is parked on a step (cursor set) can be paused — a `running`
 * run is mid-execution for a few milliseconds and has nothing to stop.
 */
export async function setAutomationRunPaused(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const runId = String(formData.get("runId") ?? "");
  const pause = String(formData.get("pause") ?? "") === "1";
  if (!runId) return;
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  // The run must belong to THIS conversation's customer.
  await auth.db
    .update(automationRun)
    .set({ status: pause ? "paused" : "waiting" })
    .where(
      and(
        eq(automationRun.id, runId),
        eq(automationRun.contactId, auth.convo.contactId),
        eq(automationRun.status, pause ? "waiting" : "paused"),
        isNotNull(automationRun.cursorNodeId)
      )
    );
  revalidatePath(`/inbox/${conversationId}`);
}

/** "Remind me" in the chat header: choice is 1h / tomorrow / 3d, a picked KL "YYYY-MM-DDTHH:MM", or "clear". The reminder is the signed-in member's own. */
export type ChatReminderState = { failed: boolean; saved: number };

export async function setChatReminder(_prev: ChatReminderState, formData: FormData): Promise<ChatReminderState> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const choice = String(formData.get("choice") ?? "");
  // Not checked is said beside the button, like any other failure to save.
  const auth = await authorizeConversation(conversationId, "read").catch(() => null);
  if (!auth) return { failed: true, saved: 0 };
  if (choice === "clear") {
    await clearChatReminder(auth.db, auth.me.id, conversationId);
  } else {
    const at = remindAtFor(choice, new Date());
    if (!at) return { failed: true, saved: 0 };
    await setChatReminderCore(auth.db, auth.me.id, conversationId, at);
  }
  revalidatePath(`/inbox/${conversationId}`);
  return { failed: false, saved: Date.now() };
}
