// The flows the Houzs TMS may start, and what each request must carry. A name here is
// all the TMS's key opens, and no other caller starts one. To add a message, add its
// name and values here and its flow in flows/.
//
// No imports on purpose: flows/ and dispatch.ts both read this.

export const COURIER_PARCEL_PACKED = "Courier Parcel Packed";
export const COURIER_TRACKING_LINK = "Courier Tracking Link";

const TMS_FLOWS = new Map<string, readonly string[]>([
  [COURIER_PARCEL_PACKED, ["company_code", "courier", "sender_name", "pickup_address", "pickup_time", "tracking_no", "order_no"]],
  [COURIER_TRACKING_LINK, ["company_code", "customer_name", "courier", "order_no", "tracking_link", "sender_name"]],
]);

export const TMS_FLOW_NAMES = [...TMS_FLOWS.keys()];

/** The values a request for this flow must carry, or null when it is not the TMS's. */
export function tmsFlowValues(automation: string): readonly string[] | null {
  return TMS_FLOWS.get(automation) ?? null;
}
