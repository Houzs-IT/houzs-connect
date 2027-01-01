/** True while WhatsApp still takes a typed message: 24 hours from the customer's last one. */
export function windowOpen(windowExpiresAt: string | Date | null | undefined, now: number): boolean {
  if (!windowExpiresAt) return false;
  const t = new Date(windowExpiresAt).getTime();
  return Number.isFinite(t) && t > now;
}

export const WINDOW_CLOSED = "The 24-hour reply window is closed, so WhatsApp refuses anything but an approved template. Send a template instead.";

/** Why a send has no known result. Said to staff, on the message itself. */
/** WhatsApp answered, but not whether it took the message: a fault on its side, or no message number. */
export const notKnown = (why: string) => `It is not known whether the customer got this. Check with the customer before sending it again. WhatsApp said: ${why}`;
export const NO_ANSWER = "WhatsApp did not answer, so it is not known whether the customer got this. Check with the customer before sending it again.";
