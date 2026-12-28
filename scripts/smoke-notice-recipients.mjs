// Real-Postgres smoke for who a notice goes to (docs/ARCHITECTURE.md "Notices").
//
// Runs the REAL noticesSince against a throwaway database.
// LOCALHOST ONLY — it refuses any other DATABASE_URL.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-notice-recipients.mjs

import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };

const { scriptDb } = await import("./_env.ts");
const { db, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const { getDb } = await import("../src/db/client.ts");
const { ensureAccessTables } = await import("../src/db/ensure-access.ts");
const { ensureSettingsExtras } = await import("../src/db/ensure-settings-extras.ts");
await ensureAccessTables(getDb());
await ensureSettingsExtras(getDb());
const { noticesSince } = await import("../src/lib/notifications.ts");
const { myUnreadChats } = await import("../src/lib/chat-recipients.ts");

const CO = "zz-nr-co", OTHER = "zz-nr-other", DEPT = "zz-nr-dept", DEPT2 = "zz-nr-dept2";
const cleanup = async () => {
  await client`delete from connect.message where conversation_id like 'zz-nr-%'`;
  await client`delete from connect.conversation where id like 'zz-nr-%'`;
  await client`delete from connect.contact where company_id in (${CO}, ${OTHER})`;
  await client`delete from connect.member where company_id in (${CO}, ${OTHER})`;
  await client`delete from connect.department where id in (${DEPT}, ${DEPT2})`;
  await client`delete from connect.company where id in (${CO}, ${OTHER})`;
};
await cleanup();
await client`insert into connect.company (id, name, slug) values (${CO}, 'ZZ Co', 'zz-nr-co'), (${OTHER}, 'ZZ Other', 'zz-nr-other')`;
await client`insert into connect.department (id, company_id, name) values (${DEPT}, ${CO}, 'ZZ Delivery'), (${DEPT2}, ${CO}, 'ZZ Accounts')`;

// key → [role, department, company, has Inbox, sees every chat, manager, switched on]
const PEOPLE = {
  boss: ["MANAGER", null, CO, true, true, null, true],
  mgr: ["MANAGER", DEPT2, CO, true, false, null, true],
  agent: ["AGENT", DEPT, CO, true, false, "zz-nr-mgr", true],
  mate: ["AGENT", DEPT, CO, true, false, null, true],
  driver: ["DRIVER", DEPT, CO, true, false, null, true],
  noinbox: ["AGENT", DEPT, CO, false, false, null, true],
  off: ["AGENT", DEPT, CO, true, false, null, false],
  else: ["AGENT", DEPT2, CO, true, false, null, true],
  foreign: ["ADMIN", DEPT, OTHER, true, true, null, true],
};
const viewer = (k) => {
  const [role, departmentId, companyId, inbox, seeAll] = PEOPLE[k];
  return { id: `zz-nr-${k}`, companyId, role, departmentId, inbox, seeAll };
};
for (const [k, [role, dept, co, , , manager, active]] of Object.entries(PEOPLE)) {
  await client`insert into connect.member (id, company_id, name, email, role, department_id, manager_id, active)
    values (${`zz-nr-${k}`}, ${co}, ${`ZZ ${k}`}, ${`zz-nr-${k}@smoke.test`}, ${role}::"connect"."Role", ${dept}, ${manager}, ${active})`;
}
const approvers = new Set(["boss", "mgr", "foreign"]);
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

async function chat(key, { dept = null, agent = null, status = "OPEN", unread = 1 } = {}) {
  await client`insert into connect.contact (id, company_id, name, phone) values (${`zz-nr-ct-${key}`}, ${CO}, ${`Customer ${key}`}, ${`60zz${key}`})`;
  await client`insert into connect.conversation (id, channel_id, contact_id, status, assigned_agent_id, assigned_department_id, unread_count)
    values (${`zz-nr-${key}`}, 'zz-nr-ch', ${`zz-nr-ct-${key}`}, ${status}, ${agent ? `zz-nr-${agent}` : null}, ${dept}, ${unread})`;
}
let serial = 0;
async function say(key, minutesAgo, direction = "IN", { bot = false, body = "hello", payload = null } = {}) {
  await client`insert into connect.message (id, conversation_id, direction, status, body, is_bot, interactive_payload, created_at)
    values (${`zz-nr-m${++serial}`}, ${`zz-nr-${key}`}, ${direction}, 'SENT', ${body}, ${bot}, ${payload && JSON.stringify(payload)}::text::jsonb, ${ago(minutesAgo)})`;
  await client`update connect.conversation set last_message_at = greatest(coalesce(last_message_at, 'epoch'), ${ago(minutesAgo)}::timestamptz) where id = ${`zz-nr-${key}`}`;
}
const wipe = async () => {
  await client`delete from connect.message where conversation_id like 'zz-nr-%'`;
  await client`delete from connect.conversation where id like 'zz-nr-%'`;
  await client`delete from connect.contact where company_id = ${CO}`;
};

/** Which people the bell shows a notice of this kind about this chat. */
async function told(kind, key, minutes = 24 * 60, all = true) {
  const out = [];
  for (const who of Object.keys(PEOPLE)) {
    const notes = await noticesSince(viewer(who), new Date(Date.now() - minutes * 60_000), {
      approver: approvers.has(who), all, onUnread: () => assert(false, `${who}: a notice query failed`),
    });
    const mine = notes.filter((x) => x.kind === kind && x.href === `/inbox/zz-nr-${key}`);
    assert(mine.length <= 1, `${who} gets one ${kind} notice per chat`);
    if (mine.length) out.push(who);
  }
  return out.sort().join();
}

try {
  // ── A customer writes in a chat nobody has ──
  await chat("dept", { dept: DEPT });
  await chat("plain");
  await say("dept", 3, "IN", { body: "first" });
  await say("dept", 1, "IN", { body: "latest" });
  await say("plain", 1);
  assert((await told("newMessage", "dept")) === "agent,mate", "the chat's department is told: not a driver, someone without Inbox, a switched-off person, another department or company");
  assert((await told("newMessage", "plain")) === "boss", "no department: approvers who see every chat, of that company only");
  const [note] = (await noticesSince(viewer("mate"), new Date(Date.now() - 3600_000), { approver: false, all: true })).filter((x) => x.kind === "newMessage");
  assert(note.body === "latest", "one notice per chat, showing the latest message");
  await say("dept", 0, "OUT", { bot: true });
  assert((await told("newMessage", "dept")) === "agent,mate", "an automatic reply does not answer the chat");
  await say("dept", 0, "OUT");
  assert((await told("newMessage", "dept")) === "", "gone once somebody answers");
  await client`update connect.conversation set assigned_agent_id = 'zz-nr-else' where id = 'zz-nr-plain'`;
  assert((await told("newMessage", "plain")) === "else", "gone once somebody takes it: the assignee only");
  await wipe();

  // ── A chat past the reply time limit (SLA_MINUTES = 30) ──
  const late = async (key, opts, waited) => {
    await wipe();
    await chat(key, opts);
    await say(key, waited);
    return told("sla", key);
  };
  assert((await late("a", { agent: "agent", dept: DEPT }, 10)) === "", "inside the limit nobody is told");
  assert((await late("a", { agent: "agent", dept: DEPT }, 31)) === "agent", "at the limit: the assignee only");
  assert((await late("a", { agent: "agent", dept: DEPT }, 61)) === "agent,mgr", "at twice the limit: also the assignee's manager");
  await client`update connect.member set active = false where id = 'zz-nr-mgr'`;
  assert((await told("sla", "a")) === "agent", "a switched-off manager is not told");
  await client`update connect.member set active = true where id = 'zz-nr-mgr'`;
  assert((await late("u", { dept: DEPT }, 31)) === "agent,mate", "nobody's chat, at the limit: its department");
  assert((await late("u", { dept: DEPT }, 61)) === "agent,boss,mate", "at twice the limit: also the approvers of that company who may open it");
  assert((await late("p", {}, 31)) === "boss" && (await told("sla", "p")) === "boss", "no department: the approvers, once");
  await say("p", 30, "OUT", { bot: true, payload: { kind: "auto_reply", which: "welcome" } });
  assert((await told("sla", "p")) === "boss", "an automatic welcome is not an answer: the chat is still late");
  await say("p", 0, "OUT");
  assert((await told("sla", "p")) === "", "an answered chat is not late");
  await late("p", {}, 31);
  await say("p", 30, "OUT", { bot: true });
  assert((await told("sla", "p")) === "", "what a flow sends is an answer");
  // The browser alert fires as the chat crosses, not before and not again.
  await wipe();
  await chat("w", { agent: "agent" });
  await say("w", 61);
  assert((await told("sla", "w", 2, false)) === "mgr", "the alert at twice the limit reaches the manager; the assignee had theirs earlier");

  // ── The order of the bell, across kinds ──
  await wipe();
  await chat("late", { agent: "agent" });
  await say("late", 40); // passed the limit 10 minutes ago
  await chat("fresh", { agent: "agent" });
  await say("fresh", 2);
  for (const [key, days] of [["d2", 2], ["d5", 5]]) {
    await chat(key, { agent: "agent" });
    await say(key, days * 1440);
  }
  const bell = await noticesSince(viewer("agent"), new Date(Date.now() - 86_400_000), { approver: false, all: true });
  const order = bell.map((x) => `${x.kind}:${x.href.replace("/inbox/zz-nr-", "")}`).join();
  assert(order === "newMessage:fresh,sla:late,newMessage:late,noReply:d2,noReply:d5", `newest first whatever the kind (${order})`);
  assert(bell.every((x) => x.at === new Date(x.at).toISOString()), "every time has one form, so the bell can compare them");
  assert(bell[0].at > bell.find((x) => x.kind === "sla").at, "a message after a late chat is newer than what was seen: the red dot shows");
  assert(bell.find((x) => x.kind === "sla").since === bell.find((x) => x.kind === "newMessage" && x.href.endsWith("late")).at, "a waiting chat says when the customer wrote");
  // The number on the bell counts them all; a browser alert never shows more than 5.
  await wipe();
  for (let i = 0; i < 7; i++) {
    await chat(`many${i}`, i ? { agent: "agent" } : {});
    await say(`many${i}`, 2 * 1440 + i);
  }
  const waits = async (who, all) => (await noticesSince(viewer(who), new Date(Date.now() - (all ? 1440 : 1500) * 60_000), { approver: approvers.has(who), all })).filter((x) => x.kind === "noReply");
  assert((await waits("agent", true)).length === 6, "the bell lists every chat still waiting, not 5");
  assert((await waits("agent", true)).every((x) => x.note === undefined), "my own chats carry no note");
  assert((await waits("boss", true)).map((x) => x.note).join() === "Nobody has this chat", "a chat nobody has says so");
  await wipe();
  for (let i = 0; i < 7; i++) {
    await chat(`new${i}`, { agent: "agent" });
    await say(`new${i}`, 1);
  }
  const fresh = async (all) => (await noticesSince(viewer("agent"), new Date(Date.now() - 5 * 60_000), { approver: false, all })).length;
  assert((await fresh(true)) === 7 && (await fresh(false)) === 5, "7 new messages: all in the bell, 5 browser alerts");
  await wipe();

  // ── An access request, both steps ──
  await client`delete from connect.access_request where id like 'zz-nr-%'`;
  await client`insert into connect.access_request (id, company_id, name, email, department, status)
    values ('zz-nr-r1', ${CO}, 'ZZ Newcomer', 'zz-nr-new@smoke.test', 'ZZ Delivery', 'pending_manager')`;
  const requests = async (who, final) =>
    (await noticesSince(viewer(who), new Date(Date.now() - 3600_000), { approver: true, finalApprover: final, allRequests: final, all: true }))
      .filter((x) => x.href === "/settings/requests#request-zz-nr-r1");
  assert((await requests("mate", false)).length === 1, "step 1 reaches an approver of the department");
  await client`update connect.access_request set created_at = now() - interval '3 days' where id = 'zz-nr-r1'`;
  assert((await requests("mate", false)).length === 1, "the bell keeps a request until it is decided, however old");
  assert((await noticesSince(viewer("mate"), new Date(Date.now() - 3600_000), { approver: true })).every((x) => x.kind !== "accessRequest"), "the browser alert does not repeat an old one");
  await client`update connect.access_request set status = 'pending_final', manager_member_id = 'zz-nr-mate', manager_decided_at = now() where id = 'zz-nr-r1'`;
  const [waiting] = await requests("boss", true);
  assert(waiting?.body === "Waiting for your final approval", "step 2 reaches the final approver");
  assert((await requests("mate", true)).length === 0, "whoever approved step 1 is not told again");
  assert((await requests("agent", false)).length === 0, "someone who only does step 1 is not told of step 2");
  assert((await requests("off", true)).length === 0, "a switched-off person is not told");
  await client`update connect.access_request set status = 'approved' where id = 'zz-nr-r1'`;
  assert((await requests("boss", true)).length === 0, "decided: gone");

  // ── The number on Inbox ──
  await wipe();
  await chat("mine", { agent: "agent" });
  await chat("mates", { agent: "mate" });
  await chat("dept", { dept: DEPT });
  await chat("plain");
  await chat("read", { agent: "agent", unread: 0 });
  await chat("closed", { agent: "agent", status: "CLOSED" });
  const badge = (who) => myUnreadChats(getDb(), viewer(who), approvers.has(who));
  assert((await badge("agent")) === 2, "mine and my department's unclaimed, unread and open only");
  assert((await badge("mate")) === 2, "a teammate's chat is not mine");
  assert((await badge("boss")) === 1, "chats with no department count for the desk only, not the team's");
  assert((await badge("noinbox")) === 0 && (await badge("off")) === 0 && (await badge("driver")) === 0 && (await badge("foreign")) === 0, "no number for those a chat nobody has is not for");
} finally {
  await client`delete from connect.access_request where id like 'zz-nr-%'`;
  await cleanup();
  await client.end();
}
console.log(`smoke-notice-recipients: ${n} assertions passed`);
process.exit(0);
