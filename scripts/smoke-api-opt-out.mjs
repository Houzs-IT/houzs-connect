// POST /api/v1/messages for a customer who said STOP: "could not be checked" is
// something to try again (503), a marketing template is a refusal (409).
// Pure: the database, the API key and Meta are stand-ins.
//
//   node scripts/smoke-api-opt-out.mjs

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { register as registerCjs } from "tsx/cjs/api";

registerCjs();
const require = createRequire(import.meta.url);
const stub = (p, exports) => {
  const path = require.resolve(p);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

let row;
const db = {
  query: {
    contact: { findFirst: async () => ({ id: "c1" }) },
    channel: { findFirst: async () => ({ id: "ch1" }) },
    conversation: { findFirst: async () => ({ id: "cv1", channelId: "ch1", contact: { phone: "60100000000", blocked: false, marketingOptIn: false } }) },
    message: { findFirst: async () => row },
  },
  insert: () => ({ values: (v) => ({ returning: async () => [(row = { id: "m1", ...v })] }) }),
  update: () => ({
    set: (v) => ({
      where: () => Object.assign(Promise.resolve(), { returning: async () => [(row = { ...row, ...v })] }),
    }),
  }),
};
stub("../src/db/client.ts", { getDb: () => db });
stub("../src/db/fresh.ts", { bypassReadCache: () => undefined });
stub("../src/lib/api-keys.ts", { authenticate: async () => ({ companyId: "co", keyId: "k" }), unauthorized: () => new Response(null, { status: 401 }) });

process.env.WHATSAPP_WABA_ID = "1234567890";
process.env.WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_TOKEN = "zztest-not-a-token";
let listUp = false;
globalThis.fetch = async () =>
  listUp
    ? Response.json({ data: [{ id: "1", name: "zz_offer", category: "MARKETING", language: "en", status: "APPROVED", components: [{ type: "BODY", text: "Hi" }] }] })
    : Response.json({ error: { message: "down" } }, { status: 500 });

const { POST } = require("../src/app/api/v1/messages/route.ts");
const send = async (template) => {
  const res = await POST(new Request("http://zz.localhost/api/v1/messages", { method: "POST", body: JSON.stringify({ phone: "60100000000", template }) }));
  return { status: res.status, retryAfter: res.headers.get("retry-after"), ...(await res.json()) };
};

let r = await send("zz_offer");
assert.equal(r.status, 503, "the template list cannot be read: try again");
assert.ok(Number(r.retryAfter) > 0, "and says when");
assert.match(r.error, /could not be checked/);

listUp = true;
r = await send("zz_offer");
assert.equal(r.status, 409, "a marketing template is a real refusal");
assert.equal(r.retryAfter, null);
assert.match(r.error, /stop marketing/);

r = await send("zz_not_on_the_list");
assert.equal(r.status, 409, "the list was read and the template is not on it: trying again changes nothing");
assert.match(r.error, /not on WhatsApp's approved list/);
assert.doesNotMatch(r.error, /Try again/);

console.log("smoke-api-opt-out: ok");
