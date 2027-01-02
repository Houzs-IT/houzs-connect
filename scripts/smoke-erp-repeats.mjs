// Real-Postgres smoke for what passes between Connect and the ERP more than once. Runs the
// REAL ERP webhook, flow engine and sweep; the ERP is a stub and WhatsApp is never reached.
//   - an ERP event with the same requestId messages the customer once, also in the same moment;
//   - details sent earlier never replace details sent later;
//   - a customer's answer the ERP did not take is kept and sent again as it was, same callback id;
//   - a refused one, and one without luck for a day, go to a person; a newer answer wins;
//   - once the ERP has asked about the order again, an older answer is not sent by itself;
//   - "already keyed in the ERP" marks a payment the ERP never took, and can be taken back;
//   - a payment the ERP holds is closed by Finance's press in the ERP, and opened again by its undo.
// LOCALHOST ONLY — it refuses any other DATABASE_URL, and WHATSAPP_MODE=LIVE.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-erp-repeats.mjs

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
process.env.WHATSAPP_MODE = "DEMO";
process.env.ERP_CALLBACK_KEY = "smoke-key";

// The ERP: what it was sent, and what it answers.
const calls = [];
let answer = () => new Response('{"ok":true}', { status: 200 });
const ERP = { fetch: async (to, init) => { calls.push({ to: String(to?.url ?? to), body: init?.body, key: new Headers(init?.headers).get("x-chat-key") }); return answer(); } };
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url, ERP, ERP_WEBHOOK_SECRET: "smoke-hook" } };
globalThis.fetch = async (to) => { throw new Error(`nothing may leave this smoke: ${to}`); };

const { db, sql } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
await (await load("../src/db/ensure-automation-run.ts")).ensureAutomationRunColumns(db);
const { POST } = await load("../src/app/api/webhooks/erp/route.ts");
const { resendAnswers } = await load("../src/lib/automation/answer-retry.ts");
const { failedCalls } = await load("../src/lib/automation/sync-failures.ts");
const { summarise } = await load("../src/app/(app)/logs/humanise.ts");
const payments = await load("../src/lib/sync/erp-payments.ts");
await payments.ensurePaymentErpColumns(db);

const CO = "smoke-rep-co";
const cleanup = async () => {
  const contacts = sql`select id from connect.contact where company_id = ${CO}`;
  await sql`delete from connect.webhook_event where payload->>'companySlug' = ${CO} or payload->>'companyId' = ${CO} or payload->>'paymentId' like 'smoke-rep-%'`;
  await sql`delete from connect.payment where contact_id in (${contacts})`;
  await sql`delete from connect.automation_run where contact_id in (${contacts})`;
  await sql`delete from connect.message where conversation_id in (select id from connect.conversation where contact_id in (${contacts}))`;
  await sql`delete from connect.conversation where contact_id in (${contacts})`;
  await sql`delete from connect.contact where company_id = ${CO}`;
  await sql`delete from connect.automation where company_id = ${CO}`;
  await sql`delete from connect.channel where company_id = ${CO}`;
  await sql`delete from connect.company where id = ${CO}`;
};
await cleanup();
await sql`insert into connect.company (id, code, name, slug) values (${CO}, '2990', 'Smoke repeats', ${CO})`;
await sql`insert into connect.channel (id, company_id, display_name, phone) values ('smoke-rep-ch', ${CO}, 'Smoke', '60990000009')`;
const graph = {
  nodes: [
    { id: "t", type: "trigger", data: {}, position: { x: 0, y: 0 } },
    { id: "s", type: "send_text", data: { message: "Smoke: your order {ref_1}" }, position: { x: 0, y: 0 } },
    { id: "r", type: "call_rest_api", data: { method: "POST", url: "https://erp.houzscentury.com/api/chat-callback", headers: '{"X-Chat-Key":"{secret:ERP_CALLBACK_KEY}"}', body: '{"event":"{smoke_event}","ref":"{ref_1}","refs":"{refs}","callback_id":"{callback_id}"}' }, position: { x: 0, y: 0 } },
  ],
  edges: [{ id: "e1", from: "t", to: "s" }, { id: "e2", from: "s", to: "r" }],
};
await sql`insert into connect.automation (id, company_id, channel_id, name, trigger_type, trigger_config, status, enabled, graph)
  values ('smoke-rep-a', ${CO}, 'smoke-rep-ch', 'Smoke repeats', 'WEBHOOK', '{}'::jsonb, 'PUBLISHED', true, ${JSON.stringify(graph)}::jsonb)`;

const PHONE = "60990000001";
const post = async (over) => {
  const res = await POST(new Request("http://localhost/api/webhooks/erp", { method: "POST", headers: { "x-connect-key": "smoke-hook" }, body: JSON.stringify({ phone: PHONE, name: "Smoke", companySlug: CO, automation: "Smoke repeats", ...over }) }));
  return { status: res.status, body: await res.json() };
};
const messages = async () => (await sql`select count(*)::int as n from connect.message m join connect.conversation cv on cv.id = m.conversation_id join connect.contact c on c.id = cv.contact_id where c.company_id = ${CO} and m.direction = 'OUT'`)[0].n;
const order = (ref, more = {}) => ({ ref_1: ref, refs: ref, callback_id: `cb-${ref}`, smoke_event: "confirm", ...more });

// ── 1. The same ERP event, again ─────────────────────────────────
const first = await post({ requestId: "smoke-event-0001", attributes: order("SMK1") });
assert(first.status === 200 && first.body.ok && !first.body.duplicate, `carried out: ${JSON.stringify(first)}`);
assert((await messages()) === 1 && calls.length === 1, `one message: ${await messages()}, ${calls.length}`);
const again = await post({ requestId: "smoke-event-0001", attributes: order("SMK1") });
assert(again.status === 200 && again.body.duplicate === true && again.body.contactId === first.body.contactId, `the first answer again: ${JSON.stringify(again)}`);
assert((await messages()) === 1, "the customer is not messaged a second time");
const together = await Promise.all([1, 2, 3].map(() => post({ requestId: "smoke-event-0002", attributes: order("SMK1") })));
assert((await messages()) === 2, `three copies in one moment message once: ${await messages()}`);
assert(together.filter((r) => r.status === 200 && !r.body.duplicate).length === 1, `one is carried out: ${JSON.stringify(together)}`);
assert((await post({ requestId: "smoke-event-0002", phone: "60990000002" })).status === 409, "a number used for another event is refused");
assert((await post({ requestId: "x" })).status === 400, "a number that is not one is refused");
await sql`update connect.webhook_event set payload = jsonb_set(payload, '{_once}', '{"state":"sending","token":"gone","at":"2020-01-01T00:00:00Z"}'::jsonb) where payload->>'requestId' = 'smoke-event-0002'`;
const unsure = await post({ requestId: "smoke-event-0002", attributes: order("SMK1") });
assert(unsure.status === 409 && (await messages()) === 2, "stopped while sending: never sent again, however old");
await sql`update connect.webhook_event set payload = jsonb_set(payload, '{_once}', '{"state":"received","token":"gone","at":"2020-01-01T00:00:00Z"}'::jsonb) where payload->>'requestId' = 'smoke-event-0002'`;
assert((await post({ requestId: "smoke-event-0002", attributes: order("SMK1") })).status === 200 && (await messages()) === 3, "stopped before sending: carried out now");
await post({ attributes: order("SMK1") });
await post({ attributes: order("SMK1") });
assert((await messages()) === 5, "without a requestId nothing changes: each is its own event");

// ── 2. Details that arrive late ──────────────────────────────────
const sync = (sentAt, state) => post({ automation: "__erp_contact_sync__", sentAt, attributes: { smoke_state: state } });
const saved = async () => (await sql`select attributes->>'smoke_state' as s from connect.contact where company_id = ${CO} and phone = ${PHONE}`)[0].s;
await sync("2026-12-30T02:00:00Z", "new");
const late = await sync("2026-12-30T01:00:00Z", "old");
assert(late.status === 200 && (await saved()) === "new", `older details do not replace newer ones: ${await saved()}`);
await sync("2026-12-30T03:00:00Z", "newest");
assert((await saved()) === "newest", "newer ones do");
await sync(undefined, "no time");
assert((await saved()) === "no time", "without a time they are saved as before");

// ── 3. An answer the ERP did not take ────────────────────────────
const waiting = () => sql`select id, event_type, processed, payload from connect.webhook_event where source = 'erp-answer' and payload->>'companyId' = ${CO} order by created_at`;
const due = () => sql`update connect.webhook_event set payload = payload || '{"nextAt":"2020-01-01T00:00:00Z"}'::jsonb where source = 'erp-answer' and payload->>'companyId' = ${CO}`;
const logOf = async (id) => (await sql`select log from connect.automation_run where id = ${id}`)[0].log;
const sent = await messages();
answer = () => new Response("busy", { status: 503 });
calls.length = 0;
await post({ attributes: order("SMK2") });
let [row] = await waiting();
assert(row?.event_type === "waiting" && !row.processed, `kept: ${JSON.stringify(row)}`);
assert(failedCalls(await logOf(row.payload.runId)).length === 1, "the thread says it did not get through");
assert((await resendAnswers(db)).tried === 0, "not before its time");
await due();
assert((await resendAnswers(db)).tried === 1 && (await waiting())[0].event_type === "waiting" && (await waiting())[0].payload.tries === 2, "still busy: it waits on");
answer = () => new Response('{"ok":true}', { status: 200 });
await due();
const both = await Promise.all([resendAnswers(db), resendAnswers(db)]);
assert(both[0].sent + both[1].sent === 1 && calls.length === 3, `two sweeps at once send it once: ${JSON.stringify(both)}, ${calls.length}`);
assert(calls.every((c) => c.body === calls[0].body && c.key === "smoke-key") && JSON.parse(calls[0].body).callback_id === "cb-SMK2", `the same answer each time: ${JSON.stringify(calls)}`);
[row] = await waiting();
assert(row.event_type === "sent" && row.processed && failedCalls(await logOf(row.payload.runId)).length === 0, "done, and the thread stops saying it failed");
await due();
assert((await resendAnswers(db)).tried === 0, "never again after that");
assert((await messages()) === sent + 1, "sending it again never messages the customer");

const fail = async (status, attributes) => {
  answer = () => new Response("no", { status });
  await post({ attributes });
  return (await waiting()).at(-1);
};
assert((await fail(404, order("SMK3"))).event_type === "person:refused-404", "refused by the ERP: a person");
const old = await fail(503, order("SMK4"));
await sql`update connect.webhook_event set payload = payload || '{"firstAt":"2020-01-01T00:00:00.000Z","nextAt":"2020-01-01T00:00:00Z"}'::jsonb where id = ${old.id}`;
await resendAnswers(db);
assert((await sql`select event_type, processed from connect.webhook_event where id = ${old.id}`)[0].event_type === "person:no-answer", "no luck for a day: a person");

// The customer changes their mind while the first answer is still waiting.
const before = await fail(503, order("SMK5"));
const part = await fail(503, order("SMK6", { refs: "SMK6,SMK7" }));
answer = () => new Response('{"ok":true}', { status: 200 });
await post({ attributes: order("SMK5", { smoke_event: "amend", callback_id: "cb-SMK5-b" }) });
await post({ attributes: order("SMK6", { smoke_event: "amend", callback_id: "cb-SMK6-b" }) });
calls.length = 0;
await due();
const turned = await resendAnswers(db);
const type = async (id) => (await sql`select event_type from connect.webhook_event where id = ${id}`)[0].event_type;
assert(calls.length === 0 && turned.superseded === 1 && (await type(before.id)) === "superseded", `the newer answer stands: ${JSON.stringify(turned)}`);
assert((await type(part.id)) === "person:answered-again", "a newer answer for only some of its orders: a person");

// The ERP has asked about the order again (another date, say) and has no answer to that yet.
const asked = await fail(503, order("SMK8"));
const other = await fail(503, order("SMK9"));
answer = () => new Response('{"ok":true}', { status: 200 });
await post({ attributes: order("SMK8", { smoke_event: "" }) });
await post({ attributes: order("SMK10", { smoke_event: "" }) });
calls.length = 0;
await due();
await resendAnswers(db);
assert((await type(asked.id)) === "person:asked-again", `the old answer does not stand for the new question: ${await type(asked.id)}`);
assert((await type(other.id)) === "sent" && calls.length === 1, `a message about another order changes nothing: ${await type(other.id)}, ${calls.length}`);

// What System Logs says about them, and about a delivery and a staff list that stopped.
const words = (source, type, processed, payload = {}) => summarise(source, type, processed, payload);
assert(words("erp-answer", "waiting", false, row.payload).headline.includes("SMK2") && words("erp-answer", "waiting", false).tone === "warn", "a waiting answer names its order");
assert(words("erp-answer", "person:refused-404", false).tone === "bad" && /by hand/.test(words("erp-answer", "person:refused-404", false).outcome), "a refused one says what to do");
assert(words("whatsapp-check", "check:maybe-answered", false).tone === "bad" && words("whatsapp-check", "check:maybe-answered", true).tone === "ok", "a closed one is not a problem any more");
assert(/tries again by itself/.test(words("whatsapp", "message", false).outcome), "an unfinished delivery says that it is tried again");
assert(/Stopped for safety/.test(words("erp-directory", "erp-directory:blocked", true).outcome), "a stopped staff list says so");

// ── 4. Payments a person must finish ─────────────────────────────
const contactId = first.body.contactId;
const pay = async (id, sync, status = "VERIFIED") => { await sql`insert into connect.payment (id, contact_id, status, erp_sync) values (${id}, ${contactId}, ${status}, ${JSON.stringify(sync)}::jsonb)`; };
const state = async (id) => (await sql`select erp_sync from connect.payment where id = ${id}`)[0].erp_sync;
await pay("smoke-rep-p1", { status: "BLOCKED", attempts: 1, reason: "no slip" });
await pay("smoke-rep-p2", { status: "SYNCED", erpStatus: "recorded", attempts: 1 });
await pay("smoke-rep-p3", { status: "PENDING", attempts: 1 });
await pay("smoke-rep-p4", { status: "SYNCED", erpStatus: "needs_manual", attempts: 1, reason: "no order" });
await pay("smoke-rep-p5", { status: "SYNCED", erpStatus: "needs_manual", attempts: 1, reason: "no order" });
assert(await payments.markKeyed(db, "smoke-rep-p1", "Smoke Person"), "marked");
const keyed = await state("smoke-rep-p1");
assert(keyed.status === "SYNCED" && keyed.erpStatus === "keyed_by_hand" && keyed.keyed.by === "Smoke Person" && keyed.reason === "no slip", `who and when are kept: ${JSON.stringify(keyed)}`);
assert(!(await payments.markKeyed(db, "smoke-rep-p1", "Smoke Person")), "once");
assert(await payments.markKeyed(db, "smoke-rep-p1", null), "taken back");
const back = await state("smoke-rep-p1");
assert(back.status === "BLOCKED" && !back.keyed, `as it was: ${JSON.stringify(back)}`);
for (const id of ["p2", "p3", "p4"]) assert(!(await payments.markKeyed(db, `smoke-rep-${id}`, "x")), `${id}: on the order, still being sent, or finished by Finance in the ERP: not marked in Connect`);

// Finance presses "Already entered" in the ERP, and it closes here too. An undo there opens it again.
process.env.ERP_SERVICE_TOKEN = "smoke-token";
const marks = (items) => { answer = () => Response.json({ ok: true, items }); calls.length = 0; return payments.copyErpMarks(db); };
const mark = (id, entered, by = null) => ({ id, entered, at: entered ? new Date().toISOString() : null, by });
const first4 = await marks([mark("smoke-rep-p4", true, "Finance Person"), mark("smoke-rep-p5", false), mark("smoke-rep-p2", true, "x")]);
assert(first4.changed === 1 && calls.length === 1 && calls[0].to.endsWith("/api/connect/payments/marks"), `one question, one change: ${JSON.stringify(first4)}`);
assert(JSON.stringify(JSON.parse(calls[0].body)) === JSON.stringify({ ids: ["smoke-rep-p4", "smoke-rep-p5"] }), `only those the ERP holds are asked about: ${calls[0].body}`);
const closed = await state("smoke-rep-p4");
assert(closed.erpStatus === "keyed_by_hand" && closed.keyed.by === "Finance Person" && closed.keyed.from === "erp", `closed here with the name: ${JSON.stringify(closed)}`);
assert((await state("smoke-rep-p5")).erpStatus === "needs_manual" && (await state("smoke-rep-p2")).erpStatus === "recorded", "the others stay as they were");
assert(!(await payments.markKeyed(db, "smoke-rep-p4", null)), "the ERP's mark is taken back in the ERP only");
assert((await marks([mark("smoke-rep-p4", true, "Finance Person")])).changed === 0, "asked again: nothing changes");
assert((await marks([])).changed === 0 && (await state("smoke-rep-p4")).keyed, "one the ERP says nothing about stays as it is");
assert((await marks([mark("smoke-rep-p4", false)])).changed === 1, "undone in the ERP");
const reopened = await state("smoke-rep-p4");
assert(reopened.erpStatus === "needs_manual" && !reopened.keyed && reopened.reason === "no order", `as it was: ${JSON.stringify(reopened)}`);
answer = () => new Response("", { status: 404 });
let said = "";
await payments.copyErpMarks(db).catch((e) => { said = e.message; });
assert(/404/.test(said) && (await state("smoke-rep-p4")).erpStatus === "needs_manual", `an ERP that does not answer is said, and nothing changes: ${said}`);

await cleanup();
console.log(`ERP repeats smoke: ${n} assertions passed`);
process.exit(0);
