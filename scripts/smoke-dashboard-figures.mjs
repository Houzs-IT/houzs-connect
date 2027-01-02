// Real-Postgres smoke for the Dashboard's reply figures and the Live tab's waiting count.
//
// A 90-day window holds more messages than any one read, so the figures must walk
// all of it (recent days showed zero when only the oldest 20,000 rows were read),
// and "waiting for reply" must count everyone, not the length of a short list.
// LOCALHOST ONLY (scripts/lib/db-harness.mjs). Made-up rows, removed at the end.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-dashboard-figures.mjs

import { counter, harness } from "./lib/db-harness.mjs";

// The clock: noon on 2 January 2027 in Malaysia.
const NOW = Date.parse("2027-01-02T12:00:00+08:00");
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...a) {
    super(...(a.length ? a : [NOW]));
  }
  static now() {
    return NOW;
  }
};

const h = await harness();
const { check, done } = counter();
const { client, id, T } = h;
const q = h.app("src/app/(app)/dashboard/queries.ts");
const { periodWindow } = h.app("src/app/(app)/dashboard/util.ts");
await h.app("src/db/ensure-conversation-closed-at.ts").ensureConversationClosedAt(h.db);
await h.app("src/db/ensure-auto-reply.ts").ensureAutoReplyTable(h.db);
const timed = async (label, f) => {
  const t = performance.now();
  const r = await f();
  console.log(`  ${label}: ${Math.round(performance.now() - t)} ms`);
  return r;
};

for (const co of ["a", "b", "c", "d"]) {
  await h.company(co);
  await client`insert into connect.channel (id, company_id, display_name, phone) values (${id(`ch-${co}`)}, ${id(co)}, 'ZZTEST', ${id(`ph-${co}`)})`;
}
const w = periodWindow(90);
const GAP = 60; // the one day of the window nobody wrote on

/** `n` chats of company `co`; chat i starts at `start` (SQL over i). */
async function chats(co, n, start, closed) {
  const p = `${T}_${co}`;
  await client.unsafe(`insert into connect.contact (id, company_id, name, phone)
    select '${p}-ct' || i, '${id(co)}', 'ZZTEST ' || i, '${p}-n' || i from generate_series(1, ${n}) i`);
  await client.unsafe(`insert into connect.conversation (id, channel_id, contact_id, status, created_at, closed_at, last_message_at)
    select '${p}-cv' || i, '${id(`ch-${co}`)}', '${p}-ct' || i, '${closed ? "CLOSED" : "OPEN"}', ${start},
      ${closed ? `${start} + interval '1 hour'` : "null"}, ${start} from generate_series(1, ${n}) i`);
}
/** One message in every chat of `co`, `after` its start. Microseconds, and many share one instant. */
const say = (co, direction, after) =>
  client.unsafe(`insert into connect.message (id, conversation_id, direction, body, created_at)
    select id || '-${direction}', id, '${direction}', 'hello', created_at + interval '${after}'
    from connect.conversation where id like '${T}_${co}-%'`);

// Company a: 21,000 chats over 89 of the 90 days, each asked once and answered
// ten minutes later: 42,000 messages and 21,000 closings.
const day = `((i - 1) % 89)`;
const since = `timestamptz '${w.since.toISOString()}'`;
await chats("a", 21_000, `${since} + (case when ${day} >= ${GAP} then ${day} + 1 else ${day} end) * interval '1 day' + interval '10 hours 0.000123 seconds'`, true);
await say("a", "IN", "0");
await say("a", "OUT", "10 minutes");
// Company b: 450 chats waiting for us.
await chats("b", 450, `timestamptz '2027-01-01 00:00:00+08' + i * interval '1 second'`, false);
await say("b", "IN", "0");
await client`analyze connect.contact`;
await client`analyze connect.conversation`;
await client`analyze connect.message`;

const figures = async (label) => {
  const stats = await timed(`reply figures, ${label}`, () => q.replyStats(id("a"), w.since));
  check(stats.asked === 21_000 && stats.answeredHuman === 21_000, `${label}: every chat is counted (got ${stats.asked}, ${stats.answeredHuman})`);
  check(Math.round(stats.avgFirst) === 600 && Math.round(stats.avgReply) === 600, `${label}: ten minutes to reply (got ${stats.avgFirst})`);
  check(stats.partial === false, `${label}: nothing was left out`);
  const series = await timed(`first reply by day, ${label}`, () => q.firstReplySeries(id("a"), w));
  const p = series.points;
  check(p.length === 90 && p[GAP] === null, `${label}: a day with no reply is a gap, not zero (got ${p?.[GAP]})`);
  check(p.every((v, i) => i === GAP || Math.round(v) === 10), `${label}: every other day up to today reads 10 minutes (last is ${p?.[89]})`);
  const res = await timed(`closing times, ${label}`, () => q.resolutionStats(id("a"), w.since));
  check(res.n === 21_000 && Math.round(res.avgSec) === 3600, `${label}: every closing is counted (got ${res.n}, ${res.avgSec})`);
};
await figures("clock time");
// Open all day, every day: the same answers through the business-hours clock.
const open = { open: "00:00", close: "00:00" };
const hours = { mon: open, tue: open, wed: open, thu: open, fri: open, sat: open, sun: open };
await client`insert into connect.auto_reply (id, company_id, hours) values (${id("hours")}, ${id("a")}, ${JSON.stringify(hours)}::text::jsonb)`;
await figures("business hours");

const live = await timed("live tab", () => q.liveNow(id("b")));
check(live.waitingCount === 450, `the Live tab counts everyone waiting (got ${live.waitingCount})`);
check(live.waiting.length === 6 && live.waiting[0].id === `${T}_b-cv1`, "it lists the six who waited longest");
const none = await q.liveNow(id("d"));
check(none.waitingCount === 0 && none.waiting.length === 0, "nobody waiting reads 0");

// Delivery follow-up: 6,000 customers were messaged, all confirmed. The card once counted the first 2,000.
await client`insert into connect.automation (id, company_id, channel_id, name, trigger_type) values (${id("flow")}, ${id("a")}, ${id("ch-a")}, 'ZZTEST delivery', 'WEBHOOK')`;
await client.unsafe(`update connect.contact set attributes = '{"delivery_message_status_1":"done"}'::jsonb where id like '${T}_a-ct%'`);
await client.unsafe(`insert into connect.automation_run (id, automation_id, contact_id, status, created_at)
  select '${T}_run' || i, '${id("flow")}', '${T}_a-ct' || i, 'waiting', timestamptz '2027-01-01 00:00:00+08' from generate_series(1, 6000) i`);
const follow = await timed("delivery follow-up", () => q.deliveryFollowUp(id("a"), w));
check(follow.notified === 6000 && follow.confirmed === 6000 && follow.noReply === 6000, `the delivery card counts every customer (got ${follow.notified}, ${follow.confirmed}, ${follow.noReply})`);
await client`delete from connect.automation_run where automation_id = ${id("flow")}`;
await client`delete from connect.automation where id = ${id("flow")}`;

// Past the safety limit: it says so.
await chats("c", 1, since, false);
await client.unsafe(`insert into connect.message (id, conversation_id, direction, body, created_at)
  select '${T}_c-m' || i, '${T}_c-cv1', 'IN', 'hello', ${since} + i * interval '1 second' from generate_series(1, ${q.READ_LIMIT ?? 200_000}) i`);
await client`analyze connect.message`;
const full = await timed("reply figures, exactly the limit", () => q.replyStats(id("c"), w.since));
check(full.partial === false, "exactly the limit is still complete");
await say("c", "OUT", "80 days");
const cut = await timed("reply figures, over the limit", () => q.replyStats(id("c"), w.since));
check(cut.partial === true, "one message over the limit is reported as partial");

// The chart draws a gap where a day has no figure: one line and two lone dots here, never a dip to zero.
const { createElement } = h.require("react");
const { renderToStaticMarkup } = h.require("react-dom/server");
const { AreaChart } = h.app("src/app/(app)/dashboard/charts.tsx");
const svg = renderToStaticMarkup(
  createElement(AreaChart, { id: "t", labels: ["a", "b", "c", "d", "e", "f"], series: [{ name: "n", color: "red", points: [10, 10, null, 10, null, 10] }], height: 220 })
);
const lines = svg.match(/<path[^>]*fill="none"[^>]*>/g) ?? [];
check(lines.length === 1 && (svg.match(/<circle/g) ?? []).length === 2 && !svg.includes("NaN"), `gaps in the chart (got ${lines.length} lines)`);

// h.cleanup() does not know auto_reply.
await client`delete from connect.auto_reply where id = ${id("hours")}`;
await h.cleanup();
done("smoke-dashboard-figures");
