// Replying STOP switches promotional messages off and START puts them on again: only
// in the companies on the list (src/lib/whatsapp/stop-word.ts), and only when the word
// is all the customer wrote. Real Postgres, through the real WhatsApp webhook; DEMO, so
// nothing is sent.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-stop-word.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { app, client, db, id } = h;
// An unsigned delivery is taken in DEMO with no app secret only (lib/whatsapp/signature.ts).
process.env.WHATSAPP_APP_SECRET = "";

const { stopWord, STOP_WORD_COMPANIES } = app("src/lib/whatsapp/stop-word.ts");
const { POST } = app("src/app/api/webhooks/whatsapp/route.ts");
const { resolveAudience } = app("src/app/(app)/campaigns/audience.ts");
const { optInOutFlow } = app("src/lib/automation/flows/optInOut.ts");
const { autoReply, automation } = app("src/db/schema.ts");
await app("src/db/ensure-auto-reply.ts").ensureAutoReplyTable(db);

// ── the words ──
for (const s of ["STOP", "stop", " Stop. ", "STOP!!", "*STOP*", "“Stop”", "stop 🙏", "ＳＴＯＰ", "Unsubscribe", "Stop promotion", "Stop promotions"]) {
  check(stopWord(s) === "off", `"${s}" asks to stop`);
}
for (const s of ["START", "start.", "*Start*"]) check(stopWord(s) === "on", `"${s}" asks to start again`);
for (const s of [
  "", null, undefined, "[attachment]", "Not right now", "cancel", "end", "no",
  "please stop at the guard house first", "my house is the first stop", "one-stop solution", "non-stop",
  "don't stop", "stop it there", "stopped", "bus stop", "stop the order", "STOP START",
  "when can we start?", "start production", "let's start", "restart",
]) {
  check(stopWord(s) === null, `"${s}" is an ordinary message`);
}
// Another company is the owner's decision, so adding one means changing this line too.
check(STOP_WORD_COMPANIES.join() === "HOOKKA", `Hookka and no other company has the words, got ${STOP_WORD_COMPANIES.join()}`);

const WELCOME = "ZZTEST welcome";
const OTHERS = { hz: "HOUZS", nn: "2990", tc: "THECONTS", no: null };
try {
  for (const [key, code] of Object.entries({ hk: "HOOKKA", ...OTHERS })) {
    await h.company(key);
    await client`update connect.company set code = ${code}, name = ${`ZZTEST Co ${key}`} where id = ${id(key)}`;
    for (const line of [1, 2]) {
      await client`insert into connect.channel (id, company_id, display_name, phone, phone_number_id, is_default)
        values (${id(`${key}-${line}`)}, ${id(key)}, 'ZZTEST', '60000000009', ${id(`pn-${key}-${line}`)}, ${line === 1})`;
    }
    await db.insert(autoReply).values({ companyId: id(key), welcomeEnabled: true, welcomeText: WELCOME });
  }

  let people = 0;
  const phones = {};
  /** A customer of a company, with a chat on one of its two numbers. */
  const customer = async (key, co, line = 1) => {
    phones[key] = `6019999${String(++people).padStart(4, "0")}`;
    await client`insert into connect.contact (id, company_id, name, phone) values (${id(key)}, ${id(co)}, 'ZZTEST', ${phones[key]})`;
    await client`insert into connect.conversation (id, channel_id, contact_id) values (${id(`cv-${key}`)}, ${id(`${co}-${line}`)}, ${id(key)})`;
  };
  let deliveries = 0;
  const arrives = async (key, co, what, line = 1) => {
    const wamid = `wamid.${id("m")}.${++deliveries}`;
    const value = { metadata: { phone_number_id: id(`pn-${co}-${line}`) }, contacts: [{ wa_id: phones[key] }], messages: [{ from: phones[key], id: wamid, ...what }] };
    const res = await POST(new Request("http://localhost/api/webhooks/whatsapp", { method: "POST", body: JSON.stringify({ entry: [{ changes: [{ field: "messages", value }] }] }) }));
    const [event] = await client`select event_type from connect.webhook_event where payload::text like ${`%"${wamid}"%`}`;
    check(res.status === 200 && event?.event_type === "handled:1-message(s)", `the webhook handled the message, got ${res.status} ${event?.event_type}`);
  };
  const says = (body) => ({ type: "text", text: { body } });
  const taps = (label) => ({ type: "button", button: { payload: label, text: label } });
  const wants = async (key) => (await client`select marketing_opt_in as yes from connect.contact where id = ${id(key)}`)[0].yes;
  /** What we wrote to this customer, oldest first, as "number: text". */
  const sent = async (key) =>
    (await client`select cv.channel_id, m.body from connect.message m join connect.conversation cv on cv.id = m.conversation_id
      where cv.contact_id = ${id(key)} and m.direction = 'OUT' order by m.created_at`).map((m) => `${m.channel_id.slice(-1)}: ${m.body}`);
  const inCampaign = async (key) => (await resolveAudience(db, id("hk"), { kind: "ids", contactIds: [id(key)] })).recipients.length === 1;

  // ── STOP, then START ──
  await customer("a", "hk", 2);
  check(await inCampaign("a"), "a customer is in a campaign to begin with");
  await arrives("a", "hk", says("Stop."), 2);
  let got = await sent("a");
  check((await wants("a")) === false, "STOP switches promotions off");
  check(!(await inCampaign("a")), "and a campaign leaves them out");
  check(got.length === 1 && got[0].startsWith("2: "), `one answer, on the number they wrote to, and no welcome on top, got ${JSON.stringify(got)}`);
  check(/no longer .*promotional.* ZZTEST Co hk/.test(got[0]) && /order/.test(got[0]) && /START/.test(got[0]), `it says what stops, what goes on and how to undo it: ${got[0]}`);
  await arrives("a", "hk", says("STOP"), 2);
  check((await wants("a")) === false && (await sent("a")).length === 2, "a second STOP is answered again");
  await arrives("a", "hk", taps("Start"), 2);
  check((await wants("a")) === false, "a tapped Start button is not the word");
  const before = (await sent("a")).length;
  await arrives("a", "hk", says("start"), 2);
  got = await sent("a");
  check((await wants("a")) === true && (await inCampaign("a")), "START switches them on again");
  check(got.length === before + 1 && /again/.test(got.at(-1)) && /STOP/.test(got.at(-1)), `and says so: ${got.at(-1)}`);

  // ── ordinary messages ──
  await customer("b", "hk");
  await arrives("b", "hk", says("Please stop at the guard house first"));
  check((await wants("b")) === true && (await sent("b")).join() === `1: ${WELCOME}`, `a sentence with the word in it changes nothing, got ${JSON.stringify(await sent("b"))}`);
  await customer("c", "hk");
  await arrives("c", "hk", says("START"));
  check((await wants("c")) === true && (await sent("c")).join() === `1: ${WELCOME}`, `START from somebody who never stopped is a new customer writing in, got ${JSON.stringify(await sent("c"))}`);

  // ── the opt-out button of a template, and a blocked customer ──
  await customer("d", "hk");
  await arrives("d", "hk", taps("Stop promotions"));
  check((await wants("d")) === false && (await sent("d")).length === 1, "the Stop promotions button does the same");
  await customer("e", "hk");
  await client`update connect.contact set blocked = true where id = ${id("e")}`;
  await arrives("e", "hk", says("STOP"));
  check((await wants("e")) === false && (await sent("e")).length === 0, "a blocked customer's STOP counts, and nothing is sent to them");

  // ── next to flows ──
  const flow = (key, triggerType, graph) =>
    db.insert(automation).values({ id: id(key), companyId: id("hk"), channelId: id("hk-1"), name: `ZZTEST ${key}`, triggerType, status: "PUBLISHED", enabled: true, graph });
  await flow("asks", "NEW_INCOMING_MESSAGE", {
    nodes: [
      { id: "t", type: "trigger", x: 0, y: 0, data: {} },
      { id: "q", type: "collect_input", x: 0, y: 0, data: { message: "Which fabric?", saveTo: "zz_fabric" } },
      { id: "end", type: "send_text", x: 0, y: 0, data: { message: "Noted." } },
    ],
    edges: [{ from: "t", to: "q" }, { from: "q", to: "end" }],
  });
  await customer("f", "hk");
  await arrives("f", "hk", says("hello"));
  check((await sent("f")).join() === "1: Which fabric?", `a flow asks its question, got ${JSON.stringify(await sent("f"))}`);
  await arrives("f", "hk", says("STOP"));
  const fabric = async () => (await client`select attributes->>'zz_fabric' as v from connect.contact where id = ${id("f")}`)[0].v;
  check((await wants("f")) === false && (await fabric()) === null && (await sent("f")).length === 2, "STOP is not the answer to it");
  await arrives("f", "hk", says("Grey linen"));
  check((await fabric()) === "Grey linen" && (await sent("f")).at(-1) === "1: Noted.", "and the question is still open for the real answer");
  await client`update connect.automation set enabled = false where id = ${id("asks")}`;

  await flow("consent", optInOutFlow.triggerType, optInOutFlow.build({}));
  await customer("g", "hk");
  await arrives("g", "hk", says("STOP"));
  check((await wants("g")) === false && (await sent("g")).length === 1, `with the Opt In Opt Out flow on as well, one answer, got ${JSON.stringify(await sent("g"))}`);

  // ── every other company: an ordinary message, as before ──
  for (const co of Object.keys(OTHERS)) {
    await customer(`o-${co}`, co);
    await arrives(`o-${co}`, co, says("STOP"));
    check((await wants(`o-${co}`)) === true && (await sent(`o-${co}`)).join() === `1: ${WELCOME}`, `${OTHERS[co]}: STOP does nothing new, got ${JSON.stringify(await sent(`o-${co}`))}`);
  }
} finally {
  const like = `${h.T}%`;
  await client`delete from connect.webhook_event where payload::text like ${`%${h.T}%`}`.catch(() => {});
  await client`delete from connect.automation_run where contact_id like ${like}`.catch(() => {});
  await client`delete from connect.automation where company_id like ${like}`.catch(() => {});
  await client`delete from connect.auto_reply where company_id like ${like}`.catch(() => {});
  await h.cleanup();
}
done("smoke-stop-word");
