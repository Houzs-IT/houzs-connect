// Pure smoke for who auto-assignment picks (no DB, no network, no clock).
//
// Pins src/lib/assignment/choose.ts: online first, fewest open chats, each
// member's limit, and that a chat never goes to an account nobody can open it
// from: one that has never signed in to Connect, or one that is switched off.
// Those accounts hold no chats, so "fewest open chats" used to pick exactly them
// whenever nobody was online.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { chooseAssignee } = await import("../src/lib/assignment/choose.ts");

const agent = (id, concurrencyLimit = 0) => ({ id, concurrencyLimit });
const seenAt = new Date("2026-12-01T02:00:00Z");
// companyPresence lists only accounts that can sign in; `lastSeen` is null until the first sign-in.
const online = (id) => ({ id, lastSeen: seenAt, online: true });
const away = (id) => ({ id, lastSeen: seenAt, online: false });
const never = (id) => ({ id, lastSeen: null, online: false });
const load = (o) => new Map(Object.entries(o));
const pick = (agents, open, presence) => chooseAssignee(agents, load(open), presence);
const same = (got, id, strategy) => !!got && got.id === id && got.strategy === strategy;

// Online first, fewest open chats among them.
assert(same(pick([agent("a"), agent("b")], { a: 5, b: 2 }, [online("a"), online("b")]), "b", "least-load-online"), "the online agent with fewer open chats");
assert(same(pick([agent("a"), agent("b")], { a: 5, b: 0 }, [online("a"), away("b")]), "a", "least-load-online"), "an online agent before an idle one who is away");
assert(same(pick([agent("b"), agent("a")], { a: 3, b: 3 }, [online("a"), online("b")]), "a", "least-load-online"), "a tie goes to the lower id, whatever the order");
assert(same(pick([agent("a"), agent("b")], {}, [online("a"), online("b")]), "a", "least-load-online"), "nobody holds a chat yet: still the lower id");

// Nobody online: the least loaded of the people who use Connect.
assert(same(pick([agent("a"), agent("b")], { a: 9, b: 4 }, [away("a"), away("b")]), "b", "least-load-fallback"), "nobody online: fewest open chats among those who have signed in");

// The department also holds accounts nobody has signed in to (drivers,
// warehouse) and accounts that are switched off. They hold no chats.
const dept = [agent("a-driver"), agent("b-off"), agent("c-agent"), agent("d-agent")];
const open = { "c-agent": 7, "d-agent": 12 };
const nobodyOnline = [never("a-driver"), away("c-agent"), away("d-agent")]; // b-off is not listed: it cannot sign in
assert(same(pick(dept, open, nobodyOnline), "c-agent", "least-load-fallback"), "never the account that has not signed in, never the one switched off");
assert(same(pick(dept, open, [never("a-driver"), away("c-agent"), online("d-agent")]), "d-agent", "least-load-online"), "and an online agent still comes first");
assert(pick([agent("a-driver"), agent("b-off")], {}, [never("a-driver")]) === null, "nobody who can open it: the chat stays unassigned");
// What companyPresence hands back when the last sign-ins cannot be read: everybody, with none.
assert(pick(dept, open, dept.map((a) => never(a.id))) === null, "last sign-ins could not be read: assign to nobody rather than to anybody");
assert(pick(dept, open, []) === null, "and the same with nobody listed");
assert(pick([], {}, [online("a")]) === null, "nobody in the department");

// A member's limit (0 = none).
assert(same(pick([agent("a", 3), agent("b")], { a: 3, b: 8 }, [online("a"), online("b")]), "b", "least-load-online"), "an agent at their limit is passed over");
assert(same(pick([agent("a", 3), agent("b")], { a: 2, b: 8 }, [online("a"), online("b")]), "a", "least-load-online"), "under the limit still counts");
assert(same(pick([agent("a", 1), agent("b")], { a: 1, b: 8 }, [online("a"), away("b")]), "b", "least-load-fallback"), "the only online agent is full: the others who use Connect");
assert(pick([agent("a", 1)], { a: 1 }, [online("a")]) === null, "everyone full: unassigned");

// Someone online who is not a candidate (another department) is not chosen.
assert(same(pick([agent("a")], { a: 4 }, [online("z"), away("a")]), "a", "least-load-fallback"), "only the candidates are ever chosen");

// That auto-assign.ts chooses through this function, and what it writes down: scripts/smoke-inbound-flows.mjs.

console.log(`smoke-assign-choice: ok (${n} assertions)`);
