// Pure smoke for the AI Connector's write path (src/lib/mcp/catalog-actions.ts,
// write-actions.ts named tools, actions.ts switches / limits / store contract,
// server.ts toolsFor) and round 4c: the propose → confirm path over the write
// catalog with an in-memory store and fake Connect I/O — a proposal writes
// nothing, a confirmation runs the action ONCE, a switched-off module or tier
// is refused, a stale "before" is refused, another company's record is refused,
// the action's own permission refusal is reported, the high tier needs the
// typed phrase, every confirmed action leaves an audit row, the daily limits
// hold — plus role-aware tools/list, annotations, prompts, links and the cache.
// No DB, no network. The real server actions run against Postgres in
// smoke-mcp-db.mjs. Synthetic ZZTEST data only.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
// tsx may hand a TypeScript module back as CommonJS (its exports under default).
const load = async (p) => {
  const m = await import(p);
  return m.default && Object.keys(m).length === 1 ? m.default : m;
};

const A = await load("../src/lib/mcp/actions.ts");
const K = await load("../src/lib/mcp/catalog-actions.ts");
const W = await load("../src/lib/mcp/write-actions.ts");
const CAT = await load("../src/lib/mcp/write-catalog.ts");
const C = await load("../src/lib/mcp/round4c.ts");
const srv = await load("../src/lib/mcp/server.ts");
const { MODULES } = await load("../src/lib/module-access.ts");

const NOW = Date.parse("2026-11-27T04:00:00Z"); // Friday 12:00 Malaysia time
const inAnHour = new Date(NOW + 3600_000).toISOString();
let clock = NOW;

// ── an in-memory ActionStore (the same contract as pgActionStore) ──
function fakeStore(sw) {
  const rows = new Map();
  let seq = 0;
  const live = (r, tokenId, memberId) => r && r.tokenId === tokenId && r.memberId === memberId && !r.usedAt && !r.cancelledAt && r.expiresAt > clock;
  const out = (r) => ({ kind: r.kind, payload: r.payload, summary: r.summary });
  const s = {
    rows,
    sw,
    extra: { normal: 0, high: 0 },
    async switches() {
      return { main: sw.main, high: sw.high, modules: { ...sw.modules } };
    },
    async create(a) {
      const id = `mcpx_${String(++seq).padStart(24, "0")}`;
      rows.set(id, { ...a, payload: structuredClone(a.payload), createdAt: clock, expiresAt: clock + A.ACTION_TTL_MS, usedAt: null, cancelledAt: null, outcome: null });
      return id;
    },
    async peek(id, tokenId, memberId) {
      const r = rows.get(id);
      return live(r, tokenId, memberId) ? out(r) : null;
    },
    async arm(id, tokenId, memberId) {
      const r = rows.get(id);
      if (!live(r, tokenId, memberId)) return null;
      r.payload = { ...r.payload, armed: true };
      return out(r);
    },
    async consume(id, tokenId, memberId) {
      const r = rows.get(id);
      if (!live(r, tokenId, memberId)) return null;
      r.usedAt = clock;
      return out(r);
    },
    async finish(id, status, note) {
      const r = rows.get(id);
      if (r) {
        r.payload = null;
        r.outcome = { status, note };
      }
    },
    async cancel(id, tokenId, memberId) {
      const r = rows.get(id);
      if (!r || r.tokenId !== tokenId || r.memberId !== memberId || r.usedAt || r.cancelledAt) return false;
      r.cancelledAt = clock;
      r.payload = null;
      return true;
    },
    async confirmedKindsSince(email, sinceIso) {
      const by = {};
      for (const r of rows.values()) if (r.email === email && r.usedAt && r.usedAt >= Date.parse(sinceIso)) by[r.kind] = (by[r.kind] ?? 0) + 1;
      if (s.extra.normal) by.set_conversation_status = (by.set_conversation_status ?? 0) + s.extra.normal;
      if (s.extra.high) by.delete_contact = (by.delete_contact ?? 0) + s.extra.high;
      return by;
    },
  };
  return s;
}

// ── fake Connect: the records as the person sees them, the actions they run, the trail ──
function fakeConnect() {
  const convos = {
    v1: { id: "v1", status: "OPEN", contactId: "c1", contactBlocked: false, windowExpiresAt: inAnHour, assignedAgentId: null, assignedDepartmentId: "d1", assignedTo: null, ours: null },
    v3: { id: "v3", status: "OPEN", contactId: "c3", contactBlocked: false, windowExpiresAt: new Date(NOW - 60_000).toISOString(), assignedAgentId: null, assignedDepartmentId: "d1", assignedTo: null, ours: null },
  };
  // v2 is another department's chat (the inbox read refuses it); v9 is another company's.
  const contacts = { c1: { id: "c1", name: "ZZTEST Wong", remarks: "VIP" }, c9: { id: "c9", name: "ZZTEST Tan", remarks: "" } };
  const payments = { p1: { id: "p1", status: "PENDING", amount: "100.00", customer: "ZZTEST Wong", orderRef: "ZZTEST-SO-1" } };
  const runs = [];
  const trail = [];
  const audits = [];
  let outcome = null; // force the next action's outcome (e.g. its own refusal)
  const thread = (id) => {
    const c = convos[id];
    const messages = [{ at: new Date(NOW - 600_000).toISOString(), from: "customer", text: "When is my sofa delivered?" }];
    if (c.ours) messages.push({ at: c.ours, from: "agent" });
    return { id, status: c.status, assignedTo: c.assignedTo, department: "Delivery", customer: { id: c.contactId, name: contacts[c.contactId]?.name ?? "ZZTEST Lim" }, messages };
  };
  const cx = {
    convos,
    contacts,
    payments,
    runs,
    trail,
    audits,
    forceOutcome: (o) => (outcome = o),
    read: async (path, q) => {
      let m = /^\/conversations\/(\w+)$/.exec(path);
      if (m) return convos[m[1]] ? { status: 200, body: thread(m[1]), message: "" } : { status: 404, body: null, message: "Conversation not found, or not one this person can see in Service." };
      if (path === "/conversations") {
        const qq = String(q?.q ?? "").toLowerCase();
        const list = qq.includes("wong") ? [{ id: "v1", customer: "ZZTEST Wong" }] : qq.includes("many") ? [{ id: "v1" }, { id: "v3" }] : [];
        return { status: 200, body: { conversations: list }, message: "" };
      }
      m = /^\/contacts\/(\w+)$/.exec(path);
      if (m) return contacts[m[1]] ? { status: 200, body: { ...contacts[m[1]] }, message: "" } : { status: 404, body: null, message: "Contact not found in this company." };
      if (path === "/contacts") return { status: 200, body: { contacts: String(q?.q).includes("Tan") ? [{ id: "c9", name: "ZZTEST Tan" }] : [] }, message: "" };
      m = /^\/payments\/(\w+)$/.exec(path);
      if (m) return payments[m[1]] ? { status: 200, body: { ...payments[m[1]] }, message: "" } : { status: 404, body: null, message: "Payment not found in this company." };
      if (path === "/tags") return { status: 200, body: { tags: [{ id: "t1", name: "ZZTEST VIP" }] }, message: "" };
      return { status: 404, body: null, message: "Unknown path" };
    },
    exec: {
      async conversation(id) {
        const c = convos[id];
        return c ? { id: c.id, status: c.status, contactId: c.contactId, contactBlocked: c.contactBlocked, windowExpiresAt: c.windowExpiresAt, assignedAgentId: c.assignedAgentId, assignedDepartmentId: c.assignedDepartmentId } : null;
      },
      async members() {
        return [
          { id: "a", name: "ZZTEST Agent A", email: "a@zztest.invalid" },
          { id: "b", name: "ZZTEST Agent B", email: "b@zztest.invalid" },
          { id: "b2", name: "ZZTEST Bobby", email: "bobby@zztest.invalid" },
        ];
      },
      async departments() {
        return [
          { id: "d1", name: "Delivery" },
          { id: "d2", name: "Service" },
        ];
      },
      async tags() {
        return [{ id: "t1", name: "ZZTEST VIP" }];
      },
      async contact(id) {
        return contacts[id] ? { ...contacts[id] } : null;
      },
    },
    // The app's own action, run "as the person": what it changes lands in the trail (the trigger).
    async run(e, changes, confirmationId) {
      runs.push({ id: e.id, changes, confirmationId });
      if (outcome) {
        const o = outcome;
        outcome = null;
        return o;
      }
      if (e.id === "set_conversation_status") convos[changes.conversationId].status = changes.status;
      if (e.id === "assign_conversation") convos[changes.conversationId].assignedTo = changes.assignedAgentId || null;
      if (e.id === "set_contact_remarks") contacts[changes.contactId].remarks = changes.remarks;
      if (e.id === "delete_contact") delete contacts[changes.id];
      if (e.id === "review_payment") payments[changes.paymentId].status = changes.status;
      if (e.id === "send_message") convos[changes.conversationId].ours = new Date(clock).toISOString();
      trail.push({ at: clock, via: "ai_connector", table: e.id });
      return { kind: "returned", value: undefined };
    },
  };
  return cx;
}

const ALL_ON = { main: true, high: true, modules: Object.fromEntries(CAT.WRITE_MODULES.map((m) => [m, true])) };
const sw = (patch = {}) => ({ ...ALL_ON, ...patch, modules: { ...ALL_ON.modules, ...(patch.modules ?? {}) } });
let caps = new Set(["reply", "assign", "settings", "payments", "manageSys"]);
let store;
function setup(switches = ALL_ON, modules = [...MODULES], role = "ADMIN") {
  store = fakeStore(structuredClone(switches));
  const cx = fakeConnect();
  const deps = {
    store,
    tokenId: "t1",
    me: { id: "a", email: "a@zztest.invalid", name: "ZZTEST Agent A", role, companyId: "co1" },
    modules,
    read: cx.read,
    can: async (c) => caps.has(c),
    run: cx.run,
    clock: async () => new Date(clock).toISOString(),
    writesSince: async (since) => cx.trail.filter((t) => t.at >= Date.parse(since)).length,
    audit: async (a) => void cx.audits.push(a),
    now: () => clock,
  };
  const wdeps = { me: deps.me, modules, read: cx.read, exec: cx.exec, now: () => clock };
  const viaTool = async (tool, args) => {
    const p = await W.planWrapper(wdeps, tool, args);
    return p.ok ? K.proposeChange(deps, p.actionId, undefined, p.changes, p.labels, p.warnings) : { ok: false, text: p.error, status: p.status };
  };
  return { deps, cx, viaTool };
}

// ── 1. A proposal writes nothing; confirm runs the action ONCE; a second confirm is refused ──
let { deps, cx, viaTool } = setup();
let p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
assert(p.ok && /^mcpx_/.test(p.confirmationId), `proposed (${p.text})`);
assert(cx.runs.length === 0 && cx.trail.length === 0 && cx.audits.length === 0 && cx.convos.v1.status === "OPEN", "propose writes no business data");
assert(p.summary.includes('status: "OPEN" → "CLOSED"') && p.summary.includes("Nothing has been done yet"), `summary shows before → after (${p.summary})`);
let c = await K.confirmChange(deps, p.confirmationId);
assert(c.ok && c.status === 200 && cx.runs.length === 1 && cx.convos.v1.status === "CLOSED", `confirmed once (${c.text})`);
assert(cx.runs[0].confirmationId === p.confirmationId && cx.runs[0].changes.conversationId === "v1", "the action ran with the proposal's own changes");
let again = await K.confirmChange(deps, p.confirmationId);
assert(!again.ok && again.status === 404 && cx.runs.length === 1, "a second confirm is refused and runs nothing");

// ── 2. Audit: one row per confirmed action, with before / after, confirmationId and action_id ──
assert(cx.audits.length === 1, "one audit row");
const au = cx.audits[0];
assert(au.confirmationId === p.confirmationId && au.entry.id === "set_conversation_status" && au.before.status === "OPEN" && au.after.status === "CLOSED", `audit before / after (${JSON.stringify(au)})`);
assert(c.structured.before.status === "OPEN" && c.structured.after.status === "CLOSED", "confirm returns before and after");

// ── 3. Switches: all off by default; main off; module off; high off — refused, naming the switch, nothing written ──
({ deps, cx } = setup(sw({ main: false })));
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
assert(!p.ok && p.status === 403 && p.text === A.ACTIONS_OFF_MESSAGE && store.rows.size === 0, "main switch off → refused");
({ deps, cx } = setup(sw({ modules: { inbox: false } })));
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
assert(!p.ok && p.status === 403 && p.text.includes('"AI actions: Service (inbox)"') && p.text.includes("Settings → AI Connector"), `module switch off → refused, naming it (${p.text})`);
({ deps, cx } = setup(sw({ high: false })));
p = await K.proposeChange(deps, "delete_contact", "c1", {});
assert(!p.ok && p.text.includes('"High-risk actions"') && store.rows.size === 0, `high switch off → a high action is refused (${p.text})`);
({ deps, cx } = setup(sw({ modules: { contacts: false } })));
p = await K.proposeChange(deps, "delete_contact", "c1", {});
assert(!p.ok && p.text.includes("Contacts") && !p.text.includes("High-risk"), "high needs its module switch too");
// Switched off between propose and confirm: refused, and the confirmation is not used up.
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
store.sw.modules.inbox = false;
c = await K.confirmChange(deps, p.confirmationId);
assert(!c.ok && c.status === 403 && cx.runs.length === 0, "switched off before confirm → refused");
store.sw.modules.inbox = true;
c = await K.confirmChange(deps, p.confirmationId);
assert(c.ok && cx.runs.length === 1, "…and the same confirmation works once switched back on");
assert(A.switchRefusal({ main: false, high: false, modules: {} }, CAT.catalogEntry("send_message")) === A.ACTIONS_OFF_MESSAGE, "a missing switch row is OFF");
assert(A.SWITCH_KEYS.includes("mcp.write.inbox") && A.SWITCH_KEYS.includes("mcp.write.high") && A.SWITCH_KEYS.includes("actions"), "switch keys: main, per module, high");

// ── 4. Stale "before": changed after the proposal → refused, nothing run ──
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
cx.convos.v1.assignedTo = "ZZTEST Agent B"; // a colleague took the chat meanwhile
c = await K.confirmChange(deps, p.confirmationId);
assert(!c.ok && c.status === 409 && c.text.includes("changed since the proposal") && cx.runs.length === 0, `stale before refused (${c.text})`);
assert(cx.convos.v1.status === "OPEN", "nothing changed");
// A colleague's reply after a proposed reply makes it stale too (nobody answers twice).
({ deps, cx, viaTool } = setup());
p = await viaTool("propose_chat_reply", { conversationId: "v1", text: "ZZTEST your sofa arrives Friday." });
assert(p.ok, `reply proposed (${p.text})`);
cx.convos.v1.ours = new Date(NOW + 1000).toISOString();
c = await K.confirmChange(deps, p.confirmationId);
assert(!c.ok && c.status === 409 && cx.runs.length === 0, "a colleague replied first → the reply is not sent");

// ── 5. Another company's (or an invisible) record: Connect's own read refuses it ──
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v9", { status: "CLOSED" });
assert(!p.ok && p.status === 404 && store.rows.size === 0, "another company's conversation → refused at propose");
p = await K.proposeChange(deps, "delete_contact", "c_other", {});
assert(!p.ok && p.status === 404, "another company's contact → refused");
p = await K.proposeChange(deps, "review_payment", "p_other", { status: "VERIFIED" });
assert(!p.ok && p.status === 404, "another company's payment → refused");
p = await K.proposeChange(deps, "delete_tag", "t_other", {});
assert(!p.ok && p.status === 404 && p.text.includes("not one you can see"), "a list-read record of another company → refused");

// ── 6. No permission: the role rule up front, and the action's OWN refusal reported as not done ──
({ deps, cx } = setup());
caps = new Set(["reply", "assign"]);
p = await K.proposeChange(deps, "delete_contact", "c1", {});
assert(!p.ok && p.status === 403 && p.text.includes("Manage settings") === false && p.text.includes("settings"), `no capability → refused before a proposal (${p.text})`);
caps = new Set(["reply", "assign", "settings", "payments", "manageSys"]);
({ deps, cx } = setup(ALL_ON, [...MODULES], "AGENT"));
p = await K.proposeChange(deps, "sync_org_from_erp", undefined, {});
assert(!p.ok && p.status === 403 && p.text.includes("Not available to your role"), "a role rule (admin / super) is refused up front");
({ deps, cx } = setup(ALL_ON, ["contacts"]));
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
assert(!p.ok && p.status === 403 && p.text.includes("inbox"), "a module the person lacks → refused");
// The action itself refuses (returns nothing, writes nothing): reported as not done, audited as refused.
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
cx.forceOutcome({ kind: "returned", value: undefined });
c = await K.confirmChange(deps, p.confirmationId);
assert(!c.ok && c.status === 409 && c.text.includes("refused") && cx.audits.length === 1 && cx.audits[0].after === null, `the action's own refusal → not done (${c.text})`);
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
cx.forceOutcome({ kind: "returned", value: { ok: false, error: "Not allowed." } });
c = await K.confirmChange(deps, p.confirmationId);
assert(!c.ok && c.text.includes("Not allowed."), "an {ok:false, error} answer → not done, with the action's own words");
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
cx.forceOutcome({ kind: "redirect", to: "/login" });
c = await K.confirmChange(deps, p.confirmationId);
assert(!c.ok && c.status === 403, "a redirect to sign-in → refused");
const e0 = CAT.catalogEntry("create_form");
assert(K.interpretOutcome(e0, { kind: "redirect", to: "/settings/forms?f=x1" }, null).ok, "a success redirect is done");
assert(!K.interpretOutcome(e0, { kind: "threw", message: "boom" }, null).ok, "a thrown error is not done");
assert(K.interpretOutcome(CAT.catalogEntry("it_support_confirm_fixed"), { kind: "response", status: 403, body: { error: "Not yours" } }, null).text.includes("Not yours"), "a route's refusal keeps its words");

// ── 7. High tier: the first confirm writes nothing and answers the phrase; a wrong phrase is refused; the right one runs ──
({ deps, cx } = setup());
p = await K.proposeChange(deps, "delete_contact", "c1", {});
assert(p.ok && p.tier === "high" && p.summary.includes("HIGH-RISK") && p.summary.includes('"DELETE CONTACT c1"'), `high proposal (${p.summary})`);
c = await K.confirmChange(deps, p.confirmationId, "DELETE CONTACT c1");
assert(!c.ok && c.status === 409 && cx.runs.length === 0, "the phrase before the first confirm is refused");
c = await K.confirmChange(deps, p.confirmationId);
assert(c.ok && c.status === 202 && c.structured.phrase === "DELETE CONTACT c1" && cx.runs.length === 0 && cx.contacts.c1, "first confirm: armed, nothing written");
c = await K.confirmChange(deps, p.confirmationId, "DELETE CONTACT c2");
assert(!c.ok && c.status === 400 && cx.runs.length === 0 && cx.contacts.c1, "a wrong phrase is refused, nothing written");
c = await K.confirmChange(deps, p.confirmationId, "delete contact c1");
assert(c.ok && c.status === 200 && cx.runs.length === 1 && !cx.contacts.c1, `the right phrase runs it (${c.text})`);
assert(cx.audits[0].after.deleted === true && cx.audits[0].before.id === "c1", "a delete is audited with its before");
again = await K.confirmChange(deps, p.confirmationId, "DELETE CONTACT c1");
assert(!again.ok && again.status === 404 && cx.runs.length === 1, "and only once");
// Another person (or token) cannot arm or confirm it.
({ deps, cx } = setup());
p = await K.proposeChange(deps, "review_payment", "p1", { status: "VERIFIED" });
c = await K.confirmChange({ ...deps, tokenId: "t2" }, p.confirmationId);
assert(!c.ok && c.status === 404, "another token cannot confirm");
c = await K.confirmChange({ ...deps, me: { ...deps.me, id: "b" } }, p.confirmationId);
assert(!c.ok && c.status === 404, "another person cannot confirm");
c = await K.confirmChange(deps, p.confirmationId, "");
assert(c.status === 202, "armed");
clock += A.ACTION_TTL_MS + 1;
c = await K.confirmChange(deps, p.confirmationId, "REVIEW PAYMENT p1");
assert(!c.ok && c.status === 404 && cx.runs.length === 0, "both confirms must fall inside the 10 minutes");
clock = NOW;
// A normal action takes no second confirmation.
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
c = await K.confirmChange(deps, p.confirmationId, "SET CONVERSATION STATUS v1");
assert(!c.ok && c.status === 400 && cx.runs.length === 0, "a normal action refuses a second_confirmation");

// ── 8. Daily limits: ONE rule, by tier, per person over 24 hours ──
assert(A.DAILY_LIMITS.normal === 30 && A.DAILY_LIMITS.high === 10, "limits: 30 normal, 10 high");
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
store.extra.normal = 30;
c = await K.confirmChange(deps, p.confirmationId);
assert(!c.ok && c.status === 429 && c.text.includes("limit of 30") && cx.runs.length === 0, "normal daily limit → refused");
store.extra.normal = 29;
c = await K.confirmChange(deps, p.confirmationId);
assert(c.ok, "under the limit the same confirmation works (a refusal by limit does not use it up)");
({ deps, cx } = setup());
p = await K.proposeChange(deps, "delete_contact", "c1", {});
store.extra.high = 10;
c = await K.confirmChange(deps, p.confirmationId);
assert(!c.ok && c.status === 429 && c.text.includes("10 high-risk"), "high daily limit → refused");
store.extra.high = 0;
store.extra.normal = 30;
c = await K.confirmChange(deps, p.confirmationId);
assert(c.status === 202, "the high tier counts only high actions");

// ── 9. The write fence ──
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED", template: "promo" });
assert(!p.ok && p.status === 400 && p.text.includes("does not take template"), "an unknown key is refused");
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "DELETED" });
assert(!p.ok && p.status === 400, "an enum is enforced");
p = await K.proposeChange(deps, "set_conversation_status", "../x", { status: "CLOSED" });
assert(!p.ok && p.status === 400, "ids are safe");
p = await K.proposeChange(deps, "new_api_key", undefined, {});
assert(!p.ok && p.status === 403 && p.text.includes("never available"), "an excluded action is refused");
p = await K.proposeChange(deps, "no_such_action", undefined, {});
assert(!p.ok && p.status === 404, "an unknown action is refused");
c = await K.confirmChange(deps, "not-an-id");
assert(!c.ok && c.status === 400, "a malformed confirmationId");

// ── 10. The named tools: thin layers over propose_change ──
({ deps, cx, viaTool } = setup());
p = await viaTool("propose_chat_reply", { conversationId: "v3", text: "hi" });
assert(!p.ok && p.status === 409 && p.text.includes("24-hour"), "reply outside the window → refused before a proposal");
p = await viaTool("propose_chat_reply", { conversationId: "v1", text: "x".repeat(4097) });
assert(!p.ok && p.status === 400, "reply too long");
p = await viaTool("propose_chat_reply", { query: "wong", text: "ZZTEST found you by name" });
assert(p.ok && p.summary.includes("SENT TO ZZTEST WONG"), `found by name; the summary says it goes to the customer (${p.summary})`);
c = await K.confirmChange(deps, p.confirmationId);
assert(c.ok && cx.runs.at(-1).id === "send_message" && cx.runs.at(-1).changes.kind === "reply", "the reply runs the inbox's own sendMessage");
p = await viaTool("propose_chat_reply", { query: "many", text: "?" });
assert(!p.ok && p.text.includes("matches 2"), "an ambiguous query is refused");
p = await viaTool("propose_conversation_assign", { conversationId: "v1", assign_to: "bobby" });
assert(p.ok && p.summary.includes("ZZTEST Bobby"), `assign by name (${p.summary})`);
p = await viaTool("propose_conversation_assign", { conversationId: "v1", assign_to: "nobody" });
assert(p.ok && store.rows.get(p.confirmationId).payload.changes.assignedAgentId === "", "assign nobody → an empty value (unassign)");
p = await viaTool("propose_conversation_assign", { conversationId: "v1", status: "resolved" });
assert(p.ok && store.rows.get(p.confirmationId).kind === "set_conversation_status", "status → set_conversation_status");
p = await viaTool("propose_close_conversation", { conversationId: "v1" });
assert(p.ok && store.rows.get(p.confirmationId).payload.changes.status === "CLOSED", "close");
p = await viaTool("propose_reopen_conversation", { conversationId: "v1" });
assert(p.ok && store.rows.get(p.confirmationId).payload.changes.status === "OPEN", "reopen");
p = await viaTool("propose_tag_conversation", { conversationId: "v1", tag: "zztest vip" });
assert(p.ok && store.rows.get(p.confirmationId).payload.changes.tagId === "t1", "tag by name");
p = await viaTool("propose_contact_note", { contact: "Tan", note: "ZZTEST prefers mornings" });
assert(p.ok && /\[2026-11-27 ZZTEST Agent A, via AI Connector\] ZZTEST prefers mornings$/.test(store.rows.get(p.confirmationId).payload.changes.remarks), "a Remarks line, dated");
p = await viaTool("propose_contact_note", { conversationId: "v1", as: "internal_note", note: "ZZTEST staff note" });
assert(p.ok && store.rows.get(p.confirmationId).payload.changes.kind === "note", "an internal note is sendMessage kind=note");
{
  // Live test 12: a reference on two payments → every one listed (date, amount, contact, status), nothing proposed.
  const before = store.rows.size;
  const r0 = cx.read;
  cx.read = async (path, q) =>
    path === "/payments"
      ? { status: 200, body: { payments: [
          { id: "p7", customer: "ZZTEST Wong", amount: "100.00", currency: "MYR", status: "PENDING", referenceNo: "HMC5W8RENK", createdAt: "2026-12-01T03:00:00Z" },
          { id: "p8", customer: "ZZTEST Tan", amount: "250.00", currency: "MYR", status: "VERIFIED", referenceNo: "HMC5W8RENK", createdAt: "2026-12-05T03:00:00Z" },
        ] }, message: "" }
      : r0(path, q);
  const amb = await W.planWrapper({ me: deps.me, modules: [...MODULES], read: cx.read, exec: cx.exec, now: () => clock }, "propose_confirm_payment", { payment: "HMC5W8RENK" });
  assert(!amb.ok && amb.status === 409 && amb.error.includes("none was picked") && amb.error.includes('"p7"') && amb.error.includes('"p8"') && amb.error.includes("MYR 250.00") && amb.error.includes("VERIFIED") && amb.error.includes("2026-12-01"), `a reference on two payments is never picked (${amb.error})`);
  assert(store.rows.size === before, "nothing proposed");
  cx.read = r0;
}
p = await viaTool("propose_confirm_payment", { payment: "p1" });
assert(p.ok && p.tier === "high" && store.rows.get(p.confirmationId).payload.changes.status === "VERIFIED", "confirm payment = review_payment VERIFIED (high)");
p = await viaTool("propose_chat_reply", { conversationId: "v2", text: "hi" });
assert(!p.ok && p.status === 404, "a chat the person cannot see → Connect's own refusal");
({ deps, cx, viaTool } = setup(ALL_ON, ["contacts"]));
p = await viaTool("propose_chat_reply", { conversationId: "v1", text: "hi" });
assert(!p.ok && p.status === 403 && p.text.includes("Not available to your role"), "no inbox → refused");
assert(Object.values(W.WRAPPER_ACTION).every((id) => CAT.catalogEntry(id) && CAT.catalogEntry(id).tier !== "excluded"), "every named tool proposes an offered catalog action");
assert(Object.keys(W.WRAPPER_ACTION).sort().join() === Object.keys(W.WRAPPERS).sort().join(), "every named tool has its action");

// ── 11. Pure helpers ──
assert(W.windowOpen(inAnHour, NOW) && !W.windowOpen(null, NOW) && !W.windowOpen(new Date(NOW - 1).toISOString(), NOW), "windowOpen");
assert(W.appendRemarks("x".repeat(1990), "y".repeat(20)) === null && W.appendRemarks("", "a") === "a", "appendRemarks cap");
assert(CAT.highPhrase(CAT.catalogEntry("delete_contact"), { id: "c1" }) === "DELETE CONTACT c1", "highPhrase");
assert(CAT.fingerprint({ a: 1, b: [2] }) === CAT.fingerprint({ b: [2], a: 1 }), "fingerprint ignores key order");

// ── 12. Round 4c P1: role-aware tools/list, and the write tools' switches and annotations ──
const allMods = [...MODULES];
const names = (mods, role, sw) => srv.toolsFor(mods, role, sw).map((t) => t.name);
const WRITE = ["list_write_actions", "propose_change", "propose_chat_reply", "propose_conversation_assign", "propose_contact_note", "confirm_action", "cancel_action"];
assert(WRITE.every((t) => !names(allMods, "SUPER_ADMIN", null).includes(t)), "actions off → no write tool listed");
assert(WRITE.every((t) => !names(allMods, "SUPER_ADMIN", sw({ main: false })).includes(t)), "main switch off → none listed");
let ls = names(allMods, "AGENT", sw({ modules: { inbox: false } }));
assert(!ls.includes("propose_chat_reply") && !ls.includes("propose_close_conversation") && ls.includes("propose_update_contact") && ls.includes("confirm_action"), "a switched-off module's named tools are hidden, the others stay");
ls = names(allMods, "AGENT", sw({ high: false }));
assert(!ls.includes("propose_confirm_payment") && ls.includes("propose_chat_reply"), "high off → the high named tools are hidden");
ls = names(["contacts"], "AGENT", ALL_ON);
assert(!ls.includes("propose_chat_reply") && ls.includes("propose_update_contact") && ls.includes("propose_contact_note"), "write tools follow modules");
ls = names([], "AGENT", ALL_ON);
assert(!ls.includes("propose_chat_reply") && !ls.includes("search") && !ls.includes("daily_brief") && !ls.includes("export_excel"), "no modules → no inbox write / composite tools");
const listed = srv.toolsFor(allMods, "ADMIN", ALL_ON);
assert(listed.every((t) => !["module", "anyModule", "supervisorOnly", "wrapper", "actionTool"].some((k) => k in t)), "no internal keys sent");
const ann = (name) => listed.find((t) => t.name === name).annotations;
assert(listed.every((t) => typeof t.annotations?.readOnlyHint === "boolean" && typeof t.annotations?.destructiveHint === "boolean"), "readOnlyHint and destructiveHint on every tool");
assert(ann("inbox_overview").readOnlyHint === true && ann("list_write_actions").readOnlyHint === true, "reads are read-only");
assert(ann("propose_chat_reply").readOnlyHint === false && ann("propose_chat_reply").destructiveHint === false && ann("propose_chat_reply").openWorldHint === true, "the reply: a write, not destructive, open world");
assert(ann("propose_close_conversation").openWorldHint === false && ann("propose_change").destructiveHint === false, "propose_* are not destructive");
assert(ann("propose_confirm_payment").destructiveHint === true && ann("confirm_action").destructiveHint === true, "high-tier tools and confirm_action are destructive");
assert(listed.find((t) => t.name === "propose_chat_reply").title.includes("SENDS TO THE CUSTOMER"), "the reply tool says it reaches the customer");
// A hidden tool called directly still says "no access" (toolAllowed is the gate callTool uses).
const ds = srv.TOOLS.find((t) => t.name === "daily_brief");
assert(!srv.toolAllowed(ds, [], "AGENT", null) && srv.toolAllowed(ds, ["payments"], "AGENT", null), "toolAllowed: composite tools");
assert(!srv.toolAllowed(srv.TOOLS.find((t) => t.name === "chat_review"), allMods, "AGENT", null), "toolAllowed: chat content stays supervisor-only");

// ── P3: structured output on the quick answers ──
assert(listed.filter((t) => t.outputSchema).map((t) => t.name).sort().join() === [...C.STRUCTURED_TOOLS].filter((t) => listed.some((x) => x.name === t)).sort().join(), "quick answers carry outputSchema");
assert(!listed.find((t) => t.name === "connect_get").outputSchema, "general tools do not");
assert(C.parseAnswer('Credential fields removed: x.\n{"a":1}').a === 1 && C.parseAnswer("[1]") === null && C.parseAnswer("cut {") === null, "parseAnswer");

// ── P5: links on every row ──
const O = "https://chat.example";
const lk = C.withLinks("inbox_overview", { longestWaiting: [{ id: "v1", customer: "W" }], nested: { rows: [{ conversationId: "v2" }, { contactId: "c1" }, { url: "keep" }] } }, O);
assert(lk.link === `${O}/inbox` && lk.longestWaiting[0].url === `${O}/inbox/open/v1`, `top-level page link + bare-id rows (${JSON.stringify(lk)})`);
assert(lk.nested.rows[0].url === `${O}/inbox/open/v2` && lk.nested.rows[1].url === `${O}/contacts?id=c1` && lk.nested.rows[2].url === "keep", "conversation / contact rows linked; an existing url kept");
assert(C.withLinks("campaign_summary", { latest: [{ id: "k1", name: "Promo" }] }, O).latest[0].url === `${O}/campaigns/k1`, "campaign rows linked");
assert(C.withLinks("agent_workload", { byAgent: [{ id: "m1" }] }, O).byAgent[0].url === undefined, "a member id is not mistaken for a record");

// ── P2: prompts per role ──
assert(C.ROLE_PROMPTS.map((p) => p.name).join() === "supervisor_morning,my_queue,weekly_quality_review", "role prompts");
assert(C.PROMPT_TOOL.supervisor_morning === "chat_review" && C.PROMPT_TOOL.my_queue === "waiting_now", "a prompt follows its tool's visibility");
assert(C.rolePromptText("supervisor_morning", NOW).includes("from=2026-11-26, to=2026-11-26") && C.rolePromptText("supervisor_morning", NOW).includes("waiting_now"), "supervisor morning = waiting_now + yesterday's chat_review");
assert(C.rolePromptText("weekly_quality_review", NOW).includes("period=week") && C.rolePromptText("my_queue", NOW).includes("never send"), "weekly review + my queue");
assert(C.rolePromptText("nope") === null, "unknown prompt");

// ── P4: the per-person cache ──
const cache = new C.AnswerCache(60_000, 3);
const k1 = C.AnswerCache.key({ memberId: "a", role: "AGENT", modules: ["inbox"], tool: "inbox_overview", args: { b: 1, a: 2 } });
assert(k1 === C.AnswerCache.key({ memberId: "a", role: "AGENT", modules: ["inbox"], tool: "inbox_overview", args: { a: 2, b: 1 } }), "argument order does not matter");
assert(k1 !== C.AnswerCache.key({ memberId: "b", role: "AGENT", modules: ["inbox"], tool: "inbox_overview", args: { a: 2, b: 1 } }), "per person");
assert(k1 !== C.AnswerCache.key({ memberId: "a", role: "MANAGER", modules: ["inbox"], tool: "inbox_overview", args: { a: 2, b: 1 } }), "a role change misses the cache");
assert(k1 !== C.AnswerCache.key({ memberId: "a", role: "AGENT", modules: ["inbox", "dashboard"], tool: "inbox_overview", args: { a: 2, b: 1 } }), "a module change misses the cache");
cache.set(k1, "a", "v", 1000);
assert(cache.get(k1, 1000 + 59_000) === "v" && cache.get(k1, 1000 + 60_001) === undefined, "60 s TTL");
cache.set("x1", "a", 1, 0);
cache.set("x2", "b", 2, 0);
cache.clearMember("a");
assert(cache.get("x1", 0) === undefined && cache.get("x2", 0) === 2, "clearMember drops only that person");
for (let i = 0; i < 10; i++) cache.set(`y${i}`, "c", i, 0);
assert(cache.size <= 3, "bounded size");
assert(!C.CACHED_TOOLS.has("waiting_now") && !C.CACHED_TOOLS.has("daily_brief") && C.CACHED_TOOLS.has("chat_review"), "only heavy summaries are cached (waiting_now / daily_brief stay live)");

console.log(`smoke-mcp-actions: ok (${n} assertions)`);
