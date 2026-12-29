// Pure smoke (no DB, no network) for the page timer: the meter
// (src/lib/page-speed.ts), this app's wiring of it (page-speed-moves.ts), the
// row checks and the hand-over to the IT Hub (page-speed-hub.ts).

import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const load = async (p) => {
  const m = await import(p);
  return m.default && Object.keys(m).length === 1 ? m.default : m;
};
const { afterPaintOrWait, createPageSpeed, FRAME_WAIT_MS } = await load("../src/lib/page-speed.ts");
const { createMoves, pageOf, PAGES } = await load("../src/lib/page-speed-moves.ts");
const { requestPattern } = await load("../src/lib/request-times.ts");
const { pageSpeedRequests, pageSpeedRows, sendPageSpeedToHub } = await load("../src/lib/page-speed-hub.ts");

function rig() {
  let clock = 0, id = 0;
  const timers = new Map(), sent = [];
  let phone = false;
  const set = (run, ms, every) => { timers.set(++id, { at: clock + ms, run, every }); return id; };
  const speed = createPageSpeed({
    send: (rows, leaving, requests) => sent.push({ rows, leaving, requests }),
    isPhone: () => phone,
    now: () => clock,
    afterPaint: (run) => { set(run, 20); },
    setTimer: (run, ms) => set(run, ms),
    clearTimer: (t) => timers.delete(t),
    ownOrigin: "https://connect.example",
  });
  const page = { shown: "/dashboard", loading: false, entry: {} };
  const moves = createMoves({
    speed,
    shown: () => page.shown,
    loading: () => page.loading,
    address: () => page.shown,
    entry: () => page.entry,
    now: () => clock,
    every: (run, ms) => set(run, ms, ms),
    stop: (t) => timers.delete(t),
  });
  const pass = (ms) => {
    const end = clock + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      const [key, t] = next;
      clock = t.at;
      if (t.every) t.at += t.every;
      else timers.delete(key);
      t.run();
    }
    clock = end;
  };
  const rows = () => { sent.length = 0; speed.flush(false); return sent[0]?.rows ?? []; };
  const times = () => rows().map((r) => [r.page, r.n, r.total_ms]);
  return { speed, moves, page, pass, rows, times, sent, timers, setPhone: (v) => { phone = v; } };
}

// ── the meter ──

test("a page is timed until its last request is answered and drawn", () => {
  const r = rig();
  r.speed.openPage("/orders");
  const a = r.speed.requestStarted();
  r.pass(800); const b = r.speed.requestStarted(); a();
  r.pass(1200); b();
  r.pass(600);
  assert.deepEqual(r.rows(), [{ page: "/orders", device: "desktop", n: 1, total_ms: 2020, worst_ms: 2020, slow_n: 0, stuck_n: 0 }]);
});

test("requests that follow within half a second belong to the page, later polls do not", () => {
  const r = rig();
  r.speed.openPage("/a");
  const a = r.speed.requestStarted(); r.pass(100); a();
  r.pass(300); const b = r.speed.requestStarted(); r.pass(1000); b();
  r.pass(600);
  const poll = r.speed.requestStarted(); r.pass(9000); poll(); r.pass(1000);
  assert.deepEqual(r.times(), [["/a", 1, 1420]]);
});

test("a page with nothing to load is timed until it is drawn", () => {
  const r = rig();
  r.speed.openPage("/plain"); r.pass(600);
  assert.equal(r.rows()[0].total_ms, 20);
});

test("over 3 seconds is slow, 15 seconds is stuck, and it gives up after a minute", () => {
  const r = rig();
  r.speed.openPage("/a"); const a = r.speed.requestStarted(); r.pass(3500); a(); r.pass(600);
  r.speed.openPage("/a"); const b = r.speed.requestStarted(); r.pass(16_000); b(); r.pass(600);
  r.speed.openPage("/a"); r.speed.requestStarted(); r.pass(70_000);
  assert.deepEqual(r.rows(), [{ page: "/a", device: "desktop", n: 3, total_ms: 3520 + 16_020 + 60_000, worst_ms: 60_000, slow_n: 3, stuck_n: 2 }]);
});

test("leaving a page that is still loading counts only when the wait was real", () => {
  const r = rig();
  r.speed.openPage("/a"); const a = r.speed.requestStarted(); r.pass(1000);
  r.speed.openPage("/b"); r.speed.requestStarted(); r.pass(4000);
  r.speed.openPage("/c"); a(); r.pass(600);
  assert.deepEqual(r.rows().map((x) => [x.page, x.total_ms, x.slow_n]), [["/b", 4000, 1], ["/c", 20, 0]]);
});

test("a request of the page before does not hold up the next page", () => {
  const r = rig();
  r.speed.openPage("/a"); const old = r.speed.requestStarted(); r.pass(200);
  r.speed.openPage("/b"); r.pass(300); old(); old(); r.pass(600);
  assert.deepEqual(r.times(), [["/b", 1, 20]]);
});

test("a hidden tab drops what it was timing and sends the rest", () => {
  const r = rig();
  r.speed.openPage("/a"); r.pass(600);
  r.speed.openPage("/b"); r.speed.requestStarted(); r.pass(100);
  r.speed.tabHidden();
  assert.equal(r.sent.length, 1); assert.equal(r.sent[0].leaving, true);
  assert.deepEqual(r.sent[0].rows.map((x) => x.page), ["/a"]);
  r.pass(90_000); assert.deepEqual(r.rows(), []);
});

test("phone and desktop are kept apart, a page that is not measured leaves nothing", () => {
  const r = rig();
  r.speed.openPage("/a"); r.pass(600); r.setPhone(true);
  r.speed.openPage("/a"); r.pass(600);
  r.speed.openPage(null); r.speed.requestStarted()(); r.pass(5000);
  assert.deepEqual(r.rows().map((x) => [x.device, x.n]), [["desktop", 1], ["phone", 1]]);
});

test("the first load counts from the start of the page load", () => {
  const r = rig();
  r.pass(1500); r.speed.openPage("/a", 0); r.pass(600);
  assert.equal(r.rows()[0].total_ms, 1520);
});

test("a redirect goes on under the new name and keeps the time already waited", () => {
  const r = rig();
  r.speed.openPage("/", 0); r.pass(400); r.speed.renamePage("/home"); r.pass(600);
  assert.deepEqual(r.rows().map((x) => [x.page, x.n]), [["/home", 1]]);
  r.speed.openPage("/a"); r.speed.renamePage(null); r.pass(5000);
  assert.deepEqual(r.rows(), []);
});

// ── this app's wiring ──

test("a move is timed until the target is shown and no skeleton is left", () => {
  const r = rig();
  r.moves.moveTo("/inbox/abc123");
  r.pass(400); r.page.shown = "/inbox/abc123"; r.page.loading = true;
  r.pass(800); r.page.loading = false;
  r.pass(1000);
  assert.deepEqual(r.times(), [["/inbox/:id", 1, 1320]]);
  assert.equal(r.timers.size, 0, "it stopped looking");
});

test("the first page is timed from the start of the page load", () => {
  const r = rig();
  r.page.loading = true; r.pass(700); r.moves.firstLoad("/dashboard");
  r.pass(500); r.page.loading = false; r.pass(700);
  assert.deepEqual(r.times(), [["/dashboard", 1, 1320]]);
});

test("a change of the search part only is not a move", () => {
  const r = rig();
  r.moves.moveTo("/dashboard"); r.pass(5000);
  assert.deepEqual(r.rows(), []);
});

test("a second tap keeps the first start, a redirect takes the new name", () => {
  const r = rig();
  r.moves.moveTo("/settings/requests");
  r.pass(500); r.moves.moveTo("/settings/requests");
  r.pass(450); r.page.shown = "/settings/profile"; r.pass(700);
  assert.deepEqual(r.times(), [["/settings/profile", 1, 1020]]);
});

test("a page that sends the person on while it opens is one wait, under the page they land on", () => {
  const r = rig();
  r.moves.moveTo("/settings"); r.pass(300);
  r.page.shown = "/settings"; r.page.loading = true; r.pass(400);
  r.moves.moveTo("/settings/profile", true); r.page.loading = false; r.pass(500);
  r.page.shown = "/settings/profile"; r.pass(700);
  assert.deepEqual(r.times(), [["/settings/profile", 1, 1320]]);
  r.moves.moveTo("/settings"); r.pass(300); r.moves.moveTo("/login", true); r.pass(70_000);
  assert.deepEqual(r.rows(), []);
  assert.equal(r.timers.size, 0);
});

test("a move the server sends straight back is not a page stuck for a minute", () => {
  const r = rig();
  r.moves.moveTo("/contacts"); r.pass(500);
  r.page.entry = {}; r.pass(70_000);
  assert.deepEqual(r.rows(), []);
  assert.equal(r.timers.size, 0);
});

test("going back before the target arrived counts only a real wait", () => {
  const r = rig();
  r.moves.moveTo("/contacts"); r.pass(1000); r.moves.moveTo("/dashboard"); r.pass(5000);
  assert.deepEqual(r.rows(), []);
  r.moves.moveTo("/contacts"); r.pass(4000); r.moves.moveTo("/dashboard"); r.pass(5000);
  assert.deepEqual(r.times(), [["/contacts", 1, 4000]]);
});

test("a move that never ends is given up after a minute, and a hidden tab is not timed", () => {
  const r = rig();
  r.moves.moveTo("/payments"); r.pass(70_000);
  assert.deepEqual(r.times(), [["/payments", 1, 60_000]]);
  assert.equal(r.timers.size, 0);
  r.moves.moveTo("/logs"); r.pass(200); r.moves.drop(); r.pass(70_000);
  assert.deepEqual(r.rows(), []);
  assert.equal(r.timers.size, 0);
});

// ── page patterns ──

test("every signed-in page has its pattern, and nothing else is measured", () => {
  const app = fileURLToPath(new URL("../src/app/(app)", import.meta.url));
  const files = readdirSync(app, { recursive: true })
    .map((f) => `/${f.replaceAll("\\", "/")}`)
    .filter((f) => f.endsWith("/page.tsx"))
    .map((f) => f.slice(0, -"/page.tsx".length).replace(/\/\([^)]*\)/g, ""));
  assert.deepEqual([...PAGES].sort(), files.sort(), "PAGES in src/lib/page-speed-moves.ts lists the pages under src/app/(app)");
  assert.equal(pageOf("/inbox/ck9x2abcd"), "/inbox/:id");
  assert.equal(pageOf("/campaigns/new"), "/campaigns/new");
  assert.equal(pageOf("/settings/templates/550e8400-e29b-41d4-a716-446655440000"), "/settings/templates/:id");
  for (const path of ["/", "/login", "/privacy", "/inbox/open/abc", "/nothing/123"]) assert.equal(pageOf(path), null, path);
});

// ── the server ──

const row = { page: "/inbox/:id", device: "phone", n: 2, total_ms: 900, worst_ms: 600, slow_n: 0, stuck_n: 0 };

test("rows are checked, and only the known fields go on", () => {
  assert.deepEqual(pageSpeedRows({ rows: [{ ...row, extra: "x" }], person: { key: "other" } }), [row]);
  const bad = [null, {}, { rows: "x" }, { rows: Array(101).fill(row) }, { rows: [null] }];
  for (const change of [{ page: "inbox" }, { page: `/${"a".repeat(120)}` }, { device: "tablet" }, { n: -1 }, { total_ms: 1.5 }, { slow_n: "1" }, { stuck_n: undefined }]) {
    bad.push({ rows: [{ ...row, ...change }] });
  }
  for (const body of bad) assert.equal(pageSpeedRows(body), null, JSON.stringify(body));
});

const asked = { n: 40, over_1500: 2, over_2000: 1, failed_n: 0, slow: [{ page: "/inbox/:id", device: "phone", path: "/api/inbox/:id", slow_n: 1, failed_n: 0, worst_ms: 4000 }] };

test("a slow or failed request is named by the page it was asked from, as an address pattern", () => {
  const r = rig();
  const entry = (path, duration, changes = {}) => ({ name: `https://connect.example${path}`, initiatorType: "fetch", startTime: 100, duration, responseStatus: 200, ...changes });
  r.moves.moveTo("/inbox/abc123"); r.pass(1000);
  r.speed.noteRequest(entry("/inbox/ck9x2abcd?_rsc=1", 3000));
  r.speed.noteRequest(entry("/api/labels", 30, { responseStatus: 500 }));
  r.speed.noteRequest(entry("/api/labels", 1600));
  r.speed.flush(false);
  assert.deepEqual(r.sent[0].requests, { n: 3, over_1500: 2, over_2000: 1, failed_n: 1, slow: [
    { page: "/inbox/:id", device: "desktop", path: "/inbox/:id", slow_n: 1, failed_n: 0, worst_ms: 3000 },
    { page: "/inbox/:id", device: "desktop", path: "/api/labels", slow_n: 0, failed_n: 1, worst_ms: 30 },
  ] });
  r.page.shown = "/inbox/abc123"; r.moves.drop(); r.pass(60_000);
  r.speed.noteRequest(entry("/api/labels", 10, { startTime: 50_000 }));
  r.speed.flush(false);
  assert.equal(r.sent[1].requests.n, 1, "a tab that was hidden goes on counting for the page it shows");
  for (const address of ["https://maps.example/tiles/1", "/_next/static/chunks/a.js", "/api/page-speed"]) assert.equal(requestPattern(address, "https://connect.example"), null, address);
});

test("the requests are checked, and only the known fields go on", () => {
  assert.deepEqual(pageSpeedRequests({ requests: { ...asked, extra: "x", slow: [{ ...asked.slow[0], query: "x" }] } }), asked);
  for (const bad of [undefined, "x", { ...asked, n: -1 }, { ...asked, slow: "x" }, { ...asked, slow: [null] }, { ...asked, slow: [{ ...asked.slow[0], path: "x" }] }]) {
    assert.equal(pageSpeedRequests({ requests: bad }), null, JSON.stringify(bad));
  }
});

test("the hub gets the person and the rows; a preview, staging or a hub that is down passes quietly", async () => {
  const env = { IT_HUB_URL: "https://hub.invalid/", IT_HUB_API_KEY: "test-key" };
  const person = { id: "m1", name: "Test Person", email: "not-sent@example.com" };
  const calls = [], warned = [];
  const realFetch = globalThis.fetch, realWarn = console.warn;
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 201 }; };
  console.warn = (...a) => warned.push(a);
  try {
    await sendPageSpeedToHub(env, person, [row]);
    assert.equal(calls[0].url, "https://hub.invalid/api/v1/sys/page-speed");
    assert.equal(calls[0].init.headers.Authorization, "Bearer test-key");
    assert.deepEqual(JSON.parse(calls[0].init.body), { person: { key: "m1", name: "Test Person" }, rows: [row] });
    await sendPageSpeedToHub(env, person, [], asked);
    assert.deepEqual(JSON.parse(calls.pop().init.body), { person: { key: "m1", name: "Test Person" }, rows: [], requests: asked });
    await sendPageSpeedToHub(env, person, []);
    await sendPageSpeedToHub({ ...env, CONNECT_PREVIEW: "1" }, person, [row]);
    await sendPageSpeedToHub({ ...env, CONNECT_STAGING: "1" }, person, [row]);
    await sendPageSpeedToHub({}, person, [row]);
    assert.equal(calls.length, 1);
    globalThis.fetch = async () => { throw new Error("offline"); };
    await sendPageSpeedToHub(env, person, [row]);
    assert.equal(warned.length, 1);
  } finally { globalThis.fetch = realFetch; console.warn = realWarn; }
});

test("a window that is not drawn goes on after a short wait, and a drawn one goes on once", () => {
  const frames = [], timers = [];
  let ran = 0;
  afterPaintOrWait((f) => frames.push(f), (f, ms) => timers.push([f, ms]), () => { ran += 1; });
  assert.equal(ran, 0);
  assert.equal(timers[0][1], FRAME_WAIT_MS);
  timers[0][0]();
  assert.equal(ran, 1);
  frames[0]();
  frames[1]();
  assert.equal(ran, 1);
});
