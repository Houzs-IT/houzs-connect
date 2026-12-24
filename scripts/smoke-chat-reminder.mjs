// Real-Postgres smoke for "Remind me" on a chat (connect.chat_reminder, migration 0034).
//
// A member picks in 1 hour / tomorrow 09:00 (Kuala Lumpur) / in 3 days. One open
// reminder per member per chat: setting again replaces it, Clear ends it. When it
// is due it is a followUp notice: the poller alerts once as it crosses, the bell
// lists every due, not-cleared reminder of mine, and nobody sees another's. The
// chat's assigned agent also gets the due alert for another member's reminder (not the bell).
//
// Runs the REAL src/lib/chat-reminder.ts and noticesSince against a throwaway
// database. LOCALHOST ONLY — it refuses any other DATABASE_URL.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-chat-reminder.mjs

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");
let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

// ── The server action: signed-in member + the inbox's conversation rule ──
const actions = fs.readFileSync(resolve(projectRoot, "src/app/(app)/inbox/actions.ts"), "utf8");
const from = actions.indexOf("export async function setChatReminder(");
assert(from >= 0, "inbox/actions.ts exports setChatReminder");
const next = actions.indexOf("\nexport ", from + 10);
const body = actions.slice(from, next < 0 ? undefined : next);
assert(body.includes("authorizeConversation("), "setChatReminder checks the member and the conversation's company first");

// ── The three choices ──
const { remindAtFor } = await import("../src/lib/chat-reminder.ts");
const at = (s) => new Date(s).toISOString();
const evening = new Date("2026-12-15T10:00:00Z"); // 18:00 in Kuala Lumpur
assert(at(remindAtFor("1h", evening)) === "2026-12-15T11:00:00.000Z", "in 1 hour");
assert(at(remindAtFor("3d", evening)) === "2026-12-18T10:00:00.000Z", "in 3 days");
assert(at(remindAtFor("tomorrow", evening)) === "2026-12-16T01:00:00.000Z", "tomorrow 09:00 KL from 18:00 KL");
const pastMidnightKl = new Date("2026-12-15T17:00:00Z"); // 01:00 on 16 Dec in Kuala Lumpur
assert(at(remindAtFor("tomorrow", pastMidnightKl)) === "2026-12-17T01:00:00.000Z", "tomorrow is the KL date, not the UTC one");
assert(remindAtFor("next-year", evening) === null, "an unknown choice is refused");
// A date the customer asked for ("call me on the 22nd at 2pm"): a picked KL date and time.
assert(at(remindAtFor("2026-12-22T14:00", evening)) === "2026-12-22T06:00:00.000Z", "a picked date and time is Kuala Lumpur time");
assert(remindAtFor("2026-12-15T17:59", evening) === null, "a picked time in the past is refused");
assert(remindAtFor("2028-01-01T09:00", evening) === null, "a picked time more than a year away is refused");
assert(remindAtFor("2026-13-40T09:00", evening) === null, "a date that does not exist is refused");

// ── Against the database ──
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
const { setChatReminder, clearChatReminder, myChatReminder } = await import("../src/lib/chat-reminder.ts");
const { noticesSince } = await import("../src/lib/notifications.ts");

const CO = "smoke-rem-co", A = "smoke-rem-a", B = "smoke-rem-b";
const convs = ["smoke-rem-c1", "smoke-rem-c2", "smoke-rem-c3"];
const cleanup = async () => {
  await client`delete from connect.chat_reminder where member_id in (${A}, ${B})`;
  await client`delete from connect.conversation where id in ${client(convs)}`;
  await client`delete from connect.contact where company_id = ${CO}`;
  await client`delete from connect.member where company_id = ${CO}`;
  await client`delete from connect.company where id = ${CO}`;
};
await cleanup();
await client`insert into connect.company (id, name, slug) values (${CO}, 'Smoke Co', 'smoke-rem-co')`;
await client`insert into connect.member (id, company_id, name, email, role) values (${A}, ${CO}, 'Agent A', 'a@smoke.test', 'AGENT'), (${B}, ${CO}, 'Agent B', 'b@smoke.test', 'AGENT')`;
for (const cv of convs) {
  await client`insert into connect.contact (id, company_id, name, phone) values (${`ct-${cv}`}, ${CO}, ${`Customer ${cv.slice(-2)}`}, ${`6000${cv.slice(-1)}`})`;
  await client`insert into connect.conversation (id, channel_id, contact_id, status) values (${cv}, 'smoke-ch', ${`ct-${cv}`}, 'OPEN')`;
}

const app = getDb();
const now = Date.now(), MIN = 60_000;
const ago = (m) => new Date(now - m * MIN);
const [c1, c2, c3] = convs;
try {
  await setChatReminder(app, A, c1, ago(30));
  await setChatReminder(app, A, c1, ago(10)); // replaces the first
  assert((await myChatReminder(app, A, c1))?.toISOString() === ago(10).toISOString(), "setting again replaces the reminder");
  await setChatReminder(app, A, c2, new Date(now + 60 * MIN)); // not due yet
  await setChatReminder(app, A, c3, ago(20));
  await clearChatReminder(app, A, c3);
  assert((await myChatReminder(app, A, c3)) === null, "a cleared reminder is gone from the control");
  await setChatReminder(app, B, c2, ago(5)); // B's own, on a chat A also has one on

  const follow = async (who, since, all) =>
    (await noticesSince({ id: who, companyId: CO }, since, { approver: false, all })).filter((x) => x.kind === "followUp");

  const bellA = await follow(A, ago(24 * 60), true);
  assert(bellA.length === 1 && bellA[0].href === `/inbox/${c1}`, `A's bell lists only A's due, open reminder (got ${bellA.map((x) => x.href)})`);
  assert(bellA[0].title === "Customer c1" && bellA[0].body === "Reminder you set", "titled with the customer, body says it is the person's reminder");
  const bellB = await follow(B, ago(24 * 60), true);
  assert(bellB.length === 1 && bellB[0].href === `/inbox/${c2}`, "B sees B's reminder, not A's");

  assert((await follow(A, ago(15), false)).length === 1, "the poller alerts as it crosses (due between since and now)");
  assert((await follow(A, ago(5), false)).length === 0, "and not again on the next poll");

  await setChatReminder(app, A, c1, new Date(now + 60 * MIN));
  assert((await follow(A, ago(24 * 60), true)).length === 0, "setting a new time takes the old one out of the bell");
  await clearChatReminder(app, A, c1);
  assert((await myChatReminder(app, A, c1)) === null, "Clear reminder clears it");

  // Gap 2: the chat's assigned agent gets the due alert when another member set the reminder.
  await client`update connect.conversation set assigned_agent_id = ${B} where id = ${c2}`;
  await setChatReminder(app, A, c2, ago(3));
  assert((await follow(B, ago(15), false)).some((x) => x.href === `/inbox/${c2}` && x.body === "Reminder Agent A set on your chat"), "the assigned agent gets the alert for another member's reminder");
  assert((await follow(B, ago(24 * 60), true)).every((x) => !/Agent A/.test(x.body)), "the assigned agent's bell never lists another member's reminder");
} finally {
  await cleanup();
  await client.end();
}
console.log(`smoke-chat-reminder: ${n} assertions passed`);
process.exit(0);
