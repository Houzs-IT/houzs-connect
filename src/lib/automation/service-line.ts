// Which automation an ERP send for a Service Case runs — the pure half.
//
// One automation sends from one number (automation.channelId). Driver Info,
// Reminder 1-3 and Postpone are shared with normal deliveries, so they are bound
// to the delivery line; a Service Case leg sent through them reached the customer
// from the delivery number while the rest of that case's conversation (Service
// Case Received, Service Arrangement, Service Case Status Update) sat on the
// after-sales line. Each of those flows therefore has a service-line copy, named
// "Service <name>" and bound to the after-sales line, and the dispatcher prefers
// the copy for a send that is about a Service Case leg.
//
// The ERP keeps firing the plain name ("Driver Info"): its own records key on
// that name, and a company whose copy is not enabled yet keeps the shared flow,
// so nothing stops sending between a deploy and a Publish.
//
// No imports on purpose: scripts/smoke-service-line.mjs pins this without a DB.

export const SERVICE_LINE_PREFIX = "Service ";

/** The service-line copy's name for a shared flow: "Driver Info" -> "Service Driver Info". */
export function serviceLineName(automation: string): string {
  return `${SERVICE_LINE_PREFIX}${automation}`;
}

/**
 * The service-line copy to look for before the named automation, or null when
 * this send is not a Service Case leg. Reads `service_job` off THIS payload, not
 * the merged contact: the ERP sets it on every Service Case leg send and sends
 * it empty on a Sales Order send, while the contact may still carry an older
 * case's value.
 */
export function serviceLineCandidate(
  automation: string | undefined,
  attributes: Record<string, string> | undefined
): string | null {
  const name = automation?.trim();
  if (!name || name.startsWith(SERVICE_LINE_PREFIX)) return null;
  if (!attributes?.service_job?.trim()) return null;
  return serviceLineName(name);
}
