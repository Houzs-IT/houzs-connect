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

const { buildHealthReport, publishedAt, scrub, MAX_COUNTS, MAX_CHECKS, MAX_PROBLEMS } = await load("../src/lib/health-report-core.ts");

const now = new Date("2026-12-26T04:00:00Z");
const quiet = {
  now,
  buildId: "1a2b3c4d5e6f",
  db: { ok: true, latency_ms: 12 },
  storage: { bound: true, ok: true, latency_ms: 20 },
  messages: { out24h: 100, failed24h: 0, waiting: 0 },
  automations: { failedCalls24h: 0, stuck: 0, overdue: 0 },
  drip: { overdue: 0 },
  payments: { pending: 0, manyTries: 0, blocked: 0 },
  ticks: { errors24h: 0, errors1h: 0 },
  problems: [],
};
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
assert(level({ messages: { out24h: 100, failed24h: 3, waiting: 2 } }, "messages_failed") === "warning", "a few failures warn");
assert(level({ messages: { out24h: 30, failed24h: 19, waiting: 0 } }, "messages_failed") === "warning", "too few to call sending broken");
assert(level({ messages: { out24h: 30, failed24h: 20, waiting: 0 } }, "messages_failed") === "critical", "most messages failing pages IT");
assert(level({ messages: { out24h: 100, failed24h: 0, waiting: 1 } }, "messages_waiting") === "warning", "a backlog is a warning");
assert(level({ messages: { out24h: 100, failed24h: 0, waiting: 50 } }, "messages_waiting") === "critical", "a large one pages");
assert(level({ automations: { failedCalls24h: 500, stuck: 9, overdue: 0 } }, "automation_failed") === "warning", "automation errors never page");
assert(level({ automations: { failedCalls24h: 0, stuck: 0, overdue: 3 } }, "automation_overdue") === "warning", "late steps warn");
assert(level({ drip: { overdue: 50 } }, "drip_overdue") === "critical", "follow-ups stopped pages");
assert(level({ payments: { pending: 2, manyTries: 0, blocked: 0 } }, "erp_payments") === "ok", "a payment on its way is normal");
assert(level({ payments: { pending: 0, manyTries: 0, blocked: 1 } }, "erp_payments") === "warning", "a blocked one needs a person");
assert(level({ ticks: { errors24h: 40, errors1h: 2 } }, "scheduled_jobs") === "warning", "old errors warn");
assert(level({ ticks: { errors24h: 40, errors1h: 15 } }, "scheduled_jobs") === "critical", "failing all hour pages");

// ── honest when something could not be read ──────────────────────
const blind = buildHealthReport({ ...quiet, messages: null, automations: null, drip: null, payments: null, ticks: null });
assert(blind.ok === true, "only the database check makes ok false");
assert(blind.checks.filter((c) => c.value === "?" && c.status === "warning").length === 7, `unread is a warning: ${JSON.stringify(blind.checks)}`);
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

console.log(`health report smoke: ${n} assertions passed`);
