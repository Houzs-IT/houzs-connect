/** True while WhatsApp still takes a typed message: 24 hours from the customer's last one. */
export function windowOpen(windowExpiresAt: string | Date | null | undefined, now: number): boolean {
  if (!windowExpiresAt) return false;
  const t = new Date(windowExpiresAt).getTime();
  return Number.isFinite(t) && t > now;
}

export const WINDOW_CLOSED = "The 24-hour reply window is closed, so WhatsApp refuses anything but an approved template. Send a template instead.";
