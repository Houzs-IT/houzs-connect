// Smoke for the maintenance switch (no DB, no network): what this server knows of it, the door in
// front of everything, and what an open page does. The IT Hub, the clock and the file store are
// stand-ins. The held WhatsApp deliveries have their own test.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";
import { memoryBucket } from "./lib/memory-bucket.mjs";

registerCjs();
registerEsm();
const load = (p) => import(p).then((m) => (Object.keys(m).length === 1 && m.default ? m.default : m));
const { forgetUpgradeState, upgradeStatus } = await load("../src/lib/system-upgrade/state.ts");
const { systemUpgradeGate } = await load("../src/lib/system-upgrade/gate.ts");
const { REFUSED_WORDS, backAround, noticeClock, noticePage, noticeSpan, noticeTime } = await load("../src/lib/system-upgrade/notice.ts");
const { createScreen, plannedLine } = await load("../src/lib/system-upgrade/screen.ts");

let checks = 0;
const ok = (cond, msg) => {
  checks++;
  assert.ok(cond, msg);
};
const same = (a, b, msg) => {
  checks++;
  if (a instanceof Response) a = `a ${a.status}`;
  assert.deepEqual(a, b, msg);
};
const errors = [];
console.error = (...a) => errors.push(a.join(" "));

// ── Stand-ins ────────────────────────────────────────────────────────────────
const realNow = Date.now;
let now = Date.UTC(2027, 0, 10, 14, 0, 0);
Date.now = () => now;
const iso = (at) => new Date(at).toISOString();
const MIN = 60_000;
const PASS = "a-tester-code-for-this-test-only";
const windowOf = (startsAt, more = {}) => ({
  changedAt: now, on: true, windowId: "w1", startsAt: iso(startsAt), serverClosesAt: iso(startsAt + 90_000), expectedEndAt: iso(startsAt + 30 * MIN), endedAt: null,
  note: { en: "New prices go in tonight", zh: "" }, testerHash: createHash("sha256").update(PASS).digest("hex"), ...more,
});
const hub = { up: true, systems: {}, asked: 0, hold: null };
globalThis.fetch = async (url) => {
  assert.equal(String(url), "https://support.houzscentury.com/api/system-upgrade/state", "only the IT Hub is asked");
  hub.asked++;
  const systems = structuredClone(hub.systems);
  const up = hub.up;
  if (hub.hold) await hub.hold;
  if (!up) throw new Error("unreachable");
  return Response.json({ v: 1, now: iso(now), systems });
};
let bucket = memoryBucket();
let work = [];
const env = () => ({ SYSTEM_UPGRADE_CODE: "CONNECT", FILES: bucket });
const keep = (p) => work.push(p.catch(() => {}));
const settle = async () => {
  while (work.length) await Promise.all(work.splice(0));
};
const fresh = () => {
  forgetUpgradeState();
  errors.length = 0;
  hub.up = true;
  hub.asked = 0;
};
const gate = (path, init = {}, e = env()) => systemUpgradeGate(new Request(`https://chat.example.test${path}`, init), e, keep);
const phase = async (e = env()) => (await upgradeStatus(e, "CONNECT", keep)).phase;

// ── No code, no gate ─────────────────────────────────────────────────────────
fresh();
hub.systems = { CONNECT: windowOf(now - 10 * MIN) };
same(await gate("/inbox", {}, { FILES: bucket }), null, "without a code the gate is off");
ok(hub.asked === 0 && errors.some((e) => e.includes("SYSTEM_UPGRADE_CODE")), "and it says so, without asking the hub");
fresh();
same(await gate("/inbox", {}, { ...env(), SYSTEM_UPGRADE_CODE: "CONNECT-TEST" }), null, "a test copy does not follow the live switch");

// ── Open: nobody waits ───────────────────────────────────────────────────────
fresh();
hub.systems = {};
same(await gate("/inbox"), null, "a system the hub has never switched is open");
now += 16_000;
let release;
hub.hold = new Promise((r) => (release = r));
hub.asked = 0;
same(await gate("/inbox"), null, "open: answered at once while the hub is still thinking");
same(await gate("/inbox"), null);
ok(hub.asked === 1, "and only one question is on its way");
release();
hub.hold = null;
await settle();

// ── Soon, then closed ────────────────────────────────────────────────────────
fresh();
bucket = memoryBucket();
const starts = now + 5 * MIN;
hub.systems = { CONNECT: windowOf(starts) };
same(await phase(), "soon", "before the start");
same(await gate("/inbox", { method: "POST" }), null, "saves are taken before the start");
same(await gate("/api/cron", { method: "POST" }), null, "the scheduler runs before the start");
await settle();
now = starts + 30_000;
same(await gate("/inbox", { method: "POST", headers: { "next-action": "x" } }), null, "and for 90 seconds after it");
same((await gate("/api/cron", { method: "POST" }))?.status, 503, "the scheduler stops at the start");
now = starts + 90_000;
await settle();

const refusedPaths = [
  ["/inbox/abc", { method: "POST", headers: { "next-action": "x" } }],
  ["/inbox/abc?_rsc=1", { headers: { rsc: "1" } }],
  ["/api/mcp", { method: "POST" }],
  ["/api/v1/messages", { method: "POST" }],
  ["/api/webhooks/whatsapp", { method: "POST", body: "{}" }],
  ["/api/webhooks/erp", { method: "POST", body: "{}" }],
  ["/api/webhooks/driver", { method: "POST", body: "{}" }],
  ["/api/cron", { method: "POST" }],
  ["/api/inbox/pulse", {}],
  ["/inbox/abc/media/m1", { headers: { accept: "image/avif,image/webp", "sec-fetch-dest": "image" } }],
  ["/.well-known/oauth-authorization-server", {}],
];
for (const [path, init] of refusedPaths) {
  const res = await gate(path, init);
  ok(res?.status === 503, `${path} is refused`);
  ok(res.headers.get("x-system-upgrade") === "closed" && res.headers.get("retry-after") === "60" && res.headers.get("cache-control") === "no-store", `${path} carries the headers`);
  const body = await res.json();
  ok(body.code === "SYSTEM_UPGRADE" && body.error === REFUSED_WORDS, `${path} says why`);
}
ok(!/briefly unavailable|warming up|try again in a moment/i.test(REFUSED_WORDS), "none of the words that make a program try again");
ok((await gate("/api/mcp", { method: "POST" })).headers.get("access-control-expose-headers").includes("X-System-Upgrade"), "the AI connector's own CORS headers are kept");

// Every route and every page's server action is behind the door, unless it is on this list.
const routes = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? routes(`${dir}/${e.name}`) : e.name === "route.ts" ? [dir] : []));
const app = new URL("../src/app", import.meta.url).pathname;
const open = [];
for (const dir of routes(app)) {
  const path = dir.slice(app.length).replace(/\/\([^)]*\)/g, "").replace(/\[+[^\]]*\]+/g, "x");
  for (const method of ["GET", "POST"]) if (!(await gate(path, { method, headers: { "sec-fetch-dest": "empty" } }))) open.push(`${method} ${path}`);
}
same(open.sort(), ["GET /api/health/db", "GET /api/version", "GET /api/webhooks/whatsapp"], "a route that skips the door has to be added here on purpose");
for (const path of ["/_next/static/chunks/a.js", "/api/health/db"]) same(await gate(path), null, `${path} is always open`);
same(await gate("/inbox", { method: "OPTIONS" }), null, "a browser's preflight is always answered");

for (const [path, init] of [
  ["/login", {}],
  ["/inbox", { headers: { "sec-fetch-dest": "document", cookie: "hc_theme=dark" } }],
  ["/privacy", { headers: { accept: "text/html" } }],
  ["/api/mcp/oauth/authorize", { method: "POST", headers: { "sec-fetch-dest": "document" } }],
]) {
  const res = await gate(path, init);
  const html = await res.text();
  ok(res.status === 200 && res.headers.get("content-type").startsWith("text/html") && html.includes("Under maintenance") && html.includes("New prices go in tonight"), `${path} opens as a page with status 200`);
  ok(html.includes("Houzs Connect") && html.includes(noticeClock(Date.parse(hub.systems.CONNECT.expectedEndAt))), `${path} says which system and when it is back`);
}
hub.systems.CONNECT.note = { en: "<script>alert(1)</script>", zh: "" };
now += 16_000;
ok(!(await (await gate("/login")).text()).includes("<script>alert"), "a note is shown as text");

// ── The status address ───────────────────────────────────────────────────────
const status = async (init, query = "") => (await gate(`/api/system-upgrade${query}`, init)).json();
bucket.files.delete("system-upgrade/CONNECT/state.json");
fresh();
same((await status()).state, "closed");
ok(JSON.parse(new TextDecoder().decode(bucket.files.get("system-upgrade/CONNECT/state.json").data)).window.on, "the saved copy is written before the status says closed");

// ── A save on an old "open" ──────────────────────────────────────────────────
fresh();
hub.systems = {};
same(await gate("/inbox"), null);
await settle();
hub.systems = { CONNECT: windowOf(now - 2 * MIN) };
now += 89_000;
same(await gate("/inbox", { method: "POST" }), null, "an open of 89 seconds ago still counts for a save");
await settle();
fresh();
hub.systems = {};
same(await gate("/inbox"), null);
await settle();
hub.systems = { CONNECT: windowOf(now - 2 * MIN) };
now += 10 * MIN;
same(await gate("/inbox", { headers: { rsc: "1" } }), null, "reading after ten quiet minutes is answered at once");
same((await gate("/inbox", { method: "POST" }))?.status, 503, "a save asks the hub first and is refused");
await settle();
for (const up of [true, false]) {
  fresh();
  const own = { ...env(), FILES: memoryBucket() };
  hub.systems = {};
  await gate("/inbox", {}, own);
  await settle();
  now += 10 * MIN;
  hub.up = up;
  same(await gate("/inbox", { method: "POST" }, own), null, `after ten quiet minutes a save still goes through while open, hub ${up ? "there" : "away"}`);
  await settle();
}

// ── Just restarted, closed, hub away ─────────────────────────────────────────
fresh();
hub.up = false;
const slowStore = memoryBucket();
await slowStore.put("system-upgrade/CONNECT/state.json", JSON.stringify({ window: windowOf(now - 5 * MIN), confirmedAt: now }));
const realGet = slowStore.get;
let give;
const given = new Promise((r) => (give = r));
slowStore.get = async (...a) => (await given, realGet.apply(slowStore, a));
const crowd = [];
for (let i = 0; i < 60; i++) {
  crowd.push(gate("/api/inbox/pulse", {}, { ...env(), FILES: slowStore }));
  await new Promise((r) => setImmediate(r));
}
give();
same((await Promise.all(crowd)).filter((res) => res?.status !== 503).length, 0, "nobody slips in while the saved copy is being read");
await settle();
hub.systems = { CONNECT: windowOf(now - 5 * MIN) };
fresh();

// ── What the IT Hub reads ────────────────────────────────────────────────────
{
  const d = await status({}, "?detail=1");
  ok(d.ready === false && d.missing.length === 1 && d.missing[0].startsWith("WhatsApp messages"), "not ready until WhatsApp messages can be kept, and it says so");
  ok(d.held === null && d.failed === null, "no count is not a count of nothing");
  same(d.note, { en: "New prices go in tonight", zh: "" });
  ok(!("ready" in (await status())), "only with detail");
}

// ── Testers ──────────────────────────────────────────────────────────────────
same(await gate("/inbox", { headers: { cookie: `a=1; hz_tester=${PASS}` } }), null, "the code in the cookie opens the door");
same(await gate("/inbox", { headers: { "x-tester-pass": PASS } }), null, "and in the header");
same((await status({ headers: { "x-tester-pass": PASS } })).tester, true);
ok((await gate("/inbox", { headers: { "x-tester-pass": `${PASS}x` } })).status === 200 && (await status({ headers: { "x-tester-pass": "x" } })).tester === false, "a wrong code does not");
same((await gate("/api/cron", { method: "POST", headers: { "x-tester-pass": PASS } }))?.status, 503, "and it does not start the scheduler");

// ── The hub goes away ────────────────────────────────────────────────────────
hub.up = false;
now += 16_000;
same(await phase(), "closed", "hub down: closed stays closed");
fresh();
hub.up = false;
same(await phase(), "closed", "and on a server that has just started, from the saved copy");
fresh();
hub.up = false;
same(await phase({ ...env(), FILES: memoryBucket() }), "open", "neither the hub nor a copy: open");
ok(errors.some((e) => e.includes("open")), "and it is logged");

// Another server learned of the closing; this one cannot reach the hub.
fresh();
const shared = memoryBucket();
hub.systems = {};
const one = { ...env(), FILES: shared };
same(await phase(one), "open");
await shared.put("system-upgrade/CONNECT/state.json", JSON.stringify({ window: windowOf(now - 5 * MIN), confirmedAt: now }));
hub.up = false;
now += 16_000;
await phase(one);
await settle();
same(await phase(one), "closed", "a server that cannot ask takes the newer saved copy");

// Closed between two runs of the scheduler: it does not start on an old "open".
fresh();
hub.systems = {};
same(await gate("/api/cron", { method: "POST" }), null);
now += 2 * MIN;
hub.systems = { CONNECT: windowOf(now - 2 * MIN) };
same((await gate("/api/cron", { method: "POST" }))?.status, 503, "the scheduler asks before it runs");

// The IT Hub asks whether Connect has closed: not an answer of two minutes ago.
fresh();
hub.systems = {};
same((await status({}, "?detail=1")).state, "open");
now += 2 * MIN;
hub.systems = { CONNECT: windowOf(now - 2 * MIN) };
same((await status({}, "?detail=1")).state, "closed", "the hub sees the closing at its first question");

// A planned closing that was cancelled while nobody here could hear it.
fresh();
const planned = memoryBucket();
await planned.put("system-upgrade/CONNECT/state.json", JSON.stringify({ window: windowOf(now - 90_000, { changedAt: 1 }), confirmedAt: now - 20 * MIN }));
hub.up = false;
same(await phase({ ...env(), FILES: planned }), "open", "an old plan alone does not close");
// Confirmed while it was closed: it still counts an hour later.
fresh();
await planned.put("system-upgrade/CONNECT/state.json", JSON.stringify({ window: windowOf(now - 70 * MIN, { changedAt: 2 }), confirmedAt: now - 60 * MIN }));
hub.up = false;
same(await phase({ ...env(), FILES: planned }), "closed", "a closing the hub confirmed stays closed");

// ── Reopening ────────────────────────────────────────────────────────────────
fresh();
bucket = memoryBucket();
hub.systems = { CONNECT: windowOf(now - 5 * MIN) };
same(await phase(), "closed");
hub.systems = { CONNECT: { ...windowOf(now - 5 * MIN), on: false, endedAt: iso(now), changedAt: 3 } };
now += 16_000;
same(await phase(), "open", "the hub's newest answer counts, even with a lower number after its store was rebuilt");
await settle();
// A slow server finishing an old write.
fresh();
await bucket.put("system-upgrade/CONNECT/state.json", JSON.stringify({ window: windowOf(now, { changedAt: now + 1000, on: false }), confirmedAt: now }));
hub.systems = { CONNECT: windowOf(now - 5 * MIN) };
await phase();
await settle();
ok(!JSON.parse(new TextDecoder().decode(bucket.files.get("system-upgrade/CONNECT/state.json").data)).window.on, "an older state never replaces a newer saved copy");

// Planned days ahead: exactly as open until 15 minutes before.
fresh();
bucket = memoryBucket();
const planAt = now + 30 * 24 * 60 * MIN;
hub.systems = { CONNECT: windowOf(planAt) };
same(await phase(), "open", "a date a month ahead changes nothing");
same((await (await gate("/api/system-upgrade")).json()).startsAt, null, "and no page shows a strip");
await settle();
const writes = () => bucket.calls.filter((c) => c.startsWith("put")).length;
const wrote = writes();
for (let i = 0; i < 5; i++) {
  now += 2 * MIN;
  await phase();
  await settle();
}
same(writes(), wrote, "the plan is saved once, not every minute for a month");
now = planAt - 16 * MIN;
hub.hold = new Promise((r) => (release = r));
same(await gate("/inbox", { method: "POST" }), null, "16 minutes before: answered without waiting for the hub");
release();
hub.hold = null;
await settle();
now = planAt - 15 * MIN;
same(await phase(), "soon", "15 minutes before: the strip");
await settle();
ok(writes() > wrote, "and the saved copy is kept fresh from then on");
now = planAt + 90_000;
same(await phase(), "closed", "it closes by itself at the planned time");
fresh();
hub.up = false;
same(await phase({ ...env(), FILES: memoryBucket() }), "open");
// Planned, then the hub goes away for good before anybody could confirm it.
fresh();
now = planAt - 60 * MIN;
hub.systems = { CONNECT: windowOf(planAt) };
same(await phase(), "open");
hub.up = false;
now = planAt + 90_000;
same(await phase(), "open", "a plan the hub did not confirm near its time does not close");

// ── Told days ahead ──────────────────────────────────────────────────────────
fresh();
bucket = memoryBucket();
const from = now + 3 * 24 * 60 * MIN;
const plan = (more = {}) => ({ ...windowOf(from), expectedEndAt: iso(from + 180 * MIN), announceFrom: iso(now - 1000), note: { en: "", zh: "" }, ...more });
const dates = { startsAt: iso(from), expectedEndAt: iso(from + 180 * MIN) };
hub.systems = { CONNECT: plan() };
let told = await status();
ok(told.state === "open" && told.startsAt === null, "an announced plan leaves Connect open");
same([told.planned, told.cancelled], [dates, null], "and the status address passes its dates on");
now += 16_000;
hub.hold = new Promise((r) => (release = r));
same(await gate("/inbox", { method: "POST" }), null, "a save does not wait because of it");
release();
hub.hold = null;
await settle();
for (const [why, more] of [["before its notice day", { announceFrom: iso(now + MIN) }], ["without a notice day", { announceFrom: undefined }]]) {
  fresh();
  hub.systems = { CONNECT: plan(more) };
  same((await status()).planned, null, `${why} nobody is told`);
}
fresh();
hub.systems = { CONNECT: plan({ changedAt: now + 1, on: false, startsAt: null, serverClosesAt: null, cancelled: dates }) };
told = await status();
same([told.state, told.planned, told.cancelled], ["open", null, dates], "a plan that was called off is passed on");
await settle();
fresh();
hub.up = false;
same((await status()).cancelled, dates, "also from the saved copy");
await settle();
now = from + 1000;
same((await status()).cancelled, null, "until its old start");
fresh();
hub.systems = { CONNECT: plan() };
now = from - 15 * MIN;
told = await status();
same([told.state, told.planned], ["soon", null], "from 15 minutes before, the strip takes over");

same(noticeClock(Date.UTC(2027, 0, 9, 14, 0)), "10:00 pm");
same(noticeClock(Date.UTC(2027, 0, 9, 16, 5)), "12:05 am");
same(noticeClock(Date.UTC(2027, 0, 9, 4, 0)), "12:00 pm");
same(noticeSpan({ startsAt: "2027-01-09T14:00:00Z", expectedEndAt: "2027-01-09T17:00:00Z" }), "Sat 9 Jan, 10:00 pm to 1:00 am");
same(noticeSpan({ startsAt: "2027-01-09T14:00:00Z", expectedEndAt: null }), "Sat 9 Jan, from 10:00 pm", "no end given");
same(noticeSpan({ startsAt: "2027-01-09T14:00:00Z", expectedEndAt: "2027-01-10T15:00:00Z" }), "Sat 9 Jan, 10:00 pm to Sun 10 Jan, 11:00 pm");
same(noticeTime(Date.UTC(2027, 0, 9, 17, 0), Date.UTC(2027, 0, 9, 15, 0)), "Sun 10 Jan, 1:00 am", "the day is named when it is not today");
same(backAround("2027-01-09T17:00:00Z", Date.UTC(2027, 0, 9, 15, 0)), { day: "Sun 10 Jan", clock: "1:00 am" });
same(backAround("2027-01-09T17:00:00Z", Date.UTC(2027, 0, 9, 16, 30)), { day: null, clock: "1:00 am" });
same(backAround("2027-01-09T17:00:00Z", Date.UTC(2027, 0, 9, 18, 0)), "late");
same(backAround(null, 0), null);
{
  const at = Date.UTC(2027, 0, 6, 2, 0);
  const planned = { startsAt: "2027-01-09T14:00:00.000Z", expectedEndAt: "2027-01-09T17:00:00.000Z" };
  const st = { state: "open", planned };
  const line = plannedLine(st, null, at);
  same([line.kind, line.dates], ["planned", planned]);
  same(plannedLine(st, line.key, at + 5 * 60 * MIN), null, "OK closes it for the day");
  ok(plannedLine(st, line.key, at + 24 * 60 * MIN), "it comes back the next day");
  const last = plannedLine(st, null, Date.parse(planned.startsAt) - 3 * 60 * MIN);
  ok(plannedLine(st, last.key, Date.parse(planned.startsAt) - 59 * MIN), "and in the last hour");
  ok(plannedLine({ ...st, planned: { ...planned, expectedEndAt: "2027-01-09T18:00:00.000Z" } }, line.key, at), "new dates are shown again");
  const off = plannedLine({ state: "open", cancelled: planned }, line.key, at);
  same(off.kind, "cancelled");
  same(plannedLine({ state: "open", cancelled: planned }, off.key, at + 24 * 60 * MIN), null, "a cancelled one is closed once");
  same(plannedLine({ state: "soon", planned }, null, at), null);
  same(plannedLine({ state: "open", planned: null, cancelled: null }, null, at), null);
}

// A pull request's preview shares the live file store.
fresh();
const live = memoryBucket();
hub.systems = { CONNECT: windowOf(now - 5 * MIN) };
same(await phase({ ...env(), FILES: live, CONNECT_PREVIEW: "1" }), "closed", "a preview closes too");
await settle();
ok(live.files.size === 0, "but never writes to the live file store");
fresh();
await phase({ ...env(), FILES: live, CONNECT_PREVIEW: "1", CONNECT_STAGING: "1" });
await settle();
ok(live.files.size === 1, "staging has its own file store and keeps the copy there");

// The store fails: the door still closes.
fresh();
bucket = memoryBucket();
bucket.fail = () => {
  throw new Error("store down");
};
hub.systems = { CONNECT: windowOf(now - 5 * MIN) };
same(await phase(), "closed", "a broken file store does not open the door");
bucket.fail = null;

// ── The local override ───────────────────────────────────────────────────────
same(await phase({ ...env(), SYSTEM_UPGRADE_FORCE_OPEN_UNTIL: iso(now + 60 * MIN) }), "open", "forced open for an hour");
same(await phase({ ...env(), SYSTEM_UPGRADE_FORCE_OPEN_UNTIL: iso(now - 1) }), "closed", "not after that hour");
same(await phase({ ...env(), SYSTEM_UPGRADE_FORCE_OPEN_UNTIL: iso(now + 25 * 60 * MIN) }), "closed", "more than 24 hours ahead is ignored");
const forced = await (await gate("/api/system-upgrade", {}, { ...env(), SYSTEM_UPGRADE_FORCE_OPEN_UNTIL: iso(now + 60 * MIN) })).json();
same([forced.state, forced.forcedOpen, forced.forcedOpenUntil], ["open", true, iso(now + 60 * MIN)], "and the hub can read until when");

// A server nobody used for ten minutes, and a closing it never heard of.
fresh();
bucket = memoryBucket();
hub.systems = { CONNECT: windowOf(now, { changedAt: now, on: false }) };
same((await status()).state, "open");
await settle();
now += 10 * MIN;
hub.systems = { CONNECT: windowOf(now - 2 * MIN) };
same((await status()).state, "closed", "the status address never lifts a cover with an old 'open'");
await settle();

// ── The page for somebody who opens Connect while it is closed ───────────────
{
  const look = async (html, said) => {
    const went = [];
    const el = {};
    const $ = (id) => (el[id] ??= { hidden: id !== "t", setAttribute() {}, focus() {} });
    const doc = { getElementById: $, addEventListener() {}, hidden: false };
    let tick;
    new Function("document", "window", "location", "fetch", "setInterval", html.match(/<script>(.*)<\/script>/s)[1])(
      doc, { addEventListener() {} }, { href: "here", replace: (to) => went.push(to) }, async () => ({ ok: true, json: async () => said }), (run) => (tick = run)
    );
    tick();
    await new Promise((r) => setImmediate(r));
    return { went: went.length, open: () => ((el.f.hidden = false), tick(), new Promise((r) => setImmediate(() => r(went.length)))) };
  };
  const end = iso(now + 30 * MIN);
  const html = noticePage({ expectedEndAt: end, note: "" });
  const still = { state: "closed", tester: false, now: iso(now), expectedEndAt: end };
  same((await look(html, still)).went, 0, "nothing changed: the page stays");
  same((await look(html, { ...still, expectedEndAt: iso(now + 90 * MIN) })).went, 1, "a longer maintenance shows its new time");
  same((await look(html, { ...still, now: iso(now + 31 * MIN) })).went, 1, "past the end it says that it takes longer");
  same((await look(noticePage({ expectedEndAt: iso(now - MIN), note: "" }), { ...still, expectedEndAt: iso(now - MIN) })).went, 0, "once, not every half minute");
  same((await look(html, { ...still, state: "open" })).went, 1, "and it opens by itself");
  const typing = await look(html, { ...still, expectedEndAt: iso(now + 90 * MIN) });
  same(await typing.open(), 1, "not under a tester who is typing the code");
}

// ── An open page ─────────────────────────────────────────────────────────────
function page() {
  const timers = [];
  const server = { status: { state: "open" }, answer: () => new Response("fine"), sent: [] };
  const screen = createScreen({
    origin: "https://chat.example.test",
    now: () => now,
    visible: () => true,
    setTimer: (run, ms) => {
      const t = { at: now + ms, run };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => timers.splice(timers.indexOf(t) >>> 0, 1),
    fetch: async (input, init) => {
      const path = String(input);
      if (path === "/api/system-upgrade") {
        if (!server.status) throw new Error("offline");
        return Response.json({ now: iso(now), startsAt: null, serverClosesAt: null, expectedEndAt: null, note: null, tester: init?.headers?.["x-tester-pass"] === PASS, ...server.status });
      }
      server.sent.push(path);
      return server.answer(path);
    },
  });
  const pass = async (ms) => {
    const end = now + ms;
    for (;;) {
      await new Promise((r) => setImmediate(r));
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = Math.max(now, next.at);
      timers.splice(timers.indexOf(next), 1);
      next.run();
    }
    now = end;
    await new Promise((r) => setImmediate(r));
  };
  return { screen, server, pass, show: () => screen.view().show };
}
const refusal = () => new Response("{}", { status: 503, headers: { "x-system-upgrade": "closed" } });
const planOf = (ms) => ({ state: "soon", startsAt: iso(now + ms), serverClosesAt: iso(now + ms + 90_000) });
const closed = { state: "closed", startsAt: iso(now), serverClosesAt: iso(now) };

{
  const p = page();
  p.server.status = planOf(60_000);
  await p.screen.ask();
  same(p.show(), "soon", "the strip before the start");
  await p.pass(59_000);
  same(p.show(), "soon");
  await p.pass(1_100);
  same(p.show(), "cover", "the cover at the announced time, without asking again");
  p.server.status = null;
  await p.screen.ask();
  same(p.show(), "cover", "no answer changes nothing");
  p.server.status = { state: "open" };
  await p.screen.ask();
  same(p.show(), "reopened", "and it goes away by itself, and says so");
  await p.pass(31_000);
  same(p.show(), "nothing", "for half a minute");
}
{
  // An order, its payment and its photo are three requests.
  const p = page();
  p.server.status = planOf(10_000);
  await p.screen.ask();
  await p.pass(9_000);
  const slow = [];
  p.server.answer = () => new Promise((r) => slow.push(() => r(new Response("fine"))));
  let save = p.screen.fetch("/inbox", { method: "POST", headers: { "next-action": "x" } });
  await p.pass(4_000);
  same(p.show(), "soon", "the cover waits while a save is running");
  slow.shift()();
  await save;
  await p.pass(500);
  save = p.screen.fetch("/inbox", { method: "POST" });
  await p.pass(4_000);
  same(p.show(), "soon", "and for the one that follows it");
  slow.shift()();
  await save;
  await p.pass(2_500);
  same(p.show(), "cover");
}
{
  const p = page();
  p.server.status = planOf(1_000);
  await p.screen.ask();
  p.server.answer = () => new Promise(() => {});
  void p.screen.fetch("/inbox", { method: "POST" });
  await p.pass(95_000);
  same(p.show(), "soon");
  await p.pass(10_000);
  same(p.show(), "cover", "a save that never ends does not keep the cover away for ever");
}
{
  const p = page();
  p.server.answer = refusal;
  p.server.status = { ...closed };
  p.screen.noteInput();
  const res = await p.screen.fetch("/inbox", { method: "POST", headers: { "next-action": "x" } });
  ok(res.status === 503 && (await res.text()) === REFUSED_WORDS && res.headers.get("content-type") === "text/plain", "a refused press says so in words");
  await p.pass(10);
  ok(p.show() === "cover" && p.screen.view().refused, "the cover comes at once, and says the press was not accepted");
  same(p.server.sent.length, 1, "and the press is not sent again");
  // A page part asked for in that moment.
  let part = null;
  void p.screen.fetch("/inbox?_rsc=1", { headers: { rsc: "1" } }).then((r) => (part = r));
  await p.pass(25_000);
  ok(part === null, "a page part waits, so Next.js does not load the page again");
  p.server.answer = () => new Response("part");
  p.server.status = { state: "open" };
  await p.screen.ask();
  await p.pass(1_000);
  ok(p.show() === "reopened" && (await part.text()) === "part", "and is fetched once Connect is open");
  ok(!p.screen.view().refused);
}
{
  const p = page();
  p.server.answer = refusal;
  p.server.status = { state: "open" }; // another server, still answering from memory
  await p.screen.fetch("/api/inbox/pulse");
  await p.pass(1_000);
  await p.screen.ask();
  same(p.show(), "cover", "an 'open' just after a refusal is not believed yet");
  await p.pass(30_000);
  await p.screen.ask();
  same(p.show(), "reopened");
}
{
  const p = page();
  p.server.status = { ...closed };
  await p.screen.ask();
  const kept = [];
  p.screen.noteInput();
  p.server.answer = refusal;
  await p.screen.fetch("/inbox", { method: "POST" });
  ok(!p.screen.view().refused, "a page's own clock refused while a code is typed is nobody's press");
  same(await p.screen.tryPass("wrong", (c) => kept.push(c)), "no");
  ok(p.show() === "cover" && !kept.length);
  same(await p.screen.tryPass(PASS, (c) => kept.push(c)), "yes");
  ok(p.show() === "testing" && kept[0] === PASS, "a tester works on the same page, without a reload");
}
{
  const p = page();
  p.server.answer = () => new Response("x", { status: 503 });
  await p.screen.fetch("/inbox?_rsc=1", { headers: { rsc: "1" } });
  same(p.show(), "nothing", "an ordinary error is not maintenance");
  await p.screen.fetch("https://elsewhere.example.test/x");
}

{
  // Two servers: one knows of the closing, the other still remembers the "open" before it.
  const p = page();
  p.server.status = { ...closed, changedAt: 20 };
  await p.screen.ask();
  same(p.show(), "cover");
  await p.pass(3_000);
  p.server.status = { state: "open", changedAt: 10 };
  await p.screen.ask();
  same(p.show(), "cover", "an 'open' from before the closing does not lift the cover");
  p.server.status = { state: "open", changedAt: 30 };
  await p.screen.ask();
  same(p.show(), "reopened", "the opening does, at once");
}
{
  const p = page();
  p.server.status = { ...closed, changedAt: 20 };
  await p.screen.ask();
  p.server.status = { state: "open", forcedOpen: true, changedAt: null };
  await p.screen.ask();
  same(p.show(), "reopened", "forced open on the server counts at once");
}
{
  const p = page();
  p.server.status = { ...closed, changedAt: 20 };
  await p.screen.ask();
  await p.pass(30_000);
  p.server.status = { state: "open", changedAt: 10 };
  await p.screen.ask();
  same(p.show(), "reopened", "a switch that lost its count does not keep a page covered for ever");
}

// ── Wiring ───────────────────────────────────────────────────────────────────
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const toml = src("wrangler.toml");
ok(/^main = "edge\/worker\.js"$/m.test(toml), "Cloudflare runs the gate first");
same([...toml.matchAll(/^SYSTEM_UPGRADE_CODE = "(.*)"$/gm)].map((m) => m[1]), ["CONNECT", "CONNECT-TEST"], "live and staging have their own codes");
ok(/<SystemUpgrade \/>\s*\{children\}/.test(src("src/app/layout.tsx")), "the notice is on every page, sign-in included");
ok(src("src/instrumentation-client.ts").includes("startUpgradeScreen()"));
const shell = src("src/app/(app)/layout.tsx");
ok(shell.includes("{reviewer ? null : <PlannedMaintenance />}"), "the line days ahead is for signed-in staff");
ok(!["src/app/layout.tsx", "src/app/login/page.tsx", "src/app/privacy/page.tsx"].some((f) => src(f).includes("PlannedMaintenance")), "and on no page a customer can open");
for (const f of [...readdirSync(new URL("../src/lib/system-upgrade", import.meta.url)).map((f) => `src/lib/system-upgrade/${f}`), "src/components/shell/SystemUpgrade.tsx"]) ok(!/\p{Script=Han}/u.test(src(f)), `${f} is in English only`);
for (const f of ["src/components/inbox/LiveRefresh.tsx", "src/app/(app)/internal/LiveRefresh.tsx", "src/components/shell/NotifyPoller.tsx"]) ok(src(f).includes("if (screenCovered()) return;"), `${f} rests under the cover`);

Date.now = realNow;
console.log(`smoke-system-upgrade: all ${checks} checks passed`);
