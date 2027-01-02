// Sends what Connect's own AI calls cost each company to the Houzs IT Hub, once
// a day, from the cron tick — the same pattern as billing-hub.ts (WhatsApp),
// against the hub's daily endpoint POST /api/v1/sys/ai-usage.
//
// The last 8 UTC days go out each time: the hub replaces a day it already has,
// so a late row or a corrected price heals itself on the next send. One attempt
// a day after a success, one an hour after a failure; each attempt is written
// to System Logs (webhook_event, source "hub-ai" — its own source, because
// billing-hub.ts decides from the newest "hub" row whether IT has sent today).

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { ensureAiUsage } from "@/db/ensure-ai-usage";
import { bypassReadCache } from "@/db/fresh";
import { webhookEvent } from "@/db/schema";
import { buildAiUsageReport, lastUtcDays, type AiDayRow } from "@/lib/ai-usage-hub-core";

const OK = "hub:ai-usage:ok";
const SOURCE = "hub-ai";
const RETRY_MS = 60 * 60 * 1000;
const DAYS = 8;

const mytDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kuala_Lumpur" });

export async function sendAiUsageToHub(): Promise<{ sent: number } | { skipped: string }> {
  const { env } = getCloudflareContext();
  const base = (env.IT_HUB_URL ?? "").trim().replace(/\/+$/, "");
  const key = (env.IT_HUB_API_KEY ?? "").trim();
  if (!base || !key) return { skipped: "hub not connected" };

  const db = getDb();
  const [last] = await db
    .select({ eventType: webhookEvent.eventType, createdAt: webhookEvent.createdAt })
    .from(webhookEvent)
    .where(and(eq(webhookEvent.source, SOURCE), gte(webhookEvent.createdAt, new Date(Date.now() - 2 * 86_400_000)), bypassReadCache()))
    .orderBy(desc(webhookEvent.createdAt))
    .limit(1);
  if (last?.eventType === OK && mytDay(last.createdAt) === mytDay(new Date())) return { skipped: "sent today" };
  if (last && last.eventType !== OK && Date.now() - last.createdAt.getTime() < RETRY_MS) return { skipped: "failed within the hour" };

  const log = (eventType: string, payload: Record<string, unknown>) =>
    db.insert(webhookEvent).values({ source: SOURCE, eventType, payload, processed: true }).catch(() => undefined);

  await ensureAiUsage(db);
  const days = lastUtcDays(new Date(), DAYS);
  // Tokens only leave as sums; no text ever sits in ai_usage. Failed calls are
  // counted too: Anthropic bills the tokens an error consumed the same way.
  const rows = (await db.execute(sql`
    select to_char(u.at at time zone 'UTC', 'YYYY-MM-DD') as "day", c.code as "company", u.feature as "feature", u.model as "model",
      count(*)::int as "calls",
      sum(u.input_tokens)::float8 as "input", sum(u.output_tokens)::float8 as "output", sum(u.cache_read_tokens)::float8 as "cacheRead",
      sum(u.cache_write_5m_tokens)::float8 as "write5m", sum(u.cache_write_1h_tokens)::float8 as "write1h"
    from "connect"."ai_usage" u
    left join "connect"."company" c on c.id = u.company_id
    where u.at >= ${`${days[0]}T00:00:00Z`}::timestamptz
    group by 1, 2, 3, 4
  `)) as unknown as AiDayRow[];
  const report = buildAiUsageReport(days, rows);

  let status = 0;
  let answer = "";
  try {
    const res = await fetch(`${base}/api/v1/sys/ai-usage`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(20_000),
    });
    status = res.status;
    answer = (await res.text().catch(() => "")).slice(0, 300);
  } catch (e) {
    answer = e instanceof Error ? e.message : String(e);
  }
  const ok = status >= 200 && status < 300;
  const sentRows = report.days.reduce((n, d) => n + d.rows.length, 0);
  await log(ok ? OK : "hub:ai-usage:error", { stage: "hub", status, answer, days: days.length, rows: sentRows });
  if (!ok) throw new Error(`The hub did not take the AI usage (${status || "no answer"}): ${answer}`);
  return { sent: days.length };
}
