import { and, desc, eq, gte } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { webhookEvent } from "@/db/schema";
import { autoJoinDepartmentChannels } from "@/lib/internal-auto-join";
import {
  applyOrgHierarchy,
  applyOrgSync,
  ensureErpOrgColumns,
  fetchErpOrg,
  loadExistingOrg,
  planOrgSync,
  summarizePlan,
} from "./erp-org";
import { deactivationBlocked, orgSyncDue } from "./erp-org-schedule";

const SOURCE = "erp-org";
const OK = "erp-org:ok";
const BLOCKED = "erp-org:blocked";
const ERROR = "erp-org:error";
export const DEFAULT_ERP_BASE = "https://erp.houzscentury.com";

/**
 * The daily ERP -> Connect member mirror, from the cron tick. Runs once a day
 * after 02:00 Malaysia time; a failure is retried an hour later. It writes one
 * System Logs row (source "erp-org") per run. A run that would soft-deactivate
 * more than MAX_DEACTIVATE people applies nothing and logs "erp-org:blocked".
 */
export async function sweepErpOrg(): Promise<{ skipped: string } | Awaited<ReturnType<typeof runErpOrg>>> {
  const { env } = getCloudflareContext();
  const token = env.ERP_SERVICE_TOKEN;
  if (!token) return { skipped: "ERP_SERVICE_TOKEN is not configured" };

  const db = getDb();
  const [last] = await db
    .select({ eventType: webhookEvent.eventType, createdAt: webhookEvent.createdAt })
    .from(webhookEvent)
    .where(and(eq(webhookEvent.source, SOURCE), gte(webhookEvent.createdAt, new Date(Date.now() - 3 * 86_400_000)), bypassReadCache()))
    .orderBy(desc(webhookEvent.createdAt))
    .limit(1);
  const lastRun = last ? { settled: last.eventType !== ERROR, at: last.createdAt } : null;
  if (!orgSyncDue(lastRun, new Date())) return { skipped: "not due" };

  return runErpOrg(env.ERP_API_BASE || DEFAULT_ERP_BASE, token);
}

/**
 * One copy, with its safety limits and its System Logs row: the nightly tick and
 * the "Sync from ERP" button both run this. Throws when nothing could be done.
 */
export async function runErpOrg(base: string, token: string): Promise<{ blocked: ReturnType<typeof summarizePlan>; wouldSwitchOff: number } | { applied: Awaited<ReturnType<typeof applyOrgSync>> }> {
  const db = getDb();
  const log = (eventType: string, payload: Record<string, unknown>) =>
    db.insert(webhookEvent).values({ source: SOURCE, eventType, payload, processed: true }).catch(() => undefined);

  try {
    const erp = await fetchErpOrg(base, token);
    if (erp.users.length === 0) throw new Error("The ERP returned no users; nothing was applied.");
    await ensureErpOrgColumns(db);
    const plan = planOrgSync(erp, await loadExistingOrg(db));
    const summary = summarizePlan(plan);
    if (deactivationBlocked(plan.members.deactivate.length)) {
      await log(BLOCKED, { summary, deactivate: plan.members.deactivate.map((m) => m.email) });
      return { blocked: summary, wouldSwitchOff: plan.members.deactivate.length };
    }
    const applied = await applyOrgSync(db, plan);
    await applyOrgHierarchy(db, erp);
    await autoJoinDepartmentChannels(null, true).catch((e) => console.warn("[erp-org] channel auto-join failed:", e));
    await log(OK, { applied });
    return { applied };
  } catch (e) {
    await log(ERROR, { error: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}
