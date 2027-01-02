// Real-Postgres smoke for the self-report to the IT Hub (src/lib/health-report.ts):
// every read runs against the real tables, nothing happens without the hub key,
// sends are throttled by one marker row, and a refusal or a dead database never
// throws into the cron tick. The hub itself is a stubbed fetch.
//
// Usage (throwaway local Postgres only; it empties the tables it fills):
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' \
//     node scripts/smoke-health-report-db.mjs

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

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);

const env = { DATABASE_URL: url, FILES: { get: async () => null } };
const context = { env };
globalThis[Symbol.for("__cloudflare-context__")] = context;

const sent = [];
let answer = () => new Response('{"ok":true}', { status: 201 });
globalThis.fetch = async (to, init) => {
  sent.push({ to: String(to), init });
  return answer(String(to));
};

const { scriptDb } = await load("./_env.ts");
const { db, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const { getDb } = await load("../src/db/client.ts");
const { ensureDripTables } = await load("../src/db/ensure-drip.ts");
const { ensureAutomationRunColumns } = await load("../src/db/ensure-automation-run.ts");
const { ensurePaymentErpColumns } = await load("../src/lib/sync/erp-payments.ts");
await ensureDripTables(getDb());
await ensureAutomationRunColumns(getDb());
await ensurePaymentErpColumns(getDb());
const { OTHER_ERPS } = await load("../src/lib/erp-logins.ts");
const { sendHealthReportToHub, gatherHealth } = await load("../src/lib/health-report.ts");

const cleanup = async () => {
  await client`delete from connect.message where id like 'zz-hr-%'`;
  await client`delete from connect.automation_run where id like 'zz-hr-%'`;
  await client`delete from connect.drip_enrollment where id like 'zz-hr-%'`;
  await client`delete from connect.payment where id like 'zz-hr-%'`;
  await client`delete from connect.contact where id like 'zz-hr-%'`;
  await client`delete from connect.company where id like 'zz-hr-%'`;
  await client`delete from connect.webhook_event where id like 'zz-hr-%' or id = 'health-report' or source in ('screen', 'numbers')`;
};
await cleanup();

// 1. Not set up: nothing read, written or sent.
assert("skipped" in (await sendHealthReportToHub()), "no URL, no key: skipped");
env.IT_HUB_URL = "https://hub.test/";
assert("skipped" in (await sendHealthReportToHub()), "no key: skipped");
assert(sent.length === 0, "nothing sent");
assert((await client`select 1 from connect.webhook_event where id = 'health-report'`).length === 0, "nothing written");

const before = (await gatherHealth()).counts;
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const msg = (id, status, min, payload = null) => client`
  insert into connect.message (id, conversation_id, direction, status, body, interactive_payload, created_at)
  values (${id}, 'zz-hr-conv', 'OUT', ${status}, 'private words', ${payload}::text::jsonb, ${ago(min)})`;
await msg("zz-hr-m1", "FAILED", 5, JSON.stringify({ kind: "send_error", reason: "Refused for +60123456789" }));
await msg("zz-hr-m2", "QUEUED", 30);
await msg("zz-hr-m6", "FAILED", 5);
await client`update connect.message set failed_code = '131026', failed_title = 'Message undeliverable' where id = 'zz-hr-m6'`;
await msg("zz-hr-m3", "QUEUED", 1);
await msg("zz-hr-m4", "SENT", 1);
await client`insert into connect.message (id, conversation_id, direction, status, body, created_at)
  values ('zz-hr-m5', 'zz-hr-conv', 'IN', 'DELIVERED', 'private words', ${ago(1)})`;
const run = (id, status, min, log, resumeMin = null) => client`
  insert into connect.automation_run (id, automation_id, status, log, resume_at, created_at, updated_at)
  values (${id}, 'zz-hr-a', ${status}, ${log}::text::jsonb, ${resumeMin === null ? null : ago(resumeMin)}, ${ago(min)}, ${ago(min)})`;
await run("zz-hr-r1", "completed", 5, JSON.stringify([{ type: "call_rest_api", ok: false, at: ago(5) }]));
await run("zz-hr-r2", "completed", 5, JSON.stringify([{ type: "call_rest_api", ok: true, at: ago(5) }]));
await run("zz-hr-r3", "running", 40, "[]");
await run("zz-hr-r4", "waiting", 3000, "[]", 60);
// Ended at a "Send template" step without a template: today's counts, one from two days ago does not.
await run("zz-hr-r5", "failed", 5, JSON.stringify([{ type: "send_template", skipped: "no template chosen", at: ago(5) }]));
await run("zz-hr-r6", "failed", 3000, "[]");
await client`insert into connect.drip_enrollment (id, drip_id, contact_id, status, next_run_at) values ('zz-hr-d1', 'zz-hr-d', 'zz-hr-c', 'active', ${ago(60)})`;
const pay = (id, sync) => client`
  insert into connect.payment (id, contact_id, status, erp_sync) values (${id}, 'zz-hr-c', 'VERIFIED', ${sync}::text::jsonb)`;
await pay("zz-hr-p1", JSON.stringify({ status: "PENDING", attempts: 12 }));
await pay("zz-hr-p2", JSON.stringify({ status: "BLOCKED", attempts: 1 }));
await pay("zz-hr-p3", JSON.stringify({ status: "SYNCED", attempts: 1 }));
await client`insert into connect.webhook_event (id, source, event_type, payload, created_at)
  values ('zz-hr-w1', 'cron', 'cron:tick:error', ${JSON.stringify({ errors: { drip: "boom" } })}::text::jsonb, ${ago(10)})`;
await pay("zz-hr-p4", JSON.stringify({ status: "SYNCED", erpStatus: "needs_manual", attempts: 1 }));
await pay("zz-hr-p5", JSON.stringify({ status: "SYNCED", erpStatus: "keyed_by_hand", attempts: 1 }));
// Slips to check: nine days old is late wherever a weekend falls; the demo company's are nobody's work.
process.env.STORE_REVIEW_COMPANY_CODE = "ZZDEMO";
await client`insert into connect.company (id, code, name, slug) values ('zz-hr-co', 'ZZREAL', 'Smoke', 'zz-hr-co'), ('zz-hr-demo', 'ZZDEMO', 'Smoke demo', 'zz-hr-demo')`;
await client`insert into connect.contact (id, company_id, phone) values ('zz-hr-ct', 'zz-hr-co', '999000001'), ('zz-hr-cd', 'zz-hr-demo', '999000002')`;
await client`insert into connect.payment (id, contact_id, status, created_at) values
  ('zz-hr-s1', 'zz-hr-ct', 'PENDING', ${ago(9 * 1440)}), ('zz-hr-s2', 'zz-hr-ct', 'PENDING', ${ago(5)}), ('zz-hr-s3', 'zz-hr-cd', 'PENDING', ${ago(9 * 1440)})`;
const ev = (id, source, type, min, processed = false, payload = {}) => client`insert into connect.webhook_event (id, source, event_type, payload, processed, created_at)
  values (${id}, ${source}, ${type}, ${JSON.stringify(payload)}::text::jsonb, ${processed}, ${ago(min)})`;
await ev("zz-hr-u1", "whatsapp", "message", 15);
await ev("zz-hr-u2", "whatsapp", "message", 5); // still within its time
await ev("zz-hr-u3", "whatsapp", "message", 15, true);
await ev("zz-hr-u4", "erp", "order_event", 15); // the ERP's events are never counted
await ev("zz-hr-k1", "whatsapp-check", "check:maybe-answered", 90);
await ev("zz-hr-k2", "whatsapp-check", "check:maybe-answered", 90, true);
await ev("zz-hr-a1", "erp-answer", "waiting", 90);
await ev("zz-hr-a2", "erp-answer", "person:no-answer", 90);
await ev("zz-hr-a3", "erp-answer", "sent", 90, true);
// The other ERPs' last run was logged as good, with one of the lists held back.
await ev("zz-hr-l1", "erp-org", "erp-org:ok", 60, true);
await ev("zz-hr-l2", "erp-directory", "erp-directory:ok", 1620, true, { hookka: { created: 0 } });
await ev("zz-hr-l3", "erp-directory", "erp-directory:ok", 30, true, { hookka: { created: 0 }, conts: { blocked: true } });
env.ERP_SERVICE_TOKEN = "test";
for (const { urlVar, keyVar } of Object.values(OTHER_ERPS)) Object.assign(env, { [urlVar]: "https://erp.test", [keyVar]: "test" });
// A call that failed and got through later is not a failure any more.
await run("zz-hr-r7", "completed", 5, JSON.stringify([{ type: "call_rest_api", ok: false, at: ago(5), resentAt: ago(1) }]));
await msg("zz-hr-m7", "FAILED", 5);
await client`update connect.message set failed_code = '131049' where id = 'zz-hr-m7'`;
// A photo WhatsApp did not answer for: still drawn as a photo, and it says why it failed.
await msg("zz-hr-m8", "FAILED", 4, JSON.stringify({ kind: "media", failed: { reason: "No answer for the photo", unknown: true } }));
// Screen and server errors: the same one twice is one row counted twice.
const { saveScreenError, MAX_ROWS_PER_HOUR } = await load("../src/lib/screen-errors-store.ts");
const { onRequestError } = await load("../src/instrumentation.ts");
const shown = { kind: "screen", path: "/inbox/:id", name: "TypeError", version: "abc123", status: null };
await saveScreenError(shown);
await saveScreenError(shown);
await onRequestError(new RangeError("private words"), { path: "/inbox/zz1?q=private" }, { routePath: "/(app)/inbox/[id]/page" });
await client`insert into connect.webhook_event (id, source, event_type, payload, created_at) values
  ('zz-hr-n1', 'numbers', 'numbers:status:ok', ${JSON.stringify({ numbers: [{ name: "Demo Shop", display: "+60 12-345 6789", connection: "CONNECTED", qualityRating: "GREEN", limitTier: "TIER_250" }] })}::text::jsonb, ${ago(60)}),
  ('zz-hr-o1', 'erp-org', 'erp-org:ok', '{}'::jsonb, ${ago(600)}), ('zz-hr-o2', 'erp-org', 'erp-org:error', '{}'::jsonb, ${ago(60)})`;
const saved = await client`select event_type, payload from connect.webhook_event where source = 'screen' order by event_type`;
assert(saved.length === 2 && saved[0].payload.n === 2 && saved[1].payload.path === "/inbox/[id]" && saved[1].payload.status === 500, `rows: ${JSON.stringify(saved)}`);
assert(!/private/.test(JSON.stringify(saved)), "no message or query is kept");

// 2. Every read works and counts the right rows.
env.IT_HUB_API_KEY = "test-key";
const first = await sendHealthReportToHub({ summary: {}, errors: { campaigns: "boom" } });
assert(first.sent === true && first.status === 201, `sent: ${JSON.stringify(first)}`);
assert(sent[0].to === "https://hub.test/api/v1/sys/health", `address: ${sent[0].to}`);
assert(sent[0].init.headers.Authorization === "Bearer test-key" && sent[0].init.signal, "signed, with a time limit");
const report = JSON.parse(sent[0].init.body);
assert(report.ok && report.db.ok && report.storage.ok, "database and files answer");
assert(!report.checks.some((c) => c.value === "?"), `every read worked: ${JSON.stringify(report.checks)}`);
const added = (k) => report.counts[k] - (before[k] ?? 0);
for (const [k, want] of Object.entries({
  messages_in_24h: 1, messages_out_24h: 7, messages_failed_24h: 4, messages_unreachable_24h: 1, messages_held_by_whatsapp_24h: 1, errors_24h: 3, messages_waiting_over_15m: 1,
  automation_failed_calls_24h: 1, automation_stuck: 2, automation_overdue: 1,
  drip_overdue: 1, payments_pending_erp: 1, payments_blocked_erp: 1, payments_to_finish_in_erp: 1, payment_slips_late: 1,
  deliveries_unfinished: 1, deliveries_for_person: 1, erp_answers_waiting: 1, erp_answers_for_person: 1, messages_unknown_24h: 1, tick_errors_24h: 1,
})) assert(added(k) === want, `${k}: ${added(k)} (want ${want})`);
assert(report.counts.database_size_mb > 0 && report.counts.connect_size_mb >= 0, "sizes measured");
assert(report.counts.connect_size_mb <= report.counts.database_size_mb, "Connect is part of the database");
const light = (key) => report.checks.find((c) => c.key === key);
assert(light("staff_lists").status === "warning" && light("staff_lists").summary === "Houzs ERP: failed, last good copy 1 hour ago. Hookka and The Conts: stopped for safety, too many people to switch off, last good copy 27 hours ago", `staff lists: ${JSON.stringify(light("staff_lists"))}`);
assert(light("erp_payments").status === "warning" && light("messages_unfinished").status === "critical" && light("scheduled_jobs").status === "ok", "the lights");
assert(report.problems.some((p) => p.error === "No answer for the photo"), "a photo that failed says why");
assert(report.problems.some((p) => p.where === "drip" && p.error === "boom"), "the failed job is listed");
assert(report.problems.some((p) => p.where === "WhatsApp"), "the failed message is listed");
assert(report.problems.some((p) => p.error === "131026 · Message undeliverable"), "a reason that came back later is listed too");
assert(!/private words|123456789/.test(sent[0].init.body), "no message text or phone number leaves");
assert(report.problems.some((p) => p.where === "/inbox/:id" && p.error === "TypeError, version abc123, 2 times in one hour"), "the screen error is listed");
// The lists follow the report, with the same key.
assert(sent.length === 2 && sent[1].to === "https://hub.test/api/v1/sys/health/details" && sent[1].init.headers.Authorization === "Bearer test-key", "the lists are sent after it");
const { jobs, errors, services } = JSON.parse(sent[1].init.body).sections;
const job = (name) => jobs.rows.find((r) => r.name.startsWith(name));
assert(job("Follow-up").status === "warning" && job("Follow-up").last_good_at === report.time, `failed earlier today, fine now: ${JSON.stringify(job("Follow-up"))}`);
assert(job("Scheduled campaigns").last_good_at === null && /boom/.test(job("Scheduled campaigns").note), "failing now");
assert(job("Staff list from Houzs").last_good_at && job("Staff list from Houzs").last_at > job("Staff list from Houzs").last_good_at, "the last run and the last good run of a daily job");
assert(errors.total === 2 && errors.rows[0].kind === "Request failed" && errors.rows[1].count === 2, `errors: ${JSON.stringify(errors)}`);
assert(services.rows[0].name === "WhatsApp number: Demo Shop" && !/345/.test(sent[1].init.body) && !/private/.test(sent[1].init.body), "the business name, never the number");
const [{ payload: marker }] = await client`select payload from connect.webhook_event where id = 'health-report'`;
assert(marker.jobs.drip === report.time && !("campaigns" in marker.jobs), "the last good runs are kept for the next send");
// A flood of different addresses stops at the hour's limit; a row already there still counts.
for (let i = 0; i < MAX_ROWS_PER_HOUR + 10; i++) await saveScreenError({ ...shown, path: `/zz-${i}` });
await saveScreenError(shown);
const [{ rows: kept }] = await client`select count(*)::int as rows from connect.webhook_event where source = 'screen'`;
const [{ n: again }] = await client`select (payload->>'n')::int as n from connect.webhook_event where source = 'screen' and payload->>'path' = '/inbox/:id'`;
assert(kept <= MAX_ROWS_PER_HOUR && again === 3, `limited: ${kept} rows, ${again}`);

// 3. Throttled; a refusal is recorded on the one marker row and does not throw.
assert("skipped" in (await sendHealthReportToHub()) && sent.length === 2, "throttled");
await client`update connect.webhook_event set created_at = ${ago(5)} where id = 'health-report'`;
answer = () => new Response("no", { status: 401 });
const refused = await sendHealthReportToHub();
assert(refused.sent === false && refused.status === 401, "a refusal is returned");
await client`update connect.webhook_event set created_at = ${ago(5)} where id = 'health-report'`;
answer = () => { throw new Error("network down"); };
assert((await sendHealthReportToHub()).sent === false, "no network does not throw");
const marks = await client`select event_type from connect.webhook_event where source = 'hub-health'`;
await client`update connect.webhook_event set created_at = ${ago(5)} where id = 'health-report'`;
answer = (to) => (to.endsWith("/details") ? new Response("no", { status: 404 }) : new Response("{}", { status: 201 }));
assert((await sendHealthReportToHub()).sent === true, "an older hub that refuses the lists changes nothing");
assert(marks.length === 1 && marks[0].event_type === "hub:health:error", `one row: ${JSON.stringify(marks)}`);
await cleanup();

// 4. A dead database is still reported, as not ok.
answer = () => new Response("{}", { status: 201 });
env.DATABASE_URL = "postgres://postgres:postgres@localhost:1/postgres?sslmode=disable";
context.env = { ...env }; // a new key, so getDb() opens a new client
assert((await sendHealthReportToHub()).sent === true, "sent without a database");
const dead = JSON.parse(sent.at(-2).init.body);
assert(JSON.parse(sent.at(-1).init.body).sections.errors.status === "not_measured", "with no database no list is called fine");
assert(dead.ok === false && dead.db.ok === false, `not ok: ${sent.at(-1).init.body}`);

console.log(`health report db smoke: ${n} assertions passed`);
process.exit(0);
