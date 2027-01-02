// Pure smoke for the lists behind the health report (src/lib/health-details-core.ts): what was not read is never shown
// as fine, a failed or late job is named with its last good run, and no WhatsApp number leaves, only its business name.
//   node scripts/smoke-health-details.mjs

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();
// A .ts module arrives under "default" on some Node builds.
const load = async (path) => {
  const m = await import(path);
  return m.default ?? m;
};

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { JOBS, goodRuns, jobsSection, errorsSection, numberCheck, servicesSection, databaseSection, NOT_COUNTED } = await load("../src/lib/health-details-core.ts");

const now = new Date("2027-01-01T04:00:00Z");
const ago = (hours) => new Date(now.getTime() - hours * 3_600_000).toISOString();
const quiet = { summary: {}, errors: {} };
const daily = ["hub", "hub-ai", "erp-org", "erp-directory"].map((source) => ({ source, lastAt: ago(9), lastGoodAt: ago(9), lastType: `${source}:ok` }));
const reads = { failed24h: {}, daily };
const jobs = (tick = quiet, r = reads, good = goodRuns({}, tick, now)) => jobsSection(tick, good, r, now);
const row = (section, label) => section.rows.find((x) => x.name === label);

// ── jobs ─────────────────────────────────────────────────────────
const fine = jobs();
assert(fine.status === "ok" && fine.total === Object.keys(JOBS).length, `all fine: ${JSON.stringify(fine)}`);
assert(row(fine, JOBS.erpOrg.label).last_at === ago(9), "a daily job shows its own last run, not this tick");

const failing = { summary: {}, errors: { drip: "Broken for a@b.test +60 12-345 6789" } };
const good = goodRuns({ drip: ago(3) }, failing, now);
const drip = row(jobs(failing, { ...reads, failed24h: { drip: 2 } }, good), JOBS.drip.label);
assert(drip.status === "warning" && drip.last_good_at === ago(3), `its last good run is kept: ${JSON.stringify(drip)}`);
assert(drip.note === "Failed 3 times in 24 hours. Broken for (email) (number)", `note: ${drip.note}`);
assert(!("drip" in goodRuns({}, failing, now)), "a job never seen to work has no last good run");

const late = jobs(quiet, { failed24h: {}, daily: daily.slice(0, 2).map((d) => ({ ...d, lastGoodAt: ago(60) })) });
assert(late.rows.filter((r) => r.status === "warning").length === 4, "an old or missing daily run is a warning");
const stopped = jobs(quiet, { failed24h: {}, daily: daily.map((d) => (d.source === "erp-org" ? { ...d, lastType: "erp-org:blocked" } : d)) });
assert(/stopped itself/.test(row(stopped, JOBS.erpOrg.label).note), "a mirror that stopped itself says so");
const off = jobs({ summary: { erpOrg: { skipped: "ERP_SERVICE_TOKEN is not configured" } }, errors: {} });
assert(row(off, JOBS.erpOrg.label).status === "off", "a job that is not set up is off");
const blind = jobs(quiet, null);
assert(blind.status === "not_measured" && blind.rows.every((r) => r.status === "not_measured"), "with the log unread no job is called fine");

const held = { summary: { held: { done: 1, toPerson: 0, waiting: true } }, errors: {} };
const kept = jobs(held, reads, goodRuns({ drip: ago(3) }, held, now));
assert(row(kept, JOBS.drip.label).status === "not_measured" && row(kept, JOBS.drip.label).last_good_at === ago(3), "a job the tick left out is not said to have run");
assert(row(kept, JOBS.erpPayments.label).status === "ok" && kept.status === "not_measured" && /waiting/.test(kept.summary), kept.summary);
assert(!("campaigns" in goodRuns({}, { summary: {}, errors: { held: "boom" } }, now)), "nor when putting back failed");

// ── WhatsApp numbers ─────────────────────────────────────────────
const number = { name: "Demo Shop", display: "+60 12-345 6789", connection: "CONNECTED", qualityRating: "GREEN", limitTier: "TIER_1K" };
const read = (over = {}, at = ago(2)) => ({ at, numbers: [{ ...number, ...over }] });
const report = { db: { ok: true, latency_ms: 20 }, checks: [{ key: "files", value: "OK", status: "ok", summary: "Answering" }, { key: "db_size", value: "1.0 GB", status: "ok", summary: "1.0 GB" }] };
const intakesOk = [{ name: "TMS driver webhook", configured: true, lastAt: ago(2) }, { name: "The Conts webhook", configured: true, lastAt: ago(30) }];
const freshIntakes = intakesOk.map((i) => ({ ...i, lastAt: ago(2) }));
const shown = servicesSection(read(), freshIntakes, report, now);
assert(shown.status === "ok" && shown.rows[0].value === "Connected, good quality, up to 1,000 customers a day", JSON.stringify(shown.rows[0]));
assert(!/345/.test(JSON.stringify([shown, numberCheck(read(), now)])), "the number itself stays here");

// ── webhooks in: TMS drivers and The Conts ───────────────────────
// 2027-01-01 is a Friday, so the last 24 hours are all weekdays.
const intake = (section, name) => section.rows.find((r) => r.name === name);
const heard = intake(shown, "TMS driver webhook");
assert(heard.status === "ok" && heard.value === "2 h ago" && heard.last_at === ago(2), `a webhook that arrives is fine: ${JSON.stringify(heard)}`);
const stale = servicesSection(read(), intakesOk, report, now);
const silent = intake(stale, "The Conts webhook");
assert(stale.status === "warning" && silent.status === "warning" && /Nothing received in 24 h on weekdays/.test(silent.note), `weekday silence warns: ${JSON.stringify(silent)}`);
assert(/The Conts webhook/.test(stale.summary), `and is named in the summary: ${stale.summary}`);
const sunday = new Date("2027-01-03T04:00:00Z");
assert(intake(servicesSection(read({}, new Date(sunday.getTime() - 2 * 3_600_000).toISOString()), intakesOk, report, sunday), "The Conts webhook").status === "ok", "a quiet Sunday is not a fault");
const never = intake(servicesSection(read(), [{ name: "TMS driver webhook", configured: true, lastAt: null }], report, now), "TMS driver webhook");
assert(never.status === "warning" && never.value === "Never", "configured but never heard from warns on a weekday");
const offIntake = intake(servicesSection(read(), [{ name: "TMS driver webhook", configured: false, lastAt: null }], report, now), "TMS driver webhook");
assert(offIntake.status === "off" && /Not set up/.test(offIntake.note), "no secret on the Worker is off, never green");
const unreadIntakes = servicesSection(read(), null, report, now);
assert(intake(unreadIntakes, "Webhooks in").status === "not_measured" && unreadIntakes.status === "not_measured", "unread intakes are not fine");
assert(intake(servicesSection(read(), [{ name: "The Conts webhook", configured: true, lastAt: ago(80) }], report, now), "The Conts webhook").value === "3 days ago", "an old call says how old");
assert(numberCheck(read({ qualityRating: "RED" }), now).status === "warning", "low quality warns");
const cut = numberCheck(read({ connection: "RESTRICTED" }), now);
assert(cut.status === "critical" && /Demo Shop: Not connected/.test(cut.summary), `a number cut off is said in the alert itself: ${cut.summary}`);
const stillCut = { at: ago(50), numbers: [{ ...number, connection: "RESTRICTED" }, { ...number, name: "Demo Two" }] };
const later = numberCheck(stillCut, now);
assert(later.status === "critical" && /^On 2026-12-30, not read since/.test(later.summary), `a number cut off is not said to be fixed because nobody looked: ${later.summary}`);
const laterRows = servicesSection(stillCut, freshIntakes, report, now).rows;
assert(!laterRows.some((r) => /Demo Two/.test(r.name)) && laterRows[1].status === "not_measured", "the others of that old answer are not shown as fine");
for (const old of [null, read({}, ago(25)), { at: ago(1), numbers: [] }]) {
  assert(numberCheck(old, now).status === "off" && numberCheck(old, now).value === "Not measured", "an old answer is not today's");
  assert(servicesSection(old, freshIntakes, report, now).status === "not_measured", "and not green in the list");
}

// ── errors and database ──────────────────────────────────────────
assert(errorsSection(null, undefined, now, "Could not be read").status === "not_measured", "unread errors are not zero errors");
const errors = errorsSection([{ kind: "server", path: "/inbox/:id", name: "TypeError", version: "abc", n: 4, last: ago(1), total: 1 }], { status: "warning" }, now, "");
assert(errors.status === "warning" && errors.total === 1 && errors.rows[0].count === 4 && errors.rows[0].people === null, JSON.stringify(errors));
const database = databaseSection(report, now);
assert(database.status === "not_measured" && database.rows[0].value === "20 ms", "the load is said to be elsewhere, not fine");
assert(databaseSection({ ...report, db: { ok: false, latency_ms: 9 } }, now).status === "critical", "a dead database");
assert(Object.values(NOT_COUNTED).every((s) => s.status === "not_measured" && s.summary), "what is not counted says so");

console.log(`health details smoke: ${n} assertions passed`);
