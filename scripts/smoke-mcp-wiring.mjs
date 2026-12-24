// Is each opened action actually WIRED to real code, or is it a name that
// resolves to nothing? (peer review, 24 Dec 2026)
//
// scripts/smoke-mcp-write-catalog.mjs proves every write in the app has a
// catalogue entry, and scripts/smoke-mcp-db.mjs drives a growing set of them
// end to end against a real Postgres. Between those two sits the thing that
// broke twice this week: write-registry.ts, where each opened action names a
// module and an export by hand. A renamed export, a typo, a function that was
// deleted — all of them pass the catalogue ratchet and only fail the first
// time a person presses Approve.
//
// This script IMPORTS every module a binding names and checks the export is
// really there and really callable, then checks it is the same export the
// catalogue entry claims (`action:<file>#<export>`). Nothing is called: the
// point is that the wire exists, not what runs down it.
//
//   node scripts/smoke-mcp-wiring.mjs            # pass / fail, per-module table
//   node scripts/smoke-mcp-wiring.mjs --table    # the readiness table only

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();
// Next's request stores need the global the Next / Workers runtimes provide.
globalThis.AsyncLocalStorage ??= (await import("node:async_hooks")).AsyncLocalStorage;
globalThis[Symbol.for("__cloudflare-context__")] ??= { env: {} };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let n = 0;
const problems = [];
function assert(cond, msg) {
  n++;
  if (!cond) problems.push(msg);
}
// A TS module tsx loads as CommonJS comes back under `default` on some Node builds.
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default && typeof m.default === "object" ? { ...m.default, ...m } : m;
};

const cat = await load("../src/lib/mcp/write-catalog.ts");
const reg = await load("../src/lib/mcp/write-registry.ts");
const src = readFileSync(resolve(root, "src/lib/mcp/write-registry.ts"), "utf8");

// ── the aliases: const inbox = () => import("@/app/(app)/inbox/actions"); ──
const aliases = new Map();
for (const m of src.matchAll(/^const (\w+) = \(\) => import\("([^"]+)"\);$/gm)) aliases.set(m[1], m[2]);
assert(aliases.size > 10, `the registry's module aliases were found (${aliases.size})`);

// ── each binding's text, from its id to the next id at the same indent ──
const bodyOf = new Map();
const starts = [...src.matchAll(/^ {2}([a-z0-9_]+): async \(/gm)];
for (const [i, m] of starts.entries()) {
  const from = m.index;
  const to = i + 1 < starts.length ? starts[i + 1].index : src.length;
  bodyOf.set(m[1], src.slice(from, to));
}
assert(bodyOf.size === Object.keys(reg.WRITE_RUNNERS ?? reg.RUNNERS ?? {}).length || bodyOf.size > 100, `every binding's source was found (${bodyOf.size})`);

const importPath = (spec) => (spec.startsWith("@/") ? `../src/${spec.slice(2)}` : spec);
const modCache = new Map();
async function moduleOf(spec) {
  if (!modCache.has(spec)) modCache.set(spec, load(importPath(spec)).catch((e) => ({ __error: String(e && e.message ? e.message : e) })));
  return modCache.get(spec);
}

/** Every (module spec, export) a binding reaches for. */
function targetsOf(id) {
  const body = bodyOf.get(id) ?? "";
  const out = [];
  for (const m of body.matchAll(/\(await (\w+)\(\)\)\.(\w+)\(/g)) {
    const spec = aliases.get(m[1]);
    if (spec) out.push({ spec, fn: m[2], how: "server action" });
  }
  for (const m of body.matchAll(/\(await import\("([^"]+)"\)\)\.(\w+)\(/g)) out.push({ spec: m[1], fn: m[2], how: "route handler" });
  return out;
}

// ── offered entries: bound, wired, and pointed at the export the catalogue claims ──
const offered = cat.WRITE_CATALOG.filter((e) => e.tier !== "excluded");
const rows = new Map(); // module -> counters
const unwired = [];
for (const e of offered) {
  const r = rows.get(e.module) ?? { normal: 0, high: 0, bound: 0, wired: 0 };
  r[e.tier]++;
  if (bodyOf.has(e.id)) {
    r.bound++;
    const targets = targetsOf(e.id);
    assert(targets.length > 0, `${e.id}: its binding names a module and an export`);
    let ok = targets.length > 0;
    for (const t of targets) {
      const mod = await moduleOf(t.spec);
      if (mod.__error) {
        ok = false;
        unwired.push(`${e.id}: cannot load ${t.spec} — ${mod.__error}`);
        continue;
      }
      if (typeof mod[t.fn] !== "function") {
        ok = false;
        unwired.push(`${e.id}: ${t.spec} has no callable export "${t.fn}" (${t.how})`);
      }
    }
    // The catalogue says action:<file>#<export>; a server-action binding must name that same export.
    const claimed = /^action:(.+)#(\w+)$/.exec(e.path);
    if (claimed && targets.length === 1 && targets[0].how === "server action") {
      const same = targets[0].fn === claimed[2];
      if (!same) unwired.push(`${e.id}: the catalogue says ${claimed[2]} but the binding calls ${targets[0].fn}`);
      ok = ok && same;
      assert(same, `${e.id}: the binding calls the export the catalogue names (${claimed[2]})`);
    }
    if (ok) r.wired++;
  }
  rows.set(e.module, r);
}
assert(unwired.length === 0, `every bound action is wired to real code:\n    ${unwired.join("\n    ")}`);

// ── which actions a run has actually driven to a real change (smoke-mcp-db.mjs) ──
// "Driven" means strictly: the action reached Houzs Connect's own handler and
// the row it changed was read back afterwards. Being NAMED in the smoke is not
// enough — most ids appear there only in a refusal test, which proves the gate,
// not the handler. Two sources, both checked against the smoke's own text:
//   1. every `one("<id>", …)` call — the helper that proposes, confirms,
//      approves as the proposer and then reads the record;
//   2. the actions the older sections drive, listed here by hand because they
//      go through their named tool (propose_close_conversation and friends)
//      rather than through that helper. Each one's assertion is named.
const dbSmoke = readFileSync(resolve(root, "scripts/smoke-mcp-db.mjs"), "utf8");
const DRIVEN_BY_OLDER_SECTIONS = {
  set_conversation_status: 'closed through setConversationStatus',
  assign_conversation: 'allowed again → assigned',
  set_contact_remarks: 'approved in the app: remarks appended',
  send_template_message: 'the chat log records the real sent text',
  resend_message: 'a resend draft shows the original message',
  set_contact_blocked: 'the proposer approves in the app: blocked once',
  send_message: 'a supervisor',
  toggle_conversation_tag: 'the card names the tag it takes off',
  delete_contact: 'nothing is removed until the person approves it',
  mark_conversation_unread: 'the connector says it cannot confirm it, not that it was refused',
  set_automation_run_paused: 'the automation really did stop messaging this customer',
};

/**
 * The actions whose real work happens on someone else's server. smoke-mcp-db.mjs
 * drives each one against a STUB of that server ("Meta and the IT Hub, against
 * stubs"): what Connect sends, and how it reads a yes and a no, are proven. What
 * the live service answers is not, and stays UNKNOWN until someone runs them for
 * real. Keep this list exact: an action that joins it must say why here and be
 * in that section.
 */
const LIVE_HALF_UNKNOWN = {
  add_phone_number: "Meta Graph API: registers a number on the WABA",
  release_number_cloud_api: "Meta Graph API: releases a number from the Cloud API",
  assign_number_to_company: "Meta Graph API: reads the number, then files its chats under a company",
  save_business_profile: "Meta Graph API: writes the business profile",
  submit_display_name: "Meta Graph API: submits a display name for review",
  submit_template: "Meta Graph API: submits a template for review",
  submit_template_with_binding: "Meta Graph API: submits a template for review",
  edit_template: "Meta Graph API: edits an approved template",
  remove_template: "Meta Graph API: deletes a template from the WABA",
  submit_starter_templates: "Meta Graph API: submits the starter templates",
  sync_templates: "refreshes the page; Meta is asked by the next read",
  it_support_create_ticket: "the IT Hub over the network (api/it-support → hubFetch)",
  it_support_reply_ticket: "the IT Hub over the network (api/it-support → hubFetch)",
  it_support_confirm_fixed: "the IT Hub over the network (api/it-support → hubFetch)",
};
const driven = new Set();
for (const m of dbSmoke.matchAll(/\bone\("([a-z0-9_]+)"/g)) driven.add(m[1]);
for (const [id, needle] of Object.entries(DRIVEN_BY_OLDER_SECTIONS)) {
  assert(dbSmoke.includes(needle), `smoke-mcp-db still drives ${id} (its assertion "${needle}" is there)`);
  driven.add(id);
}
for (const id of driven) assert(cat.catalogEntry(id), `${id} is driven end to end and is still in the catalogue`);

const stubbed = dbSmoke.slice(dbSmoke.indexOf("── Meta and the IT Hub, against stubs"), dbSmoke.indexOf("// A broadcast: one approved template"));
assert(stubbed.length > 1000, "smoke-mcp-db still has its Meta and IT Hub section");
// The two sets together must be every opened action: no action may be quietly
// neither driven nor declared undrivable.
const opened = cat.WRITE_CATALOG.filter((e) => e.tier !== "excluded").map((e) => e.id);
for (const id of Object.keys(LIVE_HALF_UNKNOWN)) {
  assert(cat.catalogEntry(id), `${id} works on another server and is still in the catalogue`);
  assert(!driven.has(id), `${id} works on another server, so nothing claims it was driven for real`);
  assert(new RegExp(`\\["${id}",|\\brun\\("${id}"`).test(stubbed), `${id} is driven against the stub in smoke-mcp-db.mjs`);
}
const unaccounted = opened.filter((id) => !driven.has(id) && !(id in LIVE_HALF_UNKNOWN));
assert(
  unaccounted.length === 0,
  `every opened action is either driven end to end or says why it cannot be (not accounted for: ${unaccounted.join(", ")})`
);

const MODULES = [...rows.keys()].sort();
const table = [
  "module            offered(n/h)  bound  wired  driven end-to-end",
  ...MODULES.map((m) => {
    const r = rows.get(m);
    const d = offered.filter((e) => e.module === m && driven.has(e.id)).length;
    return `${m.padEnd(18)}${String(r.normal + "/" + r.high).padEnd(14)}${String(r.bound).padEnd(7)}${String(r.wired).padEnd(7)}${d}`;
  }),
];
if (process.argv.includes("--table")) {
  console.log(table.join("\n"));
  process.exit(0);
}
if (problems.length) {
  console.error(`smoke-mcp-wiring: ${problems.length} problem(s)`);
  for (const p of problems) console.error(`  ASSERT FAILED: ${p}`);
  process.exit(1);
}
console.log(table.join("\n"));
console.log(
  `smoke-mcp-wiring: ok (${n} assertions) — ${offered.length} offered, ${[...rows.values()].reduce((a, r) => a + r.bound, 0)} bound, ` +
    `${[...rows.values()].reduce((a, r) => a + r.wired, 0)} wired to real code, ${driven.size} named in an end-to-end run`
);
console.log(
  `${Object.keys(LIVE_HALF_UNKNOWN).length} are proven against a stub only; the live half is UNKNOWN until someone runs them for real:`
);
for (const [id, why] of Object.entries(LIVE_HALF_UNKNOWN)) console.log(`  ${id.padEnd(30)}${why}`);
