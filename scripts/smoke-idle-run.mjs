// Pure smoke for "did a flow take this customer message?" (no DB, no network).
//
// Pins src/lib/automation/idle-run.ts: a run that finished having only checked
// its conditions took nothing, so the welcome / away reply and auto-assignment
// still happen. The Delivery Lock is such a run on almost every message; counted
// as "an automation took it", it switched both off for a whole company.
//
// So did one that ended at a "Send template" step without a template before it had
// said anything (leftUnanswered): the customer got nothing.
//
// Also holds the thread's own SQL form of the rule (progress.ts notIdle) to it.
// That the webhook asks this question, and of the right number's flows, is run for
// real in scripts/smoke-inbound-flows.mjs.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { isIdleRun, leftUnanswered } = await import("../src/lib/automation/idle-run.ts");
const at = "2026-12-27T03:00:00.000Z";
const routed = { node: "r_confirmed", type: "criteria_router", matched: "confirmed", at };
const sent = { node: "locked", type: "send_text", at };

// The Delivery Lock's three endings (flows/deliveryLock.ts).
assert(isIdleRun("completed", []), "nothing matched: the run fell through to the end with an empty log");
assert(isIdleRun("completed", [routed]), "confirmed customer, ordinary message: one router match, nothing sent");
assert(!isIdleRun("completed", [routed, { ...routed, node: "r_amend", matched: "amend" }, sent]), "late Amend tap: the locked message went out");

// Anything else a flow logs is something done.
for (const type of ["send_template", "ask_buttons", "add_tag", "set_attribute", "assign", "call_rest_api", "opt_out", "delay"]) {
  assert(!isIdleRun("completed", [routed, { node: "x", type, at }]), `a ${type} step is not idle`);
}

// A run that has not finished is holding the conversation, whatever it logged.
for (const status of ["running", "waiting", "paused", "superseded", "failed"]) {
  assert(!isIdleRun(status, []), `${status} with an empty log is not idle`);
  assert(!isIdleRun(status, [routed]), `${status} with a router match is not idle`);
}

// Shapes the column can hand back: no log yet, or entries with no type.
assert(isIdleRun("completed", null), "a null log is an empty log");
assert(isIdleRun("completed", undefined), "so is a missing one");
assert(isIdleRun("completed", [{ at }, null, "x", 7]), "entries with no type are not steps");
assert(!isIdleRun("completed", sent), "a log that is one object, not a list, is read as that one entry");
assert(isIdleRun("completed", routed), "and a lone router entry is still idle");

// A run that ended for want of a template (engine.ts): the message is still nobody's,
// unless the run had already done something with it. Everything else as isIdleRun.
const noTemplate = { node: "send", type: "send_template", skipped: "no template chosen", at };
assert(leftUnanswered("failed", [noTemplate]), "it came to that step first: nobody has answered");
assert(leftUnanswered("failed", [routed, noTemplate]), "after a condition: the same");
assert(!leftUnanswered("failed", [sent, noTemplate]), "it had written to the customer before: the flow took the message");
assert(!leftUnanswered("failed", [{ node: "x", type: "send_template", at }, noTemplate]), "a template that did go out counts as written");
assert(!leftUnanswered("completed", [noTemplate]) && !leftUnanswered("waiting", [routed]) && !leftUnanswered("running", []), "only a run that ended there");
assert(leftUnanswered("completed", [routed]) && leftUnanswered("completed", []) && !leftUnanswered("completed", [routed, sent]), "an idle run took nothing, as before");

// The same rule, written once more as SQL for the thread and the card. If that
// changes, idle-run.ts has to change with it.
const progress = readFileSync(fileURLToPath(new URL("../src/lib/automation/progress.ts", import.meta.url)), "utf8");
assert(
  progress.includes(`.status} = 'completed' and not jsonb_path_exists(`) && progress.includes(`'$[*] ? (@.type != "criteria_router")'`),
  "progress.ts notIdle still reads: completed, and no log entry of a type other than criteria_router"
);

console.log(`smoke-idle-run: ok (${n} assertions)`);
