// The AI Connector's scenario matrix (25 Dec 2026): role x action x what goes
// wrong, generated from the write catalogue, against the REAL handlers and a
// throwaway Postgres. Every action of the seven areas staff use must have a
// sample here, so a new action cannot join the catalogue undrilled.
//
// ZZTEST data only. Every outside call (WhatsApp) is a stub that is counted: a refused or unapproved action must make none and write
// nothing. Prints the real number of cases.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-mcp-matrix.mjs
//   ONLY=<scenario or action> runs a part of it.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();
globalThis.AsyncLocalStorage ??= (await import("node:async_hooks")).AsyncLocalStorage;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const url = process.env.DATABASE_URL ?? "";
if (!/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) throw new Error("smoke-mcp-matrix only runs against a local throwaway Postgres.");
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };
Object.assign(process.env, { WHATSAPP_MODE: "LIVE", WHATSAPP_TOKEN: "zztest", WHATSAPP_PHONE_NUMBER_ID: "zztest", WHATSAPP_WABA_ID: "zztest" });
// Nothing leaves this machine: WhatsApp is a stub that takes every message and counts it.
let outside = 0;
let whatsapp = null; // "refuses" / "silent", for the number in trouble.to (every number when it is empty)
let trouble = "";
globalThis.fetch = async (_url, init) => {
  outside++;
  if (whatsapp && String(init?.body ?? "").includes(trouble) && String(init?.body ?? "").includes("messaging_product")) {
    if (whatsapp === "silent") throw new TypeError("fetch failed");
    return Response.json({ error: { code: 131026, message: "Message undeliverable" } }, { status: 400 });
  }
  return Response.json({ id: `zz-media-${outside}`, messages: [{ id: `wamid.zz${process.pid}${outside}` }] });
};
const quiet = () => {};
const print = console.log;
console.log = console.info = console.error = console.warn = quiet; // the app's own logs

// A TypeScript file loads as CommonJS or ESM depending on the Node version.
const load = async (p) => {
  const m = await import(p);
  return m.default && typeof m.default === "object" ? { ...m.default, ...m } : m;
};
const { scriptDb } = await load("./_env.ts");
const { db, sql } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(root, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
const appDb = (await load("../src/db/client.ts")).getDb();
await (await load("../src/db/ensure-access.ts")).ensureAccessTables(appDb);
await (await load("../src/db/ensure-mcp.ts")).ensureMcpTables(appDb);
await (await load("../src/db/ensure-audit-trail.ts")).ensureAuditTrail(appDb);
const cat = await load("../src/lib/mcp/write-catalog.ts");
const { label } = await load("../src/lib/mcp/words.ts");
const ca = await load("../src/lib/mcp/catalog-actions.ts");
const server = await load("../src/lib/mcp/server.ts");
const drafts = await load("../src/lib/ai-drafts.ts");
const registry = await load("../src/lib/mcp/write-registry.ts");
const removal = await load("../src/lib/mcp/removal.ts");
const actions = await load("../src/lib/mcp/actions.ts");
const access = await load("../src/lib/module-access.ts");
const schema = await load("../src/db/schema.ts");
const { eq } = await import("drizzle-orm");
const { workAsyncStorage } = await import("next/dist/server/app-render/work-async-storage.external.js");
const inRequest = (fn) => workAsyncStorage.run({ route: "/api/mcp", incrementalCache: {}, isStaticGeneration: false, forceStatic: false, pendingRevalidates: {}, pendingRevalidateWrites: [] }, fn);

const T = "zztest_delivery";
const BODY = "Hi {{1}}, your order {{2}} is delivered on Monday.";
let templateBody = BODY;
drafts.templateSource.body = async (n, l) => (n === T && l === "en" ? templateBody : null);
drafts.templateSource.languages = async (n) => (n === T ? ["en"] : []);
drafts.templateSource.category = async (n) => (n === T ? "MARKETING" : null);

// ── Two companies, one person per role, a colleague ──
const tag = `mx${Date.now().toString(36)}`;
const q = (v) => (v === null ? "null" : `'${String(v).replace(/'/g, "''")}'`);
const CO = `${tag}_co`, CX = `${tag}_cx`, CH = `${tag}_ch`, CHX = `${tag}_chx`;
const ROLES = { agent: "AGENT", supervisor: "MANAGER", admin: "ADMIN" };
await sql.unsafe(`
  insert into connect.company (id, name, slug) values ('${CO}', 'ZZTEST Matrix', '${CO}'), ('${CX}', 'ZZTEST Other', '${CX}');
  insert into connect.channel (id, company_id, display_name, phone, phone_number_id) values ('${CH}', '${CO}', 'Main', '+60${Date.now() % 1e9}', '${tag}n1'), ('${CHX}', '${CX}', 'Other', '+61${Date.now() % 1e9}', '${tag}n2');
  insert into connect.member (id, company_id, name, email, role) values
    ${[...Object.entries(ROLES), ["mate", "AGENT"], ["boss", "SUPER_ADMIN"]].map(([k, r]) => `('${tag}_${k}', '${CO}', 'ZZTEST ${k}', '${tag}-${k}@example.com', '${r}')`).join(", ")},
    ('${tag}_foreign', '${CX}', 'ZZTEST foreign', '${tag}-foreign@example.com', 'AGENT');`);
await sql.unsafe(`insert into connect.department (id, company_id, name) values ('${tag}_dx', '${CX}', 'ZZTEST theirs')`);
// The switches belong to one company once that change (#336) is in; before it, to the whole system.
const PER_COMPANY = (await sql.unsafe("select to_regclass('connect.mcp_action_switch') is not null as is"))[0].is;
const setOne = (k, on) =>
  PER_COMPANY
    ? sql.unsafe(`insert into connect.mcp_action_switch (company_id, key, enabled) values ('${CO}', ${q(k)}, ${on}) on conflict (company_id, key) do update set enabled = ${on}`)
    : sql.unsafe(`insert into connect.mcp_settings (key, enabled) values (${q(k)}, ${on}) on conflict (key) do update set enabled = ${on}`);
const setAllSwitches = async (on) => {
  for (const k of actions.SWITCH_KEYS) await setOne(k, on);
};
const switchesWere = PER_COMPANY ? [] : await sql.unsafe("select key, enabled from connect.mcp_settings");
await setAllSwitches(true);
const memberOf = (k) => appDb.query.member.findFirst({ where: eq(schema.member.id, `${tag}_${k}`), with: { department: true } });
const people = Object.fromEntries(await Promise.all([...Object.keys(ROLES), "mate", "boss"].map(async (k) => [k, await memberOf(k)])));
// Every page is ticked for all three, so what stops an agent here is the role itself.
const ALL_PAGES = access.MODULES.map((m) => ({ module: m, allowed: true }));
for (const k of Object.keys(people)) {
  await (await load("../src/lib/mcp/store.ts")).grantAccess(appDb, people[k].email, people.boss.id);
  await sql.unsafe(`insert into connect.module_access (company_id, email, module, allowed) values ${access.MODULES.map((m) => `('${CO}', '${people[k].email}', '${m}', true)`).join(", ")}`);
}
const modulesOf = (me) => access.resolveModules(me.role, ALL_PAGES);
const depsFor = (me, modules = modulesOf(me)) => ({ ...server.catalogDeps(appDb, server.sessionIdentity(me, modules)) });

// ── One fresh set of records per case, in our company or (X) the other one ──
let serial = 0;
const phoneBase = 60100000000 + (Date.now() % 8000000) * 100;
async function fixture(co = CO, ch = CH, agent = null) {
  const n = ++serial;
  const f = Object.fromEntries(["c", "dup", "other", "own", "v", "p", "tOn", "tOff", "au", "ver", "run", "cpD", "cpA", "cpS", "cpR", "dr", "drLive", "mem", "msg"].map((k) => [k, `${tag}_${n}${k}`]));
  f.file = `aif_${(Date.now().toString(16) + n.toString(16).padStart(8, "0")).padStart(32, "0")}`;
  f.phone = String(phoneBase + n * 4);
  f.newPhone = String(phoneBase + n * 4 + 3);
  f.n = n;
  const spec = JSON.stringify({ spec: { v: 1, templateName: T, templateLang: "en", templateBody: BODY, bindings: BIND, audience: { kind: "ids", contactIds: [f.c, f.other] } } });
  const graph = JSON.stringify({ nodes: [{ id: "n1", type: "send_message", x: 0, y: 0, data: { message: "ZZTEST hello" } }], edges: [] });
  await sql.unsafe(`
    insert into connect.contact (id, company_id, name, phone) values (${q(f.c)}, ${q(co)}, 'ZZTEST Chan ${n}', '${f.phone}'), (${q(f.other)}, ${q(co)}, 'ZZTEST Lim ${n}', '${phoneBase + n * 4 + 1}'), (${q(f.dup)}, ${q(co)}, 'ZZTEST Chan ${n}', '${phoneBase + n * 4 + 2}');
    insert into connect.contact (id, company_id, name, phone, attributes) values (${q(f.own)}, ${q(co)}, 'ZZTEST Wong ${n}', '${f.phone}9', jsonb_strip_nulls(jsonb_build_object('sales_person', (select name from connect.member where id = ${q(agent)}))));
    insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id, last_message_at, window_expires_at) values (${q(f.v)}, ${q(ch)}, ${q(f.c)}, ${q(agent)}, now(), now() + interval '3 hours');
    insert into connect.message (id, conversation_id, direction, body) values (${q(f.msg)}, ${q(f.v)}, 'IN', 'ZZTEST hello');
    insert into connect.payment (id, contact_id, amount, status, reference_no, method) values (${q(f.p)}, ${q(f.c)}, 250, 'PENDING', 'ZZR${n}', 'Cash');
    insert into connect.tag (id, company_id, name) values (${q(f.tOn)}, ${q(co)}, 'ZZTEST on ${n}'), (${q(f.tOff)}, ${q(co)}, 'ZZTEST off ${n}');
    insert into connect.contact_tag (contact_id, tag_id) values (${q(f.c)}, ${q(f.tOn)});
    insert into connect.conversation_tag (conversation_id, tag_id) values (${q(f.v)}, ${q(f.tOn)});
    insert into connect.automation (id, company_id, channel_id, name, trigger_type, graph) values (${q(f.au)}, ${q(co)}, ${q(ch)}, 'ZZTEST auto ${n}', 'message_received', '${graph}');
    insert into connect.automation_version (id, automation_id, version, label, status, trigger_type, graph) values (${q(f.ver)}, ${q(f.au)}, 1, 'v1', 'DRAFT', 'message_received', '${graph}');
    insert into connect.automation_run (id, automation_id, contact_id, status, cursor_node_id) values (${q(f.run)}, ${q(f.au)}, ${q(f.c)}, 'waiting', 'n1');
    insert into connect.campaign (id, company_id, channel_id, name, template_name, audience, status, requires_approval, schedule_at) values
      (${q(f.cpD)}, ${q(co)}, ${q(ch)}, 'ZZTEST draft ${n}', '${T}', '${spec}', 'draft', false, null),
      (${q(f.cpA)}, ${q(co)}, ${q(ch)}, 'ZZTEST waiting ${n}', '${T}', '${spec}', 'draft', true, null),
      (${q(f.cpS)}, ${q(co)}, ${q(ch)}, 'ZZTEST booked ${n}', '${T}', '${spec}', 'scheduled', false, now() + interval '2 days');
    insert into connect.drip_campaign (id, company_id, channel_id, name, status) values (${q(f.dr)}, ${q(co)}, ${q(ch)}, 'ZZTEST drip ${n}', 'draft'), (${q(f.drLive)}, ${q(co)}, ${q(ch)}, 'ZZTEST running ${n}', 'live');
    insert into connect.drip_step (id, drip_id, position, after_unit, after_amount, template_name, template_lang, template_body) values (${q(`${f.dr}s`)}, ${q(f.dr)}, 0, 'days', 1, '${T}', 'en', ${q(BODY)}), (${q(`${f.drLive}s`)}, ${q(f.drLive)}, 0, 'days', 1, '${T}', 'en', ${q(BODY)});
    insert into connect.conversation_member (id, conversation_id, member_id) values (${q(f.mem)}, ${q(f.v)}, '${tag}_${co === CO ? "boss" : "foreign"}');`);
  return f;
}
const BIND = [{ index: 1, source: "builtin", key: "full_name" }, { index: 2, source: "builtin", key: "phone" }];
const giveFile = (f, who) => sql.unsafe(`insert into connect.mcp_ai_file (id, company_id, member_id, name, mime, size, data) values ('${f.file}', '${CO}', '${who.id}', 'zztest.pdf', 'application/pdf', 9, 'eno=')`);

// ── A correct request per action: what a person would really ask for ──
const specOf = (f) => ({ v: 1, templateName: T, templateLang: "en", templateBody: BODY, bindings: BIND, audience: { kind: "ids", contactIds: [f.c, f.other] } });
const V = (f) => ({ conversationId: f.v });
const C = (f) => ({ contactId: f.c });
const SAMPLE = {
  send_message: (f, t) => ({ ...V(f), body: t }),
  send_template_message: (f) => ({ ...V(f), templateName: T, language: "en", params: `Chan\nZZ${f.n}` }),
  assign_conversation: (f) => ({ ...V(f), assignedAgentId: `${tag}_mate` }),
  set_conversation_status: (f) => ({ ...V(f), status: "PENDING" }),
  toggle_conversation_tag: (f) => ({ ...V(f), tagId: f.tOff }),
  set_payment_status: (f) => ({ paymentId: f.p, status: "REJECTED" }),
  mark_conversation_unread: V,
  push_conversation_to_queue: V,
  enroll_conversation_in_drip: (f) => ({ ...V(f), dripId: f.drLive }),
  set_contact_marketing_opt_in: (f) => ({ ...V(f), optIn: false }),
  add_chat_member: (f) => ({ ...V(f), memberId: `${tag}_mate` }),
  remove_chat_member: (f) => ({ ...V(f), memberId: `${tag}_boss` }),
  unassign_conversation: V,
  set_automation_run_paused: (f) => ({ ...V(f), runId: f.run, pause: true }),
  set_chat_reminder: (f) => ({ ...V(f), choice: "1h" }),
  start_conversation: (f) => ({ ...C(f), templateName: T, language: "en", params: `Chan\nZZ${f.n}` }),
  send_attachment: (f, t) => ({ ...V(f), fileId: f.file, caption: t }),
  send_contact_card: (f) => ({ ...V(f), contactId: f.own }), // a card only of the person's own customer
  set_contact_columns: () => ({ cols: ["name", "phone"] }),
  add_contact: (f, t) => ({ phone: f.newPhone, name: t }),
  set_contact_blocked: (f) => ({ ...C(f), blocked: true }),
  delete_contact: C,
  set_contact_remarks: (f, t) => ({ ...C(f), remarks: t }),
  merge_contacts: (f) => ({ mergeId: f.dup, keepId: f.c }),
  update_contact_profile: (f, t) => ({ ...C(f), name: t }),
  set_contact_starred: (f) => ({ ...C(f), starred: true }),
  import_contacts_chunk: (f, t) => ({ rows: [{ phone: f.newPhone, name: t }], final: true }),
  bulk_tag_contacts: (f) => ({ ids: [f.c, f.other], tagId: f.tOff }),
  bulk_block_contacts: (f) => ({ ids: [f.c, f.other], blocked: true }),
  create_tag: (f, t) => ({ name: `${t} ${f.n}`, color: "#16695f" }),
  update_tag: (f, t) => ({ id: f.tOn, name: `${t} ${f.n}` }),
  delete_tag_everywhere: (f) => ({ tagId: f.tOn }),
  set_contact_tag: (f) => ({ ...C(f), tagId: f.tOff, on: true }),
  save_automation_graph: (f, t) => ({ automationId: f.au, graph: { nodes: [{ id: "n1", type: "send_message", x: 0, y: 0, data: { message: t } }], edges: [] } }),
  create_automation: (f, t) => ({ name: t, triggerType: "message_received" }),
  rename_automation: (f, t) => ({ automationId: f.au, name: t }),
  duplicate_automation: (f) => ({ automationId: f.au }),
  delete_automation: (f) => ({ automationId: f.au }),
  set_automation_enabled: (f) => ({ automationId: f.au, enabled: true }),
  restore_automation_version: (f) => ({ automationId: f.au, versionId: f.ver }),
  test_run_automation: (f) => ({ automationId: f.au }),
  save_campaign: (f, t) => ({ name: t, channelId: CH, spec: specOf(f) }),
  delete_campaign: (f) => ({ campaignId: f.cpD }),
  duplicate_campaign: (f) => ({ id: f.cpD }),
  approve_campaign: (f) => ({ id: f.cpA }),
  unschedule_campaign: (f) => ({ id: f.cpS }),
  send_campaign_test: (f) => ({ spec: specOf(f), channelId: CH, phone: f.phone }),
  prepare_campaign_send: (f) => ({ id: f.cpD, name: `ZZTEST draft ${f.n}`, channelId: CH, spec: specOf(f), requiresApproval: false }),
  send_campaign_now: (f) => ({ campaignId: f.cpD }),
  send_broadcast: (f) => ({ contactIds: [f.c, f.other], templateName: T, templateLang: "en", templateBody: "x", bindings: BIND }),
  create_drip: (f, t) => ({ name: t }),
  save_drip: (f, t) => ({ dripId: f.dr, name: t, steps: [{ afterUnit: "days", afterAmount: 2, templateName: T, templateLang: "en", templateBody: "x", removeAfterReplied: true }] }),
  set_drip_status: (f) => ({ dripId: f.dr, live: true }),
  delete_drip: (f) => ({ dripId: f.dr }),
  update_payment_fields: (f) => ({ paymentId: f.p, amount: "75.50", referenceNo: `ZZN${f.n}` }),
  review_payment: (f) => ({ paymentId: f.p, status: "VERIFIED" }),
  record_payment: (f) => ({ ...C(f), amount: "99.00", method: "Cash", referenceNo: `ZZC${f.n}` }),
};
/** What is in the database once it ran: a row that exists only when the right thing was stored on the right record. */
const conv = (f, w) => `select 1 from connect.conversation where id = '${f.v}' and ${w}`;
const person = (f, w, id = f.c) => `select 1 from connect.contact where id = '${id}' and ${w}`;
const out = (f, w) => `select 1 from connect.message where conversation_id = '${f.v}' and direction = 'OUT' and status <> 'FAILED' and ${w}`;
const row = (table, id, w) => `select 1 from connect.${table} where id = '${id}' and ${w}`;
const named = (table, w) => `select 1 from connect.${table} where company_id = '${CO}' and ${w}`;
const gone = (table, id) => `select 1 where not exists (select 1 from connect.${table} where id = '${id}')`;
// An agent reaches only their own customers, so one of the two in a group.
const SAVED = {
  send_message: (f, t) => out(f, `body = '${t}'`),
  send_template_message: (f) => out(f, `type = 'TEMPLATE' and body = 'Hi Chan, your order ZZ${f.n} is delivered on Monday.'`),
  assign_conversation: (f) => conv(f, `assigned_agent_id = '${tag}_mate'`),
  set_conversation_status: (f) => conv(f, "status = 'PENDING'"),
  toggle_conversation_tag: (f) => `select 1 from connect.conversation_tag where conversation_id = '${f.v}' and tag_id = '${f.tOff}'`,
  set_payment_status: (f) => row("payment", f.p, "status = 'REJECTED'"),
  push_conversation_to_queue: (f) => conv(f, "status = 'QUEUE'"),
  enroll_conversation_in_drip: (f) => `select 1 from connect.drip_enrollment where drip_id = '${f.drLive}' and contact_id = '${f.c}' and status = 'active'`,
  set_contact_marketing_opt_in: (f) => person(f, "marketing_opt_in = false"),
  add_chat_member: (f) => `select 1 from connect.conversation_member where conversation_id = '${f.v}' and member_id = '${tag}_mate'`,
  remove_chat_member: (f) => gone("conversation_member", f.mem),
  unassign_conversation: (f) => conv(f, "assigned_agent_id is null"),
  set_automation_run_paused: (f) => row("automation_run", f.run, "status = 'paused'"),
  start_conversation: (f) => out(f, `type = 'TEMPLATE' and body like 'Hi Chan, your order ZZ${f.n} %'`),
  add_contact: (f, t) => named("contact", `phone = '${f.newPhone}' and name = '${t}'`),
  set_contact_blocked: (f) => person(f, "blocked"),
  delete_contact: (f) => gone("contact", f.c),
  set_contact_remarks: (f, t) => person(f, `attributes ->> 'remarks' = '${t}'`),
  merge_contacts: (f) => `${gone("contact", f.dup)} and exists (${person(f, "true")})`,
  update_contact_profile: (f, t) => person(f, `name = '${t}' and phone = '${f.phone}'`),
  import_contacts_chunk: (f, t) => named("contact", `phone = '${f.newPhone}' and name = '${t}'`),
  bulk_tag_contacts: (f, _t, role) => `select 1 from connect.contact_tag where tag_id = '${f.tOff}' having count(*) = ${role === "agent" ? 1 : 2}`,
  bulk_block_contacts: (f, _t, role) => `select 1 from connect.contact where id in ('${f.c}', '${f.other}') and blocked having count(*) = ${role === "agent" ? 1 : 2}`,
  create_tag: (f, t) => named("tag", `name = '${t} ${f.n}'`),
  update_tag: (f, t) => row("tag", f.tOn, `name = '${t} ${f.n}'`),
  delete_tag_everywhere: (f) => gone("tag", f.tOn),
  set_contact_tag: (f) => `select 1 from connect.contact_tag where contact_id = '${f.c}' and tag_id = '${f.tOff}'`,
  save_automation_graph: (f, t) => row("automation", f.au, `graph::text like '%${t}%'`),
  create_automation: (f, t) => named("automation", `name = '${t}'`),
  rename_automation: (f, t) => row("automation", f.au, `name = '${t}'`),
  delete_automation: (f) => gone("automation", f.au),
  set_automation_enabled: (f) => row("automation", f.au, "enabled"),
  save_campaign: (f, t) => named("campaign", `name = '${t}' and audience::text like '%${f.other}%'`),
  delete_campaign: (f) => gone("campaign", f.cpD),
  approve_campaign: (f) => row("campaign", f.cpA, "approved_by_member_id is not null"),
  unschedule_campaign: (f) => row("campaign", f.cpS, "status = 'draft'"),
  send_campaign_now: (f) => row("campaign", f.cpD, "status = 'completed' and (stats ->> 'sent')::int = 2"),
  create_drip: (f, t) => named("drip_campaign", `name = '${t}'`),
  save_drip: (f, t) => row("drip_campaign", f.dr, `name = '${t}'`) + ` and exists (select 1 from connect.drip_step where drip_id = '${f.dr}' and after_amount = 2)`,
  set_drip_status: (f) => row("drip_campaign", f.dr, "status = 'live'"),
  delete_drip: (f) => gone("drip_campaign", f.dr),
  update_payment_fields: (f) => row("payment", f.p, `amount = 75.5 and reference_no = 'ZZN${f.n}' and method = 'Cash'`),
  review_payment: (f) => row("payment", f.p, "status = 'VERIFIED'"),
  record_payment: (f) => `select 1 from connect.payment where contact_id = '${f.c}' and amount = 99 and method = 'Cash' and reference_no = 'ZZC${f.n}'`,
};
const TEXT_FIELD = Object.fromEntries(Object.entries(SAMPLE).filter(([, s]) => JSON.stringify(s({ n: 1 }, "\u0001")).includes("\\u0001")).map(([k]) => [k, true]));
const WORDS = { chinese: "ZZTEST 你好，沙发周一送到，请留意电话", malay: "ZZTEST Sofa sampai hari Isnin, terima kasih encik", mixed: "ZZTEST boss 你的 sofa esok sampai ya 👍 \"ok\"" };

// Every open action of the seven areas, from the catalogue itself.
const AREAS = ["inbox", "contacts", "payments", "campaigns", "broadcast", "drip", "automations"];
const ENTRIES = cat.WRITE_CATALOG.filter((e) => AREAS.includes(e.module) && e.tier !== "excluded");
const undrilled = ENTRIES.filter((e) => !SAMPLE[e.id]).map((e) => e.id);
const stale = Object.keys(SAMPLE).filter((k) => !ENTRIES.some((e) => e.id === k));
if (undrilled.length || stale.length) throw new Error(`no sample for ${undrilled.join(", ") || "-"}; no such action ${stale.join(", ") || "-"}`);

// ── What a case does and checks ──
const written = async () => Number((await sql.unsafe(`select (select count(*) from connect.audit_trail where table_name not like 'mcp_%') + (select count(*) from connect.message) + (select count(*) from connect.automation_run where status = 'paused') as n`))[0].n);
const propose = (deps, e, args) => inRequest(() => ca.proposeChange(deps, e.id, undefined, structuredClone(args)));
const confirm = (deps, id) => inRequest(() => ca.confirmChange(deps, id));
const rowOf = async (cid) => (await sql.unsafe(`select * from connect.mcp_ai_approvals where confirmation_id = '${cid}'`))[0];
async function approve(me, cid, modules = modulesOf(me)) {
  const a = await rowOf(cid);
  if (!a) return { ok: false, error: "no approval row" };
  if (a.kind === "reply") return inRequest(() => drafts.decideDraft(appDb, me, a.id, "approve", (id, ch, as) => registry.runBinding(id, ch, as)));
  const typed = removal.typedConfirmation(cat.catalogEntry(a.action_id), a.before, a.changes);
  const deps = depsFor(me, modules);
  return inRequest(() => drafts.decideAction(appDb, me, a.id, "approve", (d) => inRequest(() => ca.runQueued(deps, d)), typed?.value ?? null));
}
const counts = new Map();
const bad = [];
const samples = new Map();
let total = 0;
async function kase(scenario, role, e, fn, { silent = true } = {}) {
  if (process.env.ONLY && ![scenario, e.id].includes(process.env.ONLY)) return;
  total++;
  counts.set(scenario, (counts.get(scenario) ?? 0) + 1);
  const out0 = outside;
  let said = "";
  try {
    const r = await fn((t) => (said = t));
    if (r) bad.push(`${scenario} | ${role} | ${e.id} | ${r}`);
    if (silent && outside !== out0) bad.push(`${scenario} | ${role} | ${e.id} | ${outside - out0} outside call(s)`);
    if (said) samples.set(`${scenario}|${said.replace(/zz\w*|mx\w+|\d+/gi, "#").slice(0, 160)}`, `${role} ${e.id}`);
  } catch (x) {
    bad.push(`${scenario} | ${role} | ${e.id} | THREW ${String(x?.stack ?? x).split("\n").slice(0, 2).join(" ").slice(0, 300)}`);
  }
}
/** Refused in words a person can act on, and nothing written since `w`. */
async function refused(r, w, say, want) {
  const t = r.text ?? r.error ?? "";
  say(t);
  if (r.ok) return `not refused: ${JSON.stringify(t || r.message || r.summary).slice(0, 300)}`;
  if (want && !want.test(t)) return `refused, but not for this reason: ${t.slice(0, 260)}`;
  if (!/[a-z]{3}/i.test(t) || /undefined|\[object|TypeError|syntax|PostgresError/.test(t)) return `an unreadable refusal: ${t.slice(0, 200)}`;
  const now = await written();
  return now === w ? null : `refused, but ${now - w} row(s) were written`;
}

const ID_FIELDS = (e) => Object.entries(e.body).filter(([k, t]) => /^(id|ids)!?$/.test(t) || /^assigned.*Id$/.test(k)).map(([k]) => k);
const SENDS = new Set(["send_message", "send_attachment", "send_contact_card"]);
/** Kept outside the change history: the person's own column choice, and an unread mark. */
const UNRECORDED = new Set(["set_contact_columns", "mark_conversation_unread"]);
const NEVER_MADE = `${tag}_nothing`;

for (const e of ENTRIES) {
  for (const role of Object.keys(ROLES)) {
    const me = people[role];
    const deps = depsFor(me);
    const usable = (await ca.usableEntries(deps, await actions.readSwitches(appDb, CO), e.module)).some((x) => x.id === e.id);
    const start = async (text = "ZZTEST sofa on Monday") => {
      const f = await fixture(CO, CH, me.id);
      if (e.file) await giveFile(f, me);
      return { f, args: SAMPLE[e.id](f, text), w: await written() };
    };
    const run = (name, fn, o) => kase(name, role, e, fn, o);

    if (!usable) {
      // Not theirs: refused before anything, and not one that slips through later.
      await run("no permission", async (say) => {
        const { args, w } = await start();
        return refused(await propose(deps, e, args), w, say, /Not available to your role|not turned on/);
      });
      continue;
    }
    // Allowed and nothing wrong: it runs, and what is stored afterwards is what was asked for (SAVED).
    await run("goes through", async () => {
      const { f, args, w } = await start();
      const p = await propose(deps, e, args);
      if (!p.ok) return `not proposed: ${p.text}`;
      if ((await written()) !== w) return "the proposal itself wrote something";
      const c = await confirm(deps, p.confirmationId);
      if (!c.ok) return `not confirmed: ${c.text}`;
      const inApp = e.tier === "high" || drafts.needsInAppApproval(e.id, args);
      if (inApp && (await written()) !== w) return "written before the Approve";
      if (inApp) {
        const a = await approve(me, p.confirmationId);
        if (!a.ok) return `approved, then: ${a.error}`;
      }
      const sql1 = SAVED[e.id]?.(f, "ZZTEST sofa on Monday", role);
      if (sql1 && !(await sql.unsafe(`select exists (${sql1}) as ok`))[0].ok) return "it says done, but what was asked for is not what is stored";
      if (UNRECORDED.has(e.id)) return null;
      return (await written()) > w ? null : `said done, but no row was written: ${c.text}`;
    }, { silent: false });
    if (TEXT_FIELD[e.id]) for (const [lang, words] of Object.entries(WORDS)) {
      await run(`wording ${lang}`, async () => {
        const { args } = await start(words);
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        const shown = JSON.stringify(words).slice(1, -1);
        return p.summary.includes(words) || p.summary.includes(shown) || p.summary.includes(JSON.stringify(shown).slice(1, -1)) ? null : `the card changed the words: ${p.summary.slice(0, 300)}`;
      });
    }
    await run("switched off", async (say) => {
      const { args, w } = await start();
      const p = await propose(deps, e, args);
      if (!p.ok) return `not proposed: ${p.text}`;
      await setOne(actions.moduleSwitchKey(e.module), false);
      try {
        return await refused(await confirm(deps, p.confirmationId), w, say, /switched off/);
      } finally {
        await setOne(actions.moduleSwitchKey(e.module), true);
      }
    });
    await run("page taken away", async (say) => {
      const { args, w } = await start();
      return refused(await propose(depsFor(me, []), e, args), w, say, /Not available to your role|not turned on/);
    });
    for (const [k, t] of Object.entries(e.body)) {
      if (!t.endsWith("!")) continue;
      await run("missing field", async (say) => {
        const { args, w } = await start();
        delete args[k];
        return refused(await propose(deps, e, args), w, say, new RegExp(label(k), "i"));
      });
    }
    await run("unknown field", async (say) => {
      const { args, w } = await start();
      return refused(await propose(deps, e, { ...args, zzUnknown: 1 }), w, say, new RegExp(label("zzUnknown")));
    });
    for (const k of Object.keys(e.body)) {
      await run("unreadable value", async (say) => {
        const { args, w } = await start();
        const no = await refused(await propose(deps, e, { ...args, [k]: { zz: [1] } }), w, say);
        return no && `${k}: ${no}`;
      });
    }
    for (const k of ID_FIELDS(e)) {
      const many = e.body[k].startsWith("ids");
      await run("no such record", async (say) => {
        const { args, w } = await start();
        return refused(await propose(deps, e, { ...args, [k]: many ? [NEVER_MADE] : NEVER_MADE }), w, say);
      });
      await run("wrong company", async (say) => {
        const x = await fixture(CX, CHX, `${tag}_foreign`);
        const { f, args, w } = await start();
        const theirs = SAMPLE[e.id](x, "ZZTEST")[k];
        const id = k === "channelId" ? CHX : /^(memberId|assignedAgentId)$/.test(k) ? `${tag}_foreign` : k === "assignedDepartmentId" ? `${tag}_dx` : k === "id" ? (theirs ?? x.cpD) : k === "fileId" ? null : theirs;
        if (id === null) {
          // Somebody else's file: refused like one that never existed.
          await sql.unsafe(`update connect.mcp_ai_file set member_id = '${tag}_mate' where id = '${f.file}'`);
          return refused(await propose(deps, e, args), w, say);
        }
        return refused(await propose(deps, e, { ...args, [k]: id }), w, say);
      });
    }
    await run("another person's yes", async (say) => {
      const { args, w } = await start();
      const p = await propose(deps, e, args);
      if (!p.ok) return `not proposed: ${p.text}`;
      return refused(await confirm(depsFor(people.mate, modulesOf(people.boss)), p.confirmationId), w, say, /no such confirmation/);
    });
    await run("late yes", async (say) => {
      const { args, w } = await start();
      const p = await propose(deps, e, args);
      if (!p.ok) return `not proposed: ${p.text}`;
      await sql.unsafe(`update connect.mcp_pending_actions set expires_at = now() - interval '1 second' where id = '${p.confirmationId}'`);
      return refused(await confirm(deps, p.confirmationId), w, say, /expired/);
    });
    await run("yes twice", async (say) => {
      const { args } = await start();
      const p = await propose(deps, e, args);
      if (!p.ok) return `not proposed: ${p.text}`;
      const both = await Promise.all([confirm(deps, p.confirmationId), confirm(deps, p.confirmationId)]);
      const w = await written();
      const third = await confirm(deps, p.confirmationId);
      say(third.text);
      if (both.filter((r) => r.ok && !r.structured?.repeated).length !== 1) return `two at once ran ${both.filter((r) => r.ok && !r.structured?.repeated).length} times: ${both.map((r) => r.text).join(" // ").slice(0, 300)}`;
      if (!/^Already confirmed/.test(third.text)) return `the third yes: ${third.text}`;
      const rows = (await sql.unsafe(`select count(*)::int as n from connect.mcp_ai_approvals where confirmation_id = '${p.confirmationId}'`))[0].n;
      if (rows > 1) return `${rows} approvals for one yes`;
      return (await written()) === w ? null : "the third yes wrote something";
    }, { silent: false });
    const inApp = e.tier === "high" || SENDS.has(e.id) || e.id === "send_template_message";
    if (inApp) {
      await run("asked twice", async (say) => {
        const { args } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        await confirm(deps, p.confirmationId);
        const p2 = await propose(deps, e, args);
        if (!p2.ok) return null; // refused outright is safe too
        say(p2.summary.match(/Careful: .*/)?.[0] ?? "");
        return /Careful: /.test(p2.summary) && /already|same/i.test(p2.summary) ? null : "the second card does not say the first is waiting";
      });
      await run("approved twice", async (say) => {
        const { args } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        await confirm(deps, p.confirmationId);
        const both = await Promise.all([approve(me, p.confirmationId), approve(me, p.confirmationId)]);
        const w = await written();
        if (both.filter((r) => r.ok).length !== 1) return `two at once: ${both.map((r) => r.message ?? r.error).join(" // ").slice(0, 300)}`;
        return refused(await approve(me, p.confirmationId), w, say, /already/);
      }, { silent: false });
      await run("late approve", async (say) => {
        const { args, w } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        await confirm(deps, p.confirmationId);
        await sql.unsafe(`update connect.mcp_ai_approvals set expires_at = now() - interval '1 second' where confirmation_id = '${p.confirmationId}'`);
        return refused(await approve(me, p.confirmationId), w, say, /expired/);
      });
      if (e.tier === "high") await run("somebody else's Approve", async (say) => {
        const { args, w } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        await confirm(deps, p.confirmationId);
        return refused(await approve(people.boss, p.confirmationId), w, say, /Only the person who proposed/);
      });
      await run("access removed before Approve", async (say) => {
        const { args } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        await confirm(deps, p.confirmationId);
        await sql.unsafe(`update connect.member set active = false where id = '${me.id}'`);
        const w = await written();
        try {
          return await refused(await approve(me, p.confirmationId), w, say);
        } finally {
          await sql.unsafe(`update connect.member set active = true where id = '${me.id}'`);
        }
      });
    }
    if (e.tier === "high") await run("page taken away before Approve", async (say) => {
      const { args } = await start();
      const p = await propose(deps, e, args);
      if (!p.ok) return `not proposed: ${p.text}`;
      await confirm(deps, p.confirmationId);
      const w = await written();
      return refused(await approve(me, p.confirmationId, []), w, say, /Not available to your role|not turned on/);
    });
    // ── Another record the card names changes before it runs ──
    const SECOND = {
      merge_contacts: [["the kept customer renamed", (f) => `update connect.contact set name = 'ZZTEST somebody else' where id = '${f.c}'`]],
      enroll_conversation_in_drip: [
        ["the drip's words changed", (f) => `update connect.drip_step set template_body = 'other words' where drip_id = '${f.drLive}'`],
        ["marketing switched off", (f) => `update connect.contact set marketing_opt_in = false where id = '${f.c}'`],
        ["the drip switched off", (f) => `update connect.drip_campaign set status = 'draft' where id = '${f.drLive}'`],
      ],
      assign_conversation: [["the colleague left", () => `update connect.member set active = false where id = '${tag}_mate'`, /no longer has access/]],
      add_chat_member: [["the colleague left", () => `update connect.member set active = false where id = '${tag}_mate'`, /no longer has access/]],
      set_contact_tag: [["the tag renamed", (f) => `update connect.tag set name = 'ZZTEST renamed ${f.n}' where id = '${f.tOff}'`]],
      toggle_conversation_tag: [["the tag renamed", (f) => `update connect.tag set name = 'ZZTEST renamed ${f.n}' where id = '${f.tOff}'`]],
      record_payment: [["the customer renamed", (f) => `update connect.contact set name = 'ZZTEST somebody else' where id = '${f.c}'`]],
      start_conversation: [["the customer's number changed", (f) => `update connect.contact set phone = '${f.newPhone}' where id = '${f.c}'`]],
    };
    for (const [what, change, want] of SECOND[e.id] ?? []) {
      await run("another record changed", async (say) => {
        const { f, args } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `${what}: not proposed: ${p.text}`;
        if (e.tier === "high") await confirm(deps, p.confirmationId);
        await sql.unsafe(change(f));
        const w = await written();
        try {
          const no = await refused(await (e.tier === "high" ? approve(me, p.confirmationId) : confirm(deps, p.confirmationId)), w, say, want);
          return no && `${what}: ${no}`;
        } finally {
          await sql.unsafe(`update connect.member set active = true where id = '${tag}_mate'`);
        }
      });
    }
    // ── Somebody of two companies: they see both inboxes, and the AI changes only the one they connected in ──
    if (e.body.conversationId) await run("chat of their other company", async (say) => {
      await sql.unsafe(`update connect.company set code = 'HOUZS' where id = '${CO}'; update connect.company set code = '2990' where id = '${CX}';
        insert into connect.member (id, company_id, name, email, role) values ('${tag}_twin', '${CX}', '${me.name}', '${me.email}', '${me.role}')`);
      try {
        const x = await fixture(CX, CHX, `${tag}_twin`);
        const both = depsFor(me);
        if ((await both.read(`/conversations/${x.v}`, { limit: 1 })).status !== 200) return "this person cannot see their other company's chat, so nothing is proven";
        const { args } = await start();
        const w = await written();
        return await refused(await propose(both, e, { ...args, conversationId: x.v }), w, say, /another company/);
      } finally {
        await sql.unsafe(`delete from connect.conversation where assigned_agent_id = '${tag}_twin'; delete from connect.member where id = '${tag}_twin'; update connect.company set code = null where id in ('${CO}', '${CX}')`);
      }
    });
    // ── The record moves between the card and the yes ──
    const between = (name, change, want) =>
      run(name, async (say) => {
        const { f, args } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        await sql.unsafe(change(f));
        const w = await written();
        return refused(await confirm(deps, p.confirmationId), w, say, want);
      });
    if (e.target === "conversationId" && e.read) {
      await between("chat reassigned", (f) => `update connect.conversation set assigned_agent_id = '${tag}_mate' where id = '${f.v}'`);
      await between("chat resolved", (f) => `update connect.conversation set status = 'CLOSED' where id = '${f.v}'`);
      await between("chat gone", (f) => `delete from connect.conversation where id = '${f.v}'`);
      if (inApp) await run("chat resolved before Approve", async (say) => {
        const { f, args } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        await confirm(deps, p.confirmationId);
        await sql.unsafe(`update connect.conversation set status = 'CLOSED' where id = '${f.v}'`);
        const w = await written();
        return refused(await approve(me, p.confirmationId), w, say);
      });
    }
    if (SENDS.has(e.id)) {
      const shut = (f) => `update connect.conversation set window_expires_at = now() - interval '1 minute' where id = '${f.v}'`;
      await between("24 hours over", shut, /24-hour/);
      await run("24 hours over before asking", async (say) => {
        const { f, args, w } = await start();
        await sql.unsafe(shut(f));
        return refused(await propose(deps, e, args), w, say, /24-hour/);
      });
      await run("24 hours over before Approve", async (say) => {
        const { f, args } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        await confirm(deps, p.confirmationId);
        await sql.unsafe(shut(f));
        const w = await written();
        return refused(await approve(me, p.confirmationId), w, say, /24-hour/);
      });
    }
    if (e.openWorld && ["inbox", "campaigns", "broadcast", "drip"].includes(e.module) && e.effect === "send" && e.id !== "set_drip_status") {
      await run("customer opted out", async (say) => {
        const { f, args } = await start();
        await sql.unsafe(`update connect.contact set marketing_opt_in = false where id = '${f.c}'`);
        const p = await propose(deps, e, args);
        if (!p.ok) return say(p.text), null;
        if (SENDS.has(e.id)) return null; // an answer to their own question is not marketing
        say(p.summary.match(/Careful: .*marketing.*/)?.[0] ?? "");
        return /Careful: .*marketing messages switched off/.test(p.summary) ? null : "the card does not say the customer opted out";
      });
      await run("customer blocked", async (say) => {
        const { f, args } = await start();
        await sql.unsafe(`update connect.contact set blocked = true where id = '${f.c}'`);
        const p = await propose(deps, e, args);
        if (!p.ok) return say(p.text), null;
        say(p.summary.match(/.*block.*/i)?.[0] ?? "");
        return /block/i.test(p.summary) ? null : "the card does not say the customer is blocked";
      });
    }
    if (/template/i.test(JSON.stringify(SAMPLE[e.id]({ n: 1 }, "")))) {
      await run("template changed", async (say) => {
        const { args, w } = await start();
        const p = await propose(deps, e, args);
        if (!p.ok) return `not proposed: ${p.text}`;
        templateBody = "Hi {{1}}, order {{2}}: NEW words.";
        try {
          return await refused(await confirm(deps, p.confirmationId), w, say, /template changed/);
        } finally {
          templateBody = BODY;
        }
      });
    }
    // ── WhatsApp says no, or says nothing ──
    if (SENDS.has(e.id) || ["send_template_message", "start_conversation", "send_campaign_test", "send_broadcast", "send_campaign_now"].includes(e.id)) {
      for (const [name, how] of [["WhatsApp refuses it", "refuses"], ["WhatsApp does not answer", "silent"]]) {
        await run(name, async (say) => {
          const { f, args } = await start();
          const p = await propose(deps, e, args);
          if (!p.ok) return `not proposed: ${p.text}`;
          await confirm(deps, p.confirmationId);
          [whatsapp, trouble] = [how, f.phone];
          try {
            const a = await approve(me, p.confirmationId);
            const t = a.message ?? a.error;
            say(t);
            // A list of two, one in trouble: the other went, and both are said.
            if (/send_broadcast|send_campaign_now/.test(e.id)) return (how === "silent" ? /1 sent, 0 failed, 1 not known/ : /1 sent, 1 failed/).test(t) ? null : `one of two in trouble, and it says: ${t}`;
            if (a.ok) return `called sent: ${t}`;
            if (how === "silent" && !/may have|check|did not answer|unknown|not known/i.test(t)) return `no answer, and it says: ${t}`;
            if (how === "silent" && /was not sent|^not sent/i.test(t)) return `no answer, and it also says it was not sent: ${t}`;
            return null;
          } finally {
            [whatsapp, trouble] = [null, ""];
          }
        }, { silent: false });
      }
    }
    if (/^(send_broadcast|send_campaign_now)$/.test(e.id)) await run("WhatsApp answers nobody", async (say) => {
      const { args } = await start();
      const p = await propose(deps, e, args);
      if (!p.ok) return `not proposed: ${p.text}`;
      await confirm(deps, p.confirmationId);
      [whatsapp, trouble] = ["silent", ""];
      try {
        const a = await approve(me, p.confirmationId);
        const t = a.message ?? a.error;
        say(t);
        return !a.ok && /not known whether this was sent: 0 sent, 0 failed, 2 not known/.test(t) ? null : `nobody answered, and it says: ${t}`;
      } finally {
        whatsapp = null;
      }
    }, { silent: false });
    // ── A campaign that stopped partway: only the ones not yet written to are counted, and only they get it ──
    if (e.id === "send_campaign_now") {
      const half = async (ids) => {
        const x = await start();
        await sql.unsafe(`update connect.campaign set status = 'sending', stats = jsonb_build_object('sent', 1, 'doneIds', '${JSON.stringify(ids(x.f))}'::jsonb) where id = '${x.f.cpD}'`);
        return propose(deps, e, x.args);
      };
      await run("half sent", async (say) => {
        const p = await half((f) => [f.c]);
        if (!p.ok) return `not proposed: ${p.text}`;
        if (!/\b1 person would get it\. It is half sent: 1 person of this list/.test(p.summary)) return `the card counts the ones already written to: ${p.summary.slice(0, 400)}`;
        await confirm(deps, p.confirmationId);
        const was = outside;
        const a = await approve(me, p.confirmationId);
        say(a.message ?? a.error);
        return outside - was === 1 ? null : `the card said 1 person, WhatsApp was called ${outside - was} times`;
      }, { silent: false });
      await run("half sent, nobody left", async (say) => {
        const p = await half((f) => [f.c, f.other]);
        say(p.text ?? "");
        return !p.ok && /nobody left to send to/.test(p.text) ? null : "offered with nobody left";
      });
    }
    // ── A group action where one of the people cannot be reached ──
    if (Object.values(e.body).some((t) => t.startsWith("ids"))) {
      const k = Object.keys(e.body).find((x) => e.body[x].startsWith("ids"));
      for (const [name, one] of [["group, one unknown", async () => NEVER_MADE], ["group, one of another company", async () => (await fixture(CX, CHX, `${tag}_foreign`)).c]]) {
        await run(name, async (say) => {
          const { f, args } = await start();
          const p = await propose(deps, e, { ...args, [k]: [f.c, await one()] });
          if (!p.ok) return say(p.text), null;
          say(p.summary.split("\n").slice(0, 3).join(" "));
          return /\b1 (person|contact|of|customer)|1 of (the|these)? ?2|not (found|in this company)|could not/i.test(p.summary) ? null : `the card does not say only one of the two is reached: ${p.summary.slice(0, 300)}`;
        });
      }
    }
    if (e.target && e.target !== "conversationId" && e.read && e.effect !== "create") {
      const table = { contactId: ["contact", "c", "name"], paymentId: ["payment", "p", "reference_no"], automationId: ["automation", "au", "name"], tagId: ["tag", "tOn", "name"], dripId: ["drip_campaign", "dr", "name"], mergeId: ["contact", "dup", "name"], campaignId: ["campaign", "cpD", "name"] }[e.target];
      const row = table ?? (e.id === "update_tag" ? ["tag", "tOn", "name"] : ["campaign", e.id === "approve_campaign" ? "cpA" : e.id === "unschedule_campaign" ? "cpS" : "cpD", "name"]);
      if (SAMPLE[e.id]({ n: 1 }, "x")[e.target] !== undefined || e.body[e.target].endsWith("!") || e.id === "prepare_campaign_send") await between("record changed", (f) => `update connect.${row[0]} set ${row[2]} = 'ZZTEST someone else ${f.n}' where id = '${f[row[1]]}'`, /changed since/);
    }
  }
}

// ── Said by name: the named tools, as staff speak ("reply to Mr Tan") ──
const writes = await load("../src/lib/mcp/write-actions.ts");
const { connectExec } = await load("../src/lib/mcp/write-exec.ts");
const BY_NAME = {
  propose_chat_reply: (q) => ({ query: q, text: "ZZTEST hi" }),
  propose_conversation_assign: (q) => ({ query: q, assign_to: "ZZTEST mate" }),
  propose_contact_note: (q) => ({ query: q, note: "ZZTEST note" }),
  propose_close_conversation: (q) => ({ query: q }),
  propose_unassign_conversation: (q) => ({ query: q }),
  propose_tag_conversation: (q, f) => ({ query: q, tag: `ZZTEST off ${f.n}` }),
  propose_send_template: (q) => ({ query: q, template: T, language: "en", params: ["Chan", "ZZ1"] }),
  propose_update_contact: (q) => ({ contact: q, email: "zz@example.com" }),
  propose_block_contact: (q) => ({ contact: q }),
  propose_confirm_payment: (q) => ({ payment: q }),
  propose_reject_payment: (q) => ({ payment: q }),
  propose_record_payment: (q) => ({ contact: q, amount: "10" }),
};
// Not by a customer's name: a resolved chat is reopened by the same lookup, and a resend is drilled in smoke-mcp-db.
const NOT_BY_NAME = ["propose_reopen_conversation", "propose_resend_message"];
const unnamed = Object.keys(writes.WRAPPERS).filter((k) => !BY_NAME[k] && !NOT_BY_NAME.includes(k));
if (unnamed.length) throw new Error(`no by-name sample for ${unnamed.join(", ")}`);
for (const [tool, args] of Object.entries(BY_NAME)) {
  for (const role of Object.keys(ROLES)) {
    const me = people[role];
    const deps = depsFor(me);
    const e = cat.catalogEntry(writes.WRAPPER_ACTION[tool]);
    if (!(await ca.usableEntries(deps, await actions.readSwitches(appDb, CO), e.module)).some((x) => x.id === e.id)) continue;
    const say = async (q, f) => {
      const plan = await inRequest(() => writes.planWrapper({ me: { id: me.id, name: me.name, email: me.email, companyId: CO }, modules: modulesOf(me), read: deps.read, exec: connectExec(appDb, me) }, tool, args(q, f)));
      return plan.ok ? inRequest(() => ca.proposeChange(deps, plan.actionId, undefined, plan.changes, plan.labels, plan.warnings)) : { ok: false, text: plan.error };
    };
    /** Two people of the same name, each with a chat and a payment. */
    const two = async () => {
      const f = await fixture(CO, CH, me.id);
      const name = `陈大明 z${f.n}z`;
      await sql.unsafe(`update connect.contact set name = '${name}' where id in ('${f.c}', '${f.dup}');
        insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id, last_message_at, window_expires_at) values ('${f.v}2', '${CH}', '${f.dup}', '${me.id}', now(), now() + interval '3 hours');
        insert into connect.payment (id, contact_id, amount, status) values ('${f.p}2', '${f.dup}', 90, 'PENDING')`);
      return { f, name };
    };
    const named = (sc, fn) => kase(sc, role, { id: tool }, fn);
    await named("two customers of one name", async (note) => {
      const { f, name } = await two();
      const w = await written();
      const r = await say(name, f);
      const no = await refused(r, w, note, /matches 2 .*none was picked/s);
      return no ?? (r.text.includes(f.phone.slice(-4)) || r.text.includes(f.v) || r.text.includes(f.c) || r.text.includes(f.p) ? null : `the two are not told apart: ${r.text.slice(0, 300)}`);
    });
    await named("the customer by name", async () => {
      const { f, name } = await two();
      await sql.unsafe(`update connect.contact set name = '陈大文 z${f.n}z' where id = '${f.dup}'`);
      const r = await say(name, f);
      if (!r.ok) return `not proposed: ${r.text}`;
      return r.summary.includes(name) && r.summary.includes(f.phone) ? null : `the card does not say who: ${r.summary.slice(0, 200)}`;
    });
    await named("a similar name", async (note) => {
      const { f } = await two();
      const w = await written();
      return refused(await say(`陈小明 z${f.n}z`, f), w, note, /No (customer|contact|payment|conversation)/);
    });
  }
}

// ── A number as people paste it ──
const reads = await load("../src/lib/mcp/reads.ts");
{
  const f = await fixture(CO, CH, people.admin.id);
  const [a, b, c] = [f.phone.slice(1, 4), f.phone.slice(4, 7), f.phone.slice(7)]; // 0xx-xxx xxxx, as said in Malaysia
  const ways = [`\u202a+${f.phone}\u202c`, `${a}\u2011${b}\u2011${c}`, `${a}\u2013${b} ${c}`, `${a}/${b}${c}`, `${a}\u200e${b}\u2060${c}`, `https://wa.me/${f.phone}`, `tel:+${f.phone}`, `${f.phone},`, `陈先生 Tan ${a}-${b} ${c}`, `陈先生 Tan (${f.phone})`];
  for (const way of ways) await kase("a pasted number", "admin", { id: "search" }, async () => {
    const d = depsFor(people.admin);
    const [people1, chats] = [await d.read("/contacts", { q: way, limit: 5 }), await d.read("/conversations", { q: way, match: "customer", limit: 5 })];
    return people1.body.contacts?.some((x) => x.id === f.c) && chats.body.conversations?.some((x) => x.id === f.v) ? null : `not found by ${JSON.stringify(way)}`;
  });
  for (const not of [`Tan ${f.phone.slice(-4)}`, `SO-${f.phone}`, `INV${f.phone.slice(-8)}`]) await kase("not a phone number", "admin", { id: "search" }, async () => (reads.phoneDigits(not) === "" ? null : `${not} is read as a phone number`));
}

// ── "Send again what failed" ──
for (const role of Object.keys(ROLES)) {
  const me = people[role];
  const deps = depsFor(me);
  const failed = async (type, payload, after = "") => {
    const f = await fixture(CO, CH, me.id);
    await sql.unsafe(`insert into connect.message (id, conversation_id, direction, body, type, status, interactive_payload, created_at) values ('${f.msg}f', '${f.v}', 'OUT', 'ZZTEST again ${f.n}', '${type}', '${after === "sent" ? "SENT" : "FAILED"}', ${payload}, now() - interval '5 minutes')`);
    if (after === "resent") await sql.unsafe(`insert into connect.message (id, conversation_id, direction, body, type, status, created_at) values ('${f.msg}g', '${f.v}', 'OUT', 'ZZTEST again ${f.n}', '${type}', 'SENT', now() - interval '1 minute')`);
    return f;
  };
  const byId = (f) => propose(deps, { id: "resend_message" }, { messageId: `${f.msg}f` });
  const byName = async (f) => {
    const plan = await inRequest(() => writes.planWrapper({ me: { id: me.id, name: me.name, email: me.email, companyId: CO }, modules: modulesOf(me), read: deps.read, exec: connectExec(appDb, me) }, "propose_resend_message", { conversationId: f.v }));
    return plan.ok ? inRequest(() => ca.proposeChange(deps, plan.actionId, undefined, plan.changes)) : { ok: false, text: plan.error };
  };
  for (const [what, make, want] of [
    ["already sent again by hand", () => failed("TEXT", "null", "resent"), /already sent again/],
    ["a message that did not fail", () => failed("TEXT", "null", "sent"), /did not fail|No failed message/],
    ["a failed picture", () => failed("IMAGE", "null"), /text or a template|has to be attached again/],
    ["an old template", () => failed("TEMPLATE", "null"), /before Houzs Connect kept its details/],
  ]) for (const [how, ask] of [["by id", byId], ["by chat", byName]]) await kase("resend that must not go", role, { id: "resend_message" }, async (say) => {
    const f = await make();
    const w = await written();
    const no = await refused(await ask(f), w, say, want);
    return no && `${what}, ${how}: ${no}`;
  });
  await kase("resend the one still open", role, { id: "resend_message" }, async () => {
    const f = await failed("TEXT", "null", "resent");
    await sql.unsafe(`insert into connect.message (id, conversation_id, direction, body, type, status, created_at) values ('${f.msg}h', '${f.v}', 'OUT', 'ZZTEST never arrived ${f.n}', 'TEXT', 'FAILED', now() - interval '10 minutes')`);
    const p = await byName(f);
    return p.ok && p.summary.includes(`ZZTEST never arrived ${f.n}`) ? null : `not the one still open: ${p.text ?? p.summary}`;
  });
  await kase("resend, then sent by hand before Approve", role, { id: "resend_message" }, async (say) => {
    const f = await failed("TEXT", "null");
    const p = await byName(f);
    if (!p.ok) return `not proposed: ${p.text}`;
    await confirm(deps, p.confirmationId);
    await sql.unsafe(`insert into connect.message (id, conversation_id, direction, body, type, status) values ('${f.msg}g', '${f.v}', 'OUT', 'ZZTEST again ${f.n}', 'TEXT', 'SENT')`);
    return refused(await approve(me, p.confirmationId), await written(), say, /already sent again/);
  });
}
// ── A company that follows another's tag list can still take its own old tag off ──
await kase("own tag, shared list", "admin", { id: "set_contact_tag" }, async () => {
  const f = await fixture(CO, CH, people.admin.id);
  await sql.unsafe(`update connect.company set tag_owner_company_id = '${CX}' where id = '${CO}'`);
  try {
    // As a new request: the app remembers a company's tag list per request.
    const d = server.catalogDeps(Object.create(appDb), server.sessionIdentity(people.admin, modulesOf(people.admin)));
    const off = await propose(d, { id: "set_contact_tag" }, { contactId: f.c, tagId: f.tOn, on: false });
    const on = await propose(d, { id: "set_contact_tag" }, { contactId: f.c, tagId: f.tOff, on: true });
    return !off.ok ? `cannot be taken off: ${off.text}` : on.ok ? "an old tag of its own can be put on" : null;
  } finally {
    await sql.unsafe(`update connect.company set tag_owner_company_id = null where id = '${CO}'`);
  }
});
// ── A database error does not put what was written into the logs ──
{
  const { errorForLog } = await load("../src/lib/safe-error.ts");
  const q0 = new Error('Failed query: insert into "connect"."note" ("body") values ($1)\nparams: ZZTEST private words,60123456789');
  await kase("words in the logs", "admin", { id: "log" }, async () => (/ZZTEST|6012/.test(errorForLog(q0) + errorForLog(q0.message) + errorForLog(new Error("bad value ZZTEST private words"))) || !/insert into/.test(errorForLog(q0)) ? errorForLog(q0) : null));
  // The real path: every insert of a message fails.
  const logged = [];
  await kase("words in the logs", "admin", { id: "send_message" }, async () => {
    const f = await fixture(CO, CH, people.admin.id);
    const d = depsFor(people.admin);
    const p = await propose(d, { id: "send_message" }, { conversationId: f.v, body: "ZZTEST private words" });
    if (!p.ok) return p.text;
    await confirm(d, p.confirmationId);
    await sql.unsafe("alter table connect.message add constraint zz_no check (body <> 'ZZTEST private words') not valid");
    const was = console.error;
    console.error = (...a) => logged.push(a.map((x) => (x instanceof Error ? x.stack : String(x))).join(" "));
    try {
      const a = await approve(people.admin, p.confirmationId);
      return a.ok ? "sent" : !logged.length ? "nothing was logged, so nothing is proven" : /private words/.test(logged.join()) ? "the words are in the log" : null;
    } finally {
      console.error = was;
      await sql.unsafe("alter table connect.message drop constraint zz_no");
    }
  });
}

// ── Leave nothing behind ──
if (PER_COMPANY) await sql.unsafe(`delete from connect.mcp_action_switch where company_id = '${CO}'`);
else await sql.unsafe("delete from connect.mcp_settings");
for (const r of switchesWere) await sql.unsafe(`insert into connect.mcp_settings (key, enabled) values (${q(r.key)}, ${r.enabled})`);
await sql.end();

const width = Math.max(...[...counts.keys()].map((k) => k.length));
for (const [k, v] of [...counts].sort((a, b) => b[1] - a[1])) print(`  ${k.padEnd(width)}  ${v}`);
if (process.env.SHOW) for (const [k, v] of samples) print(`- ${k}  [${v}]`);
if (bad.length) {
  print(`\nsmoke-mcp-matrix: ${bad.length} of ${total} cases failed`);
  const groups = new Map();
  for (const b of bad) {
    const [sc, role, act, why] = b.split(" | ");
    const g = `${sc} | ${act} | ${why.replace(/\w*\d+\w*/g, "#")}`;
    groups.set(g, { roles: [...(groups.get(g)?.roles ?? []), role], why });
  }
  for (const [g, v] of groups) print(`FAIL ${g.split(" | ").slice(0, 2).join(" | ")} [${v.roles.join(", ")}] ${v.why}`);
  process.exit(1);
}
print(`smoke-mcp-matrix: ok (${total} cases: ${ENTRIES.length} actions x ${Object.keys(ROLES).length} roles, ${counts.size} situations)`);
process.exit(0);
