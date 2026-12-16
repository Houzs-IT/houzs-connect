// Owner rule: the AI connector never deletes anything. Delete, remove, trash,
// discard and archive-that-hides are all excluded, no switch or tier turns them
// back on, and the write fence (validateChanges), the switches, propose,
// confirm and the in-app approval refuse them again at run time: by method
// DELETE, by a delete word in the path, by delete / hide flags in the body and
// by an entry's own `never` values (taking a tag off, declining a join request).
// This fails CI if any such action becomes writable. No DB, no network.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const load = async (p) => {
  const m = await import(p);
  return m.default && Object.keys(m).length === 1 ? m.default : m;
};
const CAT = await load("../src/lib/mcp/write-catalog.ts");
const A = await load("../src/lib/mcp/actions.ts");
const K = await load("../src/lib/mcp/catalog-actions.ts");
const REG = await load("../src/lib/mcp/write-registry.ts");

const DELETE_WORDS = /delete|remove|trash|discard|(?<!un)archive|(?<!un)hide|hidden|purge|destroy|erase|wipe|dispos(?:e|al)/i;
const ALL_ON = { main: true, high: true, modules: Object.fromEntries(CAT.WRITE_MODULES.map((m) => [m, true])) };
const CLOSED = [
  // The audit's list.
  "remove_chat_member", "delete_contact", "delete_tag_everywhere", "delete_automation", "delete_campaign", "delete_drip", "delete_form",
  "delete_channel", "remove_channel_member", "remove_member_access", "remove_member_photo", "delete_quick_reply", "delete_contact_field",
  "delete_tag", "remove_template", "remove_my_photo",
  // Found in the code: merging deletes the second contact; withdrawing a join request and leaving a channel delete the member row.
  "merge_contacts", "cancel_join_request", "leave_channel",
];

// ── 1. Nothing writable deletes ──
const writable = CAT.WRITE_CATALOG.filter((e) => e.tier !== "excluded");
const deleting = writable.filter((e) => e.method === "DELETE" || e.effect === "delete" || DELETE_WORDS.test(e.id) || DELETE_WORDS.test(e.path));
assert(deleting.length === 0, `no writable entry deletes, removes, trashes, discards, archives or hides: ${deleting.map((e) => e.id).join(", ")} (move them to excluded with the never-delete reason)`);
for (const e of writable) {
  assert(!CAT.isDeleteEntry(e), `${e.id} is not a delete`);
  for (const key of Object.keys(e.body)) assert(!CAT.DELETE_FLAG_KEY.test(key), `${e.id} takes no delete / hide flag (${key})`);
}

// ── 2. The closed entries are excluded with the owner's reason, and have no binding ──
for (const id of CLOSED) {
  const e = CAT.catalogEntry(id);
  assert(e && e.tier === "excluded" && e.reason === CAT.NEVER_DELETE_REASON, `${id} is excluded: ${CAT.NEVER_DELETE_REASON}`);
  assert(!(id in REG.BINDINGS), `${id} has no binding in write-registry.ts`);
}
for (const e of CAT.WRITE_CATALOG.filter((x) => x.method === "DELETE")) assert(e.tier === "excluded", `a DELETE route is excluded: ${e.id}`);

// ── 3. No switch and no tier re-enables one ──
for (const e of CAT.WRITE_CATALOG.filter(CAT.isDeleteEntry)) {
  for (const tier of ["normal", "high", "excluded"]) {
    const forced = { ...e, tier, reason: undefined };
    assert(/never available through the AI Connector/.test(A.switchRefusal(ALL_ON, forced) ?? ""), `${e.id} as ${tier}: refused with every switch on`);
    assert(!CAT.validateChanges(forced, {}).ok, `${e.id} as ${tier}: refused by the write fence`);
  }
}

// ── 4. The run-time refusal: method, path words, body flags, never values ──
assert(/method DELETE/.test(CAT.neverDeleteRefusal("DELETE", "/api/x") ?? ""), "method DELETE");
for (const path of ["action:(app)/x/actions.ts#deleteThing", "action:x.ts#removeThing", "/api/x/trash", "/api/x/discard", "/api/x/archive", "/api/x/hide", "/api/x/purge"]) {
  assert(/in the path/.test(CAT.neverDeleteRefusal("POST", path) ?? ""), `a delete word in the path: ${path}`);
}
assert(CAT.neverDeleteRefusal("POST", "/api/x/unarchive") === null, "unarchive brings a record back");
for (const body of [{ deleted: true }, { trashed: true }, { is_deleted: 1 }, { archivedAt: "2026-12-15" }, { hidden: true }, { remove: true }, { visible: false }, { status: "deleted" }, { state: "Archived" }, { steps: [{ deleted: true }] }, { spec: { trashed: "yes" } }]) {
  assert(/in the changes/.test(CAT.neverDeleteRefusal("POST", "action:x.ts#saveThing", body) ?? ""), `a delete flag in the body: ${JSON.stringify(body)}`);
}
for (const body of [{ deleted: false }, { status: "CLOSED" }, { blocked: true }, { visible: true }, { remarks: "ZZTEST delete me later" }]) {
  assert(CAT.neverDeleteRefusal("POST", "action:x.ts#saveThing", body) === null, `not a delete: ${JSON.stringify(body)}`);
}
// The fence on real entries: tags are only ever added, join requests only approved.
const tagOff = CAT.validateChanges(CAT.catalogEntry("set_contact_tag"), { contactId: "c1", tagId: "t1", on: false });
assert(!tagOff.ok && tagOff.error.includes(CAT.NEVER_DELETE_REASON), `taking a tag off a contact is refused (${tagOff.error})`);
assert(CAT.validateChanges(CAT.catalogEntry("set_contact_tag"), { contactId: "c1", tagId: "t1", on: true }).ok, "putting a tag on is fine");
const convTagOff = CAT.validateChanges(CAT.catalogEntry("toggle_conversation_tag"), { conversationId: "v1", tagId: "t1", remove: true });
assert(!convTagOff.ok, "taking a tag off a conversation is refused");
assert(CAT.validateChanges(CAT.catalogEntry("toggle_conversation_tag"), { conversationId: "v1", tagId: "t1" }).ok, "adding a conversation tag is fine");
assert(!CAT.validateChanges(CAT.catalogEntry("decide_join_request"), { id: "ch1", memberId: "m1", approve: false }).ok, "declining a join request (deletes the request) is refused");
assert(CAT.validateChanges(CAT.catalogEntry("decide_join_request"), { id: "ch1", memberId: "m1", approve: true }).ok, "approving one is fine");
assert(CAT.validateChanges(CAT.catalogEntry("set_conversation_status"), { conversationId: "v1", status: "CLOSED" }).ok, "closing a conversation keeps it");

// Review of #275: the remaining delete paths.
const access = CAT.catalogEntry("toggle_company_access");
assert(!CAT.validateChanges(access, { email: "a@zztest.invalid", companyId: "co2", on: true }).ok, "toggle_company_access on:true (the current state: takes access away) is refused");
assert(CAT.validateChanges(access, { email: "a@zztest.invalid", companyId: "co2", on: false }).ok, "…on:false (gives access) is fine");
const graph = CAT.catalogEntry("save_automation_graph");
for (const g of [
  { nodes: [{ id: "n1", type: "trigger" }, { id: "n2", type: "remove_tag", data: { tagId: "t1" } }] },
  { nodes: [{ id: "n1", data: { type: "remove_from_drip", dripId: "d1" } }] },
  { nodes: [{ id: "n1", type: "call_rest_api", data: { method: "DELETE", url: "https://zztest.invalid/x" } }] },
]) assert(!CAT.validateChanges(graph, { automationId: "a1", graph: g }).ok, `a flow with a removing step is refused: ${JSON.stringify(g)}`);
assert(CAT.validateChanges(graph, { automationId: "a1", graph: { nodes: [{ id: "n1", type: "trigger" }, { id: "n2", type: "add_tag", data: { tagId: "t1" } }, { id: "n3", type: "call_rest_api", data: { method: "POST" } }] } }).ok, "a flow that only adds is fine");
const drip = CAT.catalogEntry("save_drip");
assert(!CAT.validateChanges(drip, { dripId: "d1", name: "ZZTEST", steps: [] }).ok, "save_drip with no steps (deletes every step) is refused");
assert(CAT.validateChanges(drip, { dripId: "d1", name: "ZZTEST", steps: [{ delayDays: 1 }] }).ok, "save_drip with steps is fine");
{
  const W = await load("../src/lib/mcp/write-actions.ts");
  const wrap = W.WRAPPERS?.propose_tag_conversation ?? W.default?.WRAPPERS?.propose_tag_conversation;
  if (wrap) for (const remove of [true, false, "yes", null]) {
    const r = await wrap({}, { conversationId: "v1", tag: "ZZTEST VIP", remove });
    assert(!r.ok && r.status === 403, `propose_tag_conversation refuses any remove key (${JSON.stringify(remove)})`);
  }
  assert(/if \("remove" in args\) return fail\(/.test((await import("node:fs")).readFileSync(new URL("../src/lib/mcp/write-actions.ts", import.meta.url), "utf8")), "propose_tag_conversation refuses whenever remove is present");
}

// ── 5. propose / confirm / approve with every switch on ──
function fakeDeps(row = null) {
  const runs = [];
  const created = [];
  const store = {
    switches: async () => structuredClone(ALL_ON),
    create: async (r) => {
      created.push(r);
      return "mcpa_" + "0".repeat(24);
    },
    peek: async () => row,
    consume: async () => row,
    finish: async () => undefined,
    confirmedKindsSince: async () => ({}),
  };
  const deps = {
    store,
    tokenId: "t1",
    me: { id: "a", email: "a@zztest.invalid", name: "ZZTEST A", role: "SUPER_ADMIN", companyId: "co" },
    modules: [...new Set(CAT.WRITE_MODULES)],
    read: async () => ({ status: 200, body: { id: "c1", name: "ZZTEST" }, message: "" }),
    can: async () => true,
    run: async (e, changes) => {
      runs.push({ id: e.id, changes });
      return { kind: "returned", value: undefined };
    },
    clock: async () => new Date().toISOString(),
    writesSince: async () => 0,
    audit: async () => undefined,
    queue: async () => ({ id: "aia_1" }),
  };
  return { deps, runs, created };
}
for (const id of CLOSED) {
  const { deps, runs, created } = fakeDeps();
  const p = await K.proposeChange(deps, id, "x1", {});
  assert(!p.ok && p.status === 403 && p.text.includes(CAT.NEVER_DELETE_REASON) && created.length === 0 && runs.length === 0, `propose ${id}: refused with every switch on, nothing stored (${p.text})`);
}
{
  const row = { kind: "delete_contact", payload: { changes: { id: "c1" }, before: null, beforeFp: null, tier: "high" }, summary: "ZZTEST" };
  const { deps, runs } = fakeDeps(row);
  const c = await K.confirmChange(deps, "mcpa_" + "1".repeat(24));
  assert(!c.ok && runs.length === 0, `a delete proposal stored before the rule is refused at confirm (${c.text})`);
  const q = await K.runQueued(deps, { id: "aia_1", actionId: "delete_contact", changes: { id: "c1" }, preview: "", beforeFp: null, before: null });
  assert(!q.ok && runs.length === 0, `…and at the in-app approval (${q.text})`);
  const ra = await K.runApproved(deps, CAT.catalogEntry("delete_contact"), { id: "c1" }, "aia_2", null, null);
  assert(!ra.ok && ra.status === 403 && runs.length === 0, `…and at the last gate before the run (${ra.text})`);
  const tag = await K.runQueued(deps, { id: "aia_3", actionId: "set_contact_tag", changes: { contactId: "c1", tagId: "t1", on: false }, preview: "", beforeFp: null, before: null });
  assert(!tag.ok && runs.length === 0, "a stored tag-off is refused at the in-app approval");
}
// Re-review of #275: save_drip never sends fewer steps than are on file; a restore never puts back a removing step.
{
  const drip = CAT.catalogEntry("save_drip");
  const steps = (k) => Array.from({ length: k }, (_, i) => ({ afterUnit: "days", afterAmount: i + 1, templateName: "zztest" }));
  assert(CAT.keepCountRefusal(drip, { dripId: "d1", name: "ZZTEST", steps: steps(2) }, { id: "d1", stepCount: 3 }) !== null, "save_drip: 2 steps sent, 3 on file is refused");
  assert(CAT.keepCountRefusal(drip, { dripId: "d1", name: "ZZTEST", steps: steps(3) }, { id: "d1", stepCount: 3 }) === null, "…3 sent, 3 on file is fine");
  assert(CAT.keepCountRefusal(drip, { dripId: "d1", name: "ZZTEST", steps: steps(4) }, { id: "d1", stepCount: 3 }) === null, "…more is fine");
  assert(CAT.keepCountRefusal(drip, { dripId: "d1", name: "ZZTEST", steps: steps(4) }, { id: "d1" }) !== null, "…no count on file: refused (fail closed)");

  const dripRead = (stepCount) => async () => ({ status: 200, body: { dripCampaigns: [{ id: "d1", name: "ZZTEST", status: "DRAFT", stepCount }] }, message: "" });
  const a = fakeDeps();
  a.deps.read = dripRead(3);
  const p = await K.proposeChange(a.deps, "save_drip", "d1", { dripId: "d1", name: "ZZTEST", steps: steps(1) });
  assert(!p.ok && p.status === 403 && a.created.length === 0, `propose save_drip with fewer steps: refused, nothing stored (${p.text})`);
  const okp = await K.proposeChange(a.deps, "save_drip", "d1", { dripId: "d1", name: "ZZTEST", steps: steps(3) });
  assert(okp.ok && a.created.length === 1, `propose save_drip with every step: stored (${okp.text})`);
  // Steps added after the proposal: the run refuses it.
  const b = fakeDeps();
  b.deps.read = dripRead(5);
  const ra = await K.runApproved(b.deps, drip, { dripId: "d1", name: "ZZTEST", steps: steps(3) }, "aia_4", null, null);
  assert(!ra.ok && ra.status === 403 && b.runs.length === 0, `run save_drip after steps were added: refused (${ra.text})`);

  const restore = CAT.catalogEntry("restore_automation_version");
  assert(CAT.checkReadPath(restore, { automationId: "a1", versionId: "v1" }) === "/automations/a1/versions/v1", "restore reads the version it puts back");
  const versionRead = (nodes) => async (path) => path.includes("/versions/")
    ? { status: 200, body: { id: "v1", automationId: "a1", steps: nodes }, message: "" }
    : { status: 200, body: { id: "a1", name: "ZZTEST", steps: [] }, message: "" };
  const c = fakeDeps();
  c.deps.read = versionRead([{ id: "n1", type: "trigger" }, { id: "n2", type: "remove_tag", data: { tagId: "t1" } }]);
  const rp = await K.proposeChange(c.deps, "restore_automation_version", "a1", { automationId: "a1", versionId: "v1" });
  assert(!rp.ok && rp.status === 403 && c.created.length === 0, `propose restore of a version with remove_tag: refused (${rp.text})`);
  const rr = await K.runApproved(c.deps, restore, { automationId: "a1", versionId: "v1" }, "aia_5", null, null);
  assert(!rr.ok && rr.status === 403 && c.runs.length === 0, `…and at the run (${rr.text})`);
  const d = fakeDeps();
  d.deps.read = versionRead([{ id: "n1", type: "trigger" }, { id: "n2", type: "add_tag", data: { tagId: "t1" } }]);
  const dp = await K.proposeChange(d.deps, "restore_automation_version", "a1", { automationId: "a1", versionId: "v1" });
  assert(dp.ok && d.created.length === 1, `propose restore of an adding-only version: stored (${dp.text})`);
}

{
  const listed = await K.listWriteActions(fakeDeps().deps);
  const ids = JSON.parse(listed.text).actions.map((a) => a.action_id);
  assert(ids.length > 0 && !ids.some((id) => DELETE_WORDS.test(id)), `list_write_actions offers no delete (${ids.filter((id) => DELETE_WORDS.test(id)).join(", ")})`);
}

console.log(`smoke-mcp-never-delete: ok (${n} assertions) — ${CLOSED.length} closed, ${writable.length} writable, none deletes`);
