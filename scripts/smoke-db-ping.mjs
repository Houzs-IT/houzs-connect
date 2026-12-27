// Pure smoke for GET /api/health/db (src/lib/db-ping.ts): 200 when the database answers,
// 503 when it fails or hangs, and never a word of what went wrong.
//   node scripts/smoke-db-ping.mjs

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

const { dbPing } = await load("../src/lib/db-ping.ts");
console.warn = () => {};

for (const [name, ask, status] of [
  ["answers", async () => [{ now: "x" }], 200],
  ["fails", async () => { throw new Error("secret-host refused"); }, 503],
  ["throws at once", () => { throw new Error("secret-host missing"); }, 503],
  ["hangs", () => new Promise(() => {}), 503],
]) {
  const res = await dbPing(ask, 50);
  const body = await res.json();
  assert(res.status === status, `${name}: status ${res.status}`);
  assert(res.headers.get("cache-control") === "no-store", `${name}: no-store`);
  assert(Object.keys(body).join() === "ok,db_ms", `${name}: only ok and db_ms`);
  assert(body.ok === (status === 200) && typeof body.db_ms === "number", `${name}: values`);
}

console.log(`smoke-db-ping: ${n} assertions passed`);
