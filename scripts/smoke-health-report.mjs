// Pure smoke for the report Connect sends the IT Hub (src/lib/health-report-core.ts):
// the shape the hub reads, its limits of 40 / 40 / 30, and that each level says
// what is true: "critical" pages IT, an unread number is never shown as zero.
//   node scripts/smoke-health-report.mjs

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

const { buildHealthReport, oneWorkingDayBefore, publishedAt, scrub, MAX_COUNTS, MAX_CHECKS, MAX_PROBLEMS } = await load("../src/lib/health-report-core.ts");

const now = new Date("2026-12-26T04:00:00Z");
const quiet = {
  now,
  buildId: "1a2b3c4d5e6f",
  db: { ok: true, latency_ms: 12 },
  storage: { bound: true, ok: true, latency_ms: 20 },
  messages: { in24h: 139, out24h: 100, failed24h: 0, unreachable24h: 0, held24h: 0, unknown24h: 0, waiting: 0 },
  size: { databaseBytes: 1.25 * 1024 ** 3, connectBytes: 300 * 1024 ** 2 },
  automations: { failedCalls24h: 0, stuck: 0, overdue: 0 },
  drip: { overdue: 0 },
  payments: { pending: 0, manyTries: 0, blocked: 0, manual: 0 },
  slips: { waiting: 0, late: 0 },
  deliveries: { unfinished: 0, person: 0 },
  answers: { waiting: 0, person: 0 },
  staffLists: [{ name: "Houzs ERP", last: "ok", goodHours: 5 }, { name: "Hookka and The Conts", last: "ok", goodHours: 25 }],
  ticks: { errors24h: 0, errors2h: 0, errors1h: 0, errors11m: 0 },
  errors: { server: 0, screen: 0 },
  ai: { calls1h: 3, errors1h: 0, calls24h: 40, errors24h: 0 },
  turnstile: { configured: true, ok: true, latency_ms: 120 },
  problems: [],
};
const get = (over, key) => buildHealthReport({ ...quiet, ...over }).checks.find((c) => c.key === key);
const level = (over, key) => buildHealthReport({ ...quiet, ...over }).checks.find((c) => c.key === key)?.status;

// ── shape and limits ─────────────────────────────────────────────
const r = buildHealthReport(quiet);
assert(r.ok === true && r.time === "2026-12-26T04:00:00.000Z" && r.db.ok, "a quiet system reports ok");
assert(r.checks.every((c) => c.status === "ok"), `all ok: ${JSON.stringify(r.checks)}`);
assert(!("published_at" in r), "a commit id is not a time");
assert(MAX_COUNTS === 40 && MAX_CHECKS === 40 && MAX_PROBLEMS === 30, "hub limits");
assert(Object.keys(r.counts).length <= 40 && r.checks.length <= 40, "within limits");
assert(new Set(r.checks.map((c) => c.key)).size === r.checks.length, "keys are unique");

const long = "x".repeat(1000);
const full = buildHealthReport({
  ...quiet,
  db: { ok: true, latency_ms: 1, error: long },
  problems: Array.from({ length: 80 }, (_, i) => ({ at: new Date(now.getTime() - i * 1000).toISOString(), what: long, where: long, error: long })),
});
assert(full.problems.length === 30, "problems capped at 30");
assert(full.problems[0].at === now.toISOString(), "the newest problems are the ones kept");
assert(full.problems.every((p) => p.what.length <= 200 && p.where.length <= 120 && p.error.length <= 300), "problem text capped");
assert(full.db.error.length <= 200, "db error capped");
assert(full.checks.every((c) => c.value.length <= 40 && c.summary.length <= 200 && (c.detail ?? "").length <= 400), "check text capped");
assert(JSON.stringify(full).length < 64 * 1024, "under the 64 KB body limit");

// ── levels ───────────────────────────────────────────────────────
assert(level({ messages: { in24h: 0, out24h: 100, failed24h: 3, unreachable24h: 0, held24h: 0, unknown24h: 0, waiting: 2 } }, "messages_failed") === "warning", "a few failures warn");
const gone = get({ messages: { in24h: 0, out24h: 438, failed24h: 1, unreachable24h: 1, held24h: 0, unknown24h: 0, waiting: 0 } }, "messages_failed");
assert(gone.status === "ok" && gone.summary === "1 of 438 messages sent in 24 hours failed, 1 because the customer's number cannot receive", `a number that cannot receive is said, not warned: ${JSON.stringify(gone)}`);
assert(level({ messages: { in24h: 0, out24h: 100, failed24h: 3, unreachable24h: 2, held24h: 0, unknown24h: 0, waiting: 0 } }, "messages_failed") === "warning", "one failure of ours among them still warns");
assert(level({ messages: { in24h: 0, out24h: 30, failed24h: 20, unreachable24h: 20, held24h: 0, unknown24h: 0, waiting: 0 } }, "messages_failed") === "critical", "most messages failing still pages IT");
assert(level({ messages: { in24h: 0, out24h: 30, failed24h: 19, unreachable24h: 0, held24h: 0, unknown24h: 0, waiting: 0 } }, "messages_failed") === "warning", "too few to call sending broken");
assert(level({ messages: { in24h: 0, out24h: 30, failed24h: 20, unreachable24h: 0, held24h: 0, unknown24h: 0, waiting: 0 } }, "messages_failed") === "critical", "most messages failing pages IT");
assert(level({ messages: { in24h: 0, out24h: 100, failed24h: 0, unreachable24h: 0, held24h: 0, unknown24h: 0, waiting: 1 } }, "messages_waiting") === "warning", "a backlog is a warning");
assert(level({ messages: { in24h: 0, out24h: 100, failed24h: 0, unreachable24h: 0, held24h: 0, unknown24h: 0, waiting: 50 } }, "messages_waiting") === "critical", "a large one pages");
assert(level({ automations: { failedCalls24h: 500, stuck: 9, overdue: 0 } }, "automation_failed") === "warning", "automation errors never page");
assert(level({ automations: { failedCalls24h: 0, stuck: 0, overdue: 3 } }, "automation_overdue") === "warning", "late steps warn");
assert(level({ drip: { overdue: 50 } }, "drip_overdue") === "critical", "follow-ups stopped pages");
assert(level({ payments: { pending: 2, manyTries: 0, blocked: 0, manual: 0 } }, "erp_payments") === "ok", "a payment on its way is normal");
assert(level({ payments: { pending: 0, manyTries: 0, blocked: 1, manual: 0 } }, "erp_payments") === "warning", "a blocked one needs a person");
const refused = get({ payments: { pending: 0, manyTries: 0, blocked: 1, manual: 0 } }, "erp_payments");
assert(/check the order in the ERP\. Already there: press Already keyed in the ERP\. Not there/.test(refused.detail), `look in the ERP first: ${refused.detail}`);
// The ERP took it, but a person must put it on the order: not done.
const byHand = get({ payments: { pending: 0, manyTries: 0, blocked: 0, manual: 43 } }, "erp_payments");
assert(byHand.status === "warning" && byHand.value === "43" && byHand.summary.startsWith("43 not on the order until a person finishes them in the ERP"), `payments that need a person are not shown as done: ${JSON.stringify(byHand)}`);
assert(!/every|took/i.test(byHand.summary), "and nothing says that all is well");
// A run comes every 2 minutes. One that fails is listed and mends itself; the light is for work that is not done.
const ticks = (errors24h, errors2h, errors1h, errors11m) => level({ ticks: { errors24h, errors2h, errors1h, errors11m } }, "scheduled_jobs");
assert(ticks(4, 2, 2, 2) === "ok", "single failures do not warn");
assert(get({ ticks: { errors24h: 2, errors2h: 0, errors1h: 0, errors11m: 0 } }, "scheduled_jobs").summary.startsWith("2 runs had an error"), "but they are said");
assert(ticks(3, 3, 1, 0) === "warning", "3 in 2 hours warn");
assert(ticks(5, 0, 0, 0) === "warning", "5 in a day warn");
assert(ticks(4, 4, 4, 4) === "warning", "4 in a row do not page yet");
assert(ticks(5, 5, 5, 5) === "critical", "5 in a row page");
assert(ticks(40, 20, 15, 2) === "critical", "half of an hour's runs still pages");

// ── work that waits for a person ─────────────────────────────────
assert(level({ deliveries: { unfinished: 1, person: 0 } }, "messages_unfinished") === "critical", "a customer message not finished after 10 minutes pages");
assert(level({ deliveries: { unfinished: 0, person: 2 } }, "messages_unfinished") === "warning", "one a person must look at warns until it is closed");
assert(level({ answers: { waiting: 1, person: 0 } }, "erp_answers") === "warning" && level({ answers: { waiting: 0, person: 1 } }, "erp_answers") === "warning", "an answer the ERP does not have warns");
assert(level({ slips: { waiting: 9, late: 0 } }, "slips_waiting") === "ok" && level({ slips: { waiting: 9, late: 1 } }, "slips_waiting") === "warning", "a slip left for over a working day warns");
const unsure = get({ messages: { in24h: 0, out24h: 9, failed24h: 1, unreachable24h: 0, held24h: 0, unknown24h: 1, waiting: 0 } }, "messages_failed");
assert(unsure.status === "warning" && /1 not known if delivered/.test(unsure.summary) && /ask the customer first/.test(unsure.detail), `not known is said apart: ${JSON.stringify(unsure)}`);

const list = (last, goodHours) => get({ staffLists: [{ name: "Houzs ERP", last: "ok", goodHours: 1 }, { name: "Hookka and The Conts", last, goodHours }] }, "staff_lists");
assert(list("ok", 26).status === "ok" && list("ok", 27).status === "warning", "no good copy in 26 hours warns");
assert(list("blocked", 2).status === "warning" && /Hookka and The Conts: stopped for safety/.test(list("blocked", 2).summary), "a copy stopped for safety warns at once");
assert(list("error", 2).status === "warning" && list(null, null).status === "warning", "a failed one, or none at all, warns");
assert(list("blocked", 200).summary.length <= 200, "fits");
assert(level({ staffLists: [] }, "staff_lists") === "off", "not set up is off, never green");

// One working day: Malaysia time, Saturday and Sunday left out. 2026-12-28 is a Monday.
for (const [nowAt, from] of [
  ["2026-12-30T04:00:00Z", "2026-12-29T04:00:00Z"], // Wednesday noon -> Tuesday noon
  ["2026-12-28T04:00:00Z", "2026-12-25T04:00:00Z"], // Monday noon -> Friday noon
  ["2026-12-27T04:00:00Z", "2026-12-24T16:00:00Z"], // Sunday -> the start of Friday
  ["2026-12-27T16:00:00Z", "2026-12-24T16:00:00Z"], // Monday 00:00 -> the same
]) assert(oneWorkingDayBefore(new Date(nowAt)).toISOString() === new Date(from).toISOString(), `a working day before ${nowAt}: ${oneWorkingDayBefore(new Date(nowAt)).toISOString()}`);

// Meta's own holds (130472, 131049) are said and counted, and do not warn.
const held = get({ messages: { in24h: 0, out24h: 100, failed24h: 6, unreachable24h: 1, held24h: 5, unknown24h: 0, waiting: 0 } }, "messages_failed");
assert(held.status === "ok" && held.value === "6" && held.summary === "6 of 100 messages sent in 24 hours failed, 1 because the customer's number cannot receive, 5 held back by WhatsApp", `held by WhatsApp: ${JSON.stringify(held)}`);
assert(level({ messages: { in24h: 0, out24h: 100, failed24h: 6, unreachable24h: 0, held24h: 5, unknown24h: 0, waiting: 0 } }, "messages_failed") === "warning", "one of ours among them still warns");
assert(get({}, "errors_24h").value === "0" && level({}, "errors_24h") === "ok", "no errors is ok");
const errs = get({ errors: { server: 1, screen: 2 } }, "errors_24h");
assert(errs.status === "warning" && errs.value === "3" && errs.summary === "1 failed on the server, 2 seen on staff screens (24 hours)", `errors: ${JSON.stringify(errs)}`);
assert(level({ errors: { server: 0, screen: 9 } }, "errors_24h") === "ok" && level({ errors: { server: 0, screen: 10 } }, "errors_24h") === "warning", "screens warn from 10");
assert(buildHealthReport({ ...quiet, errors: { server: 1, screen: 2 } }).counts.errors_24h === 3, "counted");

// ── AI calls: a blip mends itself, an outage pages ───────────────
const ai = (calls1h, errors1h, calls24h, errors24h) => level({ ai: { calls1h, errors1h, calls24h, errors24h } }, "ai_errors");
assert(ai(0, 0, 0, 0) === "ok" && get({ ai: { calls1h: 0, errors1h: 0, calls24h: 0, errors24h: 0 } }, "ai_errors").summary === "No AI calls in 24 hours", "no AI use is not a fault");
assert(ai(10, 2, 100, 4) === "ok", "a few failed retries among good calls do not warn");
assert(ai(6, 3, 100, 3) === "warning", "half of the last hour failing warns");
assert(ai(5, 5, 50, 5) === "critical", "every call of the last hour failing pages IT");
assert(ai(4, 4, 50, 4) === "warning", "too few to call it an outage yet");
assert(ai(0, 0, 40, 20) === "warning", "a failing day warns even in a quiet hour");
const aiFull = get({ ai: { calls1h: 5, errors1h: 5, calls24h: 50, errors24h: 9 } }, "ai_errors");
assert(aiFull.summary === "9 of 50 AI calls failed in 24 hours, 5 of 5 in the last hour" && /status\.anthropic\.com/.test(aiFull.detail), `an outage names the place to look: ${JSON.stringify(aiFull)}`);
assert(buildHealthReport(quiet).counts.ai_calls_24h === 40 && buildHealthReport(quiet).counts.ai_errors_24h === 0, "AI calls counted");

// ── Turnstile: it fails closed, so down means nobody signs in ────
assert(level({}, "turnstile") === "ok", "answering is ok");
assert(level({ turnstile: { configured: false, ok: true, latency_ms: 0 } }, "turnstile") === "off", "not set up is off, never green");
const tsDown = get({ turnstile: { configured: true, ok: false, latency_ms: 5000 } }, "turnstile");
assert(tsDown.status === "critical" && /every login is blocked/.test(tsDown.summary), `a Turnstile outage pages: ${JSON.stringify(tsDown)}`);
const tsBad = get({ turnstile: { configured: true, ok: true, latency_ms: 80, badSecret: true } }, "turnstile");
assert(tsBad.status === "critical" && /refuses our secret/.test(tsBad.summary) && /TURNSTILE_SECRET_KEY/.test(tsBad.detail), `a dead secret is its own alert: ${JSON.stringify(tsBad)}`);

// ── load and capacity ────────────────────────────────────────────
const traffic = get({}, "traffic");
assert(traffic.value === "239" && traffic.summary === "239 messages in 24 h" && traffic.status === "ok", `load: ${JSON.stringify(traffic)}`);
assert(r.counts.messages_in_24h === 139 && r.counts.messages_out_24h === 100, "received and sent counted apart");
const none = { in24h: 0, out24h: 0, failed24h: 0, unreachable24h: 0, held24h: 0, unknown24h: 0, waiting: 0 };
const at = (iso) => get({ now: new Date(iso), messages: none }, "traffic");
// 2026-12-22 is a Tuesday; times are UTC, Malaysia is 8 hours ahead.
assert(at("2026-12-22T04:00:00Z").status === "warning" && /intake may be broken/.test(at("2026-12-22T04:00:00Z").summary), "a silent weekday warns");
assert(at("2026-12-25T15:59:00Z").status === "warning", "Friday 23:59 in Malaysia is still a weekday");
assert(at("2026-12-25T16:00:00Z").status === "ok", "Saturday 00:00 in Malaysia is not");
assert(at("2026-12-27T04:00:00Z").status === "ok", "a silent Sunday is normal");
assert(at("2026-12-28T04:00:00Z").status === "ok", "Monday's last 24 hours include Sunday");
assert(at("2026-12-28T16:00:00Z").status === "warning", "Tuesday 00:00: a whole weekday passed");
assert(get({ now: new Date("2026-12-22T04:00:00Z"), messages: { ...none, in24h: 1 } }, "traffic").status === "ok", "one received message is intake working");
const db = get({}, "db_size");
assert(db.value === "1.3 GB" && db.status === "ok" && db.summary.includes("300 MB") && db.summary.includes("shared with the ERP"), `capacity: ${JSON.stringify(db)}`);
assert(r.counts.database_size_mb === 1280 && r.counts.connect_size_mb === 300, "sizes counted in MB");

// ── honest when something could not be read ──────────────────────
const blind = buildHealthReport({ ...quiet, messages: null, size: null, automations: null, drip: null, payments: null, slips: null, deliveries: null, answers: null, staffLists: null, ticks: null, errors: null, ai: null, turnstile: null });
assert(blind.ok === true, "only the database check makes ok false");
assert(blind.checks.filter((c) => c.value === "?" && c.status === "warning").length === 16, `unread is a warning: ${JSON.stringify(blind.checks)}`);
assert(Object.keys(blind.counts).length === 0, "no zero is invented");

const down = buildHealthReport({ ...quiet, db: { ok: false, latency_ms: 10000, error: "no answer" }, messages: null });
assert(down.ok === false && down.db.ok === false, "database down is not ok");
assert(down.checks.map((c) => c.key).join() === "database,files" && down.checks[0].status === "critical", "only what was tried");
assert(buildHealthReport({ ...quiet, storage: { bound: false, ok: false, latency_ms: 0 } }).checks[1].status === "critical", "no file storage pages");
assert(buildHealthReport({ ...quiet, storage: { bound: false, ok: false, latency_ms: 0 } }).ok === true, "storage alone keeps ok");

// ── published_at and scrubbing ───────────────────────────────────
const built = Date.UTC(2026, 11, 20);
assert(publishedAt(built.toString(36), now) === "2026-12-20T00:00:00.000Z", "a clock build id is a time");
assert(publishedAt("dev", now) === undefined && publishedAt("abcdef012345", now) === undefined, "others are not");
assert(publishedAt("zzzzzzzz", now) === undefined, "a time in the future is not one");
const s = scrub("Failed query: select 1\nparams: secret words");
assert(s === "Failed query: select 1", `query values dropped: ${s}`);
const t = scrub("Send to +60 12-345 6789 (ali@example.com) at https://x.test/a?token=abc failed");
assert(!/345|ali@|token=abc/.test(t), `numbers, emails and URL queries dropped: ${t}`);

const { tickError } = await load("../src/lib/safe-error.ts");
const lost = new Error("Failed query: select 1 from x where y = $1\nparams: private words", { cause: Object.assign(new Error("gone"), { code: "CONNECT_TIMEOUT" }) });
assert(tickError(lost) === "CONNECT_TIMEOUT: Failed query: select 1 from x where y = $1", `the cause is said, the values are not: ${tickError(lost)}`);
assert(tickError(new Error("Failed query: select 1")) === "no code: Failed query: select 1", "a query without a cause code");
const caused = (cause) => tickError(new Error("Failed query: select 1\nparams: private words", { cause }));
const dropped = caused(new Error("Network connection lost. private words"));
assert(dropped === "no code (Network connection lost): Failed query: select 1", `a known connection failure is named: ${dropped}`);
const unknown = caused(new TypeError("private words"));
assert(unknown === "no code (TypeError): Failed query: select 1", `otherwise the kind of error, not its text: ${unknown}`);
assert(caused(Object.assign(new Error("private words"), { name: "private words" })) === "no code: Failed query: select 1", "a name that is free text is not used");
assert(caused("private words") === "no code: Failed query: select 1", "a cause that is not an error adds nothing");
assert(tickError(new Error("boom")) === "boom", "any other error keeps its text");

console.log(`health report smoke: ${n} assertions passed`);

// The daily AI-cost summary those health numbers sit beside rides on this CI
// step: PR #427's token could not touch ci.yml (no workflow scope), so the new
// smoke could not get a step of its own. Give it one and drop this line.
await import("./smoke-ai-usage-hub.mjs");
