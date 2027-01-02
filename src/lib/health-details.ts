// The lists behind the health report, sent to the IT Hub right after it with the same key. Nothing here may stop the
// report or the cron tick: a read that fails is said as not measured, a send that fails is one log line.

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db/client";
import {
  databaseSection,
  errorsSection,
  JOBS,
  jobsSection,
  NOT_COUNTED,
  servicesSection,
  type DayRun,
  type ErrorRead,
  type IntakeRow,
  type JobReads,
  type NumberRead,
  type Tick,
} from "@/lib/health-details-core";
import type { HealthReport } from "@/lib/health-report-core";
import { errorForLog } from "@/lib/safe-error";
import { INTAKES, type IntakeKind } from "@/lib/webhook-intake";

/** A database that answers slower than this gets no questions beyond the report's own. */
const CALM_MS = 1_000;

export function within<T>(work: PromiseLike<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.resolve(work),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Postgres itself stops a read after 2 seconds, so a slow one does not go on behind our back. A connection that
 * hangs never gets that far, so the wait has its own limit: the numbers are read before the report is sent.
 */
async function rows<T>(query: SQL): Promise<T[]> {
  const work = getDb().transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '2s'`);
    return (await tx.execute(query)) as unknown as T[];
  });
  return within(work, 5_000);
}

async function read<T>(name: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (e) {
    console.error("HEALTH_DETAILS", name, errorForLog(e));
    return null;
  }
}

const iso = (v: string | Date) => new Date(v).toISOString();

/** What Meta last answered about the numbers (lib/whatsapp/number-events.ts keeps it). Meta is not asked again. */
export const readNumbers = (): Promise<NumberRead | null> =>
  read("numbers", async () => {
    const [last] = await rows<{ at: string | Date; numbers: NumberRead["numbers"] | null }>(sql`
      select created_at as at, payload->'numbers' as numbers from connect.webhook_event
      where source = 'numbers' and event_type = 'numbers:status:ok' and created_at >= now() - interval '30 days'
      order by created_at desc limit 1
    `);
    return last ? { at: iso(last.at), numbers: Array.isArray(last.numbers) ? last.numbers : [] } : null;
  });

const readJobs = (): Promise<JobReads | null> =>
  read("jobs", async () => {
    const failed = await rows<{ job: string; n: number }>(sql`
      select job, count(*)::int as n
      from connect.webhook_event, jsonb_object_keys(case when jsonb_typeof(payload->'errors') = 'object' then payload->'errors' else '{}'::jsonb end) job
      where source = 'cron' and event_type = 'cron:tick:error' and created_at >= now() - interval '24 hours'
      group by job
    `);
    const sources = Object.values(JOBS).flatMap((j) => (j.log ? [j.log] : []));
    const daily = await rows<{ source: string; lastAt: string | Date; lastGoodAt: string | Date | null; lastType: string }>(sql`
      select source, max(created_at) as "lastAt", max(created_at) filter (where event_type like '%:ok') as "lastGoodAt",
        (array_agg(event_type order by created_at desc))[1] as "lastType"
      from connect.webhook_event
      where source in (${sql.join(sources.map((s) => sql`${s}`), sql`, `)}) and created_at >= now() - interval '7 days'
      group by source
    `);
    return {
      failed24h: Object.fromEntries(failed.map((f) => [f.job, f.n])),
      daily: daily.map((d): DayRun => ({ source: d.source, lastAt: iso(d.lastAt), lastGoodAt: d.lastGoodAt ? iso(d.lastGoodAt) : null, lastType: d.lastType })),
    };
  });

/**
 * When each outside system last got through its secret check (lib/webhook-intake.ts
 * marker rows), with the trails from before the markers existed: driver calls leave
 * connect.driver_event rows, and a Conts event with a requestId leaves its own lock
 * row (lib/automation/erp-once.ts). The newest of them is the answer.
 */
const readIntakes = (): Promise<IntakeRow[] | null> =>
  read("intakes", async () => {
    const { env } = getCloudflareContext();
    const found = await rows<{ kind: string; at: string | Date | null }>(sql`
      select replace(id, 'intake-', '') as kind, created_at as at
        from connect.webhook_event where source = 'intake' and now() is not null
      union all
      select 'driver', max(created_at) from connect.driver_event
        where created_at >= now() - interval '8 days'
      union all
      select 'theconts', max(created_at) from connect.webhook_event
        where source = 'erp' and payload->>'companySlug' = 'the-conts' and created_at >= now() - interval '8 days'
    `);
    const lastOf = (kind: IntakeKind): string | null => {
      const times = found.filter((f) => f.kind === kind && f.at).map((f) => Date.parse(iso(f.at!)));
      return times.length ? new Date(Math.max(...times)).toISOString() : null;
    };
    const configured: Record<IntakeKind, boolean> = {
      driver: Boolean((env.DRIVER_WEBHOOK_SECRET ?? "").trim()),
      theconts: Boolean((env.THECONTS_WEBHOOK_SECRET ?? "").trim()),
    };
    return (Object.keys(INTAKES) as IntakeKind[]).map((kind) => ({ name: INTAKES[kind].name, configured: configured[kind], lastAt: lastOf(kind) }));
  });

const readErrors = (): Promise<ErrorRead[] | null> =>
  read("errors", () =>
    rows<ErrorRead>(sql`
      select payload->>'kind' as kind, payload->>'path' as path, payload->>'name' as name, max(payload->>'version') as version,
        sum((payload->>'n')::int)::int as n, max(payload->>'last') as last, count(*) over ()::int as total
      from connect.webhook_event
      where source = 'screen' and created_at >= now() - interval '24 hours'
      group by 1, 2, 3 order by (payload->>'kind' = 'server') desc, n desc limit 100
    `)
  );

export async function sendHealthDetails(
  post: (path: string, body: unknown) => Promise<Response>,
  i: { report: HealthReport; numbers: NumberRead | null; tick: Tick; good: Record<string, string> }
): Promise<void> {
  try {
    const now = new Date(i.report.time);
    const calm = i.report.db.ok && i.report.db.latency_ms < CALM_MS;
    const [jobs, errors, intakes] = calm ? [await readJobs(), await readErrors(), await readIntakes()] : [null, null, null];
    const res = await post("/details", {
      time: i.report.time,
      sections: {
        jobs: jobsSection(i.tick, i.good, jobs, now),
        errors: errorsSection(errors, i.report.checks.find((c) => c.key === "errors_24h"), now, calm ? "Could not be read" : "Not read: the database is busy"),
        database: databaseSection(i.report, now),
        services: servicesSection(i.numbers, intakes, i.report, now),
        ...NOT_COUNTED,
      },
    });
    if (!res.ok) console.error("HEALTH_DETAILS not taken", res.status);
  } catch (e) {
    console.error("HEALTH_DETAILS", errorForLog(e));
  }
}
