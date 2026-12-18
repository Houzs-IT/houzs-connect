// Pure smoke for stage tags (no DB, no network).
//
// Pins src/lib/automation/stages.ts — what a tag means: which other tags it
// takes off, who gets the conversation, who watches it, and where the clock
// moves it — and that every seeded flow sets the stage it should.
//
// Runs under tsx (same hooks as smoke-delay.mjs) so it imports the real .ts.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const { DELIVERY, SERVICE, WATCH, STAGE_SIGNALS, isStageSignal, tagEffect, stageLine, roleMemberName, earliestDate, stageDateSource, stageDateKey, clockMove, CLEARED_BY_REPLY } =
  await import("../src/lib/automation/stages.ts");
const { COMPANY_FLOW_SETS, REBUILD_FLOWS, validateGraph } = await import("../src/lib/automation/flows/index.ts");

// ── One stage per line ──
const deliveryStages = Object.values(DELIVERY);
const serviceStages = Object.values(SERVICE);
for (const stages of [deliveryStages, serviceStages]) {
  for (const tag of stages) {
    const others = stages.filter((t) => t !== tag);
    const removed = tagEffect(tag).remove;
    assert(others.every((t) => removed.includes(t)), `"${tag}" takes every other stage of its line off`);
    assert(!removed.includes(tag), `"${tag}" does not remove itself`);
  }
}
// A delivery stage never touches the service line, the balance or a marker.
for (const tag of deliveryStages) {
  const removed = tagEffect(tag).remove;
  assert(!removed.some((t) => serviceStages.includes(t) || Object.values(WATCH).includes(t)), `"${tag}" leaves other lines alone`);
  assert(stageLine(tag) === "delivery", `"${tag}" is on the delivery line`);
}
for (const tag of serviceStages) {
  assert(!tagEffect(tag).remove.some((t) => deliveryStages.includes(t)), `"${tag}" leaves the delivery line alone`);
  assert(stageLine(tag) === "service", `"${tag}" is on the service line`);
}
// The names tags had while they only piled up are cleaned up by the first move.
assert(same(["scheduling", "pending reschedule"], tagEffect(DELIVERY.confirmed).remove.filter((t) => !deliveryStages.includes(t))), "delivery stages remove the old delivery tags");
assert(same(["service", "service scheduling", "service reschedule"], tagEffect(SERVICE.confirmed).remove.filter((t) => !serviceStages.includes(t))), "service stages remove the old service tags");

// ── Who gets the conversation (owner decision 2026-12-16) ──
const owner = (tag) => tagEffect(tag).owner;
for (const tag of [DELIVERY.awaiting, DELIVERY.confirmed, DELIVERY.pendingReschedule, DELIVERY.driverInfoSent]) {
  assert(owner(tag) === "scheduling", `"${tag}" belongs to scheduling`);
}
assert(owner(DELIVERY.outToday) === "dispatch" && owner(DELIVERY.notCompleted) === "dispatch", "the day itself belongs to dispatch");
assert(owner(DELIVERY.completed) === "none", "a completed delivery is unassigned");
assert(owner(SERVICE.caseOpen) === "service", "an open case belongs to after-sales");
for (const tag of [SERVICE.awaiting, SERVICE.confirmed, SERVICE.pendingReschedule, SERVICE.driverInfoSent]) {
  assert(owner(tag) === "scheduling", `"${tag}" (arranging logistics) belongs to scheduling`);
}
assert(owner(SERVICE.outToday) === "dispatch" && owner(SERVICE.notCompleted) === "dispatch", "a service leg's day belongs to dispatch");
assert(owner(SERVICE.completed) === "service", "a finished leg of an open case goes back to after-sales");
assert(owner(SERVICE.closed) === "none", "a closed case is unassigned");

assert(roleMemberName("houzs-century", "scheduling") === "Syu", "scheduling = Syu");
assert(roleMemberName("houzs-century", "dispatch") === "Syasya", "dispatch = Syasya");
assert(roleMemberName("houzs-century", "service") === "Farra Ellya", "service = Farra Ellya");
assert(roleMemberName("2990", "scheduling") === null, "2990 assigns nobody");
assert(roleMemberName(null, "scheduling") === null, "unknown company assigns nobody");

// ── Watch tags: a watcher, never a new owner, never a stage ──
for (const tag of Object.values(WATCH)) {
  const e = tagEffect(tag);
  assert(e.owner === null, `"${tag}" does not move the conversation to anyone`);
  assert(e.watcher === "dispatch", `"${tag}" adds dispatch as a watcher`);
  assert(stageLine(tag) === null, `"${tag}" is not a stage`);
  assert(!e.remove.some((t) => deliveryStages.includes(t) || serviceStages.includes(t)), `"${tag}" removes no stage`);
}
assert(tagEffect(WATCH.balanceDue).remove.includes("balance collection"), "the balance tag replaces its old name");
// A tag nobody defined is just a tag.
assert(same(tagEffect("vip").remove, []) && tagEffect("vip").owner === null && tagEffect("vip").watcher === null, "an ordinary tag has no effect");
assert(same(CLEARED_BY_REPLY, ["Service · No Response", "No Response"]), "a reply clears No Response (new and old name) only");
for (const [name, old] of [[WATCH.emOrder, "EM Order"], [WATCH.postageConfirmed, "Postage Confirmed"], [WATCH.overdueOrder, "Overdue Order"], [WATCH.noResponse, "No Response"]]) {
  assert(tagEffect(name).watcher === "dispatch" && tagEffect(name).remove.includes(old), `"${name}" is a watch tag and takes the old "${old}" off`);
}
assert(tagEffect(WATCH.emOrder).color === "#3e63dd" && tagEffect(WATCH.noResponse).color === "#f76808", "Delivery watch tags are blue, the Service one orange");

// ── The day ──
assert(earliestDate("2026/12/18") === "2026-12-18", "ERP date");
assert(earliestDate("2026-12-18") === "2026-12-18", "ISO date");
assert(earliestDate("2026/12/20 (SO-2), 2026/12/18 (SO-1)") === "2026-12-18", "several orders → the earliest");
assert(earliestDate("2026/2/3") === "2026-02-03", "unpadded");
assert(earliestDate("2026/02/31") === null, "not a real date");
assert(earliestDate("next Tuesday") === null && earliestDate("") === null && earliestDate(null) === null, "no date");
assert(stageDateSource(DELIVERY.confirmed) === "proposed_date" && stageDateSource(SERVICE.confirmed) === "proposed_date", "Confirmed reads the tapped message's date");
assert(stageDateSource(DELIVERY.driverInfoSent) === "client_delivery_date", "Driver Info Sent reads the card's date");
assert(stageDateSource(DELIVERY.awaiting) === null && stageDateSource(DELIVERY.outToday) === null, "other stages carry no day");
assert(stageDateKey("delivery") !== stageDateKey("service"), "each line keeps its own day");

const TODAY = "2026-12-18";
for (const [line, S] of [["delivery", DELIVERY], ["service", SERVICE]]) {
  assert(clockMove(S.confirmed, "2026-12-19", TODAY) === null, `${line}: tomorrow's job stays`);
  assert(clockMove(S.confirmed, TODAY, TODAY) === S.outToday, `${line}: confirmed for today → Out Today`);
  assert(clockMove(S.driverInfoSent, TODAY, TODAY) === S.outToday, `${line}: driver info sent, today → Out Today`);
  assert(clockMove(S.outToday, TODAY, TODAY) === null, `${line}: Out Today stays through the day`);
  assert(clockMove(S.outToday, "2026-12-17", TODAY) === S.notCompleted, `${line}: the day passed → Not Completed`);
  assert(clockMove(S.confirmed, "2026-12-17", TODAY) === S.notCompleted, `${line}: a missed day is never "Out Today"`);
  // The clock never touches what is not scheduled, and never un-does an outcome.
  for (const still of [S.awaiting, S.pendingReschedule, S.completed, S.notCompleted]) {
    assert(clockMove(still, "2026-12-17", TODAY) === null && clockMove(still, TODAY, TODAY) === null, `${line}: "${still}" is left alone`);
  }
  assert(clockMove(S.confirmed, "", TODAY) === null && clockMove(S.confirmed, null, TODAY) === null, `${line}: no day, no move`);
}
assert(clockMove("vip", TODAY, TODAY) === null && clockMove(WATCH.balanceDue, TODAY, TODAY) === null, "the clock only moves stages");

// ── The seeded flows set the stage they should ──
const formIds = new Proxy({}, { get: () => "form-id" });
const tagsOf = (set, name, type = "add_tag") => {
  const flow = set.flows.find((f) => f.name === name);
  assert(flow, `${set.slug}: "${name}" is seeded`);
  return flow.build(formIds).nodes.filter((n) => n.type === type).map((n) => n.data.tag);
};
const houzs = COMPANY_FLOW_SETS.find((s) => s.slug === "houzs-century");
const co2990 = COMPANY_FLOW_SETS.find((s) => s.slug === "2990");

for (const set of [houzs, co2990]) {
  for (const opener of ["New Delivery Follow-up", "New Amend", "Postpone"]) {
    const tags = tagsOf(set, opener);
    for (const t of [DELIVERY.awaiting, DELIVERY.confirmed, DELIVERY.pendingReschedule, WATCH.balanceDue]) {
      assert(tags.includes(t), `${set.slug}: "${opener}" sets "${t}"`);
    }
    // The opener waits for the customer's tap, so "awaiting" must come first.
    const g = set.flows.find((f) => f.name === opener).build(formIds);
    const firstHop = g.edges.filter((e) => e.from === "trigger").map((e) => e.to);
    const reachesAwaiting = (id, seen = new Set()) => {
      if (seen.has(id)) return false;
      seen.add(id);
      const node = g.nodes.find((n) => n.id === id);
      if (!node || node.type === "send_template") return false;
      if (node.type === "add_tag" && node.data.tag === DELIVERY.awaiting) return true;
      return g.edges.filter((e) => e.from === id && (e.branch ?? "default") === "default").some((e) => reachesAwaiting(e.to, seen));
    };
    assert(firstHop.some((id) => reachesAwaiting(id)), `${set.slug}: "${opener}" tags Awaiting Confirm before its opener`);
  }
  assert(same(tagsOf(set, "Driver Info"), [DELIVERY.driverInfoSent]), `${set.slug}: Driver Info`);
  assert(same(tagsOf(set, "Delivery Completed"), [DELIVERY.completed]), `${set.slug}: Delivery Completed`);
  assert(same(tagsOf(set, "Reminder 3"), [WATCH.noResponse]), `${set.slug}: Reminder 3 marks No Response`);
  assert(tagsOf(set, "Reminder 1").length === 0 && tagsOf(set, "Reminder 2").length === 0, `${set.slug}: Reminders 1-2 set no tag`);
  assert(same(tagsOf(set, "Overdue Order"), [WATCH.overdueOrder]), `${set.slug}: Overdue Order`);
  assert(same(tagsOf(set, "Postage Confirm"), [WATCH.postageConfirmed]), `${set.slug}: Postage Confirm`);
  assert(tagsOf(set, "Balance Reminder").every((t) => t === WATCH.balanceDue), `${set.slug}: Balance Reminder`);
  assert(same(tagsOf(set, "Balance Paid", "remove_tag"), [WATCH.balanceDue]), `${set.slug}: Balance Paid takes the balance tag off`);
}

for (const flow of ["Service Arrangement", "Service Postpone"]) {
  assert(same(tagsOf(houzs, flow), [SERVICE.awaiting, SERVICE.confirmed, SERVICE.pendingReschedule]), `"${flow}" sets the service stages`);
}
assert(same(tagsOf(houzs, "Service Case Received"), [SERVICE.caseOpen]), "Service Case Received");
assert(same(tagsOf(houzs, "Service Driver Info"), [SERVICE.driverInfoSent]), "Service Driver Info");
assert(same(tagsOf(houzs, "Service Reminder 3"), [WATCH.noResponse]), "Service Reminder 3");
assert(same(tagsOf(houzs, "Service Leg Completed"), [SERVICE.completed]), "Service Leg Completed");
assert(same(tagsOf(houzs, "Service Case Closed"), [SERVICE.closed]), "Service Case Closed");

// The ERP signals send nothing, are valid graphs, and the service ones run on
// the after-sales number, where the case's conversation is.
for (const name of ["Service Leg Completed", "Service Case Closed", "Balance Paid"]) {
  const flow = REBUILD_FLOWS.find((f) => f.name === name);
  const g = flow.build(formIds);
  assert(flow.silent === true, `"${name}" is silent`);
  assert(!g.nodes.some((n) => n.type.startsWith("send_") || n.type.startsWith("ask_")), `"${name}" sends nothing`);
  assert(validateGraph(g).length === 0, `"${name}" is a valid graph`);
  assert((flow.line === "service") === name.startsWith("Service "), `"${name}" runs on the right number`);
}
assert(REBUILD_FLOWS.filter((f) => f.silent).length === 3, "only the three signals are silent");
// The dispatcher treats exactly the silent flows as signals (no run, no new conversation).
assert(same(REBUILD_FLOWS.filter((f) => f.silent).map((f) => f.name), Object.values(STAGE_SIGNALS)), "the silent flows are the stage signals");
for (const f of REBUILD_FLOWS) assert(isStageSignal(f.name) === (f.silent === true), `"${f.name}" is a signal iff it is silent`);
assert(!isStageSignal(undefined) && !isStageSignal("") && !isStageSignal("Delivery Completed"), "a message flow is not a signal");
assert(!co2990.flows.some((f) => f.line === "service"), "2990 has no service-line flow");

// No seeded flow still sets one of the old piled-up names.
const OLD = ["scheduling", "pending reschedule", "balance collection", "service", "service scheduling", "service reschedule", "postage confirmed", "needs agent", "unresponsive", "EM Order", "Postage Confirmed", "Overdue Order", "Needs Agent", "No Response"];
for (const set of COMPANY_FLOW_SETS) {
  for (const flow of set.flows) {
    const tags = flow.build(formIds).nodes.filter((n) => n.type === "add_tag").map((n) => n.data.tag);
    assert(!tags.some((t) => OLD.includes(t)), `${set.slug}: "${flow.name}" sets no old tag name`);
    assert(validateGraph(flow.build(formIds)).length === 0, `${set.slug}: "${flow.name}" is a valid graph`);
  }
}

console.log("SMOKE PASS: stages");
