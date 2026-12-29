// Internal (staff chat) reads for the AI Connector (owner 2026-12-16: the
// connector covers everything staff can do). The connector already posts,
// creates and joins channels through the write catalog; these reads are what
// the person sees on /internal, /internal/[id], /internal/browse and
// /internal/search, so a write has its "before" and the person can ask about
// their own channels.
//
// Same building blocks as the pages (app/(app)/internal/data.ts): every query
// is scoped to the person's company, a channel's messages only to its members
// (a DM only to its two people), exactly as ChannelView shows them. Customer
// chat words never ride along: a shared conversation card keeps its name,
// order number and assignee, not the customer's last message, and a customer
// with no name is shown by a masked phone (the connector's chat-words rule).

import { ensureInternalTables } from "@/db/ensure-internal";
import { browseChannels, channelInfo, channelMembers, channelMessages, searchMessages, sidebar, threadMessages, type ChatMessage } from "@/app/(app)/internal/data";
import { isAdminRole } from "@/lib/permissions";
import { intParam, strParam } from "./core";
import { ReadError } from "./read-error";
import { maskPhone } from "./round3";
import type { Endpoint, ReadCtx } from "./reads";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const BODY_MAX = 4000;

/** A customer's label in staff chat: the name, else the phone masked. */
export function customerLabel(name: string | null | undefined): string {
  const n = (name ?? "").trim();
  if (!n) return "";
  return /^\+?[\d\s()-]+$/.test(n) ? maskPhone(n) : n;
}

const clipBody = (s: string) => (s.length > BODY_MAX ? s.slice(0, BODY_MAX) + "…" : s);

/** One message as the connector shows it. */
export function messageView(m: ChatMessage) {
  return {
    id: m.id,
    author: m.author,
    department: m.dept,
    at: m.createdAt.toISOString(),
    body: clipBody(m.body),
    parentId: m.parentId,
    alsoInChannel: m.alsoInChannel,
    systemAction: m.systemAction,
    replies: m.replies,
    lastReplyAt: m.lastReplyAt ? m.lastReplyAt.toISOString() : null,
    attachments: m.attachments.map((a) => ({ name: a.name, kind: a.kind, sizeKB: a.size ? Math.max(1, Math.round(Number(a.size) / 1024)) : null })),
    conversation: m.card
      ? { conversationId: m.card.id, customer: customerLabel(m.card.name), orderRef: m.card.orderRef, assignedTo: m.card.assignee, badge: m.card.badge?.text ?? null }
      : null,
  };
}

async function ready(ctx: ReadCtx): Promise<void> {
  await ensureInternalTables(ctx.db);
}

/** The channel as the person may see it, or a refusal: another company's channel or a DM they are not in is "not found". */
async function openChannel(ctx: ReadCtx, id: string) {
  if (!ID.test(id)) throw new ReadError(400, "Invalid channel id.");
  await ready(ctx);
  const ch = await channelInfo(ctx.me.companyId, id, ctx.me.id);
  if (!ch) throw new ReadError(404, "No such channel in your company (or a direct message you are not in).");
  return ch;
}

export const INTERNAL_ENDPOINTS: Endpoint[] = [
  {
    path: "/internal/channels",
    module: "internal",
    description: "Internal chat (/internal): the channels and direct messages the person is in, with unread counts and the newest line, and customer chats recently discussed.",
    async run(ctx) {
      await ready(ctx);
      const s = await sidebar(ctx.me.companyId, ctx.me.id, isAdminRole(ctx.me.role));
      return {
        channels: s.channels.map((c) => ({ id: c.id, name: c.name, topic: c.topic, unread: c.unread, muted: c.muted, pendingRequests: c.pending, lastBy: c.lastBy, lastLine: c.lastBody ? clipBody(c.lastBody).slice(0, 200) : null })),
        directMessages: s.dms.map((d) => ({ id: d.id, with: d.otherName, unread: d.unread, lastBy: d.lastBy, lastLine: d.lastBody ? clipBody(d.lastBody).slice(0, 200) : null })),
        discussedChats: s.discussions.map((d) => ({ conversationId: d.conversationId, customer: customerLabel(d.name), orderRef: d.orderRef, channelId: d.channelId, messageId: d.messageId })),
      };
    },
  },
  {
    path: "/internal/browse",
    module: "internal",
    description: "Browse channels (/internal/browse): every channel in the company, whether it needs approval to join, its size, and whether the person is in it or has asked to join.",
    async run(ctx) {
      await ready(ctx);
      const rows = await browseChannels(ctx.me.companyId, ctx.me.id);
      return { channels: rows.map((c) => ({ id: c.id, name: c.name, topic: c.topic, access: c.access, members: c.members, mine: c.mine })) };
    },
  },
  {
    path: "/internal/search",
    module: "internal",
    description: "Search internal chat (/internal/search): messages containing q in the channels and DMs the person is in (c = one channel id). Newest 50.",
    params: { q: "words to find (at least 2 characters)", c: "optional channel id" },
    async run(ctx, _p, q) {
      const term = strParam(q.q, 100);
      if (term.length < 2) throw new ReadError(400, "Give q: at least 2 characters to search for.");
      const only = strParam(q.c, 64);
      if (only && !ID.test(only)) throw new ReadError(400, "Invalid channel id.");
      await ready(ctx);
      const hits = await searchMessages(ctx.me.companyId, ctx.me.id, term.replace(/[%_\\]/g, ""), only || null);
      return { results: hits.map((m) => ({ channelId: m.channelId, channel: m.channelName, ...messageView(m) })) };
    },
  },
  {
    path: "/internal/channels/:id",
    module: "internal",
    description: "One channel or DM's settings (the info panel): name, topic, who may join / post / edit / add, the person's own role and mute, and its members and join requests. Messages: /internal/channels/:id/messages.",
    async run(ctx, p) {
      const ch = await openChannel(ctx, p.id);
      const companyAdmin = isAdminRole(ctx.me.role);
      // The member list and join requests are the info panel's, which only members open; outside a channel the page shows
      // JoinGate (the member count), so a company admin who is not in it gets that too.
      const canManage = ch.isMember && ch.kind === "channel" && (companyAdmin || ch.isChannelAdmin);
      const members = ch.isMember ? (await channelMembers(ch.id)).filter((m) => m.state === "member" || canManage) : null;
      return {
        id: ch.id,
        kind: ch.kind,
        name: ch.name,
        topic: ch.topic,
        access: ch.access,
        whoMay: { edit: ch.permEdit, post: ch.permPost, add: ch.permAdd },
        createdBy: ch.createdByName,
        createdAt: ch.createdAt.toISOString(),
        mine: { member: ch.isMember, pending: ch.isPending, channelAdmin: ch.isChannelAdmin, muted: ch.muted },
        memberCount: ch.memberCount,
        pendingRequests: canManage ? ch.pendingCount : null,
        members: members?.map((m) => ({ id: m.id, name: m.name, department: m.dept, company: m.company, role: m.role, state: m.state })) ?? null,
      };
    },
  },
  {
    path: "/internal/channels/:id/messages",
    module: "internal",
    description: "One channel or DM's messages (/internal/[id]), oldest first: the newest `limit` (default 100, max 200), or one thread with thread=<message id>. Members only, as on the page.",
    params: { limit: "1-200 (default 100)", thread: "optional: a top-level message id, for that thread" },
    async run(ctx, p, q) {
      const ch = await openChannel(ctx, p.id);
      if (ch.kind === "channel" && !ch.isMember) {
        throw new ReadError(403, "You are not in this channel, so its messages are not shown (the same as in Houzs Connect). Join it first.");
      }
      const thread = strParam(q.thread, 64);
      if (thread && !ID.test(thread)) throw new ReadError(400, "Invalid thread id.");
      const msgs = thread ? await threadMessages(ch.id, ctx.me.id, thread) : await channelMessages(ch.id, ctx.me.id, intParam(q.limit, 100, 1, 200));
      return { channelId: ch.id, name: ch.name, kind: ch.kind, ...(thread ? { thread } : {}), messages: msgs.map(messageView) };
    },
  },
];
