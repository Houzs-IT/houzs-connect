import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { houzsAccounts } from "@/lib/member-login";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb, type DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { company, member, webhookEvent } from "@/db/schema";
import { brandKeyForCompany } from "@/lib/company-brand";
import { OTHER_ERPS, configuredErps, type OtherErp } from "@/lib/erp-logins";
import { disableBlocked, heldBack, planDirectory, readDirectory, type MemberRow } from "./other-erp-directory";
import { orgSyncDue } from "./erp-org-schedule";
import { isReviewCode } from "@/lib/store-review";

const SOURCE = "erp-directory";
const ERROR = "erp-directory:error";

/**
 * Once a day (after 02:00 Malaysia time, same schedule as the Houzs sync): read
 * the Hookka and Conts user lists and mirror them into Connect members. An ERP
 * that has no list yet (404), is unreachable or is not configured is skipped.
 * One System Logs row per run (source "erp-directory").
 */
export async function sweepOtherErpDirectories(): Promise<Record<string, unknown>> {
  const { env } = getCloudflareContext();
  const erps = configuredErps(env);
  if (erps.length === 0) return { skipped: "no Hookka or Conts address and key configured" };

  const db = getDb();
  const [last] = await db
    .select({ eventType: webhookEvent.eventType, createdAt: webhookEvent.createdAt })
    .from(webhookEvent)
    .where(and(eq(webhookEvent.source, SOURCE), gte(webhookEvent.createdAt, new Date(Date.now() - 3 * 86_400_000)), bypassReadCache()))
    .orderBy(desc(webhookEvent.createdAt))
    .limit(1);
  if (!orgSyncDue(last ? { settled: last.eventType !== ERROR, at: last.createdAt } : null, new Date())) return { skipped: "not due" };

  const log = (eventType: string, payload: Record<string, unknown>) =>
    db.insert(webhookEvent).values({ source: SOURCE, eventType, payload, processed: true }).catch(() => undefined);

  // Never the store review demo company (lib/store-review.ts).
  const companies = (await db.select({ id: company.id, name: company.name, code: company.code }).from(company).where(eq(company.active, true))).filter((c) => !isReviewCode(c.code));
  const report: Record<string, unknown> = {};
  let failed = false;
  for (const erp of erps) {
    try {
      report[erp] = await syncOne(env, erp, companies);
    } catch (e) {
      failed = true;
      report[erp] = { error: e instanceof Error ? e.message : String(e) };
    }
  }
  await log(failed ? ERROR : `erp-directory:${heldBack(report) ? "blocked" : "ok"}`, report);
  return report;
}

/** An ERP's user list. null: not set up here, or it has no list yet. Throws when the answer is not one. */
export async function fetchDirectory(env: Parameters<typeof configuredErps>[0], erp: OtherErp) {
  if (!configuredErps(env).includes(erp)) return null;
  const base = (env[OTHER_ERPS[erp].urlVar] ?? "").trim().replace(/\/+$/, "");
  const key = (env[OTHER_ERPS[erp].keyVar] ?? "").trim();
  const res = await fetch(`${base}/api/connect/users`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) return null;
  const users = readDirectory(res.status, await res.json().catch(() => null));
  if (!users) throw new Error(`${OTHER_ERPS[erp].name} answered ${res.status} and not a user list`);
  return users;
}

/**
 * Of the people an ERP switched off, the ones Connect switches off for it. Someone who
 * signs in with their Houzs ERP account (lib/login-erp.ts) is not Hookka's or Conts's to
 * switch off: the tick on the Team page decides.
 */
export async function theirsToSwitchOff<T extends { id: string }>(db: DB, planned: T[]): Promise<T[]> {
  const accounts = await houzsAccounts(db, planned.map((d) => d.id));
  if (accounts.failed) throw new Error("The Houzs ERP accounts could not be read; nothing was applied.");
  return planned.filter((d) => !accounts.has(d.id));
}

async function syncOne(env: Parameters<typeof configuredErps>[0], erp: OtherErp, companies: { id: string; name: string }[]) {
  const co = companies.find((c) => brandKeyForCompany(c.name) === erp);
  if (!co) return { skipped: "no such company in Connect" };
  if (!configuredErps(env).includes(erp)) return { skipped: "not set up" };
  const users = await fetchDirectory(env, erp);
  if (!users) return { skipped: "the ERP has no user list yet" };
  if (users.length === 0) throw new Error(`${OTHER_ERPS[erp].name} returned no users; nothing was applied.`);

  const db = getDb();
  const rows: MemberRow[] = await db
    .select({ id: member.id, email: member.email, status: member.status, active: member.active, phone: member.phone, title: member.title })
    .from(member)
    .where(and(eq(member.companyId, co.id), bypassReadCache()));
  const plan = planDirectory(users, rows);
  plan.disable = await theirsToSwitchOff(db, plan.disable);
  if (disableBlocked(plan.disable.length)) return { blocked: true, wouldDisable: plan.disable.map((d) => d.email) };

  if (plan.add.length) {
    await db
      .insert(member)
      .values(plan.add.map((a) => ({ companyId: co.id, email: a.email, name: a.name, phone: a.phone, title: a.title, role: "AGENT" as const })))
      .onConflictDoNothing();
  }
  if (plan.disable.length) {
    await db
      .update(member)
      .set({ status: "disabled" })
      .where(and(eq(member.companyId, co.id), inArray(member.id, plan.disable.map((d) => d.id))));
  }
  for (const f of plan.fill) {
    await db
      .update(member)
      .set({ phone: sql`coalesce(${member.phone}, ${f.phone})`, title: sql`coalesce(${member.title}, ${f.title})` })
      .where(and(eq(member.companyId, co.id), eq(member.id, f.id)));
  }
  return { added: plan.add.map((a) => a.email), disabled: plan.disable.map((d) => d.email), filled: plan.fill.length, stillOff: plan.stillOff };
}
