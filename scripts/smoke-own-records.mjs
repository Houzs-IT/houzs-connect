// A screen's rule holds for its actions, its search and its files too: module
// ticks, whose chat it is, which company. The app's own server actions, pages
// and route handlers, real Postgres. Nothing is sent.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-own-records.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness({
  env: { FILES: { get: async () => ({ body: new Response("x").body, httpMetadata: { contentType: "image/png" } }) } },
});
// The pages are compiled with the classic JSX runtime here.
globalThis.React = h.require("react");
const { check, done } = counter();
const { client, id, mail } = h;
const form = (o) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
/** Every string in a server component's returned tree (its own elements, not what child components would draw). */
const textOf = (node, seen = []) => {
  if (typeof node === "string" || typeof node === "number") seen.push(String(node));
  else if (Array.isArray(node)) for (const n of node) textOf(n, seen);
  else if (node && typeof node === "object" && node.props) {
    for (const [k, v] of Object.entries(node.props)) {
      if (k === "data-testid") seen.push(`testid:${v}`);
      else textOf(v, seen);
    }
  }
  return seen.join("\n");
};

const media = h.app("src/app/(app)/inbox/media-actions.ts");
const inbox = h.app("src/app/(app)/inbox/actions.ts");
const root = h.app("src/app/actions.ts");
const { startConversation } = h.app("src/app/(app)/inbox/conversation-actions.ts");
const internal = h.app("src/app/(app)/internal/actions.ts");
const { checkRefs } = h.app("src/lib/mcp/refs.ts");
const pay = h.app("src/app/(app)/payments/actions.ts");
const camps = h.app("src/app/(app)/campaigns/actions.ts");
const drips = h.app("src/app/(app)/drip-campaigns/actions.ts");
const autos = h.app("src/app/(app)/automations/actions.ts");
const dev = h.app("src/app/(app)/settings/(center)/developers/actions.ts");
const settings = h.app("src/app/(app)/settings/(center)/actions.ts");
const tags = h.app("src/app/(app)/contacts/tag-actions.ts");
const chatMedia = h.app("src/app/(app)/inbox/[id]/media/[messageId]/route.ts");
const ThreadPage = h.app("src/app/(app)/inbox/[id]/page.tsx").default;
const WebhooksPage = h.app("src/app/(app)/logs/webhooks/page.tsx").default;

try {
  await h.company("a");
  await h.company("b");
  for (const [key, role, co] of [
    ["agent", "AGENT", "a"],
    ["colleague", "AGENT", "a"],
    ["seller", "SALES", "a"],
    ["friend", "DRIVER", "a"],
    ["admin", "ADMIN", "a"],
    ["ticked", "ADMIN", "a"],
    ["super", "SUPER_ADMIN", "a"],
    ["outsider", "ADMIN", "b"],
  ])
    await h.member(key, co, role);
  const tick = (who, module, allowed, co = "a") =>
    client`insert into connect.module_access (company_id, email, module, allowed) values (${id(co)}, ${mail(who)}, ${module}, ${allowed})`;
  for (const m of ["campaigns", "broadcast", "drip", "automations", "payments", "settings", "logs"]) await tick("ticked", m, true);
  await tick("admin", "logs", true);
  await tick("seller", "payments", true); // the page, without the Roles page's "Confirm payments"

  await client`insert into connect.channel (id, company_id, display_name, phone) values (${id("ch")}, ${id("a")}, 'ZZTEST', '60000000001')`;
  for (const [k, phone] of [["mine", "60000001001"], ["theirs", "60000001002"], ["sold", "60000001003"]]) {
    await client`insert into connect.contact (id, company_id, name, phone, email, attributes) values (${id(k)}, ${id("a")}, ${`Zzcust ${k}`}, ${phone}, 'zz@example.test',
      ${JSON.stringify(k === "sold" ? { sales_person: "zztest seller" } : {})}::jsonb)`;
  }
  for (const [cv, contact, holder] of [["cv-mine", "mine", "agent"], ["cv-theirs", "theirs", "colleague"], ["cv-sold", "sold", "colleague"]])
    await client`insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id) values (${id(cv)}, ${id("ch")}, ${id(contact)}, ${id(holder)})`;
  await client`insert into connect.message (id, conversation_id, direction, type, body, interactive_payload)
    values (${id("pic")}, ${id("cv-theirs")}, 'IN', 'DOCUMENT', 'zz', ${JSON.stringify({ r2Key: "k" })}::jsonb)`;
  await client`insert into connect.payment (id, contact_id, amount) values (${id("pay")}, ${id("theirs")}, 1)`;
  await client`insert into connect.tag (id, company_id, name, color) values (${id("tag")}, ${id("a")}, 'zz', '#000000')`;

  const as = (who) => h.as(who);

  // ── System Logs: the webhook tab holds every company's raw messages ──
  await client`insert into connect.webhook_event (id, source, event_type, payload) values (${id("wh")}, 'zztest', 'zz', ${JSON.stringify({ note: id("raw") })}::jsonb)`;
  const hooks = async (who) => {
    await as(who);
    return textOf(await WebhooksPage({ searchParams: Promise.resolve({ source: "zztest" }) }));
  };
  let page = await hooks("admin");
  check(page.includes("testid:webhooks-refused") && !page.includes(id("raw")), "System Logs alone does not show webhook deliveries, and it says why");
  page = await hooks("super");
  check(!page.includes("testid:webhooks-refused") && page.includes(id("raw")), "a Super Admin still reads them");

  // ── campaigns, broadcast, drip, automations follow the module tick ──
  await as("admin"); // has "Send campaigns" and "Automations" by role, but none of the modules
  check((await camps.listBroadcastContacts()).contacts.length === 0, "no Broadcast module, no contact list");
  let r = await camps.sendBroadcast({ contactIds: [id("mine")], templateName: "hello", templateLang: "en", templateBody: "Hi", bindings: [], confirm: "SEND" });
  check(!r.ok && /not turned on/.test(r.error), "and no broadcast, said plainly");
  r = await camps.saveCampaign({ name: "zz", channelId: "", spec: {} }).catch((e) => ({ ok: true, error: String(e) }));
  check(!r.ok && /not turned on/.test(r.error), "or campaign");
  await drips.createDrip(form({ name: "zz drip" })).catch(() => {});
  await autos.createAutomation(form({ name: "zz flow" })).catch(() => {});
  const made = async (table) => Number((await client.unsafe(`select count(*)::int as n from connect.${table} where company_id = $1`, [id("a")]))[0].n);
  check((await made("drip_campaign")) === 0 && (await made("automation")) === 0, "or drip, or automation");
  check((await autos.listStepTemplates()).ok === false, "or the flow builder's template list");
  await as("ticked");
  check((await camps.listBroadcastContacts()).contacts.length === 3, "with the Broadcast module the list is there");
  await drips.createDrip(form({ name: "zz drip" })).catch(() => {});
  await autos.createAutomation(form({ name: "zz flow" })).catch(() => {});
  check((await made("drip_campaign")) === 1 && (await made("automation")) === 1, "and drips and automations are made");

  // ── payments ──
  const search = async (who) => (await as(who), (await pay.findPaymentContacts("Zzcust")).length);
  check((await search("agent")) === 0 && (await search("admin")) === 0, "the Record payment picker needs the Payments module");
  check((await search("seller")) === 0, "and Confirm payments");
  check((await search("ticked")) === 3, "with both it finds customers");
  const status = async () => (await client`select status from connect.payment where id = ${id("pay")}`)[0].status;
  await as("admin");
  check(!(await pay.reviewPayment(id("pay"), "REJECTED")).ok, "no Payments module, no review");
  await root.setPaymentStatus(form({ paymentId: id("pay"), status: "REJECTED" }));
  check(!(await pay.recordPayment({ contactId: id("mine"), amount: "1", method: "", referenceNo: "", orderRef: "", confirmed: false })).ok, "or recording");
  check((await status()) === "PENDING", "and the payment is untouched");
  await as("ticked");
  check((await pay.reviewPayment(id("pay"), "REJECTED")).ok && (await status()) === "REJECTED", "with the module it is reviewed");

  // ── API keys and the Settings library ──
  await as("admin");
  check(!(await dev.newApiKey("zz")).ok, "no Settings module, no API key");
  await settings.addTag(form({ name: "zz-new", color: "#111111" }));
  check((await client`select 1 from connect.tag where company_id = ${id("a")} and name = 'zz-new'`).length === 0, "and no tag from the Settings library");
  await as("ticked");
  check((await dev.newApiKey("zz")).ok === true, "with it, the key is made");

  // ── one contact's tag ──
  await as("agent");
  check((await tags.setContactTag(id("theirs"), id("tag"), true)).ok === false, "a tag is not put on a colleague's customer");
  check((await tags.setContactTag(id("mine"), id("tag"), true)).ok === true, "one's own still works");
  check((await tags.setContactTag(id("sold"), id("tag"), true)).ok === false, "a Sales person field naming someone else gives nothing");
  await as("seller");
  check((await tags.setContactTag(id("sold"), id("tag"), true)).ok === true, "the Sales person tags their customer");
  await as("friend");
  check((await tags.setContactTag(id("mine"), id("tag"), true)).ok === false, "no Contacts module, no tag");

  // ── linking a chat in Internal, and opening it ──
  await h.app("src/db/ensure-internal.ts").ensureInternalTables(h.db);
  // The two who post below have agreed to the chat rules.
  for (const who of ["agent", "colleague"]) await client`insert into connect.staff_rules_agreed (email) values (${mail(who)}) on conflict do nothing`;
  const linkable = async (who) => (await as(who), (await internal.findConversations("Zzcust")).map((c) => c.name.split(" ")[1]).sort().join(","));
  check((await linkable("agent")) === "mine", "the link search finds only chats the person may open");
  check((await linkable("seller")) === "sold", "a Sales person's own customer is one");
  check((await linkable("friend")) === "", "a driver with no job finds none");
  check((await linkable("admin")) === "mine,sold,theirs", "an admin finds all");
  check((await linkable("outsider")) === "", "another company finds none");

  const thread = async (who, cv) => {
    await as(who);
    return textOf(await ThreadPage({ params: Promise.resolve({ id: id(cv) }) }));
  };
  const opens = async (who, cv) => !(await thread(who, cv)).includes("testid:chat-not-yours");
  const picture = async (who) => (await as(who), (await chatMedia.GET(new Request("http://zz.localhost/x"), { params: Promise.resolve({ id: id("cv-theirs"), messageId: id("pic") }) })).status);
  check(!(await opens("agent", "cv-theirs")), "a colleague's chat does not open by its address, and it says why");
  check((await picture("agent")) === 403, "nor do its pictures");
  check(await opens("colleague", "cv-theirs"), "its holder opens it");
  check(await opens("admin", "cv-theirs"), "and an admin");
  check(await opens("seller", "cv-sold"), "and the customer's Sales person");
  check((await picture("colleague")) !== 403, "with its pictures");

  await client`insert into connect.internal_channel (id, company_id, name, kind) values (${id("room")}, ${id("a")}, 'zz', 'channel')`;
  await client`insert into connect.internal_channel_member (channel_id, member_id, state) values (${id("room")}, ${id("agent")}, 'member'), (${id("room")}, ${id("colleague")}, 'member'), (${id("room")}, ${id("friend")}, 'member')`;
  await as("agent");
  r = await internal.postMessage({ channelId: id("room"), body: "look", conversationId: id("cv-theirs") });
  check(!r.ok && /not one you can see/.test(r.error), "a chat one may not open cannot be shared, which would open it");
  await as("colleague");
  r = await internal.postMessage({ channelId: id("room"), body: "can you help", conversationId: id("cv-theirs") });
  check(r.ok, `its holder shares it (${r.error ?? ""})`);
  check((await opens("agent", "cv-theirs")) && (await opens("friend", "cv-theirs")), "and those it was shared with open it");
  check((await picture("friend")) !== 403, "with its pictures");
  check(!(await opens("seller", "cv-theirs")), "someone outside that channel still does not");

  // ── the bell tells the sender that their message or flow failed, and links to the chat ──
  const sent = (key, status, days) => client`insert into connect.message (id, conversation_id, direction, type, body, status, sent_by_member_id, created_at)
    values (${id(key)}, ${id("cv-mine")}, 'OUT', 'TEXT', 'zz', ${status}, ${id("colleague")}, now() - make_interval(days => ${days}))`;
  await sent("ok", "SENT", 0);
  await sent("old", "FAILED", 10);
  check(!(await opens("colleague", "cv-mine")), "having written in a chat once does not keep it open");
  await sent("failed", "FAILED", 0);
  check(await opens("colleague", "cv-mine"), "the sender of a message that just failed opens the chat");
  check(!(await opens("seller", "cv-mine")), "nobody else does");
  const flow = (key, ok) => client`insert into connect.automation_run (id, automation_id, contact_id, context, log) values (${id(key)}, ${id("zzflow")}, ${id("sold")},
    ${JSON.stringify({ conversationId: id("cv-sold"), sentByMemberId: id("agent") })}::jsonb, ${JSON.stringify([{ type: "call_rest_api", ok }])}::jsonb)`;
  await flow("run-ok", true);
  check(!(await opens("agent", "cv-sold")), "a flow that went through opens nothing");
  await flow("run-bad", false);
  check(await opens("agent", "cv-sold"), "the sender of a flow whose answer did not reach the ERP opens the chat");

  // ── the Contacts panel: a customer of mine with a second chat that is a colleague's ──
  await client`insert into connect.channel (id, company_id, display_name, phone) values (${id("ch2")}, ${id("a")}, 'ZZTEST', '60000000002')`;
  await client`insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id, last_message_at) values (${id("cv-second")}, ${id("ch2")}, ${id("mine")}, ${id("colleague")}, now() + interval '1 hour')`;
  await client`insert into connect.message (id, conversation_id, direction, type, body) values (${id("second")}, ${id("cv-second")}, 'IN', 'TEXT', ${id("words")})`;
  const panel = async (who) => {
    await as(who);
    const me = await h.app("src/lib/current-member.ts").getCurrentMember();
    const { ContactDetail } = h.app("src/app/(app)/contacts/ContactDetail.tsx");
    return textOf(await ContactDetail({ me, id: id("mine"), closeHref: "/contacts", s: h.app("src/lib/i18n/dict.ts").DICTS.en.contacts, statusLabel: {}, yesterday: "", scope: undefined }));
  };
  page = await panel("agent");
  check(page.includes(`/inbox/${id("cv-mine")}`) && !page.includes(id("cv-second")) && !page.includes(id("words")), "the panel links to the chat one may open, not to a colleague's or its words");
  page = await panel("admin");
  check(page.includes(`/inbox/${id("cv-second")}`) && page.includes(id("words")), "someone who sees every chat still gets the newest");

  // ── the Service module switched off ──
  await tick("colleague", "inbox", false);
  await as("colleague");
  check((await inbox.fetchConversations(0)).items.length === 0, "no Service module, no chat list");
  check((await inbox.searchConversations("Zzcust")).items.length === 0, "or search");
  check((await inbox.fetchOverdueChats({ view: null, status: null, tag: null, starred: false, unread: false, bot: false, tagIds: [], agentId: "", deptId: "", msgType: "" }, 50)).items.length === 0, "or Overdue");
  check((await inbox.markConversationUnread(form({ conversationId: id("cv-theirs") }))) === false, "or change to a chat");
  check((await media.listInboxContacts("Zzcust")).contacts.length === 0, "or contact picker");
  r = await startConversation(form({ contactId: id("theirs"), templateName: "hello" }));
  check(!r.ok && /not turned on/.test(r.error), "or new conversation, said plainly");
  await as("agent");
  check((await inbox.fetchConversations(0)).items.length === 1, "with it, one's own chats are listed");
  check((await inbox.markConversationUnread(form({ conversationId: id("cv-mine") }))) === true, "and changed");

  // ── the contact pickers list and send only the person's own customers ──
  const picked = async (q) => (await media.listInboxContacts(q)).contacts;
  const names = async (who) => (await as(who), (await picked("Zzcust")).map((c) => c.name.split(" ")[1]).sort().join(","));
  await as("agent");
  check((await picked("")).length === 0 && (await picked("Zz")).length === 0 && (await picked("%%%")).length === 0, "nothing under 3 characters");
  check((await picked("Zzc")).every((c) => !("email" in c)), "and no email");
  check((await names("agent")) === "mine", "an agent picks their own customers only");
  check((await names("seller")) === "sold", "a Sales person picks theirs");
  check((await names("admin")) === "mine,sold,theirs", "an admin picks anyone");

  await as("agent");
  const theirs = await media.listInboxContacts("+60 0000 01002");
  check(theirs.contacts.length === 0 && theirs.notMine === "colleague", "a colleague's number is answered plainly, with no name");
  check((await media.listInboxContacts("60000009999")).notMine === null, "a number new to the company says nothing");

  const card = (contact) => media.sendContactCard(form({ conversationId: id("cv-mine"), contactId: id(contact) }));
  r = await card("theirs");
  check(!r.ok && /colleague looks after/.test(r.error) && !r.error.includes("Zzcust"), "a colleague's customer is not sent as a card");
  r = await card("mine");
  check(!/colleague looks after|not assigned/.test(r.error ?? ""), `one's own customer is (${r.error ?? "sent"})`);
  r = await startConversation(form({ contactId: id("theirs"), templateName: "hello" }));
  check(!r.ok && /colleague looks after/.test(r.error) && !r.error.includes("Zzcust"), "nor is a conversation started with them");
  await as("admin");
  r = await card("theirs");
  check(!/colleague looks after|not assigned/.test(r.error ?? ""), "someone who sees every chat still sends any card");

  // The AI Connector's card names the contact before anybody says yes: the same rule.
  const asked = (who, role, contact) => checkRefs(h.db, { id: id(who), role, companyId: id("a"), name: `ZZTEST ${who}` }, "send_contact_card", { conversationId: id("cv-mine"), contactId: id(contact) });
  r = await asked("agent", "AGENT", "theirs");
  check(/colleague looks after/.test(r.error ?? "") && !JSON.stringify(r).includes("Zzcust"), "the connector's card does not name a colleague's customer");
  check(/Zzcust mine/.test((await asked("agent", "AGENT", "mine")).labels?.contactId ?? ""), "it names one's own");
  check(/Zzcust theirs/.test((await asked("admin", "ADMIN", "theirs")).labels?.contactId ?? ""), "and anyone's for someone who sees every chat");

  // A supervisor keeps the customers of the people under them, one with no chat yet included.
  await client`insert into connect.contact (id, company_id, name, phone, attributes) values (${id("nochat")}, ${id("a")}, 'Zzcust nochat', '60000001004', ${JSON.stringify({ sales_person: "ZZTEST seller " })}::jsonb)`;
  check((await names("agent")) === "mine", "someone else's new customer is not listed");
  await client`update connect.member set manager_id = ${id("agent")} where id = ${id("seller")}`;
  check((await names("agent")) === "mine,nochat,sold", "their supervisor finds them");
  r = await startConversation(form({ contactId: id("nochat"), templateName: "hello" }));
  check(r.ok, `and messages them (${r.error ?? ""})`);
  check((await names("seller")) === "nochat,sold", "and the salesperson still does");
  r = await startConversation(form({ contactId: id("sold"), templateName: "hello" }));
  check(!r.ok && /colleague looks after/.test(r.error), "their customer's open chat, held by a colleague, is refused in plain words");

  // The Contacts page follows the same "own and downline" rule, to look and to change.
  const { contactScope } = h.app("src/lib/contact-scope.ts");
  const { contactsWhere, lastMessages } = h.app("src/app/(app)/contacts/queries.ts");
  const listed = async (who) => {
    const scope = await contactScope(h.db, { id: id(who), role: "AGENT", companyId: id("a"), name: `ZZTEST ${who}` });
    const rows = await h.db.query.contact.findMany({ columns: { name: true }, where: contactsWhere(id("a"), { scope }) });
    return rows.map((c) => c.name.split(" ")[1]).sort().join(",");
  };
  check((await listed("agent")) === "mine,nochat,sold", "a supervisor's Contacts page lists their team member's customers");
  check((await listed("seller")) === "nochat,sold", "the salesperson's list is as before");
  check((await listed("friend")) === "", "someone outside that line sees none of them");
  // "sold": the colleague holds its chat, so the supervisor sees the customer and not the words of the chat.
  await client`insert into connect.message (id, conversation_id, direction, type, body) values (${id("m-sold")}, ${id("cv-sold")}, 'IN', 'TEXT', 'zz words'), (${id("m-mine")}, ${id("cv-mine")}, 'IN', 'TEXT', 'zz words')`;
  const reads = async (who, contact, role = "AGENT") => {
    await as(who);
    const reader = role === "ADMIN" ? null : { id: id(who), role, companyId: id("a"), departmentId: null, name: `ZZTEST ${who}` };
    return (await lastMessages([id(contact)], reader)).get(id(contact))?.open;
  };
  check((await reads("agent", "sold")) === false, "the list does not show the last message of a chat they may not open");
  check((await reads("agent", "mine")) === true, "it shows that of their own chat");
  check((await reads("seller", "sold", "SALES")) === true, "the salesperson still sees it");
  check((await reads("admin", "sold", "ADMIN")) === true, "and so does someone who sees every contact");
  // Further down the line, someone who has left, and a namesake in another company.
  await client`update connect.member set manager_id = ${id("friend")} where id = ${id("seller")}`;
  await client`update connect.member set manager_id = ${id("agent")}, active = false where id = ${id("friend")}`;
  check((await listed("agent")) === "mine,nochat,sold", "also through someone in between, even one who has left");
  await client`update connect.member set manager_id = null, active = true where id = ${id("friend")}`;
  check(!(await listed("agent")).includes("sold"), "and not once that line is cut");
  await client`update connect.member set manager_id = ${id("agent")} where id = ${id("seller")}`;
  await client`insert into connect.contact (id, company_id, name, phone, attributes) values (${id("elsewhere")}, ${id("b")}, 'Zzcust elsewhere', '60000001006', ${JSON.stringify({ sales_person: "ZZTEST seller" })}::jsonb)`;
  check((await listed("agent")) === "mine,nochat,sold", "never another company's customer of the same name");
  await as("agent");
  check((await tags.setContactTag(id("elsewhere"), id("tag"), true)).ok === false, "nor may they change it");
  check((await tags.setContactTag(id("nochat"), id("tag"), true)).ok === true, "the supervisor may change what they see");
  await client`update connect.member set manager_id = null where id = ${id("seller")}`;
  // "nochat" now has a chat of the supervisor's own (started above); "sold" never did.
  check((await listed("agent")) === "mine,nochat", "and no longer once the person stops reporting to them");
  check((await tags.setContactTag(id("sold"), id("tag"), true)).ok === false, "nor changes them");

  // The merge card names the customer that is kept: only one of the person's own.
  const merge = (keep) => checkRefs(h.db, { id: id("agent"), role: "AGENT", companyId: id("a"), name: "ZZTEST agent" }, "merge_contacts", { mergeId: id("mine"), keepId: id(keep) });
  r = await merge("theirs");
  check(/colleague looks after/.test(r.error ?? "") && !JSON.stringify(r).includes("Zzcust") && !JSON.stringify(r).includes("60000001002"), "a merge card does not name a colleague's customer");
  await client`insert into connect.contact (id, company_id, name, phone, attributes) values (${id("mine2")}, ${id("a")}, 'Zzcust mine2', '60000001005', ${JSON.stringify({ sales_person: "ZZTEST agent" })}::jsonb)`;
  check(/Zzcust mine2/.test((await merge("mine2")).labels?.keepId ?? ""), "it names one's own");

  // A driver: the customers of their own jobs, by assigned chat or by Drivers Name.
  check((await names("friend")) === "", "a driver with no job picks nobody");
  await client`update connect.contact set attributes = ${JSON.stringify({ drivers_name: "ZZTEST friend" })}::jsonb where id = ${id("theirs")}`;
  check((await names("friend")) === "theirs", "a delivery in their name lists that customer");
  await client`update connect.conversation set assigned_agent_id = ${id("friend")} where id = ${id("cv-mine")}`;
  check((await names("friend")) === "mine,theirs", "and so does a chat given to them");
  r = await startConversation(form({ contactId: id("mine"), templateName: "hello" }));
  check(r.ok, `the driver messages the customer of their job (${r.error ?? ""})`);
  r = await startConversation(form({ contactId: id("sold"), templateName: "hello" }));
  check(!r.ok && /colleague looks after/.test(r.error), "and not another one");
} finally {
  for (const q of ["internal_message", "internal_channel_member", "internal_channel"])
    await client.unsafe(`delete from connect.${q} where ${q === "internal_channel" ? "id" : "channel_id"} like $1`, [`${h.T}%`]).catch(() => {});
  await client`delete from connect.webhook_event where id like ${h.T + "%"}`.catch(() => {});
  for (const q of ["api_key", "tag", "drip_campaign", "automation", "activity_log"]) await client.unsafe(`delete from connect.${q} where company_id like $1`, [`${h.T}%`]).catch(() => {});
  await client`delete from connect.automation_run where id like ${h.T + "%"}`.catch(() => {});
  await h.cleanup();
}
done("smoke-own-records");
