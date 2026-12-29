import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { notReviewer, requestScope } from "@/lib/access-requests";
import { ensureSettingsExtras } from "@/db/ensure-settings-extras";
import { mayOpenOthers, nobodysChatForMe, stillActive, type ChatViewer } from "@/lib/chat-recipients";
import { failedCalls } from "@/lib/automation/sync-failures";
import { REMIND_AFTER_DAYS, SLA_MINUTES, SYNC_FAILED_DAYS } from "@/lib/sla";
import { notAutoReply } from "@/lib/waiting";
import { ensureInternalTables } from "@/db/ensure-internal";
import { blockedDm, openReportsQuery } from "@/lib/staff-safety";
import { shownChat, shownPerson } from "@/lib/store-review";

/*
  What can reach a person, and their choice per kind (connect.notification_pref,
  migration 0014). Browser alerts are shown by the open app (NotifyPoller). Nothing is
  emailed; the table's email column is kept but no screen offers it.
*/

export const NOTIFY_KINDS = ["newMessage", "sla", "mention", "accessRequest", "failedSend", "syncFailed", "noReply", "followUp"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
export type Prefs = Record<NotifyKind, { browser: boolean; email: boolean }>;

export async function loadPrefs(memberId: string): Promise<Prefs> {
  const prefs = Object.fromEntries(NOTIFY_KINDS.map((k) => [k, { browser: true, email: false }])) as Prefs;
  try {
    const db = getDb();
    await ensureSettingsExtras(db);
    const rows = (await db.execute(sql`
      select kind, browser, email from connect.notification_pref where member_id = ${memberId}
    `)) as unknown as { kind: string; browser: boolean; email: boolean }[];
    for (const r of rows) if (r.kind in prefs) prefs[r.kind as NotifyKind] = { browser: r.browser, email: r.email };
  } catch {
    // No table yet: everything on in the browser, nothing by email.
  }
  return prefs;
}

const ALERT_WORDS: Record<string, string> = {
  wait: "Customers are waiting too long for a reply",
  mywait: "Your chats are waiting too long for your reply",
  mood: "Many unhappy messages today",
  complainer: "A customer keeps complaining",
};

export type Notice = {
  kind: NotifyKind | "brief" | "report";
  title: string;
  body: string;
  href: string;
  /** ISO, UTC: safe to compare as text. */
  at: string;
  /** Who it is about, without the words a browser alert puts in the title. */
  name?: string;
  /** sla and noReply: when the customer wrote, ISO. */
  since?: string;
  /** sla and noReply: whose chat it is, when it is not the reader's own. */
  note?: string;
  /** brief: an urgent alert, not the morning brief. */
  alert?: boolean;
};

/**
 * Rows of one kind the bell reads. It counts what is still to do, so it needs them all;
 * from 100 the number reads "99+". A browser alert shows 5 at most.
 */
export const BELL_ROWS = 100;

type FailedRow = {
  conversation_id: string;
  name: string | null;
  phone: string;
  reason: string | null;
  at: string;
  sent_by_member_id: string | null;
  assigned_agent_id: string | null;
  company_id: string;
};

// Plain rows only, never a promise or a client: nothing tied to one request may
// be reused by another on a Worker.
let failureCache: { until: number; rows: FailedRow[] } | null = null;

async function recentFailures(read: () => Promise<FailedRow[]>): Promise<FailedRow[]> {
  if (failureCache && failureCache.until > Date.now()) return failureCache.rows;
  const rows = await read();
  failureCache = { until: Date.now() + 60_000, rows };
  return rows;
}

/** For the smoke test, which changes the rows between two reads. */
export function clearFailureCache(): void {
  failureCache = null;
}

/** One answer a flow could not hand over (lib/automation/sync-failures.ts), and whose it is. */
type SyncFailedRow = {
  conversation_id: string;
  name: string | null;
  phone: string;
  company_id: string;
  /** Who sent the flow, when a person did who still works here. */
  sender: string | null;
  /** The chat's agent, when they still work here. */
  assigned_agent_id: string | null;
  /** When the call was made. ISO, UTC. */
  at: string;
  erp: boolean;
};

// The bell's copy of them, kept the same way: plain rows, a minute, this isolate.
// `from` is where the kept read starts; a reader who looks further back reads again.
let syncCache: { until: number; from: string; rows: SyncFailedRow[] } | null = null;

async function recentSyncFailures(from: string, read: () => Promise<SyncFailedRow[]>): Promise<SyncFailedRow[]> {
  if (syncCache && syncCache.until > Date.now() && syncCache.from <= from) return syncCache.rows;
  const rows = await read();
  syncCache = { until: Date.now() + 60_000, from, rows };
  return rows;
}

/** For the smoke test, which changes the rows between two reads. */
export function clearSyncFailureCache(): void {
  syncCache = null;
}

/**
 * Everything that happened for this person since `since`: customer messages in
 * their chats (given to them, or nobody's and for them, lib/chat-recipients.ts),
 * those chats crossing the SLA, @mentions in
 * Internal, new access requests if they can approve them, messages WhatsApp did
 * not deliver, a customer's answer that a flow could not pass on to the ERP, and chats still
 * waiting REMIND_AFTER_DAYS for a staff reply, and my own "Remind me" reminders that are due.
 */
export async function noticesSince(
  me: ChatViewer,
  since: Date,
  opts: { approver: boolean; /** Gives the final approval of access requests. */ finalApprover?: boolean; /** Sees every access request, not only their department's. */ allRequests?: boolean; /** Approves AI Connector requests. */ aiAdmin?: boolean; /** Manages this company's users: told of open Team chat reports. */ userAdmin?: { email: string } | null; all?: boolean; /** Called when one kind could not be read; the rest still come back. */ onUnread?: () => void }
): Promise<Notice[]> {
  const db = getDb();
  const loaded = await loadPrefs(me.id);
  // The bell lists everything; the browser alerts follow the person's choices.
  const prefs = opts.all
    ? (Object.fromEntries(Object.keys(loaded).map((k) => [k, { browser: true, email: false }])) as Prefs)
    : loaded;
  const out: Notice[] = [];
  // A background read must never sit on the database: give up after 5 seconds
  // and (browser alerts) show nothing this time. SET LOCAL, so it ends with the transaction and
  // never reaches another request through the pool.
  const read = async <T,>(s: ReturnType<typeof sql>) =>
    (await db.transaction(async (tx) => {
      await tx.execute(sql`set local statement_timeout = '5s'`);
      return tx.execute(s);
    })) as unknown as T[];
  // Skipped, but never silently: the bell says part of the day could not be read.
  const skip = (e: unknown): never[] => {
    console.warn("NOTICE_QUERY_SKIPPED", (e as Error).message.slice(0, 200));
    opts.onUnread?.();
    return [];
  };
  const q = <T,>(s: ReturnType<typeof sql>): Promise<T[]> => read<T>(s).catch(skip);

  // Chats active since a moment (a little early: last_message_at is stamped by the
  // app, message times by the database). Keeps the per-chat reads to a few rows.
  const activeSince = (d: Date) => sql`cv.last_message_at > ${new Date(d.getTime() - 5 * 60_000).toISOString()}::timestamptz`;
  const approver = opts.approver;
  const max = opts.all ? BELL_ROWS : 5;

  if (prefs.newMessage.browser) {
    // One row per chat, its latest customer message. A chat nobody has leaves the
    // list once somebody takes it or answers it.
    const rows = await q<{ conversation_id: string; name: string | null; phone: string; body: string | null; created_at: string }>(sql`
      select cv.id as conversation_id, ct.name, ct.phone, w.body, w.created_at
      from connect.conversation cv
      join connect.contact ct on ct.id = cv.contact_id
      cross join lateral (
        select i.body, i.created_at from connect.message i
        where i.conversation_id = cv.id and i.direction = 'IN'
        order by i.created_at desc limit 1) w
      where ${activeSince(since)} and w.created_at > ${since.toISOString()}::timestamptz
        and (cv.assigned_agent_id = ${me.id}
          or (${nobodysChatForMe(me, approver)} and cv.status <> 'CLOSED'
            and not exists (select 1 from connect.message o where o.conversation_id = cv.id and o.direction = 'OUT' and not o.is_bot and o.created_at > w.created_at)))
      order by (cv.assigned_agent_id = ${me.id}) desc nulls last, w.created_at desc
      limit ${max}
    `);
    for (const r of rows) {
      out.push({ kind: "newMessage", title: r.name || r.phone, body: r.body ?? "", href: `/inbox/${r.conversation_id}`, at: String(r.created_at) });
    }
  }

  if (prefs.sla.browser) {
    // Chats whose last customer message is still unanswered and crossed a limit in
    // this window: at the limit whoever's chat it is, at twice the limit the next
    // person up (the assignee's manager; for a department's unclaimed chat, the desk).
    const lowest = new Date(since.getTime() - 2 * SLA_MINUTES * 60_000);
    const crossed = (times: number) => {
      const from = new Date(since.getTime() - times * SLA_MINUTES * 60_000);
      return sql`w.last_in between ${from.toISOString()}::timestamptz and now() - make_interval(mins => ${times * SLA_MINUTES})`;
    };
    const myStaffs = mayOpenOthers(me)
      ? sql`(cv.assigned_agent_id is not null and a.manager_id = ${me.id} and a.company_id = ${me.companyId} and ct.company_id = ${me.companyId} and ${stillActive(me.id)})`
      : sql`false`;
    const unclaimedElsewhere =
      approver && me.seeAll && me.inbox
        ? sql`(cv.assigned_agent_id is null and ct.company_id = ${me.companyId} and cv.assigned_department_id is not null
            and cv.assigned_department_id is distinct from ${me.departmentId}::text and ${stillActive(me.id)})`
        : sql`false`;
    const rows = await q<{ id: string; name: string | null; phone: string; last_in: string | Date; agent_name: string | null; second: boolean | null }>(sql`
      select cv.id, ct.name, ct.phone, w.last_in, a.name as agent_name, (${myStaffs} or ${unclaimedElsewhere}) as second
      from connect.conversation cv
      join connect.contact ct on ct.id = cv.contact_id
      left join connect.member a on a.id = cv.assigned_agent_id and ${shownPerson("a", sql`ct.company_id`)}
      cross join lateral (select max(i.created_at) as last_in from connect.message i where i.conversation_id = cv.id and i.direction = 'IN') w
      where ${activeSince(lowest)} and cv.status <> 'CLOSED'
        and coalesce((select max(o.created_at) from connect.message o where o.conversation_id = cv.id and o.direction = 'OUT' and ${notAutoReply(sql`o.interactive_payload`)}), 'epoch') < w.last_in
        and (((cv.assigned_agent_id = ${me.id} or ${nobodysChatForMe(me, approver)}) and ${crossed(1)})
          or ((${myStaffs} or ${unclaimedElsewhere}) and ${crossed(2)}))
      order by (cv.assigned_agent_id = ${me.id}) desc nulls last, w.last_in desc
      limit ${max}
    `);
    for (const r of rows) {
      const minutes = (r.second ? 2 : 1) * SLA_MINUTES;
      const waited = `No reply for ${minutes} minutes`;
      out.push({
        kind: "sla",
        title: r.name || r.phone,
        body: !r.agent_name ? `Nobody has this chat. ${waited}` : r.second ? `${r.agent_name} has not replied for ${minutes} minutes` : waited,
        href: `/inbox/${r.id}`,
        at: new Date(new Date(r.last_in).getTime() + minutes * 60_000).toISOString(),
        since: new Date(r.last_in).toISOString(),
        note: !r.agent_name ? "Nobody has this chat" : r.second ? `${r.agent_name}'s chat` : undefined,
      });
    }
  }

  if (opts.userAdmin) {
    // Reports from Team chat (lib/staff-safety.ts). Who sent one is not in the notice.
    await ensureInternalTables(db).catch(skip);
    const rows = await q<{ id: string; created_at: string }>(
      openReportsQuery({ id: me.id, email: opts.userAdmin.email, companyId: me.companyId }, opts.all ? null : since.toISOString())
    );
    for (const r of rows) {
      out.push({ kind: "report", title: "A report was sent", body: "Open it to read and act", href: "/settings/reports", at: String(r.created_at) });
    }
  }

  if (prefs.mention.browser) {
    await ensureInternalTables(db).catch(skip);
    const rows = await q<{ id: string; channel_id: string; parent_id: string | null; body: string; author: string | null; created_at: string }>(sql`
      select m.id, m.channel_id, m.parent_id, m.body, a.name as author, m.created_at
      from connect.internal_message m
      join connect.internal_channel c on c.id = m.channel_id and (c.company_id = ${me.companyId} or c.kind = 'dm')
      left join connect.member a on a.id = m.author_member_id and ${shownPerson("a", sql`c.company_id`)}
      where m.created_at > ${since.toISOString()}::timestamptz and coalesce(m.author_member_id, '') <> ${me.id}
        and exists (select 1 from connect.internal_channel_member x where x.channel_id = c.id and x.member_id = ${me.id} and x.state = 'member' and not x.muted)
        and (m.mentions ? ${me.id} or m.mentions ? 'channel' or c.kind = 'dm')
        and not ${blockedDm(sql`c.id`, me.id)} and ${shownChat(sql`c.id`)}
      order by m.created_at desc
      limit ${max}
    `);
    for (const r of rows) {
      out.push({
        kind: "mention",
        title: r.author ?? "Internal",
        body: r.body,
        href: `/internal/${r.channel_id}${r.parent_id ? `?t=${r.parent_id}` : ""}`,
        at: String(r.created_at),
      });
    }
  }

  if (prefs.accessRequest.browser && opts.approver) {
    // Step 1 reaches whoever can vouch for the department; step 2 reaches the
    // final approvers, except the person who did step 1.
    // The bell lists every request still waiting, however old.
    const sinceTs = opts.all ? sql`'-infinity'::timestamptz` : sql`${since.toISOString()}::timestamptz`;
    const forFinal = opts.finalApprover
      ? sql`(r.status = 'pending_final' and ${notReviewer(me.id)} and r.manager_decided_at > ${sinceTs} and not exists (
          select 1 from connect.member x join connect.member self on lower(self.email) = lower(x.email)
          where x.id = r.manager_member_id and self.id = ${me.id}))`
      : sql`false`;
    const rows = await q<{ id: string; name: string; department: string | null; status: string; at: string }>(sql`
      select r.id, r.name, r.department, r.status,
        case when r.status = 'pending_final' then r.manager_decided_at else r.created_at end as at
      from connect.access_request r
      where ((r.status = 'pending_manager' and ${requestScope(me.id, opts.allRequests === true)} and r.created_at > ${sinceTs}) or ${forFinal})
        and ${stillActive(me.id)}
      order by at desc
      limit ${max}
    `);
    for (const r of rows) {
      const body = r.status === "pending_final" ? "Waiting for your final approval" : (r.department ?? "");
      out.push({ kind: "accessRequest", title: r.name, body, href: `/settings/requests#request-${r.id}`, at: String(r.at) });
    }
  }
  if (prefs.accessRequest.browser && opts.aiAdmin) {
    // Someone asking to use the AI Connector (Settings → AI Connector). No table yet: skipped.
    const rows = await q<{ name: string | null; email: string; created_at: string }>(sql`
      select name, email, created_at from connect.mcp_access_requests
      where status = 'pending' ${opts.all ? sql`` : sql`and created_at > ${since.toISOString()}::timestamptz`}
      order by created_at desc limit ${max}
    `);
    for (const r of rows) {
      out.push({ kind: "accessRequest", title: r.name || r.email, body: "Asks to use the AI Connector", href: "/settings/ai-connector", at: String(r.created_at) });
    }
  }
  {
    // The morning brief and urgent alerts they turned on (Settings → AI Connector). No table yet: skipped.
    const rows = await q<{ kind: string; items: number; note: string; created_at: string }>(sql`
      select s.kind, s.items, s.note, s.created_at from connect.mcp_proactive_sends s
      join connect.member m on m.id = s.member_id
      where lower(m.email) = (select lower(email) from connect.member where id = ${me.id})
        and s.status = 'sent' and s.kind in ('brief', 'alert') and s.created_at > ${since.toISOString()}::timestamptz
      order by s.created_at desc limit 5
    `);
    for (const r of rows) {
      const at = String(r.created_at);
      if (r.kind === "brief") out.push({ kind: "brief", title: "Your morning brief is ready", body: "Open it to see what needs a look today", href: "/settings/ai-connector?brief=1", at });
      else out.push({ kind: "brief", title: ALERT_WORDS[r.note] ?? "Something needs attention", body: `${r.items} new`, href: "/inbox", at, alert: true });
    }
  }
  if (prefs.failedSend.browser) {
    // Messages WhatsApp did not deliver (HC-0232), with Meta's reason, to whoever sent them.
    // Refused at send: the reason is in interactive_payload. Refused later (131026
    // wrong number etc.): the webhook keeps it in failed_* (lib/whatsapp/failed-status.ts);
    // failed_at is when it failed, so each alert fires once.
    // Nobody sent it (automations, the ERP's auto Delivery Completed): the chat's
    // assigned agent gets it; an unassigned chat goes to the approvers.
    const failedAt = sql`coalesce(m.failed_at, m.created_at)`;
    const select = sql`
      select m.conversation_id, ct.name, ct.phone,
        coalesce(nullif(concat_ws(' · ', m.failed_code, m.failed_title), ''), m.interactive_payload->>'reason') as reason,
        ${failedAt} as at, m.sent_by_member_id, cv.assigned_agent_id, ct.company_id
      from connect.message m
      join connect.conversation cv on cv.id = m.conversation_id
      join connect.contact ct on ct.id = cv.contact_id
      where m.direction = 'OUT' and m.status = 'FAILED' and ${failedAt} > ${since.toISOString()}::timestamptz`;
    let rows: FailedRow[];
    if (opts.all) {
      // The bell (the last day, every open tab): one read for everyone, kept a
      // minute in this isolate, then narrowed to the person here.
      rows = (await recentFailures(() => read<FailedRow>(sql`${select} order by at desc limit 500`)).catch(skip))
        .filter(
          (r) =>
            r.sent_by_member_id === me.id ||
            (r.sent_by_member_id === null &&
              (r.assigned_agent_id === me.id || (opts.approver && r.assigned_agent_id === null && r.company_id === me.companyId)))
        )
        .slice(0, max);
    } else {
      const mine = sql`(m.sent_by_member_id = ${me.id} or (m.sent_by_member_id is null and (cv.assigned_agent_id = ${me.id}${
        opts.approver ? sql` or (cv.assigned_agent_id is null and ct.company_id = ${me.companyId})` : sql``
      })))`;
      rows = await q<FailedRow>(sql`${select} and ${mine} order by at desc limit 5`);
    }
    for (const r of rows) {
      out.push({
        kind: "failedSend",
        title: `Not delivered: ${r.name || r.phone}`,
        body: r.reason || "WhatsApp did not deliver this message",
        href: `/inbox/${r.conversation_id}`,
        at: String(r.at),
        name: r.name || r.phone,
      });
    }
  }

  if (prefs.syncFailed.browser) {
    // A customer's answer (Confirm, Amend) that a flow could not hand to the ERP or
    // to another system: the call_rest_api step failed, the flow went on and the
    // customer was thanked. Nothing is retried, so somebody must enter it by hand.
    // Read from the run's log with failedCalls, as the line on the thread is
    // (lib/automation/progress.ts), so both count the same calls.
    // To whoever sent the flow and to the chat's agent. When nobody who works here
    // has the chat, the approvers of the customer's company are told as well: whoever
    // sent the flow did it in the ERP and may not use Connect. A run with no chat to
    // open is left out; the engine notes the chat of a call that fails (engine.ts).
    // One notice per failed call, at the time of the call: a run's updated_at moves
    // whenever the run moves, the entry's time never does, so an alert fires once
    // and the bell lets go of it after SYNC_FAILED_DAYS.
    const from = (opts.all ? new Date(Math.min(since.getTime(), Date.now() - SYNC_FAILED_DAYS * 86_400_000)) : since).toISOString();
    const load = async (): Promise<SyncFailedRow[]> => {
      // The time first, on the few runs that moved (no index on updated_at), then the
      // JSON test: the other way round reads every log in the table.
      const runs = await read<{ conversation_id: string | null; name: string | null; phone: string; company_id: string; sender: string | null; assigned_agent_id: string | null; log: unknown }>(sql`
        with recent as materialized (
          select contact_id, context, log, updated_at
          from connect.automation_run
          where updated_at > ${from}::timestamptz
        )
        select cv.id as conversation_id, ct.name, ct.phone, ct.company_id,
          s.id as sender, a.id as assigned_agent_id, r.log
        from recent r
        join connect.contact ct on ct.id = r.contact_id
        left join connect.conversation cv on cv.id = r.context->>'conversationId'
        left join connect.member s on s.id = r.context->>'sentByMemberId' and s.active and s.status <> 'disabled'
        left join connect.member a on a.id = cv.assigned_agent_id and a.active and a.status <> 'disabled'
        where jsonb_path_exists(coalesce(r.log, '[]'::jsonb), '$[*] ? (@.type == "call_rest_api" && @.ok == false)')
        order by r.updated_at desc
        limit 500`);
      return runs.flatMap((r) => {
        const chat = r.conversation_id;
        if (!chat) return [];
        return failedCalls(r.log)
          .filter((f) => f.at > from)
          .map((f) => ({ conversation_id: chat, name: r.name, phone: r.phone, company_id: r.company_id, sender: r.sender, assigned_agent_id: r.assigned_agent_id, at: f.at, erp: f.erp }));
      });
    };
    // The bell (every open tab): one read for everyone, kept a minute in this
    // isolate. A browser alert reads afresh, because each poll asks only for
    // what is newer than the poll before it (NotifyPoller): a failure logged just
    // after the kept read was made is not in it, and is too old for the next poll.
    const found = opts.all ? await recentSyncFailures(from, load).catch(skip) : await load().catch(skip);
    const rows = found
      .filter(
        (r) =>
          r.at > from &&
          (r.sender === me.id ||
            r.assigned_agent_id === me.id ||
            (me.inbox && opts.approver && !r.assigned_agent_id && r.company_id === me.companyId))
      )
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .slice(0, max);
    for (const r of rows) {
      const who = r.name || r.phone;
      out.push({
        kind: "syncFailed",
        title: `${r.erp ? "Check the ERP" : "Check the other system"}: ${who}`,
        body: r.erp
          ? "Check the ERP and update it by hand: this customer's answer or change may not have been saved there"
          : "Check the other system and update it by hand: this customer's answer or change may not have reached it",
        href: `/inbox/${r.conversation_id}`,
        at: r.at,
        name: who,
      });
    }
  }

  if (prefs.noReply.browser) {
    // A customer still waiting REMIND_AFTER_DAYS after their last message, with no
    // reply typed by a person since: is_bot, not sent_by_member_id, tells them apart
    // (an automation send can carry the ERP sender's id since HC-0232). Fires once,
    // as it crosses the line in this window; the bell lists every chat still waiting.
    // Unassigned chats go to the approvers.
    const from = sql`${new Date(since.getTime() - REMIND_AFTER_DAYS * 86_400_000).toISOString()}::timestamptz`;
    const mine = sql`(cv.assigned_agent_id = ${me.id}${
      opts.approver ? sql` or (cv.assigned_agent_id is null and ct.company_id = ${me.companyId})` : sql``
    })`;
    const rows = await q<{ id: string; name: string | null; phone: string; at: string; last_in: string | Date; mine: boolean | null }>(sql`
      select cv.id, ct.name, ct.phone, w.last_in, (cv.assigned_agent_id = ${me.id}) as mine, w.last_in + make_interval(days => ${REMIND_AFTER_DAYS}) as at
      from connect.conversation cv
      join connect.contact ct on ct.id = cv.contact_id
      cross join lateral (select max(i.created_at) as last_in from connect.message i where i.conversation_id = cv.id and i.direction = 'IN') w
      where ${mine} and cv.status <> 'CLOSED'
        and w.last_in ${opts.all ? sql`<=` : sql`between ${from} and`} now() - make_interval(days => ${REMIND_AFTER_DAYS})
        and not exists (select 1 from connect.message o where o.conversation_id = cv.id and o.direction = 'OUT' and not o.is_bot and o.created_at > w.last_in)
      order by w.last_in
      limit ${max}
    `);
    for (const r of rows) {
      out.push({
        kind: "noReply",
        title: r.name || r.phone,
        body: `No staff reply for ${REMIND_AFTER_DAYS} day${REMIND_AFTER_DAYS === 1 ? "" : "s"}`,
        href: `/inbox/${r.id}`,
        at: String(r.at),
        since: new Date(r.last_in).toISOString(),
        note: r.mine ? undefined : "Nobody has this chat",
      });
    }
  }

  if (prefs.followUp.browser) {
    // A "Remind me" on a chat (connect.chat_reminder) alerts once as remind_at crosses.
    // The setter gets it, and so does the chat's assigned agent, but only as an alert:
    // the bell lists just the setter's own, because only the setter can clear one.
    const forAssignee = opts.all ? sql`false` : sql`(cv.assigned_agent_id = ${me.id} and r.member_id <> ${me.id})`;
    const rows = await q<{ id: string; name: string | null; phone: string; at: string; setter: string; setterName: string }>(sql`
      select cv.id, ct.name, ct.phone, r.remind_at as at, r.member_id as setter, sm.name as "setterName"
      from connect.chat_reminder r
      join connect.conversation cv on cv.id = r.conversation_id
      join connect.contact ct on ct.id = cv.contact_id and ct.company_id = ${me.companyId}
      join connect.member sm on sm.id = r.member_id and ${shownPerson("sm", sql`ct.company_id`)}
      where (r.member_id = ${me.id} or ${forAssignee}) and r.cleared_at is null
        and r.remind_at ${opts.all ? sql`<=` : sql`between ${since.toISOString()}::timestamptz and`} now()
      order by r.remind_at desc
      limit ${max}
    `);
    for (const r of rows) {
      out.push({ kind: "followUp", title: r.name || r.phone, body: r.setter === me.id ? "Reminder you set" : `Reminder ${r.setterName} set on your chat`, href: `/inbox/${r.id}`, at: String(r.at) });
    }
  }

  // The database writes a time as "2026-12-26 13:55:00+00", the reply-time notices as
  // "2026-12-26T13:48:00.000Z". Compared as text the second always wins on the same day,
  // which put them on top and kept the bell's red dot off. One form for all.
  return out
    .map((n) => ({ ...n, at: new Date(n.at).toISOString() }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
