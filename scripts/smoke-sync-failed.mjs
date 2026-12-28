// Real-Postgres smoke for "a customer's answer did not reach the ERP".
//
// Runs the REAL noticesSince and getAutomationEvents against a throwaway database,
// on connect.automation_run rows written by hand the way engine.ts logs a
// call_rest_api step: the flow's sender and the chat's agent are told, and when
// nobody who works here has the chat the approvers of the customer's company too,
// never anyone else; one notice per failed call, dated by the call and not by the
// run; the bell and the browser alert agree; a read that fails is not an empty
// answer; and the thread shows a line for the same calls. Then the REAL engine makes
// the call: the notice opens the chat the customer answered in, not a resolved one.
// LOCALHOST ONLY — it refuses any other DATABASE_URL.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-sync-failed.mjs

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
process.env.WHATSAPP_MODE = "DEMO"; // the engine below asks a question: never for real, whatever .dev.vars says

const { scriptDb } = await import("./_env.ts");
const { db, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });

const { noticesSince, clearSyncFailureCache } = await import("../src/lib/notifications.ts");
const { getAutomationEvents, getAutomationProgress } = await import("../src/lib/automation/progress.ts");
const { startRun, resumeRun } = await import("../src/lib/automation/engine.ts");
const { REST_ALLOWED_HOSTS } = await import("../src/lib/automation/rest.ts");

const CO = "smoke-sync-co", OTHER = "smoke-sync-co2";
// Who sent the flow, whose chat it is, a colleague with a chat of their own and one
// without, an approver, another company's approver, and somebody who sends from the ERP only.
const SENDER = "smoke-sync-sender", AGENT = "smoke-sync-agent", MATE = "smoke-sync-mate", PEER = "smoke-sync-peer", BOSS = "smoke-sync-boss", OUTSIDE = "smoke-sync-outside", ERPONLY = "smoke-sync-erponly";
// Two who no longer work here: removed in the ERP, and switched off in Connect.
const LEFT = "smoke-sync-left", OFF = "smoke-sync-off";
const chat = (i) => `smoke-sync-c${i}`;
const customer = (i) => `smoke-sync-ct${i}`;
const cleanup = async () => {
  await client`delete from connect.automation_run where contact_id like 'smoke-sync-%'`;
  await client`delete from connect.automation where company_id in ${client([CO, OTHER])}`;
  await client`delete from connect.message where conversation_id in (select id from connect.conversation where contact_id like 'smoke-sync-%')`;
  await client`delete from connect.conversation where contact_id like 'smoke-sync-%'`;
  await client`delete from connect.channel where company_id in ${client([CO, OTHER])}`;
  await client`delete from connect.contact where company_id in ${client([CO, OTHER])}`;
  await client`delete from connect.member where company_id in ${client([CO, OTHER])}`;
  await client`delete from connect.company where id in ${client([CO, OTHER])}`;
};
await cleanup();
await client`insert into connect.company (id, name, slug) values (${CO}, 'Smoke Sync Co', 'smoke-sync-co'), (${OTHER}, 'Smoke Sync Other', 'smoke-sync-co2')`;
await client`insert into connect.member (id, company_id, name, email, role) values
  (${SENDER}, ${CO}, 'Sender', 'sync-sender@smoke.test', 'AGENT'), (${AGENT}, ${CO}, 'Agent', 'sync-agent@smoke.test', 'AGENT'),
  (${MATE}, ${CO}, 'Mate', 'sync-mate@smoke.test', 'AGENT'), (${BOSS}, ${CO}, 'Boss', 'sync-boss@smoke.test', 'AGENT'),
  (${PEER}, ${CO}, 'Peer', 'sync-peer@smoke.test', 'AGENT'), (${ERPONLY}, ${CO}, 'Erp Only', 'sync-erponly@smoke.test', 'AGENT'),
  (${OUTSIDE}, ${OTHER}, 'Outside', 'sync-outside@smoke.test', 'AGENT')`;
await client`insert into connect.member (id, company_id, name, email, role, active, status) values
  (${LEFT}, ${CO}, 'Left', 'sync-left@smoke.test', 'AGENT', false, 'active'), (${OFF}, ${CO}, 'Off', 'sync-off@smoke.test', 'AGENT', true, 'disabled')`;
// Chats 1 and 3 are the agent's, 2 and 7 are nobody's, 4 is the colleague's, 6 is still with somebody switched off; customers 5 and 8 have no chat.
for (const i of [1, 2, 3, 4, 5, 6, 7, 8]) {
  await client`insert into connect.contact (id, company_id, name, phone) values (${customer(i)}, ${CO}, ${`Customer ${i}`}, ${`60110${i}`})`;
}
for (const [i, agent] of [[1, AGENT], [2, null], [3, AGENT], [4, MATE], [6, OFF], [7, null]]) {
  await client`insert into connect.conversation (id, channel_id, contact_id, status, assigned_agent_id) values (${chat(i)}, 'smoke-ch', ${customer(i)}, 'OPEN', ${agent})`;
}

const now = Date.now(), ago = (min) => new Date(now - min * 60_000).toISOString();
const DAY = 24 * 60;
const ERP = `https://${REST_ALLOWED_HOSTS[0]}/api/chat-callback`;
// What engine.ts logs for a call_rest_api step: here one that failed.
const call = (min, more = {}) => ({ node: "cb_confirm", type: "call_rest_api", method: "POST", url: ERP, ok: false, status: 500, response: "", at: ago(min), ...more });
const run = (id, contact, context, log, movedMin) => client`
  insert into connect.automation_run (id, automation_id, contact_id, status, context, log, created_at, updated_at)
  values (${`smoke-sync-${id}`}, 'smoke-sync-flow', ${contact}, 'completed', ${JSON.stringify(context)}::text::jsonb, ${JSON.stringify(log)}::text::jsonb, ${ago(5 * DAY)}, ${ago(movedMin)})`;

// r1: sent by a person, on the agent's chat; two answers did not reach the ERP.
await run("r1", customer(1), { conversationId: chat(1), sentByMemberId: SENDER }, [
  { node: "ask", type: "ask_buttons", awaiting: "button", at: ago(20) },
  call(6, { node: "cb_amend" }),
  call(3),
  { node: "thanks", type: "send_text", ok: true, at: ago(3) },
], 3);
// r2: nobody sent it, nobody has the chat, and the other system is not the ERP.
await run("r2", customer(2), { conversationId: chat(2), sentByMemberId: null }, [call(4, { url: "https://script.example.test/macros/s/abc/exec" })], 4);
// r3: nothing went wrong that anybody must put right.
await run("r3", customer(3), { conversationId: chat(3) }, [
  call(2, { ok: true, status: 200 }),
  call(2, { method: "GET" }),
  { node: "cb_confirm", type: "call_rest_api", skipped: "preview", at: ago(2) },
], 2);
// r4: failed four days ago; the run itself moved a minute ago. r8: failed over the weekend.
await run("r4", customer(4), { conversationId: chat(4) }, [call(4 * DAY), { node: "thanks", type: "send_text", ok: true, at: ago(1) }], 1);
await run("r8", customer(4), { conversationId: chat(4) }, [call(2 * DAY)], 2 * DAY);
// r5: the run never stopped to wait, so it does not know its chat.
await run("r5", customer(5), { sentByMemberId: SENDER }, [call(3)], 3);
// r7: sent by somebody who has left, on the chat of somebody switched off.
await run("r7", customer(6), { conversationId: chat(6), sentByMemberId: LEFT }, [call(7)], 7);
// r9: sent from the ERP by somebody who may never open Connect, on a chat nobody has.
await run("r9", customer(7), { conversationId: chat(7), sentByMemberId: ERPONLY }, [call(8)], 8);

// The syncFailed notices of one person. No query of noticesSince may fail here.
const told = async (who, { approver = false, inbox = true, all = true, since = ago(all ? DAY : 10), company = CO, fresh = true, onUnread = () => assert(false, `${who}: a notice query failed`) } = {}) => {
  if (fresh) clearSyncFailureCache();
  return (await noticesSince({ id: who, companyId: company, inbox }, new Date(since), { approver, all, onUnread })).filter((x) => x.kind === "syncFailed");
};
const where = (list) => list.map((x) => `${x.href.replace("/inbox/smoke-sync-", "")}@${x.at}`).join();
const people = [[SENDER, {}], [AGENT, {}], [ERPONLY, {}], [BOSS, { approver: true }], [MATE, {}], [PEER, {}], [OUTSIDE, { approver: true, company: OTHER }]];

try {
  // ── Who is told ──
  const sender = await told(SENDER);
  assert(where(sender) === `c1@${ago(3)},c1@${ago(6)}`, `whoever sent the flow is told of each failed call, the newest first (${where(sender)})`);
  assert(sender[0].title === "Check the ERP: Customer 1" && sender[0].name === "Customer 1" && sender[0].href === `/inbox/${chat(1)}`, "named after the customer, and it opens the chat");
  assert(sender[0].body === "Check the ERP and update it by hand: this customer's answer or change may not have been saved there", `it says what to do (${sender[0].body})`);
  assert(!/500|https?:|chat-callback/.test(sender.map((x) => x.title + x.body).join()), "no status code and no address in the words");
  const agent = await told(AGENT);
  assert(where(agent) === where(sender), `the chat's agent is told too, though a person sent the flow (${where(agent)})`);
  const boss = await told(BOSS, { approver: true });
  assert(where(boss) === `c2@${ago(4)},c6@${ago(7)},c7@${ago(8)}`, `nobody who works here has the chat: the approvers of the customer's company, and only for those (${where(boss)})`);
  assert(where(await told(ERPONLY)) === `c7@${ago(8)}`, "and whoever sent it all the same");
  assert((await told(BOSS, { approver: true, inbox: false })).length === 0, "an approver without the Inbox is not sent to a chat they cannot open");
  assert(boss[0].title === "Check the other system: Customer 2" && boss[0].body === "Check the other system and update it by hand: this customer's answer or change may not have reached it", "another system is not called the ERP");
  assert((await told(BOSS)).length === 0, "the same person without the right to approve is told nothing");
  assert((await told(PEER)).length === 0 && (await told(PEER, { all: false })).length === 0, "a colleague who neither sent it nor has the chat is told nothing");
  assert((await told(OUTSIDE, { approver: true, company: OTHER })).length === 0 && (await told(OUTSIDE, { approver: true, company: OTHER, all: false })).length === 0, "another company's approver is told nothing");

  // ── The bell and the browser alert: the same answer for the same minutes ──
  for (const [who, more] of people) {
    const bell = (await told(who, { ...more, all: true, since: ago(10) })).filter((x) => x.at > ago(10));
    const alert = await told(who, { ...more, all: false, since: ago(10) });
    assert(JSON.stringify(alert) === JSON.stringify(bell), `${who}: the browser alert and the bell agree (${where(alert)} / ${where(bell)})`);
  }

  // ── Once: dated by the call, not by when the run last moved ──
  assert(where(await told(SENDER, { all: false, since: ago(5) })) === `c1@${ago(3)}`, "a poll gets only the calls made since the poll before it");
  assert((await told(SENDER, { all: false, since: ago(2) })).length === 0, "so the next poll does not alert again");
  const weekend = await told(MATE);
  assert(where(weekend) === `c4@${ago(2 * DAY)}`, `the bell still has a failure of two days ago, but a run that moved a minute ago does not bring back its failure of four days ago (${where(weekend)})`);
  const old = await told(MATE, { since: ago(5 * DAY) });
  assert(where(old) === `c4@${ago(2 * DAY)},c4@${ago(4 * DAY)}`, `it is there for whoever looks that far back, at the time of the call (${where(old)})`);

  // ── The bell reads once a minute for everyone; a browser alert reads afresh ──
  assert((await told(SENDER)).length === 2, "the bell, read afresh");
  await run("r6", customer(1), { conversationId: chat(1), sentByMemberId: SENDER }, [call(0)], 0);
  assert(where(await told(SENDER, { all: false, fresh: false })) === `c1@${ago(0)},c1@${ago(3)},c1@${ago(6)}`, "a browser alert sees a new failure at once");
  assert((await told(SENDER, { fresh: false })).length === 2 && (await told(AGENT, { fresh: false })).length === 2, "the bell keeps its read for a minute, whoever asks");
  assert((await told(SENDER)).length === 3 && (await told(AGENT)).length === 3, "and shows the new one at its next read");

  // ── The thread: a line for the same calls ──
  const lines = async (i) => (await getAutomationEvents(customer(i), new Date(0))).filter((e) => e.kind === "sync_failed");
  const first = await lines(1);
  assert(first.map((e) => e.id).sort().join() === "smoke-sync-r1:1,smoke-sync-r1:2,smoke-sync-r6:0", `one line per failed call, named by its place in the run's log (${first.map((e) => e.id)})`);
  assert(first.every((e) => e.erp === true), "each says it was the ERP");
  assert(first.map((e) => e.at.toISOString()).sort().join() === (await told(SENDER)).map((x) => x.at).sort().join(), "the thread and the bell show the same moments");
  const second = await lines(2);
  assert(second.length === 1 && second[0].erp === false && second[0].at.toISOString() === ago(4), "another system: its own line, not the ERP's");
  assert((await lines(3)).length === 0, "no line for a call that worked, a GET that failed or a step skipped in a preview");
  const fourth = await lines(4);
  assert(fourth.map((e) => e.at.toISOString()).sort().join() === `${ago(4 * DAY)},${ago(2 * DAY)}`, "an old failure stays on the thread at its own time");
  // A long chat shows its newest messages only: the runs began five days ago, the oldest message on screen is ten minutes old.
  const late = await getAutomationEvents(customer(1), new Date(ago(10)));
  assert(late.filter((e) => e.kind === "sync_failed").length === 3, "a failure is on the thread however long ago its run began");
  assert(late.every((e) => e.at.toISOString() >= ago(10)) && !late.some((e) => e.kind === "started" || e.kind === "waiting_button"), `and nothing from before the oldest message (${late.map((e) => e.kind)})`);
  assert((await lines(5)).length === 1 && where(await told(SENDER)) === `c1@${ago(0)},c1@${ago(3)},c1@${ago(6)}`, "a run with no chat to open has its line, and no notice");

  // ── The engine makes the call: no address was ever filled in, so it fails without leaving this computer ──
  await client`insert into connect.channel (id, company_id, display_name, phone, mode) values ('smoke-sync-ch', ${CO}, 'Smoke Sync', '60100000009', 'DEMO')`;
  const node = (id, type, data = {}) => ({ id, type, position: { x: 0, y: 0 }, data });
  const flow = async (id, nodes) => {
    const edges = nodes.slice(1).map((to, i) => ({ id: `e${i}`, from: nodes[i].id, to: to.id, branch: nodes[i].type === "ask_buttons" ? "yes" : null }));
    await client`insert into connect.automation (id, company_id, channel_id, name, trigger_type, status, enabled, graph)
      values (${id}, ${CO}, 'smoke-sync-ch', ${id}, 'ACTION_CALLBACK', 'PUBLISHED', true, ${JSON.stringify({ nodes, edges })}::text::jsonb)`;
    return id;
  };
  const push = node("push", "call_rest_api", { method: "POST", url: "{callback_url}", body: "{}" });
  const asks = await flow("Smoke Sync Asks", [node("t", "trigger"), node("ask", "ask_buttons", { message: "Is the date fine?", buttons: [{ id: "yes", label: "Yes" }] }), push, node("bye", "end")]);
  const tells = await flow("Smoke Sync Tells", [node("t", "trigger"), push, node("bye", "end")]);
  const chatsNow = async () => (await client`select id, status from connect.conversation where contact_id = ${customer(8)} order by created_at`).map((c) => `${c.id}:${c.status}`);
  const heard = async () => (await told(BOSS, { approver: true })).filter((x) => x.name === "Customer 8");

  const asked = await startRun(asks, customer(8));
  const [first8] = await chatsNow();
  await client`update connect.conversation set status = 'CLOSED' where id = ${first8.split(":")[0]}`; // somebody pressed Resolve
  assert(await resumeRun(asked.id, { buttonId: "yes" }), "the customer taps Yes on the old question");
  const [, second8] = await chatsNow();
  const opened = await heard();
  assert(opened.length === 1 && opened[0].href === `/inbox/${second8?.split(":")[0]}`, `the notice opens the chat the tap is in, not the resolved one (${JSON.stringify(opened)} / ${await chatsNow()})`);
  assert(opened[0].title === "Check the ERP: Customer 8", "an ERP address that was never filled in is still the ERP");
  const card = await getAutomationProgress(customer(8));
  assert(card.steps.map((s) => `${s.id}:${s.state}`).join() === "t:done,ask:done,push:failed,bye:done" || card.steps.map((s) => `${s.id}:${s.state}`).join() === "t:done,ask:done,push:failed", `the Automation card marks the step (${JSON.stringify(card.steps)})`);
  assert(card.steps.find((s) => s.id === "push").label === "Sync back to ERP", "and names the ERP");
  await startRun(tells, customer(8));
  const both = await heard();
  assert(both.length === 2 && both.every((x) => x.href === opened[0].href), `a flow that makes the call before it waits for anything is heard too, in the open chat (${JSON.stringify(both)})`);

  // ── The card goes by the step's last call: whether it worked, and where it went ──
  const pushIn = async (id, ...log) => {
    await client`insert into connect.automation_run (id, automation_id, contact_id, status, context, log) values (${id}, ${asks}, ${id}, 'completed', '{}'::jsonb, ${JSON.stringify(log)}::text::jsonb)`;
    const step = (await getAutomationProgress(id)).steps.find((s) => s.id === "push");
    return `${step.state}: ${step.label}`;
  };
  const fell = (min) => call(min, { node: "push" }), went = (min) => call(min, { node: "push", ok: true, status: 200 });
  assert((await pushIn("smoke-sync-p1", fell(2), went(1))) === "done: Sync back to ERP", "a step that failed and then went through is done");
  assert((await pushIn("smoke-sync-p2", went(2), fell(1))) === "failed: Sync back to ERP", "one that went through and then failed is marked");
  assert((await pushIn("smoke-sync-p3", { ...fell(1), url: "https://script.example.test/macros/s/abc/exec" })) === "failed: Call another system", "an address that was filled in with another system's is named as the line on the thread names it");

  // ── A read that fails is not an empty answer ──
  const quiet = console.warn;
  console.warn = () => {};
  let unread = false;
  let bell, alerts;
  await client`alter table connect.automation_run rename to zz_smoke_sync_run`;
  try {
    bell = await told(SENDER, { onUnread: () => (unread = true) });
    alerts = await told(SENDER, { all: false, fresh: false, onUnread: () => {} });
  } finally {
    await client`alter table connect.zz_smoke_sync_run rename to automation_run`;
    console.warn = quiet;
  }
  assert(unread && bell.length === 0, "the bell learns that the read failed");
  assert(alerts.length === 0, "the browser alerts stay quiet");
  assert((await told(SENDER, { fresh: false })).length === 3, "the failed read was not kept: the next one shows them again");
} finally {
  await cleanup();
  await client.end();
}
console.log(`smoke-sync-failed: ${n} assertions passed`);
process.exit(0);
