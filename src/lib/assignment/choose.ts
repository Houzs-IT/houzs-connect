// Who an unowned conversation goes to: the pure half of auto-assign.ts.
//
// No imports on purpose: scripts/smoke-assign-choice.mjs pins this without a DB.

export type Candidate = { id: string; concurrencyLimit: number };
/** One row of lib/presence.ts companyPresence: only accounts that can sign in are listed. */
export type SeenMember = { id: string; lastSeen: Date | null; online: boolean };
export type Choice = { id: string; strategy: "least-load-online" | "least-load-fallback" };

/**
 * Fewest open conversations among the ONLINE candidates under their limit; with
 * nobody online, the same among everyone who has signed in to Connect before.
 *
 * `presence` decides who can be chosen at all. An account that is switched off
 * is not in it, and one nobody has ever signed in to has no `lastSeen`: a chat
 * given to either is a chat nobody will open. Those accounts also hold no open
 * chats, so "fewest open chats" picked exactly them first whenever nobody was
 * online. A person has one account per company, and only the one of the company
 * they are working in is stamped: a colleague of a shared inbox counts as away
 * here while they work there.
 */
export function chooseAssignee(
  candidates: readonly Candidate[],
  openBy: ReadonlyMap<string, number>,
  presence: readonly SeenMember[]
): Choice | null {
  const signedIn = new Set(presence.filter((p) => p.lastSeen).map((p) => p.id));
  const online = new Set(presence.filter((p) => p.online).map((p) => p.id));

  // concurrencyLimit 0 = no cap (its default). >0 is a ceiling.
  const underCap = (a: Candidate) => {
    const load = openBy.get(a.id) ?? 0;
    return a.concurrencyLimit > 0 ? load < a.concurrencyLimit : true;
  };
  // Fewest open conversations wins; tie broken by id so the choice is stable.
  const leastLoaded = (pool: Candidate[]): Candidate | null => {
    let best: Candidate | null = null;
    let bestLoad = Infinity;
    for (const a of pool) {
      const load = openBy.get(a.id) ?? 0;
      if (load < bestLoad || (load === bestLoad && best !== null && a.id < best.id)) {
        best = a;
        bestLoad = load;
      }
    }
    return best;
  };

  const eligible = candidates.filter((a) => signedIn.has(a.id) && underCap(a));
  const chosen =
    leastLoaded(eligible.filter((a) => online.has(a.id))) ?? // online first
    leastLoaded(eligible); // nobody online: anyone who uses Connect
  return chosen ? { id: chosen.id, strategy: online.has(chosen.id) ? "least-load-online" : "least-load-fallback" } : null;
}
