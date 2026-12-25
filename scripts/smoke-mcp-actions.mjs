// Pure smoke for the AI Connector's write path (src/lib/mcp/catalog-actions.ts,
// write-actions.ts named tools, actions.ts switches / store contract,
// server.ts toolsFor) and round 4c: the propose → confirm path over the write
// catalog with an in-memory store and fake Connect I/O — a proposal writes
// nothing, a confirmation runs the action ONCE, a switched-off module or tier
// is refused, a stale "before" is refused, another company's record is refused,
// the action's own permission refusal is reported, the high tier needs the
// typed phrase, every confirmed action leaves an audit row, there is no
// daily limit — plus role-aware tools/list, annotations, prompts, links and the cache.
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
// Template sends are queued with Meta's approved body (lib/mcp/real-template.ts); these are the approved ones here.
const RT = await load("../src/lib/mcp/real-template.ts");
const APPROVED = { "zztest_delivery|en": "ZZTEST your delivery is set.", "zztest_hello|en": "Hello {{1}}, this is Houzs.", "zztest_plain|en": "Your delivery is confirmed." };
RT.templateSource.body = async (n, l) => APPROVED[`${n}|${l}`] ?? null;
RT.templateSource.languages = async (n) => Object.keys(APPROVED).filter((k) => k.startsWith(`${n}|`)).map((k) => k.split("|")[1]);
APPROVED["zztest_gb|en_GB"] = "Cheers {{1}}.";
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
    // The same contract as pgActionStore.consume: single use, no cap to count
    // (the daily limit was removed on 25 Dec 2026).
    async consume(id, tokenId, memberId) {
      const r = rows.get(id);
      if (!live(r, tokenId, memberId)) return null;
      r.usedAt = clock;
      return out(r);
    },
    async outcome(id, tokenId, memberId) {
      const r = rows.get(id);
      if (!r || r.tokenId !== tokenId || r.memberId !== memberId) return null;
      if (r.cancelledAt) return { state: "cancelled", kind: r.kind };
      if (!r.usedAt) return { state: "expired", kind: r.kind };
      return r.outcome ? { state: "done", kind: r.kind, status: r.outcome.status, text: r.outcome.note } : { state: "running", kind: r.kind };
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
  const drafts = [];
  const queued = [];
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
    drafts,
    queued,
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
      if (e.id === "set_contact_blocked") contacts[changes.contactId].blocked = changes.blocked;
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
    // lib/ai-drafts.ts queueAction: stored for the proposer's click in the app, nothing run.
    queue: async (e, changes, confirmationId, summary, before, beforeFp) => {
      cx.queued.push({ e, changes, confirmationId, summary, before, beforeFp });
      return { id: `aia_${cx.queued.length}` };
    },
    // lib/ai-drafts.ts createDraft: stored for approval in the app, nothing sent.
    draft: async (e, changes, confirmationId) => {
      if (cx.convos[changes.conversationId]?.status === "CLOSED") return { error: "That conversation is CLOSED." };
      cx.drafts.push({ id: `aid_${cx.drafts.length + 1}`, actionId: e.id, changes, confirmationId });
      return { id: `aid_${cx.drafts.length}`, approver: "ZZTEST Agent A (the chat's agent) or a supervisor" };
    },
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
assert(p.summary.includes("Status: Open → Closed") && p.summary.includes("Nothing has been done yet"), `summary shows before → after (${p.summary})`);
let c = await K.confirmChange(deps, p.confirmationId);
assert(c.ok && c.status === 200 && cx.runs.length === 1 && cx.convos.v1.status === "CLOSED", `confirmed once (${c.text})`);
assert(cx.runs[0].confirmationId === p.confirmationId && cx.runs[0].changes.conversationId === "v1", "the action ran with the proposal's own changes");
let again = await K.confirmChange(deps, p.confirmationId);
assert(/^Already confirmed, so nothing was run again/.test(again.text) && cx.runs.length === 1, `a second confirm gets the first result and runs nothing (${again.text})`);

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
p = await K.proposeChange(deps, "set_contact_blocked", "c1", { blocked: true });
assert(!p.ok && p.text.includes('"High-risk actions"') && store.rows.size === 0, `high switch off → a high action is refused (${p.text})`);
({ deps, cx } = setup(sw({ modules: { contacts: false } })));
p = await K.proposeChange(deps, "set_contact_blocked", "c1", { blocked: true });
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
p = await K.proposeChange(deps, "set_contact_blocked", "c_other", { blocked: true });
assert(!p.ok && p.status === 404, "another company's contact → refused");
p = await K.proposeChange(deps, "review_payment", "p_other", { status: "VERIFIED" });
assert(!p.ok && p.status === 404, "another company's payment → refused");
p = await K.proposeChange(deps, "update_tag", "t_other", { name: "ZZTEST renamed" });
assert(!p.ok && p.status === 404 && p.text.includes("not one you can see"), "a list-read record of another company → refused");

// ── 6. No permission: the role rule up front, and the action's OWN refusal reported as not done ──
({ deps, cx } = setup());
caps = new Set(["reply", "assign"]);
p = await K.proposeChange(deps, "update_tag", "t1", { name: "ZZTEST renamed" });
assert(!p.ok && p.status === 403 && p.text.includes("Manage settings") === false && p.text.includes("Roles & permissions"), `no capability → refused before a proposal (${p.text})`);
caps = new Set(["reply", "assign", "settings", "payments", "manageSys"]);
({ deps, cx } = setup(ALL_ON, [...MODULES], "AGENT"));
p = await K.proposeChange(deps, "set_member_org", "zz@zztest.invalid", { email: "zz@zztest.invalid", department: "Delivery" });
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
{
  // Security review 13: a 5xx answers generic text only; the details go to the server log.
  const t = K.interpretOutcome(e0, { kind: "threw", message: 'relation "connect.secret_table" does not exist at /app/src/x.ts:12' }, null);
  assert(t.status === 500 && !/relation|secret_table|\.ts/.test(t.text), `a thrown error's details are not returned (${t.text})`);
  const r5 = K.interpretOutcome(e0, { kind: "response", status: 502, body: { error: "upstream db host 10.0.0.5 refused" } }, null);
  assert(r5.status === 502 && !r5.text.includes("10.0.0.5"), "a route's 5xx body is not returned");
}
assert(K.interpretOutcome(CAT.catalogEntry("it_support_confirm_fixed"), { kind: "response", status: 403, body: { error: "Not yours" } }, null).text.includes("Not yours"), "a route's refusal keeps its words");

// ── 7. High tier (security review round 2 A): confirm_action never runs it and hands the AI no secret ──
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_contact_blocked", "c1", { blocked: true });
assert(p.ok && p.tier === "high" && p.summary.includes("High risk:") && p.summary.includes("Approve inside Houzs Connect") && !/phrase|second_confirmation/i.test(p.summary), `high proposal: says it is approved in the app, no phrase (${p.summary})`);
c = await K.confirmChange(deps, p.confirmationId);
assert(c.ok && c.status === 202 && c.structured.done === false && c.structured.pendingApproval === true && cx.runs.length === 0 && cx.contacts.c1 && !cx.contacts.c1.blocked, `confirm: waiting for in-app approval, nothing written (${c.text})`);
assert(c.text.includes("Houzs Connect > AI actions") && !c.text.includes("/ai-actions") && c.text.includes("click Approve"), "the AI is told where to approve it");
const handed = JSON.stringify({ text: c.text, structured: c.structured, summary: p.summary });
assert(!/phrase|DELETE CONTACT c1|second_confirmation|token|code/i.test(handed.replace(/action_id|approvalId|approveAt|confirmationId/g, "")), `no code, phrase or secret reaches the AI (${handed})`);
assert(cx.queued.length === 1 && cx.queued[0].e.id === "set_contact_blocked" && cx.queued[0].summary === p.summary && cx.queued[0].before.id === "c1", "queued for the proposer with the full summary and the BEFORE");
assert(cx.audits.at(-1).status === 202 && cx.audits.at(-1).after.status === "PENDING_APPROVAL", "audit: proposed and waiting");
again = await K.confirmChange(deps, p.confirmationId);
assert(again.ok && again.status === 202 && again.structured.repeated && /Already confirmed/.test(again.text) && cx.queued.length === 1, `a confirmation is single use; the repeat gets the first result (${again.text})`);
// The in-app Approve: the same run, as the signed-in person; a stale BEFORE is refused.
const qd = cx.queued[0];
let ra = await K.runApproved(deps, qd.e, qd.changes, "aia_1", qd.beforeFp, qd.before);
assert(ra.ok && cx.runs.length === 1 && cx.contacts.c1.blocked === true && cx.audits.at(-1).after.blocked === true, `approved in the app: runs once (${ra.text})`);
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_contact_remarks", "c1", { remarks: "ZZTEST new remark" });
assert(p.ok, "a normal proposal");
cx.contacts.c1.remarks = "changed by a colleague";
ra = await K.runApproved(deps, CAT.catalogEntry("set_contact_remarks"), { contactId: "c1", remarks: "ZZTEST new remark" }, "aia_2", (await store.peek(p.confirmationId, "t1", "a")).payload.beforeFp, null);
assert(!ra.ok && ra.status === 409 && cx.runs.length === 0, "runApproved: a record changed since the proposal is refused");
// Without the in-app approval store a high-tier confirm is refused, never run.
({ deps, cx } = setup());
p = await K.proposeChange(deps, "review_payment", "p1", { status: "VERIFIED" });
c = await K.confirmChange({ ...deps, queue: undefined }, p.confirmationId);
assert(!c.ok && c.status === 409 && cx.runs.length === 0, "no approval store → refused, nothing run");
// Another person (or token) cannot confirm it.
({ deps, cx } = setup());
p = await K.proposeChange(deps, "review_payment", "p1", { status: "VERIFIED" });
c = await K.confirmChange({ ...deps, tokenId: "t2" }, p.confirmationId);
assert(!c.ok && c.status === 404, "another token cannot confirm");
c = await K.confirmChange({ ...deps, me: { ...deps.me, id: "b" } }, p.confirmationId);
assert(!c.ok && c.status === 404, "another person cannot confirm");
clock += A.ACTION_TTL_MS + 1;
c = await K.confirmChange(deps, p.confirmationId);
assert(!c.ok && c.status === 410 && /nothing was done\. Propose it again/.test(c.text) && cx.queued.length === 0, "a proposal expires after 10 minutes, and says nothing was done");
clock = NOW;

// ── Security review round 2 B: values in full, or the proposal is refused ──
({ deps, cx } = setup());
{
  const long = ("ZZTEST " + "long remark, ".repeat(40)).trimEnd(); // ~ 530 characters: once cut at 200
  p = await K.proposeChange(deps, "set_contact_remarks", "c1", { remarks: long });
  assert(p.ok && p.summary.includes(JSON.stringify(long)) && !p.summary.includes("…"), "a long value is shown in full");
  const lines = "ZZTEST line one\n  line two";
  p = await K.proposeChange(deps, "set_contact_remarks", "c1", { remarks: lines });
  assert(p.ok && p.summary.includes(JSON.stringify(lines)), "line breaks and spaces are shown, not folded");
  p = await K.proposeChange(deps, "set_contact_remarks", "c1", { remarks: "x".repeat(K.MAX_SHOWN_CHARS + 10) });
  assert(!p.ok && p.status === 413 && p.text.includes("too large to show in full"), `too large → refused, not cut (${p.text})`);
  p = await K.proposeChange(deps, "set_contact_remarks", "c1", { remarks: "ZZTEST\u0000\u0001binary" });
  assert(!p.ok && p.status === 413 && p.text.includes("binary"), "binary-looking data → refused");
}

// ── 8. NO daily limit (the owner removed it on 25 Dec 2026: "不要limit") ──
// The code that stated or enforced a cap is gone: nothing exports DAILY_LIMITS
// or dailyLimitRefusal, consume takes no cap, and many confirms in a row all
// run. What holds an action back is the switches, the person's yes, and Approve.
assert(A.DAILY_LIMITS === undefined && A.dailyLimitRefusal === undefined && A.usedToday === undefined, "no daily-limit code is exported any more");
assert(A.ACTION_TTL_MS === 10 * 60 * 1000, "the 10-minute confirmation window is untouched");
{
  // 40 normal confirms in a row — well past the old cap of 30 — every one runs.
  const { deps, cx } = setup();
  for (let i = 0; i < 40; i++) {
    const pp = await K.proposeChange(deps, "set_conversation_status", "v1", { status: i % 2 ? "OPEN" : "PENDING" });
    const cc = await K.confirmChange(deps, pp.confirmationId);
    assert(cc.ok, `normal confirm ${i + 1} of 40 runs (${cc.status} ${cc.text})`);
  }
  assert(cx.runs.length === 40, `all 40 normal actions ran, none refused by a cap (${cx.runs.length})`);
}
{
  // 12 high-risk confirms in a row — past the old cap of 10 — every one is
  // queued for the person's own Approve (202), none refused with 429.
  const { deps, cx } = setup();
  for (let i = 0; i < 12; i++) {
    const pp = await K.proposeChange(deps, "set_contact_blocked", "c1", { blocked: i % 2 === 0 });
    const cc = await K.confirmChange(deps, pp.confirmationId);
    assert(cc.status === 202, `high-risk confirm ${i + 1} of 12 waits for Approve, not a cap (${cc.status} ${cc.text})`);
  }
  assert(cx.runs.length === 0 && cx.queued.length === 12, `all 12 high-risk actions queued for Approve (${cx.queued.length})`);
}

// ── 9. The write fence ──
({ deps, cx } = setup());
p = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED", template: "promo" });
assert(!p.ok && p.status === 400 && p.text.includes("does not take Template"), "an unknown key is refused");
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
assert(p.ok && p.summary.includes("FOR ZZTEST WONG") && p.summary.includes("approves it in Houzs Connect"), `found by name; the summary says who gets it and that it waits for approval (${p.summary})`);
const runsBefore = cx.runs.length;
c = await K.confirmChange(deps, p.confirmationId);
assert(c.ok && c.status === 202 && c.structured.done === false && c.structured.pendingApproval === true, `owner rule: confirm only drafts the reply (${c.text})`);
assert(c.text.startsWith("Drafted. It will be sent only after ZZTEST Agent A (the chat's agent) or a supervisor approves it in Houzs Connect."), "the AI is told plainly who must approve");
assert(cx.runs.length === runsBefore && cx.drafts.at(-1).actionId === "send_message" && cx.drafts.at(-1).changes.body === "ZZTEST found you by name", "nothing is sent; the exact words are stored as a draft");
assert(cx.audits.at(-1).status === 202 && cx.audits.at(-1).after.status === "PENDING_APPROVAL", "the draft is in the connector's audit row");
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
{
  // Review of #266: a tag can start a live TAG_ADDED automation that messages the customer: high, approved in the app.
  const runsBefore = cx.runs.length;
  const ct = await K.confirmChange(deps, p.confirmationId);
  assert(ct.ok && ct.status === 202 && ct.structured.pendingApproval === true && cx.runs.length === runsBefore && cx.queued.at(-1).e.id === "toggle_conversation_tag", `tagging waits for in-app approval (${ct.text})`);
}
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

// ── Owner rule: every send to a customer becomes a draft; an internal note does not ──
{
  const { deps, cx } = setup();
  for (const [action, changes] of [
    ["send_template_message", { conversationId: "v1", templateName: "zztest_delivery", language: "en" }],
    ["send_contact_card", { conversationId: "v1", contactId: "c9" }],
  ]) {
    const pp = await K.proposeChange(deps, action, "v1", changes);
    assert(pp.ok, `${action} proposed (${pp.text})`);
    const cc = await K.confirmChange(deps, pp.confirmationId);
    assert(cc.ok && cc.status === 202 && cx.runs.length === 0 && cx.drafts.at(-1).actionId === action, `${action}: drafted, nothing sent`);
  }
  const note = await K.proposeChange(deps, "send_message", "v1", { body: "ZZTEST internal", kind: "note" });
  const cn = await K.confirmChange(deps, note.confirmationId);
  assert(cn.ok && cx.runs.length === 1 && cx.runs[0].changes.kind === "note", "an internal note is not a send to the customer: it runs at once");
  // No draft store wired: the send is refused, never sent.
  const bare = { ...deps, draft: undefined };
  const pb = await K.proposeChange(bare, "send_message", "v1", { body: "ZZTEST hello", kind: "reply" });
  const cb = await K.confirmChange(bare, pb.confirmationId);
  assert(!cb.ok && cb.status === 409 && cx.runs.length === 1, "without the draft store a reply is refused, not sent");
  // Sends with no single chat (a new conversation, campaigns, broadcasts, drips) are high tier:
  // confirm queues them for the proposer's own Approve in the app, nothing is sent.
  for (const id of ["start_conversation", "send_broadcast", "send_campaign_now", "approve_campaign", "set_drip_status", "send_campaign_test"]) {
    assert(CAT.catalogEntry(id).tier === "high", `${id} is high tier (approved in the app)`);
  }
  const pc = await K.proposeChange(deps, "start_conversation", "c1", { templateName: "zztest_hello", language: "en", params: "ZZTEST Wong", preview: "AI wording: buy now" });
  assert(pc.ok, `start_conversation proposed (${pc.text})`);
  const cs = await K.confirmChange(deps, pc.confirmationId);
  assert(cs.ok && cs.status === 202 && cx.runs.length === 1 && cx.queued.at(-1).e.id === "start_conversation", `start_conversation: queued for approval, nothing sent (${cs.text})`);
  // Re-review S1: queued with the approved body filled, never the AI's text; the card shows it.
  const sq = cx.queued.at(-1);
  assert(sq.changes.preview === "Hello ZZTEST Wong, this is Houzs." && sq.summary.includes("Hello ZZTEST Wong, this is Houzs.") && sq.summary.includes("approved template, not the AI's text"), `the real body is queued and shown (${sq.summary})`);
  assert(!sq.summary.includes("buy now") && !pc.summary.includes("buy now"), `the AI's own preview is never shown next to the real text (${pc.summary})`);
  let bad = await K.proposeChange(deps, "start_conversation", "c1", { templateName: "zztest_hello", language: "en" });
  assert(!bad.ok && bad.status === 409 && !bad.confirmationId && bad.text.includes("takes 1 variable"), `a wrong variable count → refused before anyone is asked (${bad.text})`);
  bad = await K.proposeChange(deps, "start_conversation", "c1", { templateName: "zztest_nope", language: "en" });
  assert(!bad.ok && !bad.confirmationId && bad.text.includes("no approved WhatsApp template"), `an unknown template → refused before anyone is asked (${bad.text})`);
  // At the in-app run: re-read; the fake run sees the approved body. If Meta's text changed since the card, nothing runs.
  const runsAt = cx.runs.length;
  let rq = await K.runQueued(deps, { id: "aia_t", actionId: "start_conversation", changes: { ...sq.changes, preview: "AI tampered" }, preview: sq.summary, beforeFp: sq.beforeFp, before: sq.before });
  assert(!rq.ok && rq.status === 409 && cx.runs.length === runsAt, "a stored text that is not exactly the approved one → nothing runs");
  rq = await K.runQueued(deps, { id: "aia_x", actionId: "start_conversation", changes: sq.changes, preview: sq.summary, beforeFp: sq.beforeFp, before: sq.before });
  assert(rq.ok && cx.runs.length === runsAt + 1 && cx.runs.at(-1).changes.preview === "Hello ZZTEST Wong, this is Houzs.", `the run sends the approved body (${rq.text})`);
  APPROVED["zztest_hello|en"] = "Hello {{1}}, NEW wording.";
  rq = await K.runQueued(deps, { id: "aia_y", actionId: "start_conversation", changes: sq.changes, preview: sq.summary, beforeFp: sq.beforeFp, before: sq.before });
  assert(!rq.ok && rq.status === 409 && rq.text.includes("changed at WhatsApp") && cx.runs.length === runsAt + 1, "the approved text changed since the card → nothing runs");
  APPROVED["zztest_hello|en"] = "Hello {{1}}, this is Houzs.";
  // Broadcasts, campaigns, campaign tests and drips: the AI's templateBody becomes the approved one.
  let w = await RT.withRealTemplates("send_broadcast", { contactIds: ["c1"], templateName: "zztest_plain", templateLang: "en", templateBody: "AI wrote this" });
  assert(w.changes.templateBody === "Your delivery is confirmed." && w.shown.includes("Your delivery is confirmed."), "broadcast: the approved body");
  w = await RT.withRealTemplates("save_campaign", { name: "zz", channelId: "ch1", spec: { templateName: "zztest_hello", templateLang: "en", templateBody: "AI", bindings: [{ index: 1, source: "field", key: "name" }] } });
  assert(w.changes.spec.templateBody === "Hello {{1}}, this is Houzs." && w.shown.includes("{{1}} = field name"), "campaign: the approved body and the variable mapping");
  w = await RT.withRealTemplates("send_campaign_test", { channelId: "ch1", phone: "60100000000", spec: { templateName: "zztest_hello", templateLang: "en", templateBody: "AI", bindings: [{ index: 2, source: "field", key: "name" }] } });
  assert("error" in w && w.error.includes("takes 1 variable"), "a binding to a variable the template does not have → refused");
  w = await RT.withRealTemplates("save_drip", { dripId: "d1", name: "zz", steps: [{ templateName: "zztest_plain", templateLang: "en", templateBody: "AI" }, { templateName: "zztest_nope", templateLang: "en", templateBody: "AI" }] });
  assert("error" in w && w.error.startsWith("Step 2:"), "a drip step with no approved template → refused");
  w = await RT.withRealTemplates("save_campaign", { name: "zz", channelId: "ch1", spec: { templateName: "", templateBody: "AI text kept on a draft" } });
  assert(!("error" in w) && w.shown === null && w.changes.spec.templateBody === "", "an unfinished campaign draft (no template yet) keeps no AI body");
  w = await RT.withRealTemplates("save_campaign", { name: "zz", channelId: "ch1", spec: { templateName: "   ", templateBody: "AI" } });
  assert("error" in w && /blank/.test(w.error), "a whitespace-only template name is refused");
  w = await RT.withRealTemplates("save_drip", { dripId: "d1", name: "zz", steps: [{ templateName: " ", templateBody: "AI" }] });
  assert("error" in w && /Step 1: .*blank/.test(w.error), "…in drips too");
  // No language given: the one language Meta has it approved in, never a guessed "en".
  w = await RT.withRealTemplates("send_broadcast", { contactIds: ["c1"], templateName: "zztest_gb", templateLang: "", templateBody: "AI" });
  assert(w.changes.templateLang === "en_GB" && w.changes.templateBody === "Cheers {{1}}." && w.shown.includes("(en_GB)"), "the approved language is used");
  // Exact comparison: the stored real changes against a fresh read (key order aside).
  assert(RT.sameTemplate({ a: 1, b: { c: "x", d: 2 } }, { b: { d: 2, c: "x" }, a: 1 }) && !RT.sameTemplate({ a: "Hello X." }, { a: "Hello X. " }), "same template: exact values, any key order");
  // Review of #266 item 5: a high-tier send on a chat (drip enrolment) goes to its proposer's /ai-actions, not the chat-draft flow.
  const draftsBefore = cx.drafts.length;
  const pe = await K.proposeChange(deps, "enroll_conversation_in_drip", "v1", { dripId: "d1" });
  assert(pe.ok, `enrolment proposed (${pe.text})`);
  const ce = await K.confirmChange(deps, pe.confirmationId);
  assert(ce.ok && ce.status === 202 && cx.drafts.length === draftsBefore && cx.queued.at(-1).e.id === "enroll_conversation_in_drip" && ce.text.includes("AI actions"), `enrolment: queued for the proposer, never a chat draft (${ce.text})`);
}

// ── Security review 11: a reply is re-checked at confirm - a chat CLOSED since the proposal is refused ──
{
  const { deps, cx } = setup();
  const pp = await K.proposeChange(deps, "send_message", "v1", { body: "ZZTEST see you Monday", kind: "reply" });
  assert(pp.ok, "reply proposed on an open chat");
  cx.convos.v1.status = "CLOSED";
  const cc = await K.confirmChange(deps, pp.confirmationId);
  assert(!cc.ok && cc.status === 409 && /CLOSED/.test(cc.text) && cx.drafts.length === 0 && cx.runs.length === 0, `closed since the proposal → refused (${cc.text})`);
}

// ── The claim is still SINGLE USE after the cap left it: parallel confirms of
// the same confirmationId run the action exactly once (25 Dec 2026) ──
{
  const { deps, cx } = setup();
  const pp = await K.proposeChange(deps, "set_conversation_status", "v1", { status: "CLOSED" });
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => K.confirmChange(deps, pp.confirmationId)));
  const okCount = results.filter((r) => r.ok).length;
  assert(okCount === 1 && cx.runs.length === 1, `five parallel confirms of one id → the action runs once (${okCount} ok, ${cx.runs.length} runs)`);
  assert(results.filter((r) => r.status === 409 && /still running/.test(r.text)).length === 4, `the four losers are told it is still running, not to propose again (${results.map((r) => r.status).join(",")})`);
  const again = await K.confirmChange(deps, pp.confirmationId);
  assert(again.ok && /^Already confirmed/.test(again.text) && cx.runs.length === 1, "afterwards it gives the first result, and still runs once");
}

console.log(`smoke-mcp-actions: ok (${n} assertions)`);
