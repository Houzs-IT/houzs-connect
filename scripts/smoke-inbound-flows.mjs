// Real-Postgres smoke for what a customer's message starts.
//
// Runs the REAL handleInboundMessage and engine, then the REAL WhatsApp webhook,
// against a throwaway database, with the seeded Delivery Lock graph on a company
// that has two numbers:
//   - the Lock runs on every message to its number, and only its "locked" reply
//     counts as an automation having taken the message (`taken`);
//   - a flow starts only for a message on its own number: a customer writing to
//     the after-sales number starts no delivery-number flow, and no empty
//     conversation is opened for them on the delivery number;
//   - the one flow that listens on every number is the STOP / START one, and it
//     answers in the chat the customer wrote in;
//   - a flow that asks a question and waits has taken the message;
//   - through the webhook: what no flow took gets the welcome, once and only from a
//     customer both sides have left quiet, and an owner who can open and answer it.
//     A welcomed customer is still waiting, on every list that says so; a reaction
//     gets an owner, but no reply and no flow;
//   - an assign step gives the chat to a person or department of its own company only;
//   - a flow reads the message that started it, whatever arrives in the meantime.
// LOCALHOST ONLY — it refuses any other DATABASE_URL, and WHATSAPP_MODE=LIVE.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-inbound-flows.mjs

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

// .dev.vars first (it may carry WHATSAPP_MODE), then the two refusals, before anything is touched.
const { scriptDb, loadDevVars } = await import("./_env.ts");
loadDevVars();
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
if ((process.env.WHATSAPP_MODE ?? "").trim().toUpperCase() === "LIVE") throw new Error("Refusing WHATSAPP_MODE=LIVE: this smoke never sends real WhatsApp messages.");
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };
// The webhook accepts an unsigned delivery only in DEMO with no app secret (lib/whatsapp/signature.ts).
// Emptied, not deleted: scriptDb reads .dev.vars again and would put a deleted one back.
process.env.WHATSAPP_MODE = "DEMO";
process.env.WHATSAPP_APP_SECRET = "";

const { db, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });

const { and, eq, inArray } = await import("drizzle-orm");
const { company, channel, contact, conversation, message, automation, automationRun, autoReply, autoAssign, member, department } = await import("../src/db/schema.ts");
const { ensureAutoReplyTable } = await import("../src/db/ensure-auto-reply.ts");
const { ensureAutoAssignTable } = await import("../src/db/ensure-auto-assign.ts");
const { ensureActivityLogTable } = await import("../src/db/ensure-activity-log.ts");
const { ensureAccessTables } = await import("../src/db/ensure-access.ts");
const { startRun } = await import("../src/lib/automation/engine.ts");
const { handleInboundMessage } = await import("../src/lib/automation/dispatch.ts");
const { deliveryLockFlow } = await import("../src/lib/automation/flows/deliveryLock.ts");
const { optInOutFlow } = await import("../src/lib/automation/flows/optInOut.ts");
const { waitingSince } = await import("../src/lib/waiting.ts");
const { maybeAutoReply } = await import("../src/lib/auto-reply/run.ts");
const { contactsWhere } = await import("../src/app/(app)/contacts/queries.ts");
const { liveNow, replyStats } = await import("../src/app/(app)/dashboard/queries.ts");
const { POST } = await import("../src/app/api/webhooks/whatsapp/route.ts");
for (const ensure of [ensureAutoReplyTable, ensureAutoAssignTable, ensureActivityLogTable, ensureAccessTables]) await ensure(db);

const SLUG = "smoke-inbound-co";
const OTHER_SLUG = "smoke-inbound-elsewhere";
// The numbers' Meta ids, which a delivery names; also how this smoke finds its own webhook_event rows.
const PN = { delivery: "smoke-inbound-pn-delivery", service: "smoke-inbound-pn-service" };
const cleanup = async () => {
  await client`delete from connect.webhook_event where source = 'whatsapp' and payload::text like '%smoke-inbound-pn-%'`;
  await client`delete from connect.member where company_id in (select id from connect.company where slug = ${OTHER_SLUG})`;
  await client`delete from connect.department where company_id in (select id from connect.company where slug = ${OTHER_SLUG})`;
  await db.delete(company).where(eq(company.slug, OTHER_SLUG));
  const co = await db.query.company.findFirst({ where: eq(company.slug, SLUG) });
  if (!co) return;
  for (const table of ["auto_reply", "auto_assign", "activity_log", "module_access", "member"]) {
    await client`delete from ${client(`connect.${table}`)} where company_id = ${co.id}`;
  }
  const autoIds = (await db.select({ id: automation.id }).from(automation).where(eq(automation.companyId, co.id))).map((r) => r.id);
  const contactIds = (await db.select({ id: contact.id }).from(contact).where(eq(contact.companyId, co.id))).map((r) => r.id);
  const convoIds = contactIds.length
    ? (await db.select({ id: conversation.id }).from(conversation).where(inArray(conversation.contactId, contactIds))).map((r) => r.id)
    : [];
  if (convoIds.length) await db.delete(message).where(inArray(message.conversationId, convoIds));
  if (contactIds.length) await db.delete(conversation).where(inArray(conversation.contactId, contactIds));
  if (autoIds.length) await db.delete(automationRun).where(inArray(automationRun.automationId, autoIds));
  await db.delete(automation).where(eq(automation.companyId, co.id));
  await db.delete(contact).where(eq(contact.companyId, co.id));
  await db.delete(channel).where(eq(channel.companyId, co.id));
  await db.delete(department).where(eq(department.companyId, co.id));
  await db.delete(company).where(eq(company.id, co.id));
};

try {
  await cleanup();
  const [co] = await db.insert(company).values({ name: "Smoke Inbound Co", slug: SLUG }).returning();
  const [delivery] = await db
    .insert(channel)
    .values({ companyId: co.id, displayName: "Smoke delivery line", phone: "60100000010", phoneNumberId: PN.delivery, mode: "DEMO", isDefault: true })
    .returning();
  const [service] = await db
    .insert(channel)
    .values({ companyId: co.id, displayName: "Smoke after-sales line", phone: "60100000011", phoneNumberId: PN.service, mode: "DEMO", isDefault: false })
    .returning();

  // The seeded Delivery Lock, as the seed inserts it once it is published: on the delivery number.
  const [lock] = await db
    .insert(automation)
    .values({
      companyId: co.id,
      channelId: delivery.id,
      name: deliveryLockFlow.name,
      description: "smoke-inbound-flows: the seeded Delivery Lock",
      triggerType: deliveryLockFlow.triggerType,
      triggerConfig: deliveryLockFlow.triggerConfig,
      status: "PUBLISHED",
      enabled: true,
      graph: deliveryLockFlow.build({}),
    })
    .returning();
  assert(lock.triggerType === "NEW_INCOMING_MESSAGE", "the Delivery Lock starts on a customer's message");

  // A customer and the conversation their message arrived in (the webhook opens it before the flows run).
  const customer = async (phone, name, channelId, attributes = {}) => {
    const [c] = await db.insert(contact).values({ companyId: co.id, phone, name, attributes }).returning();
    const [cv] = await db.insert(conversation).values({ channelId, contactId: c.id }).returning();
    return { id: c.id, conversationId: cv.id };
  };
  const runsOf = async (contactId, automationId) =>
    db
      .select()
      .from(automationRun)
      .where(and(eq(automationRun.contactId, contactId), eq(automationRun.automationId, automationId)))
      .orderBy(automationRun.createdAt);
  const logOf = (run) => (Array.isArray(run.log) ? run.log : []);
  const sentIn = async (conversationId) =>
    db.select().from(message).where(and(eq(message.conversationId, conversationId), eq(message.direction, "OUT")));
  const conversationsOn = async (channelId, contactId) =>
    (await db.select().from(conversation).where(and(eq(conversation.channelId, channelId), eq(conversation.contactId, contactId)))).length;

  // ── 1. The Lock runs on every message; only its reply takes the message ──
  const a = await customer("60111112001", "Smoke Inbound A", delivery.id);

  const plain = await handleInboundMessage(a.id, { text: "hello, is my sofa ready?" }, delivery.id);
  assert(
    plain.resumed === 0 && plain.started === 1 && plain.taken === 0,
    `an ordinary message starts the Lock, which takes nothing, got ${JSON.stringify(plain)}`
  );
  let lockRuns = await runsOf(a.id, lock.id);
  assert(lockRuns.length === 1 && lockRuns[0].status === "completed", `the Lock ran once and finished, got ${lockRuns.map((r) => r.status)}`);
  assert(logOf(lockRuns[0]).length === 0, `nothing matched, so nothing is logged, got ${JSON.stringify(lockRuns[0].log)}`);
  assert((await sentIn(a.conversationId)).length === 0, "and the customer was sent nothing");

  // The delivery flow writes button_status=Confirm when the customer confirms.
  await db.update(contact).set({ attributes: { button_status: "Confirm" } }).where(eq(contact.id, a.id));
  const afterConfirm = await handleInboundMessage(a.id, { text: "thank you" }, delivery.id);
  assert(
    afterConfirm.started === 1 && afterConfirm.taken === 0,
    `a confirmed customer's ordinary message is still not taken, got ${JSON.stringify(afterConfirm)}`
  );
  lockRuns = await runsOf(a.id, lock.id);
  const checked = logOf(lockRuns[1]);
  assert(
    lockRuns.length === 2 && lockRuns[1].status === "completed" && checked.length === 1 && checked[0].type === "criteria_router",
    `that run only checked a condition, got ${JSON.stringify(lockRuns[1]?.log)}`
  );
  assert((await sentIn(a.conversationId)).length === 0, "and still sent nothing");

  // A late tap on the old message's Amend button: the one case the Lock answers.
  const lateAmend = await handleInboundMessage(a.id, { buttonId: "Amend Date" }, delivery.id);
  assert(
    lateAmend.resumed === 0 && lateAmend.started === 1 && lateAmend.taken === 1,
    `a late Amend tap is taken by the Lock, got ${JSON.stringify(lateAmend)}`
  );
  const lockedReply = await sentIn(a.conversationId);
  assert(
    lockedReply.length === 1 && String(lockedReply[0].body).includes("already confirmed and locked in"),
    `the locked message went out once, on the delivery conversation, got ${JSON.stringify(lockedReply.map((m) => m.body))}`
  );
  lockRuns = await runsOf(a.id, lock.id);
  assert(logOf(lockRuns[2]).some((e) => e.type === "send_text"), "and the run's log shows the send");

  // ── 2. A flow starts only for a message on its own number ──
  const b = await customer("60111112002", "Smoke Inbound B", service.id, { button_status: "Confirm" });
  const onService = await handleInboundMessage(b.id, { text: "about my service visit" }, service.id);
  assert(
    onService.resumed === 0 && onService.started === 0 && onService.taken === 0,
    `a message on the after-sales number starts no delivery-number flow, got ${JSON.stringify(onService)}`
  );
  assert((await runsOf(b.id, lock.id)).length === 0, "the delivery number's Lock did not run for it");
  assert((await conversationsOn(delivery.id, b.id)) === 0, "and no empty conversation was opened on the delivery number");

  const serviceAmend = await handleInboundMessage(b.id, { buttonId: "Amend Date" }, service.id);
  assert(serviceAmend.started === 0 && serviceAmend.taken === 0, `not for a late Amend tap either, got ${JSON.stringify(serviceAmend)}`);
  assert((await conversationsOn(delivery.id, b.id)) === 0 && (await sentIn(b.conversationId)).length === 0, "nothing is sent from either number");

  // ── 3. A flow that asks and waits has taken the message ──
  const [menu] = await db
    .insert(automation)
    .values({
      companyId: co.id,
      channelId: service.id,
      name: "Smoke after-sales menu",
      description: "smoke-inbound-flows: asks a question on the after-sales number",
      triggerType: "NEW_INCOMING_MESSAGE",
      triggerConfig: { event: "new_message" },
      status: "PUBLISHED",
      enabled: true,
      graph: {
        nodes: [
          { id: "trigger", type: "trigger", x: 40, y: 200, data: {} },
          {
            id: "ask",
            type: "ask_buttons",
            x: 260,
            y: 200,
            data: { message: "How can we help?", buttons: [{ id: "visit", label: "My visit" }, { id: "other", label: "Something else" }] },
          },
          { id: "end", type: "end", x: 480, y: 200, data: {} },
        ],
        edges: [
          { from: "trigger", to: "ask" },
          { from: "ask", to: "end", branch: "visit" },
          { from: "ask", to: "end", branch: "default" },
        ],
      },
    })
    .returning();
  const asked = await handleInboundMessage(b.id, { text: "hello again" }, service.id);
  assert(asked.started === 1 && asked.taken === 1, `the after-sales number's own flow starts and holds the conversation, got ${JSON.stringify(asked)}`);
  const menuRuns = await runsOf(b.id, menu.id);
  assert(menuRuns.length === 1 && menuRuns[0].status === "waiting", `it is waiting for the answer, got ${menuRuns.map((r) => r.status)}`);
  assert((await sentIn(b.conversationId)).length === 1, "its question went out on the after-sales conversation");
  assert((await runsOf(b.id, lock.id)).length === 0 && (await conversationsOn(delivery.id, b.id)) === 0, "and the delivery number is still untouched");

  // The other way round: a message on the delivery number does not start the after-sales flow.
  const backOnDelivery = await handleInboundMessage(a.id, { text: "one more question" }, delivery.id);
  assert(backOnDelivery.started === 1 && backOnDelivery.taken === 0, `only the Lock, and it takes nothing, got ${JSON.stringify(backOnDelivery)}`);
  assert((await runsOf(a.id, menu.id)).length === 0 && (await conversationsOn(service.id, a.id)) === 0, "the after-sales flow did not run for a delivery-number message");

  // ── 4. A caller with no number in hand (a script) still gets every flow of the company ──
  const c = await customer("60111112003", "Smoke Inbound C", delivery.id);
  const anyNumber = await handleInboundMessage(c.id, { text: "hi" }, null);
  assert(
    anyNumber.started === 2 && anyNumber.taken === 1,
    `with no number given both flows start, and only the one that asked has taken it, got ${JSON.stringify(anyNumber)}`
  );

  // ── 4b. An assign step gives a chat to its own company's person and department only ──
  const [elsewhere] = await db.insert(company).values({ name: "Smoke Elsewhere", slug: OTHER_SLUG }).returning();
  const [mate, stranger] = await db.insert(member).values([co, elsewhere].map((x, i) => ({ companyId: x.id, name: `Smoke person ${i}`, email: `smoke-inbound-assign-${i}@smoke.test` }))).returning();
  const [team, strangeTeam] = await db.insert(department).values([co, elsewhere].map((x, i) => ({ companyId: x.id, name: `Smoke team ${i}` }))).returning();
  const [giver] = await db
    .insert(automation)
    .values({ companyId: co.id, channelId: delivery.id, name: "Smoke assign", triggerType: "NEW_INCOMING_MESSAGE", status: "DRAFT", enabled: false, graph: { nodes: [], edges: [] } })
    .returning();
  const assigning = async (i, data) => {
    const who = await customer(`6011111204${i}`, `Smoke Assign ${i}`, delivery.id);
    const graph = {
      nodes: [{ id: "trigger", type: "trigger", x: 0, y: 0, data: {} }, { id: "give", type: "assign", x: 0, y: 0, data }, { id: "after", type: "send_text", x: 0, y: 0, data: { message: "Smoke after assign" } }],
      edges: [{ from: "trigger", to: "give" }, { from: "give", to: "after" }],
    };
    await db.update(automation).set({ graph }).where(eq(automation.id, giver.id));
    await startRun(giver.id, who.id, { channelId: delivery.id });
    const [run] = await runsOf(who.id, giver.id);
    const cv = await db.query.conversation.findFirst({ where: eq(conversation.id, who.conversationId) });
    assert(run.status === "completed" && (await sentIn(who.conversationId)).length === 1, `the flow goes on after the assign step, got ${run.status}`);
    return { person: cv.assignedAgentId, team: cv.assignedDepartmentId, skipped: logOf(run).find((e) => e.type === "assign")?.skipped ?? null };
  };
  const both = await assigning(0, { memberId: mate.id, departmentId: team.id });
  assert(both.person === mate.id && both.team === team.id && !both.skipped, `its own person and department are given the chat, got ${JSON.stringify(both)}`);
  const onlyTeam = await assigning(1, { memberId: "", departmentId: team.id });
  assert(onlyTeam.person === null && onlyTeam.team === team.id && !onlyTeam.skipped, `a department alone, with no person picked, got ${JSON.stringify(onlyTeam)}`);
  for (const [i, data, words] of [
    [2, { memberId: stranger.id }, "the person is not in this chat's company"],
    [3, { departmentId: strangeTeam.id }, "the department is not in this chat's company"],
    [4, { memberId: mate.id, departmentId: strangeTeam.id }, "the department is not in this chat's company"],
    [5, { memberId: "smoke-inbound-nobody" }, "the person is not in this chat's company"],
  ]) {
    const r = await assigning(i, data);
    assert(r.person === null && r.team === null && r.skipped?.startsWith(words), `another company's is skipped and the log says so, got ${JSON.stringify(r)}`);
  }
  await db.delete(automationRun).where(eq(automationRun.automationId, giver.id));
  await db.delete(automation).where(eq(automation.id, giver.id));
  await client`update connect.conversation set assigned_agent_id = null, assigned_department_id = null where assigned_department_id = ${team.id}`;
  await db.delete(member).where(eq(member.id, mate.id));

  // ── 5. Through the webhook, as Meta delivers it: the welcome and the owner ──
  const WELCOME = "Smoke welcome: we have your message.";
  await db.insert(autoReply).values({ companyId: co.id, welcomeEnabled: true, welcomeText: WELCOME, welcomeAfterHours: 24 });
  await db.insert(autoAssign).values({ companyId: co.id, enabled: true });
  // Nobody holds a chat, so the lowest id would be picked first. Only the desk, the
  // last of them, can open a chat nobody has and answer it.
  const DESK = "smoke-inbound-z-desk";
  for (const [id, name, role, seen] of [
    ["smoke-inbound-a-newcomer", "Smoke Newcomer", "AGENT", false], // has never signed in to Connect
    ["smoke-inbound-b-driver", "Smoke Driver", "DRIVER", true], // opens only the chats given to them
    ["smoke-inbound-c-viewer", "Smoke Viewer", "VIEWER", true], // may not reply to customers
    ["smoke-inbound-d-accounts", "Smoke Accounts", "AGENT", true], // has no Inbox (below)
    [DESK, "Smoke Desk", "AGENT", true],
  ]) {
    await client`insert into connect.member (id, company_id, name, email, role) values (${id}, ${co.id}, ${name}, ${`${id}@smoke.test`}, ${role}::"connect"."Role")`;
    if (seen) await client`update connect.member set last_seen_at = now() - interval '3 days' where id = ${id}`;
  }
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${co.id}, 'smoke-inbound-d-accounts@smoke.test', 'inbox', false)`;

  let deliveries = 0;
  const arrives = async (line, phone, what) => {
    const id = `wamid.smoke-inbound-${++deliveries}`;
    const value = { metadata: { phone_number_id: PN[line] }, contacts: [{ wa_id: phone, profile: { name: "Smoke" } }], messages: [{ from: phone, id, ...what }] };
    const res = await POST(new Request("http://localhost/api/webhooks/whatsapp", { method: "POST", body: JSON.stringify({ entry: [{ changes: [{ field: "messages", value }] }] }) }));
    const [event] = await client`select event_type from connect.webhook_event where source = 'whatsapp' and payload::text like ${`%"${id}"%`}`;
    assert(res.status === 200 && event?.event_type === "handled:1-message(s)", `the webhook handled the message, got ${res.status} ${event?.event_type}`);
  };
  const says = (body) => ({ type: "text", text: { body } });
  const taps = (label) => ({ type: "button", button: { payload: label, text: label } });
  const chatsOf = (channelId, phone) => client`
    select cv.id, cv.assigned_agent_id as owner from connect.conversation cv join connect.contact ct on ct.id = cv.contact_id
    where ct.company_id = ${co.id} and ct.phone = ${phone} and cv.channel_id = ${channelId}`;
  /** The one chat of this customer on this number: what was sent in it, oldest first, and who has it. */
  const chatOf = async (channelId, phone) => {
    const chats = await chatsOf(channelId, phone);
    assert(chats.length === 1, `one chat on that number, got ${chats.length}`);
    const sent = await client`select body from connect.message where conversation_id = ${chats[0].id} and direction = 'OUT' order by created_at`;
    return { id: chats[0].id, owner: chats[0].owner, sent: sent.map((m) => m.body) };
  };
  const wrote = (conversationId, direction, hoursAgo, more = {}) =>
    db.insert(message).values({ conversationId, direction, body: "Smoke earlier message", createdAt: new Date(Date.now() - hoursAgo * 3600_000), ...more });
  const isWaiting = async (conversationId) =>
    (await db.query.conversation.findFirst({ where: eq(conversation.id, conversationId), columns: { id: true }, extras: { since: waitingSince(conversation.id).as("since") } })).since !== null;

  // A new customer on the delivery number, where the Lock runs on every message.
  await arrives("delivery", "60111112011", says("are you open on Sunday?"));
  let chat = await chatOf(delivery.id, "60111112011");
  assert(chat.sent.join() === WELCOME, `the Lock ran and took nothing: the customer is welcomed, got ${JSON.stringify(chat.sent)}`);
  assert(chat.owner === DESK, `the chat goes to the one person who can open it and answer, got ${chat.owner}`);
  assert(await isWaiting(chat.id), "the welcome is not an answer: the customer is still waiting");
  const waitingContacts = await db.select({ phone: contact.phone }).from(contact).where(contactsWhere(co.id, { segment: "waiting" }));
  assert(waitingContacts.some((c) => c.phone === "60111112011"), "Contacts lists them under Waiting on reply");
  assert(JSON.stringify((await liveNow(co.id)).waiting).includes(chat.id), "and so does the dashboard");
  const replied = async () => (await replyStats(co.id, new Date(Date.now() - 3600_000))).answered;
  const answeredBefore = await replied();
  const [assigned] = await client`select detail from connect.activity_log where company_id = ${co.id} and entity_id = ${chat.id} and action = 'assigned'`;
  assert(assigned?.detail?.to === "Smoke Desk" && assigned.detail.by === "auto", `the activity log names who got it, got ${JSON.stringify(assigned?.detail)}`);
  await arrives("delivery", "60111112011", says("hello?"));
  assert((await chatOf(delivery.id, "60111112011")).sent.length === 1, "and is welcomed once");
  await wrote(chat.id, "OUT", -0.01, { isBot: false });
  assert((await replied()) === answeredBefore + 1, "the reply rate counts the customer once a colleague answers, not from the welcome on");

  // A late Amend tap: the Lock's own reply, and nothing on top of it.
  await customer("60111112012", "Smoke Inbound L", delivery.id, { button_status: "Confirm" });
  await arrives("delivery", "60111112012", taps("Amend Date"));
  chat = await chatOf(delivery.id, "60111112012");
  assert(chat.sent.length === 1 && chat.sent[0].includes("already confirmed and locked in"), `only the locked message, no welcome, got ${JSON.stringify(chat.sent)}`);
  assert(chat.owner === null && !(await isWaiting(chat.id)), "the Lock answered: no owner is given, and the customer is not waiting");

  // In the middle of a conversation with a colleague: an owner, no greeting.
  const talking = await customer("60111112013", "Smoke Inbound T", delivery.id);
  await wrote(talking.conversationId, "IN", 30);
  await wrote(talking.conversationId, "OUT", 1, { isBot: false });
  await arrives("delivery", "60111112013", says("yes, that works"));
  chat = await chatOf(delivery.id, "60111112013");
  assert(chat.sent.length === 1 && chat.owner === DESK, `a colleague wrote an hour ago: no welcome, but an owner, got ${JSON.stringify(chat)}`);

  // Quiet on both sides for two days; what failed an hour ago never reached them.
  const back = await customer("60111112014", "Smoke Inbound Q", delivery.id);
  await wrote(back.conversationId, "IN", 50);
  await wrote(back.conversationId, "OUT", 49, { isBot: false });
  await wrote(back.conversationId, "OUT", 1, { status: "FAILED" });
  await arrives("delivery", "60111112014", says("hi, me again"));
  chat = await chatOf(delivery.id, "60111112014");
  assert(chat.sent.length === 3 && chat.sent[2] === WELCOME, `back after two quiet days: welcomed again, got ${JSON.stringify(chat.sent)}`);

  // Somebody answered an hour ago and pressed Resolve: the next message opens a new chat, not a new customer.
  const resolved = await customer("60111112018", "Smoke Inbound R", delivery.id);
  await wrote(resolved.conversationId, "IN", 2);
  await wrote(resolved.conversationId, "OUT", 1, { isBot: false });
  await db.update(conversation).set({ status: "CLOSED" }).where(eq(conversation.id, resolved.conversationId));
  await arrives("delivery", "60111112018", says("thanks, one more thing"));
  const reopened = (await chatsOf(delivery.id, "60111112018")).filter((c) => c.id !== resolved.conversationId);
  assert(reopened.length === 1 && reopened[0].owner === DESK, `the message opened a new chat with an owner, got ${JSON.stringify(reopened)}`);
  assert((await sentIn(reopened[0].id)).length === 0, "and no welcome: they wrote two hours ago");

  // Two messages sent together: the second is saved before the first is looked at.
  const twice = await customer("60111112019", "Smoke Inbound 2", delivery.id);
  await wrote(twice.conversationId, "IN", -0.01);
  await arrives("delivery", "60111112019", says("hello"));
  assert((await chatOf(delivery.id, "60111112019")).sent.join() === WELCOME, "the first of the two still found the chat quiet");

  // A thumbs-up on something we sent days ago is nobody writing in, so nothing answers
  // it. It can be the customer's own answer, so somebody gets the chat.
  const thumbsUp = { type: "reaction", reaction: { message_id: "wamid.smoke-inbound-old", emoji: "\u{1F44D}" } };
  const liked = await customer("60111112020", "Smoke Inbound U", delivery.id);
  await wrote(liked.conversationId, "OUT", 70);
  await arrives("delivery", "60111112020", thumbsUp);
  chat = await chatOf(delivery.id, "60111112020");
  assert(chat.sent.length === 1 && chat.owner === DESK, `a reaction gets no welcome, but an owner, got ${JSON.stringify(chat)}`);
  assert((await runsOf(liked.id, lock.id)).length === 0, "and starts no flow");
  await arrives("delivery", "60111112020", says("what time will you come?"));
  chat = await chatOf(delivery.id, "60111112020");
  assert(chat.sent.length === 2 && chat.sent[1] === WELCOME, `their first words after it are welcomed: the thumbs-up did not use that up, got ${JSON.stringify(chat.sent)}`);
  await arrives("service", "60111112025", thumbsUp);
  assert((await chatOf(service.id, "60111112025")).sent.length === 0, "not the after-sales menu either, which asks everybody who writes");

  // WhatsApp refuses the welcome (an expired token): the customer got nothing and is still waiting.
  const refused = await customer("60111112026", "Smoke Inbound F", delivery.id);
  const [unheard] = await wrote(refused.conversationId, "IN", 0).returning();
  const kept = { fetch: globalThis.fetch, env: ["WHATSAPP_MODE", "WHATSAPP_TOKEN", "WHATSAPP_PHONE_NUMBER_ID"].map((k) => [k, process.env[k] ?? ""]) };
  globalThis.fetch = async () => Response.json({ error: { message: "Smoke: the token has expired" } }, { status: 401 }); // before LIVE: nothing can leave this machine
  Object.assign(process.env, { WHATSAPP_MODE: "LIVE", WHATSAPP_TOKEN: "smoke", WHATSAPP_PHONE_NUMBER_ID: "smoke" });
  try {
    await maybeAutoReply(db, { conversationId: refused.conversationId, companyId: co.id, inboundMessageId: unheard.id });
  } finally {
    Object.assign(process.env, Object.fromEntries(kept.env));
    globalThis.fetch = kept.fetch;
  }
  const [failed] = await sentIn(refused.conversationId);
  assert(failed?.body === WELCOME && failed.status === "FAILED" && failed.interactivePayload.kind === "send_error", `the welcome was tried and refused, got ${JSON.stringify(failed)}`);
  assert(await isWaiting(refused.conversationId), "a refused welcome is not an answer either");

  // The after-sales number: its own flow asks and holds the chat; words typed instead of a tap need a person.
  await arrives("service", "60111112015", says("my sofa leg is loose"));
  chat = await chatOf(service.id, "60111112015");
  assert(chat.sent.join() === "How can we help?" && chat.owner === null, `the flow asked its question: no welcome, no owner, got ${JSON.stringify(chat)}`);
  await arrives("service", "60111112015", says("it broke yesterday"));
  chat = await chatOf(service.id, "60111112015");
  assert(chat.sent.join() === "How can we help?" && chat.owner === DESK, `typed instead of tapped: no welcome under the question, but an owner, got ${JSON.stringify(chat)}`);
  await arrives("service", "60111112021", says("hi"));
  await arrives("service", "60111112021", taps("visit"));
  chat = await chatOf(service.id, "60111112021");
  assert(chat.sent.join() === "How can we help?" && chat.owner === null, `tapped: the waiting flow took the answer, no owner, got ${JSON.stringify(chat)}`);

  // With no flow on it, the welcome and the owner come from the number they wrote to.
  await db.update(automation).set({ enabled: false }).where(eq(automation.id, menu.id));
  await arrives("service", "60111112016", says("hello"));
  chat = await chatOf(service.id, "60111112016");
  assert(chat.sent.join() === WELCOME && chat.owner === DESK, `welcomed and owned on the after-sales number, got ${JSON.stringify(chat)}`);
  assert((await chatsOf(delivery.id, "60111112015")).length === 0 && (await chatsOf(delivery.id, "60111112016")).length === 0, "and neither has a chat on the delivery number");

  // STOP: one flow, bound to the delivery number, heard on the other one and answered there.
  const [consent] = await db
    .insert(automation)
    .values({
      companyId: co.id,
      channelId: delivery.id,
      name: optInOutFlow.name,
      description: "smoke-inbound-flows: the seeded Opt In Opt Out",
      triggerType: optInOutFlow.triggerType,
      triggerConfig: optInOutFlow.triggerConfig,
      status: "PUBLISHED",
      enabled: true,
      graph: optInOutFlow.build({}),
    })
    .returning();
  const optedIn = async (phone) => (await client`select marketing_opt_in as yes from connect.contact where company_id = ${co.id} and phone = ${phone}`)[0].yes;
  await arrives("service", "60111112022", says("STOP"));
  chat = await chatOf(service.id, "60111112022");
  assert((await optedIn("60111112022")) === false, "STOP on the after-sales number switches marketing off");
  assert(chat.sent.length === 1 && chat.sent[0].includes("unsubscribed") && chat.owner === null, `answered in that chat, with no welcome on top, got ${JSON.stringify(chat)}`);
  await arrives("service", "60111112022", { type: "location", location: { latitude: 3.1, longitude: 101.6 } });
  chat = await chatOf(service.id, "60111112022");
  assert(chat.sent.length === 1 && chat.owner === DESK, `a message without words after STOP is not STOP again: no second confirmation, and an owner, got ${JSON.stringify(chat)}`);
  await arrives("service", "60111112022", says("start"));
  assert((await optedIn("60111112022")) === true, "START switches it on again");
  assert((await chatsOf(delivery.id, "60111112022")).length === 0, "and no chat was opened on the delivery number");
  // A phone that was offline sends STOP and a thumbs-up together: two deliveries, handled side by side.
  await customer("60111112028", "Smoke Inbound S", service.id);
  await Promise.all([arrives("service", "60111112028", says("STOP")), arrives("service", "60111112028", thumbsUp)]);
  assert((await optedIn("60111112028")) === false, "STOP is heard although another message came with it");
  // The other way round: the flow is still at work on the message before the STOP.
  const typing = await customer("60111112029", "Smoke Inbound T", service.id);
  await db.insert(automationRun).values({ automationId: consent.id, contactId: typing.id, status: "running", log: [], context: {} });
  await arrives("service", "60111112029", says("STOP"));
  assert((await optedIn("60111112029")) === false, "STOP is heard while the flow is still busy with the message before it");
  await db.update(automation).set({ enabled: false }).where(eq(automation.id, consent.id));

  // A consent flow that asks first and hands over to another flow: the number the customer
  // wrote to is kept across the wait and the jump, although both flows belong to the other one.
  const ours = { companyId: co.id, channelId: delivery.id, description: "smoke-inbound-flows", status: "PUBLISHED", enabled: true };
  const line = (...nodes) => ({ nodes: nodes.map((node, i) => ({ x: 40 + i * 220, y: 200, data: {}, ...node })), edges: nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id, branch: nodes[i].data?.buttons?.[0].id })) });
  const [goodbye] = await db
    .insert(automation)
    .values({ ...ours, name: "Smoke goodbye", triggerType: "MANUAL", graph: line({ id: "trigger", type: "trigger" }, { id: "bye", type: "send_text", data: { message: "No more updates from us." } }) })
    .returning();
  const [asksFirst] = await db
    .insert(automation)
    .values({
      ...ours,
      name: "Smoke consent that asks",
      triggerType: "NEW_INCOMING_MESSAGE",
      graph: line(
        { id: "trigger", type: "trigger" },
        { id: "sure", type: "ask_buttons", data: { message: "Stop all updates?", buttons: [{ id: "yes", label: "Yes" }] } },
        { id: "out", type: "opt_out" },
        { id: "jump", type: "jump_to_automation", data: { targetAutomationId: goodbye.id } }
      ),
    })
    .returning();
  await arrives("service", "60111112027", says("no more please"));
  await arrives("service", "60111112027", taps("yes"));
  chat = await chatOf(service.id, "60111112027");
  assert(chat.sent.join(" | ") === "Stop all updates? | No more updates from us.", `asked and confirmed in the chat the customer wrote in, got ${JSON.stringify(chat.sent)}`);
  assert((await optedIn("60111112027")) === false && (await chatsOf(delivery.id, "60111112027")).length === 0, "opted out, with no chat on the flows' own number");
  await db.update(automation).set({ enabled: false }).where(inArray(automation.id, [goodbye.id, asksFirst.id]));

  // Nobody who could open it: the customer is still welcomed, the chat waits unassigned.
  await client`update connect.member set last_seen_at = null where id = ${DESK}`;
  await arrives("delivery", "60111112017", says("hello"));
  chat = await chatOf(delivery.id, "60111112017");
  assert(chat.sent.join() === WELCOME && chat.owner === null, `nobody has ever signed in: left unassigned, got ${JSON.stringify(chat)}`);

  // Outside office hours (no day has any): the away message, although the Lock ran, and once per customer.
  const AWAY = "Smoke away: we are closed.";
  await db.update(autoReply).set({ awayEnabled: true, awayText: AWAY, awayRepeatHours: 12, hours: {} }).where(eq(autoReply.companyId, co.id));
  await arrives("delivery", "60111112023", says("anyone there?"));
  chat = await chatOf(delivery.id, "60111112023");
  assert(chat.sent.join() === AWAY && (await isWaiting(chat.id)), `closed: the away message, and the customer is still waiting, got ${JSON.stringify(chat.sent)}`);
  await db.update(conversation).set({ status: "CLOSED" }).where(eq(conversation.id, chat.id));
  await arrives("delivery", "60111112023", says("hello?"));
  const later = (await chatsOf(delivery.id, "60111112023")).filter((c) => c.id !== chat.id);
  assert(later.length === 1 && (await sentIn(later[0].id)).length === 0, "and not again in the chat they open after a Resolve");
  // Words typed under a flow's question get it too: nobody reads them before opening time.
  await db.update(automation).set({ enabled: true }).where(eq(automation.id, menu.id));
  await arrives("service", "60111112024", says("my sofa leg is loose"));
  await arrives("service", "60111112024", says("it broke yesterday"));
  chat = await chatOf(service.id, "60111112024");
  assert(chat.sent.join(" | ") === `How can we help? | ${AWAY}`, `the question first, then the away message, got ${JSON.stringify(chat.sent)}`);
} finally {
  await cleanup();
  await client.end();
}

console.log(`smoke-inbound-flows: ${n} assertions passed`);
process.exit(0);
