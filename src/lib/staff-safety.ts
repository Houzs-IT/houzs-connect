// Team chat safety: the chat rules a person agrees to before their first message,
// reports of a message, a person or an AI answer, and blocking a person in
// one-to-one chat. People are kept by email, so one person with a row in two
// companies is one person here.
//
// No next/* imports, so scripts/smoke-staff-safety.mjs runs it.

import { createId } from "@paralleldrive/cuid2";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { reviewOnly, shownPerson } from "@/lib/store-review";

export const REPORT_REASONS = ["rude", "sexual", "not_work", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** New reports one person may send in an hour. */
export const REPORTS_PER_HOUR = 10;

export const NOT_AGREED = "Before your first message, open Team chat, send it there and agree to the chat rules.";
export const YOU_BLOCKED = "You blocked this person. Unblock them to send a message.";
export const CANNOT_SEND = "You cannot send messages to this person.";

export type Person = { id: string; email: string; companyId: string };

const rows = async <T,>(db: DB, s: SQL) => (await db.execute(s)) as unknown as T[];
const mail = (email: string) => email.trim().toLowerCase();

export async function rulesAgreed(db: DB, email: string): Promise<boolean> {
  const r = await rows(db, sql`select 1 from connect.staff_rules_agreed where email = ${mail(email)} and ${bypassReadCache()}`);
  return r.length > 0;
}

export async function agreeRules(db: DB, email: string): Promise<void> {
  await db.execute(sql`insert into connect.staff_rules_agreed (email) values (${mail(email)}) on conflict (email) do nothing`);
}

/** SQL: `channelId` is a one-to-one chat with a person `meId` has blocked. */
export const blockedDm = (channelId: SQLWrapper | string, meId: string): SQL => sql`exists (
  select 1 from connect.internal_channel bc
  join connect.internal_channel_member bx on bx.channel_id = bc.id and bx.member_id <> ${meId}
  join connect.member bo on bo.id = bx.member_id
  join connect.member bme on bme.id = ${meId}
  join connect.staff_block sb on sb.blocker_email = lower(trim(bme.email)) and sb.blocked_email = lower(trim(bo.email))
  where bc.id = ${channelId} and bc.kind = 'dm')`;

/** The other person of a one-to-one chat I am in; null for anything else. */
async function dmOther(db: DB, meId: string, channelId: string) {
  const r = await rows<{ id: string; email: string; company_id: string }>(db, sql`
    select o.id, o.email, o.company_id
    from connect.internal_channel c
    join connect.internal_channel_member mine on mine.channel_id = c.id and mine.member_id = ${meId}
    join connect.internal_channel_member x on x.channel_id = c.id and x.member_id <> ${meId}
    join connect.member o on o.id = x.member_id
    where c.id = ${channelId} and c.kind = 'dm'
  `);
  return r[0] ?? null;
}

/** Who blocked whom in this one-to-one chat. Both false for a channel. */
export async function dmBlock(db: DB, me: Person, channelId: string): Promise<{ byMe: boolean; byThem: boolean }> {
  const other = await dmOther(db, me.id, channelId);
  if (!other) return { byMe: false, byThem: false };
  const r = await rows<{ blocker_email: string }>(db, sql`
    select blocker_email from connect.staff_block
    where ((blocker_email = ${mail(me.email)} and blocked_email = ${mail(other.email)})
        or (blocker_email = ${mail(other.email)} and blocked_email = ${mail(me.email)}))
      and ${bypassReadCache()}
  `);
  return { byMe: r.some((x) => x.blocker_email === mail(me.email)), byThem: r.some((x) => x.blocker_email === mail(other.email)) };
}

/** Block or unblock the other person of a one-to-one chat. False when it is not one of mine. */
export async function setDmBlock(db: DB, me: Person, channelId: string, blocked: boolean): Promise<boolean> {
  const other = await dmOther(db, me.id, channelId);
  if (!other) return false;
  if (blocked) {
    await db.execute(sql`
      insert into connect.staff_block (blocker_email, blocked_email) values (${mail(me.email)}, ${mail(other.email)})
      on conflict (blocker_email, blocked_email) do nothing
    `);
  } else {
    await db.execute(sql`delete from connect.staff_block where blocker_email = ${mail(me.email)} and blocked_email = ${mail(other.email)}`);
  }
  return true;
}

export type ReportTarget = {
  kind: "message" | "person" | "ai";
  /** What this report is about: one open report per reporter, kind and target. */
  target: string;
  reported: { id: string; email: string; companyId: string } | null;
  channelId: string | null;
  messageId: string | null;
  excerpt: string;
};

/**
 * The target of a report about a message or a person in Team chat, read from
 * what the reporter can really see: a message in a channel they are in or a
 * one-to-one chat of theirs, written by someone else; or the other person of a
 * one-to-one chat. Null otherwise. The reported person is never taken from the
 * browser.
 */
export async function teamTarget(
  db: DB,
  me: Person,
  input: { what: "message" | "person"; messageId?: string | null; channelId?: string | null }
): Promise<ReportTarget | null> {
  if (input.messageId) {
    const r = await rows<{ id: string; channel_id: string; body: string; files: string | null; author: string; email: string; company_id: string }>(db, sql`
      select m.id, m.channel_id, m.body, m.author_member_id as author, a.email, a.company_id,
        (select string_agg(f.name, ', ') from connect.internal_attachment f where f.message_id = m.id) as files
      from connect.internal_message m
      join connect.internal_channel c on c.id = m.channel_id and (c.company_id = ${me.companyId} or c.kind = 'dm')
      join connect.internal_channel_member x on x.channel_id = c.id and x.member_id = ${me.id} and (c.kind = 'dm' or x.state = 'member')
      join connect.member a on a.id = m.author_member_id
      where m.id = ${input.messageId}
    `);
    const m = r[0];
    if (!m || mail(m.email) === mail(me.email)) return null;
    return {
      kind: input.what,
      target: input.what === "message" ? m.id : mail(m.email),
      reported: { id: m.author, email: mail(m.email), companyId: m.company_id },
      channelId: m.channel_id,
      messageId: m.id,
      excerpt: [m.body, m.files && `[${m.files}]`].filter(Boolean).join(" ").slice(0, 500),
    };
  }
  if (input.what !== "person" || !input.channelId) return null;
  const other = await dmOther(db, me.id, input.channelId);
  if (!other) return null;
  return {
    kind: "person",
    target: mail(other.email),
    reported: { id: other.id, email: mail(other.email), companyId: other.company_id },
    channelId: input.channelId,
    messageId: null,
    excerpt: "",
  };
}

/**
 * Store a report. Sending the same one again while it is still open adds
 * nothing and still answers "ok". "limit" when this person has sent too many.
 */
export async function saveReport(db: DB, me: Person, t: ReportTarget, reason: ReportReason, note: string): Promise<"ok" | "limit"> {
  const email = mail(me.email);
  const [same] = await rows(db, sql`
    select 1 from connect.staff_report
    where reporter_email = ${email} and kind = ${t.kind} and target = ${t.target} and done_at is null and ${bypassReadCache()}
  `);
  if (same) return "ok";
  const [recent] = await rows<{ n: number }>(db, sql`
    select count(*)::int as n from connect.staff_report
    where reporter_email = ${email} and created_at > now() - interval '1 hour' and ${bypassReadCache()}
  `);
  if (Number(recent?.n ?? 0) >= REPORTS_PER_HOUR) return "limit";
  await db.execute(sql`
    insert into connect.staff_report
      (id, company_id, reporter_member_id, reporter_email, reported_member_id, reported_email, reported_company_id,
       kind, target, channel_id, message_id, excerpt, reason, note)
    values (${createId()}, ${me.companyId}, ${me.id}, ${email}, ${t.reported?.id ?? null}, ${t.reported?.email ?? null}, ${t.reported?.companyId ?? null},
      ${t.kind}, ${t.target}, ${t.channelId}, ${t.messageId}, ${t.excerpt.slice(0, 500)}, ${reason}, ${note.trim().slice(0, 500) || null})
    on conflict (reporter_email, kind, target) where done_at is null do nothing
  `);
  return "ok";
}

/**
 * SQL: the reports `me` may act on. Their company's (sent from it, or about one
 * of its people), never one about themselves. The store review account: only
 * those sent from its own company, so no other company's reporter is named.
 */
const forManager = (me: Person) => sql`${
  reviewOnly(me) ? sql`r.company_id = ${me.companyId}` : sql`(r.company_id = ${me.companyId} or r.reported_company_id = ${me.companyId})`
} and coalesce(r.reported_email, '') <> ${mail(me.email)}`;

export type ReportRow = {
  id: string;
  kind: "message" | "person" | "ai";
  reason: ReportReason;
  note: string | null;
  excerpt: string;
  reporter: string | null;
  reported: string | null;
  channel: string | null;
  at: string;
  done: boolean;
};

/** Open reports first, then the latest closed ones. Only call for someone who manages users. */
export async function listReports(db: DB, me: Person): Promise<ReportRow[]> {
  const r = await rows<Omit<ReportRow, "at" | "done"> & { created_at: string; done_at: string | null }>(db, sql`
    select r.id, r.kind, r.reason, r.note, r.excerpt, a.name as reporter, b.name as reported,
      case when c.kind = 'channel' then c.name end as channel, r.created_at, r.done_at
    from connect.staff_report r
    left join connect.member a on a.id = r.reporter_member_id and ${shownPerson("a", sql`r.company_id`)}
    left join connect.member b on b.id = r.reported_member_id and ${shownPerson("b", sql`r.company_id`)}
    left join connect.internal_channel c on c.id = r.channel_id
    where ${forManager(me)} and ${bypassReadCache()}
    order by (r.done_at is null) desc, r.created_at desc
    limit 100
  `);
  return r.map(({ created_at, done_at, ...x }) => ({ ...x, at: new Date(created_at).toISOString(), done: done_at !== null }));
}

export async function closeReport(db: DB, me: Person, id: string): Promise<void> {
  await db.execute(sql`update connect.staff_report r set done_at = now(), done_by_member_id = ${me.id} where r.id = ${id} and r.done_at is null and ${forManager(me)}`);
}

/** For the bell: open reports for this manager, newer than `since` (all of them when null). */
export function openReportsQuery(me: Person, since: string | null): SQL {
  return sql`
    select r.id, r.created_at from connect.staff_report r
    where r.done_at is null and ${forManager(me)} ${since ? sql`and r.created_at > ${since}::timestamptz` : sql``}
    order by r.created_at desc limit 5
  `;
}
