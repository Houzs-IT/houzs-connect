// Runs the calls of other systems that were kept during maintenance (held.ts holdCall), each through
// the same function as its own address.

import { keyOwner } from "@/lib/api-keys";
import { sendApiMessage } from "@/lib/api-messages";
import { handleDriverEvent, type DriverEventPayload, type ErpWebhookPayload } from "@/lib/automation/dispatch";
import { receiveErpWebhook } from "@/lib/automation/erp-once";
import { isStageSignal } from "@/lib/automation/stages";
import type { KeptCall } from "./held";

const TOO_LATE_MS = 30 * 60_000;

/** What to write in System Logs; "check:..." means a person has to look (humanise.ts has the words). */
export async function runKeptCall(call: KeptCall, arrived: Date): Promise<string> {
  if (call.kind === "message") {
    const owner = await keyOwner(call.keyHash, call.onBehalf);
    if (!owner) return "kept:unknown-key";
    const res = await sendApiMessage(owner.companyId, call.body);
    return res.ok ? "kept:done" : "check:call-refused";
  }
  // "The driver is on the way" hours later is wrong, and the customer would act on it. Delivered and failed stay true.
  const passing = call.kind === "driver" && (call.body.event === "EN_ROUTE" || call.body.event === "ARRIVED");
  if (passing && Date.now() - arrived.getTime() > TOO_LATE_MS) return "check:call-too-late";
  const result = call.kind === "erp"
    ? (await receiveErpWebhook(call.body as unknown as ErpWebhookPayload)).body
    : await handleDriverEvent(call.body as unknown as DriverEventPayload);
  const triggered = "triggered" in result ? (result.triggered as string[] | undefined) : undefined;
  // The ERP had sent the same event before the closing, and how that one ended is not known.
  if (!result.ok) return "duplicate" in result ? "check:call-maybe-done" : "check:call-refused";
  const asked = call.kind === "erp" ? call.body.automation : null;
  // A stage signal only moves a tag: with no chat to tag there is nothing for a person to send.
  const nothingSent = typeof asked === "string" && !isStageSignal(asked) && !asked.startsWith("__") && !triggered?.length;
  return nothingSent ? "check:call-nothing-sent" : "kept:done";
}
