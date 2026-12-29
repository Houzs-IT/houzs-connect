// The screens the store review account looks at (src/lib/review-screens.ts), one
// by one: each is rendered through its real page and layout guard as the review
// account, with a second company's rows planted in the same database, and must
// show the demo company's invented rows and none of the other's, and nothing is
// fetched (its actions: smoke-review-writes.mjs). Throwaway localhost Postgres, ZZ rows only.

import { spawnSync } from "node:child_process";
import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness({ env: { IT_HUB_URL: "https://hub.invalid", IT_HUB_API_KEY: "zztest" } });
const { check, done } = counter();
const { app, client, T } = h;
h.require.extensions[".css"] = () => {};

process.env.WHATSAPP_MODE = "LIVE";
process.env.WHATSAPP_TOKEN = "zztest-token";
process.env.WHATSAPP_WABA_ID = "zztest-waba";
process.env.WHATSAPP_PHONE_NUMBER_ID = "zztest-phone";
const calls = [];
globalThis.fetch = async (url) => {
  calls.push(String(url));
  return Response.json({ data: [] });
};

const EMAIL = h.mail("reviewer");
const CODE = `ZZS${T.slice(-8)}`.toUpperCase();
const on = () => {
  process.env.STORE_REVIEW_EMAIL = EMAIL;
  process.env.STORE_REVIEW_COMPANY_CODE = CODE;
};
on();

// ── the demo company, written by the set-up script itself (run twice) ──
const setup = () => spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/store-review-demo-data.ts", "--company", CODE, "--apply"],
  { cwd: h.root, env: { ...process.env }, encoding: "utf8" });
await client`delete from connect.company where id = 'storereview_company'`;
const first = setup();
check(first.status === 0 && /Written/.test(first.stdout), `the set-up writes every screen's rows ${first.stdout}${first.stderr.slice(-600)}`);
const second = setup();
check(second.status === 0 && /Read back/.test(second.stdout), `and again, unchanged ${second.stdout}${second.stderr.slice(-600)}`);
const demo = "storereview_company";
const [{ id: reviewer }] = await client`select id from connect.member where email = ${EMAIL}`;

// ── the other company: a marked row behind every screen ──
const MARK = "ZZOTHERCO";
const other = h.id("other");
await client`insert into connect.company (id, name, slug, code) values (${other}, ${`${MARK} company`}, ${other}, ${`ZZO${T.slice(-6)}`})`;
const boss = h.id("boss");
const dept = h.id("dept");
await client`insert into connect.department (id, company_id, name) values (${dept}, ${other}, ${`${MARK} dept`})`;
await client`insert into connect.member (id, company_id, name, email, role, department_id) values (${boss}, ${other}, ${`${MARK} person`}, ${h.mail("boss")}, 'SUPER_ADMIN', ${dept})`;
const ch = h.id("ch");
await client`insert into connect.channel (id, company_id, display_name, phone, phone_number_id) values (${ch}, ${other}, ${`${MARK} number`}, '000999', ${h.id("pn")})`;
const ct = h.id("ct");
await client`insert into connect.contact (id, company_id, name, phone, marketing_opt_in) values (${ct}, ${other}, ${`${MARK} customer`}, '000998', true)`;
await client`insert into connect.tag (id, company_id, name) values (${h.id("tag")}, ${other}, ${`${MARK} tag`})`;
await client`insert into connect.contact_tag (contact_id, tag_id) values (${ct}, ${h.id("tag")})`;
await client`insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id, last_message_at) values (${h.id("cv")}, ${ch}, ${ct}, ${boss}, now())`;
await client`insert into connect.message (id, conversation_id, direction, body, status) values (${h.id("msg")}, ${h.id("cv")}, 'OUT', ${`${MARK} message`}, 'FAILED')`;
await client`insert into connect.payment (id, contact_id, amount, status, reference_no) values (${h.id("pay")}, ${ct}, 987654, 'PENDING', ${`${MARK}-ref`})`;
await client`insert into connect.automation (id, company_id, channel_id, name, trigger_type) values (${h.id("auto")}, ${other}, ${ch}, ${`${MARK} flow`}, 'NEW_INCOMING_MESSAGE')`;
await client`insert into connect.campaign (id, company_id, channel_id, name, status) values (${h.id("camp")}, ${other}, ${ch}, ${`${MARK} campaign`}, 'sent')`;
await client`insert into connect.drip_campaign (id, company_id, channel_id, name) values (${h.id("drip")}, ${other}, ${ch}, ${`${MARK} drip`})`;
await client`insert into connect.form (id, company_id, name) values (${h.id("form")}, ${other}, ${`${MARK} form`})`;
await client`insert into connect.quick_reply (id, company_id, shortcut, body) values (${h.id("qr")}, ${other}, ${`${MARK}-qr`}, ${`${MARK} reply`})`;
await client`insert into connect.contact_field (id, company_id, key, name) values (${h.id("cf")}, ${other}, 'zz', ${`${MARK} field`})`;
await client`insert into connect.auto_reply (id, company_id, welcome_text) values (${h.id("ar")}, ${other}, ${`${MARK} welcome`})`;
await client`insert into connect.api_key (id, company_id, name, prefix, hash) values (${h.id("key")}, ${other}, ${`${MARK} key`}, 'zz', ${h.id("hash")})`;
await client`insert into connect.staff_report (id, company_id, reporter_member_id, reporter_email, reported_company_id, kind, target, excerpt, reason)
  values (${h.id("rep")}, ${other}, ${boss}, ${h.mail("boss")}, ${other}, 'person', 'x', ${`${MARK} report`}, 'other')`;
await client`insert into connect.access_request (id, company_id, name, email, status) values (${h.id("req")}, ${other}, ${`${MARK} asker`}, ${h.mail("asker")}, 'pending_manager')`;
await client`insert into connect.webhook_event (id, source, event_type, payload, processed) values (${h.id("hook")}, 'whatsapp', 'handled:1|sig:valid', ${JSON.stringify({ name: `${MARK} delivery` })}::jsonb, true)`;

// ── render: a page's element tree as text, server components run, client ones read by their props ──
const text = async (node, out, seen = new Set()) => {
  if (node == null || typeof node === "boolean" || typeof node === "function") return;
  if (typeof node !== "object") return void out.push(String(node));
  if (typeof node.then === "function") return text(await node, out, seen);
  if (seen.has(node)) return;
  seen.add(node);
  if (node.$$typeof) {
    if (typeof node.type === "function") {
      let made;
      try {
        made = await node.type(node.props);
      } catch (e) {
        if (e.message === "redirect" || e.message === "notFound") throw e;
        return text({ ...node.props }, out, seen); // a client component (hooks): what it was handed
      }
      return text(made, out, seen);
    }
    return text({ ...node.props }, out, seen);
  }
  if (node instanceof Map || node instanceof Set) return text([...node.values()], out, seen);
  for (const v of Object.values(node)) await text(v, out, seen);
};
const show = async (file, props = {}) => {
  const out = [];
  const [path, named = "default"] = file.split("#");
  await text(await app(path)[named]({ params: Promise.resolve({}), searchParams: Promise.resolve({}), ...props }), out);
  return out.join("\n");
};
const turnedAway = async (file, props) => {
  try {
    await show(file, props);
    return false;
  } catch (e) {
    return e.message === "redirect" || e.message === "notFound";
  }
};

const S = "src/app/(app)/settings/(center)";
const A = "src/app/(app)";
const q = (searchParams) => ({ searchParams: Promise.resolve(searchParams) });
const id = (value) => ({ params: Promise.resolve({ id: value }) });
const mine = (s) => `storereview_${s}_${demo}`;

// name, page, its layout guard (null: the page guards itself), props, a demo row it must show ("" = none to show)
const SCREENS = [
  ["dashboard", `${A}/dashboard/page.tsx`, `${A}/dashboard/layout.tsx`, {}, "Store"],
  ["dashboard support", `${A}/dashboard/page.tsx`, null, q({ tab: "support" }), ""],
  ["dashboard live", `${A}/dashboard/page.tsx`, null, q({ tab: "live" }), ""],
  ["contacts", `${A}/contacts/page.tsx`, `${A}/contacts/layout.tsx`, {}, "Demo Contact"],
  ["contact with a real salesperson", `${A}/contacts/page.tsx`, null, q({ id: mine("contact_0") }), "Seller field (demo)"],
  ["contact with an invented one", `${A}/contacts/page.tsx`, null, q({ id: mine("contact_3") }), "demo COLLEAGUE one (demo)"],
  ["dashboard follow-up", `${A}/dashboard/overview.tsx#FollowUpCard`, null, { companyId: demo, w: { since: new Date(Date.now() - 30 * 864e5) }, s: app("src/lib/i18n/dict.ts").DICTS.en.dash }, "demo COLLEAGUE one (demo)"],
  ["automations", `${A}/automations/page.tsx`, `${A}/automations/layout.tsx`, {}, "Welcome flow (demo)"],
  ["automation builder", `${A}/automations/[id]/page.tsx`, null, id(mine("automation")), "Welcome flow (demo)"],
  ["campaigns", `${A}/campaigns/page.tsx`, `${A}/campaigns/layout.tsx`, {}, "Showroom weekend (demo)"],
  ["campaign report", `${A}/campaigns/[id]/page.tsx`, null, id(mine("campaign")), "Showroom weekend (demo)"],
  ["new campaign", `${A}/campaigns/new/page.tsx`, null, {}, "showroom_promo"],
  ["broadcast", `${A}/broadcast/page.tsx`, `${A}/broadcast/layout.tsx`, {}, "Demo Contact"],
  ["drip", `${A}/drip-campaigns/page.tsx`, `${A}/drip-campaigns/layout.tsx`, {}, "After delivery (demo)"],
  ["payments", `${A}/payments/page.tsx`, `${A}/payments/layout.tsx`, {}, "Demo Customer"],
  ["logs", `${A}/logs/page.tsx`, `${A}/logs/layout.tsx`, {}, "Demo Customer"],
  ["activity log", `${A}/logs/activity/page.tsx`, null, {}, "/inbox/storereview_chat_0"],
  ["change log", `${A}/logs/changes/page.tsx`, null, {}, ""],
  ["templates", "src/app/(app)/settings/templates/(list)/page.tsx", "src/app/(app)/settings/templates/layout.tsx", {}, "showroom_promo"],
  ["one template", "src/app/(app)/settings/templates/(list)/page.tsx", null, q({ t: "demo_showroom_promo_en" }), "showroom_promo"],
  ["templates menu", "src/app/(app)/settings/templates/(list)/layout.tsx", null, {}, ""],
  ["new template", "src/app/(app)/settings/templates/new/page.tsx", null, {}, ""],
  ["forms", "src/app/(app)/settings/forms/page.tsx", "src/app/(app)/settings/forms/layout.tsx", {}, "Delivery feedback (demo)"],
  ["general", `${S}/page.tsx`, `${S}/layout.tsx`, {}, "Demo channel (demo)"],
  ["numbers", `${S}/numbers/page.tsx`, `${S}/numbers/layout.tsx`, {}, "These numbers are invented"],
  ["billing", `${S}/billing/page.tsx`, `${S}/billing/layout.tsx`, {}, "/settings/billing/export"],
  ["team", `${S}/team/page.tsx`, `${S}/team/layout.tsx`, {}, "Demo Colleague One (demo)"],
  ["departments", `${S}/departments/page.tsx`, `${S}/departments/layout.tsx`, {}, "Delivery (demo)"],
  ["auto replies", `${S}/auto-replies/page.tsx`, `${S}/auto-replies/layout.tsx`, {}, "Thank you for your message (demo)."],
  ["auto assign", `${S}/auto-assign/page.tsx`, `${S}/auto-assign/layout.tsx`, {}, "Sales (demo)"],
  ["library", `${S}/library/page.tsx`, `${S}/library/layout.tsx`, {}, "thanks-demo"],
  ["roles", `${S}/roles/page.tsx`, `${S}/roles/layout.tsx`, {}, ""],
  ["access", `${S}/access/page.tsx`, null, {}, "Demo Colleague One (demo)"],
  ["files", `${S}/files/page.tsx`, `${S}/files/layout.tsx`, {}, "Sofa photo (demo).jpg"],
  ["integrations", `${S}/integrations/page.tsx`, `${S}/integrations/layout.tsx`, {}, "Not connected, and nothing is sent"],
  ["developers", `${S}/developers/page.tsx`, `${S}/developers/layout.tsx`, {}, "Example key (demo)"],
  ["reports", `${S}/reports/page.tsx`, null, {}, "An invented report (demo)."],
  ["requests", `${S}/requests/page.tsx`, null, {}, "Demo Colleague Four (demo)"],
  ["AI Connector", `${S}/ai-connector/page.tsx`, null, {}, "Demo assistant (demo)"],
  ["AI drafts", `${A}/ai-actions/page.tsx`, null, {}, "Send the campaign Showroom weekend (demo)"],
  ["webhook log", `${A}/logs/webhooks/page.tsx`, null, {}, "Turned away"],
  ["webhook log, one source", `${A}/logs/webhooks/page.tsx`, null, q({ source: "driver" }), "Driver app"],
  ["IT Support", `${A}/it-support/page.tsx`, null, {}, ""],
  ["inbox list", `${A}/inbox/layout.tsx`, null, {}, "Demo Customer One (demo)"],
  ["chat", `${A}/inbox/[id]/page.tsx`, null, id(mine("chat_0")), "kept note"],
  ["AI reply waiting in the chat", `${A}/inbox/[id]/page.tsx`, null, id(mine("chat_0")), "Our driver will call you before he arrives (demo)."],
  ["second chat", `${A}/inbox/[id]/page.tsx`, null, id(mine("chat_2")), "Demo Customer Three (demo)"],
  ["team chat", `${A}/internal/page.tsx`, `${A}/internal/layout.tsx`, {}, "general"],
  ["team chat channel", `${A}/internal/[id]/page.tsx`, null, { params: Promise.resolve({ id: mine("room_1") }), searchParams: Promise.resolve({ info: "1" }) }, "delivery"],
  ["profile", `${S}/profile/page.tsx`, null, {}, "Store Reviewer"],
  ["settings menu", `${S}/SettingsMenu.tsx#SettingsMenu`, null, {}, "/settings/ai-connector"],
  ["app shell", `${A}/layout.tsx`, null, {}, "dashboard"],
];

await h.as("boss");
// The planted rows are real: their own company's Super Admin is shown them (not through the review guard).
check((await show(`${A}/automations/page.tsx`)).includes(MARK), "the render sees a company's rows when they are its own");
await client`update connect.contact set attributes = '{"sales_person":"ZZSELLER"}'::jsonb where id = ${ct}`;
check((await show(`${A}/contacts/page.tsx`, q({}))).split("ZZSELLER").length === 3, "staff see their own company's salespeople, on the row and in the filter");

const signIn = async () => {
  h.jar.clear();
  const auth = app("src/lib/erp-auth.ts");
  h.jar.set(auth.SESSION_COOKIE, await auth.signSession(reviewer, "zztest-session-secret"));
};
await signIn();
check((await show(`${A}/inbox/[id]/page.tsx`, id(mine("chat_1")))).includes("The showroom closes at 8 pm today (demo)."), "a demo chat has an AI reply to report");
// Real people who got into the demo company some other way, one switched off since, and a
// Super Admin of another company who changed demo rows: none may be shown, on any screen or log.
const REAL = [`ZZREAL active ${T}`, `ZZREAL gone ${T}`, `ZZREAL boss ${T}`];
const realIds = [h.id("real_on"), h.id("real_off")];
for (const [i, rid] of realIds.entries()) {
  await client`insert into connect.member (id, company_id, name, email, phone, role, active, last_seen_at) values (${rid}, ${demo}, ${REAL[i]}, ${h.mail(`zzreal${i}`)}, ${`6019900${i}`}, 'ADMIN', ${i === 0}, now())`;
  await client`insert into connect.activity_log (id, company_id, actor_member_id, entity_type, entity_id, action, detail) values (${h.id(`ract${i}`)}, ${demo}, ${rid}, 'conversation', ${mine("chat_0")}, 'status', '{"status":"open"}')`;
}
await client`update connect.conversation set assigned_agent_id = ${realIds[1]} where id = ${mine("chat_1")}`;
await client`update connect.message set sent_by_member_id = ${realIds[1]} where id = ${mine("message_1_1")}`;
for (const [rid, name, email] of [[boss, REAL[2], h.mail("zzrealboss")], [realIds[1], REAL[1], h.mail("zzreal1")]]) {
  await client`insert into connect.audit_trail (company_id, actor_kind, actor_member_id, actor_name, actor_email, via, table_name, record_id, action, before, after)
    values (${demo}, 'member', ${rid}, ${name}, ${email}, 'web', 'member', ${realIds[1]}, 'update', ${JSON.stringify({ name: REAL[1], active: true })}::jsonb, ${JSON.stringify({ name: REAL[1], active: false })}::jsonb),
           (${demo}, 'member', ${rid}, ${name}, ${email}, 'web', 'tag', ${mine("tag_0")}, 'update', ${JSON.stringify({ color: "#000000" })}::jsonb, ${JSON.stringify({ color: "#111111" })}::jsonb)`;
}
await client`insert into connect.audit_trail (company_id, actor_kind, actor_member_id, actor_name, actor_email, via, table_name, record_id, action, after)
  values (${demo}, 'member', ${reviewer}, 'Store Reviewer', ${EMAIL}, 'web', 'quick_reply', ${mine("quick_reply")}, 'create', ${JSON.stringify({ body: "kept line" })}::jsonb)`;
// The same people, and another company's Super Admin, in every other place a person is printed from.
await app("src/db/ensure-conversation-member.ts").ensureConversationMemberTable(h.db);
await client`insert into connect.activity_log (id, company_id, actor_member_id, entity_type, entity_id, action, detail) values
  (${h.id("act_to")}, ${demo}, ${reviewer}, 'conversation', ${mine("chat_0")}, 'assigned', ${JSON.stringify({ to: REAL[0] })}::jsonb),
  (${h.id("act_merge")}, ${demo}, ${reviewer}, 'contact', ${mine("contact_0")}, 'merged', ${JSON.stringify({ into: "Demo Contact", from: REAL[1] })}::jsonb),
  (${h.id("act_boss")}, ${demo}, ${boss}, 'conversation', ${mine("chat_0")}, 'status', ${JSON.stringify({ status: "open" })}::jsonb)`;
await client`update connect.member set name = ${REAL[2]}, email = ${h.mail("zzrealboss")} where id = ${boss}`;
await client`update connect.auto_reply set updated_by = ${h.mail("zzreal0")} where company_id = ${demo}`;
await client`update connect.auto_assign set updated_by = ${h.mail("zzreal0")} where company_id = ${demo}`;
await client`update connect.api_key set created_by_member_id = ${realIds[0]} where id = ${mine("api_key")}`;
await client`update connect.campaign set requires_approval = true, approved_by_member_id = ${realIds[0]} where id = ${mine("campaign")}`;
await client`update connect.conversation set assigned_agent_id = ${realIds[0]} where id = ${mine("chat_2")}`;
await client`update connect.message set sent_by_member_id = ${realIds[0]} where id = ${mine("message_0_1")}`;
await client`insert into connect.note (id, conversation_id, member_id, body) values (${h.id("note_real")}, ${mine("chat_0")}, ${realIds[0]}, 'kept note')`;
await client`insert into connect.conversation_member (id, conversation_id, member_id, added_by_member_id) values (${h.id("watch")}, ${mine("chat_0")}, ${realIds[0]}, ${realIds[0]})`;
await client`insert into connect.staff_report (id, company_id, reporter_member_id, reporter_email, reported_member_id, reported_company_id, kind, target, excerpt, reason)
  values (${h.id("rep_real")}, ${demo}, ${realIds[0]}, ${h.mail("zzreal0")}, ${realIds[1]}, ${demo}, 'person', ${h.id("target")}, 'kept report', 'other')`;
await client`update connect.member set manager_id = ${realIds[0]} where id = ${reviewer}`;
await client`insert into connect.conversation_member (id, conversation_id, member_id, added_by_member_id) values (${h.id("watch2")}, ${mine("chat_2")}, ${reviewer}, ${realIds[0]})`;
for (const [i, author] of [realIds[0], boss].entries()) {
  await client`insert into connect.internal_message (id, channel_id, author_member_id, body) values (${h.id(`team${i}`)}, ${mine("room_1")}, ${author}, ${`kept line ${i}`})`;
  await client`insert into connect.internal_channel_event (id, channel_id, actor_member_id, target_member_id, action) values (${h.id(`ev${i}`)}, ${mine("room_1")}, ${author}, ${reviewer}, 'added')`;
}
await client`update connect.internal_channel set created_by_member_id = ${boss} where id = ${mine("room_1")}`;
// A customer's salesperson is a name kept as text: a real one is left out wherever a customer's
// fields are printed, the account's own and an invented colleague's stay (any case or spacing).
for (const [i, seller] of [REAL[0], REAL[1], REAL[0], " demo COLLEAGUE one (demo)", "Store Reviewer"].entries()) {
  await client`update connect.contact set attributes = ${JSON.stringify({ sales_person: seller, ref_1: `DEMO-SO-${i}` })}::jsonb where id = ${mine(`contact_${i}`)}`;
}
await client`insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id, last_message_at) select ${mine("chat_3")}, channel_id, ${mine("contact_3")}, ${reviewer}, now() from connect.conversation where id = ${mine("chat_0")}`;
await client`insert into connect.contact_field (id, company_id, key, name) values (${h.id("cf_sales")}, ${demo}, 'sales_person', 'Seller field (demo)')`;
await client`insert into connect.automation (id, company_id, channel_id, name, trigger_type) select ${h.id("order_flow")}, ${demo}, channel_id, 'Order flow (demo)', 'WEBHOOK' from connect.automation where id = ${mine("automation")}`;
for (const i of [0, 3]) {
  await client`insert into connect.automation_run (id, automation_id, contact_id, status, created_at, updated_at) values (${h.id(`run${i}`)}, ${h.id("order_flow")}, ${mine(`contact_${i}`)}, 'waiting', now() - interval '3 days', now() - interval '3 days')`;
}
for (const [name, seller] of [["zzhidden", REAL[1]], ["zzkept", "Demo Colleague One (demo)"]]) {
  await client`insert into connect.audit_trail (company_id, actor_kind, actor_member_id, actor_name, actor_email, via, table_name, record_id, action, after)
    values (${demo}, 'member', ${reviewer}, 'Store Reviewer', ${EMAIL}, 'web', 'contact', ${mine("contact_0")}, 'update', ${JSON.stringify({ name, attributes: { sales_person: seller } })}::jsonb),
           (${demo}, 'member', ${reviewer}, 'Store Reviewer', ${EMAIL}, 'web', 'contact', ${mine("contact_0")}, 'update', ${JSON.stringify({ name: `${name}2`, attributes: JSON.stringify({ sales_person: seller }) })}::jsonb)`;
}
const realSeen = (shown) => ["ZZREAL", "zzreal", "6019900"].find((w) => shown.includes(w));
const changes = await show(`${A}/logs/changes/page.tsx`);
check(changes.includes("kept line"), "change history keeps the reviewer's own change");
check(changes.includes("zzkept") && changes.includes("zzkept2") && !changes.includes("zzhidden"), "and a change of a customer's fields only when the salesperson in it is an invented one");
const people = await show(`${A}/contacts/page.tsx`);
check(people.split("demo COLLEAGUE one (demo)").length === 3, "contacts: an invented colleague is named as the salesperson, on the row and in the filter");
check((await show(`${A}/inbox/[id]/page.tsx`, id(mine("chat_3")))).includes("demo COLLEAGUE one (demo)"), "and in the chat's customer panel");
const samples = await app("src/app/(app)/templates/data.ts").loadFieldsAndSample(demo);
check(!realSeen(JSON.stringify(samples)) && JSON.stringify(samples).includes("DEMO-SO-0"), "template samples: the customer's fields without a real salesperson");

for (const [name, page, layout, props, needle] of SCREENS) {
  calls.length = 0;
  try {
    if (layout) await show(layout, { children: "child" });
    const shown = name === "app shell" ? await show(page, { children: "child" }) : await show(page, props);
    check(!shown.includes(MARK) && !shown.includes(other), `${name}: nothing of another company (${shown.match(new RegExp(`.{0,80}${MARK}.{0,40}`, "s"))?.[0] ?? "id"})`);
    check(shown.includes(needle), `${name}: shows the demo company's "${needle}"`);
    check(!realSeen(shown), `${name}: no real person (${shown.match(/.{0,80}(ZZREAL|zzreal|6019900).{0,40}/s)?.[0]})`);
  } catch (e) {
    check(false, `${name}: opens (${e.message} ${e.to ?? ""} ${e.stack?.split("\n")[1] ?? ""})`);
  }
  check(calls.length === 0, `${name}: nothing fetched (${calls})`);
}

calls.length = 0;
const afterSync = await show("src/app/(app)/settings/templates/(list)/page.tsx", q({ tool: "sync" }));
check(afterSync.includes("Demo company: nothing was sent.") && !afterSync.includes("Read from Meta") && calls.length === 0, "templates sync: says nothing was sent, and nothing was read from Meta");

// ── another company's record by its address ──
for (const [name, page, rowId] of [["automation", `${A}/automations/[id]/page.tsx`, h.id("auto")], ["campaign", `${A}/campaigns/[id]/page.tsx`, h.id("camp")]]) {
  check(await turnedAway(page, id(rowId)), `another company's ${name} is not found`);
}

// ── what stays closed ──
const { requireModule, requireAdmin, myModules } = app("src/lib/full-access.ts");
const shut = async (f) => f().then(() => false, (e) => e.message === "redirect");
check(await shut(() => requireModule("settings")), "a settings screen that names none stays closed");
check(await shut(() => requireAdmin()), "and an admin one");
const me = await app("src/lib/current-member.ts").getCurrentMember();
await client`update connect.member set role = 'SUPER_ADMIN' where id = ${reviewer}`;
check(me.role === "AGENT" && (await app("src/lib/current-member.ts").getCurrentMember()).role === "AGENT", "never more than an agent, whatever its row says");
await client`update connect.member set role = 'AGENT' where id = ${reviewer}`;
check(JSON.stringify(await myModules()) === JSON.stringify(["inbox", "internal", "contacts"]), "the actions' module list is unchanged");

const form = (o) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

// ── IT Support: answered in the app ──
const itGet = async (file, params) => app(file).GET(new Request("http://zz.localhost/"), { params: Promise.resolve(params ?? {}) });
const list = await (await itGet("src/app/api/it-support/tickets/route.ts")).json();
const one = await (await itGet("src/app/api/it-support/tickets/[code]/route.ts", { code: "CONNECT-0000" })).json();
const unread = await (await itGet("src/app/api/it-support/unread-count/route.ts")).json();
check(list.tickets.length === 1 && /demo/.test(list.tickets[0].title) && one.ticket.code === "CONNECT-0000" && unread.unread === 0, "IT Support shows invented requests");
const posted = await app("src/app/api/it-support/tickets/route.ts").POST(new Request("http://zz.localhost/", { method: "POST", body: form({ title: "zz" }) }));
check(posted.status === 403 && /nothing was sent/.test(await posted.text()) && calls.length === 0, "and a new one is answered in the app, not sent");

// ── downloads: the demo company's rows only ──
await signIn();
for (const [name, file, params, needle] of [
  ["payments export", `${A}/payments/export/route.ts`, {}, "DEMO-000"],
  ["dashboard export", `${A}/dashboard/export/route.ts`, {}, "Store Reviewer"],
  ["campaign export", `${A}/campaigns/[id]/export/route.ts`, { id: mine("campaign") }, "Customer"],
]) {
  const res = await app(file).GET(new Request("http://zz.localhost/"), { params: Promise.resolve(params) });
  const csv = await res.text();
  check(res.status === 200 && csv.includes(needle) && !csv.includes(MARK), `${name}: the demo company's rows only (${res.status})`);
  check(!/ZZREAL|zzreal|6019900/.test(csv), `${name}: no real person`);
}
const foreign = await app(`${A}/campaigns/[id]/export/route.ts`).GET(new Request("http://zz.localhost/"), { params: Promise.resolve({ id: h.id("camp") }) });
check(foreign.status === 404, "another company's campaign cannot be downloaded");
const billingCsv = await app(`${S}/billing/export/route.ts`).GET(new Request("http://zz.localhost/"));
const bill = await billingCsv.text();
check(billingCsv.status === 200 && bill.trim().split("\n").length === 3 && bill.includes("Demo channel (demo)") && !bill.includes(MARK), `billing download: the invented bill only (${billingCsv.status} ${bill})`);
const file = async (path, fileId) => app(path).GET(new Request("http://zz.localhost/"), { params: Promise.resolve({ id: fileId }) });
for (const [name, path, ownId, theirId] of [
  ["file", `${S}/files/[id]/route.ts`, "demo_photo", h.id("msg")],
  ["payment slip", `${A}/payments/[id]/receipt/route.ts`, mine("payment_0"), h.id("pay")],
]) {
  const ownFile = await file(path, ownId);
  check(ownFile.status === 200 && ownFile.headers.get("content-type") === "image/png" && (await ownFile.arrayBuffer()).byteLength > 100, `${name}: the invented picture opens`);
  check((await file(path, theirId)).status === 404 && calls.length === 0, `${name}: another company's is not found, and nothing is fetched`);
}

// ── the bell, and the chat download ──
await signIn();
const download = await app(`${A}/inbox/[id]/export/route.ts`).GET(new Request("http://zz.localhost/?format=png"), { params: Promise.resolve({ id: mine("chat_0") }) });
const page = await download.text();
check(download.status === 200 && page.includes("Thursday afternoon please.") && !realSeen(page) && !page.includes(MARK), `chat download: its own chat, no real person (${download.status} ${page.match(/.{0,80}(ZZREAL|zzreal|6019900).{0,40}/s)?.[0]})`);
const theirChat = await app(`${A}/inbox/[id]/export/route.ts`).GET(new Request("http://zz.localhost/?format=png"), { params: Promise.resolve({ id: h.id("cv") }) });
check(theirChat.status === 404, "another company's chat cannot be downloaded");
const reviewerMe = await app("src/lib/current-member.ts").getCurrentMember();
const bell = JSON.stringify(await app("src/lib/notifications.ts").noticesSince(reviewerMe, new Date(Date.now() - 30 * 864e5), { approver: true, all: true, userAdmin: { email: EMAIL } }));
check(!realSeen(bell), `bell: no real person (${bell.match(/.{0,80}(ZZREAL|zzreal|6019900).{0,40}/s)?.[0]})`);

// ── with the setting absent nothing here applies ──
delete process.env.STORE_REVIEW_EMAIL;
delete process.env.STORE_REVIEW_COMPANY_CODE;
check(await turnedAway(`${A}/dashboard/layout.tsx`, { children: "x" }), "setting absent: an agent without the module is turned away as before");
check((await app("src/lib/current-member.ts").getCurrentMember()).role === "AGENT", "setting absent: the row's own role");

// ── tidy ──
await client`delete from connect.webhook_event where id = ${h.id("hook")}`;
await client`delete from connect.automation_run where automation_id = ${h.id("order_flow")}`;
for (const t of ["activity_log", "staff_report", "access_request", "api_key", "auto_reply", "auto_assign", "contact_field", "quick_reply", "form", "drip_campaign", "campaign", "automation", "department", "tag"]) {
  await client.unsafe(`delete from connect.${t} where company_id in ($1, $2)`, [other, demo]).catch(() => {});
}
for (const t of ["payment", "form_response", "drip_step"]) await client.unsafe(`delete from connect.${t} where id like 'storereview\\_%' or id like $1`, [`${T}%`]);
await client`delete from connect.contact_tag where contact_id like 'storereview\_%' or contact_id = ${ct}`;
await client`delete from connect.message where conversation_id like 'storereview\_%'`;
const channels = client`select id from connect.internal_channel where company_id = ${demo}`;
await client`delete from connect.internal_message where channel_id in (${channels})`;
await client`delete from connect.internal_channel_member where channel_id in (${channels})`;
await client`delete from connect.internal_channel where company_id = ${demo}`;
await client`delete from connect.conversation where id like 'storereview\_%'`;
await client`delete from connect.contact where company_id = ${demo}`;
await client`delete from connect.channel where company_id = ${demo}`;
await client`delete from connect.member where company_id = ${demo}`;
await client`delete from connect.company where id = ${demo}`;
await h.cleanup();
done("store review screens");
