// Real-Postgres smoke for the WhatsApp deliveries kept while Connect is closed for maintenance:
// the REAL gate (src/lib/system-upgrade/), the REAL message handling and flows. The IT Hub and the
// file store are stand-ins, WhatsApp is never reached (DEMO mode).
//   - WhatsApp is told "received" only when the delivery is stored, and nobody else can store one;
//   - a stop at every step loses nothing and never answers a customer twice;
//   - copies of one delivery are one message; a customer's answers keep their order;
//   - what did not clearly end well stays, and a person is told.
// LOCALHOST ONLY — it refuses any other DATABASE_URL, and WHATSAPP_MODE=LIVE.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-held-deliveries.mjs

import { createHash, createHmac, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";
import { memoryBucket } from "./lib/memory-bucket.mjs";

registerCjs();
registerEsm();
const load = async (path) => {
  const m = await import(path);
  return m.default ?? m;
};
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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
process.env.WHATSAPP_MODE = "DEMO";
const APP_SECRET = "smoke-held-app-secret";
process.env.WHATSAPP_APP_SECRET = APP_SECRET;

const bucket = memoryBucket();
const KEY1 = `1:${randomBytes(32).toString("base64")}`;
const env = { DATABASE_URL: url, FILES: bucket, SYSTEM_UPGRADE_CODE: "CONNECT", SYSTEM_UPGRADE_HOLD_KEYS: KEY1, WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_MODE: "DEMO", CRON_SECRET: "smoke-held-cron" };
globalThis[Symbol.for("__cloudflare-context__")] = { env };

const { db, sql } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(root, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
for (const [file, name] of [["auto-reply", "ensureAutoReplyTable"], ["auto-assign", "ensureAutoAssignTable"], ["activity-log", "ensureActivityLogTable"], ["access", "ensureAccessTables"]]) {
  await (await load(`../src/db/ensure-${file}.ts`))[name](db);
}
const { POST } = await load("../src/app/api/webhooks/whatsapp/route.ts");
const { POST: CRON } = await load("../src/app/api/cron/route.ts");
const { systemUpgradeGate } = await load("../src/lib/system-upgrade/gate.ts");
const { forgetUpgradeState } = await load("../src/lib/system-upgrade/state.ts");
const { forgetHeld } = await load("../src/lib/system-upgrade/held.ts");
const { putBackHeld } = await load("../src/lib/system-upgrade/put-back.ts");
const { auditActorOf } = await load("../src/db/audit-actor.ts");

// ── The switch ───────────────────────────────────────────────────────────────
let systems = {};
const realFetch = globalThis.fetch;
globalThis.fetch = async (u, init) => {
  if (String(u) === "https://support.houzscentury.com/api/system-upgrade/state") return Response.json({ v: 1, now: new Date().toISOString(), systems });
  if (/^https?:\/\/(localhost|127\.0\.0\.1)/.test(String(u))) return realFetch(u, init);
  throw new Error(`smoke: no outside call (${u})`);
};
const at = (ms) => new Date(ms).toISOString();
const turn = (on) => {
  const s = Date.now() - 10 * 60_000;
  systems = { CONNECT: { changedAt: Date.now(), on, windowId: "w", startsAt: at(s), serverClosesAt: at(s + 90_000), expectedEndAt: null, endedAt: null, note: {}, testerHash: null } };
  forgetUpgradeState();
  forgetHeld();
};

const SLUG = "smoke-held-co";
const PN = ["smoke-held-pn1", "smoke-held-pn2"];
const WELCOME = "Smoke welcome: we have your message.";
const PREFIX = "system-upgrade/CONNECT/";
const box = (part = "held/") => [...bucket.files.keys()].filter((k) => k.startsWith(PREFIX + part)).sort();
let ids = 0;
const wrap = (value) => ({ entry: [{ changes: [{ field: "messages", value }] }] });
const delivery = (phone, what = { type: "text", text: { body: "hello" } }, pn = PN[0]) => {
  const wamid = `wamid.smoke-held-${++ids}`;
  return { wamid, body: wrap({ metadata: { phone_number_id: pn }, contacts: [{ wa_id: phone, profile: { name: "Smoke" } }], messages: [{ from: phone, id: wamid, ...what }] }) };
};
const tap = (phone, id, on) => delivery(phone, { type: "interactive", interactive: { button_reply: { id, title: id } }, ...(on ? { context: { id: on } } : {}) });
/** WhatsApp sends something: through the gate, and to the webhook when the gate lets it. */
const arrive = async (body, { sign = APP_SECRET, e = env } = {}) => {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const headers = { "x-hub-signature-256": `sha256=${createHmac("sha256", sign).update(raw).digest("hex")}` };
  const request = () => new Request("http://localhost/api/webhooks/whatsapp", { method: "POST", body: raw, headers });
  const res = (await systemUpgradeGate(request(), e, () => {})) ?? (await POST(request()));
  await new Promise((r) => setTimeout(r, 3)); // the next one arrives later
  return { status: res.status, held: (await res.json()).held === true };
};
const putBack = () => putBackHeld(db, env);
/** The real store refuses a second write to one file within a second. */
const oneWriteASecond = () => {
  const last = new Map();
  bucket.fail = (op, key) => {
    if (op !== "put") return;
    if (Date.now() - (last.get(key) ?? 0) < 1_000) throw new Error("429");
    last.set(key, Date.now());
  };
};
/** As if the box had been filled that long ago. */
const ago = async (minutes) => {
  const { seal, unseal } = await load("../src/lib/system-upgrade/held.ts");
  for (const key of box()) {
    const name = key.slice(`${PREFIX}held/`.length);
    const text = await unseal(env, name, new TextDecoder().decode(bucket.files.get(key).data));
    const old = new Date(Date.parse(name.slice(0, 24)) - minutes * 60_000).toISOString() + name.slice(24);
    bucket.files.delete(key);
    await bucket.put(`${PREFIX}held/${old}`, await seal(env, old, text));
  }
};
const chat = async (phone) => {
  const rows = await sql`select m.direction, m.body, m.wa_message_id, m.created_at, m.status, cv.unread_count as unread from connect.message m
    join connect.conversation cv on cv.id = m.conversation_id join connect.contact ct on ct.id = cv.contact_id where ct.phone = ${phone} order by m.created_at`;
  return { in: rows.filter((r) => r.direction === "IN"), out: rows.filter((r) => r.direction === "OUT").map((r) => r.body), rows, unread: rows[0]?.unread };
};
const eventOf = async (wamid) => await sql`select id, source, event_type, processed from connect.webhook_event where payload::text like ${`%"${wamid}"%`} order by created_at`;
const stop = (name, when, on, cond = "") => sql.unsafe(`
  create or replace function connect.smoke_held_break() returns trigger language plpgsql as $$ begin raise exception 'smoke: stopped here'; end $$;
  create trigger ${name} before ${when} on connect.${on} for each row ${cond} execute function connect.smoke_held_break();`);
const mend = (name, on) => sql.unsafe(`set client_min_messages = warning; drop trigger if exists ${name} on connect.${on}`);
const TRIGGERS = [["smoke_held_row", "webhook_event"], ["smoke_held_step", "webhook_event"], ["smoke_held_end", "webhook_event"], ["smoke_held_msg", "message"], ["smoke_held_pay", "payment"], ["smoke_held_contact", "contact"]];

const cleanup = async () => {
  for (const [name, on] of TRIGGERS) await mend(name, on);
  await sql`delete from connect.webhook_event where payload::text like '%smoke-held%' or id like 'held-%' or source = 'cron'`;
  const [co] = await sql`select id from connect.company where slug = ${SLUG}`;
  if (!co) return;
  const customers = sql`select id from connect.contact where company_id = ${co.id}`;
  const chats = sql`select id from connect.conversation where contact_id in (${customers})`;
  await sql`delete from connect.driver_event where contact_id in (${customers})`;
  await sql`delete from connect.api_key where company_id = ${co.id}`.catch(() => {});
  await sql`delete from connect.automation_run where contact_id in (${customers})`;
  await sql`delete from connect.automation where company_id = ${co.id}`;
  await sql`delete from connect.payment where contact_id in (${customers})`;
  await sql`delete from connect.message where conversation_id in (${chats})`;
  await sql`delete from connect.conversation where contact_id in (${customers})`;
  await sql`delete from connect.contact where company_id = ${co.id}`;
  await sql`delete from connect.channel where company_id = ${co.id}`;
  await sql`delete from connect.member where company_id = ${co.id}`;
  await sql`delete from connect.auto_reply where company_id = ${co.id}`;
  await sql`delete from connect.company where id = ${co.id}`;
};

const quiet = console.error;
console.error = () => {};
try {
  await cleanup();
  const [co] = await sql`insert into connect.company (id, name, slug) values ('smoke-held-co', 'Smoke Held Co', ${SLUG}) returning id`;
  for (const [i, pn] of PN.entries()) {
    await sql`insert into connect.channel (id, company_id, display_name, phone, phone_number_id, mode, is_default)
      values (${`smoke-held-line${i}`}, ${co.id}, ${`Smoke line ${i}`}, ${`6010000003${i}`}, ${pn}, 'DEMO', ${i === 0})`;
  }
  await sql`insert into connect.auto_reply (id, company_id, welcome_enabled, welcome_text, welcome_after_hours) values ('smoke-held-reply', ${co.id}, true, ${WELCOME}, 24)`;

  // ── 1. Kept, or not called received ──
  turn(true);
  const first = delivery("60111114100");
  let r = await arrive(first.body);
  assert(r.status === 200 && r.held && box().length === 1, `kept while closed: ${JSON.stringify(r)}`);
  const lying = new TextDecoder().decode(bucket.files.get(box()[0]).data);
  assert(!/60111114100|hello|wamid/.test(lying), "and nobody can read it in the file store");
  assert((await eventOf(first.wamid)).length === 0, "the database is not used");
  r = await arrive(delivery("60111114101").body, { sign: "somebody else" });
  assert(r.status === 401 && box().length === 1, "what WhatsApp did not sign is not kept");
  for (const [why, e] of [["no key", { ...env, SYSTEM_UPGRADE_HOLD_KEYS: undefined }], ["a broken key", { ...env, SYSTEM_UPGRADE_HOLD_KEYS: "1:short" }], ["no file store", { ...env, FILES: undefined }], ["a preview", { ...env, CONNECT_PREVIEW: "1" }]]) {
    r = await arrive(delivery("60111114101").body, { e });
    assert(r.status === 503 && !r.held, `${why}: WhatsApp is asked to send it again, got ${r.status}`);
  }
  bucket.fail = (op) => {
    if (op === "put") throw new Error("store down");
  };
  r = await arrive(delivery("60111114101").body);
  bucket.fail = null;
  assert(r.status === 503 && box().length === 1, "the file store fails: not called received");
  assert((await putBack()).stopped === "closed again" && box().length === 1, "nothing is put back while closed");

  // ── 2. Put back: one message, answered once, with the time it arrived ──
  const second = await arrive(first.body); // WhatsApp repeats the same delivery
  assert(second.held && box().length === 2, "a repeat is kept as well");
  turn(false);
  let out = await putBack();
  let c = await chat("60111114100");
  assert(out.done === 2 && !out.waiting && box().length === 0 && box("failed/").length === 0, `both are through: ${JSON.stringify(out)}`);
  assert(c.in.length === 1 && c.unread === 1 && c.out.join() === WELCOME, `one message, one answer: ${JSON.stringify(c)}`);
  let e = await eventOf(first.wamid);
  assert(e.length === 2 && e.every((x) => x.processed && x.source === "whatsapp") && e[0].event_type === "handled:1-message(s);kept-during-maintenance", `the log says so: ${JSON.stringify(e)}`);
  await arrive(first.body);
  assert((await chat("60111114100")).in.length === 1, "a repeat after the opening is a repeat");

  // ── 3. A stop at every step ──
  const steps = [
    ["the store does not give it back", () => void (bucket.fail = (op, k) => { if (op === "get" && k.includes("/held/")) throw new Error("down"); }), () => void (bucket.fail = null)],
    ["its row cannot be written", () => stop("smoke_held_row", "insert", "webhook_event"), () => mend("smoke_held_row", "webhook_event")],
    ["the message cannot be saved", () => stop("smoke_held_msg", "insert", "message", "when (new.direction = 'IN')"), () => mend("smoke_held_msg", "message")],
    ["its saving cannot be written down", () => stop("smoke_held_step", "update", "webhook_event", `when (new.payload->>'_work' like '%"saved"%')`), () => mend("smoke_held_step", "webhook_event")],
    ["it is saved, and stops before the answer", () => stop("smoke_held_step", "update", "webhook_event", `when (new.payload->>'_work' like '%"flows"%')`), () => mend("smoke_held_step", "webhook_event")],
    ["the end cannot be written down", () => stop("smoke_held_end", "update", "webhook_event", "when (new.processed)"), () => mend("smoke_held_end", "webhook_event")],
    ["it is done but cannot be taken out", () => void (bucket.fail = (op, k) => { if (op === "delete" && k.includes("/held/")) throw new Error("down"); }), () => void (bucket.fail = null)],
  ];
  let phone = 60111114200;
  for (const [what, breakIt, fix] of steps) {
    phone++;
    turn(true);
    const d = delivery(String(phone));
    const behind = delivery(String(phone + 50));
    assert((await arrive(d.body)).held && (await arrive(behind.body)).held, `${what}: kept`);
    turn(false);
    await breakIt();
    const broke = await putBack().catch(() => ({ waiting: true }));
    await fix();
    assert(broke.waiting && box().length === 2, `${what}: it stays, and so does the one behind it (${box().length})`);
    assert((await chat(String(phone + 50))).in.length === 0, `${what}: the one behind it does not overtake`);
    out = await putBack();
    c = await chat(String(phone));
    assert(out.done === 2 && box().length === 0 && box("failed/").length === 0, `${what}: then both go through, got ${JSON.stringify(out)}`);
    assert(c.in.length === 1 && c.unread === 1 && c.out.join() === WELCOME, `${what}: one message, one answer, got ${JSON.stringify([c.in.length, c.unread, c.out])}`);
  }

  // Stopped while answering: the customer may have been answered, so a person looks.
  turn(true);
  const mid = delivery("60111114300");
  await arrive(mid.body);
  await arrive(delivery("60111114301").body);
  turn(false);
  await stop("smoke_held_step", "update", "webhook_event", `when (new.payload->>'_work' like '%"done"%')`);
  out = await putBack();
  await mend("smoke_held_step", "webhook_event");
  assert(out.waiting && (await chat("60111114300")).out.length === 1, "it broke off after the answer went out");
  // Even the move to a person breaks off once.
  bucket.fail = (op, k) => {
    if (op === "put" && k.includes("/failed/")) throw new Error("down");
  };
  await putBack().catch(() => {});
  bucket.fail = null;
  assert(box().length === 2, "it is not taken out before the copy for a person is written");
  out = await putBack();
  e = await eventOf(mid.wamid);
  assert(out.toPerson === 1 && out.done === 1 && box().length === 0 && box("failed/").length === 1, `a person has it, and the next one went on: ${JSON.stringify(out)}`);
  assert(e[0].source === "whatsapp-check" && e[0].event_type === "check:maybe-answered" && !e[0].processed && (await chat("60111114300")).out.length === 1, `never a second answer: ${JSON.stringify(e)}`);
  await putBack();
  assert(box("failed/").length === 1, "it stays until a person has looked");
  await sql`update connect.webhook_event set processed = true where id = ${e[0].id}`;
  await putBack();
  assert(box("failed/").length === 0, "and is cleared then");

  // Saved, stopped before the answer, and a colleague wrote to the customer meanwhile: no automatic words after that.
  turn(true);
  const byHand = delivery("60111114303");
  await arrive(byHand.body);
  turn(false);
  await stop("smoke_held_step", "update", "webhook_event", `when (new.payload->>'_work' like '%"flows"%')`);
  await putBack();
  await mend("smoke_held_step", "webhook_event");
  await sql`insert into connect.message (id, conversation_id, direction, type, body, status, is_bot)
    select 'smoke-held-byhand', conversation_id, 'OUT', 'TEXT', 'by hand', 'SENT', false from connect.message where wa_message_id = ${byHand.wamid}`;
  out = await putBack();
  e = await eventOf(byHand.wamid);
  assert(out.toPerson === 1 && e[0].event_type === "check:not-answered" && (await chat("60111114303")).out.join() === "by hand", `left to the colleague: ${JSON.stringify(e)}`);
  await sql`update connect.webhook_event set processed = true where id = ${e[0].id}`;
  await putBack();

  // Five tries, then a person.
  turn(true);
  const never = delivery("60111114302");
  await arrive(never.body);
  turn(false);
  await stop("smoke_held_msg", "insert", "message", "when (new.direction = 'IN')");
  for (let i = 0; i < 5; i++) assert((await putBack()).stopped === "one did not go through", `try ${i + 1}`);
  out = await putBack();
  await mend("smoke_held_msg", "message");
  e = await eventOf(never.wamid);
  assert(out.toPerson === 1 && e[0].event_type === "check:gave-up" && box().length === 0 && box("failed/").length === 1, `then a person is asked: ${JSON.stringify(e)}`);
  await sql`update connect.webhook_event set processed = true where id = ${e[0].id}`;

  // ── 4. Confirm, then Amend ──
  const node = (id, type, data = {}) => ({ id, type, data, position: { x: 0, y: 0 } });
  const graph = {
    nodes: [
      node("t", "trigger"),
      node("q", "ask_buttons", { message: "Smoke: is the date fine?", buttons: [{ id: "confirm", label: "Confirm" }, { id: "amend", label: "Amend" }] }),
      node("yes", "ask_buttons", { message: "Smoke: confirmed", buttons: [{ id: "amend", label: "Amend" }] }),
      node("no", "send_text", { message: "Smoke: amended after confirming" }),
      node("x", "send_text", { message: "Smoke: amended first" }),
    ],
    edges: [{ id: "1", from: "t", to: "q" }, { id: "2", from: "q", to: "yes", branch: "confirm" }, { id: "3", from: "q", to: "x", branch: "amend" }, { id: "4", from: "yes", to: "no", branch: "amend" }],
  };
  await sql`insert into connect.automation (id, company_id, channel_id, name, trigger_type, trigger_config, status, enabled, graph)
    values ('smoke-held-flow', ${co.id}, 'smoke-held-line0', 'Smoke held', 'NEW_INCOMING_MESSAGE', '{"event":"new_message"}'::jsonb, 'PUBLISHED', true, ${JSON.stringify(graph)}::jsonb)`;
  const asked = async (p) => {
    await arrive(delivery(p).body);
    assert((await chat(p)).out.join() === "Smoke: is the date fine?", `the question is out: ${JSON.stringify((await chat(p)).out)}`);
  };
  const ORDER = "Smoke: is the date fine?|Smoke: confirmed|Smoke: amended after confirming";
  await asked("60111114400");
  turn(true);
  const confirm = tap("60111114400", "confirm");
  await arrive(confirm.body);
  await arrive(confirm.body);
  await arrive(tap("60111114400", "amend").body);
  await ago(180);
  turn(false);
  await Promise.all([putBack(), putBack(), putBack()]); // scheduled runs that overlap
  await putBack();
  c = await chat("60111114400");
  assert(box().length === 0 && c.out.join("|") === ORDER, `both answers count, in their order, three hours later, once each: ${JSON.stringify(c.out)}`);
  assert(Date.now() - new Date(c.in[1].created_at).getTime() > 170 * 60_000, "and the chat shows when they were pressed");

  // The Confirm lies in the box when the Amend arrives after the opening.
  await asked("60111114401");
  turn(true);
  await arrive(tap("60111114401", "confirm").body);
  turn(false);
  r = await arrive(tap("60111114401", "amend").body);
  assert(r.held && box().length === 2, "a new one joins the box while it is not empty");
  out = await putBack();
  assert(out.done === 2 && (await chat("60111114401")).out.join("|") === ORDER, `so the order holds: ${JSON.stringify((await chat("60111114401")).out)}`);
  r = await arrive(delivery("60111114402").body);
  assert(r.status === 200 && !r.held && (await chat("60111114402")).in.length === 1, "with the box empty, messages are handled at once again");
  // A server that last heard "open" a while ago does not hand a message to a database that may be moving.
  systems = { CONNECT: { ...systems.CONNECT, on: true, changedAt: Date.now() } };
  const clock = Date.now;
  Date.now = () => clock() + 20_000;
  r = await arrive(delivery("60111114404").body);
  Date.now = clock;
  assert(r.held && box().length === 1, "kept, although this server still remembered open");
  turn(false);
  await putBack();
  // The store does not answer whether the box is empty: a message is never lost over that.
  bucket.fail = (op) => {
    if (op === "list") throw new Error("down");
  };
  forgetHeld();
  r = await arrive(delivery("60111114403").body);
  bucket.fail = null;
  assert(!r.held && (await chat("60111114403")).in.length === 1, "handled at once instead");

  // Many at once: the store's limit does not stop the run, nor lock out the next one.
  turn(true);
  const many = Array.from({ length: 8 }, (_, i) => `6011111445${i}`);
  for (const p of many) await arrive(delivery(p).body);
  turn(false);
  oneWriteASecond();
  out = await putBack();
  bucket.fail = null;
  assert(out.done === 8 && !out.waiting, `eight in one run: ${JSON.stringify(out)}`);
  assert(JSON.parse(new TextDecoder().decode(bucket.files.get(`${PREFIX}put-back.json`).data)).until === 0, "and the next run may start");

  // Staging is marked as a preview, but has its own file store: the rehearsal needs it to keep messages.
  const staging = { ...env, CONNECT_PREVIEW: "1", CONNECT_STAGING: "1" };
  turn(true);
  const rehearsed = delivery("60111114470");
  assert((await arrive(rehearsed.body, { e: staging })).held, "staging keeps messages");
  turn(false);
  assert((await putBackHeld(db, staging)).done === 1 && (await chat("60111114470")).in.length === 1, "and puts them back");

  // ── 5. Late words: in the chat, no welcome hours later ──
  await sql`update connect.automation set enabled = false where id = 'smoke-held-flow'`;
  turn(true);
  await arrive(delivery("60111114500", undefined, PN[1]).body);
  await ago(60);
  turn(false);
  await putBack();
  c = await chat("60111114500");
  assert(c.in.length === 1 && c.unread === 1 && c.out.length === 0, `unread for the staff, no automatic words: ${JSON.stringify(c.out)}`);
  const [line] = await sql`select cv.channel_id from connect.conversation cv join connect.contact ct on ct.id = cv.contact_id where ct.phone = '60111114500'`;
  assert(line.channel_id === "smoke-held-line1", "on the number it was sent to");

  // WhatsApp brings a message hours after it was written, two in one delivery: their own time, in their order.
  turn(true);
  const wrote = Math.floor(Date.now() / 1000) - 7_200;
  const pair = ["first", "second"].map((body, i) => ({ from: "60111114501", id: `wamid.smoke-held-pair${i}`, type: "text", timestamp: String(wrote), text: { body } }));
  await arrive(wrap({ metadata: { phone_number_id: PN[1] }, contacts: [{ wa_id: "60111114501" }], messages: pair }));
  turn(false);
  await putBack();
  c = await chat("60111114501");
  assert(c.in.map((m) => m.body).join() === "first,second" && c.in[0].created_at < c.in[1].created_at && Math.floor(new Date(c.in[0].created_at).getTime() / 1000) === wrote, `the chat shows when the customer wrote: ${JSON.stringify(c.in)}`);

  // ── 6. Delivery receipts, a payment slip, a number nobody has ──
  const [msg] = await sql`select m.id from connect.message m join connect.conversation cv on cv.id = m.conversation_id join connect.contact ct on ct.id = cv.contact_id where ct.phone = '60111114400' and m.direction = 'OUT' limit 1`;
  await sql`update connect.message set status = 'SENT', wa_message_id = 'wamid.smoke-held-out' where id = ${msg.id}`;
  turn(true);
  await arrive(wrap({ metadata: { phone_number_id: PN[0] }, statuses: [{ id: "wamid.smoke-held-out", status: "delivered" }] }));
  await arrive(wrap({ metadata: { phone_number_id: PN[0] }, statuses: [{ id: "wamid.smoke-held-out", status: "read" }] }));
  const slip = delivery("60111114600", { type: "image", image: { id: "smoke-held-slip", mime_type: "image/jpeg" } });
  await arrive(slip.body);
  await arrive(slip.body);
  const nobody = delivery("60111114601", undefined, "smoke-held-unknown");
  await arrive(nobody.body);
  await arrive("{smoke-held not json");
  turn(false);
  out = await putBack();
  assert((await sql`select status from connect.message where id = ${msg.id}`)[0].status === "READ", "receipts reach the message they are about");
  assert((await sql`select count(*)::int as n from connect.payment where receipt_media_url = 'whatsapp-media:smoke-held-slip'`)[0].n === 1, "one slip, one payment to check");
  e = await eventOf(nobody.wamid);
  assert(out.done === 4 && out.toPerson === 2 && box().length === 0 && box("failed/").length >= 2, `the other two go to a person: ${JSON.stringify(out)}`);
  assert(e[0].source === "whatsapp-check" && e[0].event_type === "check:number-not-assigned", `with the reason: ${JSON.stringify(e)}`);

  // The payment cannot be written down: the message is in the chat, and a person is told about the slip.
  turn(true);
  const lost = delivery("60111114602", { type: "image", image: { id: "smoke-held-slip2", mime_type: "image/jpeg" } });
  await arrive(lost.body);
  turn(false);
  await stop("smoke_held_pay", "insert", "payment");
  out = await putBack();
  await mend("smoke_held_pay", "payment");
  e = await eventOf(lost.wamid);
  assert(out.toPerson === 1 && e[0].event_type === "check:slip-not-read" && (await chat("60111114602")).in.length === 1, `a slip that was not written down is not lost in silence: ${JSON.stringify(e)}`);

  // ── 7. Keys ──
  turn(true);
  const oldKey = delivery("60111114700");
  await arrive(oldKey.body);
  const KEY2 = `2:${randomBytes(32).toString("base64")}`;
  turn(false);
  env.SYSTEM_UPGRADE_HOLD_KEYS = KEY2;
  await putBack().then(() => assert(false, "a missing key must be reported"), (x) => assert(/key 1/.test(x.message), x.message));
  assert(box().length === 1, "the key is missing: the delivery waits for it");
  env.SYSTEM_UPGRADE_HOLD_KEYS = `${KEY1},${KEY2}`;
  await arrive(delivery("60111114701").body);
  assert(JSON.parse(new TextDecoder().decode(bucket.files.get(box()[1]).data)).k === 2, "a new one is locked with the newest key");
  out = await putBack();
  assert(out.done === 2 && (await chat("60111114700")).in.length === 1, "both keys open");
  turn(true);
  await arrive(delivery("60111114702").body);
  const spoilt = JSON.parse(new TextDecoder().decode(bucket.files.get(box()[0]).data));
  spoilt.data = `AAAA${spoilt.data.slice(4)}`;
  await bucket.put(box()[0], JSON.stringify(spoilt));
  turn(false);
  out = await putBack();
  const [cannot] = await sql`select source, processed from connect.webhook_event where event_type = 'check:cannot-open'`;
  assert(out.toPerson === 1 && cannot?.source === "whatsapp-check" && !cannot.processed, "one that cannot be opened is reported, not dropped");

  // ── 8. The scheduled run: reminders wait until the box is empty ──
  const tick = async () => {
    const q = new Request("http://localhost/api/cron", { method: "POST", headers: { "x-cron-key": "smoke-held-cron" } });
    return (await CRON(q)).json();
  };
  turn(true);
  const last = delivery("60111114800");
  await arrive(last.body);
  turn(false);
  await stop("smoke_held_msg", "insert", "message", "when (new.direction = 'IN')");
  let t = await tick();
  await mend("smoke_held_msg", "message");
  assert(t.held.waiting && !("delays" in t) && !("campaigns" in t) && !("drip" in t) && !("stages" in t), `one waits, so the clock waits: ${JSON.stringify(Object.keys(t))}`);
  t = await tick();
  assert(t.held.done === 1 && !t.held.waiting && "delays" in t && "campaigns" in t && "stages" in t && "drip" in t, `and goes on after it: ${JSON.stringify(t)}`);

  // A run that was cut off holds the box for five minutes at most.
  turn(true);
  await arrive(delivery("60111114801").body);
  turn(false);
  await bucket.put(`${PREFIX}put-back.json`, JSON.stringify({ until: Date.now() + 60_000 }));
  assert((await putBack()).stopped === "another run is at work" && box().length === 1, "two runs never work at once");
  await bucket.put(`${PREFIX}put-back.json`, JSON.stringify({ until: Date.now() - 1 }));
  assert((await putBack()).done === 1, "a run that was cut off does not block it for ever");

  // ── A password changed at Hookka or Conts: said once, so it is kept ──
  const HK = "smoke-held-hookka-key";
  const signedOut = async (key, email, e = { ...env, HOOKKA_LOGIN_KEY: HK }) => systemUpgradeGate(new Request("http://localhost/api/erp/password-changed", { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ email }) }), e, () => {});
  await (await load("../src/lib/member-login.ts")).ensureMemberLoginColumns(db);
  await sql`insert into connect.member (id, company_id, name, email, role, login_system) values ('smoke-held-m1', ${co.id}, 'Smoke one', 'one@smoke-held.test', 'SALES', 'hookka'), ('smoke-held-m2', ${co.id}, 'Smoke two', 'ONE@smoke-held.test', 'SALES', 'conts')`;
  const ends = async () => (await sql`select sessions_valid_after as t from connect.member where id in ('smoke-held-m1', 'smoke-held-m2') order by id`).map((x) => x.t);
  turn(true);
  assert((await signedOut("wrong", "one@smoke-held.test")).status === 401 && box("signouts/").length === 0, "only an ERP's own key");
  assert((await signedOut(HK, "one@smoke-held.test", { ...env, HOOKKA_LOGIN_KEY: HK, SYSTEM_UPGRADE_HOLD_KEYS: undefined })).status === 503, "without the key it is refused, not called kept");
  const said = Date.now();
  assert((await signedOut(HK, "one@smoke-held.test")).status === 200 && box("signouts/").length === 1, "kept while closed");
  assert(!new TextDecoder().decode(bucket.files.get(box("signouts/")[0]).data).includes("smoke-held.test"), "and nobody can read it in the file store");
  turn(false);
  assert((await signedOut(HK, "one@smoke-held.test")) === null, "open: handled at once as always");
  await new Promise((done) => setTimeout(done, 50));
  const opened = Date.now();
  assert((await tick()).signOuts === 1 && box("signouts/").length === 0, "done on the first scheduled run");
  const [one, two] = (await ends()).map((t) => t && new Date(t));
  assert(one && one.getTime() >= said && one.getTime() < opened && two === null, `the sign-ins before it end, a later one and another ERP's stay: ${JSON.stringify([one, two])}`);

  // ── Calls of other systems: kept, run once, in order, and doubtful ones to a person ──
  const CALL = { ...env, ERP_WEBHOOK_SECRET: "smoke-erp", THECONTS_WEBHOOK_SECRET: "smoke-conts", DRIVER_WEBHOOK_SECRET: "smoke-driver" };
  const call = async (path, body, key, e = CALL) => {
    const auth = path.startsWith("/api/v1") ? { authorization: `Bearer ${key}` } : { "x-connect-key": key };
    const res = await systemUpgradeGate(new Request(`http://localhost${path}`, { method: "POST", headers: auth, body: typeof body === "string" ? body : JSON.stringify(body) }), e, () => {});
    await new Promise((r) => setTimeout(r, 3));
    return res && { status: res.status, ...(await res.json()) };
  };
  const notes = async (phone) => (await sql`select source, event_type, processed from connect.webhook_event where payload->>'phone' = ${phone} and id like 'held-%' order by created_at, id`);
  const ERP = "/api/webhooks/erp";
  const DRIVER = "/api/webhooks/driver";
  const V1 = "/api/v1/messages";
  const order = (phone, more = {}) => ({ companySlug: SLUG, phone, name: "Smoke order", attributes: { ref_1: "SMOKE-1" }, automation: "__erp_contact_sync__", ...more });
  turn(false);
  await putBack();
  const before = box("failed/").length;
  assert((await call(ERP, order("60111115000"), "smoke-erp")) === null, "open: an order update goes straight to its address");
  turn(true);
  for (const [path, body, key, status, why] of [
    [ERP, order("60111115000"), "wrong", 401, "a stranger"],
    [ERP, order("60111115000"), "smoke-conts", 403, "The Conts for another company"],
    [ERP, {}, "smoke-erp", 400, "no phone"],
    [ERP, "{no", "smoke-erp", 400, "not JSON"],
    [DRIVER, { phone: "1" }, "smoke-driver", 400, "no event"],
    [DRIVER, { phone: "1", event: "ARRIVED" }, "smoke-erp", 401, "another system's key"],
    [V1, { phone: "1", template: "t" }, "hc_short", 401, "not a key"],
  ]) assert((await call(path, body, key)).status === status, `${why} is told ${status}, as when open`);
  assert(box().length === 0, "and nothing of it is kept");
  assert((await call(ERP, order("60111115000"), "smoke-erp", { ...CALL, SYSTEM_UPGRADE_HOLD_KEYS: undefined })).status === 503, "without the lock it is refused, not called kept");

  const conts = await call(ERP, { companySlug: "the-conts", phone: "60111115009", automation: "Smoke guest", attributes: {} }, "smoke-conts");
  assert(conts.ok && conts.held && conts.triggered[0] === "Smoke guest", "The Conts is told it is accepted, so its staff do not send it again");
  assert((await call(ERP, order("60111115000", { attributes: { ref_1: "SMOKE-1" } }), "smoke-erp")).held, "an order update is kept");
  assert((await call(ERP, order("60111115000", { attributes: { ref_1: "SMOKE-2" } }), "smoke-erp")).held, "and a later one");
  assert((await call(ERP, order("60111115001", { automation: "Smoke no such automation" }), "smoke-erp")).held, "one whose automation does not exist");
  assert((await call(ERP, order("60111115008", { automation: "Balance Paid" }), "smoke-erp")).held, "a signal that only moves a tag");
  assert((await call(DRIVER, { companySlug: SLUG, phone: "60111115000", event: "DELIVERED" }, "smoke-driver")).held, "a driver's news is kept");
  assert(!box().some((k) => new TextDecoder().decode(bucket.files.get(k).data).includes("60111115")), "nobody can read them in the file store");
  turn(false);
  await putBack();
  const [buyer] = await sql`select attributes from connect.contact where phone = '60111115000'`;
  assert(box().length === 0 && buyer.attributes.ref_1 === "SMOKE-2" && buyer.attributes.tms_status === "Delivered", `in the order they came: ${JSON.stringify(buyer)}`);
  assert((await notes("60111115000")).every((r) => r.processed && r.event_type === "kept:done" && r.source === "maintenance"), `and written down as done: ${JSON.stringify(await notes("60111115000"))}`);
  assert((await notes("60111115008"))[0].event_type === "kept:done", "a tag nobody has is not a message for a person to send");
  assert(auditActorOf(db) === null, "what the run does next is not written down under the last caller's name");
  assert((await notes("60111115001"))[0].event_type === "check:call-nothing-sent" && box("failed/").length > before, "a message that did not go out is for a person");

  // The ERP sent it before the closing, and again while closed: carried out once, as when open.
  const { receiveErpWebhook } = await load("../src/lib/automation/erp-once.ts");
  const numbered = order("60111115005", { requestId: "smoke-held-request-1", attributes: { ref_1: "SMOKE-A" } });
  await receiveErpWebhook(numbered);
  await receiveErpWebhook(order("60111115005", { attributes: { ref_1: "SMOKE-B" } }));
  turn(true);
  await call(ERP, numbered, "smoke-erp");
  turn(false);
  await putBack();
  const refOf = async () => (await sql`select attributes from connect.contact where phone = '60111115005'`)[0].attributes.ref_1;
  assert((await refOf()) === "SMOKE-B" && (await notes("60111115005"))[0].event_type === "kept:done", `a repeat changes nothing: ${await refOf()}`);
  await sql`update connect.webhook_event set payload = jsonb_set(payload, '{_once,state}', '"sending"') where id like 'erp-%' and payload->>'requestId' = 'smoke-held-request-1'`;
  turn(true);
  await call(ERP, numbered, "smoke-erp");
  turn(false);
  await putBack();
  assert((await notes("60111115005"))[1].event_type === "check:call-maybe-done" && (await refOf()) === "SMOKE-B", "the first one stopped while sending: a person looks");

  // Broken off in the middle: never a second message.
  turn(true);
  await call(ERP, order("60111115002"), "smoke-erp");
  turn(false);
  await stop("smoke_held_contact", "insert", "contact");
  await putBack();
  await mend("smoke_held_contact", "contact");
  await putBack();
  e = await notes("60111115002");
  assert(e.length === 1 && e[0].event_type === "check:call-maybe-done" && !e[0].processed, `one that broke off is not run again: ${JSON.stringify(e)}`);
  assert((await sql`select 1 from connect.contact where phone = '60111115002'`).length === 0, "really not");

  // "The driver has arrived", hours later, is not true any more.
  turn(true);
  await call(DRIVER, { companySlug: SLUG, phone: "60111115000", event: "ARRIVED" }, "smoke-driver");
  await ago(60);
  turn(false);
  await putBack();
  assert((await notes("60111115000")).some((r) => r.event_type === "check:call-too-late" && !r.processed), "late driver news goes to a person");
  assert((await sql`select attributes from connect.contact where phone = '60111115000'`)[0].attributes.tms_status === "Delivered", "and changes nothing");

  // An outside program with an API key: the key is never stored, and is checked at the put-back.
  const good = `hc_${"a1".repeat(24)}`;
  const gone = `hc_${"b2".repeat(24)}`;
  await (await load("../src/db/ensure-settings-extras.ts")).ensureSettingsExtras(db);
  await sql`insert into connect.api_key (id, company_id, name, prefix, hash) values ('smoke-held-key', ${co.id}, 'Smoke', 'hc_a1a1', ${createHash("sha256").update(good).digest("hex")})`;
  turn(true);
  const v1 = await call(V1, { phone: "60111115000", template: "smoke_tpl", params: ["x"] }, good);
  assert(v1.status === "HELD" || v1.held, `kept: ${JSON.stringify(v1)}`);
  await call(V1, { phone: "60111115003", template: "smoke_tpl" }, gone);
  await call(V1, { phone: "60111115004", template: "smoke_tpl" }, good);
  turn(false);
  await putBack();
  const sent = await sql`select m.type from connect.message m join connect.conversation cv on cv.id = m.conversation_id join connect.contact ct on ct.id = cv.contact_id where ct.phone = '60111115000' and m.direction = 'OUT' and m.type = 'TEMPLATE'`;
  assert(sent.length === 1, `one message, once: ${sent.length}`);
  assert((await notes("60111115003"))[0].event_type === "kept:unknown-key", "a key that is not ours sends nothing");
  assert((await notes("60111115004"))[0].event_type === "check:call-refused", "a customer Connect does not know is for a person");
  assert((await sql`select 1 from connect.webhook_event where payload::text like '%a1a1a1%' or payload::text like ${`%${createHash("sha256").update(good).digest("hex")}%`}`).length === 0, "the key is in no log");

  // ── 9. What the IT Hub reads, and staging's own timer ──
  const read = async (more = {}) => {
    forgetHeld();
    return (await systemUpgradeGate(new Request("http://localhost/api/system-upgrade?detail=1"), { ...env, ...more }, () => {})).json();
  };
  assert((await read()).ready === true && (await read()).missing.length === 0, "ready");
  for (const [word, more] of [["SYSTEM_UPGRADE_HOLD_KEYS", { SYSTEM_UPGRADE_HOLD_KEYS: undefined }], ["SYSTEM_UPGRADE_HOLD_KEYS", { SYSTEM_UPGRADE_HOLD_KEYS: "1:short" }], ["CRON_SECRET", { CRON_SECRET: undefined }], ["WHATSAPP_APP_SECRET", { WHATSAPP_APP_SECRET: undefined, WHATSAPP_MODE: "LIVE" }]]) {
    const d = await read(more);
    assert(d.ready === false && d.missing.length === 1 && d.missing[0].includes(word), `not ready without ${word}: ${JSON.stringify(d.missing)}`);
  }
  assert((await read({ CRON_SECRET: undefined, CONNECT_STAGING: "1" })).ready === true, "staging has its own timer");
  bucket.fail = (op) => {
    if (op === "list") throw new Error("down");
  };
  const blind = await read();
  bucket.fail = null;
  assert(blind.ready === false && blind.held === null && blind.failed === null, `could not count is not nothing: ${JSON.stringify(blind)}`);
  forgetHeld();
  const count = async () => (await (await systemUpgradeGate(new Request("http://localhost/api/system-upgrade?detail=1"), env, () => {})).json()).held;
  turn(true);
  assert((await count()) === 0, "none yet");
  await arrive(delivery("60111114900").body);
  assert((await count()) === 1, "counted at once, while still closed");
  const noKey = { ...env, CRON_SECRET: undefined, CONNECT_PREVIEW: "1", CONNECT_STAGING: "1" };
  const { stagingTimer } = await load("../src/lib/system-upgrade/held.ts");
  const send = async (request, its) => {
    const stopped = await systemUpgradeGate(request.clone(), its, () => {});
    if (stopped) return stopped;
    globalThis[Symbol.for("__cloudflare-context__")] = { env: its };
    const res = await CRON(request);
    globalThis[Symbol.for("__cloudflare-context__")] = { env };
    return res;
  };
  forgetHeld();
  assert((await stagingTimer(noKey, send)) === 503 && box().length === 1, "staging's timer does nothing while closed");
  turn(false);
  await sql`update connect.webhook_event set processed = true where source = 'whatsapp-check'`;
  assert((await stagingTimer({ ...noKey, CONNECT_STAGING: undefined }, send)) === null && box().length === 1, "and exists on staging only");
  assert((await stagingTimer(noKey, send)) === 200 && box().length === 0 && (await chat("60111114900")).in.length === 1, "after the opening it puts them back, without a secret of its own");
  await stagingTimer(noKey, send);
  forgetHeld();
  assert((await stagingTimer(noKey, () => assert(false, "no run"))) === null, "and rests when nothing waits");

  const detail = await (await systemUpgradeGate(new Request("http://localhost/api/system-upgrade?detail=1"), env, () => {})).json();
  assert(detail.held === 0 && detail.failed === box("failed/").length && detail.state === "open", `the status says how many wait: ${JSON.stringify(detail)}`);

  console.log(`smoke-held-deliveries: ${n} assertions passed`);
} catch (e) {
  quiet(e);
  process.exitCode = 1;
} finally {
  bucket.fail = null;
  await cleanup();
  await sql.end();
}
process.exit(process.exitCode ?? 0);
