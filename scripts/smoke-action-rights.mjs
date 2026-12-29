// Each action checks the right the screen shows it under: starting a chat,
// taking one over, searching contacts, and a viewer who only reads. The app's
// own server actions, real Postgres. WhatsApp is in DEMO: nothing is sent.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-action-rights.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, id } = h;
const form = (o) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

const { startConversation } = h.app("src/app/(app)/inbox/conversation-actions.ts");
const { listInboxContacts } = h.app("src/app/(app)/inbox/media-actions.ts");
const { globalSearch } = h.app("src/app/(app)/search-actions.ts");
const { authorizeInboxWrite } = h.app("src/lib/inbox-writes.ts");
const contacts = h.app("src/app/(app)/contacts/actions.ts");
const { setContactTag } = h.app("src/app/(app)/contacts/tag-actions.ts");

try {
  await h.company("a");
  const who = {};
  for (const [key, role] of [["agent", "AGENT"], ["colleague", "AGENT"], ["viewer", "VIEWER"], ["driver", "DRIVER"], ["boss", "ADMIN"]]) {
    who[key] = { id: await h.member(key, "a", role), companyId: id("a"), role, departmentId: null };
  }
  await client`insert into connect.channel (id, company_id, display_name, phone) values (${id("ch")}, ${id("a")}, 'ZZTEST', '60000000001')`;
  for (const k of ["theirs", "free", "fresh"]) {
    await client`insert into connect.contact (id, company_id, name, phone) values (${id(k)}, ${id("a")}, ${`Zzcust ${k}`}, ${`6000000001${k.length}${k.charCodeAt(1)}`})`;
  }
  // "fresh" is the agent's own customer (Sales person), "free" is the driver's delivery (Drivers Name).
  await client`update connect.contact set attributes = ${JSON.stringify({ sales_person: "ZZTEST agent" })}::jsonb where id = ${id("fresh")}`;
  await client`update connect.contact set attributes = ${JSON.stringify({ drivers_name: "zztest driver" })}::jsonb where id = ${id("free")}`;
  await client`insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id) values (${id("cv-theirs")}, ${id("ch")}, ${id("theirs")}, ${id("colleague")})`;
  await client`insert into connect.conversation (id, channel_id, contact_id) values (${id("cv-free")}, ${id("ch")}, ${id("free")})`;
  const holder = async (cid) => (await client`select assigned_agent_id from connect.conversation where contact_id = ${id(cid)}`)[0]?.assigned_agent_id;
  const sentInto = async (cid) => Number((await client`select count(*)::int as n from connect.message m join connect.conversation c on c.id = m.conversation_id where c.contact_id = ${id(cid)}`)[0].n);
  const start = (as, cid) => h.as(as).then(() => startConversation(form({ contactId: id(cid), templateName: "hello", language: "en" })));

  // ── starting and taking over ──
  let r = await start("agent", "theirs");
  check(!r.ok && /colleague looks after/.test(r.error), "a chat a colleague holds is not written into from New conversation");
  check((await sentInto("theirs")) === 0, "and nothing is sent");
  r = await start("colleague", "theirs");
  check(r.ok, "its holder still can");
  r = await start("agent", "free");
  check(!r.ok && /not assigned to you/.test(r.error), "nor to a customer who is not theirs");
  r = await start("driver", "free");
  check(r.ok && (await holder("free")) === id("driver"), "a driver starts the chat for their own delivery, and takes it");
  r = await start("agent", "fresh");
  check(r.ok && (await holder("fresh")) === id("agent"), "and a salesperson takes the new chat of their own customer");
  r = await start("viewer", "fresh");
  check(!r.ok && /may not reply/.test(r.error), "without Reply to customers it says so");

  // ── a viewer reads ──
  const may = async (as, write) => (await authorizeInboxWrite(h.db, who[as], id("cv-theirs"), write));
  let a = await may("viewer", "other");
  check(!a.ok && /Viewers can read chats/.test(a.error), "a viewer cannot change a chat");
  check((await may("viewer", "read")).ok, "a viewer still reads and exports");
  check((await may("colleague", "other")).ok, "an agent changes their own chat as before");

  // ── searching contacts ──
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${id("a")}, ${h.mail("colleague")}, 'contacts', false)`;
  const hits = async (as) => {
    await h.as(as);
    return (await globalSearch("Zzcust theirs")).contacts.length;
  };
  check((await hits("boss")) === 1, "search finds a contact for someone with the Contacts page");
  check((await hits("colleague")) === 0, "and not for someone without it");
  await h.as("driver");
  check((await listInboxContacts("Zzcust")).contacts.map((c) => c.id).join() === id("free"), "a driver picks the customers of their own deliveries");
  check((await listInboxContacts("")).contacts.length === 0 && (await listInboxContacts("Zz")).contacts.length === 0, "nobody is listed until 3 characters are typed");
  check((await listInboxContacts("Zzcust")).contacts.every((c) => !("email" in c)), "and no email comes with them");
  await h.as("viewer");
  check((await listInboxContacts("Zzcust")).contacts.length === 0, "someone who may not send gets no picker list");

  // ── a viewer on Contacts ──
  await h.as("viewer");
  const added = await contacts.addContact({}, form({ phone: "60000000099", name: "ZZTEST" }));
  check(/Viewers can look/.test(added.error ?? ""), "a viewer cannot add a contact");
  await contacts.setContactBlocked(form({ contactId: id("fresh"), blocked: "1" }));
  await contacts.bulkBlockContacts([id("fresh")], true);
  const [{ blocked }] = await client`select blocked from connect.contact where id = ${id("fresh")}`;
  check(blocked === false, "or block one");
  const profile = await contacts.updateContactProfile(form({ contactId: id("fresh"), name: "changed", email: "" }));
  check(/Viewers can look/.test(profile.error ?? ""), "or edit one, and it says so");
  check(/Viewers can look/.test((await setContactTag(id("fresh"), "x", true)).error ?? ""), "or tag one");
  await h.as("boss");
  check((await contacts.updateContactProfile(form({ contactId: id("fresh"), name: "Zzcust fresh", email: "" }))).ok === true, "an admin still edits");

  // ── sending a failed template again ──
  const { resendMessage } = h.app("src/app/(app)/logs/actions.ts");
  process.env.WHATSAPP_WABA_ID = "1234567890";
  process.env.WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_TOKEN = "zztest-not-a-token";
  globalThis.fetch = async (url) => {
    if (!String(url).startsWith("https://graph.facebook.com/")) throw new Error("no network in this test");
    return Response.json({ data: [["zz_offer", "MARKETING"], ["zz_delivery", "UTILITY"]].map(([name, category]) => ({ id: name, name, category, language: "en", status: "APPROVED", components: [{ type: "BODY", text: "Hi" }] })) });
  };
  await client`update connect.contact set marketing_opt_in = false where id = ${id("free")}`;
  for (const name of ["zz_offer", "zz_delivery"]) {
    await client`insert into connect.message (id, conversation_id, direction, type, status, body, interactive_payload)
      values (${id(name)}, ${id("cv-free")}, 'OUT', 'TEMPLATE', 'FAILED', 'Hi', ${JSON.stringify({ template: { name, lang: "en" } })}::jsonb)`;
  }
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${id("a")}, ${h.mail("boss")}, 'logs', true)`;
  await h.as("boss");
  let again = await resendMessage(id("zz_offer"));
  check(!again.ok && /marketing messages switched off/.test(again.error), "a marketing template is not sent again to someone who opted out");
  again = await resendMessage(id("zz_delivery"));
  check(again.ok, `a service template still is (${again.error ?? ""})`);
  // The automatic welcome WhatsApp refused: sent again it is still nobody's answer (lib/waiting.ts).
  await client`update connect.conversation set window_expires_at = now() + interval '1 hour' where id = ${id("cv-free")}`;
  await client`insert into connect.message (id, conversation_id, direction, type, status, body, is_bot, interactive_payload)
    values (${id("zz_welcome")}, ${id("cv-free")}, 'OUT', 'TEXT', 'FAILED', 'We have your message', true, ${JSON.stringify({ kind: "send_error", autoReply: true })}::jsonb)`;
  again = await resendMessage(id("zz_welcome"));
  const [copy] = await client`select is_bot, interactive_payload->>'autoReply' as auto from connect.message where id = ${again.id ?? ""}`;
  check(copy?.is_bot === true && copy.auto === "true", `a welcome sent again stays an automatic one (${again.error ?? JSON.stringify(copy)})`);
} finally {
  await h.cleanup();
}
done("smoke-action-rights");
