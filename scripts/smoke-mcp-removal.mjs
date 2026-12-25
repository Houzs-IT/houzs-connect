// The removal card (owner 2026-12-23), and the five defect classes the
// pre-merge review of Houzs ERP #6778 and The Conts #1880 found. Each check
// below was first RUN against this repository before the fix and seen to fail;
// the comment on each says what it did then.
//
// No DB, no network. Synthetic ZZTEST data only.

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
const K = await load("../src/lib/mcp/catalog-actions.ts");
const R = await load("../src/lib/mcp/removal.ts");
const RL = await load("../src/lib/mcp/red-line.ts");

const entry = (id) => {
  const e = CAT.catalogEntry(id);
  assert(e, `catalogue has ${id}`);
  return e;
};

// ── 1. The card shows the row's own fields ─────────────────────────────────
// BEFORE THE FIX: diffLines returned the single line
//   `tagId "t1": exists → deleted`
// for every removal, however much of the record had just been read — so the
// person clicking Approve never saw which tag, what it was called, or how many
// contacts carried it. Proven by running diffLines on 23 Dec 2026.
{
  const e = entry("delete_tag");
  const before = { id: "t1", name: "ZZTEST VIP", color: "#ff0000", contacts: 42 };
  const lines = K.diffLines(e, { id: "t1" }, before);
  assert(lines.some((l) => l.includes("ZZTEST VIP")), "the removal card names the tag it removes");
  assert(lines.some((l) => /Contacts: 42/.test(l)), "the removal card shows how many contacts carry it");
  assert(lines.filter((l) => l.endsWith(" (removed)")).length >= 3 && !lines.some((l) => /^(- |ID:|Record:)/.test(l)), "each field a person reads is marked (removed), with no id and no bullet of its own");
  assert(lines.some((l) => /cannot be undone/i.test(l)), "the card says it cannot be undone");
  assert(!lines.some((l) => /exists → deleted/.test(l)), "the old one-line card is gone");
}

// ── 2. A removal with nothing read is refused, never waved through ─────────
// BEFORE THE FIX: readBefore returned { view: null } whenever the entry had no
// read, or its id never reached the changes, and proposeChange carried on and
// printed "Houzs Connect has no read for this record, so it cannot be shown".
// For a removal that is approving blind. Proven on 23 Dec 2026.
{
  const e = entry("delete_tag");
  assert(R.removalReadRefusal(e, { id: "t1" }, null, null)?.includes("no page the connector can read first"), "no read at all: refused");
  assert(R.removalReadRefusal(e, { id: "t1" }, "/tags", null)?.includes("could not be read"), "read that found no row: refused");
  assert(R.removalReadRefusal(e, { id: "t1" }, "/tags", { id: "t1" }) === null, "a row that was read: allowed");
  // Every offered removal has a read it can actually use.
  for (const x of CAT.WRITE_CATALOG.filter((y) => y.tier !== "excluded" && y.removal)) {
    assert(x.read, `${x.id} removes something, so it must have a before-read`);
  }
}

// ── 3. A blank match value never picks a row ───────────────────────────────
// BEFORE THE FIX: pickRow({tags:[{id:"",…},{id:"t1",…}]}, {rowsKey:"tags",id:""})
// returned the FIRST row whose own id was empty — a different record from the
// one asked about — and the card then showed that row as the one being
// removed. Proven by running pickRow on 23 Dec 2026.
{
  const rows = { tags: [{ id: "", name: "ZZTEST EMPTY" }, { id: "t1", name: "ZZTEST VIP" }] };
  assert(CAT.pickRow(rows, { rowsKey: "tags", key: "id", id: "" }) === null, "a blank id picks no row");
  assert(CAT.pickRow(rows, { rowsKey: "tags", key: "id", id: "   " }) === null, "whitespace picks no row");
  assert(CAT.pickRow(rows, { rowsKey: "tags", key: "id", id: "t1" })?.name === "ZZTEST VIP", "a real id picks its own row");
  assert(CAT.readPlan(entry("delete_tag"), { id: "" }) === null, "readPlan refuses a blank target");
  // The people pages are listed by email, not id (that is how the actions on
  // them name their target); matching is exact and case-insensitive.
  const people = { people: [{ email: "", name: "ZZTEST EMPTY" }, { email: "ZZ@zztest.invalid", name: "ZZTEST Lim" }] };
  assert(CAT.pickRow(people, { rowsKey: "people", key: "email", id: "" }) === null, "a blank email picks no person");
  assert(CAT.pickRow(people, { rowsKey: "people", key: "email", id: "zz@zztest.invalid" })?.name === "ZZTEST Lim", "an email picks its own person");
}

// ── 4. "Removes rows" is decided by the handler, not by the wording ────────
// BEFORE THE FIX: isDeleteEntry keyed on the words delete / remove / archive in
// the id and the path, so an action called toggle_… or save_… that deletes rows
// in its handler was never treated as a removal at all. Proven on 23 Dec 2026:
// isDeleteEntry on an entry worded "void" returned false.
// The ratchet that walks the handlers is in smoke-mcp-never-delete.mjs; here we
// pin that the card, not the word, decides.
{
  const worded = { ...entry("delete_tag"), removal: undefined };
  assert(CAT.isDeleteEntry(worded), "no card: a removal is refused");
  assert(!CAT.isDeleteEntry(entry("delete_tag")), "with a card: offered");
  // An entry whose own wording says nothing, but which carries a card, is a removal.
  const quiet = { ...entry("delete_tag"), id: "zz_tidy_up", path: "action:x#tidyUp", effect: "update" };
  assert(R.isRemoval(quiet, { id: "t1" }), "the card decides, not the word");
}

// ── 5. Nothing the AI puts in the body waives a check ──────────────────────
// Checked and NOT found as a defect in Connect (there is no body flag any guard
// consults); pinned here so one cannot be added.
{
  const drip = entry("save_drip");
  const fewer = { dripId: "d1", name: "ZZTEST", steps: [{ n: 1 }] };
  const onFile = { stepCount: 5 };
  assert(CAT.keepCountRefusal(drip, fewer, onFile), "fewer steps than on file: refused");
  for (const flag of [{ checked: true }, { confirmed: true }, { force: true }, { aiVerified: true }, { approved: true }, { skipChecks: true }]) {
    assert(CAT.keepCountRefusal(drip, { ...fewer, ...flag }, onFile), `${Object.keys(flag)[0]} does not waive the list check`);
    assert(!CAT.validateChanges(drip, { ...fewer, ...flag }).ok, `${Object.keys(flag)[0]} is refused by the write fence outright`);
  }
  // A credential is never accepted on any action. A bare "code" is not one:
  // an IT Support ticket number is a code (see section 12, C6).
  for (const k of ["password", "pin", "otp", "otpCode", "verification_code", "token", "apiKey"]) {
    assert(CAT.entryDeleteRefusal(entry("delete_tag"), { id: "t1", [k]: "x" })?.includes("credential"), `${k} is refused`);
  }
  // A carded removal may carry the delete word that is its own point, but not a
  // delete flag or an HTTP DELETE the AI added on top.
  assert(CAT.entryDeleteRefusal(entry("delete_tag"), { id: "t1" }) === null, "the removal's own id is not held against it");
  assert(CAT.entryDeleteRefusal(entry("delete_tag"), { id: "t1", extra: { method: "DELETE" } }), "an HTTP DELETE the AI added is still refused");
}

// ── 6. Every removal is approved by the person, in the app ────────────────
{
  for (const e of CAT.WRITE_CATALOG.filter((x) => x.tier !== "excluded" && x.removal)) {
    assert(e.tier === "high", `${e.id} removes something: it must be high tier, so it waits for Approve in Houzs Connect`);
  }
}

// ── 7. The typed confirmation ─────────────────────────────────────────────
{
  const e = entry("delete_contact");
  const before = { id: "c1", name: "ZZTEST Wong", phone: "+60000000000" };
  const want = R.typedConfirmation(e, before, { contactId: "c1" });
  assert(want?.field === "name" && want.value === "ZZTEST Wong", "a contact delete asks for the contact's own name");
  assert(R.typedConfirmation(entry("delete_quick_reply"), { id: "q1", shortcut: "/hi" }, { id: "q1" }) === null, "an undoable removal asks for nothing");
  assert(R.removalLines(e, { contactId: "c1" }, before).some((l) => /must type the name/i.test(l)), "the card says what has to be typed");
  // Typing is asked for exactly where one wrong click is worst: a removal that
  // cannot be undone, or one that ends a person's access everywhere.
  const TYPED = { delete_contact: "none", merge_contacts: "none", remove_template: "none", remove_member_access: "ends every session of that person at once" };
  const asks = CAT.WRITE_CATALOG.filter((y) => y.removal?.typed).map((y) => y.id).sort();
  assert(JSON.stringify(asks) === JSON.stringify(Object.keys(TYPED).sort()), `the typed confirmation is on exactly those four removals (${asks})`);
}

// ── 8. The red line cannot be opened by a catalogue edit ──────────────────
{
  for (const id of Object.keys(RL.MUST_NEVER_OPEN)) {
    const e = CAT.catalogEntry(id);
    // A red-line id that names nothing protects nothing. BEFORE THE FIX this
    // was `if (!e) continue;`, and `set_member_login_system` — an id that does
    // not exist, the action is `set_houzs_login` — sat on the list unnoticed,
    // so applyRedLine never forced the sign-in action back to excluded
    // (independent review, C7).
    assert(e, `the red line's ${id} names a real catalogue action`);
    assert(e.tier === "excluded", `${id} is on the red line and must stay excluded`);
    assert(e.reason === RL.MUST_NEVER_OPEN[id], `${id} carries the red line's own reason`);
  }
  // Forced back even when a line says otherwise.
  const forced = RL.applyRedLine([{ ...entry("delete_tag"), id: "login", tier: "high" }])[0];
  assert(forced.tier === "excluded" && !forced.removal, "applyRedLine forces a red-line id back to excluded");
  assert(Object.keys(RL.MUST_NEVER_OPEN).length >= 30, "the red line still lists every sensitive class");
}

// ── 9. A removal of PART of a record never reads as all of it ─────────────
{
  const e = entry("remove_chat_member");
  const before = { id: "v1", status: "OPEN", customer: "ZZTEST Wong", department: "Delivery" };
  const lines = R.removalLines(e, { conversationId: "v1", memberId: "m2" }, before);
  assert(lines.some((l) => /stays in Houzs Connect/.test(l)), "a partial removal says the record itself stays");
  assert(lines.every((l) => !l.includes("(removed)")), "a partial removal marks no field (removed)");
  // With no name for the part that goes, no field may be marked a flat
  // "(stays)": the colleague being cut out sits inside one of them (C4).
  assert(lines.filter((l) => /apart from the part named above/.test(l)).length === 1, "that the rest stays is said once, above the fields");
  assert(lines.some((l) => /Also: Colleague: "m2"/.test(l)), "and it shows the colleague it takes off");
  // The whole-record removals say the opposite.
  const whole = R.removalLines(entry("delete_channel"), { id: "ch1" }, { id: "ch1", name: "ZZTEST ops" });
  assert(whole.some((l) => /The record itself goes/.test(l)), "a whole removal says the record goes");
}

// ── 10. A merge shows the DUPLICATE as the one that goes ──────────────────
// The Conts #1880 had this inverted: the card hid `intoId` and named the kept
// record as the one being removed.
{
  const e = entry("merge_contacts");
  assert(e.target === "mergeId", "the record read and shown is the duplicate, not the one kept");
  assert(e.read === "/contacts/:mergeId", "and the read is of the duplicate");
  const lines = R.removalLines(e, { mergeId: "c2", keepId: "c1" }, { id: "c2", name: "ZZTEST Wong (dup)", phone: "+60000000001" });
  assert(lines.some((l) => /Also: Is kept: "c1"/.test(l)), "the card shows which customer is KEPT");
  assert(lines.some((l) => /DUPLICATE/.test(l)), "and says the record shown is the duplicate");
}

// ── 12. What the independent review found (24 Dec 2026) ──────────────────
// Each check below was run against the code as it stood after round 1 and seen
// to fail; the comment says what it did then.

// C1 — putting a STAGE tag on deletes the line's other tags off the customer
// and off every chat they have, hands the chat over and may add a watcher.
// BEFORE: the card was the single line `tagId: (not shown) → "add tag …"`, and
// isRemoval was false, so none of that was shown or carded.
{
  const e = entry("toggle_conversation_tag");
  assert(e.stageTag === "tagId", "the tag entry is marked as one whose add runs the stage rules");
  const lines = R.stageSideLines("Delivery · Confirmed");
  assert(lines.some((l) => l.includes(R.STAGE_REMOVAL_MARK)), "putting a stage tag on says which tags it takes off");
  assert(lines.some((l) => /Delivery · Awaiting Confirm/.test(l)), "and names the line's other stages");
  assert(lines.some((l) => /hands this chat to the scheduling account/.test(l)), "and says who the chat is handed to");
  assert(R.stageSideLines("Delivery · Completed").some((l) => /takes this chat off whoever has it/.test(l)), "a stage with no owner says the chat is left with no one");
  assert(R.stageSideLines("ZZTEST ordinary tag").length === 0, "an ordinary tag adds no stage lines");
  assert(R.stageSideLines("").length === 0 && R.stageSideLines(null).length === 0, "no tag name, no lines");
  const watch = R.stageSideLines("Balance Due");
  assert(watch.length === 0 || watch.some((l) => /adds the \w+ account/.test(l)), "a watch tag says who it adds");
  assert(lines.some((l) => /start an automation that messages the customer/.test(l)), "and that a tag can start a send");
}

// C1 (the card itself) — the lines reach the proposal, and a tag the connector
// cannot name is refused rather than carded as a plain add.
{
  const tags = { tags: [{ id: "tg1", name: "Delivery · Confirmed" }, { id: "tg2", name: "ZZTEST ordinary" }] };
  const convo = { id: "v1", status: "OPEN", customer: "ZZTEST Wong", tags: ["ZZTEST ordinary"] };
  const made = [];
  const deps = {
    store: { switches: async () => ({ main: true, high: true, modules: Object.fromEntries(CAT.WRITE_MODULES.map((m) => [m, true])) }), create: async (a) => (made.push(a), `mcpx_${made.length}`) },
    tokenId: "t1",
    me: { id: "a", email: "a@zztest.invalid", name: "ZZTEST Agent", role: "ADMIN", companyId: "co1" },
    modules: [...CAT.WRITE_MODULES],
    can: async () => true,
    read: async (path) => (path === "/tags" ? { status: 200, body: tags } : path === "/conversations/v1" ? { status: 200, body: convo } : { status: 404, message: "no such page" }),
    clock: async () => new Date().toISOString(),
    writesSince: async () => 0,
    audit: async () => {},
    now: () => Date.now(),
  };
  const stage = await K.proposeChange(deps, "toggle_conversation_tag", "v1", { tagId: "tg1" });
  assert(stage.ok, `a stage tag can still be put on (${stage.text})`);
  assert(stage.summary.includes(R.STAGE_REMOVAL_MARK), "the proposal's own card says what putting it on takes off");
  assert(/Delivery · Awaiting Confirm/.test(stage.summary), "and names them");
  assert(made.at(-1).payload.removal, "the stored card carries a removal block, so the Approve page shows the red banner");
  const plain = await K.proposeChange(deps, "toggle_conversation_tag", "v1", { tagId: "tg2" });
  assert(plain.ok && !plain.summary.includes(R.STAGE_REMOVAL_MARK), "an ordinary tag is still a plain add");
  const unknown = await K.proposeChange(deps, "toggle_conversation_tag", "v1", { tagId: "tg9" });
  assert(!unknown.ok && /could not read which tag/.test(unknown.text), "a tag the connector cannot name is refused, not carded as an add");
}

// C2 — the typed confirmation vanished when the record's own field was empty,
// while the card still told the person to type it. BEFORE: typedConfirmation
// returned null for a contact with no name, so the server gate and the disabled
// button both fell away and one click destroyed the customer.
{
  const e = entry("delete_contact");
  const named = { id: "c1", name: "ZZTEST Wong", phone: "+60000000000" };
  const blank = { id: "c2", name: "", phone: "+60000000001" };
  assert(R.removalReadRefusal(e, { contactId: "c1" }, "/contacts/c1", named) === null, "a contact with a name can be proposed");
  const refused = R.removalReadRefusal(e, { contactId: "c2" }, "/contacts/c2", blank);
  assert(refused && /nothing to type/.test(refused), "a contact with no name is refused, not offered without its gate");
  assert(!R.removalLines(e, { contactId: "c2" }, blank).some((l) => /you must type/.test(l)), "and no card claims a gate that is not there");
  assert(R.removalLines(e, { contactId: "c1" }, named).some((l) => /must type the name/.test(l)), "the card asks for it where it exists");
  for (const y of CAT.WRITE_CATALOG.filter((x) => x.removal?.typed)) {
    const empty = R.removalReadRefusal(y, { [y.target ?? "id"]: "x1" }, "/x", { [y.removal.typed]: "" });
    assert(empty && /nothing to type/.test(empty), `${y.id} is refused when its ${y.removal.typed} is empty`);
  }
}

// C3 — the Approve page put the red "This removes…" banner on an ADD. BEFORE:
// views.ts read the banner off the catalogue entry, which carries one removal
// rule for both directions, so putting a tag on rendered a removal warning that
// contradicted the summary under it — and taught people to click past the box.
{
  const V = await load("../src/app/(app)/ai-actions/views.ts");
  const base = {
    id: "aia_1", companyId: "co1", conversationId: "v1", preview: "ZZTEST", draftedById: "a", draftedByName: "ZZTEST Agent",
    rulesVersion: 3, viaApp: "ZZTEST app", kind: "action", tier: "high", target: "v1", beforeFp: null, confirmationId: "mcpx_1",
    assignedAgentId: null, status: "PENDING", createdAt: new Date(), expiresAt: new Date(Date.now() + 3600e3),
    decidedByName: null, decidedAt: null, sentText: null, note: null,
  };
  const off = V.aiActionViews([{ ...base, actionId: "toggle_conversation_tag", changes: { conversationId: "v1", tagId: "tg1", remove: true }, before: { id: "v1", tags: ["ZZTEST VIP"] } }])[0];
  const on = V.aiActionViews([{ ...base, actionId: "toggle_conversation_tag", changes: { conversationId: "v1", tagId: "tg1" }, before: { id: "v1", tags: [] } }])[0];
  assert(off.removes, "taking a tag off shows the removal banner");
  assert(!on.removes, "putting an ordinary tag on shows no removal banner");
  const onStage = V.aiActionViews([{ ...base, actionId: "toggle_conversation_tag", preview: `Changes:\n- Putting "Delivery · Confirmed" on also ${R.STAGE_REMOVAL_MARK} the customer`, changes: { conversationId: "v1", tagId: "tg1" }, before: { id: "v1", tags: [] } }])[0];
  assert(onStage.removes, "putting a STAGE tag on does show it, because that add removes");
  const contactOff = V.aiActionViews([{ ...base, actionId: "set_contact_tag", changes: { contactId: "c1", tagId: "tg1", on: false }, before: { id: "c1" } }])[0];
  const contactOn = V.aiActionViews([{ ...base, actionId: "set_contact_tag", changes: { contactId: "c1", tagId: "tg1", on: true }, before: { id: "c1" } }])[0];
  assert(contactOff.removes && !contactOn.removes, "the same holds for a contact's tag");
  // The typed gate reads the stored change too, not the entry alone.
  const del = V.aiActionViews([{ ...base, actionId: "delete_contact", changes: { contactId: "c1" }, before: { id: "c1", name: "ZZTEST Wong" } }])[0];
  assert(del.typedField === "name" && del.typedValue === "ZZTEST Wong", "a contact delete still asks for the name on the page");
}

// C4 / C5 — a partial removal named nothing: nine fields each "(stays)",
// including the very list the tag was being taken out of, and the tag itself
// only as `Sends tagId: "tg1"`. The connector already knew the name and
// diffLines threw the label away.
{
  const e = entry("toggle_conversation_tag");
  const before = { id: "v1", status: "OPEN", customer: "ZZTEST Wong", tags: ["ZZTEST VIP", "ZZTEST Lead"] };
  const changes = { conversationId: "v1", tagId: "tg1", remove: true };
  const lines = K.diffLines(e, changes, before, { tagId: 'remove tag "ZZTEST VIP"' });
  assert(lines[0].includes('"ZZTEST VIP"'), "the removal card names the tag it takes off");
  assert(lines.some((l) => /Tags: .*\(the part that goes, "ZZTEST VIP", is in here\)/.test(l)), "the field holding it is not marked (stays)");
  assert(lines.some((l) => /\(the rest stays\)/.test(l)) && lines.includes('Customer: "ZZTEST Wong"'), "that the other fields stay is said once, above them");
  assert(lines.some((l) => /Also: Tag: remove tag "ZZTEST VIP"/.test(l)), "and what it sends is named, not a raw id");
  // With no label there is no name, so no field may claim to be untouched.
  const blind = K.diffLines(e, changes, before, {});
  assert(blind.every((l) => !/\(stays\)$/.test(l)), "with no name, no field is marked a flat (stays)");
  assert(blind.some((l) => /apart from the part named above/.test(l)), "it says so instead");
}

// C6 — the credential fence matched any key called `code`, so every IT Support
// ticket proposal was refused with "that is a credential". A ticket number is
// not a secret; a one-time code is.
{
  assert(RL.credentialRefusal({ code: "HC-0042", body: "any update?" }) === null, "an IT ticket code is not a credential");
  assert(CAT.validateChanges(entry("it_support_reply_ticket"), { code: "HC-0042", body: "any update?" }).ok, "so the IT Support reply can be proposed again");
  for (const k of ["password", "pin", "otp", "otpCode", "verification_code", "smsCode", "token", "secret", "apiKey", "2fa"]) {
    assert(RL.credentialRefusal({ [k]: "123456" }), `${k} is still refused`);
  }
}

// ── 11. What was opened, and what it costs ────────────────────────────────
{
  const c = CAT.catalogCounts();
  const removals = CAT.WRITE_CATALOG.filter((e) => e.tier !== "excluded" && e.removal);
  assert(removals.length >= 19, `at least 19 removals are offered (${removals.length})`);
  assert(c.excluded >= 80, "the red line and the rest of what stays shut is still most of the catalogue");
  console.log(`smoke-mcp-removal: ok (${n} assertions) — ${c.normal} normal, ${c.high} high, ${c.excluded} excluded; ${removals.length} with a removal card, ${removals.filter((e) => e.removal.typed).length} with a typed confirmation, ${removals.filter((e) => e.removal.part).length} partial`);
}
