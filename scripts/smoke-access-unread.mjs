// Real-Postgres smoke: when what a Super Admin saved on Settings → Roles, Access
// or Team cannot be read, nothing they closed opens, and nobody is told "no
// permission" for it either: the read fails and says so. A table that is not there
// yet still means "nothing saved". The app's own functions run; only the cookie jar
// and redirect() are stand-ins. ZZTEST rows only, removed at the end.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-access-unread.mjs

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";

registerCjs();
const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let n = 0;
const bad = [];
function assert(cond, msg) {
  n++;
  if (!cond) bad.push(msg);
}

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname)) throw new Error("Refusing a non-localhost database.");
process.env.WHATSAPP_MODE = "DEMO";
const SECRET = "zztest-session-secret";
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url, SESSION_SECRET: SECRET, WHATSAPP_MODE: "DEMO" } };

const jar = new Map();
const stub = (name, exports) => {
  const path = require.resolve(name);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};
stub("next/headers", {
  cookies: async () => ({ get: (k) => (jar.has(k) ? { name: k, value: jar.get(k) } : undefined), set: (k, v) => void jar.set(k, v), delete: (k) => void jar.delete(k) }),
  headers: async () => new Headers({ host: "zz.localhost" }),
});
stub("next/navigation", { redirect: (to) => { throw Object.assign(new Error("redirect"), { to }); } });
stub("next/cache", { revalidatePath: () => {}, unstable_cache: (f) => f, revalidateTag: () => {} });

const { scriptDb } = require("./_env.ts");
const { db: plain, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(plain, { migrationsFolder: resolve(root, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const { getDb } = require("../src/db/client.ts");
const { ensureAccessTables } = require("../src/db/ensure-access.ts");
const { ensureAuditTrail } = require("../src/db/ensure-audit-trail.ts");
const auth = require("../src/lib/erp-auth.ts");
const { can, companyMatrix } = require("../src/lib/permissions.ts");
const { requireModule } = require("../src/lib/full-access.ts");
const { getCurrentMember } = require("../src/lib/current-member.ts");
const { isAccessRemoved, roleOverride } = require("../src/lib/team-access.ts");
const { authorizeInboxWrite } = require("../src/lib/inbox-writes.ts");
const { exportGate } = require("../src/lib/export-gate.ts");
const settingsReads = require("../src/lib/mcp/reads-settings.ts");
const { sendMessage, sendTemplateMessage } = require("../src/app/actions.ts");
const { setChatReminder } = require("../src/app/(app)/inbox/actions.ts");
const pulse = require("../src/app/api/inbox/pulse/route.ts");
const { logout } = require("../src/app/login/actions.ts");
const db = getDb();
await ensureAuditTrail(db);
const CO = "zz-unread-co", M = "zz-unread-m", EMAIL = "zz-unread@example.com";
const cleanup = async () => {
  for (const q of [
    "delete from connect.message where conversation_id = 'zz-unread-v'", "delete from connect.conversation where id = 'zz-unread-v'", "delete from connect.contact where id = 'zz-unread-c'", "delete from connect.channel where id = 'zz-unread-ch'",
    `delete from connect.role_permission where company_id = '${CO}'`, `delete from connect.module_access where company_id = '${CO}'`, `delete from connect.access_removed where email = '${EMAIL}'`,
    `delete from connect.member where id = '${M}'`, `delete from connect.company where id = '${CO}'`,
  ]) await client.unsafe(q).catch((e) => console.error("cleanup", e.message));
};
await cleanup();

/** Runs fn while the table's column is not readable; then puts it back. */
const unread = async (table, column, fn) => {
  await client.unsafe(`alter table connect.${table} rename column ${column} to zz_hidden`);
  try {
    return await fn();
  } finally {
    await client.unsafe(`alter table connect.${table} rename column zz_hidden to ${column}`);
  }
};
/** What a call did: its answer, or "failed" / "sent to <page>". */
const outcome = (p) => p.then((v) => v, (e) => (e.to ? `sent to ${e.to}` : "failed"));

const quiet = [console.error, console.warn];
try {
  // A deploy's table step can fail (a lock) while the table is there: the saved choice still decides.
  console.error = console.warn = () => {};
  await client.unsafe(`insert into connect.role_permission (company_id, role, capability, allowed) values ('zz-unread-ddl', 'AGENT', 'reply', false)`);
  await client.unsafe(`alter type connect."Role" rename to "zz_Role"`);
  const ddl = await outcome(can({ companyId: "zz-unread-ddl", role: "AGENT" }, "reply")).finally(() => client.unsafe(`alter type connect."zz_Role" rename to "Role"`));
  await client.unsafe(`delete from connect.role_permission where company_id = 'zz-unread-ddl'`);
  assert(ddl === false, `a table step that fails does not bring back what was taken away (got ${ddl})`);
  [console.error, console.warn] = quiet;
  await ensureAccessTables(db);

  await client.unsafe(`insert into connect.company (id, name, slug) values ('${CO}', 'ZZ Unread', '${CO}')`);
  await client.unsafe(`insert into connect.member (id, company_id, name, email, role, active) values ('${M}', '${CO}', 'ZZ Agent', '${EMAIL}', 'AGENT', true)`);
  await client.unsafe(`insert into connect.channel (id, company_id, display_name, phone) values ('zz-unread-ch', '${CO}', 'ZZ', '60100000000')`);
  await client.unsafe(`insert into connect.contact (id, company_id, name, phone) values ('zz-unread-c', '${CO}', 'ZZ Customer', '60100000001')`);
  await client.unsafe(`insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id) values ('zz-unread-v', 'zz-unread-ch', 'zz-unread-c', '${M}')`);
  jar.set("hc_session", await auth.signSession(M, SECRET));
  const me = await getCurrentMember();
  if (!me) throw new Error("the test member is not signed in");

  // A Super Admin took "Reply to customers" and "Assign chats" from agents, and Contacts and Service from this person.
  await client.unsafe(`insert into connect.role_permission (company_id, role, capability, allowed) values ('${CO}', 'AGENT', 'reply', false), ('${CO}', 'AGENT', 'assign', false), ('${CO}', 'AGENT', 'campaigns', true)`);
  await client.unsafe(`insert into connect.module_access (company_id, email, module, allowed) values ('${CO}', '${EMAIL}', 'contacts', false), ('${CO}', '${EMAIL}', 'inbox', false), ('${CO}', '${EMAIL}', 'campaigns', true)`);

  console.error = console.warn = () => {};
  assert((await can(me, "reply")) === false && (await outcome(requireModule("contacts"))) === "sent to /no-access?page=contacts", "closed while everything reads");

  const cap = await unread("role_permission", "allowed", () => outcome(can(me, "reply")));
  assert(cap === "failed", `a capability taken away does not come back while it cannot be read (got ${cap})`);
  const matrix = await unread("role_permission", "allowed", () => outcome(companyMatrix(CO)));
  assert(matrix === "failed", "Settings → Roles never shows the defaults as the company's choices");
  const mod = await unread("module_access", "allowed", () => outcome(requireModule("contacts")));
  assert(mod === "failed", `a module taken away does not open while it cannot be read (got ${JSON.stringify(mod?.id ? "the page" : mod)})`);
  const csv = await unread("module_access", "allowed", () => outcome(exportGate("campaign")));
  assert(csv === "failed" || csv?.res?.status >= 500, "an export says it failed, not that it is forbidden");
  const write = await unread("role_permission", "allowed", () => outcome(authorizeInboxWrite(db, me, "zz-unread-v", "reply")));
  assert(write?.ok === false && /could not be checked/i.test(write.error), `a reply is refused, and says why (got ${JSON.stringify(write?.ok ? "allowed" : write)})`);
  // The composer puts the typed text back only when the send throws; a quiet return loses it.
  const form = new FormData();
  form.set("conversationId", "zz-unread-v");
  form.set("body", "ZZTEST");
  const sent = await unread("role_permission", "allowed", () => outcome(sendMessage(form)));
  assert(sent === "failed", `a reply that could not be checked is an error, not silence (got ${JSON.stringify(sent)})`);
  assert(Number((await client`select count(*)::int as n from connect.message where conversation_id = 'zz-unread-v'`)[0].n) === 0, "and nothing was written or sent");
  form.set("templateName", "zz_tpl");
  assert((await unread("role_permission", "allowed", () => outcome(sendTemplateMessage(form)))) === "failed", "a template that could not be checked is an error the panel shows");
  const later = new FormData();
  later.set("conversationId", "zz-unread-v");
  later.set("choice", "clear");
  assert((await unread("role_permission", "allowed", () => outcome(setChatReminder({ failed: false, saved: 0 }, later))))?.failed === true, "Remind me says it beside the button");
  assert((await unread("access_removed", "email", () => outcome(pulse.GET())))?.status === 503, "the inbox check answers a server error, so the page stays");
  assert((await unread("access_removed", "email", () => outcome(isAccessRemoved(db, EMAIL)))) === "failed", "removed access that cannot be read is not 'not removed'");
  assert((await unread("role_override", "role", () => outcome(roleOverride(db, EMAIL)))) === "failed", "a role set in Connect that cannot be read is not 'none'");
  const gate = await unread("access_removed", "email", () => outcome(exportGate("campaign")));
  assert(gate?.res?.status === 503, "an export says the same when it is the person's access that cannot be read");
  // The connector's Access list, also the "before" on the access cards: an error, never the defaults.
  const list = settingsReads.SETTINGS_ENDPOINTS.find((r) => r.path === "/settings/access");
  const admin = { ...(await getCurrentMember()), role: "ADMIN" };
  assert(Array.isArray((await outcome(list.run({ db, me: admin }, {}, {})))?.people), "the Access list reads when it can");
  const shown = await unread("module_access", "allowed", () => outcome(list.run({ db, me: admin }, {}, {})));
  assert(shown === "failed", `the connector does not show the defaults as saved (got ${JSON.stringify(shown).slice(0, 80)})`);
  const kept = jar.get("hc_session");
  const out = await unread("access_removed", "email", () => outcome(logout()));
  assert(out === "sent to /login" && !jar.has("hc_session"), `signing out always works (got ${out})`);
  jar.set("hc_session", kept);
  assert((await getCurrentMember()) === null, "and the session is over");
  jar.set("hc_session", await auth.signSession(M, SECRET));
  await client.unsafe(`update connect.member set role = 'SUPER_ADMIN' where id = '${M}'`);
  const boss = await unread("module_access", "allowed", () => outcome(requireModule("contacts")));
  assert(boss?.id === M, "a Super Admin is never locked out by it");
} finally {
  [console.error, console.warn] = quiet;
  await cleanup();
  await client.end();
}
if (bad.length) throw new Error(`ASSERT FAILED:\n- ${bad.join("\n- ")}`);
console.log(`smoke-access-unread: ${n} assertions passed`);
process.exit(0);
