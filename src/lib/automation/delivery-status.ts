/**
 * Which order the contact's Delivery status belongs to.
 *
 * A contact is one row per phone, and the ERP's half-hourly sync rewrites ref_1
 * (by order number) without touching the status a flow wrote. A customer who
 * confirmed their SECOND order therefore showed "Done Scheduling" beside the
 * first one. So the flow's write records the order(s) its run was sent for.
 */
export const DELIVERY_STATUS_KEY = "delivery_message_status_1";
/** Comma-joined doc numbers the status answers for; '' = not known. */
export const DELIVERY_STATUS_REF_KEY = "delivery_message_status_ref";

/** The order(s) a run answers for: the whole bundle, else its one order. */
export function statusOrderRef(pinned: Record<string, string>): string {
  return pinned.refs_all || pinned.ref_1 || "";
}

/** The order(s) to name beside the status, or null when it is `orderRef`'s own
 *  (or was written before the order was recorded). */
export function otherStatusOrder(attrs: Record<string, string | undefined>, orderRef: string | undefined): string | null {
  const refs = (attrs[DELIVERY_STATUS_REF_KEY] ?? "").split(",").map((r) => r.trim()).filter(Boolean);
  return refs.length && !refs.includes(orderRef ?? "") ? refs.join(", ") : null;
}
