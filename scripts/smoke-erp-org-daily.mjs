// Pure smoke (no DB, no ERP): the daily member sync runs once a day after 02:00
// Malaysia time, retries a failure an hour later, and refuses a run that would
// deactivate many people at once.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default ? m.default : m;
};
const S = await load("../src/lib/sync/erp-org-schedule.ts");

// Malaysia is UTC+8: 02:30 MYT = 18:30 UTC the day before.
const at = (iso) => new Date(iso);
const mytMorning = at("2026-12-19T18:30:00Z"); // 2026-12-20 02:30 MYT
const mytBefore = at("2026-12-19T17:30:00Z"); // 2026-12-20 01:30 MYT
const mytNoon = at("2026-12-20T04:00:00Z"); // 2026-12-20 12:00 MYT

assert(S.orgSyncDue(null, mytBefore) === false, "not before 02:00 Malaysia time");
assert(S.orgSyncDue(null, mytMorning) === true, "never ran: due from 02:00");
assert(S.orgSyncDue({ settled: true, at: at("2026-12-19T18:40:00Z") }, mytNoon) === false, "already ran today (MYT): not again");
assert(S.orgSyncDue({ settled: true, at: at("2026-12-19T19:00:00Z") }, mytNoon) === false, "ran 03:00 MYT today: not again at noon");
assert(S.orgSyncDue({ settled: true, at: at("2026-12-18T19:00:00Z") }, at("2026-12-19T19:00:00Z")) === true, "ran 03:00 MYT yesterday: due again at 03:00 today");
assert(S.orgSyncDue({ settled: false, at: at("2026-12-20T03:30:00Z") }, mytNoon) === false, "failed 30 minutes ago: wait");
assert(S.orgSyncDue({ settled: false, at: at("2026-12-20T02:30:00Z") }, mytNoon) === true, "failed over an hour ago: retry");

assert(S.deactivationBlocked(0) === false && S.deactivationBlocked(10) === false, "up to 10 deactivations apply");
assert(S.deactivationBlocked(11) === true, "11 deactivations in one run are held back for review");

console.log(`smoke-erp-org-daily: ${n} assertions passed`);
