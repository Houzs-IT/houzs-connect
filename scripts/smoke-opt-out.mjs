// A customer who said STOP gets no marketing, whatever sends it: the one send
// function, a hand-picked broadcast and a drip. Typed replies and service
// templates still go. Real Postgres, the app's own code; Meta is a stand-in
// fetch that only records what it was asked.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-opt-out.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { app, client, id } = h;

process.env.WHATSAPP_MODE = "LIVE";
process.env.WHATSAPP_WABA_ID = "1234567890";
process.env.WHATSAPP_PHONE_NUMBER_ID = "1234567891";
process.env.WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_TOKEN = "zztest-not-a-token";
const sentToMeta = [];
let listUp = true;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://graph.facebook.com/")) throw new Error("no network in this test");
  if (String(url).endsWith("/messages")) {
    sentToMeta.push(JSON.parse(init.body));
    return Response.json({ messages: [{ id: `wamid.${id("m")}.${sentToMeta.length}` }] });
  }
  if (!listUp) return Response.json({ error: { message: "down" } }, { status: 500 });
  return Response.json({ data: [["zz_offer", "MARKETING"], ["zz_delivery", "UTILITY"]].map(([name, category]) => ({ id: name, name, category, language: "en", status: "APPROVED", components: [{ type: "BODY", text: "Hi" }] })) });
};

const { sendOutbound } = app("src/lib/whatsapp/transport.ts");
const { resolveAudience } = app("src/app/(app)/campaigns/audience.ts");
const drip = app("src/lib/drip.ts");

try {
  await h.company("a");
  await client`insert into connect.channel (id, company_id, display_name, phone, phone_number_id) values (${id("ch")}, ${id("a")}, 'ZZTEST', '60000000009', ${id("pn")})`;
  for (const [k, optIn] of [["stop", false], ["yes", true], ["later", true]]) {
    await client`insert into connect.contact (id, company_id, name, phone, marketing_opt_in) values (${id(k)}, ${id("a")}, ${`ZZTEST ${k}`}, ${`${id(k)}`}, ${optIn})`;
    await client`insert into connect.conversation (id, channel_id, contact_id, window_expires_at) values (${id(`cv-${k}`)}, ${id("ch")}, ${id(k)}, now() + interval '1 day')`;
  }
  const template = (name) => ({ type: "TEMPLATE", template: { name, lang: "en", params: [] } });

  // ── the one place every send passes ──
  for (const isBot of [true, false]) {
    const row = await sendOutbound(id("cv-stop"), "offer", { isBot, ...template("zz_offer") });
    check(row?.status === "FAILED" && /stop marketing/.test(row.interactivePayload?.reason), `a marketing template is not sent, and says why (bot ${isBot})`);
  }
  check(sentToMeta.length === 0, `nothing reached Meta (${sentToMeta.length})`);
  check((await sendOutbound(id("cv-stop"), "delivery", template("zz_delivery")))?.status === "SENT", "a service template still goes");
  check((await sendOutbound(id("cv-stop"), "a typed answer", { isBot: false }))?.status === "SENT", "a reply in an open conversation still goes");
  check((await sendOutbound(id("cv-yes"), "offer", template("zz_offer")))?.status === "SENT", "someone who did not say STOP is sent as before");
  check(sentToMeta.length === 3, `three messages reached Meta (${sentToMeta.length})`);

  // ── a hand-picked broadcast ──
  const picked = await resolveAudience(h.db, id("a"), { kind: "ids", contactIds: [id("stop"), id("yes")] });
  check(picked.recipients.length === 1 && picked.recipients[0].id === id("yes"), "ticking a name does not undo STOP");
  check(picked.matched === 2 && picked.optedOut === 1, "and they are counted as left out");

  // ── a drip ──
  await app("src/db/ensure-drip.ts").ensureDripTables(h.db);
  await client`insert into connect.drip_campaign (id, company_id, name, channel_id, status) values (${id("dr")}, ${id("a")}, 'ZZTEST', ${id("ch")}, 'live')`;
  for (const n of [0, 1]) {
    await client`insert into connect.drip_step (id, drip_id, position, after_unit, after_amount, template_name, template_lang, template_body) values (${id(`st${n}`)}, ${id("dr")}, ${n}, 'minute', 0, 'zz_delivery', 'en', 'Hi')`;
  }
  check((await drip.enrollContactInDrip(h.db, id("dr"), id("stop"))) === "opted_out", "somebody who said STOP does not join a drip");
  check((await drip.enrollContactInDrip(h.db, id("dr"), id("later"))) === "enrolled", "others do");
  await client`update connect.contact set marketing_opt_in = false where id = ${id("later")}`;
  await client`update connect.drip_enrollment set next_run_at = now() - interval '1 minute' where drip_id = ${id("dr")}`;
  const before = sentToMeta.length;
  await drip.advanceDueDripEnrollments();
  const [enrolment] = await client`select status, next_run_at from connect.drip_enrollment where drip_id = ${id("dr")} and contact_id = ${id("later")}`;
  check(sentToMeta.length === before, "no step goes to them, not even a service template");
  check(enrolment.status === "removed" && enrolment.next_run_at === null, `and the series ends (${enrolment.status})`);

  // ── the kind cannot be checked ──
  // A fresh name, so no earlier answer about it is remembered.
  listUp = false;
  const realNow = Date.now;
  Date.now = () => realNow() + 3600_000;
  const unknown = await sendOutbound(id("cv-stop"), "?", template("zz_delivery"));
  Date.now = realNow;
  check(unknown?.status === "FAILED" && /could not be checked/.test(unknown.interactivePayload?.reason), "unknown kind: not sent");
  check(unknown?.interactivePayload?.unchecked === true, "and marked as worth another try");
} finally {
  await h.cleanup();
}
done("smoke-opt-out");
