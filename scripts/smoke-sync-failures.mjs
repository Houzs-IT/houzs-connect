// Pure smoke (no DB): which entries of a run's log are a customer's answer that
// did not reach the other system (src/lib/automation/sync-failures.ts). The line
// on the thread and the bell both read the log through this one function.

import { readFileSync } from "node:fs";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const { failedCalls } = await import("../src/lib/automation/sync-failures.ts");
const { REST_ALLOWED_HOSTS } = await import("../src/lib/automation/rest.ts");

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const HOST = REST_ALLOWED_HOSTS[0];
const ERP = `https://${HOST}/api/chat-callback`;
const T0 = Date.parse("2026-12-26T06:00:00.000Z");
const at = (min) => new Date(T0 + min * 60_000).toISOString();
// What engine.ts logs for a call_rest_api step that failed.
const call = (more = {}) => ({ node: "cb_confirm", type: "call_rest_api", method: "POST", url: ERP, ok: false, status: 500, response: "", at: at(0), ...more });
const show = (log) => failedCalls(log).map((f) => `${f.index}@${f.at}:${f.erp ? "erp" : "other"}`).join();
const count = (entry) => failedCalls([entry]).length;

// ── A run as the engine writes it: one failed hand-over among ordinary steps ──
const run = [
  { node: "ask", type: "ask_buttons", awaiting: "button", at: at(0) },
  { type: "tap", button: "Confirm Date", proposedDate: "2 Jan 2027", at: at(5) },
  call({ at: at(6) }),
  { node: "thanks", type: "send_text", ok: true, at: at(7) },
];
assert(show(run) === `2@${at(6)}:erp`, `the failed call, where it sits in the log and when it was made (${show(run)})`);
assert(JSON.stringify(run[2]) === JSON.stringify(call({ at: at(6) })), "the log is not changed");

// ── What counts ──
assert(count(call({ ok: true, status: 200 })) === 0, "a call that worked");
assert(count({ node: "cb_confirm", type: "call_rest_api", skipped: "preview", at: at(0) }) === 0, "a step skipped in a preview has no ok: not a failure");
for (const ok of [undefined, null, 0, "", "false"]) assert(count(call({ ok })) === 0, `only ok false counts, not ${JSON.stringify(ok)}`);
for (const method of ["GET", "get", " Get "]) assert(count(call({ method })) === 0, `a failed ${method.trim()} only read something`);
for (const method of ["POST", "post", "PUT", "PATCH", "DELETE"]) assert(count(call({ method })) === 1, `a failed ${method} counts`);
assert(count(call({ method: undefined })) === 1, "no method written: POST is the step's default");
for (const type of ["send_template", "send_text", "ask_buttons", "criteria_router", "tap", undefined]) {
  assert(count(call({ type })) === 0, `another kind of step (${type}) is not a hand-over`);
}
assert(show([call({ at: at(1) }), call({ ok: true }), call({ at: at(3), method: "PATCH" })]) === `0@${at(1)}:erp,2@${at(3)}:erp`, "every failed call of a run, each with its own place");

// ── Whether it was the ERP: by the address's host, nothing else ──
const erp = (url) => failedCalls([call({ url })])[0].erp;
assert(erp(ERP) && erp(`https://${HOST}`) && erp(`https://${HOST}:8443/api/x?y=1`), "the ERP, whatever the path or port");
assert(erp(`HTTPS://${HOST.toUpperCase()}/api`) && erp(`https://${HOST}./api`), "capitals and a trailing dot are the same host");
assert(!erp(`https://${HOST}.example.test/api`) && !erp(`https://not-${HOST}/api`), "a host that only looks like the ERP");
assert(!erp(`https://example.test/${HOST}/api`) && !erp(`https://example.test/?to=https://${HOST}`), "the ERP's name in the path is not the host");
assert(!erp("https://script.example.test/macros/s/abc/exec"), "another system");
assert(erp("{callback_url}") && erp(" {callback_url} ") && erp("{{ callback_url }}"), "the ERP's own address, never filled in: the ERP");
assert(!erp("{other_url}") && !erp("https://example.test/{callback_url}"), "but not any other blank");
for (const url of ["", `${HOST}/api`, undefined, null, 42, { href: ERP }]) {
  assert(count(call({ url })) === 1 && !erp(url), `no address to read (${JSON.stringify(url)}): still a failure, not the ERP`);
}

// ── Odd shapes: nothing throws, nothing is invented ──
for (const log of [null, undefined, "", "[]", JSON.stringify([call()]), 7, true, {}, { 0: call(), length: 1 }]) {
  assert(failedCalls(log).length === 0, `a log that is not a list (${JSON.stringify(log)})`);
}
assert(failedCalls([]).length === 0, "an empty log");
assert(show([null, "text", 7, [call()], undefined, call({ at: at(9) })]) === `5@${at(9)}:erp`, "entries that are not steps are passed over; the place is still the log's");
for (const when of [undefined, null, T0, "", "soon", {}]) assert(count(call({ at: when })) === 0, `no time to read (${JSON.stringify(when)})`);
assert(show([call({ at: "2026-12-26T14:00:00+08:00" })]) === `0@${at(0)}:erp`, "the time comes back as ISO, UTC, so it compares as text");

// The database smokes talk to Postgres directly, so only the source can show this: production
// reads through a cache that is up to a minute old (db/fresh.ts).
const progress = readFileSync(new URL("../src/lib/automation/progress.ts", import.meta.url), "utf8");
assert(progress.match(/bypassReadCache\(\)/g)?.length === 2, "the card and the thread read past that cache");

console.log(`smoke-sync-failures: ${n} assertions passed`);
