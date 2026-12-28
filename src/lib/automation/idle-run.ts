// Whether a finished run did anything a person could see.
//
// A guard that fires on every message to its number (Delivery Lock, Opt In/Out)
// and ends having only checked its conditions did nothing: no message, no tag, no
// question. The thread and the card already leave such a run out (progress.ts
// `notIdle`, HC-0174: the same rule as a WHERE clause). This is that rule for
// one run in hand, so the inbound path can tell "a flow took this message" from
// "a flow looked at it and had nothing to say" (dispatch.ts handleInboundMessage).
//
// Pure; pinned by scripts/smoke-idle-run.mjs. Keep it and `notIdle` saying the
// same thing: idle = completed, with nothing in the log but router matches.

/**
 * The engine logs a router only when one of its rules matched, and never logs
 * the trigger or the end (engine.ts execNode). So a guard that fell straight
 * through leaves an empty log, and one whose first check matched leaves router
 * entries only. A run that is still running, waiting or paused is never idle:
 * it is holding the conversation.
 *
 * Known limit, shared with `notIdle`: set_status is the one step that does
 * something and logs nothing, so a flow that ONLY changes a conversation's
 * status still reads as idle. (The engine writes a text `type` on every entry;
 * an entry with none is not a step.)
 */
export function isIdleRun(status: string, log: unknown): boolean {
  if (status !== "completed") return false;
  const entries = Array.isArray(log) ? log : log == null ? [] : [log];
  return !entries.some((e) => {
    const type = e && typeof e === "object" ? (e as { type?: unknown }).type : undefined;
    return typeof type === "string" && type !== "criteria_router";
  });
}
