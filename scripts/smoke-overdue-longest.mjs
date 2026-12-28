// Real-Postgres smoke for the inbox "Overdue" tab, longest wait first.
//
// The inbox list holds only the 200 chats with the newest messages, and the
// customers waiting longest are the ones with OLD messages. So the longest wait
// and the count must come from the database, over every chat the person may see.
// LOCALHOST ONLY (scripts/lib/db-harness.mjs). Made-up rows, left in place.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-overdue-longest.mjs

import { counter, harness } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, id } = h;
const actions = h.app("src/app/(app)/inbox/actions.ts");

await h.company("a");
await h.company("b");
await h.member("boss", "a", "ADMIN");
await h.member("agent", "a", "AGENT");
await h.member("other", "b", "ADMIN");
for (const co of ["a", "b"]) {
  await client`insert into connect.channel (id, company_id, display_name, phone) values (${id(`ch-${co}`)}, ${id(co)}, 'ZZTEST', ${id(`ph-${co}`)})`;
}
await client`insert into connect.tag (id, company_id, name) values (${id("tag")}, ${id("a")}, ${id("tag")})`;

const now = Date.now();
const ago = (min) => new Date(now - min * 60_000).toISOString();
/** One chat whose newest message is `dir`, `min` minutes old. */
async function chat(key, min, { co = "a", dir = "IN", status = "OPEN", agent = null, unread = 0 } = {}) {
  await client`insert into connect.contact (id, company_id, name, phone) values (${id(`ct-${key}`)}, ${id(co)}, ${`ZZTEST ${key}`}, ${id(`n-${key}`)})`;
  await client`insert into connect.conversation (id, channel_id, contact_id, status, assigned_agent_id, unread_count, last_message_at)
    values (${id(key)}, ${id(`ch-${co}`)}, ${id(`ct-${key}`)}, ${status}, ${agent && id(agent)}, ${unread}, ${ago(min)})`;
  await client`insert into connect.message (id, conversation_id, direction, body, created_at) values (${id(`m-${key}`)}, ${id(key)}, ${dir}, 'hello', ${ago(min)})`;
}

// 205 chats waiting one to four and a half hours: more than the list loads.
for (let i = 0; i < 205; i++) await chat(`fill-${i}`, 60 + i);
await chat("oldest", 10 * 24 * 60);
await chat("mine", 5 * 24 * 60, { agent: "agent", unread: 2 });
await chat("answered", 8 * 24 * 60, { dir: "OUT" });
await chat("fresh", 5);
await chat("closed", 20 * 24 * 60, { status: "CLOSED" });
await chat("elsewhere", 30 * 24 * 60, { co: "b" });
await client`insert into connect.conversation_tag (conversation_id, tag_id) values (${id("oldest")}, ${id("tag")})`;

await h.as("boss");
const first = await actions.fetchConversations(0);
check(first.items.length === 200 && first.hasMore, "the list holds 200 chats and there are more");
check(!first.items.some((c) => c.id === id("oldest")), "the longest wait is not among the loaded 200");
check(typeof actions.fetchOverdueChats === "function", "the Overdue tab has its own database read");
if (typeof actions.fetchOverdueChats !== "function") done("smoke-overdue-longest");

const NONE = { view: null, status: null, tag: null, starred: false, unread: false, bot: false, tagIds: [], agentId: "", deptId: "", msgType: "" };
const ask = (over = {}, limit = 200) => actions.fetchOverdueChats({ ...NONE, ...over }, limit);
const ids = (r) => r.items.map((c) => c.id);

const all = await ask();
check(all.total === 207, `every overdue chat is counted, and only those (got ${all.total})`);
check(all.items.length === 200, "one page of them");
check(ids(all)[0] === id("oldest") && ids(all)[1] === id("mine"), "longest wait first");
check(all.items.every((c, i) => !i || all.items[i - 1].waitingSince <= c.waitingSince), "in order of waiting");
for (const key of ["answered", "fresh", "closed", "elsewhere"]) check(!ids(all).includes(id(key)), `${key} is not overdue here`);
check((await ask({}, 400)).items.length === 207, "a larger page reaches the rest");

// An automatic welcome is the newest message of a chat whose customer still waits.
await chat("welcomed", 3 * 24 * 60);
await client`insert into connect.message (id, conversation_id, direction, body, is_bot, interactive_payload, created_at)
  values (${id("m-welcomed-auto")}, ${id("welcomed")}, 'OUT', 'We have your message', true, ${JSON.stringify({ kind: "auto_reply", which: "welcome" })}::text::jsonb, ${ago(3 * 24 * 60 - 1)})`;
const withWelcomed = await ask();
check(withWelcomed.total === 208 && ids(withWelcomed)[2] === id("welcomed"), `a welcomed customer is still overdue, in their place (got ${withWelcomed.total})`);
check(withWelcomed.items[2]?.waitingSince === ago(3 * 24 * 60) && withWelcomed.items[2]?.lastMessage === "We have your message", "waiting since they wrote, under the welcome they were sent");
await client`delete from connect.message where conversation_id = ${id("welcomed")}`;
await client`delete from connect.conversation where id = ${id("welcomed")}`;

check((await ask({ status: "CLOSED" })).total === 1, "the Closed list's overdue");
check((await ask({ status: "NONSENSE" })).total === 0, "an unknown status matches nothing");
check((await ask({ view: "unassigned" })).total === 206, "unassigned view");
check((await ask({ tag: id("tag") })).total === 1, "tag view");
check((await ask({ tagIds: [id("tag")] })).total === 1, "tag filter");
check((await ask({ unread: true })).total === 1, "unread filter");
check((await ask({ agentId: id("agent") })).total === 1, "agent filter");

// Who sees what is the list's own rule.
await h.as("agent");
const agentList = (await actions.fetchConversations(0)).items.map((c) => c.id);
const agentOverdue = await ask();
check(agentOverdue.total === 1 && ids(agentOverdue)[0] === id("mine"), `an agent sees only their own (got ${agentOverdue.total})`);
check(agentList.length === 1 && agentList[0] === id("mine"), "as on the list");
check((await ask({ view: "mine" })).total === 1, "assigned-to-me view");

await h.as("other");
const theirs = await ask();
check(theirs.total === 1 && ids(theirs)[0] === id("elsewhere"), "another company sees only its own");

h.jar.clear();
const nobody = await ask();
check(nobody.total === 0 && nobody.items.length === 0, "signed out sees nothing");

done("smoke-overdue-longest");
