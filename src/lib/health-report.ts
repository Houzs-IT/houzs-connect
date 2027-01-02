// Connect's self-report to the Houzs IT Hub, sent from the cron tick about every
// 4 minutes (the hub calls a system silent after 15). The hub pages IT from it;
// what each number means is in health-report-core.ts.
//
// Every read is across all companies: this is about the system, not one inbox.
// Each stands alone, so a table that cannot be read says so and hides nothing
// else. No name, phone number or message text goes to the hub.

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db/client";
import { ensureAiUsage } from "@/db/ensure-ai-usage";
import { bypassReadCache } from "@/db/fresh";
import { webhookEvent } from "@/db/schema";
import { ANSWER_SOURCE } from "@/lib/automation/answer-retry";
import { BUILD_ID } from "@/lib/build-id";
import { configuredErps } from "@/lib/erp-logins";
import { errorForLog } from "@/lib/safe-error";
import { readNumbers, sendHealthDetails, within as withinMs } from "@/lib/health-details";
import { goodRuns, numberCheck, type Tick } from "@/lib/health-details-core";
import { storeReview } from "@/lib/store-review";
import { PERSON_SOURCE } from "@/lib/system-upgrade/held";
import { UNFINISHED } from "@/lib/whatsapp/pick-up";
import { buildHealthReport, oneWorkingDayBefore, type HealthInput, type HealthProblem, type HealthReport, type Probe } from "@/lib/health-report-core";

// One marker row, updated in place: a row per send would add hundreds a day to
// System Logs. Its own source, because billing-hub.ts reads the newest "hub" row
// to decide whether it has sent today.
const MARKER_ID = "health-report";
const SOURCE = "hub-health";
const EVERY_MS = 3.5 * 60_000; // ticks come every 2 min, so this sends every 4
const TIMEOUT_MS = 10_000;

const within = <T>(work: PromiseLike<T>): Promise<T> => withinMs(work, TIMEOUT_MS);

/** now() in every query also keeps Hyperdrive from answering out of its cache (db/fresh.ts). */
async function rows<T>(query: SQL): Promise<T[]> {
  return (await within(getDb().execute(query))) as unknown as T[];
}

async function read<T>(name: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (e) {
    console.error("HEALTH_REPORT", name, errorForLog(e));
    return null;
  }
}

const iso = (v: string | Date) => new Date(v).toISOString();

async function probeDb(): Promise<Probe> {
  const t = Date.now();
  try {
    await rows(sql`select 1 where now() is not null`);
    return { ok: true, latency_ms: Date.now() - t };
  } catch (e) {
    console.error("HEALTH_REPORT database", errorForLog(e));
    return { ok: false, latency_ms: Date.now() - t, error: "The database did not answer a test query." };
  }
}

async function probeStorage(): Promise<HealthInput["storage"]> {
  const bucket = getCloudflareContext().env.FILES;
  if (!bucket) return { bound: false, ok: false, latency_ms: 0 };
  const t = Date.now();
  try {
    // A key that does not exist: one cheap read, no bytes.
    await within(bucket.get("__health__"));
    return { bound: true, ok: true, latency_ms: Date.now() - t };
  } catch {
    return { bound: true, ok: false, latency_ms: Date.now() - t };
  }
}

/**
 * One cheap siteverify round trip with a token that cannot be real. Any JSON
 * answer with error codes proves the service is up — a wrong token is 200
 * "invalid-input-response", a dead secret 400 "invalid-input-secret" (checked
 * live 2027-01-03), so the body is read whatever the status. No answer, or an
 * answer that is not its JSON (a 5xx page), is an outage. Both block EVERY
 * login, because verifyTurnstile (lib/turnstile.ts) fails closed.
 */
async function probeTurnstile(): Promise<HealthInput["turnstile"]> {
  const secret = (getCloudflareContext().env.TURNSTILE_SECRET_KEY ?? "").trim();
  if (!secret) return { configured: false, ok: true, latency_ms: 0 };
  const t = Date.now();
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: "health-probe" }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => null)) as { success?: unknown; "error-codes"?: unknown } | null;
    const codes = Array.isArray(data?.["error-codes"]) ? (data["error-codes"] as unknown[]) : [];
    if (!data || (res.status >= 500 && !codes.length)) return { configured: true, ok: false, latency_ms: Date.now() - t };
    return { configured: true, ok: true, latency_ms: Date.now() - t, ...(codes.includes("invalid-input-secret") ? { badSecret: true } : {}) };
  } catch {
    return { configured: true, ok: false, latency_ms: Date.now() - t };
  }
}

export async function gatherHealth(now = new Date()): Promise<HealthReport> {
  const [db, storage] = [await probeDb(), await probeStorage()];
  const input: HealthInput = {
    now,
    buildId: BUILD_ID,
    db,
    storage,
    messages: null,
    size: null,
    automations: null,
    drip: null,
    payments: null,
    slips: null,
    deliveries: null,
    answers: null,
    staffLists: null,
    ticks: null,
    errors: null,
    ai: null,
    turnstile: null,
    problems: [],
  };
  if (!db.ok) return buildHealthReport(input);
  const problems: HealthProblem[] = input.problems;

  input.messages = await read("messages", async () => {
    // Waiting is looked for up to a week back, so an old stuck row does not warn for ever.
    const [r] = await rows<NonNullable<HealthInput["messages"]>>(sql`
      select
        count(*) filter (where direction = 'IN' and created_at >= now() - interval '24 hours')::int as "in24h",
        count(*) filter (where direction = 'OUT' and created_at >= now() - interval '24 hours')::int as "out24h",
        count(*) filter (where direction = 'OUT' and status = 'FAILED' and created_at >= now() - interval '24 hours')::int as "failed24h",
        count(*) filter (where direction = 'OUT' and status = 'FAILED' and failed_code = '131026' and created_at >= now() - interval '24 hours')::int as "unreachable24h",
        count(*) filter (where direction = 'OUT' and status = 'FAILED' and failed_code in ('130472', '131049') and created_at >= now() - interval '24 hours')::int as "held24h",
        count(*) filter (where direction = 'OUT' and status = 'FAILED' and created_at >= now() - interval '24 hours'
          and (interactive_payload->>'unknown' = 'true' or interactive_payload->'failed'->>'unknown' = 'true'))::int as "unknown24h",
        count(*) filter (where direction = 'OUT' and status = 'QUEUED' and created_at < now() - interval '15 minutes')::int as "waiting"
      from connect.message
      where created_at >= now() - interval '7 days'
    `);
    const failed = await rows<{ at: string | Date; reason: string | null }>(sql`
      select created_at as at,
        coalesce(nullif(concat_ws(' · ', failed_code, failed_title), ''),
          coalesce(interactive_payload->'failed'->>'reason', case when interactive_payload->>'kind' = 'send_error' then interactive_payload->>'reason' end)) as reason
      from connect.message
      where direction = 'OUT' and status = 'FAILED' and created_at >= now() - interval '24 hours'
      order by created_at desc limit 10
    `);
    for (const f of failed) problems.push({ at: iso(f.at), what: "A message could not be sent", where: "WhatsApp", error: f.reason });
    return r;
  });

  // The database is shared with the ERP (wrangler.toml), so its whole size and
  // the connect schema's own tables and indexes are said apart.
  input.size = await read("size", async () => {
    const [r] = await rows<{ database: string; connect: string }>(sql`
      select pg_database_size(current_database())::text as "database",
        coalesce(sum(pg_total_relation_size(c.oid)), 0)::text as "connect"
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'connect' and c.relkind in ('r', 'm') and now() is not null
    `);
    return { databaseBytes: Number(r.database), connectBytes: Number(r.connect) };
  });

  input.automations = await read("automations", async () => {
    // A failed outside call is logged on the step, and a run that broke off is left
    // "running". "failed": it came to a "Send template" step without a template.
    const [r] = await rows<NonNullable<HealthInput["automations"]>>(sql`
      select
        count(*) filter (where updated_at >= now() - interval '24 hours' and exists (
          select 1 from jsonb_array_elements(case when jsonb_typeof(log) = 'array' then log else '[]'::jsonb end) e
          where e->>'ok' = 'false' and e->>'resentAt' is null and (e->>'at')::timestamptz >= now() - interval '24 hours'))::int as "failedCalls24h",
        count(*) filter (where updated_at >= now() - interval '24 hours' and (status = 'failed'
          or (status = 'running' and updated_at < now() - interval '15 minutes')))::int as "stuck",
        count(*) filter (where status = 'waiting' and resume_at < now() - interval '15 minutes')::int as "overdue"
      from connect.automation_run
      where updated_at >= now() - interval '24 hours' or status = 'waiting'
    `);
    return r;
  });

  input.drip = await read("drip", async () => {
    const [r] = await rows<{ overdue: number }>(sql`
      select count(*)::int as overdue from connect.drip_enrollment
      where status = 'active' and next_run_at < now() - interval '15 minutes'
    `);
    return r;
  });

  input.payments = await read("payments", async () => {
    const [r] = await rows<NonNullable<HealthInput["payments"]>>(sql`
      select
        count(*) filter (where erp_sync->>'status' = 'PENDING')::int as "pending",
        count(*) filter (where erp_sync->>'status' = 'PENDING' and coalesce((erp_sync->>'attempts')::int, 0) >= 10)::int as "manyTries",
        count(*) filter (where erp_sync->>'status' = 'BLOCKED')::int as "blocked",
        count(*) filter (where erp_sync->>'status' = 'SYNCED' and erp_sync->>'erpStatus' = 'needs_manual')::int as "manual"
      from connect.payment
      where status = 'VERIFIED' and now() is not null
    `);
    return r;
  });

  input.slips = await read("slips", async () => {
    // Not the store review demo company's invented slips (lib/store-review.ts).
    const [r] = await rows<NonNullable<HealthInput["slips"]>>(sql`
      select count(*) filter (where p.created_at < ${oneWorkingDayBefore(now).toISOString()}::timestamptz)::int as "late", count(*)::int as "waiting"
      from connect.payment p
      join connect.contact c on c.id = p.contact_id
      left join connect.company co on co.id = c.company_id
      where p.status = 'PENDING' and now() is not null and upper(trim(coalesce(co.code, ''))) is distinct from nullif(${storeReview().companyCode}, '')
    `);
    return r;
  });

  input.deliveries = await read("deliveries", async () => {
    const [r] = await rows<NonNullable<HealthInput["deliveries"]>>(sql`
      select
        (select count(*) from connect.webhook_event where source = 'whatsapp' and ${UNFINISHED}
          and created_at >= now() - interval '3 days' and created_at < now() - interval '10 minutes')::int as "unfinished",
        (select count(*) from connect.webhook_event where source = ${PERSON_SOURCE} and not processed and now() is not null)::int as "person"
    `);
    return r;
  });

  input.answers = await read("answers", async () => {
    const [r] = await rows<NonNullable<HealthInput["answers"]>>(sql`
      select count(*) filter (where event_type = 'waiting')::int as "waiting", count(*) filter (where event_type <> 'waiting')::int as "person"
      from connect.webhook_event where source = ${ANSWER_SOURCE} and not processed and now() is not null
    `);
    return r;
  });

  input.staffLists = await read("staffLists", async () => {
    const { env } = getCloudflareContext();
    // The other ERPs' runs were once logged as "ok" with one of the lists held back: the payload says so.
    const found = await rows<{ source: string; last: string; goodHours: number | null }>(sql`
      with runs as (
        select source, created_at, case when source = 'erp-directory' and jsonb_path_exists(payload, '$.*.blocked ? (@ == true)') then 'blocked'
          else split_part(event_type, ':', 2) end as result
        from connect.webhook_event
        where source in ('erp-org', 'erp-directory') and created_at >= now() - interval '8 days'
      )
      select source, (array_agg(result order by created_at desc))[1] as "last",
        (extract(epoch from now() - max(created_at) filter (where result = 'ok')) / 3600)::float8 as "goodHours"
      from runs group by source
    `);
    const of = (source: string) => found.find((f) => f.source === source) ?? { last: null, goodHours: null };
    return [
      ...(env.ERP_SERVICE_TOKEN ? [{ name: "Houzs ERP", ...of("erp-org") }] : []),
      ...(configuredErps(env).length ? [{ name: "Hookka and The Conts", ...of("erp-directory") }] : []),
    ].map(({ name, last, goodHours }) => ({ name, last, goodHours }));
  });

  input.ticks = await read("ticks", async () => {
    const [r] = await rows<NonNullable<HealthInput["ticks"]>>(sql`
      select count(*)::int as "errors24h",
        count(*) filter (where created_at >= now() - interval '2 hours')::int as "errors2h",
        count(*) filter (where created_at >= now() - interval '1 hour')::int as "errors1h",
        count(*) filter (where created_at >= now() - interval '11 minutes')::int as "errors11m"
      from connect.webhook_event
      where source = 'cron' and event_type = 'cron:tick:error' and created_at >= now() - interval '24 hours'
    `);
    const last = await rows<{ at: string | Date; errors: Record<string, string> | null }>(sql`
      select created_at as at, payload->'errors' as errors
      from connect.webhook_event
      where source = 'cron' and event_type = 'cron:tick:error' and created_at >= now() - interval '24 hours'
      order by created_at desc limit 10
    `);
    for (const tick of last) {
      for (const [job, error] of Object.entries(tick.errors ?? {})) {
        problems.push({ at: iso(tick.at), what: "A scheduled job failed", where: job, error });
      }
    }
    return r;
  });

  input.errors = await read("errors", async () => {
    const [r] = await rows<NonNullable<HealthInput["errors"]>>(sql`
      select
        coalesce(sum((payload->>'n')::int) filter (where event_type = 'screen:server'), 0)::int as "server",
        coalesce(sum((payload->>'n')::int) filter (where event_type = 'screen:screen'), 0)::int as "screen"
      from connect.webhook_event
      where source = 'screen' and created_at >= now() - interval '24 hours'
    `);
    const last = await rows<{ at: string; kind: string; path: string; name: string; version: string; n: number }>(sql`
      select payload->>'last' as at, payload->>'kind' as kind, payload->>'path' as path,
        payload->>'name' as name, payload->>'version' as version, (payload->>'n')::int as n
      from connect.webhook_event
      where source = 'screen' and created_at >= now() - interval '24 hours'
      order by created_at desc limit 10
    `);
    for (const e of last) {
      problems.push({
        at: e.at,
        what: e.kind === "server" ? "A page or request failed on the server" : "A screen showed an error",
        where: e.path,
        error: `${e.name}${e.kind === "server" ? " 500" : ""}, version ${e.version}, ${e.n} times in one hour`,
      });
    }
    return r;
  });

  input.ai = await read("ai", async () => {
    // The table is born on the first AI call; make sure it is there so a deploy
    // that has not used AI yet reads zeros instead of "could not be checked".
    await ensureAiUsage(getDb());
    const [r] = await rows<NonNullable<HealthInput["ai"]>>(sql`
      select
        count(*) filter (where at >= now() - interval '1 hour')::int as "calls1h",
        count(*) filter (where at >= now() - interval '1 hour' and not ok)::int as "errors1h",
        count(*)::int as "calls24h",
        count(*) filter (where not ok)::int as "errors24h"
      from connect.ai_usage where at >= now() - interval '24 hours'
    `);
    // ai_usage holds no text: error is a short type word, never a message.
    const failed = await rows<{ at: string | Date; feature: string; error: string | null; status: number | null }>(sql`
      select at, feature, error, http_status as status from connect.ai_usage
      where not ok and at >= now() - interval '24 hours' order by at desc limit 5
    `);
    for (const f of failed) {
      problems.push({ at: iso(f.at), what: "A call to Claude failed", where: `AI (${f.feature})`, error: [f.error, f.status ? `HTTP ${f.status}` : ""].filter(Boolean).join(", ") || null });
    }
    return r;
  });

  input.turnstile = await read("turnstile", probeTurnstile);

  return buildHealthReport(input);
}

type Marker = { due: boolean; jobs: Record<string, string> };

/** Not due only when the marker says a send went out recently; an unreadable database still gets reported. */
async function readMarker(): Promise<Marker> {
  try {
    const [last] = await within(
      getDb()
        .select({ createdAt: webhookEvent.createdAt, payload: webhookEvent.payload })
        .from(webhookEvent)
        .where(and(eq(webhookEvent.id, MARKER_ID), bypassReadCache()))
        .limit(1)
    );
    return {
      due: !last || Date.now() - last.createdAt.getTime() >= EVERY_MS,
      jobs: (last?.payload as { jobs?: Record<string, string> } | undefined)?.jobs ?? {},
    };
  } catch {
    return { due: true, jobs: {} };
  }
}

async function mark(eventType: string, payload: Record<string, unknown>): Promise<void> {
  const row = { source: SOURCE, eventType, payload, processed: true, createdAt: new Date() };
  try {
    await within(
      getDb()
        .insert(webhookEvent)
        .values({ id: MARKER_ID, ...row })
        .onConflictDoUpdate({ target: webhookEvent.id, set: row })
    );
  } catch {
    // Logging must never fail the tick.
  }
}

/** Without IT_HUB_URL or the IT_HUB_API_KEY secret nothing is read, written or sent. */
export async function sendHealthReportToHub(tick: Tick = { summary: {}, errors: {} }): Promise<{ sent: boolean; status?: number } | { skipped: string }> {
  const { env } = getCloudflareContext();
  const base = (env.IT_HUB_URL ?? "").trim().replace(/\/+$/, "");
  const key = (env.IT_HUB_API_KEY ?? "").trim();
  if (!base || !key) return { skipped: "hub not connected" };
  const marker = await readMarker();
  if (!marker.due) return { skipped: "sent recently" };

  const report = await gatherHealth();
  const numbers = report.db.ok ? await readNumbers() : null;
  if (report.db.ok) report.checks.push(numberCheck(numbers, new Date(report.time)));
  const post = (path: string, body: unknown) =>
    fetch(`${base}/api/v1/sys/health${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  let status = 0;
  let answer = "";
  try {
    const res = await post("", report);
    status = res.status;
    answer = (await res.text().catch(() => "")).slice(0, 300);
  } catch (e) {
    answer = e instanceof Error ? e.message : String(e);
  }
  // A refusal is returned, not thrown: a thrown one would make this tick a
  // cron:tick:error, which the next report would then count against Connect.
  const sent = status >= 200 && status < 300;
  const jobs = goodRuns(marker.jobs, tick, new Date(report.time));
  await mark(sent ? "hub:health:ok" : "hub:health:error", { status, jobs, ...(sent ? {} : { answer }) });
  if (sent) await sendHealthDetails(post, { report, numbers, tick, good: jobs });
  return { sent, status };
}
