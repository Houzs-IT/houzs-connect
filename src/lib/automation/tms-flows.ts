// The flows the Houzs TMS may start, and what each request must carry. A name here is
// all the TMS's key opens, and no other caller starts one. To add a message (the
// tracking link to the customer), add its name and values here and its flow in flows/.
//
// No imports on purpose: flows/ and dispatch.ts both read this.

export const COURIER_PARCEL_PACKED = "Courier Parcel Packed";

const TMS_FLOWS = new Map<string, readonly string[]>([
  [COURIER_PARCEL_PACKED, ["company_code", "courier", "sender_name", "pickup_address", "pickup_time", "tracking_no", "order_no"]],
]);

export const TMS_FLOW_NAMES = [...TMS_FLOWS.keys()];

/** The values a request for this flow must carry, or null when it is not the TMS's. */
export function tmsFlowValues(automation: string): readonly string[] | null {
  return TMS_FLOWS.get(automation) ?? null;
}
