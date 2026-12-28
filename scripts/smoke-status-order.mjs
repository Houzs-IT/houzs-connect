// Real-Postgres smoke for the status of an outgoing message (2026-12-28).
//
// Posts Meta's status reports to the REAL WhatsApp webhook against a throwaway
// database, in every order they can arrive: a status only moves forward
// (SENT < FAILED < DELIVERED < READ), a late "sent" never hides a failure, Meta's
// failure reason is kept, and two reports at the same moment end the same way.
// LOCALHOST ONLY — it refuses any other DATABASE_URL, and WHATSAPP_MODE=LIVE.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-status-order.mjs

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

const { scriptDb, loadDevVars } = await import("./_env.ts");
loadDevVars();
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
if ((process.env.WHATSAPP_MODE ?? "").trim().toUpperCase() === "LIVE") throw new Error("Refusing WHATSAPP_MODE=LIVE: this smoke never sends real WhatsApp messages.");
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };
// Unsigned deliveries are accepted only in DEMO with no app secret. Emptied, not
// deleted: scriptDb reads .dev.vars again and would put a deleted one back.
process.env.WHATSAPP_MODE = "DEMO";
process.env.WHATSAPP_APP_SECRET = "";

const { db, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const { POST } = await import("../src/app/api/webhooks/whatsapp/route.ts");

const CO = "smoke-order-co", CT = "smoke-order-ct", CV = "smoke-order-cv";
const cleanup = async () => {
  await client`delete from connect.webhook_event where source = 'whatsapp' and payload::text like '%wamid.smoke-order-%'`;
  await client`delete from connect.message where conversation_id = ${CV}`;
  await client`delete from connect.conversation where id = ${CV}`;
  await client`delete from connect.contact where id = ${CT}`;
  await client`delete from connect.company where id = ${CO}`;
};
await cleanup();

const report = (id, status) => ({ id, status, ...(status === "failed" ? { errors: [{ code: 131026, title: "Message undeliverable" }] } : {}) });
const post = async (statuses) => {
  const res = await POST(new Request("http://localhost/api/webhooks/whatsapp", { method: "POST", body: JSON.stringify({ entry: [{ changes: [{ field: "messages", value: { statuses } }] }] }) }));
  assert(res.status === 200, `the webhook answers 200, got ${res.status}`);
};
let made = 0;
const newMessage = async (status = "SENT") => {
  const id = `wamid.smoke-order-${++made}`;
  await client`insert into connect.message (id, conversation_id, direction, status, wa_message_id) values (${id}, ${CV}, 'OUT', ${status}, ${id})`;
  return id;
};
const rowOf = async (id) => (await client`select status, failed_at, failed_code from connect.message where id = ${id}`)[0];

try {
  await client`insert into connect.company (id, name, slug) values (${CO}, 'Smoke Order Co', ${CO})`;
  await client`insert into connect.contact (id, company_id, name, phone) values (${CT}, ${CO}, 'Customer', '60110000')`;
  await client`insert into connect.conversation (id, channel_id, contact_id, status) values (${CV}, 'smoke-ch', ${CT}, 'OPEN')`;

  // [reports in the order they arrive, the status after each of them]
  for (const [arrive, after] of [
    [["sent", "delivered", "read"], ["SENT", "DELIVERED", "READ"]],
    [["delivered", "sent"], ["DELIVERED", "DELIVERED"]], // what happened on 2026-12-28
    [["read", "delivered", "sent"], ["READ", "READ", "READ"]],
    [["delivered", "read", "sent", "delivered"], ["DELIVERED", "READ", "READ", "READ"]],
    [["sent", "failed"], ["SENT", "FAILED"]],
    [["failed", "sent"], ["FAILED", "FAILED"]],
    [["failed", "failed"], ["FAILED", "FAILED"]],
    // Delivered or read is proof the customer has it, whichever came first.
    [["failed", "delivered"], ["FAILED", "DELIVERED"]],
    [["delivered", "failed"], ["DELIVERED", "DELIVERED"]],
    [["read", "failed"], ["READ", "READ"]],
    [["delivered", "something_new"], ["DELIVERED", "DELIVERED"]],
  ]) {
    const id = await newMessage();
    for (const [i, s] of arrive.entries()) {
      await post([report(id, s)]);
      const { status } = await rowOf(id);
      assert(status === after[i], `${arrive.slice(0, i + 1).join(" > ")} gives ${after[i]}, got ${status}`);
    }
    const row = await rowOf(id);
    const failed = arrive.includes("failed");
    assert(failed === !!row.failed_at && row.failed_code === (failed ? "131026" : null), `${arrive.join(" > ")}: Meta's reason is kept only for a failure`);
  }

  const queued = await newMessage("QUEUED");
  await post([report(queued, "sent")]);
  assert((await rowOf(queued)).status === "SENT", "a queued message becomes sent");

  // Several reports in one webhook, and only the message they name.
  const [batch, other] = [await newMessage(), await newMessage()];
  await post([report(batch, "read"), report(batch, "sent")]);
  assert((await rowOf(batch)).status === "READ", "one webhook with read then sent stays READ");
  assert((await rowOf(other)).status === "SENT", "another message is untouched");

  // A `sent` that reaches the row while `delivered` is being written waits for it,
  // then must judge the new status, not the one it first saw.
  const raced = await newMessage();
  let late;
  // Its own connection: scriptDb has one, needed below to watch the wait.
  const first = (await import("postgres")).default(url, { max: 1 });
  await first.begin(async (tx) => {
    await tx`update connect.message set status = 'DELIVERED' where id = ${raced}`;
    late = post([report(raced, "failed"), report(raced, "sent")]);
    let waiting = false;
    for (let i = 0; i < 100 && !waiting; i++) {
      await new Promise((r) => setTimeout(r, 50));
      waiting = (await client`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%update "connect"."message"%'`).length > 0;
    }
    assert(waiting, "the second webhook waits for the first one's row");
  });
  await late;
  await first.end();
  assert((await rowOf(raced)).status === "DELIVERED", "reports at the same moment do not take the status back");
} finally {
  await cleanup();
  await client.end();
}
console.log(`smoke-status-order: ${n} assertions passed`);
process.exit(0);
