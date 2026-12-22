/** The menu's Pending item: a Pending chat goes back to Open, any other chat can be marked Pending. */
export function pendingToggle(pending: boolean): { label: "markPending" | "removePending"; status: "PENDING" | "OPEN" } {
  return pending ? { label: "removePending", status: "OPEN" } : { label: "markPending", status: "PENDING" };
}
