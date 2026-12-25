// DB-backed smoke for the AI Connector's coverage reads (owner 2026-12-16):
// Internal chat, Settings, the person's own pages, colleague photos, and the
// before-reads they give the write catalog. Through the REAL MCP handler
// (tools/call connect_get / get_file / propose_change) as real people, so each
// page gate (module, admin, membership, company) is checked as it runs:
//   - a module unticked refuses its reads; the person's own pages stay open;
//   - admin-only pages refuse an agent;
//   - a channel's messages only to its members, a DM only to its two people;
//   - another company's channel, form, colleague or photo is never readable;
//   - customer chat words and phones stay out of staff chat cards;
//   - chat files follow the connector's chat-words scope;
//   - a settings proposal shows its before and writes nothing.
// ZZTEST / synthetic data only. Refuses any DATABASE_URL not on this machine.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-mcp-gap-reads.mjs

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();
globalThis.AsyncLocalStorage ??= (await import("node:async_hooks")).AsyncLocalStorage;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const url = process.env.DATABASE_URL ?? "";
if (!/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) {
  throw new Error("smoke-mcp-gap-reads only runs against a local throwaway Postgres (DATABASE_URL on localhost / 127.0.0.1).");
}
globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };

const { scriptDb } = await import("./_env.ts");
const { db, sql } = scriptDb();
const { migrate } = await import("drizzle-orm/postgres-js/migrator");
await migrate(db, { migrationsFolder: resolve(root, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });

const { getDb } = await import("../src/db/client.ts");
const appDb = getDb();
await (await import("../src/db/ensure-access.ts")).ensureAccessTables(appDb);
await (await import("../src/db/ensure-mcp.ts")).ensureMcpTables(appDb);
await (await import("../src/db/ensure-internal.ts")).ensureInternalTables(appDb);
await (await import("../src/db/ensure-member-photo.ts")).ensureMemberPhotoTable(appDb);
const store = await import("../src/lib/mcp/store.ts");
const server = await import("../src/lib/mcp/server.ts");
const actions = await import("../src/lib/mcp/actions.ts");

// ── Seed: two companies; an admin and two agents in one, a colleague in the other ──
const tag = `zzgap${Date.now().toString(36)}`;
const id = (s) => `${tag}_${s}`;
const email = (s) => `${tag}-${s}@example.com`;
await sql.unsafe(`insert into connect.company (id, name, slug) values ('${id("co")}', 'ZZTEST Co ${tag}', '${id("co")}'), ('${id("co2")}', 'ZZTEST Other ${tag}', '${id("co2")}')`);
await sql.unsafe(`insert into connect.department (id, company_id, name) values ('${id("d1")}', '${id("co")}', 'Delivery'), ('${id("d2")}', '${id("co")}', 'Service')`);
await sql.unsafe(`insert into connect.member (id, company_id, name, email, role, department_id) values
  ('${id("adm")}', '${id("co")}', 'ZZTEST Admin', '${email("adm")}', 'ADMIN', null),
  ('${id("a")}', '${id("co")}', 'ZZTEST Agent A', '${email("a")}', 'AGENT', '${id("d1")}'),
  ('${id("b")}', '${id("co")}', 'ZZTEST Agent B', '${email("b")}', 'AGENT', '${id("d2")}'),
  ('${id("x")}', '${id("co2")}', 'ZZTEST Other Person', '${email("x")}', 'ADMIN', null)`);
// Roles start with Service, Internal and Contacts only; the people below are granted the rest so each page gate is tested on its own.
await sql.unsafe(`insert into connect.module_access (company_id, email, module, allowed) values ${["adm", "a", "b"].flatMap((w) => ["dashboard", "automations", "campaigns", "broadcast", "drip", "payments", "logs", "settings"].map((m) => `('${id("co")}', '${email(w)}', '${m}', true)`)).join(", ")}`);
await sql.unsafe(`insert into connect.channel (id, company_id, display_name, phone) values ('${id("wa")}', '${id("co")}', 'ZZTEST Main', '+60100${Date.now() % 1000000}')`);
await sql.unsafe(`insert into connect.contact (id, company_id, name, phone) values ('${id("c1")}', '${id("co")}', null, '60123456789'), ('${id("c2")}', '${id("co")}', 'ZZTEST Lim', '60122222222')`);
await sql.unsafe(`insert into connect.conversation (id, channel_id, contact_id, assigned_department_id, last_message_at) values
  ('${id("v1")}', '${id("wa")}', '${id("c1")}', '${id("d1")}', now()), ('${id("v2")}', '${id("wa")}', '${id("c2")}', '${id("d2")}', now())`);
await sql.unsafe(`insert into connect.message (id, conversation_id, direction, body, type, media_url) values
  ('${id("m1")}', '${id("v1")}', 'IN', 'ZZTEST SECRET CUSTOMER WORDS', 'TEXT', null),
  ('${id("f1")}', '${id("v1")}', 'IN', '', 'IMAGE', 'whatsapp-media:zz1'),
  ('${id("f2")}', '${id("v2")}', 'IN', '', 'IMAGE', 'whatsapp-media:zz2')`);
// Internal: a channel A and the admin are in, one only B is in, a DM admin–A, and another company's channel.
await sql.unsafe(`insert into connect.internal_channel (id, company_id, kind, name, topic, access, settled) values
  ('${id("ch1")}', '${id("co")}', 'channel', 'zz-delivery', 'ZZTEST topic', 'open', 2),
  ('${id("ch2")}', '${id("co")}', 'channel', 'zz-service', null, 'approval', 2),
  ('${id("dm")}', '${id("co")}', 'dm', 'dm', null, null, 2),
  ('${id("chx")}', '${id("co2")}', 'channel', 'zz-other', null, 'open', 2)`);
await sql.unsafe(`insert into connect.internal_channel_member (channel_id, member_id, state, role) values
  ('${id("ch1")}', '${id("a")}', 'member', 'member'), ('${id("ch1")}', '${id("adm")}', 'member', 'admin'),
  ('${id("ch2")}', '${id("b")}', 'member', 'admin'),
  ('${id("dm")}', '${id("adm")}', 'member', 'member'), ('${id("dm")}', '${id("a")}', 'member', 'member'),
  ('${id("chx")}', '${id("x")}', 'member', 'admin')`);
await sql.unsafe(`insert into connect.internal_message (id, channel_id, author_member_id, body, conversation_id) values
  ('${id("im1")}', '${id("ch1")}', '${id("adm")}', 'ZZTEST please call this customer', '${id("v1")}'),
  ('${id("im2")}', '${id("ch2")}', '${id("b")}', 'ZZTEST service only', null),
  ('${id("im3")}', '${id("dm")}', '${id("a")}', 'ZZTEST private hello', null),
  ('${id("im4")}', '${id("chx")}', '${id("x")}', 'ZZTEST other company', null)`);
await sql.unsafe(`insert into connect.form (id, company_id, name, status, fields) values
  ('${id("fm1")}', '${id("co")}', 'ZZTEST Form', 'draft', '[]'::jsonb), ('${id("fmx")}', '${id("co2")}', 'ZZTEST Other Form', 'draft', '[]'::jsonb)`);
// A tiny JPEG for the admin and the other company's person.
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]).toString("base64");
await sql.unsafe(`insert into connect.member_photo (email, data) values ('${email("adm")}', '${jpeg}'), ('${email("x")}', '${jpeg}') on conflict (email) do update set data = excluded.data`);

// Tokens: approved for the connector, one per person.
const CLIENT = `mcpc_${tag}`;
await sql.unsafe(`insert into connect.mcp_oauth_clients (client_id, client_name, redirect_uris) values ('${CLIENT}', 'ZZTEST client', '["https://claude.ai/api/mcp/auth_callback"]'::jsonb)`);
await sql.unsafe(`insert into connect.mcp_access (email) values ('${email("adm")}'), ('${email("a")}'), ('${email("b")}') on conflict do nothing`);
const tokenFor = async (k) => (await store.issueTokens(appDb, { id: id(k), email: email(k) }, CLIENT)).accessToken;
const T = { adm: await tokenFor("adm"), a: await tokenFor("a"), b: await tokenFor("b") };

const ORIGIN = "https://chat.smoke.test";
const rpc = async (token, body) => {
  const res = await server.handleMcpPost(appDb, new Request(ORIGIN + "/api/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }), ORIGIN);
  return res.json();
};
const call = async (token, name, args = {}) => {
  await sql.unsafe("update connect.mcp_calls set created_at = created_at - interval '2 minutes'");
  server.clearAnswerCache();
  const body = await rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  if (!body.result) throw new Error(`${name} ${JSON.stringify(args)} → ${JSON.stringify(body).slice(0, 300)}`);
  return body.result;
};
const J = (t) => JSON.parse(t.content[0].text.replace(/^[^[{].*\n/, ""));
const get = (who, path, query) => call(T[who], "connect_get", { path, ...(query ? { query } : {}) });
const ok = async (who, path, query) => {
  const t = await get(who, path, query);
  assert(!t.isError, `${who} reads ${path} (${t.content[0].text.slice(0, 200)})`);
  return J(t);
};
const refused = async (who, path, re, what) => {
  const t = await get(who, path);
  assert(t.isError && re.test(t.content[0].text), `${what}: ${who} ${path} (${t.content[0].text.slice(0, 200)})`);
};

try {
  // ── Internal chat ──
  let v = await ok("a", "/internal/channels");
  assert(v.channels.some((c) => c.id === id("ch1")) && !v.channels.some((c) => c.id === id("ch2") || c.id === id("chx")), "A's channels: the ones A is in, never another company's");
  assert(v.directMessages.some((d) => d.id === id("dm") && d.with === "ZZTEST Admin"), "A's DMs list the DM with its other person");
  assert(v.discussedChats.every((d) => !JSON.stringify(d).includes("60123456789")), "a discussed chat never shows the customer's phone");
  v = await ok("a", `/internal/channels/${id("ch1")}/messages`);
  const card = v.messages.find((m) => m.id === id("im1"))?.conversation;
  assert(card && card.conversationId === id("v1") && card.customer === "60•••••6789", `a shared chat card: masked phone, no name (${JSON.stringify(card)})`);
  assert(!JSON.stringify(v).includes("ZZTEST SECRET CUSTOMER WORDS"), "a shared chat card never carries the customer's words");
  await refused("b", `/internal/channels/${id("ch1")}/messages`, /not in this channel/, "a channel's messages only to its members");
  await refused("b", `/internal/channels/${id("dm")}/messages`, /No such channel/, "a DM only to its two people");
  await refused("b", `/internal/channels/${id("dm")}`, /No such channel/, "a DM's info only to its two people");
  await refused("a", `/internal/channels/${id("chx")}`, /No such channel/, "another company's channel is not found");
  await refused("a", `/internal/channels/${id("chx")}/messages`, /No such channel/, "another company's messages are not found");
  v = await ok("b", `/internal/channels/${id("ch1")}`);
  assert(v.mine.member === false && v.members == null && v.memberCount === 2, `outside a channel: what Browse shows, no member list (${JSON.stringify(v)})`);
  v = await ok("adm", `/internal/channels/${id("ch2")}`);
  assert(v.mine.member === false && v.members == null && v.pendingRequests == null && v.memberCount === 1, `a company admin outside a channel: the member count only, as JoinGate (${JSON.stringify(v)})`);
  v = await ok("a", "/internal/search", { q: "ZZTEST" });
  assert(v.results.some((m) => m.id === id("im3")) && !v.results.some((m) => [id("im2"), id("im4")].includes(m.id)), "search: only channels and DMs the person is in");
  v = await ok("a", "/internal/browse");
  assert(v.channels.some((c) => c.id === id("ch2") && c.access === "approval" && c.mine == null) && !v.channels.some((c) => c.id === id("chx")), "browse: this company's channels only");

  // ── Modules and admin-only pages ──
  await sql.unsafe(`insert into connect.module_access (company_id, email, module, allowed) values ('${id("co")}', '${email("b")}', 'settings', false), ('${id("co")}', '${email("b")}', 'internal', false) on conflict (company_id, email, module) do update set allowed = excluded.allowed`);
  await refused("b", "/settings/library", /Not available to your role/, "Settings unticked → settings reads refused");
  await refused("b", "/internal/channels", /Not available to your role/, "Internal unticked → internal reads refused");
  v = await ok("b", "/settings/profile");
  assert(v.name === "ZZTEST Agent B" && v.department === "Service" && v.photo == null, "My profile stays readable without the Settings module");
  v = await ok("b", "/settings/notifications");
  assert(Array.isArray(v.kinds) && typeof v.prefs.newMessage.browser === "boolean", "Notifications: the person's own preferences");
  v = await ok("b", "/ai-actions");
  assert(/connector never approves/.test(v.note) && (v.actions ?? []).length === 0, "AI actions: the person's own list");
  for (const p of ["/settings/numbers", "/settings/access", "/settings/roles", "/settings/team"]) await refused("a", p, /Owners, admins and Super Admins only/, "admin-only page");
  v = await ok("adm", "/settings/team");
  assert(v.people.some((p) => p.id === id("a")) && !v.people.some((p) => p.id === id("x")), "Team: this company's people only, never another company's");
  v = await ok("adm", "/settings/access");
  assert(v.people.some((p) => p.email === email("b") && !p.modules.includes("settings") && p.custom) && v.canEdit === false, "Access: unticked modules shown; only a Super Admin edits");
  v = await ok("adm", "/settings/numbers");
  assert(v.numbers.length === 1 && v.numbers[0].id === id("wa"), "Numbers: this company's only");
  v = await ok("a", "/settings");
  assert(v.company === `ZZTEST Co ${tag}` && v.counts.members === 3, "General: this company and its counts");
  v = await ok("a", "/settings/billing");
  assert(typeof v.seats === "number" && v.seats === 3 && !JSON.stringify(v).includes("ZZTEST Other"), "Billing: this company only");
  v = await ok("a", "/settings/templates");
  assert(v.configured === true && Array.isArray(v.templates ?? []), "Templates list readable (demo set before Meta is connected)");

  // ── Forms, colleagues, photos ──
  v = await ok("a", `/settings/forms/${id("fm1")}`);
  assert(v.name === "ZZTEST Form" && v.published === false, "a form of this company");
  await refused("a", `/settings/forms/${id("fmx")}`, /No such form/, "another company's form");
  await refused("a", `/settings/forms/${id("fmx")}/answers`, /No such form/, "another company's form answers");
  v = await ok("a", `/people/${id("adm")}`);
  assert(v.photo?.fileId === `member:${id("adm")}:photo`, "a colleague's photo is listed as a fileId");
  assert(v.name === "ZZTEST Admin" && !("role" in v) && !("title" in v) && !("active" in v), `a member sees a colleague's name, department and photo only (${JSON.stringify(v)})`);
  v = await ok("adm", `/people/${id("a")}`);
  assert(v.role === "AGENT" && v.department === "Delivery" && v.active === true, `an admin sees role, title and active, as on the Team page (${JSON.stringify(v)})`);
  await refused("a", `/people/${id("x")}`, /No such colleague/, "another company's person");
  let t = await call(T.a, "get_file", { id: `member:${id("adm")}:photo` });
  assert(!t.isError && t.content.some((c) => c.type === "image" && c.mimeType === "image/jpeg"), `get_file: a colleague's photo comes back as an image (${t.content[0].text?.slice(0, 200)})`);
  t = await call(T.a, "get_file", { id: `member:${id("x")}:photo` });
  assert(t.isError && /No such colleague/.test(t.content[0].text), "get_file: another company's person's photo is refused");
  t = await call(T.a, "get_file", { id: `member:${id("b")}:photo` });
  assert(t.isError && /not on this record/.test(t.content[0].text), "get_file: no photo on file → not listed");

  // ── Files: the chat-words scope ──
  v = await ok("a", "/settings/files");
  assert(v.files.some((f) => f.fileId === `conversation:${id("v1")}:msg/${id("f1")}`) && !v.files.some((f) => f.fileId.includes(id("f2"))), "Files: A sees their department's chat files, not another department's");
  assert(!JSON.stringify(v).includes("60123456789"), "Files: a customer with no name is shown by a masked phone");

  // ── Before-reads for the write catalog; propose writes nothing ──
  await actions.setSwitch(appDb, "actions", true, id("adm"));
  await actions.setSwitch(appDb, "mcp.write.settings", true, id("adm"));
  await actions.setSwitch(appDb, "mcp.write.internal", true, id("adm"));
  const aaBefore = (await sql.unsafe(`select count(*)::int as n from connect.auto_assign where company_id = '${id("co")}'`).catch(() => [{ n: 0 }]))[0].n;
  t = await call(T.adm, "propose_change", { action_id: "save_auto_assign", changes: { enabled: true } });
  assert(!t.isError && /enabled/.test(t.content[0].text) && !/has no read for this record/.test(t.content[0].text), `save_auto_assign shows its before (${t.content[0].text.slice(0, 300)})`);
  const aaAfter = (await sql.unsafe(`select count(*)::int as n from connect.auto_assign where company_id = '${id("co")}'`))[0].n;
  assert(aaAfter === aaBefore, "a proposal writes nothing");
  // A setting or list that cannot be read is said to be unread, never shown as off, default or empty.
  const broken = async (table, column, fn) => {
    const quiet = console.error;
    await sql.unsafe(`alter table connect.${table} rename column ${column} to zz_hidden`);
    console.error = () => {};
    try {
      await fn();
    } finally {
      console.error = quiet;
      await sql.unsafe(`alter table connect.${table} rename column zz_hidden to ${column}`);
    }
  };
  const unread = /could not read that just now/i;
  await broken("auto_assign", "enabled", async () => {
    await refused("adm", "/settings/auto-assign", unread, "auto-assign that cannot be read is not 'off'");
    const p = await call(T.adm, "propose_change", { action_id: "save_auto_assign", changes: { enabled: true } });
    assert(p.isError && !/confirmationId/.test(p.content[0].text), `no card with a made-up before (${p.content[0].text.slice(0, 200)})`);
  });
  await broken("auto_reply", "welcome_text", () => refused("adm", "/settings/auto-replies", unread, "auto replies that cannot be read are not the defaults"));
  await broken("mcp_ai_approvals", "preview", () => refused("a", "/ai-actions", unread, "approvals that cannot be read are not 'none'"));
  await broken("driver_event", "created_at", () => refused("adm", "/settings/integrations", unread, "an event list that cannot be read is not 'never'"));
  await ok("adm", "/settings/auto-assign");
  // The same on screen.
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AiActionsList } = await import("../src/app/(app)/ai-actions/AiActionsList.tsx");
  const { DICTS } = await import("../src/lib/i18n/dict.ts");
  const { AiDrafts } = await import("../src/components/inbox/AiDrafts.tsx");
  const list = (items) => renderToStaticMarkup(createElement(AiActionsList, { items, words: DICTS.en.aiPage }));
  assert(/could not be read/.test(list(null)) && !/Nothing is waiting/.test(list(null)) && /Nothing is waiting/.test(list([])), "the Approve page tells unread from empty");
  const chat = (drafts) => renderToStaticMarkup(createElement(AiDrafts, { drafts, canDecide: true }));
  assert(/Could not check/.test(chat(null)) && chat([]) === "", "so does a chat with AI replies");
  const { readFileSync } = await import("node:fs");
  for (const f of ["ai-actions/page.tsx", "settings/(center)/ai-connector/page.tsx", "settings/(center)/auto-assign/page.tsx", "settings/(center)/auto-replies/page.tsx", "settings/(center)/developers/page.tsx", "settings/(center)/team/page.tsx", "settings/(center)/integrations/page.tsx", "settings/(center)/SettingsMenu.tsx"]) {
    const left = readFileSync(resolve(root, "src/app/(app)", f), "utf8").split("\n").filter((l) => /\.catch\(\(\) => (\[\]|0|undefined)\)/.test(l) && !/companyPresence/.test(l));
    assert(!left.length, `${f}: a failed read is not turned into empty, zero or off (${left.join(" | ").trim()})`);
  }
  t = await call(T.a, "propose_change", { action_id: "set_channel_muted", target: id("ch1"), changes: { id: id("ch1"), muted: true } });
  assert(!t.isError && /muted/.test(t.content[0].text), `set_channel_muted shows the channel before (${t.content[0].text.slice(0, 300)})`);
  t = await call(T.a, "propose_change", { action_id: "update_channel", target: id("chx"), changes: { id: id("chx"), name: "zz-taken" } });
  assert(t.isError && /No such channel/.test(t.content[0].text), `another company's channel: refused at propose (${t.content[0].text.slice(0, 200)})`);
  t = await call(T.a, "propose_change", { action_id: "duplicate_form", target: id("fmx"), changes: { formId: id("fmx") } });
  assert(t.isError && /No such form/.test(t.content[0].text), `another company's form: refused at propose (${t.content[0].text.slice(0, 200)})`);
  const muted = (await sql.unsafe(`select muted from connect.internal_channel_member where channel_id = '${id("ch1")}' and member_id = '${id("a")}'`))[0].muted;
  assert(muted === false, "still nothing written");
  // Confirm runs the app's own action once, as the person; the before it showed is re-read first.
  const { workAsyncStorage } = await import("next/dist/server/app-render/work-async-storage.external.js");
  const inRequest = (fn) => workAsyncStorage.run({ route: "/api/mcp", incrementalCache: {}, isStaticGeneration: false, forceStatic: false, pendingRevalidates: {}, pendingRevalidateWrites: [] }, fn);
  const prop = J(await call(T.a, "propose_change", { action_id: "set_channel_muted", target: id("ch1"), changes: { id: id("ch1"), muted: true } }));
  t = await inRequest(() => call(T.a, "confirm_action", { confirmationId: prop.confirmationId }));
  const mutedNow = (await sql.unsafe(`select muted from connect.internal_channel_member where channel_id = '${id("ch1")}' and member_id = '${id("a")}'`))[0].muted;
  assert(!t.isError && mutedNow === true, `confirm: the channel is muted for A through Connect's own action (${t.content[0].text.slice(0, 300)})`);
  const audit = await sql.unsafe(`select actor_member_id, via, before, detail from connect.audit_trail where table_name = 'mcp_action' and record_id = '${prop.confirmationId}'`);
  assert(audit[0] && audit[0].actor_member_id === id("a") && audit[0].via === "ai_connector" && audit[0].before?.mine?.muted === false, `audit: who, via ai_connector, the channel before (${JSON.stringify(audit[0] ?? null).slice(0, 300)})`);
  t = await inRequest(() => call(T.a, "confirm_action", { confirmationId: prop.confirmationId }));
  assert(!t.isError && /Already confirmed, so nothing was run again/.test(t.content[0].text), `a repeated yes gets the first result (${t.content[0].text.slice(0, 200)})`);
  assert((await sql.unsafe(`select count(*)::int as n from connect.audit_trail where table_name = 'mcp_action' and record_id = '${prop.confirmationId}'`))[0].n === audit.length, "a confirmation runs once");
} finally {
  await sql.unsafe(`delete from connect.mcp_pending_actions where member_id in ('${id("adm")}', '${id("a")}', '${id("b")}')`).catch(() => {});
  for (const k of ["actions", "mcp.write.settings", "mcp.write.internal"]) await actions.setSwitch(appDb, k, false, id("adm")).catch(() => {});
}

console.log(`smoke-mcp-gap-reads: ok (${n} assertions)`);
await sql.end({ timeout: 1 }).catch(() => {});
process.exit(0);
