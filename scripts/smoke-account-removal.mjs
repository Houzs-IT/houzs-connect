// "Request account removal": the request is filed with the IT Hub as the
// signed-in member only, one open request at a time, and a hub that does not
// answer is reported as not sent. The sign-in and the hub are stand-ins.
// No DB, no network.

import { createRequire } from "node:module";
import { register as registerCjs } from "tsx/cjs/api";

registerCjs();
const require = createRequire(import.meta.url);

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

globalThis[Symbol.for("__cloudflare-context__")] = { env: { IT_HUB_URL: "https://hub.example", IT_HUB_API_KEY: "zz-key" } };
const me = { email: "ZZ.Aina@example.test", name: "ZZTEST Aina" };
const path = require.resolve("../src/lib/current-member.ts");
require.cache[path] = { id: path, filename: path, loaded: true, exports: { getCurrentMember: async () => me, getStaffMember: async () => me } };

const filed = [];
let down = false;
globalThis.fetch = async (url, init = {}) => {
  if (down) throw new Error("network");
  const reporter = new Headers(init.headers).get("X-Reporter-Id");
  if (init.method === "POST") {
    filed.push({ reporter, title: init.body.get("title"), name: init.body.get("reporter_name"), created_at: "2026-12-27T01:00:00.000Z" });
    return Response.json({ code: "CONNECT-0001" }, { status: 201 });
  }
  return Response.json({ tickets: filed.filter((f) => f.reporter === reporter) });
};

const route = require("../src/app/api/it-support/account-removal/route.ts");
assert(route.POST.length === 0, "the handler takes nothing from the request");

const first = await route.POST();
assert(first.status === 201, "the first request is filed");
assert(filed[0].reporter === "zz.aina@example.test" && filed[0].name === me.name, "filed as the signed-in member");

const again = await route.POST();
assert(again.status === 200 && (await again.json()).sentAt === filed[0].created_at, "a second one returns the open request");
assert(filed.length === 1, "and files nothing");

down = true;
const lost = await route.POST();
assert(lost.status === 502 && (await lost.json()).error, "a hub that does not answer is a failure");

console.log("smoke-account-removal OK");
