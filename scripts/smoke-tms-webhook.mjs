// The Houzs TMS asks Connect for a WhatsApp (POST /api/webhooks/erp with its own key):
// only its own flows, an honest answer in `sends`, never the same requestId twice, and
// each message filled from its own request. Real Postgres, the app's own route; Meta is
// a stand-in fetch, so nothing leaves this machine.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-tms-webhook.mjs

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { harness, counter } from "./lib/db-harness.mjs";

if ((process.env.WHATSAPP_MODE ?? "").trim().toUpperCase() === "LIVE") throw new Error("Refusing WHATSAPP_MODE=LIVE: this smoke never sends real WhatsApp messages.");

const KEY = { erp: "zztest-erp-key", conts: "zztest-conts-key", tms: "zztest-tms-key" };
const h = await harness({ env: { ERP_WEBHOOK_SECRET: KEY.erp, THECONTS_WEBHOOK_SECRET: KEY.conts, TMS_WEBHOOK_SECRET: KEY.tms } });
const { check, done } = counter();
const { app, client, id } = h;

process.env.WHATSAPP_MODE = "LIVE";
process.env.WHATSAPP_WABA_ID = "1234567890";
process.env.WHATSAPP_PHONE_NUMBER_ID = "1234567891";
process.env.WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_TOKEN = "zztest-not-a-token";

const FLOW = "Courier Parcel Packed";
const BODY = "From {{1}}. {{2}} parcel, {{3}}. Tracking {{4}} (order {{5}}). Pickup address: {{6}}. Thank you.";
const LINK_FLOW = "Courier Tracking Link";
const LINK_BODY = "Hi {{1}}, your {{2}} parcel for order {{3}} is on the way. Track your whole order here: {{4}}. Thank you, {{5}}.";
const posted = [];
let meta = () => Response.json({ messages: [{ id: `wamid.${h.T}.${posted.length}` }] });
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://graph.facebook.com/")) throw new Error("no network in this test");
  if (String(url).endsWith("/messages")) {
    posted.push(JSON.parse(init.body));
    return meta();
  }
  const template = (name, text) => ({ id: name, name, category: "UTILITY", language: "en", status: "APPROVED", components: [{ type: "BODY", text }] });
  return Response.json({ data: [template("courier_parcel_packed", BODY), template("courier_tracking_link", LINK_BODY)] });
};
const accepted = meta;
const metaSays = async (answer, run) => {
  meta = answer;
  try {
    return await run();
  } finally {
    meta = accepted;
  }
};

const { NextRequest } = h.require("next/server");
const { POST } = app("src/app/api/webhooks/erp/route.ts");
const { COMPANY_FLOW_SETS, validateGraph, templateGaps, graphForCompany } = app("src/lib/automation/flows/index.ts");
const { buildTemplateSendGraph } = app("src/lib/automation/flows/shared.ts");

const call = async (key, body) => {
  const res = await POST(new NextRequest("https://zz.localhost/api/webhooks/erp", { method: "POST", headers: { "x-connect-key": key }, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};
const CODE = `ZZ${h.T}`.toUpperCase();
const PHONE = "60100000021";
const attributes = (tracking, more = {}) => ({
  company_code: CODE,
  courier: "SPX",
  sender_name: "ZZTEST Warehouse",
  pickup_address: "1 Jalan Test, 40000",
  pickup_time: "Wed 16 Dec, 09:00 - 12:00",
  tracking_no: tracking,
  order_no: `SO-${tracking}`,
  ...more,
});
const packed = (requestId, tracking, more = {}) => ({ requestId, automation: FLOW, phone: PHONE, name: "SPX", attributes: attributes(tracking), ...more });
const send = (requestId, tracking, more) => call(KEY.tms, packed(id(requestId), tracking, more));
const first = (r) => r.body.sends?.[0] ?? {};
const trackingOf = (p) => p.template?.components?.find((c) => c.type === "body")?.parameters?.[3]?.text;

try {
  // ── the flow ──
  const houzsFlow = (name) => COMPANY_FLOW_SETS.find((s) => s.slug === "houzs-century").flows.find((f) => f.name === name);
  const houzs = houzsFlow(FLOW);
  for (const name of [FLOW, LINK_FLOW]) check(!!houzsFlow(name), `Houzs has the flow ${name}`);
  for (const [slug, name] of ["houzs-century", "2990"].flatMap((s) => [FLOW, LINK_FLOW].map((n) => [s, n]))) {
    const set = COMPANY_FLOW_SETS.find((s) => s.slug === slug);
    const flow = set.flows.find((f) => f.name === name);
    const graph = flow && graphForCompany(flow.build({}), set);
    check(!!graph && validateGraph(graph).length === 0 && templateGaps(graph, set).length === 0, `${slug}, ${name}: its graph can be seeded`);
    const nodes = graph?.nodes.filter((n) => n.type === "send_template") ?? [];
    check(nodes.length === 1 && !nodes[0].data.buttons?.length, `${slug}, ${name}: one template without buttons`);
    check(flow?.triggerType === "WEBHOOK" && !flow.silent && !set.enabled, `${slug}, ${name}: seeded as a draft, switched off`);
    const words = nodes[0]?.data.message ?? "{x}";
    check(!/^\s*\{|\}\s*$/.test(words) && !/\}[^a-z0-9]*\{/i.test(words), `${slug}, ${name}: no variable at the start, at the end, or beside another`);
  }

  const graph = houzs?.build({}) ?? buildTemplateSendGraph({ templateName: "courier_parcel_packed", params: ["sender_name", "courier", "pickup_time", "tracking_no", "order_no", "pickup_address"].map((k) => `{${k}}`), message: "x" });
  await client`insert into connect.company (id, name, slug, code, created_at) values (${id("a")}, ${`ZZTEST ${h.T}`}, ${id("a")}, ${CODE}, '1990-01-01')`;
  await client`insert into connect.channel (id, company_id, display_name, phone, phone_number_id, is_default) values (${id("ch")}, ${id("a")}, 'ZZTEST', '60000000009', ${id("pn")}, true)`;
  const flowRow = async (key, name, trigger = "WEBHOOK", config = {}, steps = graph) =>
    client`insert into connect.automation (id, company_id, channel_id, name, trigger_type, trigger_config, status, enabled, graph)
      values (${id(key)}, ${id("a")}, ${id("ch")}, ${name}, ${trigger}, ${JSON.stringify(config)}::jsonb, 'PUBLISHED', true, ${JSON.stringify(steps)}::jsonb)`;
  await flowRow("packed", FLOW);
  await flowRow("other", "Zz Other Flow");

  // ── 1. the key ──
  const own = await send("r1", "TRK1");
  check(own.status === 200, `the TMS key sends its own flow (${own.status} ${own.body.error ?? ""})`);
  check((await call(KEY.tms, packed(id("x1"), "X", { automation: "Zz Other Flow" }))).status === 403, "and no other automation");
  check((await call(KEY.tms, packed(id("x2"), "X", { automation: undefined }))).status === 400, "an automation must be named");
  check((await call(KEY.tms, packed(id("x2b"), "X", { automation: "toString" }))).status === 403, "a name every object has is not a flow");
  check((await call(KEY.tms, packed(undefined, "X"))).status === 400, "a request without an id is refused: it could be sent twice");
  const gap = await call(KEY.tms, packed(id("x3"), "X", { attributes: attributes("X", { order_no: " " }) }));
  check(gap.status === 400 && /order_no/.test(gap.body.error), "a missing value is named, never sent as {order_no}");
  check((await call("wrong", packed(id("x4"), "X"))).status === 401, "an unknown key is refused");
  check((await call(KEY.conts, packed(id("x5"), "X"))).status === 403, "The Conts key cannot send it");
  check(posted.length === 1, `only the good call reached Meta (${posted.length})`);

  // ── 2. what WhatsApp answered ──
  const s1 = first(own);
  check(own.body.sends?.length === 1 && own.body.ok === true && s1.ok === true && s1.reason === null, "sent: one entry, ok true, no reason");
  check(s1.messageId === `wamid.${h.T}.1`, `messageId is WhatsApp's own (${s1.messageId})`);
  check(s1.text === "From ZZTEST Warehouse. SPX parcel, Wed 16 Dec, 09:00 - 12:00. Tracking TRK1 (order SO-TRK1). Pickup address: 1 Jalan Test, 40000. Thank you.", `text is the message as sent (${s1.text})`);
  const refusal = () => Response.json({ error: { message: "bad number", code: 131026 } }, { status: 400 });
  const no = await metaSays(refusal, () => send("r2", "TRK2"));
  check(no.status === 200 && no.body.ok === false && first(no).ok === false && first(no).messageId === null && /bad number/.test(first(no).reason), `refused: ok false with WhatsApp's reason (${JSON.stringify(no.body)})`);
  // Each of these may have reached the person: none may be called a refusal.
  const unsure = {
    silent: () => { throw new Error("socket closed"); },
    gateway: () => new Response("<html>502</html>", { status: 502 }),
    noid: () => Response.json({ messages: [] }),
  };
  for (const [k, answer] of Object.entries(unsure)) {
    const r = await metaSays(answer, () => send(`u-${k}`, `TRK-${k}`));
    check(r.status === 200 && first(r).ok === null && first(r).messageId === null && !!first(r).reason, `${k}: ok null with a reason (${JSON.stringify(r.body)})`);
  }

  // ── 3. never twice ──
  const posts = async (run) => {
    const before = posted.length;
    const value = await run();
    return { value, n: posted.length - before };
  };
  const again = await posts(() => send("r1", "TRK1"));
  check(again.n === 0 && isDeepStrictEqual(again.value.body.sends, own.body.sends), "sent before: the same sends, nothing sent");
  for (const k of Object.keys(unsure)) {
    const r = await posts(() => send(`u-${k}`, `TRK-${k}`));
    check(r.n === 0 && first(r.value).ok === null, `${k}: not known, so not sent again`);
  }
  const retry = await posts(() => send("r2", "TRK2"));
  check(retry.n === 1 && first(retry.value).ok === true, "refused before: a new request tries again");
  check((await posts(() => send("r2", "TRK2"))).n === 0, "and once it went, never again");
  const slow = async () => {
    await new Promise((r) => setTimeout(r, 150));
    return accepted();
  };
  const both = await metaSays(slow, () => posts(() => Promise.all([1, 2, 3].map(() => send("r3", "TRK3")))));
  check(both.n === 1, `three at the same moment: one message (${both.n})`);
  check(both.value.filter((r) => first(r).ok === true).length === 1 && both.value.filter((r) => first(r).ok === null).length === 2, "the others say it is not known yet");
  check((await posts(() => send("r3", "TRK3"))).n === 0, "and it is never sent again");
  // The TMS hangs up after 5 seconds: the Worker must finish and remember it.
  const context = globalThis[Symbol.for("__cloudflare-context__")];
  const kept = [];
  context.ctx = { waitUntil: (p) => kept.push(p) };
  await send("r4", "TRK4");
  delete context.ctx;
  check(kept.length > 0, "the send is kept running when the caller hangs up");
  // Cut off before the outcome was written down.
  await client`update connect.tms_request set state = 'sending', sends = '[]'::jsonb where request_id = ${id("r4")}`.catch(() => {});
  const cut = await posts(() => send("r4", "TRK4"));
  check(cut.n === 0 && first(cut.value).ok === null, "cut off half-way: not known, not sent again");

  // ── 4. only its own values ──
  await client`update connect.contact set attributes = ${JSON.stringify({ tracking_no: "SAVED", sender_name: "SAVED", ref_1: "KEEP" })}::jsonb, name = 'Saved Name' where company_id = ${id("a")} and phone = ${PHONE}`;
  const many = Array.from({ length: 6 }, (_, i) => `PAR${i}`);
  const side = await metaSays(slow, () => posts(() => Promise.all(many.map((t) => send(`p-${t}`, t)))));
  check(JSON.stringify(posted.slice(-side.n).map(trackingOf).sort()) === JSON.stringify(many), `six at the same moment for one number: each its own tracking number (${posted.slice(-side.n).map(trackingOf)})`);
  check(side.value.every((r, i) => first(r).ok === true && first(r).text?.includes(`Tracking ${many[i]} `)), "and each answer is about its own message");
  const [man] = await client`select name, attributes from connect.contact where company_id = ${id("a")} and phone = ${PHONE}`;
  check(man.name === "Saved Name" && man.attributes.tracking_no === "SAVED" && man.attributes.ref_1 === "KEEP", "nothing of the parcel is saved over the contact");
  const runs = await client`select status from connect.automation_run where automation_id = ${id("packed")}`;
  check(runs.length > 0 && runs.every((r) => r.status === "completed"), `no run replaced another (${runs.map((r) => r.status)})`);
  // A number nobody wrote to before.
  const fresh = await posts(() => Promise.all(["N1", "N2", "N3", "N4"].map((t) => send(`n-${t}`, t, { phone: "60100000022" }))));
  check(fresh.n === 4 && fresh.value.every((r) => first(r).ok === true), `four at once to a new number all go (${fresh.n})`);
  const [chats] = await client`select count(distinct c.id)::int as people, count(v.id)::int as chats from connect.contact c join connect.conversation v on v.contact_id = c.id where c.company_id = ${id("a")} and c.phone = '60100000022'`;
  check(chats.people === 1 && chats.chats === 1, `in one chat of one contact (${JSON.stringify(chats)})`);

  // ── surely not sent: said so, and tried again later ──
  await client`update connect.contact set blocked = true where company_id = ${id("a")} and phone = ${PHONE}`;
  const blocked = await posts(() => send("b1", "TRKB"));
  check(blocked.n === 0 && blocked.value.status === 409 && /blocked/.test(blocked.value.body.error) && blocked.value.body.sends?.length === 0, `a blocked number: nothing sent, and why (${JSON.stringify(blocked.value.body)})`);
  await client`update connect.contact set blocked = false where company_id = ${id("a")} and phone = ${PHONE}`;
  check((await posts(() => send("b1", "TRKB"))).n === 1, "unblocked: the next request sends it");
  await client`update connect.automation set enabled = false where id = ${id("packed")}`;
  const off = await posts(() => send("off", "TRKO"));
  check(off.n === 0 && off.value.status === 409 && /not switched on/.test(off.value.body.error), "the flow is off: nothing sent, and why");
  check((await posts(() => send("r1", "TRK1"))).value.body.sends?.[0]?.ok === true, "what was sent stays sent when the flow is off");
  await client`update connect.automation set enabled = true where id = ${id("packed")}`;
  check((await posts(() => send("off", "TRKO"))).n === 1, "switched on: the next request sends it");

  // ── the tracking link, to the customer ──
  const linkGraph = houzsFlow(LINK_FLOW)?.build({});
  if (linkGraph) await flowRow("link", LINK_FLOW, "WEBHOOK", {}, linkGraph);
  const linkValues = { company_code: CODE, customer_name: "Mei Ling", courier: "SPX", order_no: "SO-L1", tracking_link: "https://track.example.test/t/AbC-123_x?o=1&k=2", sender_name: "ZZTEST Warehouse" };
  const link = (requestId, phone, more = {}) =>
    posts(() => call(KEY.tms, { requestId: id(requestId), automation: LINK_FLOW, phone, name: "Mei Ling", attributes: { ...linkValues, ...more } }));
  const went = await link("l1", "60100000031");
  check(went.n === 1 && went.value.status === 200 && first(went.value).ok === true && !!first(went.value).messageId, `the TMS key sends the tracking link (${JSON.stringify(went.value.body)})`);
  check(first(went.value).text === `Hi Mei Ling, your SPX parcel for order SO-L1 is on the way. Track your whole order here: ${linkValues.tracking_link}. Thank you, ZZTEST Warehouse.`, `with the whole address, unchanged (${first(went.value).text})`);
  check((await link("l1", "60100000032")).n === 0, "one per SO: sent before, so not sent to another number either");
  for (const key of Object.keys(linkValues)) {
    const r = await link("l-gap", "60100000031", { [key]: "" });
    check(r.n === 0 && r.value.status === 400 && r.value.body.error.includes(key), `without ${key} it is refused, and named`);
  }
  // Refused; staff correct the number, and the TMS asks again days later.
  const wrong = await metaSays(refusal, () => link("l2", "60100000033"));
  check(first(wrong.value).ok === false, "a wrong number: ok false");
  await client`update connect.tms_request set created_at = now() - interval '9 days', updated_at = now() - interval '9 days' where request_id = ${id("l2")}`;
  const fixed = await link("l2", "60100000034", { customer_name: "Mei Ling Tan" });
  check(fixed.n === 1 && posted.at(-1).to === "60100000034" && /^Hi Mei Ling Tan,/.test(first(fixed.value).text ?? ""), `it goes to the newest number, with the newest values (${posted.at(-1).to})`);
  await client`update connect.tms_request set created_at = now() - interval '90 days', updated_at = now() - interval '90 days' where request_id = ${id("l2")}`;
  const late = await link("l2", "60100000034");
  check(late.n === 0 && isDeepStrictEqual(late.value.body.sends, fixed.value.body.sends), "and is remembered months later");

  // ── DEMO: nothing reaches WhatsApp, so nothing is called sent ──
  process.env.WHATSAPP_MODE = "DEMO";
  const demo = await posts(() => send("d1", "TRKD"));
  check(demo.n === 0 && first(demo.value).ok === false && first(demo.value).messageId === null && /DEMO/.test(first(demo.value).reason), `DEMO: ok false, and it says DEMO (${JSON.stringify(demo.value.body)})`);
  await send("d1", "TRKD");
  const [rows] = await client`select count(*)::int as n from connect.message where body like '%TRKD%'`;
  check(rows.n === 1, `asked again in DEMO, the inbox keeps one copy (${rows.n})`);
  process.env.WHATSAPP_MODE = "LIVE";
  check((await posts(() => send("d1", "TRKD"))).n === 1, "once Connect is live it is really sent");

  // ── the ERP and The Conts ──
  const erp = await posts(() => call(KEY.erp, { automation: "Zz Other Flow", phone: "60100000023", name: "Wong", attributes: { ...attributes("E1"), ref_1: "SO-1" } }));
  check(erp.n === 1 && erp.value.status === 200 && erp.value.body.ok === true && erp.value.body.runs.length === 1 && !("sends" in erp.value.body), "an ERP send answers as before");
  const [customer] = await client`select attributes from connect.contact where company_id = ${id("a")} and phone = '60100000023'`;
  check(customer.attributes.ref_1 === "SO-1", "and is saved on the contact as before");
  const all = await posts(() => call(KEY.erp, { phone: "60100000023", attributes: attributes("E2") }));
  check(all.n === 1 && ![FLOW, LINK_FLOW].some((f) => all.value.body.triggered.includes(f)), `an ERP event with no name does not message a customer about a courier (${all.value.body.triggered})`);
  const named = await posts(() => call(KEY.erp, { ...packed(id("e3"), "E3"), phone: "60100000023" }));
  const namedLink = await posts(() => call(KEY.erp, { automation: LINK_FLOW, phone: "60100000023", attributes: linkValues }));
  check(named.n === 0 && namedLink.n === 0, "nor does the ERP by their names");

  // ── the migration ──
  const flat = (s) => s.replace(/\s+/g, " ");
  const sqlFile = readFileSync(resolve(h.root, "src/db/migrations/0048_tms_request.sql"), "utf8");
  check(flat(sqlFile).includes(flat(app("src/db/ensure-tms-request.ts").TMS_REQUEST_DDL)), "the runtime table is the migration's, word for word");
} catch (e) {
  check(false, `stopped: ${e?.stack ?? e}`);
} finally {
  await client`delete from connect.tms_request where request_id like ${h.T + "%"}`.catch(() => {});
  await client`delete from connect.automation_run where automation_id like ${h.T + "%"}`.catch(() => {});
  await client`delete from connect.automation where id like ${h.T + "%"}`.catch(() => {});
  await client`delete from connect.webhook_event where payload::text like ${`%${CODE}%`}`.catch(() => {});
  await client`delete from connect.message where conversation_id in (select id from connect.conversation where channel_id like ${h.T + "%"})`.catch(() => {});
  await client`delete from connect.conversation where channel_id like ${h.T + "%"}`.catch(() => {});
  await h.cleanup();
}
done("smoke-tms-webhook");
