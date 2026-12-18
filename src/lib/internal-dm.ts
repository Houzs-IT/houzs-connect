// Direct messages between staff of different companies (owner decision 2026-12-18:
// every user can find every other user and message them; customer conversations
// stay per company). No next/* imports, so scripts/smoke-internal-dm.mjs runs it.

/** The one DM between two members: the same key whoever opens it first. */
export function dmKey(a: string, b: string): string {
  return [a, b].sort().join(":");
}

/**
 * The company a DM row is filed under. Both people compute the same answer
 * (the company of the member whose id sorts first), so the unique index on
 * (company_id, dm_key) still allows exactly one DM per pair. For two people in
 * one company it is that company, as before.
 */
export function dmHome(a: { id: string; companyId: string }, b: { id: string; companyId: string }): string {
  return a.id < b.id ? a.companyId : b.companyId;
}

/**
 * A customer conversation belongs to one company. Linking it into a message
 * shows its card (customer name, phone, order) to everyone in the channel, so
 * in a DM it is allowed only when every member is in the conversation's
 * company. Channels are company-scoped already.
 */
export function conversationLinkAllowed(channelKind: "channel" | "dm", memberCompanyIds: string[], conversationCompanyId: string): boolean {
  if (channelKind !== "dm") return true;
  return memberCompanyIds.every((id) => id === conversationCompanyId);
}
