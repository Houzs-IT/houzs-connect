import { REST_ALLOWED_HOSTS } from "./rest";

/*
  A customer's answer that a flow could not hand over: a call_rest_api step the
  engine logged as failed. The engine carries on (engine.ts), so the customer is
  still thanked and nothing else says that the other system kept its old state. A
  call that got no reply in time is one too, though the other system may have saved
  the answer all the same: so the texts say "may not have been saved".

  Read from automation_run.log: the line on the thread and the step in the
  Automation card (lib/automation/progress.ts), and the bell and browser alert
  (lib/notifications.ts), all ask this one function, so they count the same calls
  as failed. How far back each looks is its own: the thread shows the customer's
  newest runs, the bell the last few days.
  Pure, no database; test scripts/smoke-sync-failures.mjs.
*/

export type FailedCall = {
  /** Where the entry sits in the run's log. */
  index: number;
  /** When the call was made. ISO, UTC: safe to compare as text. */
  at: string;
  /** The call was to the ERP. False for any other system, and for an address that is not one. */
  erp: boolean;
};

/**
 * The step's address is the ERP's. "{callback_url}" (or with double braces, vars.ts
 * takes both) is too: the ERP sends its own address with each order (order-pin.ts), and
 * it stays unfilled for a customer the ERP has never messaged.
 */
export function toErp(url: unknown): boolean {
  if (typeof url !== "string") return false;
  if (/^\{\{?\s*callback_url\s*\}?\}$/.test(url.trim())) return true;
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return (REST_ALLOWED_HOSTS as readonly string[]).includes(host);
  } catch {
    return false; // no address at all
  }
}

/**
 * The failed hand-overs in a run's log: call_rest_api entries with `ok` false and
 * a method other than GET (a GET only reads). A step skipped in a preview has no
 * `ok` and does not count, nor does a call that got through on a later try. A log or an entry of any other shape is passed over.
 */
export function failedCalls(log: unknown): FailedCall[] {
  if (!Array.isArray(log)) return [];
  const out: FailedCall[] = [];
  log.forEach((entry: unknown, index: number) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const e = entry as Record<string, unknown>;
    if (e.type !== "call_rest_api" || e.ok !== false) return;
    // It failed then, and got through later (answer-retry.ts): the ERP has the answer.
    if (typeof e.resentAt === "string") return;
    // The engine always writes the method. An entry without one counts: POST is the step's default.
    if (typeof e.method === "string" && e.method.trim().toUpperCase() === "GET") return;
    // No time it can read: it cannot be placed on the thread, or told from an older one.
    const time = typeof e.at === "string" ? Date.parse(e.at) : NaN;
    if (Number.isNaN(time)) return;
    out.push({ index, at: new Date(time).toISOString(), erp: toErp(e.url) });
  });
  return out;
}
