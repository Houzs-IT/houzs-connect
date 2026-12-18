// When the daily ERP -> Connect member sync runs, and when it must not apply
// (owner decision 2026-12-18: the sync runs every day by itself, so a person
// disabled or added in the ERP shows up in Connect without anyone triggering it).
// No next/* imports, so scripts/smoke-erp-org-daily.mjs runs it.

/** More soft-deactivations than this in one run is a bad ERP answer, not a staff change: nothing is applied. */
export const MAX_DEACTIVATE = 10;

const RETRY_MS = 60 * 60 * 1000;
const FIRST_HOUR = 2;

const mytDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kuala_Lumpur" });
const mytHour = (d: Date) => Number(d.toLocaleString("en-GB", { timeZone: "Asia/Kuala_Lumpur", hour: "2-digit", hour12: false })) % 24;

/** `settled`: it applied, or was held back for review (neither is retried the same day). A failure is not settled. */
export type LastOrgSync = { settled: boolean; at: Date } | null;

export function orgSyncDue(last: LastOrgSync, now: Date): boolean {
  if (mytHour(now) < FIRST_HOUR) return false;
  if (!last) return true;
  if (last.settled) return mytDay(last.at) !== mytDay(now);
  return now.getTime() - last.at.getTime() >= RETRY_MS;
}

export function deactivationBlocked(deactivate: number): boolean {
  return deactivate > MAX_DEACTIVATE;
}
