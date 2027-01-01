// The write catalog ratchet (owner 2026-12-13). Every write the app has must
// have exactly one entry in src/lib/mcp/write-catalog.ts, or CI fails:
//   - every export of every "use server" module under src/app, and
//   - every POST / PUT / PATCH / DELETE handler of every route.ts.
// A "use server" function inside another file, or a module outside src/app, fails.
// Also: every offered (normal / high) entry has exactly one binding in
// write-registry.ts and no excluded entry has one; the bindings call the very
// export the entry names; docs/mcp-write-catalog.csv matches the catalog
// (regenerate with `node scripts/smoke-mcp-write-catalog.mjs --write`).
// No DB, no network.

import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appDir = resolve(root, "src/app");
let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

function files(dir, ext = /\.(ts|tsx)$/) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p, ext));
    else if (ext.test(name)) out.push(p);
  }
  return out;
}
const rel = (p) => relative(appDir, p).split(sep).join("/");

// ── server actions the catalogue cannot see ──
// It reads "use server" modules under src/app only, so one written anywhere else is refused.
const srcDir = resolve(root, "src");
const isUseServer = (st) => ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression) && st.expression.text === "use server";
// The directive counts only among the leading string statements.
const directive = (statements) => {
  for (const st of statements) {
    if (!ts.isExpressionStatement(st) || !ts.isStringLiteral(st.expression)) return false;
    if (isUseServer(st)) return true;
  }
  return false;
};
const unseen = [];
for (const f of files(srcDir, /\.(ts|tsx|js|jsx|mjs)$/)) {
  const code = readFileSync(f, "utf8");
  if (!code.includes("use server")) continue;
  const tree = ts.createSourceFile(f, code, ts.ScriptTarget.Latest, true);
  const where = relative(root, f).split(sep).join("/");
  if (directive(tree.statements) && !(f.startsWith(appDir + sep) && /\.tsx?$/.test(f) && /^\s*["']use server["']/.test(code)))
    unseen.push(`${where}: put this "use server" file under src/app, as .ts or .tsx, with "use server" as its very first line.`);
  const visit = (node) => {
    if (ts.isFunctionLike(node) && node.body && ts.isBlock(node.body) && directive(node.body.statements)) {
      const line = tree.getLineAndCharacterOfPosition(node.body.getStart(tree)).line + 1;
      unseen.push(`${where}:${line}: move this "use server" function into an actions.ts file under src/app whose first line is "use server".`);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
}
assert(unseen.length === 0, `the AI connector's write list cannot see these server actions. Move them, then add each to src/lib/mcp/write-catalog.ts:\n  ${unseen.join("\n  ")}`);

// ── what the code has ──
const found = new Map(); // key -> description
for (const f of files(appDir)) {
  const src = readFileSync(f, "utf8");
  if (/^\s*["']use server["']/.test(src)) {
    const names = [...src.matchAll(/^export\s+(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+)(\w+)/gm)].map((m) => m[1]);
    for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(",")) if (part.trim() && !/^type\s/.test(part.trim())) names.push(part.trim().split(/\s+as\s+/).pop());
    for (const fn of names) found.set(`action:${rel(f)}#${fn}`, "server action");
  }
  if (/[\\/]route\.ts$/.test(f)) {
    const path = "/" + rel(dirname(f)).replace(/\([^)]*\)\//g, "");
    for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(POST|PUT|PATCH|DELETE)\b/gm)) found.set(`${m[1]} ${path}`, "route");
    for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (/^(POST|PUT|PATCH|DELETE)$/.test(name)) found.set(`${name} ${path}`, "route");
    }
  }
}

// ── what the catalog lists ──
// tsx may hand a TypeScript module back as CommonJS (its exports under default).
const load = async (p) => {
  const m = await import(p);
  return m.default && Object.keys(m).length === 1 ? m.default : m;
};
const cat = await load("../src/lib/mcp/write-catalog.ts");
const { WRITE_CATALOG } = cat;
const keyOf = (e) => (e.kind === "route" ? `${e.method} ${e.path}` : e.path);
const listed = new Map();
for (const e of WRITE_CATALOG) {
  assert(!listed.has(keyOf(e)), `one entry per write: ${keyOf(e)} is listed twice`);
  listed.set(keyOf(e), e);
}
const ids = new Set();
for (const e of WRITE_CATALOG) {
  assert(!ids.has(e.id), `action ids are unique: ${e.id}`);
  ids.add(e.id);
  assert(/^[a-z][a-z0-9_]*$/.test(e.id), `snake_case id: ${e.id}`);
  assert(["normal", "high", "excluded"].includes(e.tier), `tier: ${e.id}`);
  assert(e.summary && e.permission, `summary and permission: ${e.id}`);
  if (e.tier === "excluded") assert(!!e.reason, `an excluded entry says why: ${e.id}`);
  else assert(!e.reason, `only excluded entries carry a reason: ${e.id}`);
  for (const [k, v] of Object.entries(e.body)) assert(/^(id|ids|text|str|email|num|bool|obj|arr|enum:[A-Za-z0-9_|]+)!?$/.test(v), `body shape ${e.id}.${k}: ${v}`);
  if (e.target) assert(e.target in e.body, `the target key is in the body: ${e.id}`);
}

const missing = [...found.keys()].filter((k) => !listed.has(k));
assert(missing.length === 0, `every write has a catalog entry — add these to src/lib/mcp/write-catalog.ts:\n  ${missing.join("\n  ")}`);
const stale = [...listed.keys()].filter((k) => !found.has(k));
assert(stale.length === 0, `every catalog entry is a real write — remove or fix:\n  ${stale.join("\n  ")}`);

// ── the bindings ──
const regSrc = readFileSync(resolve(root, "src/lib/mcp/write-registry.ts"), "utf8");
const bindingIds = [...regSrc.matchAll(/^\s{2}(\w+): async \(/gm)].map((m) => m[1]);
const bound = new Set(bindingIds);
assert(bound.size === bindingIds.length, "one binding per id");
for (const e of WRITE_CATALOG) {
  if (e.tier === "excluded") assert(!bound.has(e.id), `an excluded entry has no binding: ${e.id}`);
  else assert(bound.has(e.id), `an offered entry has a binding in write-registry.ts: ${e.id}`);
}
for (const b of bound) assert(ids.has(b), `a binding names a catalog entry: ${b}`);
// The binding calls the very export the entry names (its module loader and function name).
const loaders = Object.fromEntries([...regSrc.matchAll(/^const (\w+) = \(\) => import\("@\/app\/([^"]+)"\);/gm)].map((m) => [m[1], m[2]]));
for (const e of WRITE_CATALOG.filter((x) => x.tier !== "excluded")) {
  const line = regSrc.split("\n").find((l) => l.startsWith(`  ${e.id}: async (`));
  const block = regSrc.slice(regSrc.indexOf(`  ${e.id}: async (`)).split("\n  },\n")[0].split(/\n  \w+: async \(/)[0];
  if (e.kind === "server_action") {
    const [file, fn] = e.path.slice("action:".length).split("#");
    const m = (line + block).match(/\(await (\w+)\(\)\)\.(\w+)\(/);
    assert(m, `binding shape: ${e.id}`);
    assert(loaders[m[1]] && `${loaders[m[1]]}.ts` === file, `${e.id} loads ${file} (got ${loaders[m[1]]})`);
    assert(m[2] === fn, `${e.id} calls ${fn} (got ${m[2]})`);
  } else {
    const routeFile = `@/app${e.path.replace(/^\/api/, "/api")}/route`;
    assert(block.includes(`import("${routeFile}")`) && block.includes(`.${e.method}(`), `${e.id} calls ${e.method} of ${routeFile}`);
  }
}
// The registry is the ONLY bridge to the server actions: no other connector module imports one
// (statically or with import()), and the registry imports nothing but server actions and route handlers.
const isServerModule = (spec) => {
  if (!spec.startsWith("@/app/")) return false;
  const base = resolve(root, "src", spec.slice(2));
  const f = [base + ".ts", base + ".tsx", resolve(base, "index.ts")].find((c) => existsSync(c));
  return !!f && /^\s*["']use server["']/.test(readFileSync(f, "utf8"));
};
for (const f of files(resolve(root, "src/lib/mcp"))) {
  const src = readFileSync(f, "utf8");
  const specs = [...src.matchAll(/(?:from\s+|import\(\s*)["']([^"']+)["']/g)].map((m) => m[1]);
  if (f.endsWith("write-registry.ts")) {
    for (const sp of specs.filter((x) => x.startsWith("@/app/"))) assert(isServerModule(sp) || /\/route$/.test(sp), `write-registry.ts imports only server actions and route handlers: ${sp}`);
    assert(!/^import\s+(?!type\b)[^;]*from\s+["']@\/app\//m.test(src), "write-registry.ts loads the app modules lazily (import()), never statically");
    continue;
  }
  const bad = specs.filter(isServerModule);
  assert(bad.length === 0, `${relative(root, f)} imports no server action (only write-registry.ts does): ${bad.join(", ")}`);
}

// Only the registry runs an action as a member (lib/acting-member.ts runAsMember).
const callers = files(resolve(root, "src")).filter((f) => /\brunAsMember\(/.test(readFileSync(f, "utf8"))).map((f) => relative(root, f).split(sep).join("/"));
assert(callers.sort().join() === ["src/lib/acting-member.ts", "src/lib/mcp/write-registry.ts"].join(), `only write-registry.ts calls runAsMember (${callers.join(", ")})`);

// ── counts and the CSV inventory ──
const c = cat.catalogCounts();
assert(c.total === found.size && c.serverActions + c.routes === c.total, "counts add up");
assert(c.normal + c.high + c.excluded === c.total, "tiers add up");
const esc = (v) => {
  const s = v === undefined || v === null ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.join(" ") : JSON.stringify(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const cols = ["id", "kind", "method", "path", "module", "tier", "effect", "summary", "permission", "body", "target", "read", "open_world", "reason"];
const csv =
  [cols.join(",")]
    .concat(
      WRITE_CATALOG.map((e) =>
        [e.id, e.kind, e.method, e.path, e.module, e.tier, e.effect, e.summary, e.permission, Object.entries(e.body).map(([k, v]) => `${k}:${v}`).join(" "), e.target, e.read, e.openWorld ? "yes" : "", e.reason]
          .map(esc)
          .join(",")
      )
    )
    .join("\n") + "\n";
const csvPath = resolve(root, "docs/mcp-write-catalog.csv");
if (process.argv.includes("--write")) writeFileSync(csvPath, csv);
assert(existsSync(csvPath) && readFileSync(csvPath, "utf8") === csv, "docs/mcp-write-catalog.csv matches the catalog (run: node scripts/smoke-mcp-write-catalog.mjs --write)");

const per = Object.entries(c.perModule)
  .sort()
  .map(([m, v]) => `${m} ${v.normal}/${v.high}/${v.excluded}`)
  .join(", ");
// Owner rule + security reviews: nothing that reaches a customer or anyone
// outside the company, and nothing high risk, is completed from the chat. An
// offered entry that can do so is either an AI reply draft (approved on the chat
// by its agent or a supervisor) or high tier (approved by its proposer on
// /ai-actions); confirm_action sends both there (catalog-actions confirmChange).
const rules = await load("../src/lib/ai-draft-rules.ts");
const inApp = (e) => e.tier === "high" || rules.needsInAppApproval(e.id, {});
const offered = cat.WRITE_CATALOG.filter((e) => e.tier !== "excluded");
for (const id of rules.DRAFTED_ACTIONS) {
  const e = cat.catalogEntry(id);
  assert(e && e.effect === "send" && e.tier === "normal", `an AI reply draft is a normal-tier catalog send (a high one goes to /ai-actions): ${id}`);
}
// 1. Declared: every send and every openWorld entry.
for (const e of offered) {
  if (e.effect === "send") assert(inApp(e), `a send to a contact needs in-app approval: ${e.id}`);
  if (e.openWorld) assert(inApp(e), `an entry that goes outside the company needs in-app approval: ${e.id}`);
}
// 2. Found: a function-level call graph from each offered action's export to the
// network (fetch: WhatsApp / Meta / ERP / mail), the automation runner or drips.
// A new write that reaches one fails here until it is high, a draft, or reviewed below.
// Reviewed: reaches the network, but never a customer and changes nothing at Meta.
const NETWORK_NOT_CUSTOMER = {
  it_support_create_ticket: "posts to the company's own IT Support hub",
  it_support_reply_ticket: "posts to the company's own IT Support hub",
  it_support_confirm_fixed: "posts to the company's own IT Support hub",
};
const { buildReach } = await import("./lib/customer-reach.mjs");
const { sinksOf, writesOf, readsOfFiles, referencingFiles, deletesOf } = buildReach(root);
const fileOf = (e) =>
  e.kind === "server_action"
    ? [resolve(appDir, e.path.slice("action:".length).split("#")[0]), e.path.split("#")[1]]
    : [resolve(appDir, ...e.path.replace(/^\//, "").split("/"), "route.ts"), e.method];
// ── the removal-card ratchet (owner 2026-12-23) ─────────────────────────────
// Whether an action REMOVES ROWS is decided by what its handler does, never by
// whether its id happens to hold the word "delete": in the Houzs ERP review an
// archive and a void rode along uncarded precisely because the rule keyed on
// the word. So every offered entry is walked (drizzle db.delete(table) and raw
// "delete from connect.x", through its helpers), and one that reaches a delete
// must either carry a removal card or be named below with the reason it does
// not. The reasons were each established by reading that handler.
const DELETE_NOISE = ["schema_applied"]; // the ensure* DDL bookkeeping table, not business data
const NO_CARD_OK = {
  // These delete a row in order to PUT SOMETHING BACK or to replace it with the
  // value the card already shows in full; nothing the person owns goes away.
  restore_member_access: "deletes the access_removed row: that IS giving the access back",
  set_member_role: "replaces the person's role override with the new role the card shows",
  toggle_module_access: "replaces one module row for this person with the on / off the card shows",
  reset_module_access: "clears this person's own module choices back to their role's default, which the card reads and shows",
  set_template_owner: "replaces which company owns the template with the owner the card shows",
  save_automation_graph: "trims the oldest saved versions of the flow it is saving; the flow itself is the change the card shows",
  restore_automation_version: "same version trimming; the steps it puts back are read and checked first (checkRead)",
  create_automation: "same version trimming, on a brand-new automation",
  duplicate_automation: "same version trimming, on the copy",
  save_drip: "replaces the drip's steps; keepCount refuses any send with fewer steps than are on file",
  test_run_automation: "a test run on the company's own test contact may take a stage tag off that test contact, as a real run would",
  decide_join_request: "approving deletes the request row and makes it a membership; declining (approve:false) is refused by the entry's own never rule",
  set_contact_tag: "the removal is the point of it and it carries a removal card for on:false",
  toggle_conversation_tag: "the removal is the point of it and it carries a removal card for remove:true",
};
for (const e of offered) {
  const [f, x] = fileOf(e);
  let d = [];
  try {
    d = deletesOf(f, x).filter((t) => !DELETE_NOISE.includes(t));
  } catch {
    continue; // not in the program (checked elsewhere)
  }
  if (!d.length) continue;
  assert(e.removal || NO_CARD_OK[e.id], `${e.id} deletes rows in its handler (${d.join(", ")}): give it a removal card, or say in NO_CARD_OK why it needs none`);
}
// The list stays honest: every reason names an action that really does reach a delete.
for (const [id, why] of Object.entries(NO_CARD_OK)) {
  const e = cat.catalogEntry(id);
  assert(e && e.tier !== "excluded", `NO_CARD_OK names an offered action: ${id}`);
  assert(why.length > 20, `NO_CARD_OK gives a real reason for ${id}`);
  const [f, x] = fileOf(e);
  assert(deletesOf(f, x).filter((t) => !DELETE_NOISE.includes(t)).length > 0, `NO_CARD_OK is current: ${id} still reaches a delete`);
}
// And every removal card sits on an action that really takes something away,
// so a card can never be put on an ordinary edit to make it look careful.
// remove_member_access deletes no row at all — it writes an access_removed row
// and ends every session of that person — which is still a removal to the
// person it happens to, so it is named here rather than left uncarded.
const CARD_WITHOUT_DELETE = {
  remove_member_access: "writes an access_removed row and ends every session: the access goes, the record stays",
  remove_template: "deletes the template AT META over the network, so no connect.* row of ours goes with it",
};
for (const e of offered.filter((y) => y.removal)) {
  const [f, x] = fileOf(e);
  const d = deletesOf(f, x).filter((t) => !DELETE_NOISE.includes(t));
  assert(d.length > 0 || CARD_WITHOUT_DELETE[e.id], `${e.id} carries a removal card, so its handler must really take something away`);
}
for (const id of Object.keys(CARD_WITHOUT_DELETE)) assert(cat.catalogEntry(id)?.removal, `CARD_WITHOUT_DELETE is current: ${id} still has a card`);

const reached = new Map();
for (const e of offered) {
  const [f, x] = fileOf(e);
  const kinds = [...new Set(sinksOf(f, x).map((k) => k.split(":")[0]))];
  if (kinds.length) reached.set(e.id, kinds);
  if (!kinds.length || inApp(e)) continue;
  const onlyNetwork = kinds.every((k) => k === "network");
  assert(onlyNetwork && NETWORK_NOT_CUSTOMER[e.id], `${e.id} reaches ${kinds.join(" + ")} (the outside / customer sends): make it high or excluded, or review it`);
}
for (const id of Object.keys(NETWORK_NOT_CUSTOMER)) assert(reached.has(id) && cat.catalogEntry(id)?.tier === "normal", `the reviewed list is current: ${id}`);
// The walker itself: known paths must be seen, or the check above proves nothing.
for (const [id, kind] of [["send_message", "network"], ["toggle_conversation_tag", "automation"], ["enroll_conversation_in_drip", "drip"], ["submit_template_with_binding", "network"], ["submit_starter_templates", "network"], ["test_run_automation", "automation"], ["review_payment", "network"]]) {
  assert(reached.get(id)?.includes(kind), `the call graph finds ${id} → ${kind} (${reached.get(id)})`);
}
// 2b. Tables (re-reviews of #266, B1 / SF2): a write that changes WHO a
// scheduled campaign, a drip, an automation or an auto-reply reaches, or WHAT it
// says, changes customer sends later without calling a sender.
// The senders: every file that calls sendOutbound* or startRun is found from the
// code, and must be either an automatic sender (its reads count) or a person's
// own send (a catalog write, gated itself). A new caller fails until it is sorted.
const SENDER_FILES = [
  "src/lib/automation/sweeper.ts", "src/lib/automation/dispatch.ts", "src/lib/automation/engine.ts", "src/lib/automation/ask-to-type.ts", "src/lib/drip.ts",
  "src/app/(app)/campaigns/send.ts", "src/app/(app)/campaigns/audience.ts", "src/lib/auto-reply/run.ts", "src/lib/inbox-writes.ts",
  "src/app/api/v1/messages/route.ts", "src/lib/whatsapp/stop-word.ts",
].map((f) => resolve(root, f));
const PERSON_SEND_FILES = [
  "src/app/actions.ts", "src/app/(app)/inbox/conversation-actions.ts", "src/app/(app)/inbox/media-actions.ts", "src/app/(app)/logs/actions.ts",
  "src/app/(app)/campaigns/actions.ts", "src/app/(app)/automations/actions.ts",
].map((f) => resolve(root, f));
const senderCallers = new Set([
  ...referencingFiles(resolve(root, "src/lib/whatsapp/transport.ts"), ["sendOutbound", "sendOutboundMedia", "sendOutboundContacts"]),
  ...referencingFiles(resolve(root, "src/lib/automation/engine.ts"), ["startRun"]),
]);
assert(senderCallers.size >= 8, `the sender callers are found (${senderCallers.size})`);
for (const f of senderCallers) assert(SENDER_FILES.includes(f) || PERSON_SEND_FILES.includes(f), `${relative(root, f)} sends to customers: list it as an automatic sender or a person's own send`);
for (const f of PERSON_SEND_FILES) assert(senderCallers.has(f), `still a sender: ${relative(root, f)}`);
const senderReads = new Set(readsOfFiles(SENDER_FILES));
// What the senders read that decides who gets a message or what it says.
const AUDIENCE_TABLES = ["contact", "contact_tag", "tag", "conversation_tag", "template_binding", "template_media", "campaign", "drip_campaign", "drip_step", "drip_enrollment", "automation", "automation_run", "auto_reply", "form", "payment", "channel", "company", "message"];
// Everything else the senders' code reads, reviewed: none of it picks recipients or words.
const NOT_AUDIENCE = {
  Role: "an enum type, not a table",
  access_removed: "who may sign in",
  access_request: "who asked for access",
  activity_log: "the staff activity feed",
  api_key: "the REST API's own keys (checked, not chosen by the AI)",
  audit_mask: "the audit trail's masking",
  audit_trail: "the audit trail",
  chat_reminder: "a staff member's own \"Remind me\" on a chat (staff notices, never a customer)",
  conversation: "the chat a send goes into (status, assignment, unread); no sender filters on it",
  ai_usage: "what calls to Claude used, in tokens (lib/ai-usage.ts); only written",
  conversation_member: "staff following a chat",
  department: "whether a department a person gives a chat to is the chat's own company's (lib/inbox-writes.ts); no sender reads it",
  driver_event: "the driver app's inbound log",
  member: "who sends; staff, not recipients",
  module_access: "staff module rights",
  note: "staff-only notes",
  notification_pref: "staff notifications",
  role_override: "staff role rights",
  role_permission: "staff role rights",
  schema_applied: "which ensure* DDL this deploy has already run (db/ensure-once.ts); decides only whether IF NOT EXISTS statements run again",
  webhook_event: "the inbound webhook log",
};
assert(AUDIENCE_TABLES.length >= 10, "the audience / content table list is not empty");
for (const t of ["contact", "contact_tag", "tag", "template_binding", "drip_enrollment", "campaign", "automation"]) assert(AUDIENCE_TABLES.includes(t), `the list covers ${t}`);
for (const t of AUDIENCE_TABLES) assert(senderReads.has(t), `the senders' code really reads ${t} (${[...senderReads].join(",")})`);
for (const t of senderReads) assert(AUDIENCE_TABLES.includes(t) || NOT_AUDIENCE[t], `the senders read ${t}: add it to AUDIENCE_TABLES, or review why it cannot change a send`);
// Reviewed: writes one of those tables, but cannot change a send.
const AUDIENCE_SAFE = {
  create_tag: "a new tag on nobody (audiences match tags by name, and a new name has no contacts)",
  add_tag: "a new tag on nobody (audiences match tags by name, and a new name has no contacts)",
  create_automation: "a DRAFT automation, not enabled (dispatch matches enabled ones only)",
  duplicate_automation: "the copy starts as a DRAFT, not enabled",
  create_form: "a new draft form (automations send forms by id)",
  duplicate_form: "a copy as a new draft (automations send forms by id)",
};
// Identifiers the senders match on (names, keys, trigger fields) are high, whatever table holds them.
for (const id of ["rename_automation", "update_tag", "add_contact_field", "set_contact_starred", "save_auto_replies", "save_automation_graph"]) {
  assert(cat.catalogEntry(id)?.tier === "high", `${id} changes a name / key / attribute the senders match on: high`);
}
const writes = new Map();
for (const e of offered) {
  const [f, x] = fileOf(e);
  const w = writesOf(f, x);
  writes.set(e.id, w);
  const hit = w.filter((t) => AUDIENCE_TABLES.includes(t));
  if (!hit.length || inApp(e)) continue;
  assert(AUDIENCE_SAFE[e.id], `${e.id} writes ${hit.join(", ")}, which campaigns / drips / automations read for who or what they send: make it high, or review it`);
}
for (const id of Object.keys(AUDIENCE_SAFE)) assert(cat.catalogEntry(id)?.tier === "normal" && writes.get(id)?.some((t) => AUDIENCE_TABLES.includes(t)), `the reviewed table list is current: ${id}`);
for (const [id, t] of [["set_contact_tag", "contact_tag"], ["add_contact", "contact"], ["save_template_binding", "template_binding"], ["update_tag", "tag"], ["set_contact_blocked", "contact"]]) {
  assert(writes.get(id)?.includes(t), `the walker finds ${id} → ${t} (${writes.get(id)})`);
}
for (const id of ["set_contact_tag", "update_tag", "add_contact", "save_template_binding", "set_contact_blocked", "update_contact_profile", "set_contact_remarks", "update_form"]) {
  assert(cat.catalogEntry(id)?.tier === "high", `${id} changes who or what scheduled sends reach: high`);
}
// Literal (typed) template variables never come through the connector.
assert(!cat.validateChanges(cat.catalogEntry("save_template_binding"), { templateName: "zz", language: "en", bindings: [{ index: 1, source: "literal", value: "AI text" }] }).ok, "a literal binding is refused");
assert(!cat.validateChanges(cat.catalogEntry("send_broadcast"), { contactIds: ["c1"], templateName: "zz", templateLang: "en", templateBody: "x", bindings: [{ index: 1, source: "literal", value: "AI text" }] }).ok, "a literal binding in a broadcast is refused");
assert(!cat.validateChanges(cat.catalogEntry("save_campaign"), { name: "zz", channelId: "ch1", spec: { templateName: "zz", bindings: [{ index: 1, source: "literal", value: "AI" }] } }).ok, "…and in a campaign spec");
assert(cat.validateChanges(cat.catalogEntry("save_template_binding"), { templateName: "zz", language: "en", bindings: [{ index: 1, source: "field", key: "name" }] }).ok, "a contact-field binding is fine");

// 2c. Template text (re-review of #266, S1): every offered entry that carries a
// template's text has it replaced by Meta's approved body (lib/mcp/real-template.ts).
const RT = await load("../src/lib/mcp/real-template.ts");
const TEMPLATE_KEYS = ["templateName", "templateBody", "preview", "spec", "steps"];
const NOT_A_SEND = {
  submit_template: "defines a new template for Meta to review; nothing is sent",
  edit_template: "edits a template for Meta to review; nothing is sent",
  remove_template: "deletes a template",
  save_template_binding: "which contact fields fill the variables; no text",
  set_template_owner: "which company may use it",
};
for (const e of offered) {
  if (!Object.keys(e.body).some((k) => TEMPLATE_KEYS.includes(k))) continue;
  assert(RT.REAL_TEMPLATE_ACTIONS.includes(e.id) || NOT_A_SEND[e.id], `${e.id} carries template text: add it to REAL_TEMPLATE_ACTIONS (or review it)`);
}
for (const id of RT.REAL_TEMPLATE_ACTIONS) assert(cat.catalogEntry(id) && inApp(cat.catalogEntry(id)), `${id}: template sends are approved in the app`);

// 3. Listed: stored state that the automation sweeper, drips or campaigns act on
// later (no call to a sender at the time, so the call graph cannot see it).
const STATE_TRIGGERS = ["set_automation_run_paused", "restore_automation_version", "save_automation_graph", "set_drip_status", "approve_campaign", "prepare_campaign_send"];
for (const id of STATE_TRIGGERS) assert(cat.catalogEntry(id)?.tier === "high", `${id} starts customer sends later: high`);
// …and by default every offered write of the automations / drip / campaign / broadcast
// modules is high, unless it only makes a draft that sends nothing until published.
const DRAFT_ONLY = {
  create_automation: "creates a DRAFT automation, not enabled",
  rename_automation: "name and description only",
  duplicate_automation: "the copy starts as a DRAFT",
};
for (const e of offered) {
  if (!["automations", "drip", "campaigns", "broadcast"].includes(e.module) || e.tier === "high") continue;
  assert(DRAFT_ONLY[e.id], `${e.id} (${e.module}) can start customer sends: make it high, or list why it cannot`);
}
// Review round 2 MED + review of #266: high tier (approved in the app).
for (const id of ["save_automation_graph", "save_auto_replies", "submit_template", "edit_template", "set_contact_marketing_opt_in", "start_conversation", "submit_template_with_binding", "submit_starter_templates", "toggle_conversation_tag", "test_run_automation", "set_automation_run_paused", "restore_automation_version"]) {
  assert(cat.catalogEntry(id)?.tier === "high", `${id} is high tier (in-app approval)`);
}
assert(cat.catalogEntry("mark_conversation_read")?.tier === "excluded", "mark_conversation_read (a WhatsApp read receipt) is not offered");
// The claim is ONE conditional UPDATE (no daily cap since 25 Dec 2026). A timing race is not reliably
// reproducible in a test, so the statement's shape is pinned here; smoke-mcp-db races it for real.
{
  const src = readFileSync(resolve(root, "src/lib/mcp/actions.ts"), "utf8");
  const consume = src.slice(src.indexOf("async consume("), src.indexOf("async outcome("));
  assert(/update connect\.mcp_pending_actions set used_at = now\(\)\s+where [^`]*used_at is null and cancelled_at is null and expires_at > now\(\)\s+returning/.test(consume), "the claim is one UPDATE that requires the row to be unused");
  assert((consume.match(/sql`/g) ?? []).length === 1 && !/mcp_daily_cap/.test(consume), "the claim is a single statement and counts no cap");
}
// A write target is one id: never a dot segment, "/", "%", "?" or "#" (it is filled into the before-read path).
{
  const blocked = cat.WRITE_CATALOG.find((e) => e.id === "set_contact_blocked");
  assert(blocked && cat.readPlan(blocked, { contactId: "x1" })?.path === "/contacts/x1", "readPlan fills a plain id");
  for (const v of [".", "..", "a/b", "a%2e", "a?b", "a#b", "a;b"]) assert(cat.readPlan(blocked, { contactId: v }) === null, `readPlan refuses target ${JSON.stringify(v)}`);
}

const caSrc = readFileSync(resolve(root, "src/lib/mcp/catalog-actions.ts"), "utf8");
assert(/needsInAppApproval\(e\.id, changes\) \|\| e\.tier === "high"/.test(caSrc), "confirm_action routes every in-app-approval entry away from the run");

console.log(`smoke-mcp-write-catalog: ok (${n} assertions) — ${c.total} writes: ${c.serverActions} server actions + ${c.routes} routes; normal ${c.normal}, high ${c.high}, excluded ${c.excluded}; bound ${bound.size}`);
console.log(`  per module (normal/high/excluded): ${per}`);
