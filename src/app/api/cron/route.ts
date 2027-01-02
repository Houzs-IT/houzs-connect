import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { webhookEvent } from "@/db/schema";
import { resumeDueDelays, sendDueScheduledCampaigns } from "@/lib/automation/sweeper";
import { resendAnswers } from "@/lib/automation/answer-retry";
import { pickUpUnfinished } from "@/lib/whatsapp/pick-up";
import { endKeptSignIns, putBackHeld } from "@/lib/system-upgrade/put-back";
import { sweepStageClock } from "@/lib/automation/stage-sweep";
import { sendWhatsAppUsageToHub } from "@/lib/billing-hub";
import { advanceDueDripEnrollments } from "@/lib/drip";
import { sendHealthReportToHub } from "@/lib/health-report";
import { ensureMcpTables } from "@/db/ensure-mcp";
import { dropOldAiFiles } from "@/lib/mcp/ai-files";
import { originFor } from "@/lib/mcp/core";
import { runProactiveTick } from "@/lib/mcp/proactive-run";
import { sweepErpOrg } from "@/lib/sync/erp-org-run";
import { sweepOtherErpDirectories } from "@/lib/sync/other-erp-run";
import { purgeOldQuestions } from "@/lib/mcp/store";
import { QUESTION_RETENTION_DAYS } from "@/lib/mcp/wrong-answer";
import { copyErpMarks, sweepPendingPaymentPushes } from "@/lib/sync/erp-payments";
import { sharedSecretMatches } from "@/lib/webhook-auth";
import { tickError } from "@/lib/safe-error";
import { withEgressCaller } from "@houzs-it/egress-tracking";

/**
 * POST /api/cron — the scheduler tick.
 *
 * The dedicated cron worker (cron-worker/) fires on a Cloudflare Cron Trigger
 * every couple of minutes and POSTs this route, so the work runs in a normal
 * request context where getDb() and secrets behave exactly as in any request (a
 * Worker scheduled() handler cannot call getDb() directly). It runs the time-based
 * sweeps: resume Delay runs that are due, finish
 * WhatsApp deliveries that broke off, send the ERP the customers' answers it did not take, send scheduled campaigns that are
 * due, once a day send the WhatsApp spend per company to the IT Hub, about every 4
 * minutes send it Connect's own health report, and the AI
 * Connector's morning briefs / urgent alerts (round 4d, lib/mcp/proactive-run.ts;
 * skipped entirely while email is not configured). Each sweep is isolated so one failing does not block the others, and a
 * summary is written to System Logs (webhook_event, source "cron").
 *
 * Every sweep's queries are counted under its own `cron:<name>` caller in the
 * `pooler-bytes` egress lines (@houzs-it/egress-tracking).
 *
 * Guard: header `x-cron-key` must equal env.CRON_SECRET. Unset => 503 (fail
 * closed), so a missing secret can never leave the tick open to the internet.
 */
export async function POST(req: NextRequest) {
  const { env } = getCloudflareContext();
  const secret = env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { ok: false, error: "CRON_SECRET is not configured" },
      { status: 503 }
    );
  }
  // No lock-out here: the scheduler's calls and a stranger's can share an address, and a locked tick stops every sweep.
  if (!(await sharedSecretMatches(req.headers.get("x-cron-key"), secret))) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  // Each sweep stands alone: a failure in one is recorded and the others still run.
  const summary: Record<string, unknown> = {};
  const errors: Record<string, string> = {};

  // WhatsApp deliveries that broke off halfway: finished, or handed to a person (lib/whatsapp/pick-up.ts).
  // First: what was kept during maintenance, and what the clock starts, came after them.
  try {
    summary.pickUp = await withEgressCaller("cron:pickUp", () => pickUpUnfinished(getDb()));
  } catch (e) {
    errors.pickUp = tickError(e);
  }
  // WhatsApp deliveries kept during maintenance (lib/system-upgrade/put-back.ts). Until the last one
  // is through, nothing below that the clock starts may run: a reminder must not act on "no answer
  // yet" while the customer's answer lies in the box.
  try {
    const ended = await withEgressCaller("cron:signOuts", () => endKeptSignIns(getDb(), env));
    if (ended) summary.signOuts = ended;
  } catch (e) {
    errors.signOuts = tickError(e);
  }
  let boxWaits = true;
  try {
    const kept = await withEgressCaller("cron:held", () => putBackHeld(getDb(), env));
    boxWaits = kept.waiting;
    if (kept.waiting || kept.done || kept.toPerson) summary.held = kept;
  } catch (e) {
    errors.held = tickError(e);
  }
  try {
    if (!boxWaits) summary.delays = await withEgressCaller("cron:delays", () => resumeDueDelays());
  } catch (e) {
    errors.delays = tickError(e);
  }
  // Customers' answers the ERP did not take, sent to it again (lib/automation/answer-retry.ts).
  try {
    summary.erpAnswers = await withEgressCaller("cron:erpAnswers", () => resendAnswers(getDb()));
  } catch (e) {
    errors.erpAnswers = tickError(e);
  }
  try {
    if (!boxWaits) summary.campaigns = await withEgressCaller("cron:campaigns", () => sendDueScheduledCampaigns());
  } catch (e) {
    errors.campaigns = tickError(e);
  }
  // Stage tags the clock moves: Out Today on the confirmed day, Not Completed after it.
  try {
    if (!boxWaits) summary.stages = await withEgressCaller("cron:stages", () => sweepStageClock());
  } catch (e) {
    errors.stages = tickError(e);
  }
  try {
    if (!boxWaits) summary.drip = await withEgressCaller("cron:drip", () => advanceDueDripEnrollments());
  } catch (e) {
    errors.drip = tickError(e);
  }
  // Re-push confirmed payments the ERP has not accepted yet (a transient error,
  // or a push that fired before the ERP endpoint was merged). Same id each time.
  try {
    summary.erpPayments = await withEgressCaller("cron:erpPayments", () => sweepPendingPaymentPushes());
  } catch (e) {
    errors.erpPayments = tickError(e);
  }
  // Payments Finance entered in the ERP, marked there: closed here too (lib/sync/erp-payments.ts).
  try {
    summary.erpMarks = await withEgressCaller("cron:erpMarks", () => copyErpMarks());
  } catch (e) {
    errors.erpMarks = tickError(e);
  }
  // Writes its own System Logs row (source "hub"); a failure is retried an hour later.
  try {
    summary.hubUsage = await withEgressCaller("cron:hubUsage", () => sendWhatsAppUsageToHub());
  } catch (e) {
    errors.hubUsage = tickError(e);
  }

  // AI Connector round 4d: morning briefs + urgent alerts, each read AS the person.
  // Bounded per tick. Shown in the app (the notification bell); nothing is emailed.
  try {
    summary.proactive = await withEgressCaller("cron:proactive", () =>
      runProactiveTick(getDb(), originFor(req.headers.get("host"), req.url))
    );
  } catch (e) {
    errors.proactive = tickError(e);
  }

  // Once a day: ERP people (new, disabled, removed) mirrored into Connect members. Writes its own System Logs row (source "erp-org").
  try {
    summary.erpOrg = await withEgressCaller("cron:erpOrg", () => sweepErpOrg());
  } catch (e) {
    errors.erpOrg = tickError(e);
  }

  // Once a day: Hookka and Conts people (their own ERPs) mirrored into Connect members. Source "erp-directory".
  try {
    summary.erpDirectory = await withEgressCaller("cron:erpDirectory", () => sweepOtherErpDirectories());
  } catch (e) {
    errors.erpDirectory = tickError(e);
  }

  // Files the AI Connector held for a proposal, past their time (lib/mcp/ai-files.ts).
  try {
    await withEgressCaller("cron:aiFiles", async () => {
      await ensureMcpTables(getDb());
      await dropOldAiFiles(getDb());
    });
  } catch (e) {
    errors.aiFiles = tickError(e);
  }

  // AI Connector call log (phase 2): the redacted question text is kept QUESTION_RETENTION_DAYS (180) days.
  try {
    summary.mcpQuestionsCleared = await purgeOldQuestions(getDb(), QUESTION_RETENTION_DAYS);
  } catch (e) {
    errors.mcpQuestions = tickError(e);
  }

  // Last, so it sees what this tick did. About every 4 minutes; nothing without the hub key (lib/health-report.ts).
  try {
    summary.health = await withEgressCaller("cron:health", () => sendHealthReportToHub({ summary, errors }));
  } catch (e) {
    errors.health = tickError(e);
  }

  const hadError = Object.keys(errors).length > 0;
  // One System Logs row per tick that actually did something or failed — a tick
  // that resumed nothing and sent nothing writes nothing, so the log stays readable.
  const didWork =
    (summary.delays as { resumed?: number })?.resumed ||
    (summary.campaigns as { campaigns?: number })?.campaigns ||
    (summary.pickUp as { picked?: number })?.picked ||
    (summary.erpAnswers as { tried?: number })?.tried ||
    summary.held ||
    summary.signOuts ||
    (summary.drip as { sent?: number })?.sent ||
    (summary.erpPayments as { attempted?: number })?.attempted ||
    (summary.erpMarks as { changed?: number })?.changed ||
    (summary.proactive as { briefsSent?: number })?.briefsSent ||
    (summary.proactive as { briefsFailed?: number })?.briefsFailed ||
    (summary.proactive as { alertEmails?: number })?.alertEmails ||
    hadError;
  if (didWork) {
    try {
      await getDb()
        .insert(webhookEvent)
        .values({
          source: "cron",
          eventType: hadError ? "cron:tick:error" : "cron:tick:ok",
          payload: { ...summary, ...(hadError ? { errors } : {}) },
          processed: true,
        });
    } catch {
      // Logging must never fail the tick.
    }
  }

  return NextResponse.json({ ok: !hadError, ...summary, ...(hadError ? { errors } : {}) });
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    service: "cron",
    hint: "POST with x-cron-key; driven by the Cloudflare Cron Trigger via worker.ts",
  });
}
