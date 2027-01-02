// Pure smoke for the daily AI-cost summary to the IT Hub (src/lib/ai-usage-hub-core.ts):
// the exact shape the hub's POST /api/v1/sys/ai-usage validates (vendor "Anthropic",
// days of YYYY-MM-DD with rows of module + usd + calls), Anthropic's disjoint token
// counts priced apart, and that an emptied day still goes out so the hub empties too.
//   node scripts/smoke-ai-usage-hub.mjs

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

const { PRICES, costUsd, lastUtcDays, buildAiUsageReport } = await load("../src/lib/ai-usage-hub-core.ts");

// ── pricing ──────────────────────────────────────────────────────
const zero = { input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0 };
const c = (model, over) => costUsd(model, { ...zero, ...over });
assert(c("claude-haiku-5-5", { input: 1_000_000 }) === PRICES["claude-haiku-5-5"].input, "input priced per million");
assert(c("claude-sonnet-5-5", { output: 2_000_000 }) === 20, "output has its own price");
assert(c("claude-sonnet-5-5", { cacheRead: 1_000_000 }) === 0.1 && c("claude-sonnet-5-5", { write5m: 1_000_000 }) === 2.5, "cache reads and writes priced apart");
assert(c("claude-sonnet-5-5", { write1h: 1_000_000 }) === 2 * PRICES["claude-sonnet-5-5"].input, "the 1-hour cache is billed at 2x input");
assert(c("claude-haiku-5-5-20270101", { input: 1_000_000 }) === c("claude-haiku-5-5", { input: 1_000_000 }), "a dated model id finds its family");
assert(c("claude-new-thing", { input: 1_000_000 }) === PRICES["claude-sonnet-4-6"].input, "an unknown model is priced, not dropped");
assert(Object.values(PRICES).every((p) => p.write1h === 2 * p.input), "every 1-hour cache price is 2x input");

// ── the days sent ────────────────────────────────────────────────
const now = new Date("2027-01-02T10:00:00Z");
const days = lastUtcDays(now, 8);
assert(days.length === 8 && days[0] === "2026-12-26" && days[7] === "2027-01-02", `UTC days, oldest first: ${days}`);
assert(lastUtcDays(new Date("2027-01-01T00:10:00Z"), 2).join() === "2026-12-31,2027-01-01", "the UTC day turns at midnight UTC");

// ── the report the hub validates ─────────────────────────────────
const row = (over) => ({ day: "2027-01-02", company: "HOUZS", feature: "agent_reply", model: "claude-haiku-5-5", calls: 1, ...zero, ...over });
const report = buildAiUsageReport(days, [
  row({ input: 400_000, output: 100_000, calls: 3 }),
  row({ input: 600_000, model: "claude-haiku-5-5-20270101", calls: 2 }), // models add up within a feature
  row({ day: "2027-01-01", company: null, feature: "receipt_read", model: "claude-sonnet-5-5", input: 1_000_000 }),
  row({ day: "2025-01-01", input: 9e12 }), // outside the window: never sent
]);
assert(report.vendor === "Anthropic", "the hub accepts exactly this vendor");
assert(report.days.length === 8 && report.days.every((d, i) => d.day === days[i]), "every day is sent, empty ones too, because the hub replaces each day it gets");
assert(report.days[0].rows.length === 0, "an emptied day goes out empty");
const jan2 = report.days[7].rows;
assert(jan2.length === 1 && jan2[0].module === "agent_reply" && jan2[0].company === "HOUZS" && jan2[0].calls === 5, `one row per company and feature: ${JSON.stringify(jan2)}`);
assert(jan2[0].usd === 1.5 && jan2[0].input_tokens === 1_000_000 && jan2[0].output_tokens === 100_000, `priced and summed: ${JSON.stringify(jan2)}`);
const jan1 = report.days[6].rows[0];
assert(jan1.company === null && jan1.module === "receipt_read" && jan1.usd === 2, "no company is sent as null and counts for Connect on the hub");
assert(report.days.every((d) => d.rows.every((r) => Number.isFinite(r.usd) && r.usd >= 0 && typeof r.module === "string" && r.module)), "every row carries the module and a usd of 0 or more the hub demands");
const cents = buildAiUsageReport(["2027-01-02"], [row({ input: 1 }), row({ input: 2 })]);
assert(cents.days[0].rows[0].usd === Math.round(cents.days[0].rows[0].usd * 1e6) / 1e6, "usd rounded to a millionth, never a float tail");

// A day, company and feature apart stay apart.
const split = buildAiUsageReport(["2027-01-01", "2027-01-02"], [row({}), row({ company: "HOOKKA" }), row({ feature: "connection_test" }), row({ day: "2027-01-01" })]);
assert(split.days[1].rows.length === 3 && split.days[0].rows.length === 1, `grouped by day, company and feature: ${JSON.stringify(split.days)}`);

console.log(`ai usage hub smoke: ${n} assertions passed`);
