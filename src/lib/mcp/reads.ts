// What the AI Connector can read — a fixed catalogue of READ functions.
//
// Houzs Connect renders almost everything in server components and changes data
// through server actions; it has no general JSON read API to re-enter the way
// the ERPs' connectors do. So the connector does not call routes at all: each
// endpoint below is a SELECT-only function that runs as the real person and
// reuses the SAME permission-checked building blocks the app's own pages use:
//
//   - module access: lib/module-access.ts resolveModules + lib/full-access.ts
//     moduleChoices (Settings → Access), exactly what requireModule() checks;
//   - conversations: lib/inbox-group.ts inboxScopes + unifiedConversationWhere —
//     the inbox rail's own company + org-chart visibility predicate (and a
//     thread is only readable when it passes that predicate, which is stricter
//     than the thread page's company-only check);
//   - contacts: contacts/queries.ts contactsWhere + contactDetail (company scope);
//   - dashboard: dashboard/queries.ts; message log: logs/data.ts logRows.
//
// Nothing here imports a "use server" module (scripts/smoke-mcp.mjs checks the
// import list), so no server action is reachable from a connector token.

import type { ErpSyncState } from "@/lib/sync/erp-payments-core";
import { and, asc, count, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import {
  automation,
  automationVersion,
  campaign,
  channel,
  company,
  contact,
  conversation,
  department,
  dripCampaign,
  dripStep,
  member,
  message,
  note,
  payment,
  tag,
} from "@/db/schema";
import { attrs, displayName, mediaCaption } from "@/lib/format";
import { describeMessageMedia, mediaPayloadOf, payloadFileName, type R2Like } from "@/lib/chat-files";
import { mediaIdOf } from "@/lib/whatsapp/download";
import { mediaFileName } from "@/lib/whatsapp/media-limits";
import { inboxScopes, unifiedConversationWhere } from "@/lib/inbox-group";
import type { Module } from "@/lib/module-access";
import { can, type Capability } from "@/lib/permissions";
import type { CurrentMember } from "@/lib/current-member";
import { contactDetail, contactsWhere, type Segment } from "@/app/(app)/contacts/queries";
import { contactScope } from "@/lib/contact-scope";
import { agentsReport, conversationStatus, messagesByAgent, messageVolume, replyStats, teamLoad } from "@/app/(app)/dashboard/queries";
import { klDayKey, parsePeriod, periodWindow } from "@/app/(app)/dashboard/util";
import { failureReasons, logRows, todayStats } from "@/app/(app)/logs/data";
import { SLA_MINUTES } from "@/lib/sla";
import { isAutoReply, notAutoReply, waitingSince } from "@/lib/waiting";
import { ensureConversationMemberTable } from "@/db/ensure-conversation-member";
import { ensureDripTables } from "@/db/ensure-drip";
import { intParam, matchPattern, strParam } from "./core";
import { ReadError } from "./read-error";
import { INTERNAL_ENDPOINTS } from "./reads-internal";
import { SETTINGS_ENDPOINTS } from "./reads-settings";
import { DESCRIBE_MAX, typeFromName, type DocCandidate } from "./get-document";
import { searchResult, summariseInbox, summariseService, type InboxGroupRow, type SearchResult } from "./quick";
import {
  buildMoodScan,
  dayRange,
  maskPhone,
  MOOD_MAX_DAYS,
  MOOD_SCAN_CAP,
  MOOD_SCAN_REFUSAL,
  moodScanAllowed,
  myMidnight,
  myToday,
  shiftDay,
  summariseCampaigns,
  summariseDelivery,
  summariseReplySpeed,
  type MoodConversation,
  type WaitingRow,
} from "./round3";
import {
  buildChatReview,
  chatContentRefusal,
  customerLabel,
  periodRange,
  REVIEW_LIST,
  REVIEW_WALK_CAP,
  summariseAgentWorkload,
  summariseWaitingNow,
  walkConversations,
  type ReviewConversation,
} from "./round4";
import { tagCompanyId } from "@/lib/tag-scope";
import { audienceGap, unpackSpec } from "@/app/(app)/campaigns/spec";
import { audienceNow } from "./group-card";

/** The person a connector call runs as: their member row in the company they connected from. */
export type McpMember = CurrentMember;

/**
 * `memo` lives for ONE MCP request (server.ts makes it per POST): answers that
 * several reads of the same request need — the person's conversation scope —
 * are worked out once. Never shared between requests or people.
 */
export type ReadCtx = {
  db: DB;
  me: McpMember;
  modules: Module[];
  memo?: Map<string, Promise<unknown>>;
  /** Our R2 copy of chat media (the Worker's FILES binding), for a file list's type and size; null outside a Worker. */
  bucket?: R2Like | null;
};
type Query = Record<string, unknown>;

export { ReadError };

/**
 * A read's gate: a Connect module (Settings → Access), or "account" for the
 * person's own pages every signed-in member opens (My profile, Notifications,
 * AI actions), which have no module of their own.
 */
export type EndpointModule = Module | "account";

export type Endpoint = {
  path: string;
  module: EndpointModule;
  /** A Roles-page capability the data also needs, as on the web (review of #277: Payments = "payments", like its CSV). */
  cap?: Capability;
  description: string;
  params?: Record<string, string>;
  run: (ctx: ReadCtx, p: Record<string, string>, q: Query) => Promise<unknown>;
};

const clip = (s: string | null | undefined, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};
const like = (q: string) => `%${q.replace(/[%_\\]/g, "")}%`;

async function memberNames(db: DB, companyId: string): Promise<Map<string, string>> {
  const r = await db.select({ id: member.id, name: member.name }).from(member).where(eq(member.companyId, companyId));
  return new Map(r.map((m) => [m.id, m.name]));
}

const STATUSES = ["OPEN", "QUEUE", "PENDING", "CLOSED"];

async function computeScopeWhere(ctx: ReadCtx): Promise<SQL | undefined> {
  await ensureConversationMemberTable(ctx.db).catch(() => {});
  const scopes = await inboxScopes(ctx.db, ctx.me);
  return unifiedConversationWhere(ctx.db, scopes);
}

/** The inbox rail's visibility predicate for this person — once per request (search + a list + a thread share it). */
function conversationScopeWhere(ctx: ReadCtx): Promise<SQL | undefined> {
  if (!ctx.memo) return computeScopeWhere(ctx);
  let p = ctx.memo.get("scope") as Promise<SQL | undefined> | undefined;
  if (!p) {
    p = computeScopeWhere(ctx);
    p.catch(() => ctx.memo?.delete("scope")); // never keep a failure
    ctx.memo.set("scope", p);
  }
  return p;
}

/**
 * The scope for anything that returns customers' chat words (message text, the
 * last message, files, search by message text). Security review 11: the rail
 * scope above follows the role matrix, so "See every chat" or a deep reporting
 * line could hand raw chats of the whole company to someone who is not a
 * supervisor. For chat words the connector keeps the stricter supervisor rule:
 * supervisors (round3.moodScanAllowed) keep their inbox view; everyone else sees
 * only chats assigned to them or to their department (their team) - and never
 * more than the rail itself shows. Counts and dashboards stay on the rail scope.
 */
async function computeChatScope(ctx: ReadCtx): Promise<SQL | undefined> {
  const rail = await conversationScopeWhere(ctx);
  if (moodScanAllowed(ctx.me.role)) return rail;
  // The same person in a grouped company has another member row there.
  const scopes = await inboxScopes(ctx.db, ctx.me);
  const ids = [...new Set([ctx.me.id, ...scopes.map((s) => s.memberId)])];
  const depts = [...new Set([ctx.me.departmentId, ...scopes.map((s) => s.departmentId)].filter((d): d is string => !!d))];
  const team = depts.length
    ? or(inArray(conversation.assignedAgentId, ids), inArray(conversation.assignedDepartmentId, depts))
    : inArray(conversation.assignedAgentId, ids);
  return and(rail, team);
}

export function chatScopeWhere(ctx: ReadCtx): Promise<SQL | undefined> {
  if (!ctx.memo) return computeChatScope(ctx);
  let p = ctx.memo.get("chatScope") as Promise<SQL | undefined> | undefined;
  if (!p) {
    p = computeChatScope(ctx);
    p.catch(() => ctx.memo?.delete("chatScope"));
    ctx.memo.set("chatScope", p);
  }
  return p;
}

/**
 * The digits to look for in phone numbers, "" when the term is not written as
 * one. "Tan 1234" or an order number would match strangers by their phone.
 */
export const phoneDigits = (raw: string): string => {
  // Copied numbers bring invisible direction marks and other dashes with them.
  const term = raw.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\p{Pd}/gu, "-");
  const d = term.replace(/\D/g, "");
  if (d.length >= 3 && /^[\d\s+()./,;:-]+$/.test(term)) return d;
  // A whole number inside other words ("Tan 012-345 6789", wa.me/60123456789): from a 0, 60 or +, nine digits or more.
  const inside = term.match(/(?<![\dA-Za-z-])(?:\+|0|60)[\d\s().-]{7,}\d/)?.[0].replace(/\D/g, "") ?? "";
  return inside.length >= 9 && inside.length <= 15 ? inside : "";
};

/** The /conversations search: customer name, order refs, phone digits, or (unless customerOnly) message text. */
function conversationMatch(term: string, customerOnly = false): SQL | undefined {
  if (!term) return undefined;
  const digits = phoneDigits(term);
  return or(
    sql`exists (select 1 from connect.contact c where c.id = ${conversation.contactId} and (
      c.name ilike ${like(term)}
      or exists (select 1 from jsonb_each_text(c.attributes) kv where kv.key like 'ref%' and kv.value ilike ${like(term)})
      ${digits ? sql`or c.phone like ${`%${digits}%`}` : sql``}))`,
    customerOnly ? undefined : sql`exists (select 1 from connect.message m where m.conversation_id = ${conversation.id} and m.body ilike ${like(term)})`
  );
}

/** The ERP push state. Read through to_jsonb, so it is null rather than an error before that column exists. */
const erpSync = sql`(to_jsonb("payment")->'erp_sync')`;

/** Whether a payment reached the ERP, in words (the Payments page shows the same). */
function erpView(status: string, sync: ErpSyncState | null): { state: string; reason: string | null; salesOrder: string | null } {
  const ref = sync?.soNo || sync?.erpPaymentRef || null;
  if (sync?.status === "SYNCED") {
    const state =
      sync.erpStatus === "needs_manual"
        ? "NOT on the order yet: someone must finish it in the ERP"
        : sync.erpStatus === "keyed_by_hand"
          ? "keyed in the ERP by hand, as a colleague marked it"
          : "in the ERP";
    return { state, reason: sync.reason ?? null, salesOrder: ref };
  }
  if (status !== "VERIFIED") return { state: "not sent (only a confirmed payment is sent)", reason: null, salesOrder: null };
  if (sync?.status === "BLOCKED") return { state: "NOT in the ERP: refused, and it is not tried again by itself", reason: sync.reason ?? null, salesOrder: null };
  if (!sync) return { state: "NOT in the ERP: there is no sign it was ever sent. If it was confirmed just now, look again in a minute; otherwise enter it there", reason: null, salesOrder: null };
  return { state: "NOT in the ERP yet: still being sent", reason: sync.reason ?? null, salesOrder: null };
}

/** A campaign's figures without the send's own bookkeeping (who was done, who holds it now). */
const publicStats = (v: unknown) => {
  const { doneIds: _d, lease: _l, ...rest } = (v ?? {}) as Record<string, unknown>;
  void _d;
  void _l;
  return rest;
};

/** The campaign screens' own capability, for what they show beyond the list. */
async function campaignsOnly(me: McpMember): Promise<void> {
  if (!(await can(me, "campaigns"))) throw new ReadError(403, "Campaigns is not on for you.");
}

/** An ISO time query value as a Date, or null. */
function isoParam(v: unknown): Date | null {
  const s = strParam(v, 40);
  if (!s) return null;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : null;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The /messages window: from / to Malaysian days (to inclusive), else the last `days` (default 7). */
export function messageWindow(q: Record<string, unknown>, now = new Date()): { from: Date; to: Date } {
  const from = strParam(q.from, 10);
  const to = strParam(q.to, 10);
  if (DAY_RE.test(from) || DAY_RE.test(to)) {
    const start = new Date(`${DAY_RE.test(from) ? from : to}T00:00:00+08:00`);
    const end = new Date(new Date(`${DAY_RE.test(to) ? to : from}T00:00:00+08:00`).getTime() + 86_400_000);
    if (end <= start) throw new ReadError(400, "from must not be after to.");
    if (end.getTime() - start.getTime() > 92 * 86_400_000) throw new ReadError(400, "At most 92 days at a time: narrow from / to.");
    return { from: start, to: end };
  }
  const days = intParam(q.days, 7, 1, 90);
  const today = new Date(`${klDayKey(now)}T00:00:00+08:00`);
  return { from: new Date(today.getTime() - (days - 1) * 86_400_000), to: new Date(today.getTime() + 86_400_000) };
}

/** Start of today and of the 7-day window ending today, Malaysian calendar days. */
function klWindows(now = new Date()) {
  const today = new Date(`${klDayKey(now)}T00:00:00+08:00`);
  return { today, week: new Date(today.getTime() - 6 * 86_400_000) };
}

/** get_document (owner 2026-12-12): the message types that carry a file, at most this many listed per conversation. */
export const CHAT_FILE_TYPES = ["IMAGE", "DOCUMENT", "AUDIO", "VIDEO"] as const;
export const CHAT_FILES_MAX = 200;
/** A message whose file can still be served: an R2 copy or a Meta media id (the inbox media route's own sources). */
const chatFileWhere = sql`(${message.mediaUrl} like 'whatsapp-media:%' or ${message.interactivePayload} ->> 'r2Key' is not null or ${message.interactivePayload} ->> 'mediaId' is not null)`;

export const ENDPOINTS: Endpoint[] = [
  // ── Quick answers (also tools: inbox_overview, service_performance) ──
  {
    path: "/inbox/overview",
    module: "inbox",
    description:
      "QUICK ANSWER — the Service inbox right now, as this person sees it: not-closed conversations by status, how many wait for our reply (nobody has answered their last message), by channel and by person, the longest waits, and messages / new conversations / contacts added today and in the last 7 days.",
    run: inboxOverview,
  },
  {
    path: "/dashboard/service",
    module: "dashboard",
    description:
      "QUICK ANSWER — customer-service performance for a period: reply rate, average first reply and reply times (overall and by person), conversations by status, messages in / out against the period before. Same figures as the Dashboard.",
    params: { days: "7 | 30 | 90 (default 7)" },
    async run({ db, me }, _p, q) {
      const w = periodWindow(parsePeriod(strParam(q.days) || "7"));
      const [reply, status, volume, names] = await Promise.all([
        replyStats(me.companyId, w.since),
        conversationStatus(me.companyId, w),
        messageVolume(me.companyId, w),
        memberNames(db, me.companyId),
      ]);
      return summariseService({ days: w.days, label: w.rangeLabel }, reply, status, volume, names);
    },
  },
  // ── Round 3 quick answers (owner 2026-11-26). Listed BEFORE the :id
  // patterns so /contacts/summary is not read as a contact id. ──
  {
    path: "/dashboard/reply-speed",
    module: "dashboard",
    description:
      "QUICK ANSWER — how fast we reply: the Dashboard's own reply figures (avg first human reply, avg reply, reply rate) for today, yesterday and the last 7 days, per member, and the conversations waiting on us longer than the reply SLA (who, how long, assigned to).",
    async run({ db, me }) {
      const today = myToday();
      const t0 = myMidnight(today);
      const [rt, ry, rw, names, waiting] = await Promise.all([
        replyStats(me.companyId, t0),
        replyStats(me.companyId, myMidnight(shiftDay(today, -1)), t0),
        replyStats(me.companyId, myMidnight(shiftDay(today, -6))),
        memberNames(db, me.companyId),
        waitingOverSla(db, me.companyId),
      ]);
      return summariseReplySpeed({ today: rt, yesterday: ry, last7: rw }, names, waiting.rows, waiting.total);
    },
  },
  {
    path: "/logs/delivery",
    module: "logs",
    description: "QUICK ANSWER — message delivery: today's outbound messages by where they got to (sent / delivered / read / failed / waiting) and the failed ones of the last N days with Meta's reason.",
    params: { days: "failed messages of the last N days, 1-30 (default 7)" },
    async run({ me }, _p, q) {
      const days = intParam(q.days, 7, 1, 30);
      const CAP = 200;
      const [today, failed] = await Promise.all([
        todayStats(me.companyId),
        logRows(me.companyId, { q: "", status: "FAILED", direction: "OUT", type: "", days }, CAP),
      ]);
      const reasons = await failureReasons(failed.slice(0, 20));
      return summariseDelivery(
        today,
        failed.map((r) => ({ id: r.id, createdAt: r.createdAt, conversationId: r.conversationId, customer: displayName(r.name, r.phone), type: r.type, sendError: r.sendError })),
        reasons,
        days,
        CAP
      );
    },
  },
  {
    path: "/contacts/summary",
    module: "contacts",
    description: "QUICK ANSWER — customers (contacts) in numbers: total, with an open order, with a balance due, waiting, blocked, added today / last 7 days, and the most used tags.",
    async run({ db, me }) {
      const { today, week } = klWindows();
      const scope = await contactScope(db, me);
      const seg = (segment?: Segment) => db.$count(contact, contactsWhere(me.companyId, segment ? { segment, scope } : { scope }));
      const mine = and(eq(contact.companyId, me.companyId), scope);
      const [total, openOrder, balanceDue, waiting, blocked, added, tags] = await Promise.all([
        seg(),
        seg("open-order"),
        seg("balance-due"),
        seg("waiting"),
        seg("blocked"),
        db
          .select({
            today: sql<number>`count(*) filter (where ${contact.createdAt} >= ${today.toISOString()}::timestamptz)`.mapWith(Number),
            week: sql<number>`count(*)`.mapWith(Number),
          })
          .from(contact)
          .where(and(mine, sql`${contact.createdAt} >= ${week.toISOString()}::timestamptz`)),
        db
          .select({ name: tag.name, contacts: sql<number>`(select count(*) from connect.contact_tag ct join connect.contact ctc on ctc.id = ct.contact_id where ct.tag_id = ${tag.id} and ctc.company_id = ${me.companyId})`.mapWith(Number) })
          .from(tag)
          .where(eq(tag.companyId, await tagCompanyId(db, me.companyId))),
      ]);
      return {
        total,
        segments: { openOrder, balanceDue, waiting, blocked },
        addedToday: added[0]?.today ?? 0,
        added7d: added[0]?.week ?? 0,
        topTags: tags.sort((a, b) => b.contacts - a.contacts).slice(0, 10),
        note: "Segments are the Contacts page's own filters.",
      };
    },
  },
  {
    path: "/campaigns/summary",
    module: "campaigns",
    description: "QUICK ANSWER — broadcast campaigns: how many by status, total audience / sent / failed, and the latest 10 with their numbers.",
    async run({ db, me }) {
      const rows = await db
        .select({ id: campaign.id, name: campaign.name, template: campaign.templateName, status: campaign.status, scheduleAt: campaign.scheduleAt, stats: campaign.stats, createdAt: campaign.createdAt })
        .from(campaign)
        .where(eq(campaign.companyId, me.companyId))
        .orderBy(desc(campaign.createdAt))
        .limit(200);
      return summariseCampaigns(rows as unknown as Record<string, unknown>[]);
    },
  },
  {
    path: "/inbox/mood-scan",
    module: "inbox",
    description:
      "SUPERVISORS AND ADMINS ONLY — customers' own messages of a day (or up to 7 days), grouped by conversation (most active first, clipped, at most 200 messages), with flags: unanswered messages in a row, waiting past the reply SLA, complaint keywords. For judging who is unhappy; summarise, do not repeat the messages.",
    params: { date: "YYYY-MM-DD (default today)", from: "YYYY-MM-DD", to: "YYYY-MM-DD (at most 7 days from from)" },
    run: moodScan,
  },
  // ── Round 4 (owner 2026-11-26). Also listed BEFORE the :id patterns. ──
  {
    path: "/inbox/waiting",
    module: "inbox",
    description:
      "QUICK ANSWER — customers waiting for our reply right now (not closed, nobody has answered their last message), longest wait first, as this person sees the inbox: how long, how many unanswered messages, assigned to, department, channel, their last message (short).",
    params: { limit: "1-100 (default 50)", assigned: "me = only conversations assigned to this person" },
    run: waitingNow,
  },
  {
    path: "/dashboard/agents",
    module: "dashboard",
    description:
      "QUICK ANSWER — per team member for a period: replies sent, conversations handled, average first reply and reply time, first reply on time vs the SLA (the Dashboard's agents report), open and waiting chats right now; the team's reply figures against the previous period.",
    params: { period: "today | week | month | last_month | quarter | year | custom (default today)", from: "YYYY-MM-DD (custom)", to: "YYYY-MM-DD (custom)" },
    async run({ db, me }, _p, q) {
      const range = periodRange(q.period, q.from, q.to);
      if ("error" in range) throw new ReadError(400, range.error);
      const [report, prev, open, names] = await Promise.all([
        agentsReport(me.companyId, { since: range.start }, undefined, range.end),
        replyStats(me.companyId, range.previous.start, range.previous.end),
        openByAgent(db, me.companyId),
        memberNames(db, me.companyId),
      ]);
      return summariseAgentWorkload(range, report.list, report.replies, prev, open, names);
    },
  },
  {
    path: "/inbox/chat-review",
    module: "inbox",
    description:
      "SUPERVISORS AND ADMINS ONLY — chat review for a period inside this person's inbox visibility: conversations NOT replied by a person (longest wait first), replied ones with a short snippet of our latest reply, customers who complain repeatedly, and a quality view (reply rate, first reply, unresolved, negative mood) against the previous period.",
    params: { period: "today | week | month | last_month | quarter | year | custom (default today)", from: "YYYY-MM-DD (custom)", to: "YYYY-MM-DD (custom)" },
    run: chatReview,
  },
  {
    path: "/contacts/gaps",
    module: "contacts",
    description: "QUICK ANSWER — data gaps in this company's contacts: no name (or the name is just a number), no phone, a phone too short to be real; counts and examples.",
    run: contactGaps,
  },
  // ── Service (inbox) ──
  {
    path: "/conversations",
    module: "inbox",
    description: "WhatsApp conversations this person can see in Service (same rule as their inbox list), newest first.",
    params: {
      q: "search customer name, phone, order number (SO / ref) or message text",
      match: "customer = search the customer's name, phone and order number only, not message text",
      status: "OPEN | QUEUE | PENDING | CLOSED",
      unread: "true = only unread",
      assigned: "me = only conversations assigned to this person; none = only conversations with no one assigned",
      open: "true = only not closed",
      limit: "1-100 (default 20)",
      offset: "for paging",
    },
    async run(ctx, _p, q) {
      const { db } = ctx;
      const scope = await chatScopeWhere(ctx);
      const status = strParam(q.status).toUpperCase();
      const match = conversationMatch(strParam(q.q), strParam(q.match) === "customer");
      const limit = intParam(q.limit, 20, 1, 100);
      const rows = await db.query.conversation.findMany({
        where: and(
          scope,
          match,
          STATUSES.includes(status) ? sql`${conversation.status} = ${status}` : undefined,
          String(q.unread) === "true" ? sql`${conversation.unreadCount} > 0` : undefined,
          String(q.assigned) === "me" ? eq(conversation.assignedAgentId, ctx.me.id) : String(q.assigned) === "none" ? sql`${conversation.assignedAgentId} is null` : undefined,
          String(q.open) === "true" ? sql`${conversation.status} <> 'CLOSED'` : undefined
        ),
        orderBy: [desc(conversation.lastMessageAt), desc(conversation.createdAt)],
        limit: limit + 1,
        offset: intParam(q.offset, 0, 0, 5000),
        with: {
          contact: { columns: { name: true, phone: true, attributes: true } },
          assignedAgent: { columns: { name: true } },
          assignedDepartment: { columns: { name: true } },
          tagLinks: { with: { tag: { columns: { name: true } } } },
          messages: { orderBy: (m, { desc }) => desc(m.createdAt), limit: 1, columns: { createdAt: true, direction: true, body: true, type: true } },
        },
        extras: { waitingSince: waitingSince(conversation.id).as("waiting_since") },
      });
      const more = rows.length > limit;
      return {
        conversations: rows.slice(0, limit).map((c) => {
          const last = c.messages[0];
          const a = attrs(c.contact.attributes);
          return {
            id: c.id,
            customer: displayName(c.contact.name, c.contact.phone),
            phone: c.contact.phone,
            status: c.status,
            unread: c.unreadCount,
            assignedTo: c.assignedAgent?.name ?? null,
            department: c.assignedDepartment?.name ?? null,
            tags: c.tagLinks.map((t) => t.tag.name),
            orderRef: a.ref_1 || null,
            deliveryDate: a.delivery_date_1 || null,
            lastMessage: last ? { at: last.createdAt, from: last.direction === "IN" ? "customer" : "us", text: clip(mediaCaption(last.body) || `[${last.type.toLowerCase()}]`, 160) } : null,
            waitingOnUs: c.waitingSince != null,
          };
        }),
        hasMore: more,
      };
    },
  },
  {
    path: "/conversations/:id",
    module: "inbox",
    description: "One conversation: the customer, its order fields, and the latest messages and internal notes (only if this person can see it in Service).",
    params: { limit: "messages, 1-200 (default 30, the newest)", before: "only messages before this time (ISO, e.g. the oldest `at` you already have) - to read older messages" },
    async run(ctx, p, q) {
      const { db } = ctx;
      const scope = await chatScopeWhere(ctx);
      const limit = intParam(q.limit, 30, 1, 200);
      const before = isoParam(q.before);
      const c = await db.query.conversation.findFirst({
        where: and(eq(conversation.id, p.id), scope),
        with: {
          contact: true,
          assignedAgent: { columns: { name: true } },
          assignedDepartment: { columns: { name: true } },
          tagLinks: { with: { tag: { columns: { name: true } } } },
          messages: { where: before ? (m, { lt }) => lt(m.createdAt, before) : undefined, orderBy: (m, { desc }) => desc(m.createdAt), limit: limit + 1 },
        },
      });
      if (!c) throw new ReadError(404, "Conversation not found, or not one this person can see in Service.");
      const olderMessages = c.messages.length > limit;
      c.messages = c.messages.slice(0, limit);
      const [notes, names] = await Promise.all([
        db.select({ createdAt: note.createdAt, memberId: note.memberId, body: note.body }).from(note).where(eq(note.conversationId, c.id)).orderBy(desc(note.createdAt)).limit(20),
        memberNames(db, c.contact.companyId),
      ]);
      return {
        id: c.id,
        status: c.status,
        assignedTo: c.assignedAgent?.name ?? null,
        department: c.assignedDepartment?.name ?? null,
        tags: c.tagLinks.map((t) => t.tag.name),
        customer: {
          id: c.contact.id,
          name: displayName(c.contact.name, c.contact.phone),
          phone: c.contact.phone,
          email: c.contact.email,
          blocked: c.contact.blocked,
          marketingOptIn: c.contact.marketingOptIn,
          fields: attrs(c.contact.attributes),
        },
        messages: c.messages
          .slice()
          .reverse()
          .map((m) => ({
            at: m.createdAt,
            from: m.direction === "IN" ? "customer" : m.isBot ? "bot" : (names.get(m.sentByMemberId ?? "") ?? "us"),
            automatic: m.direction === "OUT" && isAutoReply(m.interactivePayload) ? true : undefined, // a welcome or away message: no answer
            type: m.type,
            text: clip(mediaCaption(m.body) || (m.type === "TEXT" ? "" : `[${m.type.toLowerCase()}]`), 1000),
            status: m.direction === "OUT" ? m.status : undefined,
            messageId: m.direction === "OUT" && m.status === "FAILED" ? m.id : undefined, // for propose_resend_message
          })),
        internalNotes: notes.reverse().map((n) => ({ at: n.createdAt, by: names.get(n.memberId) ?? "—", text: clip(n.body, 1000) })),
        olderMessages,
      };
    },
  },
  {
    path: "/conversations/:id/files",
    module: "inbox",
    description: "The photos, videos, voice notes and documents sent in one conversation, newest first (only if this person can see it in Service). get_document lists them with a fileId; get_file opens one.",
    params: { limit: `files, 1-${CHAT_FILES_MAX} (default ${CHAT_FILES_MAX})` },
    async run(ctx, p, q) {
      const { db } = ctx;
      const scope = await chatScopeWhere(ctx);
      const c = await db.query.conversation.findFirst({ where: and(eq(conversation.id, p.id), scope), columns: { id: true } });
      if (!c) throw new ReadError(404, "Conversation not found, or not one this person can see in Service.");
      const limit = intParam(q.limit, CHAT_FILES_MAX, 1, CHAT_FILES_MAX);
      const rows = await db
        .select({ id: message.id, type: message.type, direction: message.direction, isBot: message.isBot, body: message.body, mediaUrl: message.mediaUrl, payload: message.interactivePayload, createdAt: message.createdAt })
        .from(message)
        .where(and(eq(message.conversationId, c.id), inArray(message.type, [...CHAT_FILE_TYPES]), chatFileWhere))
        .orderBy(desc(message.createdAt))
        .limit(limit + 1);
      // Live test 13 (owner 2026-12-14): no null type or size in a file list. What the row
      // does not carry is looked up without reading the file (R2 head / Meta media info).
      const facts = new Map<string, { mimeType: string | null; size: number | null }>();
      const unknown = rows.slice(0, limit).filter((m) => {
        const pl = mediaPayloadOf(m.payload);
        return !(typeof pl.mimeType === "string" && pl.mimeType) || typeof pl.size !== "number";
      });
      for (let i = 0; i < Math.min(unknown.length, DESCRIBE_MAX); i += 6) {
        await Promise.all(
          unknown.slice(i, Math.min(i + 6, DESCRIBE_MAX)).map(async (m) => {
            facts.set(m.id, await describeMessageMedia({ interactivePayload: m.payload, mediaUrl: m.mediaUrl }, ctx.bucket ?? null).catch(() => ({ mimeType: null, size: null })));
          })
        );
      }
      return {
        conversationId: c.id,
        files: rows.slice(0, limit).map((m) => {
          const pl = mediaPayloadOf(m.payload);
          const f = facts.get(m.id);
          const known = (typeof pl.mimeType === "string" && pl.mimeType ? pl.mimeType : null) ?? f?.mimeType ?? null;
          const caption = clip(mediaCaption(m.body), 200);
          const base = payloadFileName(pl) ?? (caption.split("\n")[0].replace(/[^\w.\- ]+/g, "").slice(0, 80) || `whatsapp-${m.id}`);
          const name = known ? mediaFileName(base, `whatsapp-${m.id}`, known) : base;
          const sizeBytes = typeof pl.size === "number" ? pl.size : (f?.size ?? null);
          return {
            key: `msg/${m.id}`,
            messageId: m.id,
            type: m.type,
            name,
            mimeType: known ?? typeFromName(name),
            sizeBytes,
            ...(sizeBytes === null ? { sizeNote: "not known until the file is opened (get_file gives it)" } : {}),
            at: m.createdAt,
            from: m.direction === "IN" ? "customer" : m.isBot ? "bot" : "us",
            caption: caption || undefined,
          };
        }),
        more: rows.length > limit,
      };
    },
  },
  {
    path: "/messages",
    module: "inbox",
    description: "The actual chat messages (in and out) across the conversations this person can see in Service, newest first - e.g. everything customers sent yesterday. Same visibility rule as their inbox list.",
    params: {
      from: "first day, YYYY-MM-DD (Malaysia time)",
      to: "last day, YYYY-MM-DD (Malaysia time)",
      days: "or: only the last N days (1-90); default 7 when no from / to",
      q: "text in the message",
      conversationId: "only this conversation",
      direction: "IN (from the customer) | OUT (from us)",
      limit: "1-200 (default 50)",
      offset: "for paging",
    },
    async run(ctx, _p, q) {
      const { db } = ctx;
      const scope = await chatScopeWhere(ctx);
      const range = messageWindow(q);
      const dir = strParam(q.direction).toUpperCase();
      const term = strParam(q.q);
      const convId = strParam(q.conversationId, 64);
      const limit = intParam(q.limit, 50, 1, 200);
      const rows = await db
        .select({
          at: message.createdAt,
          conversationId: message.conversationId,
          direction: message.direction,
          type: message.type,
          body: message.body,
          isBot: message.isBot,
          sentBy: message.sentByMemberId,
          status: message.status,
          name: contact.name,
          phone: contact.phone,
          companyId: contact.companyId,
        })
        .from(message)
        .innerJoin(conversation, eq(conversation.id, message.conversationId))
        .innerJoin(contact, eq(contact.id, conversation.contactId))
        .where(and(
          scope,
          // As ISO text: postgres.js cannot bind a Date inside a raw sql`` fragment (it answered 500).
          sql`${message.createdAt} >= ${range.from.toISOString()}::timestamptz`,
          sql`${message.createdAt} < ${range.to.toISOString()}::timestamptz`,
          dir === "IN" || dir === "OUT" ? sql`${message.direction} = ${dir}` : undefined,
          term ? ilike(message.body, like(term)) : undefined,
          convId ? eq(message.conversationId, convId) : undefined,
        ))
        .orderBy(desc(message.createdAt))
        .limit(limit + 1)
        .offset(intParam(q.offset, 0, 0, 100_000));
      const names = rows.length ? await memberNames(db, rows[0].companyId) : new Map<string, string>();
      return {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        messages: rows.slice(0, limit).map((m) => ({
          at: m.at,
          conversationId: m.conversationId,
          customer: displayName(m.name, m.phone),
          phone: m.phone,
          from: m.direction === "IN" ? "customer" : m.isBot ? "bot" : (names.get(m.sentBy ?? "") ?? "us"),
          type: m.type,
          text: clip(mediaCaption(m.body) || (m.type === "TEXT" ? "" : `[${m.type.toLowerCase()}]`), 1000),
          status: m.direction === "OUT" ? m.status : undefined,
        })),
        hasMore: rows.length > limit,
      };
    },
  },
  // ── Contacts ──
  {
    path: "/contacts",
    module: "contacts",
    description: "Customers (contacts) of this company, most recently updated first.",
    params: {
      q: "name, email, phone or order number",
      segment: "open-order | balance-due | waiting | blocked",
      tag: "tag id (from /tags)",
      limit: "1-100 (default 20)",
      offset: "for paging",
    },
    async run({ db, me }, _p, q) {
      const term = strParam(q.q);
      const seg = strParam(q.segment) as Segment;
      const where = contactsWhere(me.companyId, {
        scope: await contactScope(db, me),
        q: term || undefined,
        digits: phoneDigits(term) || undefined,
        segment: (["open-order", "balance-due", "waiting", "blocked"] as string[]).includes(seg) ? seg : undefined,
        tagId: strParam(q.tag) || undefined,
      });
      const limit = intParam(q.limit, 20, 1, 100);
      const [total, rows] = await Promise.all([
        db.$count(contact, where),
        db.query.contact.findMany({
          where,
          orderBy: desc(contact.updatedAt),
          limit,
          offset: intParam(q.offset, 0, 0, 100_000),
          with: { tagLinks: { with: { tag: { columns: { name: true } } } } },
        }),
      ]);
      return {
        total,
        contacts: rows.map((c) => ({
          id: c.id,
          name: displayName(c.name, c.phone),
          phone: c.phone,
          email: c.email,
          source: c.source,
          blocked: c.blocked,
          tags: c.tagLinks.map((t) => t.tag.name),
          // The list keeps every field but clips long values; /contacts/:id has them whole.
          fields: Object.fromEntries(Object.entries(attrs(c.attributes)).filter(([k]) => !k.startsWith("__")).map(([k, v]) => [k, typeof v === "string" ? clip(v, 80) : v])),
          updatedAt: c.updatedAt,
        })),
      };
    },
  },
  {
    path: "/contacts/:id",
    module: "contacts",
    description: "One customer: fields, tags and recent conversations.",
    async run(ctx, p) {
      const { me } = ctx;
      const d = await contactDetail(me.companyId, p.id, await contactScope(ctx.db, me));
      if (!d) throw new ReadError(404, "Contact not found in this company.");
      // The last message is chat words: only for chats this person may read (security review 11).
      const ids = d.convos.map((c) => c.id);
      const readable = new Set(
        ids.length && ctx.modules.includes("inbox")
          ? (await ctx.db.select({ id: conversation.id }).from(conversation).where(and(inArray(conversation.id, ids), await chatScopeWhere(ctx)))).map((r) => r.id)
          : []
      );
      const labels = new Map(d.fields.map((f) => [f.key, f.name]));
      const fields = attrs(d.c.attributes);
      return {
        id: d.c.id,
        name: displayName(d.c.name, d.c.phone),
        phone: d.c.phone,
        email: d.c.email,
        source: d.c.source,
        blocked: d.c.blocked,
        marketingOptIn: d.c.marketingOptIn,
        tags: d.c.tagLinks.map((t) => t.tag.name),
        fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [labels.get(k) ?? k, v])),
        recentConversations: d.convos.map((c) => ({
          id: c.id,
          status: c.status,
          department: c.assignedDepartment?.name ?? null,
          lastMessageAt: c.lastMessageAt,
          lastMessage: readable.has(c.id) ? clip(mediaCaption(c.messages[0]?.body), 200) : null,
        })),
        createdAt: d.c.createdAt,
        updatedAt: d.c.updatedAt,
      };
    },
  },
  {
    path: "/tags",
    module: "contacts",
    description: "Tags used on contacts, with how many contacts carry each.",
    async run({ db, me }) {
      const rows = await db
        .select({ id: tag.id, name: tag.name, contacts: sql<number>`(select count(*) from connect.contact_tag ct join connect.contact ctc on ctc.id = ct.contact_id where ct.tag_id = ${tag.id} and ctc.company_id = ${me.companyId})`.mapWith(Number) })
        .from(tag)
        .where(eq(tag.companyId, await tagCompanyId(db, me.companyId)))
        .orderBy(asc(tag.name));
      return { tags: rows };
    },
  },
  // ── Payments ──
  {
    path: "/payments",
    module: "payments",
    cap: "payments",
    description: "Payment slips customers sent in chat, newest first, with counts by status and whether each confirmed one reached the ERP (erp: state, reason, Sales Order).",
    params: { status: "PENDING | VERIFIED | REJECTED", erp: "missing = only confirmed payments the ERP does not have yet", q: "customer name, phone, order or reference number", limit: "1-100 (default 20)", offset: "for paging" },
    async run({ db, me }, _p, q) {
      const mine = eq(contact.companyId, me.companyId);
      const st = strParam(q.status).toUpperCase();
      const term = strParam(q.q);
      const digits = phoneDigits(term);
      const filter = and(
        mine,
        ["PENDING", "VERIFIED", "REJECTED"].includes(st) ? sql`${payment.status} = ${st}` : undefined,
        strParam(q.erp) === "missing" ? sql`${payment.status} = 'VERIFIED' and (coalesce(${erpSync}->>'status', '') <> 'SYNCED' or ${erpSync}->>'erpStatus' = 'needs_manual')` : undefined,
        term
          ? or(
              ilike(contact.name, like(term)),
              ilike(payment.orderRef, like(term)),
              ilike(payment.referenceNo, like(term)),
              digits.length >= 3 ? sql`${contact.phone} like ${`%${digits}%`}` : undefined
            )
          : undefined
      );
      const [counts, rows] = await Promise.all([
        db
          .select({ status: payment.status, n: count() })
          .from(payment)
          .innerJoin(contact, eq(contact.id, payment.contactId))
          .where(mine)
          .groupBy(payment.status),
        db
          .select({
            id: payment.id,
            customer: contact.name,
            phone: contact.phone,
            amount: payment.amount,
            currency: payment.currency,
            method: payment.method,
            referenceNo: payment.referenceNo,
            orderRef: payment.orderRef,
            status: payment.status,
            createdAt: payment.createdAt,
            conversationId: payment.conversationId,
            sync: sql<ErpSyncState | null>`${erpSync}`,
          })
          .from(payment)
          .innerJoin(contact, eq(contact.id, payment.contactId))
          .where(filter)
          .orderBy(desc(payment.createdAt))
          .limit(intParam(q.limit, 20, 1, 100))
          .offset(intParam(q.offset, 0, 0, 100_000)),
      ]);
      return { countsByStatus: Object.fromEntries(counts.map((c) => [c.status, c.n])), payments: rows.map(({ sync, ...r }) => ({ ...r, erp: erpView(r.status, sync) })) };
    },
  },
  {
    path: "/payments/:id",
    module: "payments",
    cap: "payments",
    description: "One payment slip: customer, amount, method, reference and order numbers, status, whether it reached the ERP (erp: state, reason, Sales Order), the text read off the slip, and whether the slip image is kept.",
    async run({ db, me }, p) {
      const r = await db
        .select({
          id: payment.id,
          customer: contact.name,
          phone: contact.phone,
          contactId: contact.id,
          amount: payment.amount,
          currency: payment.currency,
          method: payment.method,
          referenceNo: payment.referenceNo,
          orderRef: payment.orderRef,
          status: payment.status,
          createdAt: payment.createdAt,
          conversationId: payment.conversationId,
          receiptMediaUrl: payment.receiptMediaUrl,
          slipText: payment.ocrRawText,
          sync: sql<ErpSyncState | null>`${erpSync}`,
        })
        .from(payment)
        .innerJoin(contact, eq(contact.id, payment.contactId))
        .where(and(eq(payment.id, p.id), eq(contact.companyId, me.companyId)))
        .limit(1);
      const row = r[0];
      if (!row) throw new ReadError(404, "Payment not found in this company.");
      const { receiptMediaUrl, sync, ...rest } = row;
      return { ...rest, erp: erpView(row.status, sync), customer: displayName(row.customer, row.phone), slipImage: mediaIdOf(receiptMediaUrl) !== null };
    },
  },
  // ── Campaigns / automations / drips ──
  {
    path: "/campaigns",
    module: "campaigns",
    description: "Broadcast campaigns of this company with their status and delivery stats.",
    params: { limit: "1-100 (default 30)", offset: "for paging" },
    async run({ db, me }, _p, q) {
      const rows = await db
        .select({
          id: campaign.id,
          name: campaign.name,
          template: campaign.templateName,
          status: campaign.status,
          scheduleAt: campaign.scheduleAt,
          stats: campaign.stats,
          requiresApproval: campaign.requiresApproval,
          approved: sql<boolean>`${campaign.approvedByMemberId} is not null`,
          createdAt: campaign.createdAt,
        })
        .from(campaign)
        .where(eq(campaign.companyId, me.companyId))
        .orderBy(desc(campaign.createdAt))
        .limit(intParam(q.limit, 30, 1, 100))
        .offset(intParam(q.offset, 0, 0, 100_000));
      return { campaigns: rows.map((r) => ({ ...r, stats: publicStats(r.stats) })) };
    },
  },
  {
    path: "/campaigns/numbers",
    module: "campaigns",
    description: "The WhatsApp numbers of this company a campaign can be sent from: id (the channelId), name, phone, which is the default. Nothing else about them.",
    async run({ db, me }) {
      await campaignsOnly(me);
      return { numbers: await db.select({ id: channel.id, name: channel.displayName, phone: channel.phone, isDefault: channel.isDefault }).from(channel).where(eq(channel.companyId, me.companyId)).orderBy(desc(channel.isDefault), asc(channel.displayName)) };
    },
  },
  {
    path: "/campaigns/audience",
    module: "campaigns",
    description: "How many people an audience reaches now: matched, blocked, optedOut (marketing off) and recipients. The same count a campaign would use.",
    params: { kind: "all | tag | attribute", tag: "the tag's name", attrKey: "the contact field", attrValue: "its value (empty = has the field at all)" },
    async run({ db, me }, _p, q) {
      await campaignsOnly(me);
      const audience = { kind: strParam(q.kind), tag: strParam(q.tag), attrKey: strParam(q.attrKey), attrValue: strParam(q.attrValue) };
      const gap = audience.kind === "ids" ? "kind is all, tag or attribute here." : audienceGap(audience);
      if (gap) throw new ReadError(400, gap);
      const a = await audienceNow(db, me.companyId, unpackSpec({ spec: { audience } })!);
      return { ...a.counts, who: undefined, inWords: a.words };
    },
  },
  {
    path: "/campaigns/:id",
    module: "campaigns",
    description: "One campaign in full: its message, audience, WhatsApp number, send time and approval, and who it reaches now. save_campaign with its id changes only the fields you give.",
    params: { count: "no = without who it reaches now" },
    async run({ db, me }, p, q) {
      const c = await db.query.campaign.findFirst({ where: and(eq(campaign.id, p.id), eq(campaign.companyId, me.companyId)) });
      if (!c) throw new ReadError(404, "Campaign not found in this company.");
      const spec = unpackSpec(c.audience);
      const ch = await db.query.channel.findFirst({ where: and(eq(channel.id, c.channelId), eq(channel.companyId, me.companyId)), columns: { displayName: true, phone: true } });
      return {
        id: c.id,
        name: c.name,
        template: c.templateName,
        status: c.status,
        scheduleAt: c.scheduleAt,
        requiresApproval: c.requiresApproval,
        approved: !!c.approvedByMemberId,
        channelId: c.channelId,
        number: ch ? `${ch.displayName} (${ch.phone})` : null,
        spec,
        stats: publicStats(c.stats),
        createdAt: c.createdAt,
        reachesNow: q.count !== "no" && spec && ["draft", "scheduled"].includes(c.status) && (await can(me, "campaigns")) ? (await audienceNow(db, me.companyId, spec)).words : null,
      };
    },
  },
  {
    path: "/automations",
    module: "automations",
    description: "Automations (WhatsApp flows) of this company: trigger, status, on/off.",
    async run({ db, me }) {
      const rows = await db
        .select({
          id: automation.id,
          name: automation.name,
          description: automation.description,
          trigger: automation.triggerType,
          status: automation.status,
          enabled: automation.enabled,
          version: automation.version,
          updatedAt: automation.updatedAt,
        })
        .from(automation)
        .where(eq(automation.companyId, me.companyId))
        .orderBy(asc(automation.name));
      return { automations: rows };
    },
  },
  {
    path: "/automations/:id",
    module: "automations",
    description: "One automation with its trigger settings, its steps (node list) and graph: the whole flow with the links between steps (edges), the shape save_automation_graph takes back.",
    async run({ db, me }, p) {
      const a = await db.query.automation.findFirst({ where: and(eq(automation.id, p.id), eq(automation.companyId, me.companyId)) });
      if (!a) throw new ReadError(404, "Automation not found in this company.");
      const g = (a.graph ?? {}) as { nodes?: { id?: string; type?: string; data?: Record<string, unknown> }[] };
      return {
        id: a.id,
        name: a.name,
        description: a.description,
        trigger: a.triggerType,
        triggerConfig: a.triggerConfig,
        status: a.status,
        enabled: a.enabled,
        version: a.version,
        steps: (g.nodes ?? []).filter(Boolean).slice(0, 200).map((n) => ({ id: n.id, type: n.type, data: n.data })),
        graph: a.graph,
        updatedAt: a.updatedAt,
      };
    },
  },
  {
    path: "/automations/:id/versions/:versionId",
    module: "automations",
    description: "One saved earlier version of an automation: its steps (node list), as restore_automation_version would put them back.",
    async run({ db, me }, p) {
      const a = await db.query.automation.findFirst({ where: and(eq(automation.id, p.id), eq(automation.companyId, me.companyId)) });
      if (!a) throw new ReadError(404, "Automation not found in this company.");
      const v = await db.query.automationVersion.findFirst({ where: and(eq(automationVersion.id, p.versionId), eq(automationVersion.automationId, a.id)) });
      if (!v) throw new ReadError(404, "That saved version is not one of this automation's.");
      const g = (v.graph ?? {}) as { nodes?: { id?: string; type?: string; data?: Record<string, unknown> }[] };
      return { id: v.id, automationId: a.id, version: v.version, label: v.label, createdAt: v.createdAt, steps: (g.nodes ?? []).filter(Boolean).map((n) => ({ id: n.id, type: n.type, data: n.data })) };
    },
  },
  {
    path: "/drip-campaigns",
    module: "drip",
    description: "Drip campaigns (timed message sequences) of this company.",
    async run({ db, me }) {
      await ensureDripTables(db).catch(() => {});
      const rows = await db
        .select({
          id: dripCampaign.id, name: dripCampaign.name, status: dripCampaign.status, createdAt: dripCampaign.createdAt,
          // How many steps are on file (the AI connector's save_drip may not send fewer: the rest would be deleted).
          stepCount: sql<number>`(select count(*)::int from ${dripStep} where ${dripStep.dripId} = ${dripCampaign.id})`,
        })
        .from(dripCampaign)
        .where(eq(dripCampaign.companyId, me.companyId))
        .orderBy(asc(dripCampaign.name));
      return { dripCampaigns: rows };
    },
  },
  {
    path: "/drip-campaigns/:id",
    module: "drip",
    description: "One drip campaign with every step in full, in the shape save_drip takes back.",
    async run({ db, me }, p) {
      await ensureDripTables(db).catch(() => {});
      const d = await db.query.dripCampaign.findFirst({ where: and(eq(dripCampaign.id, p.id), eq(dripCampaign.companyId, me.companyId)) });
      if (!d) throw new ReadError(404, "Drip campaign not found in this company.");
      const steps = await db
        .select({ afterUnit: dripStep.afterUnit, afterAmount: dripStep.afterAmount, templateName: dripStep.templateName, templateLang: dripStep.templateLang, templateBody: dripStep.templateBody, removeAfterReplied: dripStep.removeAfterReplied })
        .from(dripStep)
        .where(eq(dripStep.dripId, d.id))
        .orderBy(asc(dripStep.position));
      return { id: d.id, name: d.name, status: d.status, stepCount: steps.length, steps, createdAt: d.createdAt };
    },
  },
  // ── Dashboard / logs ──
  {
    path: "/dashboard/summary",
    module: "dashboard",
    description: "Service figures for a period: reply rate and times, conversation status, message volume, busiest team members.",
    params: { days: "7 | 30 | 90 (default 30)" },
    async run({ db, me }, _p, q) {
      const w = periodWindow(parsePeriod(strParam(q.days)));
      const [reply, status, volume, load, sent, names] = await Promise.all([
        replyStats(me.companyId, w.since),
        conversationStatus(me.companyId, w),
        messageVolume(me.companyId, w),
        teamLoad(me.companyId, w),
        messagesByAgent(me.companyId, w),
        memberNames(db, me.companyId),
      ]);
      return {
        period: { days: w.days, from: w.since, label: w.rangeLabel },
        replies: {
          customersWhoWrote: reply.asked,
          answered: reply.answered,
          answeredByAPerson: reply.answeredHuman,
          avgFirstReplySeconds: reply.avgFirst == null ? null : Math.round(reply.avgFirst),
          avgReplySeconds: reply.avgReply == null ? null : Math.round(reply.avgReply),
          measuredInBusinessHours: reply.businessHours,
          byPerson: [...reply.byAgent.entries()].map(([id, v]) => ({
            name: names.get(id) ?? "—",
            replies: v.all.length,
            avgReplySeconds: v.all.length ? Math.round(v.all.reduce((a, b) => a + b, 0) / v.all.length) : null,
          })),
        },
        conversationsByStatus: status,
        messages: { total: volume.total, previousPeriod: volume.prev },
        busiestAssignees: load.map((r) => ({ name: r.name, conversations: r.n })),
        mostMessagesSent: sent.map((r) => ({ name: r.name, sent: r.sent })),
      };
    },
  },
  {
    path: "/logs/messages",
    module: "logs",
    description: "Message history (System Logs): every message in and out, newest first.",
    params: {
      q: "customer name, phone or text",
      status: "QUEUED | SENT | DELIVERED | READ | FAILED",
      direction: "IN | OUT",
      days: "only the last N days (1-90)",
      limit: "1-200 (default 30)",
      offset: "for paging",
    },
    async run({ me }, _p, q) {
      const dir = strParam(q.direction).toUpperCase();
      // The log spans the whole company. Its message words go to supervisors
      // only (security review 11); others still see who / when / status, and
      // q matches names and phones only - a text search would leak the words.
      const words = moodScanAllowed(me.role);
      const term = strParam(q.q);
      const rows = await logRows(
        me.companyId,
        {
          q: words ? term : term.replace(/[^\p{L}\p{N}+ ]/gu, ""),
          wordsToo: words,
          status: strParam(q.status).toUpperCase().replace(/[^A-Z]/g, ""),
          direction: dir === "IN" || dir === "OUT" ? dir : "",
          type: "",
          days: q.days ? intParam(q.days, 7, 1, 90) : null,
        },
        intParam(q.limit, 30, 1, 200),
        intParam(q.offset, 0, 0, 100_000)
      );
      return {
        messages: rows.map((r) => ({
          at: r.createdAt,
          conversationId: r.conversationId,
          customer: displayName(r.name, r.phone),
          phone: r.phone,
          direction: r.direction,
          type: r.type,
          status: r.status,
          messageId: r.direction === "OUT" && r.status === "FAILED" ? r.id : undefined,
          text: words ? clip(r.body, 200) : undefined,
          sendError: r.sendError,
        })),
        ...(words ? {} : { note: "Message words are shown to supervisors and admins only. Open a chat assigned to you or your team with /conversations/:id." }),
      };
    },
  },
  {
    path: "/departments",
    module: "inbox",
    description: "Departments of this company (as used for assignment in Service).",
    async run({ db, me }) {
      const rows = await db
        .select({ id: department.id, name: department.name })
        .from(department)
        .where(eq(department.companyId, me.companyId))
        .orderBy(asc(department.name));
      return { departments: rows };
    },
  },
  ...INTERNAL_ENDPOINTS,
  ...SETTINGS_ENDPOINTS,
];

// ── quick answer: inbox overview ──────────────────────────────────────────

/** The direction of a conversation's newest message that counts ('IN' = the customer is waiting, lib/waiting.ts). */
const lastDirection = sql`(select m.direction from connect.message m where m.conversation_id = ${conversation.id} and ${notAutoReply(sql`m.interactive_payload`)} order by m.created_at desc limit 1)`;

/**
 * Five aggregate queries, sent together on the request's one socket, all through
 * the inbox rail's own visibility predicate (contacts: company scope, and only
 * when the person has the contacts module). Replaces reading /conversations
 * page by page to count.
 */
async function inboxOverview(ctx: ReadCtx): Promise<unknown> {
  const { db, me } = ctx;
  const scope = await conversationScopeWhere(ctx);
  const { today, week } = klWindows();
  const notClosed = sql`${conversation.status} <> 'CLOSED'`;
  const waitingNow = sql`${lastDirection} = 'IN'`;
  const num = (q: SQL) => sql<number>`${q}`.mapWith(Number);
  const [groups, msgs, convos, contacts, waiting] = await Promise.all([
    db
      .select({
        status: conversation.status,
        channel: channel.displayName,
        agent: member.name,
        n: num(sql`count(*)`),
        unread: num(sql`count(*) filter (where ${conversation.unreadCount} > 0)`),
        waiting: num(sql`count(*) filter (where ${waitingNow})`),
        oldestWaitingAt: sql<Date | string | null>`min(${conversation.lastMessageAt}) filter (where ${waitingNow})`,
      })
      .from(conversation)
      .leftJoin(channel, eq(channel.id, conversation.channelId))
      .leftJoin(member, eq(member.id, conversation.assignedAgentId))
      .where(and(scope, notClosed))
      .groupBy(conversation.status, channel.displayName, member.name),
    db
      .select({
        inToday: num(sql`count(*) filter (where ${message.direction} = 'IN' and ${message.createdAt} >= ${today.toISOString()}::timestamptz)`),
        outToday: num(sql`count(*) filter (where ${message.direction} = 'OUT' and ${message.createdAt} >= ${today.toISOString()}::timestamptz)`),
        in7: num(sql`count(*) filter (where ${message.direction} = 'IN')`),
        out7: num(sql`count(*) filter (where ${message.direction} = 'OUT')`),
      })
      .from(message)
      .innerJoin(conversation, eq(conversation.id, message.conversationId))
      .where(and(scope, sql`${message.createdAt} >= ${week.toISOString()}::timestamptz`)),
    db
      .select({
        today: num(sql`count(*) filter (where ${conversation.createdAt} >= ${today.toISOString()}::timestamptz)`),
        week: num(sql`count(*)`),
      })
      .from(conversation)
      .where(and(scope, sql`${conversation.createdAt} >= ${week.toISOString()}::timestamptz`)),
    ctx.modules.includes("contacts")
      ? db
          .select({
            today: num(sql`count(*) filter (where ${contact.createdAt} >= ${today.toISOString()}::timestamptz)`),
            week: num(sql`count(*)`),
          })
          .from(contact)
          .where(and(eq(contact.companyId, me.companyId), sql`${contact.createdAt} >= ${week.toISOString()}::timestamptz`))
      : Promise.resolve(null),
    db
      .select({
        id: conversation.id,
        name: contact.name,
        phone: contact.phone,
        assignedTo: member.name,
        channel: channel.displayName,
        since: conversation.lastMessageAt,
      })
      .from(conversation)
      .innerJoin(contact, eq(contact.id, conversation.contactId))
      .leftJoin(channel, eq(channel.id, conversation.channelId))
      .leftJoin(member, eq(member.id, conversation.assignedAgentId))
      .where(and(scope, notClosed, waitingNow))
      .orderBy(asc(conversation.lastMessageAt))
      .limit(5),
  ]);
  const m0 = msgs[0];
  const c0 = convos[0];
  const k0 = contacts?.[0];
  return summariseInbox(
    groups as InboxGroupRow[],
    {
      messagesInToday: m0?.inToday ?? 0,
      messagesOutToday: m0?.outToday ?? 0,
      messagesIn7d: m0?.in7 ?? 0,
      messagesOut7d: m0?.out7 ?? 0,
      newConversationsToday: c0?.today ?? 0,
      newConversations7d: c0?.week ?? 0,
      contactsAddedToday: contacts ? (k0?.today ?? 0) : null,
      contactsAdded7d: contacts ? (k0?.week ?? 0) : null,
    },
    waiting.map((w) => ({ id: w.id, customer: displayName(w.name, w.phone), assignedTo: w.assignedTo, channel: w.channel, since: w.since }))
  );
}


// ── customer_mood_scan (supervisors and admins only) ─────────────────────

/**
 * The range's inbound messages inside the inbox rail's visibility (a manager
 * without "see every chat" gets their own subtree), grouped for round3.ts
 * buildMoodScan. Gate first: Connect's admin roles and MANAGER only (owner
 * 2026-11-26). Phones are masked; message text is clipped.
 */
async function moodScan(ctx: ReadCtx, _p: Record<string, string>, q: Query): Promise<unknown> {
  if (!moodScanAllowed(ctx.me.role)) throw new ReadError(403, MOOD_SCAN_REFUSAL);
  const range = dayRange(q.from ?? q.date, q.to ?? q.date, MOOD_MAX_DAYS);
  if ("error" in range) throw new ReadError(400, range.error);
  const { db } = ctx;
  const scope = await conversationScopeWhere(ctx);
  const found = await db
    .select({ conversationId: message.conversationId, at: message.createdAt, body: message.body, type: message.type })
    .from(message)
    .innerJoin(conversation, eq(conversation.id, message.conversationId))
    .where(and(scope, eq(message.direction, "IN"), sql`${message.createdAt} >= ${range.start.toISOString()}::timestamptz`, sql`${message.createdAt} < ${range.end.toISOString()}::timestamptz`))
    .orderBy(desc(message.createdAt))
    .limit(MOOD_SCAN_CAP + 1);
  const msgs = found.slice(0, MOOD_SCAN_CAP);
  const counts = new Map<string, number>();
  for (const m of msgs) counts.set(m.conversationId, (counts.get(m.conversationId) ?? 0) + 1);
  const ids = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 200).map(([cid]) => cid);
  const convos = ids.length
    ? await db
        .select({
          id: conversation.id,
          status: conversation.status,
          name: contact.name,
          phone: contact.phone,
          agent: member.name,
          dept: department.name,
          channel: channel.displayName,
          lastReplyAt: sql<Date | string | null>`(select max(m.created_at) from connect.message m where m.conversation_id = ${conversation.id} and m.direction = 'OUT' and ${notAutoReply(sql`m.interactive_payload`)})`,
          lastAt: sql<Date | string | null>`(select max(m.created_at) from connect.message m where m.conversation_id = ${conversation.id})`,
          lastDir: lastDirection,
        })
        .from(conversation)
        .innerJoin(contact, eq(contact.id, conversation.contactId))
        .leftJoin(member, eq(member.id, conversation.assignedAgentId))
        .leftJoin(department, eq(department.id, conversation.assignedDepartmentId))
        .leftJoin(channel, eq(channel.id, conversation.channelId))
        .where(inArray(conversation.id, ids))
    : [];
  const named = (n: string | null, phone: string) => {
    const t = (n ?? "").trim();
    return t && !/^\+?[\d\s-]+$/.test(t) ? t : maskPhone(phone);
  };
  const map = new Map<string, MoodConversation>(
    convos.map((c) => [
      c.id,
      {
        id: c.id,
        customer: named(c.name, c.phone),
        status: c.status,
        assignedTo: c.agent ?? null,
        department: c.dept ?? null,
        channel: c.channel ?? null,
        lastReplyAt: c.lastReplyAt,
        lastMessageAt: c.lastAt,
        lastFromCustomer: String(c.lastDir) === "IN",
      },
    ])
  );
  return buildMoodScan(
    msgs.map((m) => ({ conversationId: m.conversationId, at: m.at, text: mediaCaption(m.body) || "", type: m.type })),
    map,
    { from: range.from, to: range.to },
    found.length > MOOD_SCAN_CAP || counts.size > ids.length
  );
}

/** Not closed, the customer's last message not answered (lib/waiting.ts) for longer than SLA_MINUTES — company-wide, like the Dashboard's live panel. */
async function waitingOverSla(db: DB, companyId: string): Promise<{ total: number; rows: WaitingRow[] }> {
  const rows = (await db.execute(sql`
    select c.id, ct.name, ct.phone, mb.name as agent, d.name as dept, ch.display_name as channel, m.created_at as since,
      count(*) over () as total
    from connect.conversation c
    join connect.contact ct on ct.id = c.contact_id
    join lateral (
      select direction, created_at from connect.message
      where conversation_id = c.id and ${notAutoReply(sql`interactive_payload`)} order by created_at desc limit 1
    ) m on true
    left join connect.member mb on mb.id = c.assigned_agent_id
    left join connect.department d on d.id = c.assigned_department_id
    left join connect.channel ch on ch.id = c.channel_id
    where ct.company_id = ${companyId} and c.status <> 'CLOSED' and m.direction = 'IN'
      and m.created_at < now() - make_interval(mins => ${SLA_MINUTES})
    order by m.created_at asc
    limit 50
  `)) as unknown as { id: string; name: string | null; phone: string; agent: string | null; dept: string | null; channel: string | null; since: string | Date; total: string | number }[];
  return {
    total: Number(rows[0]?.total ?? 0),
    rows: rows.map((r) => ({ id: r.id, customer: displayName(r.name, r.phone), assignedTo: r.agent, department: r.dept, channel: r.channel, since: r.since })),
  };
}

// ── round 4: waiting_now, agent_workload, chat_review, data_gaps ─────────

/**
 * waiting_now: not-closed conversations in the person's inbox visibility whose
 * customer is waiting on us (lib/waiting.ts), ordered by when the wait began (the
 * first customer message after our last answer).
 */
async function waitingNow(ctx: ReadCtx, _p: Record<string, string>, q: Query): Promise<unknown> {
  const { db } = ctx;
  const scope = await chatScopeWhere(ctx);
  const limit = intParam(q.limit, 50, 1, 100);
  // assigned=me (round 4d: an agent's own waiting chats) only narrows the person's own scope.
  const mine = q.assigned === "me" ? sql`${conversation.assignedAgentId} = ${ctx.me.id}` : undefined;
  const lastOut = sql`(select max(m.created_at) from connect.message m where m.conversation_id = ${conversation.id} and m.direction = 'OUT' and ${notAutoReply(sql`m.interactive_payload`)})`;
  const waitStart = sql<Date | string | null>`(select min(m.created_at) from connect.message m where m.conversation_id = ${conversation.id} and m.direction = 'IN' and m.created_at > coalesce(${lastOut}, '-infinity'::timestamptz))`;
  const rows = await db
    .select({
      id: conversation.id,
      status: conversation.status,
      name: contact.name,
      phone: contact.phone,
      agent: member.name,
      dept: department.name,
      channel: channel.displayName,
      since: waitStart,
      unanswered: sql<number>`(select count(*) from connect.message m where m.conversation_id = ${conversation.id} and m.direction = 'IN' and m.created_at > coalesce(${lastOut}, '-infinity'::timestamptz))`.mapWith(Number),
      // What the customer asked, not the welcome that went out under it.
      lastBody: sql<string | null>`(select m.body from connect.message m where m.conversation_id = ${conversation.id} and m.direction = 'IN' order by m.created_at desc limit 1)`,
      total: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(conversation)
    .innerJoin(contact, eq(contact.id, conversation.contactId))
    .leftJoin(member, eq(member.id, conversation.assignedAgentId))
    .leftJoin(department, eq(department.id, conversation.assignedDepartmentId))
    .leftJoin(channel, eq(channel.id, conversation.channelId))
    .where(and(scope, mine, sql`${conversation.status} <> 'CLOSED'`, sql`${lastDirection} = 'IN'`))
    .orderBy(sql`${waitStart} asc nulls last`)
    .limit(limit);
  return summariseWaitingNow(
    rows.map((r) => ({
      id: r.id,
      customer: displayName(r.name, r.phone),
      status: r.status,
      assignedTo: r.agent ?? null,
      department: r.dept ?? null,
      channel: r.channel ?? null,
      waitingSince: r.since,
      unanswered: r.unanswered,
      lastMessage: clip(mediaCaption(r.lastBody), 100),
    })),
    rows[0]?.total ?? 0
  );
}

/** Not-closed conversations per assignee right now, and how many wait on us — company-wide, like the Dashboard. */
async function openByAgent(db: DB, companyId: string) {
  return db
    .select({
      agentId: conversation.assignedAgentId,
      open: sql<number>`count(*)`.mapWith(Number),
      waiting: sql<number>`count(*) filter (where ${lastDirection} = 'IN')`.mapWith(Number),
    })
    .from(conversation)
    .innerJoin(contact, eq(contact.id, conversation.contactId))
    .where(and(eq(contact.companyId, companyId), sql`${conversation.status} <> 'CLOSED'`))
    .groupBy(conversation.assignedAgentId);
}

/**
 * chat_review (supervisors and admins — customer_mood_scan's gate): the
 * period's messages inside the inbox rail's visibility, walked per
 * conversation (round4.buildChatReview), with the customers' own messages for
 * complaint hints and our latest reply for the replied list.
 */
async function chatReview(ctx: ReadCtx, _p: Record<string, string>, q: Query): Promise<unknown> {
  if (!moodScanAllowed(ctx.me.role)) throw new ReadError(403, chatContentRefusal("chat_review"));
  const range = periodRange(q.period, q.from, q.to);
  if ("error" in range) throw new ReadError(400, range.error);
  const { db } = ctx;
  const scope = await conversationScopeWhere(ctx);
  const inWindow = (s: Date, e: Date) => and(scope, sql`${message.createdAt} >= ${s.toISOString()}::timestamptz`, sql`${message.createdAt} < ${e.toISOString()}::timestamptz`);
  const walkOf = (s: Date, e: Date) =>
    db
      .select({
        conversationId: message.conversationId,
        direction: message.direction,
        isBot: message.isBot,
        automatic: sql<boolean>`not ${notAutoReply(message.interactivePayload)}`,
        at: message.createdAt,
        senderId: message.sentByMemberId,
      })
      .from(message)
      .innerJoin(conversation, eq(conversation.id, message.conversationId))
      .where(inWindow(s, e))
      .orderBy(asc(message.createdAt))
      .limit(REVIEW_WALK_CAP + 1);
  const [walk, prevWalk, inbound, names] = await Promise.all([
    walkOf(range.start, range.end),
    walkOf(range.previous.start, range.previous.end),
    db
      .select({ conversationId: message.conversationId, at: message.createdAt, body: message.body })
      .from(message)
      .innerJoin(conversation, eq(conversation.id, message.conversationId))
      .where(and(inWindow(range.start, range.end), eq(message.direction, "IN")))
      .orderBy(desc(message.createdAt))
      .limit(REVIEW_WALK_CAP), // past it, `walk` is cut too and the answer says so
    memberNames(db, ctx.me.companyId),
  ]);
  const truncated = walk.length > REVIEW_WALK_CAP || prevWalk.length > REVIEW_WALK_CAP;
  const cur = walk.slice(0, REVIEW_WALK_CAP);
  const lines = walkConversations(cur);
  const wrote = [...lines.entries()].filter(([, w]) => w.lastIn != null);
  const ids = [...wrote]
    .sort((a, b) => (b[1].lastIn ?? 0) - (a[1].lastIn ?? 0))
    .slice(0, 3000)
    .map(([id]) => id);
  // Our latest reply only for the replied conversations the answer lists.
  const repliedIds = wrote
    .filter(([, w]) => w.lastHuman != null && w.lastHuman > (w.lastIn ?? 0))
    .sort((a, b) => (b[1].lastHuman ?? 0) - (a[1].lastHuman ?? 0))
    .slice(0, REVIEW_LIST)
    .map(([id]) => id);
  const [convos, lastReplies] = await Promise.all([
    ids.length
      ? db
          .select({
            id: conversation.id,
            contactId: conversation.contactId,
            status: conversation.status,
            name: contact.name,
            phone: contact.phone,
            agent: member.name,
            dept: department.name,
            lastDir: lastDirection,
          })
          .from(conversation)
          .innerJoin(contact, eq(contact.id, conversation.contactId))
          .leftJoin(member, eq(member.id, conversation.assignedAgentId))
          .leftJoin(department, eq(department.id, conversation.assignedDepartmentId))
          .where(and(scope, inArray(conversation.id, ids)))
      : Promise.resolve([]),
    repliedIds.length
      ? db
          .selectDistinctOn([message.conversationId], { conversationId: message.conversationId, at: message.createdAt, body: message.body, senderId: message.sentByMemberId })
          .from(message)
          .where(and(inArray(message.conversationId, repliedIds), eq(message.direction, "OUT"), eq(message.isBot, false), sql`${message.createdAt} < ${range.end.toISOString()}::timestamptz`))
          .orderBy(message.conversationId, desc(message.createdAt))
      : Promise.resolve([]),
  ]);
  const map = new Map<string, ReviewConversation>(
    convos.map((c) => [
      c.id,
      {
        id: c.id,
        contactId: c.contactId,
        customer: customerLabel(c.name, c.phone),
        status: c.status,
        assignedTo: c.agent ?? null,
        department: c.dept ?? null,
        lastFromCustomer: String(c.lastDir) === "IN",
      },
    ])
  );
  return buildChatReview(range, {
    walk: cur,
    prevWalk: prevWalk.slice(0, REVIEW_WALK_CAP),
    convos: map,
    inbound: inbound.map((m) => ({ conversationId: m.conversationId, at: m.at, text: mediaCaption(m.body) || "" })),
    lastReplies: lastReplies.map((r) => ({ conversationId: r.conversationId, at: r.at, text: mediaCaption(r.body) || "", senderId: r.senderId })),
    names,
    truncated: truncated || ids.length < wrote.length,
  });
}

/** data_gaps (contacts): the Contacts page's company scope, contacts missing a name or a usable phone. */
async function contactGaps({ db, me }: ReadCtx): Promise<unknown> {
  const base = contactsWhere(me.companyId, { scope: await contactScope(db, me) });
  const noName = sql`(coalesce(btrim(${contact.name}), '') = '' or ${contact.name} ~ ${"^\\+?[0-9 -]+$"})`;
  const noPhone = sql`coalesce(btrim(${contact.phone}), '') = ''`;
  const shortPhone = sql`length(regexp_replace(${contact.phone}, ${"[^0-9]"}, '', 'g')) between 1 and 8`;
  const pick = { id: contact.id, name: contact.name, phone: contact.phone, createdAt: contact.createdAt };
  const [counts, noNameRows, shortRows] = await Promise.all([
    db
      .select({
        total: sql<number>`count(*)`.mapWith(Number),
        noName: sql<number>`count(*) filter (where ${noName})`.mapWith(Number),
        noPhone: sql<number>`count(*) filter (where ${noPhone})`.mapWith(Number),
        shortPhone: sql<number>`count(*) filter (where ${shortPhone})`.mapWith(Number),
      })
      .from(contact)
      .where(base),
    db.select(pick).from(contact).where(and(base, noName)).orderBy(desc(contact.createdAt)).limit(10),
    db.select(pick).from(contact).where(and(base, shortPhone)).orderBy(desc(contact.createdAt)).limit(10),
  ]);
  const c0 = counts[0];
  const row = (r: { id: string; name: string | null; phone: string; createdAt: Date }) => ({ contactId: r.id, name: r.name || null, phone: r.phone, addedAt: r.createdAt });
  return {
    total: c0?.total ?? 0,
    noName: { count: c0?.noName ?? 0, examples: noNameRows.map(row) },
    noPhone: c0?.noPhone ?? 0,
    phoneTooShort: { count: c0?.shortPhone ?? 0, examples: shortRows.map(row) },
    note: "No name = empty, or the name is only digits (WhatsApp showed no profile name). Phone too short = fewer than 9 digits.",
  };
}

// ── search (ChatGPT's search tool) ────────────────────────────────────────

/**
 * Conversations (the inbox rail's visibility) and contacts (company scope) that
 * match a name, phone, order number or message text — only from the modules the
 * person has. Same predicates as /conversations?q= and /contacts?q=.
 */
export async function searchRecords(ctx: ReadCtx, query: unknown, origin: string): Promise<SearchResult[]> {
  const term = strParam(query, 100);
  if (!term) return [];
  const { db, me } = ctx;
  const contactsScope = await contactScope(db, me);
  const [convos, people] = await Promise.all([
    ctx.modules.includes("inbox")
      ? chatScopeWhere(ctx).then((scope) =>
          db.query.conversation.findMany({
            where: and(scope, conversationMatch(term)),
            orderBy: [desc(conversation.lastMessageAt), desc(conversation.createdAt)],
            limit: 10,
            columns: { id: true, status: true },
            with: { contact: { columns: { name: true, phone: true } }, assignedAgent: { columns: { name: true } } },
          })
        )
      : Promise.resolve([]),
    ctx.modules.includes("contacts")
      ? db.query.contact.findMany({
          where: contactsWhere(me.companyId, { q: term, digits: phoneDigits(term) || undefined, scope: contactsScope }),
          orderBy: desc(contact.updatedAt),
          limit: 10,
          columns: { id: true, name: true, phone: true },
        })
      : Promise.resolve([]),
  ]);
  return [
    ...convos.map((c) =>
      searchResult(
        origin,
        "conversation",
        c.id,
        `Conversation: ${displayName(c.contact.name, c.contact.phone)} (${c.status.toLowerCase()}${c.assignedAgent?.name ? `, ${c.assignedAgent.name}` : ""})`
      )
    ),
    ...people.map((c) => searchResult(origin, "contact", c.id, `Contact: ${displayName(c.name, c.phone)} · ${c.phone}`)),
  ];
}


/**
 * get_document's search, as the person: the same predicates as search /
 * /conversations?q= (inbox rail visibility) / /contacts?q= / /payments?q=
 * (company), each only with its module. The exact pick is pure
 * (get-document.ts pickDocument); this only gathers what the person can see.
 */
/** A Date (or a date string) as ISO, or null. */
const iso = (d: Date | string | null | undefined): string | null => (d ? (d instanceof Date ? d.toISOString() : String(d)) : null);

export async function documentCandidates(ctx: ReadCtx, query: unknown): Promise<DocCandidate[]> {
  const term = strParam(query, 100);
  if (!term) return [];
  const { db, me } = ctx;
  const contactsScope = await contactScope(db, me);
  const digits = phoneDigits(term);
  const refs = (a: unknown) => Object.entries(attrs(a)).filter(([k]) => k.startsWith("ref")).map(([, v]) => String(v ?? ""));
  const [convos, people, pays] = await Promise.all([
    ctx.modules.includes("inbox")
      ? chatScopeWhere(ctx).then((scope) =>
          db.query.conversation.findMany({
            where: and(scope, conversationMatch(term)),
            orderBy: [desc(conversation.lastMessageAt), desc(conversation.createdAt)],
            limit: 25,
            columns: { id: true, status: true, contactId: true, lastMessageAt: true, createdAt: true },
            with: { contact: { columns: { name: true, phone: true, attributes: true } } },
          })
        )
      : Promise.resolve([]),
    ctx.modules.includes("contacts")
      ? db.query.contact.findMany({
          where: contactsWhere(me.companyId, { q: term, digits: digits.length >= 3 ? digits : undefined, scope: contactsScope }),
          orderBy: desc(contact.updatedAt),
          limit: 25,
          columns: { id: true, name: true, phone: true, attributes: true, updatedAt: true },
        })
      : Promise.resolve([]),
    ctx.modules.includes("payments") && (await can(me, "payments"))
      ? db
          .select({ id: payment.id, referenceNo: payment.referenceNo, orderRef: payment.orderRef, name: contact.name, phone: contact.phone, amount: payment.amount, currency: payment.currency, status: payment.status, createdAt: payment.createdAt })
          .from(payment)
          .innerJoin(contact, eq(contact.id, payment.contactId))
          .where(and(eq(contact.companyId, me.companyId), or(ilike(payment.referenceNo, like(term)), ilike(payment.orderRef, like(term)))))
          .orderBy(desc(payment.createdAt))
          .limit(25)
      : Promise.resolve([]),
  ]);
  return [
    ...people.map((c): DocCandidate => ({
      kind: "contact",
      id: c.id,
      label: `Contact: ${displayName(c.name, c.phone)}`,
      names: [c.name ?? "", ...refs(c.attributes)],
      phone: c.phone,
      contactId: c.id,
      detail: { contact: displayName(c.name, c.phone), date: iso(c.updatedAt), amount: null, status: null },
    })),
    ...convos.map((c): DocCandidate => ({
      kind: "conversation",
      id: c.id,
      label: `Conversation: ${displayName(c.contact.name, c.contact.phone)} (${c.status.toLowerCase()})`,
      names: [c.contact.name ?? "", ...refs(c.contact.attributes)],
      phone: c.contact.phone,
      contactId: c.contactId,
      detail: { contact: displayName(c.contact.name, c.contact.phone), date: iso(c.lastMessageAt ?? c.createdAt), amount: null, status: c.status },
    })),
    ...pays.map((p): DocCandidate => ({
      kind: "payment",
      id: p.id,
      label: `Payment: ${displayName(p.name, p.phone)} ${p.currency} ${p.amount ?? ""}${p.referenceNo ? ` ref ${p.referenceNo}` : ""}${p.orderRef ? ` order ${p.orderRef}` : ""}`,
      names: [p.referenceNo ?? "", p.orderRef ?? ""],
      phone: null,
      contactId: null,
      detail: { contact: displayName(p.name, p.phone), date: iso(p.createdAt), amount: `${p.currency} ${p.amount ?? ""}`.trim(), status: p.status, reference: p.referenceNo ?? null, order: p.orderRef ?? null },
    })),
  ];
}

/** The person may call this read: "account" reads need only a sign-in, the rest their module. */
export function endpointOpenTo(ep: Pick<Endpoint, "module">, modules: readonly string[]): boolean {
  return ep.module === "account" || modules.includes(ep.module);
}

/** Find the endpoint for a concrete (already classified) path. */
export function findEndpoint(path: string): { ep: Endpoint; params: Record<string, string> } | null {
  for (const ep of ENDPOINTS) {
    const params = matchPattern(ep.path, path);
    if (params) return { ep, params };
  }
  return null;
}

/** The modules this person may read, with how many endpoints each has. */
export function moduleCatalog(modules: Module[]): { module: EndpointModule; endpoints: number }[] {
  const out = new Map<EndpointModule, number>();
  for (const ep of ENDPOINTS) if (endpointOpenTo(ep, modules)) out.set(ep.module, (out.get(ep.module) ?? 0) + 1);
  return [...out.entries()].map(([module, endpoints]) => ({ module, endpoints }));
}

/** Parameter-free list endpoints — what the leak check reads. */
export function listEndpointPaths(): string[] {
  return ENDPOINTS.filter((e) => !e.path.includes(":")).map((e) => e.path);
}

/** Company name for whoami. */
export async function companyName(db: DB, companyId: string): Promise<string> {
  const r = await db.select({ name: company.name }).from(company).where(eq(company.id, companyId)).limit(1);
  return r[0]?.name ?? "";
}

