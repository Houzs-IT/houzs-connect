"use server";

import { createId } from "@paralleldrive/cuid2";
import { revalidatePath } from "next/cache";
import { sql } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { ensureInternalTables } from "@/db/ensure-internal";
import { getCurrentMember } from "@/lib/current-member";
import { mayReadChat, readableChatIds } from "@/lib/chat-read";
import { NOT_VISIBLE } from "@/lib/inbox-guard";
import { conversationLinkAllowed, dmHome, dmKey } from "@/lib/internal-dm";
import { myModules } from "@/lib/full-access";
import { isAdminRole } from "@/lib/permissions";
import { isReviewCode, isReviewEmail, reviewOnly, shownPerson, storeReview } from "@/lib/store-review";
import { CANNOT_SEND, NOT_AGREED, YOU_BLOCKED, dmBlock, rulesAgreed } from "@/lib/staff-safety";
import { MAX_ATTACHMENTS, MAX_FILE_BYTES, MAX_TOTAL_BYTES, kindFor } from "@/lib/internal-media";
import { channelInfo, markRead, slug } from "./data";

type Rows<T> = T[];
const q = async <T,>(s: ReturnType<typeof sql>) => (await getDb().execute(s)) as unknown as Rows<T>;

/** Signed in, tables present. Every action below is scoped to `me.companyId`. */
async function ctx() {
  const me = await getCurrentMember();
  if (!me) return null;
  await ensureInternalTables(getDb());
  return me;
}

/**
 * Member ids from the browser, for the store review account only those of its
 * own (demo) company that it may be shown, so no other person's name is ever
 * written beside a channel.
 */
async function reviewPeople(me: { email: string; companyId: string }, ids: string[]): Promise<string[]> {
  const only = reviewOnly(me);
  if (!only || !ids.length) return ids;
  const r = await q<{ id: string }>(sql`
    select id from connect.member m where m.company_id = ${only} and ${shownPerson("m", only)} and m.id in (${sql.join(ids.map((x) => sql`${x}`), sql`, `)})
  `);
  return r.map((x) => x.id);
}

/** Why this person may not write here: the chat rules not agreed yet, or a block on a one-to-one chat. */
async function cannotWrite(me: { id: string; email: string; companyId: string }, channelId: string): Promise<string | null> {
  if (!(await rulesAgreed(getDb(), me.email))) return NOT_AGREED;
  const block = await dmBlock(getDb(), me, channelId);
  return block.byMe ? YOU_BLOCKED : block.byThem ? CANNOT_SEND : null;
}

/** A customer conversation may be linked into a DM only when everyone in it is in that conversation's company. */
async function linkAllowed(ch: { id: string; kind: "channel" | "dm" }, companyId: string): Promise<boolean> {
  if (ch.kind !== "dm") return true;
  const m = await q<{ company_id: string }>(sql`
    select m.company_id from connect.internal_channel_member x join connect.member m on m.id = x.member_id where x.channel_id = ${ch.id}
  `);
  return conversationLinkAllowed(ch.kind, m.map((r) => r.company_id), companyId);
}

/**
 * Who a message mentions: "@Name" for any colleague in this company (longest
 * names first, so "@Lee Wei" does not also count as "@Lee"), and "@channel".
 */
async function mentionsIn(companyId: string, body: string): Promise<string[]> {
  if (!body.includes("@")) return [];
  const people = await q<{ id: string; name: string }>(sql`
    select id, name from connect.member m where company_id = ${companyId} and active = true and status = 'active' and ${shownPerson("m", companyId)}
  `);
  const lower = body.toLowerCase();
  const out = new Set<string>();
  for (const p of [...people].sort((a, b) => b.name.length - a.name.length)) {
    if (lower.includes(`@${p.name.toLowerCase()}`)) out.add(p.id);
  }
  if (/@(channel|here)\b/i.test(body)) out.add("channel");
  return [...out];
}

export async function postMessage(input: {
  channelId: string;
  body: string;
  parentId?: string | null;
  alsoInChannel?: boolean;
  conversationId?: string | null;
}): Promise<{ ok: boolean; id?: string; error?: string }> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const body = input.body.trim().slice(0, 4000);
  if (!body && !input.conversationId) return { ok: false, error: "Write something first." };
  const ch = await channelInfo(me.companyId, input.channelId, me.id);
  if (!ch) return { ok: false, error: "Channel not found." };
  if (!ch.isMember) return { ok: false, error: "Join this channel to post in it." };
  if (ch.kind === "channel" && ch.permPost === "admins" && !ch.isChannelAdmin && !isAdminRole(me.role)) {
    return { ok: false, error: "Only admins can send messages in this channel." };
  }
  const refused = await cannotWrite(me, ch.id);
  if (refused) return { ok: false, error: refused };

  let parentId: string | null = null;
  if (input.parentId) {
    const p = await q<{ id: string; parent_id: string | null }>(sql`
      select id, parent_id from connect.internal_message where id = ${input.parentId} and channel_id = ${ch.id}
    `);
    if (!p[0]) return { ok: false, error: "That thread is gone." };
    parentId = p[0].parent_id ?? p[0].id; // a reply to a reply joins the same thread
  }

  let conversationId: string | null = null;
  if (input.conversationId) {
    const c = await q<{ id: string }>(sql`
      select cv.id from connect.conversation cv join connect.contact ct on ct.id = cv.contact_id
      where cv.id = ${input.conversationId} and ct.company_id = ${me.companyId}
    `);
    if (!c[0]) return { ok: false, error: "That conversation is not in this company." };
    // Sharing lets the channel open the chat, so only someone who may open it shares it.
    if (!(await mayReadChat(getDb(), me, c[0].id))) return { ok: false, error: NOT_VISIBLE };
    if (!(await linkAllowed(ch, me.companyId))) return { ok: false, error: "A customer conversation cannot be shared with someone from another company." };
    conversationId = c[0].id;
  }

  const id = createId();
  const mentions = await mentionsIn(me.companyId, body);
  await getDb().execute(sql`
    insert into connect.internal_message (id, channel_id, author_member_id, body, parent_id, also_in_channel, conversation_id, mentions)
    values (${id}, ${ch.id}, ${me.id}, ${body}, ${parentId}, ${!!(parentId && input.alsoInChannel)}, ${conversationId},
      ${mentions.length ? JSON.stringify(mentions) : null}::jsonb)
  `);
  if (!me.loginAs) await markRead(ch.id, me.id);
  revalidatePath("/internal", "layout");
  return { ok: true, id };
}

/**
 * Send a message that carries files — images or documents, WhatsApp-group
 * style, with an optional caption. The bytes go to the FILES R2 bucket; the
 * metadata rows are what the timeline renders and the serve route authorises.
 *
 * A server action (not a route) so it shares postMessage's guards and the 20 MB
 * body cap in next.config.ts. The same channel / permission / parent / linked-
 * conversation checks as postMessage run here too: everything exported from a
 * "use server" module is a POST endpoint anyone signed in can reach.
 */
export async function postAttachmentMessage(
  formData: FormData
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };

  const channelId = String(formData.get("channelId") ?? "");
  const body = String(formData.get("body") ?? "").trim().slice(0, 4000);
  const parentIdIn = String(formData.get("parentId") ?? "") || null;
  const alsoInChannel = String(formData.get("alsoInChannel") ?? "") === "1";
  const conversationIdIn = String(formData.get("conversationId") ?? "") || null;
  // File, not just Blob: we need the name. Drop empty parts a browser may add.
  const files = formData.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);

  if (files.length === 0) return { ok: false, error: "Attach a file first." };
  if (files.length > MAX_ATTACHMENTS) return { ok: false, error: `Up to ${MAX_ATTACHMENTS} files at once.` };
  let total = 0;
  for (const f of files) {
    if (f.size > MAX_FILE_BYTES) {
      return { ok: false, error: `${f.name || "A file"} is too large. Max ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB per file.` };
    }
    total += f.size;
  }
  if (total > MAX_TOTAL_BYTES) return { ok: false, error: "Those files are too large together. Send fewer at a time." };

  const ch = await channelInfo(me.companyId, channelId, me.id);
  if (!ch) return { ok: false, error: "Channel not found." };
  if (!ch.isMember) return { ok: false, error: "Join this channel to post in it." };
  if (ch.kind === "channel" && ch.permPost === "admins" && !ch.isChannelAdmin && !isAdminRole(me.role)) {
    return { ok: false, error: "Only admins can send messages in this channel." };
  }
  const refused = await cannotWrite(me, ch.id);
  if (refused) return { ok: false, error: refused };

  let parentId: string | null = null;
  if (parentIdIn) {
    const p = await q<{ id: string; parent_id: string | null }>(sql`
      select id, parent_id from connect.internal_message where id = ${parentIdIn} and channel_id = ${ch.id}
    `);
    if (!p[0]) return { ok: false, error: "That thread is gone." };
    parentId = p[0].parent_id ?? p[0].id;
  }

  let conversationId: string | null = null;
  if (conversationIdIn) {
    const c = await q<{ id: string }>(sql`
      select cv.id from connect.conversation cv join connect.contact ct on ct.id = cv.contact_id
      where cv.id = ${conversationIdIn} and ct.company_id = ${me.companyId}
    `);
    if (!c[0]) return { ok: false, error: "That conversation is not in this company." };
    // Sharing lets the channel open the chat, so only someone who may open it shares it.
    if (!(await mayReadChat(getDb(), me, c[0].id))) return { ok: false, error: NOT_VISIBLE };
    if (!(await linkAllowed(ch, me.companyId))) return { ok: false, error: "A customer conversation cannot be shared with someone from another company." };
    conversationId = c[0].id;
  }

  const bucket = getCloudflareContext().env.FILES;
  if (!bucket) return { ok: false, error: "File storage is not set up on this server." };

  // Image pixel sizes from the browser, aligned to the files order, so the
  // timeline can reserve the right space. Missing/garbled => nulls, never a throw.
  let dims: ({ w: number; h: number } | null)[] = [];
  try {
    const parsed: unknown = JSON.parse(String(formData.get("dims") ?? "[]"));
    if (Array.isArray(parsed)) dims = parsed as ({ w: number; h: number } | null)[];
  } catch {
    dims = [];
  }

  const messageId = createId();
  type Prepared = { id: string; key: string; kind: string; name: string; mime: string; size: number; width: number | null; height: number | null };
  const prepared: Prepared[] = [];
  const uploadedKeys: string[] = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const id = createId();
      const key = `internal/${me.companyId}/${ch.id}/${id}`;
      const mime = f.type || "application/octet-stream";
      await bucket.put(key, await f.arrayBuffer(), { httpMetadata: { contentType: mime } });
      uploadedKeys.push(key);
      const d = dims[i] && typeof dims[i] === "object" ? dims[i] : null;
      prepared.push({
        id,
        key,
        kind: kindFor(mime),
        name: (f.name || "file").slice(0, 200),
        mime,
        size: f.size,
        width: d?.w ?? null,
        height: d?.h ?? null,
      });
    }

    const mentions = await mentionsIn(me.companyId, body);
    await getDb().transaction(async (tx) => {
      await tx.execute(sql`
        insert into connect.internal_message (id, channel_id, author_member_id, body, parent_id, also_in_channel, conversation_id, mentions)
        values (${messageId}, ${ch.id}, ${me.id}, ${body}, ${parentId}, ${!!(parentId && alsoInChannel)}, ${conversationId},
          ${mentions.length ? JSON.stringify(mentions) : null}::jsonb)
      `);
      for (const a of prepared) {
        await tx.execute(sql`
          insert into connect.internal_attachment (id, message_id, channel_id, company_id, kind, r2_key, name, mime, size, width, height)
          values (${a.id}, ${messageId}, ${ch.id}, ${me.companyId}, ${a.kind}, ${a.key}, ${a.name}, ${a.mime}, ${a.size}, ${a.width}, ${a.height})
        `);
      }
    });
  } catch (e) {
    // Best effort: drop whatever bytes we uploaded before the failure, so a
    // failed send leaves no orphan objects in the bucket.
    if (uploadedKeys.length) await bucket.delete(uploadedKeys).catch(() => {});
    console.error("[internal] attachment send failed:", e);
    return { ok: false, error: "Could not send the attachment. Try again." };
  }

  if (!me.loginAs) await markRead(ch.id, me.id);
  revalidatePath("/internal", "layout");
  return { ok: true, id: messageId };
}

type Access = "open" | "approval";
type Who = "all" | "admins";
const cleanAccess = (a: unknown): Access => (a === "approval" ? "approval" : "open");
const cleanWho = (w: unknown): Who => (w === "all" ? "all" : "admins");
type Result = { ok: boolean; error?: string };
type Me = { companyId: string; id: string; role: string };

/** A line in "Member changes". */
async function logEvent(channelId: string, actorId: string | null, action: string, targetId?: string | null, detail?: string | null) {
  await getDb()
    .execute(sql`
      insert into connect.internal_channel_event (id, channel_id, actor_member_id, action, target_member_id, detail)
      values (${createId()}, ${channelId}, ${actorId}, ${action}, ${targetId ?? null}, ${detail ?? null})
    `)
    .catch((e) => console.warn("[internal] event not logged:", e));
}

/**
 * What I may do in a channel. Company admins and the channel's admins manage
 * it (members, permissions, delete); members may also edit its info or add
 * people when the channel's permissions allow it, like a WhatsApp group.
 */
async function rights(me: Me, id: string) {
  const r = await q<{ id: string; name: string; perm_edit: string; perm_add: string; perm_post: string; my_role: string | null; my_state: string | null }>(sql`
    select c.id, c.name, c.perm_edit, c.perm_add, c.perm_post, x.role as my_role, x.state as my_state
    from connect.internal_channel c
    left join connect.internal_channel_member x on x.channel_id = c.id and x.member_id = ${me.id}
    where c.id = ${id} and c.company_id = ${me.companyId} and c.kind = 'channel'
  `);
  const ch = r[0];
  if (!ch) return null;
  const member = ch.my_state === "member";
  const manage = isAdminRole(me.role) || (member && ch.my_role === "admin");
  return {
    ch,
    member,
    manage,
    edit: manage || (member && ch.perm_edit === "all"),
    add: manage || (member && ch.perm_add === "all"),
  };
}
const NO_RIGHT = "Only an admin of this channel, or a company admin, can do that.";

/**
 * Make a channel. Whoever makes it is its admin; `memberIds` are added as
 * members (colleagues in this company only).
 */
export async function createChannel(
  name: string,
  topic: string,
  access: Access = "open",
  memberIds: string[] = []
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const clean = slug(name);
  if (!name.trim()) return { ok: false, error: "Give the channel a name." };
  const dup = await q<{ id: string }>(sql`
    select id from connect.internal_channel where company_id = ${me.companyId} and kind = 'channel' and name = ${clean}
  `);
  if (dup[0]) return { ok: false, error: `#${clean} already exists.` };
  const id = createId();
  const others = await reviewPeople(me, [...new Set(memberIds)].filter((m) => m && m !== me.id).slice(0, 500));
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`
      insert into connect.internal_channel (id, company_id, kind, name, topic, created_by_member_id, access, settled)
      values (${id}, ${me.companyId}, 'channel', ${clean}, ${topic.trim().slice(0, 1000) || null}, ${me.id}, ${cleanAccess(access)}, 2)
    `);
    await tx.execute(sql`
      insert into connect.internal_channel_member (channel_id, member_id, state, role, last_read_at)
      values (${id}, ${me.id}, 'member', 'admin', now())
    `);
    if (others.length) {
      await tx.execute(sql`
        insert into connect.internal_channel_member (channel_id, member_id, state, role)
        select ${id}, m.id, 'member', 'member' from connect.member m
        where m.company_id = ${me.companyId} and m.active = true and m.status = 'active' and m.id in ${sql`(${sql.join(others.map((o) => sql`${o}`), sql`, `)})`}
        on conflict (channel_id, member_id) do nothing
      `);
    }
  });
  await logEvent(id, me.id, "created");
  for (const o of others) await logEvent(id, me.id, "added", o);
  revalidatePath("/internal", "layout");
  return { ok: true, id };
}

/** Name and description (and, for managers, who can join). */
export async function updateChannel(id: string, name: string, topic: string, access?: Access): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  if (!name.trim()) return { ok: false, error: "Give the channel a name." };
  const r = await rights(me, id);
  if (!r) return { ok: false, error: "Channel not found." };
  if (!r.edit) return { ok: false, error: "Only admins can edit this channel's info." };
  if (access && !r.manage) return { ok: false, error: NO_RIGHT };
  const clean = slug(name);
  const dup = await q<{ id: string }>(sql`
    select id from connect.internal_channel
    where company_id = ${me.companyId} and kind = 'channel' and name = ${clean} and id <> ${id}
  `);
  if (dup[0]) return { ok: false, error: `#${clean} already exists.` };
  const prev = await q<{ name: string; topic: string | null }>(sql`select name, topic from connect.internal_channel where id = ${id}`);
  const desc = topic.trim().slice(0, 1000) || null;
  await getDb().execute(sql`
    update connect.internal_channel
    set name = ${clean}, topic = ${desc}
      ${access ? sql`, access = ${cleanAccess(access)}` : sql``}
    where id = ${id}
  `);
  if (prev[0] && prev[0].name !== clean) await logEvent(id, me.id, "renamed", null, clean);
  if (prev[0] && (prev[0].topic ?? null) !== desc) await logEvent(id, me.id, "described");
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/** The channel's photo: a small JPEG data URL from the browser, or null to remove it. */
export async function setChannelIcon(id: string, dataUrl: string | null): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const r = await rights(me, id);
  if (!r) return { ok: false, error: "Channel not found." };
  if (!r.edit) return { ok: false, error: "Only admins can change this channel's photo." };
  if (dataUrl && (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl) || dataUrl.length > 300_000)) {
    return { ok: false, error: "That photo could not be used. Try a smaller picture." };
  }
  await getDb().execute(sql`update connect.internal_channel set icon = ${dataUrl} where id = ${id}`);
  await logEvent(id, me.id, dataUrl ? "photo" : "photo_removed");
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/** Group permissions: who may edit the info, post, add people; whether joining needs approval. */
export async function setChannelPermissions(
  id: string,
  p: { edit?: Who; post?: Who; add?: Who; approval?: boolean }
): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const r = await rights(me, id);
  if (!r) return { ok: false, error: "Channel not found." };
  if (!r.manage) return { ok: false, error: NO_RIGHT };
  await getDb().execute(sql`
    update connect.internal_channel set
      perm_edit = ${p.edit ? cleanWho(p.edit) : sql`perm_edit`},
      perm_post = ${p.post ? cleanWho(p.post) : sql`perm_post`},
      perm_add = ${p.add ? cleanWho(p.add) : sql`perm_add`},
      access = ${p.approval === undefined ? sql`access` : p.approval ? "approval" : "open"}
    where id = ${id}
  `);
  await logEvent(id, me.id, "permissions", null, JSON.stringify(p));
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/** Mute (no unread count, no notifications) or unmute a channel for me. */
export async function setChannelMuted(id: string, muted: boolean): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  await getDb().execute(sql`
    update connect.internal_channel_member set muted = ${muted}
    where channel_id = ${id} and member_id = ${me.id}
  `);
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/**
 * Delete a channel with its messages and read markers. The last channel stays:
 * a company with none gets the default set made again on its next visit
 * (data.ts ensureInternal), which would look like the delete did not happen.
 */
export async function deleteChannel(id: string): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const r = await rights(me, id);
  if (!r) return { ok: false, error: "Channel not found." };
  if (!r.manage) return { ok: false, error: NO_RIGHT };
  const n = await q<{ n: number }>(sql`
    select count(*)::int as n from connect.internal_channel where company_id = ${me.companyId} and kind = 'channel'
  `);
  if ((n[0]?.n ?? 0) <= 1) return { ok: false, error: "Keep at least one channel." };
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`delete from connect.internal_message where channel_id = ${id}`);
    await tx.execute(sql`delete from connect.internal_channel_member where channel_id = ${id}`);
    await tx.execute(sql`delete from connect.internal_channel_event where channel_id = ${id}`);
    await tx.execute(sql`delete from connect.internal_channel where id = ${id} and company_id = ${me.companyId}`);
  });
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/**
 * Join a channel: straight in when it is open (or for a company admin);
 * otherwise a request that a channel admin approves.
 */
export async function joinChannel(id: string): Promise<{ ok: boolean; state?: "member" | "pending"; error?: string }> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const ch = await channelInfo(me.companyId, id, me.id);
  if (!ch || ch.kind !== "channel") return { ok: false, error: "Channel not found." };
  if (ch.isMember) return { ok: true, state: "member" };
  const direct = ch.access === "open" || isAdminRole(me.role);
  await getDb().execute(sql`
    insert into connect.internal_channel_member (channel_id, member_id, state, role, requested_at, last_read_at)
    values (${id}, ${me.id}, ${direct ? "member" : "pending"}, 'member', now(), ${direct ? sql`now()` : sql`null`})
    on conflict (channel_id, member_id) do update set state = excluded.state, requested_at = now()
  `);
  await logEvent(id, me.id, direct ? "joined" : "requested");
  revalidatePath("/internal", "layout");
  return { ok: true, state: direct ? "member" : "pending" };
}

/** Withdraw my request to join. */
export async function cancelJoinRequest(id: string): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  await getDb().execute(sql`
    delete from connect.internal_channel_member where channel_id = ${id} and member_id = ${me.id} and state = 'pending'
  `);
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/** Leave a channel (not a DM). */
export async function leaveChannel(id: string): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const r = await rights(me, id);
  if (!r) return { ok: false, error: "Channel not found." };
  await getDb().execute(sql`delete from connect.internal_channel_member where channel_id = ${id} and member_id = ${me.id}`);
  await logEvent(id, me.id, "left");
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/** Approve or decline a request to join. */
export async function decideJoinRequest(id: string, memberId: string, approve: boolean): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const r = await rights(me, id);
  if (!r) return { ok: false, error: "Channel not found." };
  if (!r.manage) return { ok: false, error: NO_RIGHT };
  if (!(await reviewPeople(me, [memberId])).length) return { ok: false, error: "Colleague not found." };
  await getDb().execute(
    approve
      ? sql`update connect.internal_channel_member set state = 'member', joined_at = now()
            where channel_id = ${id} and member_id = ${memberId} and state = 'pending'`
      : sql`delete from connect.internal_channel_member where channel_id = ${id} and member_id = ${memberId} and state = 'pending'`
  );
  await logEvent(id, me.id, approve ? "approved" : "declined", memberId);
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/** Add colleagues to a channel (a pending request among them is approved). */
export async function addChannelMembers(id: string, memberIds: string[]): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const r = await rights(me, id);
  if (!r) return { ok: false, error: "Channel not found." };
  if (!r.add) return { ok: false, error: "Only admins can add people to this channel." };
  const ids = await reviewPeople(me, [...new Set(memberIds)].filter(Boolean).slice(0, 500));
  if (!ids.length) return { ok: true };
  await getDb().execute(sql`
    insert into connect.internal_channel_member (channel_id, member_id, state, role)
    select ${id}, m.id, 'member', 'member' from connect.member m
    where m.company_id = ${me.companyId} and m.active = true and m.status = 'active' and m.id in ${sql`(${sql.join(ids.map((x) => sql`${x}`), sql`, `)})`}
    on conflict (channel_id, member_id) do update set state = 'member'
  `);
  for (const x of ids) await logEvent(id, me.id, "added", x);
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/** Take someone out of a channel. */
export async function removeChannelMember(id: string, memberId: string): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const r = await rights(me, id);
  if (!r) return { ok: false, error: "Channel not found." };
  if (!r.manage) return { ok: false, error: NO_RIGHT };
  if (!(await reviewPeople(me, [memberId])).length) return { ok: false, error: "Colleague not found." };
  await getDb().execute(sql`delete from connect.internal_channel_member where channel_id = ${id} and member_id = ${memberId}`);
  await logEvent(id, me.id, "removed", memberId);
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/** Make a member an admin of the channel, or back to a member. */
export async function setChannelRole(id: string, memberId: string, role: "admin" | "member"): Promise<Result> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  const r = await rights(me, id);
  if (!r) return { ok: false, error: "Channel not found." };
  if (!r.manage) return { ok: false, error: NO_RIGHT };
  if (!(await reviewPeople(me, [memberId])).length) return { ok: false, error: "Colleague not found." };
  await getDb().execute(sql`
    update connect.internal_channel_member set role = ${role === "admin" ? "admin" : "member"}
    where channel_id = ${id} and member_id = ${memberId} and state = 'member'
  `);
  await logEvent(id, me.id, role === "admin" ? "made_admin" : "removed_admin", memberId);
  revalidatePath("/internal", "layout");
  return { ok: true };
}

/** The DM between me and a colleague of any company — created on first use, one per pair. */
export async function openDm(otherId: string): Promise<{ ok: boolean; id?: string; error?: string }> {
  const me = await ctx();
  if (!me) return { ok: false, error: "Not signed in." };
  if (otherId === me.id) return { ok: false, error: "Pick a colleague." };
  const other = await q<{ id: string; name: string; company_id: string; email: string; code: string | null }>(sql`
    select m.id, m.name, m.company_id, m.email, c.code from connect.member m
    left join connect.company c on c.id = m.company_id
    where m.id = ${otherId} and m.active = true and m.status = 'active' and ${shownPerson("m", me.companyId)}
  `);
  // lib/store-review.ts: the review account is not a colleague anyone can message;
  // it messages only its own company, and nobody outside the demo company messages into it.
  const found0 = other[0];
  const outside = found0 && found0.company_id !== me.companyId && (reviewOnly(me) !== null || isReviewCode(found0.code));
  if (!found0 || isReviewEmail(found0.email) || outside) return { ok: false, error: "Colleague not found." };
  const key = dmKey(me.id, otherId);
  const home = dmHome(me, { id: otherId, companyId: other[0].company_id });
  const found = await q<{ id: string }>(sql`
    select id from connect.internal_channel where company_id = ${home} and dm_key = ${key}
  `);
  if (found[0]) return { ok: true, id: found[0].id };
  const id = createId();
  const db = getDb();
  await db.execute(sql`
    insert into connect.internal_channel (id, company_id, kind, name, dm_key, created_by_member_id)
    values (${id}, ${home}, 'dm', ${other[0].name}, ${key}, ${me.id})
    on conflict (company_id, dm_key) do nothing
  `);
  const row = await q<{ id: string }>(sql`
    select id from connect.internal_channel where company_id = ${home} and dm_key = ${key}
  `);
  const cid = row[0]?.id ?? id;
  await db.execute(sql`
    insert into connect.internal_channel_member (channel_id, member_id) values (${cid}, ${me.id}), (${cid}, ${otherId})
    on conflict do nothing
  `);
  revalidatePath("/internal", "layout");
  return { ok: true, id: cid };
}

export type DirectoryPerson = {
  id: string;
  name: string;
  phone: string | null;
  title: string | null;
  dept: string | null;
  company: string;
  sameCompany: boolean;
};

/**
 * Everyone active in every company, for starting a DM: name, phone, position,
 * department and company (owner decision 2026-12-18). Matches any of those
 * words; with no text it lists the first 40 by name. Only for people who have
 * the Internal module, since a server action is reachable by any signed-in member.
 * The store review account finds its own (demo) company only, and nobody else
 * finds the demo company's people from outside it (lib/store-review.ts).
 */
export async function searchPeople(text: string): Promise<DirectoryPerson[]> {
  const me = await ctx();
  if (!me) return [];
  if (!(await myModules()).includes("internal")) return [];
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
  const { email: review, companyCode: demo } = storeReview();
  const only = reviewOnly(me);
  const match = words.map(
    (w) => sql`and (lower(m.name) like ${"%" + w + "%"} or coalesce(m.phone, '') like ${"%" + w + "%"} or lower(coalesce(m.title, '')) like ${"%" + w + "%"} or lower(coalesce(d.name, '')) like ${"%" + w + "%"} or lower(c.name) like ${"%" + w + "%"})`
  );
  const r = await q<{ id: string; name: string; phone: string | null; title: string | null; dept: string | null; company: string; company_id: string }>(sql`
    select m.id, m.name, m.phone, m.title, d.name as dept, c.name as company, m.company_id
    from connect.member m
    join connect.company c on c.id = m.company_id
    left join connect.department d on d.id = m.department_id
    where m.active = true and m.status = 'active' and m.id <> ${me.id} and (${review} = '' or lower(trim(m.email)) <> ${review})
      and (${demo} = '' or m.company_id = ${me.companyId} or upper(trim(coalesce(c.code, ''))) <> ${demo})
      and ${shownPerson("m", me.companyId)} ${only ? sql`and m.company_id = ${only}` : sql``} ${sql.join(match, sql` `)}
    order by m.name
    limit 40
  `);
  return r.map((x) => ({ id: x.id, name: x.name, phone: x.phone, title: x.title, dept: x.dept, company: x.company, sameCompany: x.company_id === me.companyId }));
}

/** Customer conversations to link into a message, by name, phone or order ref: only chats the person may open. */
export async function findConversations(text: string): Promise<{ id: string; name: string; phone: string; orderRef: string | null }[]> {
  const me = await getCurrentMember();
  if (!me || !(await myModules()).includes("internal")) return [];
  const t = text.trim();
  if (t.length < 2) return [];
  const like = `%${t}%`;
  const digits = t.replace(/\D/g, "");
  const r = await q<{ id: string; name: string | null; phone: string; ref: string | null }>(sql`
    select distinct on (ct.id) cv.id, ct.name, ct.phone, ct.attributes->>'ref_1' as ref
    from connect.conversation cv join connect.contact ct on ct.id = cv.contact_id
    where ct.company_id = ${me.companyId}
      and cv.id in ${await readableChatIds(getDb(), me)}
      and (ct.name ilike ${like} or ct.attributes->>'ref_1' ilike ${like} ${digits.length >= 3 ? sql`or ct.phone like ${`%${digits}%`}` : sql``})
    order by ct.id, cv.last_message_at desc nulls last
    limit 8
  `);
  return r.map((x) => ({ id: x.id, name: x.name || x.phone, phone: x.phone, orderRef: x.ref }));
}

export async function markChannelRead(channelId: string): Promise<void> {
  const me = await ctx();
  // Logged in as somebody else (lib/login-as.ts): they have not read it.
  if (!me || me.loginAs) return;
  const ch = await channelInfo(me.companyId, channelId, me.id);
  if (ch) await markRead(ch.id, me.id);
}
