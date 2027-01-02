// The daily AI-cost summary Connect sends the Houzs IT Hub (POST /api/v1/sys/ai-usage),
// priced from the token rows of connect.ai_usage (migration 0049). Pure, so
// scripts/smoke-ai-usage-hub.mjs checks it without a database; the read and the
// send are in ai-usage-hub.ts.
//
// The hub calls this "a system's own estimate" and anchors the totals to
// Anthropic's real cost report, which it reads itself with the admin key: the
// amounts here are used as SHARES of that real cost (the same way Hookka ERP's
// src/api/lib/ai-usage.ts sends its own), so a price that drifts from
// Anthropic's changes no total on the hub. Each day sent REPLACES that day for
// Connect, so re-sending the last week every day is safe.

/** USD per million tokens (Anthropic's price page, 2027-01-01, same table as
 *  Hookka ERP). write1h is billed at 2x input. A model missing here is priced
 *  as Sonnet 4.6 — when a new model appears in connect.ai_usage, add its line.
 *  claude-haiku-5-5 is NOT on that copied table: it is priced at Haiku 4.5's
 *  list price until IT checks the price page (the hub only uses shares, above). */
export const PRICES: Record<string, { input: number; output: number; cacheRead: number; write5m: number; write1h: number }> = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, write5m: 2.5, write1h: 4 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, write5m: 3.75, write1h: 6 },
  "claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, write5m: 3.75, write1h: 6 },
  "claude-haiku-5-5": { input: 1, output: 5, cacheRead: 0.1, write5m: 1.25, write1h: 2 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, write5m: 1.25, write1h: 2 },
};

export type TokenCounts = { input: number; output: number; cacheRead: number; write5m: number; write1h: number };

/** Anthropic's input, cache-read and cache-write counts are disjoint. */
export function costUsd(model: string, t: TokenCounts): number {
  const key = Object.keys(PRICES).find((k) => model === k || model.startsWith(`${k}-`));
  const p = PRICES[key ?? "claude-sonnet-4-6"];
  return (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.write5m * p.write5m + t.write1h * p.write1h) / 1_000_000;
}

/** One line of the read: a UTC day's calls of one company, feature and model. */
export type AiDayRow = TokenCounts & { day: string; company: string | null; feature: string; model: string; calls: number };

export type AiUsageReport = {
  vendor: "Anthropic";
  days: { day: string; rows: { company: string | null; module: string; usd: number; calls: number; input_tokens: number; output_tokens: number }[] }[];
};

/** The `count` UTC days ending with `now`'s, oldest first — Anthropic's own cost report runs on UTC days. */
export function lastUtcDays(now: Date, count: number): string[] {
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) out.push(new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10));
  return out;
}

/**
 * Price each row and add models together per day, company and feature. Every
 * day is sent, an empty one too, because the hub replaces each day it gets:
 * a day whose rows were deleted here must also empty out there.
 * `company` is the company's code; the hub maps a billing system's code to
 * that system and counts any other (or null) for Connect itself. The token
 * fields ride along for the record; today's hub reads module, usd and calls.
 */
export function buildAiUsageReport(days: string[], rows: AiDayRow[]): AiUsageReport {
  const wanted = new Map(days.map((d) => [d, new Map<string, AiUsageReport["days"][number]["rows"][number]>()]));
  for (const r of rows) {
    const day = wanted.get(r.day);
    if (!day) continue;
    const key = `${r.company ?? ""}|${r.feature}`;
    const row = day.get(key) ?? { company: r.company, module: r.feature, usd: 0, calls: 0, input_tokens: 0, output_tokens: 0 };
    row.usd += costUsd(r.model, r);
    row.calls += r.calls;
    row.input_tokens += r.input;
    row.output_tokens += r.output;
    day.set(key, row);
  }
  return {
    vendor: "Anthropic",
    days: days.map((day) => ({
      day,
      rows: [...wanted.get(day)!.values()].map((r) => ({ ...r, usd: Math.round(r.usd * 1e6) / 1e6 })),
    })),
  };
}
