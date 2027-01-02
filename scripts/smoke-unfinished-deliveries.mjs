// Real-Postgres smoke for WhatsApp deliveries that broke off halfway, and for copies of one
// delivery that arrive in the same moment. Runs the REAL webhook and the REAL sweep
// (src/lib/whatsapp/pick-up.ts); WhatsApp itself is never reached (DEMO mode).
//   - two copies at once save one message and answer once;
//   - a delivery that broke off is finished by the sweep, and the customer is answered once;
//   - one that broke off while answering is never answered again: a person looks;
//   - a late tap is kept in the chat and goes to a person, not to the flow;
//   - a payment slip whose reading broke off becomes a payment all the same, once;
//   - the ERP's events and refused deliveries are never touched.
// LOCALHOST ONLY — it refuses any other DATABASE_URL, and WHATSAPP_MODE=LIVE.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-unfinished-deliveries.mjs

import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();
// A .ts module arrives under "default" on some Node builds.
const load = async (path) => {
  const m = await import(path);
  return m.default ?? m;
};

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { scriptDb, loadDevVars } = await load("./_env.ts");
loadDevVars();
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
if ((process.env.WHATSAPP_MODE ?? "").trim().toUpperCase() === "LIVE") throw new Error("Refusing WHATSAPP_MODE=LIVE: this smoke never sends real WhatsApp messages.");
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };
process.env.WHATSAPP_MODE = "DEMO";
process.env.WHATSAPP_APP_SECRET = "";

const { db, sql } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
for (const [file, name] of [["auto-reply", "ensureAutoReplyTable"], ["auto-assign", "ensureAutoAssignTable"], ["activity-log", "ensureActivityLogTable"], ["access", "ensureAccessTables"]]) {
  await (await load(`../src/db/ensure-${file}.ts`))[name](db);
}
const { POST } = await load("../src/app/api/webhooks/whatsapp/route.ts");
const { pickUpUnfinished } = await load("../src/lib/whatsapp/pick-up.ts");
const { processDelivery } = await load("../src/lib/whatsapp/process-inbound.ts");
const { loadRoutingTable } = await load("../src/lib/whatsapp/channels.ts");

const SLUG = "smoke-unfinished-co";
const PN = "smoke-unfinished-pn";
const WELCOME = "Smoke welcome: we have your message.";
const QUIET = new Date("2027-01-04T02:30:00Z"); // a tick in the middle of an hour: no hourly work
const cleanup = async () => {
  await sql`drop trigger if exists smoke_break on connect.webhook_event`;
  await sql`delete from connect.webhook_event where id like 'smoke-unfinished-%' or payload::text like ${`%${PN}%`}`;
  const [co] = await sql`select id from connect.company where slug = ${SLUG}`;
  if (!co) return;
  const chats = sql`select cv.id from connect.conversation cv join connect.contact ct on ct.id = cv.contact_id where ct.company_id = ${co.id}`;
  await sql`delete from connect.payment where contact_id in (select id from connect.contact where company_id = ${co.id})`;
  await sql`delete from connect.message where conversation_id in (${chats})`;
  await sql`delete from connect.conversation where id in (${chats})`;
  await sql`delete from connect.contact where company_id = ${co.id}`;
  await sql`delete from connect.channel where company_id = ${co.id}`;
  await sql`delete from connect.auto_reply where company_id = ${co.id}`;
  await sql`delete from connect.company where id = ${co.id}`;
};

let ids = 0;
const delivery = (phone, what = { type: "text", text: { body: "hello" } }, pn = PN) => {
  const wamid = `wamid.smoke-unfinished-${++ids}`;
  return { wamid, body: { entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: pn }, contacts: [{ wa_id: phone, profile: { name: "Smoke" } }], messages: [{ from: phone, id: wamid, ...what }] } }] }] } };
};
const post = (body) => POST(new Request("http://localhost/api/webhooks/whatsapp", { method: "POST", body: JSON.stringify(body) }));
/** A delivery as a stopped Worker leaves it: written down, and nothing else done. */
const left = async (body, { minutes = 5, type = "message", source = "whatsapp", processed = false } = {}) => {
  const id = `smoke-unfinished-${++ids}`;
  await sql`insert into connect.webhook_event (id, source, event_type, payload, processed, created_at)
    values (${id}, ${source}, ${type}, ${JSON.stringify(body)}::jsonb, ${processed}, now() - make_interval(mins => ${minutes}))`;
  return id;
};
const event = async (id) => (await sql`select source, event_type, processed, payload from connect.webhook_event where id = ${id}`)[0];
const eventOf = async (wamid) => (await sql`select id, source, event_type, processed from connect.webhook_event where payload::text like ${`%"${wamid}"%`}`)[0];
/** As if it had happened some minutes ago. */
const older = async (wamid, minutes = 5) => {
  await sql`update connect.webhook_event set created_at = created_at - make_interval(mins => ${minutes}) where payload::text like ${`%"${wamid}"%`}`;
  await sql`update connect.message set created_at = created_at - make_interval(mins => ${minutes}) where wa_message_id = ${wamid}`;
};
const chat = async (phone) => {
  const rows = await sql`select m.direction, m.body, m.wa_message_id, cv.unread_count as unread, cv.window_expires_at as window
    from connect.message m join connect.conversation cv on cv.id = m.conversation_id join connect.contact ct on ct.id = cv.contact_id
    where ct.phone = ${phone} order by m.created_at`;
  return { in: rows.filter((r) => r.direction === "IN"), out: rows.filter((r) => r.direction === "OUT").map((r) => r.body), unread: rows[0]?.unread, window: rows[0]?.window };
};
/** The database refuses the step mark `step`: the processing stops exactly there. */
const breakAt = (step) => sql.unsafe(`
  create or replace function connect.smoke_break() returns trigger language plpgsql as $$ begin raise exception 'smoke: stopped here'; end $$;
  create trigger smoke_break before update on connect.webhook_event for each row
    when (new.payload->>'_work' like '%"${step}"%') execute function connect.smoke_break();`);
const mend = () => sql`drop trigger smoke_break on connect.webhook_event`;
const sweep = () => pickUpUnfinished(db, QUIET);

try {
  await cleanup();
  const [co] = await sql`insert into connect.company (id, name, slug) values ('smoke-unfinished-co', 'Smoke Unfinished Co', ${SLUG}) returning id`;
  await sql`insert into connect.channel (id, company_id, display_name, phone, phone_number_id, mode, is_default)
    values ('smoke-unfinished-line', ${co.id}, 'Smoke line', '60100000020', ${PN}, 'DEMO', true)`;
  await sql`insert into connect.auto_reply (id, company_id, welcome_enabled, welcome_text, welcome_after_hours) values ('smoke-unfinished-reply', ${co.id}, true, ${WELCOME}, 24)`;
  await sweep();

  // ── 1. Copies of one delivery in the same moment ──
  for (let round = 0; round < 5; round++) {
    const phone = `6011111310${round}`;
    const d = delivery(phone);
    await Promise.all([post(d.body), post(d.body), post(d.body)]);
    const c = await chat(phone);
    assert(c.in.length === 1 && c.unread === 1, `one message, one unread (round ${round}): ${c.in.length}, ${c.unread}`);
    assert(c.out.join() === WELCOME, `answered once (round ${round}), got ${JSON.stringify(c.out)}`);
  }

  // ── 2. Stopped before anything was saved ──
  const a = delivery("60111113201");
  const aEvent = await left(a.body);
  const young = await left(delivery("60111113202").body, { minutes: 1 });
  let r = await sweep();
  let c = await chat("60111113201");
  assert(r.picked === 1 && r.finished === 1, `the one that was left is picked up, not the one a minute old: ${JSON.stringify(r)}`);
  assert(c.in.length === 1 && c.in[0].wa_message_id === a.wamid && c.unread === 1, "the message is in the chat");
  assert(c.out.join() === WELCOME, "and the customer is answered");
  const windowHours = (new Date(c.window).getTime() - Date.now()) / 3_600_000;
  assert(windowHours < 23.95, `the 24 hours run from when the customer wrote, got ${windowHours}`);
  let e = await event(aEvent);
  assert(e.processed && e.event_type === "handled:1-message(s);picked-up", `its row says so, got ${e.event_type}`);
  assert((await event(young)).event_type === "message", "the young one may still be at work");
  await sql`delete from connect.webhook_event where id = ${young}`;
  r = await sweep();
  assert(r.picked === 0 && (await chat("60111113201")).out.length === 1, "nothing is done twice");

  // ── 3. Stopped after the message was saved, before the answer ──
  const b = delivery("60111113203");
  await breakAt("flows");
  await post(b.body);
  await mend();
  c = await chat("60111113203");
  assert(c.in.length === 1 && c.out.length === 0, "saved, and not answered");
  assert((await eventOf(b.wamid)).event_type.startsWith("failed:"), "its row says it failed");
  await older(b.wamid);
  const both = await Promise.all([sweep(), sweep()]);
  assert(both[0].picked + both[1].picked === 1, `two sweeps at once: one of them has it, got ${JSON.stringify(both)}`);
  c = await chat("60111113203");
  assert(c.in.length === 1 && c.unread === 1 && c.out.join() === WELCOME, `answered once, and the message is not there twice, got ${JSON.stringify(c)}`);

  // ── 4. Stopped while it was answering: never again by itself ──
  const d = delivery("60111113204");
  await breakAt("done");
  await post(d.body);
  await mend();
  assert((await chat("60111113204")).out.join() === WELCOME, "the answer went out before it stopped");
  await older(d.wamid);
  r = await sweep();
  assert(r.toPerson === 1 && (await chat("60111113204")).out.length === 1, "a person looks; nothing is sent again");
  e = await eventOf(d.wamid);
  assert(e.source === "whatsapp-check" && e.event_type === "check:maybe-answered" && !e.processed, `its row waits for a person, got ${JSON.stringify(e)}`);
  assert((await sweep()).picked === 0, "and is not picked up again");

  // ── 5. Found too late, or the chat went on: kept in the chat, a person answers ──
  const late = delivery("60111113205", { type: "button", button: { payload: "Confirm Date", text: "Confirm Date" } });
  const lateEvent = await left(late.body, { minutes: 90 });
  await sweep();
  c = await chat("60111113205");
  assert(c.in.length === 1 && c.in[0].body === "Confirm Date" && c.out.length === 0, "an old tap is saved and starts nothing");
  assert((await event(lateEvent)).event_type === "check:not-answered", "and a person is asked");

  const before = delivery("60111113206");
  const beforeEvent = await left(before.body, { minutes: 6 });
  await post(delivery("60111113206").body);
  await sweep();
  c = await chat("60111113206");
  assert(c.in.length === 2 && c.in[0].wa_message_id === before.wamid && c.out.length === 1, `the earlier message takes its place above, and gets no answer of its own, got ${JSON.stringify(c)}`);
  assert((await event(beforeEvent)).event_type === "check:not-answered", "the customer has written since: a person");

  // ── 6. Another copy finished it ──
  const f = delivery("60111113207");
  await post(f.body);
  const copy = await left(f.body);
  await sweep();
  e = await event(copy);
  assert(e.processed && e.event_type === "handled:duplicate-only;duplicate:1", `a copy of a finished message is only a copy, got ${e.event_type}`);
  const g = delivery("60111113208");
  await post(g.body);
  await sql`delete from connect.webhook_event where payload::text like ${`%"${g.wamid}"%`}`;
  const lone = await left(g.body);
  await sweep();
  assert((await event(lone)).event_type === "check:maybe-answered" && (await chat("60111113208")).out.length === 1, "saved by it, how far is not known: a person, no second answer");

  // ── 7. Given up after three tries ──
  const h = await left(delivery("60111113209").body);
  await sql.unsafe(`create or replace function connect.smoke_break() returns trigger language plpgsql as $$ begin raise exception 'smoke: stopped here'; end $$;
    create trigger smoke_break_msg before insert on connect.message for each row execute function connect.smoke_break();`);
  try {
    for (let i = 0; i < 3; i++) {
      r = await sweep();
      assert(r.picked === 1 && r.failed === 1, `try ${i + 1} fails, got ${JSON.stringify(r)}`);
      assert((await sweep()).picked === 0, "and is not tried again at once");
      await sql`update connect.webhook_event set payload = jsonb_set(payload, '{_pickup,at}', to_jsonb(now() - interval '4 minutes')) where id = ${h}`;
    }
  } finally {
    await sql`drop trigger smoke_break_msg on connect.message`;
  }
  r = await sweep();
  assert(r.picked === 0 && r.toPerson === 1 && (await event(h)).event_type === "check:gave-up", "then a person is asked");

  // ── 8. A payment slip that could not be written down the first time ──
  const slip = delivery("60111113213", { type: "image", image: { id: "smoke-unfinished-slip", mime_type: "image/jpeg" } });
  const slips = async () => (await sql`select count(*)::int as n from connect.payment where receipt_media_url = 'whatsapp-media:smoke-unfinished-slip'`)[0].n;
  await sql.unsafe("create trigger smoke_break_pay before insert on connect.payment for each row execute function connect.smoke_break();");
  try {
    await post(slip.body);
  } finally {
    await sql`drop trigger smoke_break_pay on connect.payment`;
  }
  assert((await slips()) === 0 && !(await eventOf(slip.wamid)).processed, `the delivery is not called finished without its payment, got ${JSON.stringify(await eventOf(slip.wamid))}`);
  await older(slip.wamid, 30);
  await sweep();
  c = await chat("60111113213");
  assert((await slips()) === 1 && (await eventOf(slip.wamid)).processed, "the payment is there to check");
  assert(c.in.length === 1 && c.out.join() === WELCOME, `and the customer was answered once, got ${JSON.stringify(c.out)}`);

  // Stopped while answering as well: the payment is still written down, the customer is left to a person.
  const mid = delivery("60111113214", { type: "image", image: { id: "smoke-unfinished-slip2", mime_type: "image/jpeg" } });
  await breakAt("answered");
  await sql.unsafe("create trigger smoke_break_pay before insert on connect.payment for each row execute function connect.smoke_break();");
  try {
    await post(mid.body);
  } finally {
    await sql`drop trigger smoke_break_pay on connect.payment`;
    await mend();
  }
  await older(mid.wamid);
  await sweep();
  const paid = (await sql`select count(*)::int as n from connect.payment where receipt_media_url = 'whatsapp-media:smoke-unfinished-slip2'`)[0].n;
  assert(paid === 1 && (await eventOf(mid.wamid)).event_type === "check:maybe-answered" && (await chat("60111113214")).out.length === 1, `one payment, a person, no second answer: ${paid}, ${JSON.stringify(await eventOf(mid.wamid))}`);

  // The payment can never be written down: the person is told about the picture, not that the message is lost.
  // A text in the same delivery does not wait for it.
  const never = delivery("60111113215", { type: "image", image: { id: "smoke-unfinished-slip3", mime_type: "image/jpeg" } });
  never.body.entry[0].changes[0].value.messages.push({ from: "60111113217", id: `${never.wamid}-text`, type: "text", text: { body: "hello" } });
  await sql.unsafe("create trigger smoke_break_pay before insert on connect.payment for each row execute function connect.smoke_break();");
  try {
    await post(never.body);
    assert((await chat("60111113217")).out.join() === WELCOME, "the message behind the picture is answered at once");
    await older(never.wamid);
    for (let i = 0; i < 3; i++) {
      assert((await sweep()).failed === 1, `slip, try ${i + 1} fails`);
      await sql`update connect.webhook_event set payload = jsonb_set(payload, '{_pickup,at}', to_jsonb(now() - interval '4 minutes')) where id = ${(await eventOf(never.wamid)).id}`;
    }
    await sweep();
  } finally {
    await sql`drop trigger smoke_break_pay on connect.payment`;
  }
  assert((await eventOf(never.wamid)).event_type === "check:slip-not-read" && (await chat("60111113215")).out.length === 1, `a person records it, got ${JSON.stringify(await eventOf(never.wamid))}`);

  // ── 9. Two runs reach one message: the one that comes second neither answers nor closes the row ──
  const two = delivery("60111113216");
  await breakAt("flows");
  await post(two.body);
  await mend();
  const twoId = (await eventOf(two.wamid)).id;
  await sql`update connect.webhook_event set payload = jsonb_set(payload, array['_work', ${two.wamid}::text], '"flows"') where id = ${twoId}`;
  const second = await processDelivery(db, { eventId: twoId, entries: two.body.entry, routing: await loadRoutingTable(db), again: { at: new Date(), marks: { [two.wamid]: "saved" }, kept: false } });
  assert(second.busy === true && (await chat("60111113216")).out.length === 0, `left to the run that is answering, got ${JSON.stringify(second)}`);
  await older(two.wamid);
  await sweep();
  assert((await eventOf(two.wamid)).event_type === "check:maybe-answered", "and if that run broke off, a person still hears of it");

  // ── 10. What is not work to do ──
  const erp = await left({ phone: "60111113210", automation: "Smoke" }, { source: "erp", type: "Smoke" });
  const refused = await left({ bytes: 3 }, { type: "rejected:signature-invalid" });
  const unassigned = await left(delivery("60111113211").body, { type: "dropped:number-not-assigned:x" });
  const old = await left(delivery("60111113212").body, { minutes: 5 * 24 * 60 });
  const oldStatus = await left({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.none", status: "sent" }] } }] }] }, { minutes: 5 * 24 * 60, type: "status" });
  const status = await left({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.none", status: "sent" }] } }] }] }, { type: "status" });
  r = await sweep();
  assert(r.picked === 1 && (await event(status)).event_type === "handled:status-only", `only the recent status is finished, got ${JSON.stringify(r)}`);
  for (const [id, type] of [[erp, "Smoke"], [refused, "rejected:signature-invalid"], [unassigned, "dropped:number-not-assigned:x"], [old, "message"], [oldStatus, "status"]]) {
    assert((await event(id)).event_type === type, `${type} is left as it is`);
  }
  await pickUpUnfinished(db, new Date("2027-01-04T02:00:30Z"));
  assert((await event(old)).event_type === "check:too-old" && (await chat("60111113212")).in.length === 0, "an old message goes to a person once an hour, and is never run");
  assert((await event(oldStatus)).event_type === "status", "an old status is nobody's work");

  console.log(`smoke-unfinished-deliveries: ${n} assertions passed`);
} finally {
  await cleanup();
  await sql.end();
}
process.exit(0);
