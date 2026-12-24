// Real-Postgres smoke for the audit trail (owner 2026-12-13): who, when, and
// before / after for every change; secrets masked at write time; the trail is
// append-only; a broken trail never breaks the user's action; and the AI
// Connector's audit_trail tool answers only for a record the person can open.
//
// It runs migration 0030 and the runtime ensure against a throwaway database,
// then writes through the app's own request client (db/client.ts getDb), whose
// writes carry the actor. LOCALHOST ONLY — it refuses any other DATABASE_URL.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-audit-trail.mjs

import { readFileSync } from "node:fs";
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

// A TS module tsx loads as CommonJS comes back under `default`.
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default ? m.default : m;
};

// ── pure: which statements carry the actor, the mask by name, the migration in step ──
const actorMod = await load("../src/db/audit-actor.ts");
const ddl = await load("../src/db/audit-trail-ddl.ts");
const tool = await load("../src/lib/mcp/audit-trail.ts");
assert(actorMod.isWriteStatement('update "connect"."contact" set "name" = $1'), "an UPDATE carries the actor");
assert(actorMod.isWriteStatement('  insert into "connect"."tag" ("id") values ($1)'), "an INSERT carries the actor");
assert(actorMod.isWriteStatement("WITH x AS (SELECT 1) DELETE FROM connect.note WHERE id = $1"), "a WITH … DELETE carries the actor");
assert(!actorMod.isWriteStatement('select "updated_at", "deleted" from "connect"."contact"'), "a read does not (updated_at is not update)");
assert(!actorMod.isWriteStatement("CREATE TABLE IF NOT EXISTS x (id int)"), "DDL does not");
assert(tool.isSecretField("password_hash") && tool.isSecretField("accessToken") && tool.isSecretField("pin") && tool.isSecretField("card_number") && tool.isSecretField("bank_account_no"), "secret field names are recognised");
assert(!tool.isSecretField("pinned") && !tool.isSecretField("name") && !tool.isSecretField("code") && !tool.isSecretField("order_ref") && !tool.isSecretField("key"), "ordinary field names are not");
const mig = readFileSync(resolve(projectRoot, "src/db/migrations/0030_audit_trail.sql"), "utf8");
const mig2 = readFileSync(resolve(projectRoot, "src/db/migrations/0032_audit_trail_v2.sql"), "utf8");
// Each later table added to the audited list carries the one statement whose
// table list changed, in a file of ITS OWN. Pinned per table and per file on
// purpose (peer review, 24 Dec 2026): an applied migration is immutable,
// because the runner applies a file only when the journal's "when" is newer
// than the last applied one and never looks at the file's hash
// (node_modules/drizzle-orm/pg-core/dialect.js). Editing an applied file is
// therefore silently skipped on every database that already has it, while a
// fresh one applies it and the whole suite stays green. A table asserted
// against the WRONG file is exactly that mistake, so each is named here.
const CARRIED_BY = {
  chat_reminder: "0040_audit_chat_reminder",
  drip_enrollment: "0041_audit_drip_enrollment",
};
const later = Object.fromEntries(
  Object.entries(CARRIED_BY).map(([t, f]) => [t, readFileSync(resolve(projectRoot, `src/db/migrations/${f}.sql`), "utf8")])
);
assert(
  [...ddl.AUDIT_DDL, ddl.AUDIT_HARDEN_SQL].every((s) => mig.includes(s) || mig2.includes(s) || Object.values(later).some((f) => f.includes(s))),
  `migrations 0030 + 0032 + ${Object.values(CARRIED_BY).join(" + ")} hold every runtime statement, word for word`
);
for (const [t, file] of Object.entries(CARRIED_BY)) {
  const f = later[t];
  assert(ddl.AUDITED_TABLES.includes(t), `${t} is in the audited tables`);
  assert(f.includes(`'${t}'`) && f.includes(`ON "connect"."${t}"`), `${t} is carried by ${file}, which says how to reverse it`);
  assert(/-- REVERSAL:/.test(f), `${file} says how to reverse it`);
}
// Strictly increasing, in file order: a new audit migration whose "when" is not
// newer than the one before it is never applied to a database that has that one.
{
  const entries = JSON.parse(readFileSync(resolve(projectRoot, "src/db/migrations/meta/_journal.json"), "utf8")).entries;
  const whens = Object.values(CARRIED_BY)
    .slice()
    .sort()
    .map((f) => {
      const e = entries.find((x) => x.tag === f);
      assert(e, `${f} is in the journal`);
      return [f, Number(e?.when)];
    });
  for (let i = 1; i < whens.length; i++) {
    assert(
      whens[i][1] > whens[i - 1][1],
      `${whens[i][0]} has a "when" newer than ${whens[i - 1][0]} (${whens[i][1]} > ${whens[i - 1][1]}), or the runner skips it on a database that already has ${whens[i - 1][0]}`
    );
  }
}
assert(/-- REVERSAL:/.test(mig) && /-- REVERSAL:/.test(mig2), "migrations 0030 and 0032 say how to reverse them");
assert(!ddl.AUDITED_TABLES.includes("mcp_settings") && ddl.OWN_AUDIT_TABLES.includes("mcp_settings"), "the AI action switches are audited by their own statement, not the generic trigger");
const journal = JSON.parse(readFileSync(resolve(projectRoot, "src/db/migrations/meta/_journal.json"), "utf8"));
assert(journal.entries.some((e) => e.tag === "0030_audit_trail") && journal.entries.some((e) => e.tag === "0032_audit_trail_v2"), "migrations 0030 and 0032 are in the journal");
const login = readFileSync(resolve(projectRoot, "src/app/login/actions.ts"), "utf8");
assert(login.includes('action: "sign_in"') && login.includes('"sign_in_failed"') && login.includes('action: "sign_out"'), "sign-in, failed sign-in and sign-out are recorded by the login actions");
assert(!/password\s*[,}]/.test(login.slice(login.indexOf("async function signInRefused"), login.indexOf("type LoginState"))), "a refused sign-in records no password");

// ── pure: only what is missing is run (production 2026-12-24: the whole DDL re-run for one trigger, 81 errors) ──
const ensure = await load("../src/db/ensure-audit-trail.ts");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const complete = {
  hasTable: true, ownsTable: true, missingIndexes: [], version: ddl.AUDIT_VERSION, hasRowFunctions: true, hasGuardFunction: true,
  hasGuardTriggers: true, missingTriggers: [], missingMessageTriggers: false, strayTriggers: false,
};
const INDEXES = ddl.AUDIT_DDL.map((x) => /^CREATE INDEX IF NOT EXISTS "(\w+)"/.exec(x)?.[1]).filter(Boolean);
const nothing = {
  hasTable: false, ownsTable: true, missingIndexes: INDEXES, version: null, hasRowFunctions: false, hasGuardFunction: false,
  hasGuardTriggers: false, missingTriggers: ["contact"], missingMessageTriggers: true, strayTriggers: true,
};
const ROW_TRIGGERS = ddl.AUDIT_DDL.find((x) => x.includes('CREATE TRIGGER "audit_trail_row"'));
assert(INDEXES.length === 4, "the four indexes are recognised by name");
assert(same(ensure.auditRepairSteps(nothing).flat(), ddl.AUDIT_DDL), "nothing installed: every statement of AUDIT_DDL, once, in order");
assert(ensure.auditRepairSteps(complete).length === 0, "everything installed: no statement");
assert(same(ensure.auditRepairSteps({ ...complete, ownsTable: false, missingTriggers: ["chat_reminder"] }), [[ROW_TRIGGERS]]), "one trigger missing: only the trigger statement");
assert(ensure.auditRepairSteps({ ...complete, ownsTable: false, missingIndexes: INDEXES, hasGuardTriggers: false }).length === 0, "what only the table's owner may add is not attempted by another login");
assert(ensure.auditRepairSteps({ ...complete, version: "older" }).flat().every((x) => /^(CREATE OR REPLACE|COMMENT ON) FUNCTION/.test(x)), "another version: the functions, nothing else");

// A failure is never the caller's error, and is tried again after 10 minutes, not before.
const realNow = Date.now;
let asked = 0;
const downDb = { async execute() { asked++; throw new Error("database is down"); } };
assert((await ensure.ensureAuditTrail(downDb)) === false && asked === 1, "a failed check answers false and does not throw");
Date.now = () => realNow() + 9 * 60_000;
assert((await ensure.ensureAuditTrail(downDb)) === false && asked === 1, "within 10 minutes it is not asked again");
Date.now = () => realNow() + 11 * 60_000;
assert((await ensure.ensureAuditTrail(downDb)) === false && asked === 2, "after 10 minutes it is");
Date.now = realNow;

// ── real Postgres ──
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };

const { scriptDb } = await load("./_env.ts");
const { db: plain, sql: client } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(plain, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });

// THE MIGRATIONS ALONE must put a trigger on every audited table, read from the
// live schema (pg_trigger), not from the files. This is the assertion that
// catches a migration the runner skipped: file text cannot, and neither can a
// check that runs after ensureAuditTrail below, because the runtime ensure adds
// whatever is missing and hides it (peer review, 24 Dec 2026).
{
  const have = (
    await client.unsafe(`
      select c.relname as t from pg_trigger g
      join pg_class c on c.oid = g.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'connect' and g.tgname = 'audit_trail_row' and not g.tgisinternal
    `)
  ).map((r) => r.t);
  // Only the tables the migrations themselves create: a few others
  // (auto_assign, template_owner, module_access) are made at runtime by their
  // own ensure* helper, and ensureAuditTrail below is what covers those.
  const exists = (
    await client.unsafe(`select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'connect' and c.relkind = 'r'`)
  ).map((r) => r.t);
  const fromMigrations = ddl.AUDITED_TABLES.filter((t) => exists.includes(t));
  assert(fromMigrations.includes("drip_enrollment") && fromMigrations.includes("chat_reminder"), "the migrations create the tables added to the audited list in 0040 and 0041");
  const missing = fromMigrations.filter((t) => !have.includes(t));
  assert(
    missing.length === 0,
    `every audited table the migrations create has its trigger from the migrations alone (missing: ${missing.join(", ") || "none"}). A table listed in AUDITED_TABLES but missing here means its migration never ran: most likely an applied file was EDITED instead of a new one being added, so the runner skipped it.`
  );
}

const { eq, sql } = await import("drizzle-orm");
const s = await load("../src/db/schema.ts");
const { getDb } = await load("../src/db/client.ts");
const { ensureSettingsExtras } = await load("../src/db/ensure-settings-extras.ts");
const { ensureAuditTrail, checkAuditTrail } = ensure;
const { actAs, memberActor, recordAuditEvent, readTrail } = await load("../src/lib/audit-trail.ts");

const db = getDb();
await ensureSettingsExtras(db);
Date.now = () => realNow() + 22 * 60_000; // past the retry wait the failures above started
assert(await ensureAuditTrail(db), "the runtime ensure finds the trail and every trigger (api_key's added at runtime)");
Date.now = realNow;

const T = `at${Date.now().toString(36)}`;
const id = (x) => `${T}-${x}`;
const trail = (where) => client.unsafe(`select t.*, to_jsonb(t.changed) as ch from connect.audit_trail t where ${where} order by id`);

try {
  // Seed with no person: the system.
  await db.insert(s.company).values({ id: id("co"), name: `Audit ${T}`, slug: id("co") });
  await db.insert(s.member).values({ id: id("lim"), companyId: id("co"), name: "Lim Agent", email: `${T}-lim@example.test`, role: "AGENT" });
  await db.insert(s.channel).values({ id: id("ch"), companyId: id("co"), displayName: "Main", phone: "60300000000" });
  await db.insert(s.contact).values({ id: id("c1"), companyId: id("co"), name: "Wong", phone: `60${Date.now() % 1e9}` });
  await db.insert(s.conversation).values({ id: id("v1"), channelId: id("ch"), contactId: id("c1") });
  await db.insert(s.payment).values({ id: id("p1"), contactId: id("c1"), conversationId: id("v1"), amount: 100, orderRef: id("SO-1") });
  await db.insert(s.tag).values({ id: id("t1"), companyId: id("co"), name: "VIP" });
  let rows = await trail(`record_id = '${id("c1")}' and table_name = 'contact'`);
  assert(rows.length === 1 && rows[0].action === "create" && rows[0].actor_kind === "system" && rows[0].after.name === "Wong", "a create with no person is the system's, with the new row");

  // The person is known from here on (what getCurrentMember does).
  await actAs(db, memberActor({ id: id("lim"), name: "Lim Agent", email: `${T}-lim@example.test`, companyId: id("co") }));

  // Update: actor + before / after, only the changed field.
  await db.update(s.contact).set({ name: "Wong Ah Kow" }).where(eq(s.contact.id, id("c1")));
  rows = await trail(`record_id = '${id("c1")}' and action = 'update'`);
  assert(rows.length === 1, "one row for the update");
  assert(rows[0].actor_member_id === id("lim") && rows[0].actor_name === "Lim Agent" && rows[0].via === "web", "the update names the person who made it");
  assert(rows[0].before.name === "Wong" && rows[0].after.name === "Wong Ah Kow" && rows[0].ch.join() === "name", "and the field before and after, nothing else (updated_at is ignored)");

  // A no-op update and a clock-only update record nothing.
  await db.update(s.conversation).set({ unreadCount: 3 }).where(eq(s.conversation.id, id("v1")));
  rows = await trail(`table_name = 'conversation' and record_id = '${id("v1")}' and action <> 'create'`);
  assert(rows.length === 0, "a counter-only change (unread_count) is not a change");

  // Assignment and status change of a chat.
  await db.update(s.conversation).set({ assignedAgentId: id("lim") }).where(eq(s.conversation.id, id("v1")));
  await db.update(s.conversation).set({ status: "CLOSED" }).where(eq(s.conversation.id, id("v1")));
  rows = await trail(`table_name = 'conversation' and record_id = '${id("v1")}' and action <> 'create'`);
  assert(rows[0].action === "update" && rows[0].after.assigned_agent_id === id("lim") && rows[0].before.assigned_agent_id === null, "an assignment: who it went to, from nobody");
  assert(rows[1].action === "status" && rows[1].before.status === "OPEN" && rows[1].after.status === "CLOSED", "a status change is recorded as status, OPEN → CLOSED");

  // Approval: a payment confirmed, inside a Drizzle transaction (the actor still rides).
  await db.transaction(async (tx) => {
    await tx.update(s.payment).set({ status: "VERIFIED" }).where(eq(s.payment.id, id("p1")));
  });
  rows = await trail(`table_name = 'payment' and record_id = '${id("p1")}' and action = 'approve'`);
  assert(rows.length === 1 && rows[0].actor_member_id === id("lim") && rows[0].after.status === "VERIFIED", "confirming a payment is an approval, by the person, inside a transaction too");

  // A human reply is recorded; a bot message is not.
  await db.insert(s.message).values({ id: id("m1"), conversationId: id("v1"), direction: "OUT", body: "Hi Wong", sentByMemberId: id("lim"), isBot: false });
  await db.insert(s.message).values({ id: id("m2"), conversationId: id("v1"), direction: "OUT", body: "menu", isBot: true });
  rows = await trail(`table_name = 'message' and conversation_id = '${id("v1")}'`);
  assert(rows.length === 1 && rows[0].action === "reply" && rows[0].after.body === "Hi Wong" && rows[0].actor_member_id === id("lim"), "a reply: who sent it and what; bot sends stay in the message log");

  // Delete keeps the row as it was.
  await db.delete(s.tag).where(eq(s.tag.id, id("t1")));
  rows = await trail(`table_name = 'tag' and record_id = '${id("t1")}' and action = 'delete'`);
  assert(rows.length === 1 && rows[0].before.name === "VIP" && rows[0].after === null && rows[0].actor_member_id === id("lim"), "a delete keeps the row before it went, and who removed it");

  // Secrets are masked when the row is WRITTEN.
  await db.execute(sql`insert into connect.api_key (id, company_id, name, prefix, hash, created_by_member_id) values (${id("k1")}, ${id("co")}, 'Sheets', 'hc_1234', 'deadbeefcafe', ${id("lim")})`);
  await db.update(s.contact).set({ attributes: { ref_1: "SO-9", accessToken: "EAAG-secret", nested: { pin: "1234", card_number: "4111111111111111" } } }).where(eq(s.contact.id, id("c1")));
  await recordAuditEvent(db, { table: "auth", recordId: id("lim"), action: "sign_in", detail: { password: "hunter2", ip: "203.0.113.9" } });
  const raw = JSON.stringify(await trail(`company_id = '${id("co")}'`));
  assert(!raw.includes("deadbeefcafe") && !raw.includes("EAAG-secret") && !raw.includes("4111111111111111") && !raw.includes("hunter2") && !/"1234"/.test(raw), "no hash, token, PIN, card number or password is stored anywhere in the trail");
  rows = await trail(`table_name = 'api_key' and record_id = '${id("k1")}'`);
  assert(rows[0].after.hash === "***" && rows[0].after.name === "Sheets", "the key's hash is *** and its name is kept");
  rows = await trail(`table_name = 'contact' and record_id = '${id("c1")}' and 'attributes' = any(changed)`);
  assert(rows[0].after.attributes.accessToken === "***" && rows[0].after.attributes.nested.pin === "***" && rows[0].after.attributes.ref_1 === "SO-9", "nested secrets are masked, the order number is kept");

  // Sign-in recorded, with the person.
  rows = await trail(`table_name = 'auth' and record_id = '${id("lim")}'`);
  assert(rows.length === 1 && rows[0].action === "sign_in" && rows[0].actor_member_id === id("lim") && rows[0].detail.password === "***" && rows[0].detail.ip === "203.0.113.9", "a sign-in: who, and from where");
  await recordAuditEvent(db, { table: "auth", recordId: `${T}@nobody.test`, action: "sign_in_failed", actor: { kind: "system", email: `${T}@nobody.test`, via: "web" }, detail: { reason: "wrong email or password" } });
  rows = await trail(`table_name = 'auth' and record_id = '${T}@nobody.test'`);
  assert(rows.length === 1 && rows[0].action === "sign_in_failed" && rows[0].actor_email === `${T}@nobody.test`, "a failed sign-in: the email typed and why");

  // A shared credential: the real person behind it.
  const api = getDb();
  await actAs(api, { kind: "api_key", name: 'API key "Sheets"', companyId: id("co"), via: "api", onBehalfOf: { memberId: id("lim"), name: "Lim Agent", email: `${T}-lim@example.test`, claimedByCaller: true } });
  await api.update(s.contact).set({ email: "wong@example.test" }).where(eq(s.contact.id, id("c1")));
  rows = await trail(`table_name = 'contact' and record_id = '${id("c1")}' and 'email' = any(changed)`);
  assert(rows[0].actor_kind === "api_key" && rows[0].on_behalf_of.memberId === id("lim"), "a write through an API key keeps the key AND the real person behind it");

  // Transaction-local: a client with no person writes as the system (nothing leaks between requests).
  await plain.update(s.contact).set({ name: "Wong A.K." }).where(eq(s.contact.id, id("c1")));
  rows = await trail(`table_name = 'contact' and record_id = '${id("c1")}' and after->>'name' = 'Wong A.K.'`);
  assert(rows.length === 1 && rows[0].actor_kind === "system" && rows[0].actor_member_id === null, "a later write with no person is the system's: the setting never outlives its transaction");

  // Append-only.
  let refused = 0;
  for (const q of [`update connect.audit_trail set actor_name = 'x' where company_id = '${id("co")}'`, `delete from connect.audit_trail where company_id = '${id("co")}'`, "truncate connect.audit_trail"]) {
    try {
      await client.unsafe(q);
    } catch (e) {
      if (String(e.message).includes("append-only")) refused++;
    }
  }
  assert(refused === 3, "UPDATE, DELETE and TRUNCATE on the trail are refused");

  // A broken trail never breaks the user's action.
  await client.unsafe(`alter table connect.audit_trail rename to audit_trail_away`);
  try {
    await db.update(s.contact).set({ name: "Still saved" }).where(eq(s.contact.id, id("c1")));
    const [c] = await client.unsafe(`select name from connect.contact where id = '${id("c1")}'`);
    assert(c.name === "Still saved", "the change is saved even while the trail cannot be written");
    await recordAuditEvent(db, { table: "auth", action: "sign_out" });
    assert(true, "and recording an event does not throw");
  } finally {
    await client.unsafe(`alter table connect.audit_trail_away rename to audit_trail`);
  }

  // readTrail scopes.
  const convo = await readTrail(db, { scope: { kind: "conversation", id: id("v1"), withPayments: false }, companyId: id("co") });
  assert(convo.some((r) => r.action === "status") && convo.some((r) => r.action === "reply") && !convo.some((r) => r.table === "payment"), "a chat's trail: its status, assignment and replies; payments only with the Payments module");
  const contactRows = await readTrail(db, { scope: { kind: "contact", id: id("c1"), withPayments: true }, companyId: id("co") });
  assert(contactRows.some((r) => r.table === "contact") && contactRows.some((r) => r.table === "payment") && !contactRows.some((r) => r.table === "conversation" || r.table === "message"), "a contact's trail: its own edits and payments, never its chats");

  // ── the AI Connector tool ──
  let trailCalls = 0;
  const deps = (canSee) => ({
    origin: "https://chat.example.test",
    modules: ["inbox", "contacts"],
    async read(path) {
      if (!canSee) return { ok: false, status: 403, message: "Not available to your role.", note: "no permission" };
      if (path.startsWith("/conversations/")) return { ok: true, status: 200, value: { files: [] } };
      return { ok: true, status: 200, value: { name: "Wong Ah Kow" } };
    },
    async candidates() {
      return [];
    },
    async fetchFile() {
      return { ok: false, status: 404, error: "none" };
    },
    async trail(scope, from, to, limit) {
      trailCalls++;
      return readTrail(db, { scope, companyId: id("co"), from, to, limit });
    },
  });
  let r = await tool.runAuditTrail(deps(false), { number: `conversation:${id("v1")}` });
  assert(r.isError && r.status === 403 && trailCalls === 0, "a chat the person may not open: 403, and the trail is never read");
  r = await tool.runAuditTrail(deps(true), { number: "nobody at all" });
  assert(r.isError && r.status === 404 && trailCalls === 0, "no such record: 404");
  r = await tool.runAuditTrail(deps(true), { number: `conversation:${id("v1")}`, from: "2020-01-01" });
  const body = JSON.parse(r.text);
  assert(!r.isError && trailCalls === 1 && body.entries.length >= 3, "a chat the person can open: its history");
  const st = body.entries.find((e) => e.action === "status");
  assert(st.who === "Lim Agent" && st.changed[0].field === "status" && st.changed[0].before === "OPEN" && st.changed[0].after === "CLOSED", "who, the action, and the field before and after");
  r = await tool.runAuditTrail(deps(true), { number: `contact:${id("c1")}` });
  const cb = JSON.parse(r.text);
  assert(!r.text.includes("EAAG-secret") && cb.entries.some((e) => e.realPerson?.name === "Lim Agent" && e.who === 'API key "Sheets"'), "a contact's history: secrets masked, the real person behind the API key shown");
  r = await tool.runAuditTrail(deps(true), { number: `conversation:${id("v1")}`, from: "13/12/2026" });
  assert(r.isError && r.status === 400, "a bad date is refused");
  assert(tool.AUDIT_TRAIL_TOOL.annotations.readOnlyHint === true, "the tool is read-only");

  await productionOwnership();

  console.log(`OK smoke-audit-trail: ${n} assertions`);
} finally {
  for (const t of ["message", "payment", "conversation", "contact", "tag", "channel", "member", "api_key", "company"]) {
    await client.unsafe(`delete from connect.${t} where id like '${T}-%'`).catch(() => {});
  }
  await client.end();
  await db.$client.end?.().catch?.(() => {});
}

/**
 * As in production: connect.audit_trail belongs to postgres (AUDIT_HARDEN_SQL),
 * everything else to houzs_connect, and the app signs in as houzs_connect. In a
 * database of its own, dropped at the end.
 */
async function productionOwnership() {
  const { default: postgres } = await import("postgres");
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const dbName = `audit_ensure_${T}`;
  const password = `pw_${T}`;
  const at = (user, pass) => {
    const u = new URL(url);
    u.pathname = `/${dbName}`;
    if (user) [u.username, u.password] = [user, pass];
    return u.toString();
  };
  const open = [];
  /** One isolate: its own connection, every statement it sends, and every Postgres notice. */
  const connect = (user, pass) => {
    const c = { ran: [], notices: [] };
    c.sql = postgres(at(user, pass), {
      max: 1, prepare: false, fetch_types: false, ssl: false,
      debug: (_id, q) => c.ran.push(q),
      onnotice: (m) => c.notices.push(m),
    });
    c.db = drizzle(c.sql, { schema: s });
    c.ddl = () => c.ran.filter((q) => /^\s*(create|alter|drop|comment|do|grant|revoke)\b/i.test(q));
    c.locks = () => c.ran.filter((q) => q.includes("pg_advisory"));
    c.warnings = () => c.notices.filter((m) => m.severity === "WARNING").map((m) => m.message);
    c.reset = () => { c.ran.length = 0; c.notices.length = 0; };
    open.push(c);
    return c;
  };

  const roleExisted = (await client.unsafe("select 1 from pg_roles where rolname = 'houzs_connect'")).length > 0;
  await client.unsafe(`${roleExisted ? "alter" : "create"} role houzs_connect login password '${password}'`);
  await client.unsafe(`create database "${dbName}"`);
  const warned = [];
  const realWarn = console.warn;
  try {
    const owner = connect();
    await migrate(owner.db, { migrationsFolder: resolve(projectRoot, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
    await owner.sql.unsafe(`DO $d$
      DECLARE r record;
      BEGIN
        ALTER SCHEMA connect OWNER TO houzs_connect;
        FOR r IN SELECT c.oid::regclass AS t FROM pg_class c WHERE c.relnamespace = 'connect'::regnamespace AND c.relkind = 'r' AND c.relname <> 'audit_trail' LOOP
          EXECUTE format('ALTER TABLE %s OWNER TO houzs_connect', r.t);
        END LOOP;
        FOR r IN SELECT p.oid::regprocedure AS f FROM pg_proc p WHERE p.pronamespace = 'connect'::regnamespace LOOP
          EXECUTE format('ALTER FUNCTION %s OWNER TO houzs_connect', r.f);
        END LOOP;
      END $d$`);
    const app = connect("houzs_connect", password);
    const [me] = await app.sql.unsafe("select current_user::text as who, (select tableowner::text from pg_tables where schemaname = 'connect' and tablename = 'audit_trail') as owner");
    assert(me.who === "houzs_connect" && me.owner !== "houzs_connect", "the app signs in as houzs_connect and audit_trail belongs to someone else");
    let refusal = "";
    await app.sql.unsafe(ddl.AUDIT_DDL.find((x) => x.startsWith("CREATE INDEX"))).catch((e) => (refusal = e.message));
    assert(refusal === "must be owner of table audit_trail", "this is production's error: re-running an index that exists is refused");
    const hasTrigger = async (t) => (await owner.sql.unsafe(`select 1 from pg_trigger where tgname = 'audit_trail_row' and tgrelid = 'connect.${t}'::regclass`)).length === 1;

    console.warn = (...a) => warned.push(a.join(" "));

    // Everything in place: one read, no DDL, no lock.
    app.reset();
    assert(await checkAuditTrail(app.db), "a complete trail is found complete");
    assert(app.ran.length === 1 && !app.ddl().length && !app.locks().length, "a complete trail: one read, no DDL and no lock");

    // One trigger missing (a table newly added to AUDITED_TABLES).
    await owner.sql.unsafe(`drop trigger audit_trail_row on connect.chat_reminder`);
    app.reset();
    assert(await checkAuditTrail(app.db), "a missing trigger is added");
    assert(await hasTrigger("chat_reminder"), "chat_reminder has its trigger again");
    assert(same(app.ddl(), [ROW_TRIGGERS]), "and nothing but the trigger statement ran");
    assert(!warned.length && !app.warnings().length, `no "must be owner", no other error: ${[...warned, ...app.warnings()].join(" | ")}`);

    // The same number of triggers, on the wrong tables: still seen.
    await owner.sql.unsafe(`drop trigger audit_trail_row on connect.tag`);
    await owner.sql.unsafe(`create trigger audit_trail_row after insert on connect.message for each row when (false) execute function connect.audit_row()`);
    assert((await checkAuditTrail(app.db)) && (await hasTrigger("tag")), "a missing trigger is found by its table, not by the total");
    await owner.sql.unsafe(`drop trigger audit_trail_row on connect.message`);

    // Several isolates at once, with the functions to replace as well.
    const isolates = Array.from({ length: 8 }, () => connect("houzs_connect", password));
    await Promise.all(isolates.map((c) => c.sql.unsafe("select 1")));
    for (let round = 1; round <= 5; round++) {
      await owner.sql.unsafe(`drop trigger audit_trail_row on connect.chat_reminder`);
      await owner.sql.unsafe(`comment on function connect.audit_row() is 'older'`);
      for (const c of isolates) c.reset();
      const ok = await Promise.all(isolates.map((c) => checkAuditTrail(c.db)));
      const said = [...warned, ...isolates.flatMap((c) => c.warnings())];
      assert(ok.every(Boolean) && !said.length, `round ${round}: 8 isolates at once, no "tuple concurrently updated": ${said.join(" | ")}`);
      assert(isolates.filter((c) => c.ddl().length).length === 1, `round ${round}: exactly one of them ran the DDL`);
    }

    // The lock is held elsewhere: give up within seconds, throw nothing, repair later.
    await owner.sql.unsafe(`drop trigger audit_trail_row on connect.chat_reminder`);
    let release;
    const held = new Promise((r) => (release = r));
    let locked;
    const isLocked = new Promise((r) => (locked = r));
    const holder = connect("houzs_connect", password).sql.begin(async (tx) => {
      await tx.unsafe("select pg_advisory_xact_lock(hashtext('connect.audit_trail:ensure'))");
      locked();
      await held;
    });
    await isLocked;
    const started = realNow();
    const stuck = await checkAuditTrail(app.db).finally(release);
    await holder;
    assert(stuck === false && realNow() - started < 10_000 && warned.some((w) => w.includes("lock timeout")), "a lock that is not released is waited for 3 seconds, then left for the retry");
    warned.length = 0;
    assert((await checkAuditTrail(app.db)) && (await hasTrigger("chat_reminder")), "the next try repairs it");

    // The hardening is as it was, and houzs_connect's writes are recorded.
    const [p] = await owner.sql.unsafe(`select (select tableowner::text from pg_tables where schemaname = 'connect' and tablename = 'audit_trail') as owner,
      has_table_privilege('houzs_connect', 'connect.audit_trail', 'INSERT') as ins,
      has_table_privilege('houzs_connect', 'connect.audit_trail', 'UPDATE') as upd,
      has_table_privilege('houzs_connect', 'connect.audit_trail', 'DELETE') as del,
      has_table_privilege('houzs_connect', 'connect.audit_trail', 'TRUNCATE') as trunc`);
    assert(p.owner === me.owner && p.ins && !p.upd && !p.del && !p.trunc, "audit_trail keeps its owner; houzs_connect may add rows, never change or remove them");
    await app.db.insert(s.company).values({ id: id("co"), name: "Owned", slug: id("co") });
    assert((await owner.sql.unsafe(`select 1 from connect.audit_trail where record_id = '${id("co")}' and action = 'create'`)).length === 1, "a change made as houzs_connect is recorded");

    // An index only the owner may add: said, not attempted, and the trail still counts as in place.
    await owner.sql.unsafe(`drop index connect.audit_trail_contact_idx`);
    app.reset();
    assert((await checkAuditTrail(app.db)) && !app.ddl().length && warned.length === 1 && warned[0].includes("audit_trail_contact_idx"), "a missing index on a table it does not own is reported, not attempted");
    warned.length = 0;

    // A database with no trail at all is still installed in full.
    await owner.sql.unsafe(`drop table connect.audit_trail`);
    await owner.sql.unsafe(`drop function connect.audit_row() cascade`);
    await owner.sql.unsafe(`drop function connect.audit_append_only(), connect.audit_mask(jsonb), connect.audit_secret_key(text)`);
    app.reset();
    assert(await checkAuditTrail(app.db), `a database with no trail gets all of it: ${warned.join(" | ")}`);
    assert(same(app.ddl(), ddl.AUDIT_DDL.filter((x) => !x.includes("DROP TRIGGER IF EXISTS"))), "with every AUDIT_DDL statement, in order (there is no stray trigger to drop)");
    app.reset();
    assert((await checkAuditTrail(app.db)) && !app.ddl().length && !warned.length, "and the next isolate finds nothing left to do");
  } finally {
    console.warn = realWarn;
    await Promise.all(open.map((c) => c.sql.end({ timeout: 5 }).catch(() => {})));
    await client.unsafe(`drop database if exists "${dbName}" with (force)`).catch((e) => console.warn("cleanup:", e.message));
    if (!roleExisted) await client.unsafe("drop role if exists houzs_connect").catch((e) => console.warn("cleanup:", e.message));
  }
}
