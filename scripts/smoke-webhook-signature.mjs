// Pure smoke for Meta webhook signature checking (no DB, no network).
//
// The expected MAC is computed here with node:crypto, independently of the
// WebCrypto code under test, so the two can only agree if the check is right.

import { createHmac } from "node:crypto";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { signatureState, mustRefuse } = await import("../src/lib/whatsapp/signature.ts").then((m) => (Object.keys(m).length === 1 && m.default ? m.default : m));

const secret = "test-app-secret";
const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1" }] });
const good = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

assert((await signatureState(body, good, secret, "LIVE")) === "valid", "Meta's own signature verifies");
assert((await signatureState(body, good.toUpperCase().replace("SHA256=", "sha256="), secret, "LIVE")) === "valid", "hex case does not matter");
assert((await signatureState(body + " ", good, secret, "LIVE")) === "invalid", "a body changed by one byte does not verify");
assert((await signatureState(body, good, "another-secret", "LIVE")) === "invalid", "the wrong secret does not verify");
assert((await signatureState(body, null, secret, "LIVE")) === "absent", "a delivery with no signature is absent");
assert((await signatureState(body, "sha1=abc", secret, "LIVE")) === "absent", "a non-sha256 header counts as absent");
assert((await signatureState(body, good, undefined, "DEMO")) === "off", "no secret in DEMO (local dev, previews) means the check is off");
// Fail closed (rnd 2026-12-11 #8): a LIVE Worker with no secret must not take forged deliveries.
assert((await signatureState(body, good, undefined, "LIVE")) === "unconfigured", "no secret on LIVE is unconfigured");
assert((await signatureState(body, good, "", "LIVE")) === "unconfigured", "an empty secret counts as not configured");
assert((await signatureState(body, null, undefined, undefined)) === "unconfigured", "an unset WHATSAPP_MODE fails closed");
// A delivery that does not verify is refused, whatever arrived before it.
for (const st of ["unconfigured", "invalid", "absent"]) assert(mustRefuse(st) === true, `${st} is refused`);
assert(mustRefuse.length === 1, "the answer depends on this delivery alone, never on earlier ones");
assert(!mustRefuse("valid") && !mustRefuse("off"), "a valid delivery, or the check being off, is never refused");
const { readFileSync } = await import("node:fs");
const hook = readFileSync(new URL("../src/app/api/webhooks/whatsapp/route.ts", import.meta.url), "utf8");
assert(/if \(mustRefuse\(sig\)\) \{/.test(hook) && !/armed/i.test(hook), "the webhook refuses on this delivery's own signature");
assert(hook.includes('sharedSecretMatches(p.get("hub.verify_token")'), "the subscribe check goes through the shared-secret compare");

const wa = await import("../src/lib/webhook-auth.ts").then((m) => (Object.keys(m).length === 1 && m.default ? m.default : m));
assert(await wa.sharedSecretMatches("k-1", "k-1"), "the right shared secret matches");
for (const [a, b] of [["k-1", "k-2"], ["k-1", undefined], [null, undefined], ["", ""], [undefined, "k-1"], ["k-11", "k-1"]]) {
  assert(!(await wa.sharedSecretMatches(a, b)), `${a} against ${b} does not match`);
}
for (const f of ["../src/app/api/cron/route.ts", "../src/app/api/admin/sync-org/route.ts"]) {
  assert(readFileSync(new URL(f, import.meta.url), "utf8").includes("await sharedSecretMatches(req.headers.get("), `${f} compares its secret in constant time`);
}

console.log("smoke-webhook-signature: all assertions passed");
