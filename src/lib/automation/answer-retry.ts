// A customer's answer (Confirm, Amend, a form) that the ERP did not take is kept and sent again.
//
// The flow goes on without it, so this row is the only thing that still knows the ERP is
// behind. It holds the body exactly as first sent, with its callback_id: the ERP records one
// tap once, however often it arrives. Nothing here writes to the customer.
//
// Rows are webhook_event, source ANSWER_SOURCE. Not processed = still owed to the ERP:
//   waiting         tried again with longer and longer pauses, for a day;
//   person:<why>    the ERP refuses it, the day is over, or the ERP has asked about the order
//                   again since. Somebody enters it in the ERP and closes it (System Logs).
// Processed: sent, superseded (the customer has answered the same question again since), closed.
// A Google Sheet step is never repeated: a sheet would get the line twice.

import { eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { company } from "@/db/schema";
import { recordAuditEvent } from "@/lib/audit-trail";
import { PROPOSED_DATE_KEY, readPinned } from "./order-pin";
import { callRestApi, restPolicy, secretAllowedFor, secretsForCompany, type RestCallResult } from "./rest";
import { erpBindings, extraRestHosts, isPreview } from "./rest-env";

export const ANSWER_SOURCE = "erp-answer";
const KEY_HEADER = JSON.stringify({ "X-Chat-Key": "{secret:ERP_CALLBACK_KEY}" });
/** Minutes until the next try, by how many were made. Then every 2 hours. */
const PAUSES = [2, 5, 15, 30, 60];
const GIVE_UP_AFTER_MS = 24 * 3_600_000;
const PER_TICK = 5;

/** Which question an answer is about, so that a newer answer to it can take its place. */
export type About = { question: string; refs: string[] };
type Answer = { body: string; callbackId: string; about: About };

const QUESTIONS: Record<string, string> = { confirm: "date", amend: "date", postage_confirm: "postage", postage_amend: "postage" };

/** The answer in a call to the ERP's chat callback. Null: it is some other call, or has no id to send again safely. */
export function answerOf(res: Pick<RestCallResult, "method" | "url" | "sentBody">): Answer | null {
  if (res.method !== "POST" || !res.sentBody) return null;
  try {
    if (!secretAllowedFor("ERP_CALLBACK_KEY", new URL(res.url))) return null;
    const b = JSON.parse(res.sentBody) as Record<string, unknown>;
    const callbackId = typeof b.callback_id === "string" ? b.callback_id.trim() : "";
    const event = typeof b.event === "string" ? b.event.trim().toLowerCase() : "";
    const refs = [...new Set([b.ref, ...String(b.refs ?? "").split(",")].map((r) => String(r ?? "").trim()).filter((r) => r && !r.startsWith("{")))];
    if (!callbackId || callbackId.startsWith("{") || !event || !refs.length) return null;
    const leg = typeof b.leg === "string" && b.leg ? `:${b.leg}` : "";
    return { body: res.sentBody, callbackId, about: { question: `${QUESTIONS[event] ?? event}${leg}`, refs } };
  } catch {
    return null;
  }
}

/** Whether trying again can help. No reply, busy, a server fault or our key not accepted yet; not "no such order". */
export function worthRepeating(status: number | null): boolean {
  return status === null || status >= 500 || [401, 403, 408, 425, 429].includes(status);
}

/** What a newer answer does to an older one: "all" takes its place, "some" covers only part of its orders. */
export function covers(newer: About, older: About): "all" | "some" | "none" {
  if (newer.question !== older.question) return "none";
  const has = older.refs.filter((r) => newer.refs.includes(r)).length;
  return has === older.refs.length ? "all" : has ? "some" : "none";
}

type Kept = { runId: string; contactId: string; companyId: string; url: string; body: string; callbackId: string; about: About; firstAt: string; nextAt: string; tries: number; status: number | null; error: string | null };

const outcome = (status: number | null, firstAt: number) =>
  !worthRepeating(status) ? `person:refused-${status}` : Date.now() - firstAt > GIVE_UP_AFTER_MS ? "person:no-answer" : "waiting";

/** Keep an answer the ERP did not take. Returns its id for the run's log; null when it could not be kept (the log still says it failed). */
export async function keepAnswer(
  db: DB,
  a: { runId: string; contactId: string; companyId: string; answer: Answer; res: RestCallResult }
): Promise<string | null> {
  const id = `answer-${crypto.randomUUID()}`;
  const now = Date.now();
  const kept: Kept = {
    runId: a.runId,
    contactId: a.contactId,
    companyId: a.companyId,
    url: a.res.url,
    ...a.answer,
    firstAt: new Date(now).toISOString(),
    nextAt: new Date(now + PAUSES[0] * 60_000).toISOString(),
    tries: 1,
    status: a.res.status,
    error: a.res.error ?? null,
  };
  try {
    await db.execute(sql`
      insert into connect.webhook_event (id, source, event_type, payload, processed)
      values (${id}, ${ANSWER_SOURCE}, ${outcome(a.res.status, now)}, ${JSON.stringify(kept)}::jsonb, false)`);
    return id;
  } catch (e) {
    console.error("ERP_ANSWER_KEEP_FAIL", e);
    return null;
  }
}

type Row = { id: string; payload: Kept };
type LogEntry = { type?: string; ok?: boolean; at?: string; resentAt?: string; callId?: string; answer?: About };

/**
 * What came after this answer. newer: later answers of this customer that the ERP has, or that
 * wait here themselves. askedAgain: the ERP sent the same question about one of these orders
 * again (another date, say), so this answer would stand for a question it was not given to.
 */
async function since(db: DB, row: Row): Promise<{ newer: About[]; askedAgain: boolean }> {
  const runs = (await db.execute(sql`
    select id, log, context, created_at > ${row.payload.firstAt}::timestamptz as "startedSince",
      automation_id = (select automation_id from connect.automation_run where id = ${row.payload.runId}) as "sameFlow"
    from connect.automation_run
    where contact_id = ${row.payload.contactId} and updated_at >= ${row.payload.firstAt}::timestamptz and now() is not null`)) as unknown as { id: string; log: LogEntry[] | null; context: unknown; startedSince: boolean; sameFlow: boolean | null }[];
  const waiting = (await db.execute(sql`
    select payload->'about' as about from connect.webhook_event
    where source = ${ANSWER_SOURCE} and not processed and id <> ${row.id} and payload->>'contactId' = ${row.payload.contactId}
      and payload->>'firstAt' > ${row.payload.firstAt} and now() is not null`)) as unknown as { about: About }[];
  const sent = runs
    .flatMap((l) => (Array.isArray(l.log) ? l.log : []))
    .filter((e) => e.type === "call_rest_api" && e.answer && e.callId !== row.id && (e.ok === true || !!e.resentAt) && (e.at ?? "") > row.payload.firstAt);
  const { question, refs } = row.payload.about;
  const askedAgain = runs.some((r) => {
    if (!r.startedSince || r.id === row.payload.runId) return false;
    const { [PROPOSED_DATE_KEY]: date, refs_all, ...pinned } = readPinned(r.context);
    if (!r.sameFlow && !(question === "date" && date)) return false;
    const about = [refs_all ?? "", ...Object.entries(pinned).filter(([k]) => k.startsWith("ref_")).map(([, v]) => v)].join(",").split(",").map((v) => v.trim());
    return refs.some((ref) => about.includes(ref));
  });
  return { newer: [...sent.map((e) => e.answer!), ...waiting.map((w) => w.about)], askedAgain };
}

const close = (db: DB, id: string, eventType: string, processed: boolean, more: Partial<Kept> & Record<string, unknown> = {}) =>
  db.execute(sql`
    update connect.webhook_event set event_type = ${eventType}, processed = ${processed}, payload = payload || ${JSON.stringify(more)}::jsonb
    where id = ${id} and not processed`);

/** The failed call in the run's log now got through: the thread, the bell and the card stop saying it did not. */
const stampLog = (db: DB, row: Row) =>
  db.execute(sql`
    update connect.automation_run r
    set log = (select jsonb_agg(case when t.e->>'callId' = ${row.id} then t.e || jsonb_build_object('resentAt', now()) else t.e end order by t.n)
      from jsonb_array_elements(r.log) with ordinality as t(e, n))
    where r.id = ${row.payload.runId} and jsonb_typeof(r.log) = 'array' and jsonb_array_length(r.log) > 0`);

export async function resendAnswers(db: DB): Promise<{ tried: number; sent: number; toPerson: number; superseded: number }> {
  const out = { tried: 0, sent: 0, toPerson: 0, superseded: 0 };
  if (isPreview()) return out; // a preview shares production data and must not reach the ERP
  // Taken by moving the next try ahead, in one statement: two ticks never send the same one together.
  const rows = (await db.execute(sql`
    update connect.webhook_event w
    set payload = w.payload || jsonb_build_object('nextAt', to_char((now() + interval '5 minutes') at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    where w.id in (
      select id from connect.webhook_event
      where source = ${ANSWER_SOURCE} and not processed and event_type = 'waiting' and (payload->>'nextAt')::timestamptz <= now()
      order by created_at limit ${PER_TICK} for update skip locked)
    returning w.id, w.payload`)) as unknown as Row[];

  for (const row of rows.sort((a, b) => a.payload.firstAt.localeCompare(b.payload.firstAt))) {
    const p = row.payload;
    // Sent now, an old answer would stand in the ERP as the customer's latest word.
    const after = await since(db, row);
    const newer = after.newer.map((a) => covers(a, p.about));
    if (newer.includes("all")) {
      await close(db, row.id, "superseded", true);
      await stampLog(db, row);
      out.superseded++;
      continue;
    }
    if (newer.includes("some") || after.askedAgain) {
      await close(db, row.id, newer.includes("some") ? "person:answered-again" : "person:asked-again", false);
      out.toPerson++;
      continue;
    }

    const co = await db.query.company.findFirst({ columns: { code: true }, where: eq(company.id, p.companyId) });
    const res = await callRestApi(
      { method: "POST", url: p.url, headers: KEY_HEADER },
      { phone: "" },
      { secrets: secretsForCompany(co?.code, { ERP_CALLBACK_KEY: process.env.ERP_CALLBACK_KEY }), bindings: erpBindings(), policy: restPolicy(extraRestHosts()), exactBody: p.body }
    );
    const tries = p.tries + 1;
    out.tried++;
    if (res.ok) {
      await close(db, row.id, "sent", true, { tries, status: res.status, error: null });
      await stampLog(db, row);
      out.sent++;
    } else {
      const next = outcome(res.status, Date.parse(p.firstAt));
      const pause = PAUSES[tries - 1] ?? 120;
      await close(db, row.id, next, false, { tries, status: res.status, error: res.error ?? null, nextAt: new Date(Date.now() + pause * 60_000).toISOString() });
      if (next !== "waiting") out.toPerson++;
    }
    await recordAuditEvent(db, {
      table: "erp_order",
      recordId: p.about.refs[0] ?? null,
      action: "outbound_call",
      companyId: p.companyId,
      contactId: p.contactId,
      detail: { method: "POST", url: res.url, ok: res.ok, status: res.status, automationRun: p.runId, drivenBy: `the customer's answer, sent again (try ${tries})` },
    });
  }
  return out;
}
