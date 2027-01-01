// Screen errors (src/lib/screen-errors*.ts, /api/screen-errors, the error screens): what leaves the browser and
// what is accepted. No database, no network; the write itself is in smoke-health-report-db.mjs.
//   node scripts/smoke-screen-errors.mjs

import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import assert from "node:assert/strict";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();
// A .ts module arrives under "default" on some Node builds.
const load = async (path) => {
  const m = await import(path);
  return m.default ?? m;
};

const { screenReport } = await load("../src/lib/screen-errors.ts");
assert.deepEqual(screenReport({ path: "/inbox/ck9x2abc?q=ali%40x.my", name: "TypeError", version: "abc123", message: "private" }), {
  kind: "screen",
  path: "/inbox/:id",
  name: "TypeError",
  version: "abc123",
  status: null,
});
assert.equal(screenReport({ path: "/dashboard", name: "Ali 0123456789", version: "a b" }).name, "Error");
assert.equal(screenReport({ path: "/dashboard", name: "Error", version: "a b" }).version, "unknown");
for (const bad of [null, {}, { path: 1 }, { path: "https://else.example/x" }]) assert.equal(screenReport(bad), null);

const sent = [];
globalThis.window = { location: { pathname: "/contacts/ck9x2abc" } };
globalThis.fetch = async (to, init) => {
  sent.push([to, JSON.parse(init.body)]);
  return new Response(null, { status: 204 });
};
const { watchScreenErrors } = await load("../src/lib/screen-errors-client.ts");
const on = {};
watchScreenErrors({ addEventListener: (type, fn) => (on[type] = fn) });
on.error({ error: null }); // another site's script
on.unhandledrejection({ reason: Object.assign(new Error("private"), { name: "AbortError" }) });
assert.equal(sent.length, 0);
on.error({ error: new TypeError("private words") });
on.error({ error: new TypeError("private words") }); // the same again: once
on.unhandledrejection({ reason: "private words" });
assert.deepEqual(sent.map(([to, b]) => [to, b.path, b.name]), [
  ["/api/screen-errors", "/contacts/ck9x2abc", "TypeError"],
  ["/api/screen-errors", "/contacts/ck9x2abc", "Error"],
]);
assert.ok(!JSON.stringify(sent).includes("private"), "the message never leaves");
for (let i = 0; i < 20; i++) on.error({ error: Object.assign(new Error(), { name: `E${"x".repeat(i)}` }) });
assert.equal(sent.length, 5, "a few per page load at most");

// The two error screens and the browser-wide watch are wired up.
const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
for (const p of ["app/error.tsx", "app/(app)/dashboard/error.tsx"]) assert.match(src(p), /reportScreenError\(error\)/, p);
assert.match(src("instrumentation-client.ts"), /watchScreenErrors\(window\)/);

// A database that takes the connection and never answers: the failed request is answered at once, and the errors
// that follow do not queue up behind the first.
let connections = 0;
const sockets = [];
const stuck = createServer((socket) => {
  connections++;
  sockets.push(socket.on("error", () => undefined));
});
await new Promise((done) => stuck.listen(0, "127.0.0.1", done));
const env = { DATABASE_URL: `postgres://x:x@127.0.0.1:${stuck.address().port}/x?sslmode=disable` };
const { onRequestError } = await load("../src/instrumentation.ts");
const after = [];
const fail = async () => {
  // Each request has its own context, and so its own connection.
  globalThis[Symbol.for("__cloudflare-context__")] = { env, ctx: { waitUntil: (work) => after.push(work) } };
  const answered = onRequestError(new Error("private"), { path: "/inbox" }, { routePath: "/inbox/page" }).then(() => true);
  return Promise.race([answered, new Promise((done) => setTimeout(done, 1_500, false))]);
};
assert.equal(await fail(), true, "the answer does not wait for the database");
await new Promise((done) => setTimeout(done, 200));
assert.equal(connections, 1, "the error is being written after the answer");
for (let i = 0; i < 5; i++) assert.equal(await fail(), true);
await new Promise((done) => setTimeout(done, 200));
assert.equal(after.length, 6);
assert.equal(connections, 1, "one write at a time");
for (const socket of sockets) socket.destroy();
stuck.close();

console.log("screen errors smoke: passed");
process.exit(0);
