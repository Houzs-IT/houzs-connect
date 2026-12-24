// Real-Postgres smoke for the "not delivered" alert (migration 0039).
//
// Runs the REAL recordFailure (the webhook's write) and noticesSince against a
// throwaway database: the reason and time land on the message row, a redelivered
// status does not alert again, a late failure of an old message still alerts,
// the bell and the poller agree, and nobody sees another's.
// LOCALHOST ONLY — it refuses any other DATABASE_URL.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-failed-send.mjs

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

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };

const { scriptDb } = await import("./_env.ts");
const { db, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });

const { getDb } = await import("../src/db/client.ts");
const { recordFailure } = await import("../src/lib/whatsapp/failed-status.ts");
const { campaignCounts, campaignErrors, campaignMessages } = await import("../src/lib/campaign-messages.ts");
const { noticesSince, clearFailureCache } = await import("../src/lib/notifications.ts");

const CO = "smoke-fail-co", A = "smoke-fail-a", B = "smoke-fail-b";
const convs = ["smoke-fail-c1", "smoke-fail-c2", "smoke-fail-c3"];
const cleanup = async () => {
  await client`delete from connect.message where conversation_id in ${client(convs)}`;
  await client`delete from connect.conversation where id in ${client(convs)}`;
  await client`delete from connect.contact where company_id = ${CO}`;
  await client`delete from connect.member where company_id = ${CO}`;
  await client`delete from connect.company where id = ${CO}`;
};
await cleanup();
await client`insert into connect.company (id, name, slug) values (${CO}, 'Smoke Co', 'smoke-fail-co')`;
await client`insert into connect.member (id, company_id, name, email, role) values (${A}, ${CO}, 'Agent A', 'fa@smoke.test', 'AGENT'), (${B}, ${CO}, 'Agent B', 'fb@smoke.test', 'AGENT')`;
for (const [i, cv] of convs.entries()) {
  await client`insert into connect.contact (id, company_id, name, phone) values (${`ct-${cv}`}, ${CO}, ${`Customer ${i + 1}`}, ${`6011${i}`})`;
  await client`insert into connect.conversation (id, channel_id, contact_id, status, assigned_agent_id) values (${cv}, 'smoke-ch', ${`ct-${cv}`}, 'OPEN', ${i === 1 ? B : null})`;
}
const [c1, c2, c3] = convs;
const now = Date.now(), ago = (min) => new Date(now - min * 60_000).toISOString();
const msg = (id, conv, status, sender, wa, at, payload) => client`
  insert into connect.message (id, conversation_id, direction, status, sent_by_member_id, wa_message_id, created_at, interactive_payload)
  values (${id}, ${conv}, 'OUT', ${status}, ${sender}, ${wa}, ${at}, ${payload ? JSON.stringify(payload) : null}::jsonb)`;
await msg("smoke-fail-m1", c1, "FAILED", A, "wamid.smoke1", ago(3 * 24 * 60)); // old message, fails now
await msg("smoke-fail-m2", c2, "FAILED", null, null, ago(5), { reason: "Refused at send" }); // B's chat
await msg("smoke-fail-m3", c3, "FAILED", null, null, ago(4), { reason: "Unassigned chat" });

const app = getDb();
const failed = async (who, approver, all) => {
  clearFailureCache();
  const since = new Date(now - (all ? 24 * 60 : 2) * 60_000);
  return (await noticesSince({ id: who, companyId: CO }, since, { approver, all })).filter((x) => x.kind === "failedSend");
};
try {
  await recordFailure(app, "wamid.smoke1", { code: 131026, title: "Message undeliverable" });
  const [first] = await client`select failed_code, failed_title, failed_at from connect.message where id = 'smoke-fail-m1'`;
  assert(first.failed_code === "131026" && first.failed_title === "Message undeliverable" && first.failed_at, "code, title and time are kept on the message");
  await recordFailure(app, "wamid.smoke1", { code: 1, title: "again" });
  const [second] = await client`select failed_code, failed_at from connect.message where id = 'smoke-fail-m1'`;
  assert(second.failed_code === "131026" && String(second.failed_at) === String(first.failed_at), "a redelivered status changes nothing");

  const a = await failed(A, false, false);
  assert(a.length === 1 && a[0].body === "131026 · Message undeliverable", "an old message that failed just now alerts its sender");
  assert((await failed(A, false, true)).length === 1, "A's bell lists only A's");
  const b = await failed(B, false, true);
  assert(b.length === 1 && b[0].body === "Refused at send", "an unsent-by-anyone failure goes to the chat's agent");
  assert((await failed(B, true, true)).length === 2, "an approver also gets the unassigned chat's");

  // The campaign page's error summary reads the same columns.
  await client`update connect.message set campaign_id = 'smoke-fail-camp' where id in ('smoke-fail-m1', 'smoke-fail-m2')`;
  const summary = await campaignErrors("smoke-fail-camp");
  assert(
    summary.some((r) => r.reason === "Message undeliverable" && r.code === "131026" && r.count === 1),
    `the campaign summary shows Meta's reason (got ${JSON.stringify(summary)})`
  );
  assert(summary.some((r) => r.reason === "Refused by WhatsApp when sending"), "a send refused outright is grouped as such");

  // A read that fails is not an empty answer: the bell and the campaign page say so.
  const quiet = console.warn;
  console.warn = () => {};
  const threw = (p) => p.then(() => false, () => true);
  await client`alter table connect.contact rename to zz_contact`;
  clearFailureCache();
  let bell = false;
  await noticesSince({ id: A, companyId: CO }, new Date(now - 86_400_000), { approver: false, all: true, onUnread: () => (bell = true) });
  const [list, totals] = [await threw(campaignMessages("smoke-fail-camp")), await campaignCounts(["smoke-fail-camp"])];
  const alerts = await failed(A, false, false);
  await client`alter table connect.zz_contact rename to contact`;
  console.warn = quiet;
  assert(bell && alerts.length === 0, "the bell learns the read failed; the browser alerts stay quiet");
  assert(list, "a campaign's messages that cannot be read are not 'none'");
  assert(totals.get("smoke-fail-camp")?.total === 2, "the campaign's totals");
  assert((await noticesSince({ id: A, companyId: CO }, new Date(now - 86_400_000), { approver: false, all: true, onUnread: () => assert(false, "nothing is unread now") })).some((x) => x.kind === "failedSend"), "the failed read was not kept: the next one shows the message again");
  await client`alter table connect.message rename to zz_message`;
  const noTotals = await threw(campaignCounts(["smoke-fail-camp"]));
  await client`alter table connect.zz_message rename to message`;
  assert(noTotals, "a campaign's totals that cannot be read are not 0");
} finally {
  await cleanup();
  await client.end();
}
console.log(`smoke-failed-send: ${n} assertions passed`);
process.exit(0);
