"use server";

// Report, block and the chat rules (lib/staff-safety.ts). Everything exported
// here is reachable by anyone signed in, so each checks what the caller can see.

import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { message } from "@/db/schema";
import { ensureInternalTables } from "@/db/ensure-internal";
import { listDrafts } from "@/lib/ai-drafts";
import { mayReadChat } from "@/lib/chat-read";
import { getCurrentMember, getStaffMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { reviewer } from "@/lib/review-writes";
import { isAdminRole } from "@/lib/permissions";
import { agreeRules, closeReport, REPORT_REASONS, saveReport, setDmBlock, teamTarget, type ReportReason, type ReportTarget } from "@/lib/staff-safety";
import { reviewDrafts } from "@/lib/review-examples";
import { isReviewEmail } from "@/lib/store-review";

export type ReportResult = { ok: true } | { ok: false; why: "tooMany" | "gone" };

async function ctx() {
  const me = await getCurrentMember();
  if (!me) return null;
  await ensureInternalTables(getDb());
  return me;
}

export async function agreeChatRules(): Promise<{ ok: boolean }> {
  const me = await ctx();
  if (!me) return { ok: false };
  await agreeRules(getDb(), me.email);
  revalidatePath("/internal", "layout");
  return { ok: true };
}

async function send(me: NonNullable<Awaited<ReturnType<typeof ctx>>>, target: ReportTarget | null, reason: string, note: string): Promise<ReportResult> {
  if (!target || !(REPORT_REASONS as readonly string[]).includes(reason)) return { ok: false, why: "gone" };
  const saved = await saveReport(getDb(), me, target, reason as ReportReason, String(note ?? ""));
  return saved === "ok" ? { ok: true } : { ok: false, why: "tooMany" };
}

/** Report a Team chat message or the person who wrote it, or the other person of a one-to-one chat. */
export async function reportStaff(input: {
  what: "message" | "person";
  messageId?: string | null;
  channelId?: string | null;
  reason: string;
  note: string;
}): Promise<ReportResult> {
  const me = await ctx();
  if (!me || !(await myModules()).includes("internal")) return { ok: false, why: "gone" };
  const what = input.what === "person" ? "person" : "message";
  return send(me, await teamTarget(getDb(), me, { what, messageId: input.messageId, channelId: input.channelId }), input.reason, input.note);
}

/** Report an AI-written answer in a customer chat: a waiting or past AI draft, or an automatic AI reply. */
export async function reportAiAnswer(input: {
  conversationId: string;
  draftId?: string | null;
  messageId?: string | null;
  reason: string;
  note: string;
}): Promise<ReportResult> {
  const me = await getCurrentMember();
  const db = getDb();
  if (me) await ensureInternalTables(db);
  const conversationId = String(input.conversationId ?? "");
  if (!me || !(await mayReadChat(db, me, conversationId))) return { ok: false, why: "gone" };
  let found: { id: string; text: string } | null = null;
  if (input.draftId && isReviewEmail(me.email)) {
    // The one draft it is shown is invented (lib/review-examples.ts).
    const d = reviewDrafts(me, conversationId).find((x) => x.id === input.draftId);
    if (d) found = { id: d.id, text: d.text };
  } else if (input.draftId) {
    const d = (await listDrafts(db, conversationId)).find((x) => x.id === input.draftId);
    if (d) found = { id: d.id, text: d.sentText ?? d.preview };
  } else if (input.messageId) {
    const m = await db.query.message.findFirst({
      columns: { id: true, body: true, interactivePayload: true },
      where: and(eq(message.id, input.messageId), eq(message.conversationId, conversationId)),
    });
    if (m && (m.interactivePayload as { ai?: unknown } | null)?.ai === true) found = { id: m.id, text: m.body ?? "" };
  }
  const target: ReportTarget | null = found && { kind: "ai", target: found.id, reported: null, channelId: null, messageId: found.id, excerpt: found.text };
  return send(me, target, input.reason, input.note);
}

/** Block or unblock the other person of a one-to-one chat of mine. */
export async function setBlocked(channelId: string, blocked: boolean): Promise<{ ok: boolean }> {
  const me = await ctx();
  if (!me || !(await myModules()).includes("internal")) return { ok: false };
  const ok = await setDmBlock(getDb(), me, channelId, blocked);
  revalidatePath("/internal", "layout");
  return { ok };
}

/** Mark a report as dealt with. Only for someone who manages users. */
export async function markReportDone(formData: FormData): Promise<void> {
  // The store review account: its demo company's reports only (staff-safety.ts forManager).
  const demo = await reviewer();
  const me = demo ?? (await getStaffMember());
  if (me) await ensureInternalTables(getDb());
  if (!me || (!demo && (!isAdminRole(me.role) || !(await myModules()).includes("settings")))) return;
  await closeReport(getDb(), me, String(formData.get("id") ?? ""));
  revalidatePath("/settings/reports");
}
