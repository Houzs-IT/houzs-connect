// Pure smoke (no DB): a customer's reaction is drawn on the message it is on, and what
// WhatsApp does not pass on reads as what it was (owner 2026-12-31).

import assert from "node:assert/strict";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const { placeReactions } = await import("../src/lib/whatsapp/reactions.ts");
const { describeNonText, isAlbumNotice } = await import("../src/lib/whatsapp/inbound-text.ts");

const msg = (id, interactivePayload = null) => ({ kind: "message", id, waMessageId: `wamid.${id}`, interactivePayload, createdAt: "2026-12-31T07:10:00Z" });
const react = (id, to, emoji) => msg(id, { reactsTo: `wamid.${to}`, emoji });
const see = (items) => {
  const r = placeReactions(items);
  return { lines: r.items.map((i) => i.id), on: Object.fromEntries([...r.on].map(([k, v]) => [k, v.emoji])) };
};

assert.deepEqual(see([msg("a"), msg("b"), react("r", "a", "👌🏻")]), { lines: ["a", "b"], on: { "wamid.a": "👌🏻" } }, "on its message, no line of its own");
assert.deepEqual(see([msg("a"), react("r1", "a", "👍"), react("r2", "a", "❤️")]), { lines: ["a"], on: { "wamid.a": "❤️" } }, "the last one counts");
assert.deepEqual(see([msg("a"), react("r1", "a", "👍"), react("r2", "a", null)]), { lines: ["a"], on: {} }, "taken back leaves nothing");
assert.deepEqual(see([msg("b"), react("r", "a", "👍")]), { lines: ["b", "r"], on: {} }, "its message is not loaded: keeps its line");
assert.deepEqual(see([msg("a"), msg("old")]), { lines: ["a", "old"], on: {} }, "one stored without its message keeps its line");
assert.deepEqual(see([{ kind: "note", id: "n", createdAt: "" }, { kind: "event", id: "e", createdAt: "" }]), { lines: ["n", "e"], on: {} }, "notes and events stay");

const un = (type) => ({ type: "unsupported", unsupported: { type } });
assert.ok(isAlbumNotice(un("album")) && !isAlbumNotice(un("revoke")) && !isAlbumNotice(un("unknown")) && !isAlbumNotice({ type: "image" }));
assert.equal(describeNonText(un("revoke")), "[The customer deleted a message]");
for (const m of [un("unknown"), { type: "unsupported" }, { type: "order" }]) {
  assert.equal(describeNonText(m), "[This message cannot be shown here - ask the customer to send it again]");
}

console.log("smoke-reactions: passed");
