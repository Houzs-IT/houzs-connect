// Pure smoke for the shared-secret check on /api/webhooks/erp and
// /api/webhooks/driver (no DB, no network).
//
// Without this check anyone who knows the URL can make the LIVE Worker message an
// arbitrary phone number, so the cases that matter most are the refusals.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { webhookAuth, presentedKey, erpWebhookCaller, companyKeyRefusal, isTmsKey } = await import("../src/lib/webhook-auth.ts");

const secret = "test-webhook-secret";
const h = (init) => new Headers(init);

// The right key, either header.
assert((await webhookAuth(h({ "x-connect-key": secret }), secret, "LIVE")) === "ok", "x-connect-key with the right secret passes");
assert((await webhookAuth(h({ authorization: `Bearer ${secret}` }), secret, "LIVE")) === "ok", "Authorization: Bearer with the right secret passes");
assert((await webhookAuth(h({ authorization: `bearer  ${secret} ` }), secret, "LIVE")) === "ok", "the Bearer scheme is case-insensitive and whitespace-tolerant");

// Wrong or missing key.
assert((await webhookAuth(h({}), secret, "LIVE")) === "unauthorized", "no key is refused");
assert((await webhookAuth(h({ "x-connect-key": "wrong" }), secret, "LIVE")) === "unauthorized", "a wrong key is refused");
assert((await webhookAuth(h({ "x-connect-key": secret + "x" }), secret, "LIVE")) === "unauthorized", "a key with a suffix is refused");
assert((await webhookAuth(h({ "x-connect-key": secret.slice(0, -1) }), secret, "LIVE")) === "unauthorized", "a prefix of the key is refused");
assert((await webhookAuth(h({ authorization: secret }), secret, "LIVE")) === "unauthorized", "a bare Authorization value without Bearer is refused");
assert((await webhookAuth(h({ authorization: `Basic ${secret}` }), secret, "LIVE")) === "unauthorized", "another auth scheme is refused");
assert((await webhookAuth(h({ "x-connect-key": "wrong" }), secret, "DEMO")) === "unauthorized", "once a secret is set it is enforced in DEMO too");

// No secret configured: fail closed unless explicitly DEMO.
assert((await webhookAuth(h({ "x-connect-key": "anything" }), undefined, "LIVE")) === "unconfigured", "LIVE with no secret refuses everything");
assert((await webhookAuth(h({}), "", "LIVE")) === "unconfigured", "an empty secret counts as not configured");
assert((await webhookAuth(h({}), undefined, undefined)) === "unconfigured", "an unset WHATSAPP_MODE fails closed");
assert((await webhookAuth(h({}), undefined, "DEMO")) === "ok", "DEMO with no secret stays open for local dev and previews");

assert(presentedKey(h({ "x-connect-key": "a", authorization: "Bearer b" })) === "a", "x-connect-key wins over Authorization");
assert(presentedKey(h({})) === null, "no header means no key");

// The Conts ERP's own key next to the Houzs ERP's.
const conts = "test-conts-secret";
const keys = [{ companySlug: "the-conts", secret: conts }];
const who = (key, shared = secret, k = keys, mode = "LIVE") => erpWebhookCaller(h(key ? { "x-connect-key": key } : {}), shared, k, mode);
const is = async (p, auth, only, msg) => {
  const c = await p;
  assert(c.auth === auth && c.onlyCompany === only, msg);
};
await is(who(secret), "ok", null, "the Houzs ERP key works as before, for any company");
await is(who(conts), "ok", "the-conts", "The Conts key is accepted for The Conts only");
await is(who("wrong"), "unauthorized", undefined, "a key that is neither is refused");
await is(who(null), "unauthorized", undefined, "no key is refused");
await is(who("", secret, [{ companySlug: "the-conts", secret: "" }]), "unauthorized", undefined, "an unset Conts key matches nothing");
await is(who(conts, secret, [{ companySlug: "the-conts", secret: undefined }]), "unauthorized", undefined, "without the Conts secret its key is refused");
await is(who("anything", ""), "unconfigured", undefined, "LIVE with no Houzs secret still refuses an unknown key");
await is(who(conts, ""), "ok", "the-conts", "The Conts key does not depend on the Houzs one");

const send = { companySlug: "the-conts", automation: "The Conts Quiet Hours" };
assert(companyKeyRefusal(null, {}) === null, "the Houzs ERP key is not limited");
assert(companyKeyRefusal("the-conts", send) === null, "The Conts key sends a Conts automation");
assert(companyKeyRefusal("the-conts", { ...send, companySlug: "houzs-century" }) !== null, "The Conts key cannot send for Houzs");
assert(companyKeyRefusal("the-conts", { automation: send.automation }) !== null, "no company would fall back to Houzs, so it is refused");
assert(companyKeyRefusal("the-conts", { companySlug: "the-conts" }) === "automation required", "no automation would fire all of them, so it is refused");
assert(companyKeyRefusal("the-conts", { ...send, automation: " " }) === "automation required", "a blank automation is refused");

// The Houzs TMS's own key.
const tms = "test-tms-secret";
assert(await isTmsKey(h({ "x-connect-key": tms }), tms, secret), "the TMS key is the TMS");
assert(!(await isTmsKey(h({ "x-connect-key": secret }), tms, secret)), "the ERP key is not");
assert(!(await isTmsKey(h({ "x-connect-key": conts }), tms, secret)), "nor The Conts key");
assert(!(await isTmsKey(h({}), tms, secret)), "nor no key");
assert(!(await isTmsKey(h({ "x-connect-key": "" }), "", secret)), "an unset TMS secret matches nothing");
assert(!(await isTmsKey(h({ "x-connect-key": secret }), secret, secret)), "set to the ERP's secret by mistake, the ERP stays the ERP");
await is(who(tms), "unauthorized", undefined, "the TMS key does not open the ERP's side");

console.log("smoke-webhook-auth: all assertions passed");
