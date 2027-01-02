// When each outside system last reached Connect, for the health report's
// services list: the TMS driver webhook and The Conts ERP webhook must keep
// arriving, and a key that silently stopped working must not stay silent.
//
// One marker row per intake, updated in place (the health-report.ts marker
// pattern): a row per call would add hundreds a day to System Logs. "Received"
// means the call passed the shared-secret check — a rejected body still proves
// the sender and its key are alive. Noting it may never fail the webhook.

import { getDb } from "@/db/client";
import { webhookEvent } from "@/db/schema";

export const INTAKES = {
  driver: { name: "TMS driver webhook" },
  theconts: { name: "The Conts webhook" },
} as const;

export type IntakeKind = keyof typeof INTAKES;

export async function noteWebhookIntake(kind: IntakeKind): Promise<void> {
  try {
    const row = { source: "intake", eventType: `intake:${kind}`, payload: {}, processed: true, createdAt: new Date() };
    await getDb()
      .insert(webhookEvent)
      .values({ id: `intake-${kind}`, ...row })
      .onConflictDoUpdate({ target: webhookEvent.id, set: row });
  } catch {
    // The webhook's work matters more than the marker.
  }
}
