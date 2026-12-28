// Pure smoke (no DB): the two groups of the notification bell (src/lib/notice-groups.ts).

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const { groupNotices, firstRows, waited, FIRST_ROWS } = await import("../src/lib/notice-groups.ts");

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const NOW = Date.parse("2026-12-26T14:00:00.000Z");
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const DAY = 1440;
const note = (kind, who, min, more = {}) => ({ kind, title: who, body: "", href: `/inbox/${who}`, at: ago(min), ...more });
const newestFirst = (list) => [...list].sort((a, b) => (a.at < b.at ? 1 : -1));
const names = (rows) => rows.map((r) => r.name).join();
// What lib/notifications.ts says of a customer's answer that did not reach the ERP.
const NOT_SAVED = "Check the ERP and update it by hand: this customer's answer or change may not have been saved there";

const items = newestFirst([
  note("newMessage", "mei", 4, { body: "Is my sofa coming?" }),
  note("newMessage", "lina", 41, { body: "Can I change the colour?" }),
  note("sla", "lina", 11, { since: ago(41) }),
  note("sla", "siti", 40, { since: ago(70), note: "Nobody has this chat" }),
  note("newMessage", "siti", 70, { body: "A scratch" }),
  note("noReply", "devi", 5 * DAY, { since: ago(6 * DAY) }),
  note("noReply", "azlan", DAY, { since: ago(2 * DAY) }),
  note("sla", "azlan", 1430, { since: ago(2 * DAY) }),
  note("noReply", "chong", 3 * DAY, { since: ago(4 * DAY) }),
  note("followUp", "tan", 2 * DAY, { body: "Reminder you set" }),
  note("failedSend", "wong", 25, { title: "Not delivered: wong", name: "wong", body: "131026 · Message undeliverable" }),
  note("failedSend", "wong", 30, { title: "Not delivered: wong", name: "wong", body: "131026 · Message undeliverable" }),
  note("syncFailed", "ravi", 50, { title: "Check the ERP: ravi", name: "ravi", body: NOT_SAVED }),
  note("syncFailed", "ravi", 55, { title: "Check the ERP: ravi", name: "ravi", body: NOT_SAVED }),
  note("newMessage", "wong", 20, { body: "Hello?" }),
  note("mention", "hafiz", 15, { href: "/internal/a", body: "@you" }),
  note("mention", "hafiz", 16, { href: "/internal/a", body: "@you again" }),
  note("brief", "Morning", 300, { href: "/settings/ai-connector?brief=1" }),
]);
const { todo, updates } = groupNotices(items);

assert(names(todo) === "devi,chong,azlan,siti,lina,tan,wong,ravi", `longest wait first, then reminders, then not delivered, then not saved in the ERP (${names(todo)})`);
assert(names(updates) === "mei,hafiz,hafiz,wong,Morning", `updates newest first (${names(updates)})`);
assert(todo.filter((r) => r.name === "lina").length === 1 && !updates.some((r) => r.name === "lina"), "a waiting chat is one row, not also a new message");
assert(todo.find((r) => r.name === "lina").text === "Can I change the colour?", "the waiting row shows the message");
assert(todo.find((r) => r.name === "siti").text === "Nobody has this chat · A scratch", "and that nobody has the chat");
assert(todo.find((r) => r.name === "wong").text === "This number may not be on WhatsApp", "Meta's code is said in words");
assert(updates.some((r) => r.name === "wong"), "a message in a chat with a failed send is not hidden");
// An answer that did not reach the ERP: its own kind, to do, one row a chat.
const notSaved = todo.filter((r) => r.kind === "sync");
assert(notSaved.length === 1 && notSaved[0].href === "/inbox/ravi" && notSaved[0].at === ago(50), "two answers of one chat that were not saved are one row, the newer one");
assert(notSaved[0].text === NOT_SAVED, "the row says what to do");
assert(!todo.some((r) => r.kind === "failed" && r.name === "ravi") && !updates.some((r) => r.name === "ravi"), "it is not a message that was not delivered, and not an update");
assert(new Set([...todo, ...updates].map((r) => r.key)).size === todo.length + updates.length, "every row has its own key");

assert(FIRST_ROWS === 6, "a group opens with 6 rows");
assert(names(firstRows(todo)) === "devi,chong,azlan,tan,wong,ravi", "6 rows, one of every kind, order kept");
assert(firstRows(todo.slice(0, 6)).length === 6 && firstRows(todo.slice(0, 2)).length === 2, "short lists are shown whole");
const crowd = Array.from({ length: 8 }, (_, i) => note("noReply", `c${i}`, (9 - i) * DAY, { since: ago((10 - i) * DAY) }));
assert(names(firstRows(groupNotices(newestFirst(crowd)).todo)) === "c0,c1,c2,c3,c4,c5", "one kind only: the 6 longest waits");
// Six kinds are to do: each keeps its place, however many chats are waiting.
const every = groupNotices(newestFirst([
  ...Array.from({ length: 4 }, (_, i) => note("noReply", `w${i}`, (9 - i) * DAY, { since: ago((10 - i) * DAY) })),
  note("followUp", "rem", 30),
  note("failedSend", "fail", 20),
  note("syncFailed", "sync", 15),
  note("accessRequest", "req", 10, { href: "/settings/requests#request-2" }),
  note("brief", "urgent", 5, { href: "/inbox", alert: true }),
])).todo;
assert(every.length === 9 && names(firstRows(every)) === "w0,rem,fail,sync,req,urgent", `with every kind to do, the first rows show one of each (${names(firstRows(every))})`);

const other = groupNotices(newestFirst([
  note("brief", "Customers are waiting", 5, { href: "/inbox", alert: true }),
  note("accessRequest", "new", 3 * DAY, { href: "/settings/requests#request-1", body: "ZZ Delivery" }),
  note("accessRequest", "ai one", 2 * DAY, { href: "/settings/ai-connector" }),
  note("accessRequest", "ai two", DAY, { href: "/settings/ai-connector" }),
  note("failedSend", "x", 9, { body: "999 · Something else" }),
  note("syncFailed", "y", 2, { title: "Check the other system: y", name: "y", body: "Check the other system" }),
]));
assert(names(other.todo) === "x,y,new,ai one,ai two,Customers are waiting" && other.updates.length === 0, `requests and urgent alerts are to do, after what was not saved (${names(other.todo)})`);
assert(other.todo[0].text === "999 · Something else", "an unknown code stays as Meta wrote it");
assert(other.todo[1].kind === "sync" && other.todo[1].text === "Check the other system", "an answer for another system than the ERP is the same kind, in its own words");
const none = groupNotices([]);
assert(none.todo.length === 0 && none.updates.length === 0, "nothing in, nothing out");

const w = (min) => { const x = waited(ago(min), NOW); return `${x.unit}${x.n}:${x.m}`; };
assert([w(-3), w(59), w(60), w(70), w(1439), w(1440), w(2879), w(2880)].join() === "m0:0,m59:0,h1:0,h1:10,h23:59,d11:0,d11:0,d2:0", "minutes, hours, one day, days");

console.log(`smoke-notice-groups: ${n} assertions passed`);
