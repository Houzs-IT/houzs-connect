// What the store review account may write (src/lib/review-writes.ts), action by
// action, each called as that account with a second company's rows planted in
// the same database: its own invented row changes, the other company's row id is
// refused, anything that would leave the app is answered "nothing was sent", and
// nothing is fetched. Throwaway localhost Postgres, ZZ rows only.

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
await client`update connect.contact set marketing_opt_in = false where id like 'storereview_contact_%_storereview_company'`;
const second = setup();
check(second.status === 0 && /Read back/.test(second.stdout), `and again, unchanged ${second.stdout}${second.stderr.slice(-600)}`);
const demo = "storereview_company";
const choices = await client`select marketing_opt_in as yes from connect.contact where company_id = ${demo} order by id`;
check(choices.length === 6 && choices.filter((c) => c.yes).length === 5, `all invented contacts but one said yes to marketing, also after an earlier run (${choices.map((c) => c.yes)})`);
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


const form = (o) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
const A = "src/app/(app)";
const S = `${A}/settings/(center)`;
const mine = (s) => `storereview_${s}_${demo}`;
const SENT = "Demo company: nothing was sent.";
const { SESSION_COOKIE } = app("src/lib/erp-auth.ts");
const auth = app("src/lib/erp-auth.ts");
h.jar.clear();
h.jar.set(SESSION_COOKIE, await auth.signSession(reviewer, h.env.SESSION_SECRET));
const NOTICE = "demo_notice";
/** Runs one action; redirect() is an ordinary end. */
const run = async (fn) => {
  try {
    return await fn();
  } catch (e) {
    if (e.message === "redirect") return { redirected: e.to };
    return { threw: e.message };
  }
};
/** The action's answer is the one demo message, returned or raised for the app shell to show. */
const says = async (name, fn) => {
  h.jar.delete(NOTICE);
  const r = await run(fn);
  check(r?.error === SENT || r === SENT || h.jar.has(NOTICE), `${name}: answers "${SENT}" (${JSON.stringify(r ?? null).slice(0, 200)})`);
};
const count = async (table, col, value) => Number((await client`select count(*)::int as n from connect.${client(table)} where ${client(col)} = ${value}`)[0].n);
const snapshot = async () => {
  const out = [];
  for (const t of ["quick_reply", "contact_field", "tag", "contact", "campaign", "automation", "drip_campaign", "drip_step", "form", "payment", "api_key", "auto_reply", "auto_assign", "staff_report"]) {
    const rows = t === "drip_step" ? await client`select s.* from connect.drip_step s join connect.drip_campaign d on d.id = s.drip_id where d.company_id = ${other}`
      : t === "payment" ? await client`select p.* from connect.payment p join connect.contact c on c.id = p.contact_id where c.company_id = ${other}`
      : await client`select * from connect.${client(t)} where company_id = ${other}`;
    out.push(`${t}:${JSON.stringify(rows)}`);
  }
  return out.join("\n");
};
await app("src/db/ensure-settings-extras.ts").ensureSettingsExtras(h.db);
const theirs = await snapshot();
calls.length = 0;

// ── quick replies, fields, tags ──
const lib = app(`${S}/actions.ts`);
await run(() => lib.addQuickReply(form({ shortcut: "zzmine", body: "zz body" })));
const [qr] = await client`select id from connect.quick_reply where company_id = ${demo} and shortcut = 'zzmine'`;
check(!!qr, "quick reply added in the demo company");
await run(() => lib.deleteQuickReply(form({ id: h.id("qr") })));
check((await count("quick_reply", "id", h.id("qr"))) === 1, "another company's quick reply stays");
await run(() => lib.deleteQuickReply(form({ id: qr?.id ?? "" })));
check((await count("quick_reply", "id", qr?.id ?? "")) === 0, "own quick reply deleted");
await run(() => lib.addContactField(form({ name: "zzfield", type: "TEXT" })));
const [cf] = await client`select id from connect.contact_field where company_id = ${demo} and name = 'zzfield'`;
check(!!cf, "contact field added");
await run(() => lib.deleteContactField(form({ id: h.id("cf") })));
check((await count("contact_field", "id", h.id("cf"))) === 1, "another company's field stays");
await run(() => lib.deleteContactField(form({ id: cf?.id ?? "" })));
check((await count("contact_field", "id", cf?.id ?? "")) === 0, "own field deleted");
await run(() => lib.addTag(form({ name: "zztag", color: "#123456" })));
const [tg] = await client`select id from connect.tag where company_id = ${demo} and name = 'zztag'`;
check(!!tg, "tag added");
await run(() => lib.deleteTag(form({ id: h.id("tag") })));
check((await count("tag", "id", h.id("tag"))) === 1, "another company's tag stays");
const tags = app(`${A}/contacts/tag-actions.ts`);
check((await run(() => tags.updateTag(tg?.id ?? "", "zztag2", "#000000")))?.ok === true && (await count("tag", "name", "zztag2")) === 1, "own tag renamed");
await run(() => tags.updateTag(h.id("tag"), "zzchanged", "#000000"));
check((await count("tag", "name", "zzchanged")) === 0, "another company's tag is not renamed");
await run(() => lib.deleteTag(form({ id: tg?.id ?? "" })));
check((await count("tag", "id", tg?.id ?? "")) === 0, "own tag deleted");

// ── contacts ──
const contacts = app(`${A}/contacts/actions.ts`);
await run(() => contacts.addContact({}, form({ phone: "600000000077", name: "zz added (demo)" })));
const [added] = await client`select id from connect.contact where company_id = ${demo} and phone = '600000000077'`;
check(!!added, "contact added");
await run(() => contacts.deleteContact(form({ id: ct })));
check((await count("contact", "id", ct)) === 1, "another company's contact stays");
await run(() => contacts.deleteContact(form({ id: added?.id ?? "" })));
check((await count("contact", "id", added?.id ?? "")) === 0, "own contact deleted");

// ── its own contacts: the number and a merge, and no other company's ──
const profile = (id, name, phone) => run(() => contacts.updateContactProfile(form({ contactId: id, name, email: "", phone })));
const addContact = async (phone, name) => {
  await run(() => contacts.addContact({}, form({ phone, name })));
  return (await client`select id from connect.contact where company_id = ${demo} and phone = ${phone}`)[0]?.id;
};
const keep = await addContact("600000000078", "zz keep (demo)");
const loser = await addContact("600000000079", "zz loser (demo)");
const renumbered = await profile(keep, "zz keep (demo)", "600000000080");
check(renumbered?.ok === true && (await count("contact", "phone", "600000000080")) === 1, `own contact's number changes (${JSON.stringify(renumbered)})`);
check(!!(await profile(ct, "zz", "600000000081"))?.error && (await count("contact", "phone", "600000000081")) === 0, "another company's number does not");
const merge = (keepId, mergeId) => run(() => contacts.mergeContacts(form({ keepId, mergeId })));
check((await merge(keep, ct))?.ok === false && (await merge(ct, loser))?.ok === false && (await count("contact", "id", ct)) === 1 && (await count("contact", "id", loser)) === 1, "nothing merges with another company's contact");
const merged = await merge(keep, loser);
check(merged?.ok === true && (await count("contact", "id", loser)) === 0, `two own contacts with different numbers merge (${JSON.stringify(merged)})`);
await run(() => contacts.deleteContact(form({ id: keep })));
const imported = await run(() => contacts.importContactsChunk({ rows: [{ line: 2, phone: "600000000082", name: "zz imported (demo)" }, { line: 3, phone: "000998", name: "zz taken" }], final: true }));
check(imported?.ok === true && (await count("contact", "phone", "600000000082")) === 1, `a contact list is imported into the demo company (${JSON.stringify(imported)})`);
check((await client`select name from connect.contact where id = ${ct}`)[0].name === `${MARK} customer`, "a number another company has is not touched by it");
await client`delete from connect.contact where company_id = ${demo} and name like 'zz %'`;

// ── campaigns and broadcast ──
const camp = app(`${A}/campaigns/actions.ts`);
const spec = { templateName: "showroom_promo", templateLang: "en", templateBody: "Hello", bindings: [], audience: { kind: "ids", contactIds: [mine("contact_0")] } };
const theirSpec = { ...spec, audience: { kind: "ids", contactIds: [ct] } };
const channelId = (await client`select id from connect.channel where company_id = ${demo} limit 1`)[0].id;
const input = { name: "zzcamp", channelId, spec, scheduleAt: null, requiresApproval: false };
const saved = await run(() => camp.saveCampaign(input));
check(saved?.ok === true, `campaign saved as a draft (${saved?.error ?? ""})`);
check((await run(() => camp.saveCampaign({ ...input, id: h.id("camp") })))?.ok === false, "another company's campaign cannot be edited");
check((await run(() => camp.saveCampaign({ ...input, spec: theirSpec })))?.ok === false, "another company's contact cannot be picked");
await says("schedule", () => camp.saveCampaign({ ...input, id: saved?.id, scheduleAt: new Date(Date.now() + 864e5).toISOString() }));
await says("prepare send", () => camp.prepareSend({ ...input, id: saved?.id }));
await says("review saved", () => camp.prepareSavedSend(saved?.id ?? ""));
await says("send", () => camp.sendCampaignNow({ campaignId: saved?.id ?? "", confirm: "SEND" }));
await says("test message", () => camp.sendTestMessage({ spec, channelId, phone: "600000000001" }));
await says("broadcast", () => camp.sendBroadcast({ spec, confirm: "SEND", contactIds: [mine("contact_0")], templateName: "showroom_promo", templateLang: "en", templateBody: "Hello", bindings: [] }));
check((await run(() => camp.sendCampaignNow({ campaignId: h.id("camp"), confirm: "SEND" })))?.error === "Campaign not found.", "send refuses another company's campaign");
check((await run(() => camp.prepareSavedSend(h.id("camp"))))?.error === "Campaign not found.", "review refuses another company's campaign");
check((await client`select count(*)::int as n from connect.campaign where company_id = ${demo} and status <> 'draft' and id <> ${mine("campaign")}`)[0].n === 0, "the demo company keeps drafts only");
const sample = async (seller) => {
  await client`update connect.contact set attributes = ${JSON.stringify({ sales_person: seller })}::jsonb where company_id = ${demo}`;
  return JSON.stringify((await run(() => camp.countAudience({ kind: "all" })))?.sampleContact ?? null);
};
check((await sample("Demo Colleague One (demo)")).includes("Demo Colleague One (demo)") && !(await sample("ZZ real seller")).includes("ZZ real seller"), "the example customer of a campaign names an invented salesperson, never a real one");
await client`update connect.contact set attributes = '{}'::jsonb where company_id = ${demo}`;
const audience = await run(() => camp.countAudience({ kind: "all" }));
check(audience?.matched >= 6 && audience?.recipients >= 5 && audience?.optedOut === 1, `New campaign has people to send to, and one who said no (${JSON.stringify(audience)})`);
check((await run(() => camp.countAudience({ kind: "ids", contactIds: [ct] })))?.matched === 0, "and none of another company's");
const book = await run(() => camp.listBroadcastContacts());
check(book?.contacts.length >= 6 && !JSON.stringify(book).includes(MARK), "broadcast picker: own contacts");
check(book?.contacts.filter((c) => c.marketingOptIn && !c.blocked).length >= 5, "broadcast picker: people who can be picked");
check((await run(() => camp.listCampaignTemplates()))?.length > 0, "campaign templates: invented");
await run(() => camp.duplicateCampaign(form({ id: saved?.id ?? "" })));
check((await count("campaign", "name", "zzcamp (copy)")) === 1, "own campaign copied");
await run(() => camp.duplicateCampaign(form({ id: h.id("camp") })));
await run(() => camp.deleteCampaign(form({ id: h.id("camp") })));
await run(() => camp.unscheduleCampaign(form({ id: h.id("camp") })));
await run(() => camp.deleteCampaign(form({ id: saved?.id ?? "" })));
check((await count("campaign", "id", saved?.id ?? "")) === 0, "own campaign deleted");

// ── automations ──
const autos = app(`${A}/automations/actions.ts`);
const made = await run(() => autos.createAutomation(form({ name: "zzauto" })));
const [au] = await client`select id, graph from connect.automation where company_id = ${demo} and name = 'zzauto'`;
check(!!au && made?.redirected === `/automations/${au.id}`, "automation created");
const graph = au?.graph;
check((await run(() => autos.saveAutomationGraph(au?.id ?? "", graph)))?.ok === true, "own automation saved");
await says("publish", () => autos.saveAutomationGraph(au?.id ?? "", graph, { publish: true }));
await says("switch on", () => autos.setAutomationEnabled(au?.id ?? "", true));
await says("test run", () => autos.testRunAutomation(au?.id ?? ""));
check((await client`select enabled from connect.automation where id = ${au?.id ?? ""}`)[0]?.enabled === false, "never switched on");
check((await run(() => autos.renameAutomation(au?.id ?? "", "zzauto2", "")))?.ok !== false && (await count("automation", "name", "zzauto2")) === 1, "own automation renamed");
const versions = await run(() => autos.listAutomationVersions(au?.id ?? ""));
check(versions?.length > 0 && (await run(() => autos.restoreAutomationVersion(au.id, versions[0].id)))?.ok === true, "own version restored");
for (const [name, fn] of [
  ["save", () => autos.saveAutomationGraph(h.id("auto"), graph)],
  ["rename", () => autos.renameAutomation(h.id("auto"), "zz", "")],
  ["copy", () => autos.duplicateAutomation(h.id("auto"))],
  ["delete", () => autos.deleteAutomation(h.id("auto"))],
  ["switch", () => autos.setAutomationEnabled(h.id("auto"), false)],
  ["restore", () => autos.restoreAutomationVersion(h.id("auto"), "zz")],
]) {
  const r = await run(fn);
  check(r?.ok === false, `automation ${name}: another company's is refused (${JSON.stringify(r ?? null)})`);
}
const stepTemplates = await run(() => autos.listStepTemplates());
const invented = new Set(app("src/lib/whatsapp/demo-templates.ts").demoTemplates().map((x) => x.name));
check(stepTemplates?.ok === true && stepTemplates.templates.length > 0 && stepTemplates.templates.every((x) => invented.has(x.name)) && calls.length === 0, "step templates: invented ones, Meta is not asked");
await run(() => autos.duplicateAutomation(au?.id ?? ""));
check((await client`select count(*)::int as n from connect.automation where company_id = ${demo} and name like 'zzauto2%'`)[0].n === 2, "own automation copied");
check((await run(() => autos.deleteAutomation(au?.id ?? "")))?.ok === true, "own automation deleted");

// ── drip campaigns ──
const drips = app(`${A}/drip-campaigns/actions.ts`);
await run(() => drips.createDrip(form({ name: "zzdrip" })));
const [dr] = await client`select id from connect.drip_campaign where company_id = ${demo} and name = 'zzdrip'`;
check(!!dr, "drip created");
check((await run(() => drips.saveDrip(dr?.id ?? "", "zzdrip2", [])))?.ok === true, "own drip saved");
await says("drip go live", () => drips.setDripStatus(dr?.id ?? "", true));
check((await client`select status from connect.drip_campaign where id = ${dr?.id ?? ""}`)[0]?.status?.toLowerCase() !== "live", "a drip stays a draft");
for (const fn of [() => drips.saveDrip(h.id("drip"), "zz", []), () => drips.setDripStatus(h.id("drip"), false), () => drips.deleteDrip(h.id("drip"))]) {
  check((await run(fn))?.ok === false, "another company's drip is refused");
}
await run(() => drips.deleteDrip(dr?.id ?? ""));
check((await count("drip_campaign", "id", dr?.id ?? "")) === 0, "own drip deleted");

// ── payments ──
const pays = app(`${A}/payments/actions.ts`);
const pay = mine("payment_0");
check((await run(() => pays.updatePaymentFields(pay, { referenceNo: "zz-ref" })))?.ok === true, "own payment edited");
await says("verify payment", () => pays.reviewPayment(pay, "VERIFIED"));
check((await client`select status from connect.payment where id = ${pay}`)[0]?.status === "VERIFIED", "verified in the demo company");
check((await run(() => pays.reviewPayment(h.id("pay"), "REJECTED")))?.ok === false, "another company's payment cannot be reviewed");
check((await run(() => pays.updatePaymentFields(h.id("pay"), { referenceNo: "zz" })))?.ok === false, "nor edited");
check((await run(() => pays.findPaymentContacts("Demo")))?.length > 0 && (await run(() => pays.findPaymentContacts(MARK)))?.length === 0, "payer search: own contacts");
const record = { contactId: mine("contact_0"), amount: "12", method: "CASH", referenceNo: "zz-rec", orderRef: "", confirmed: false };
check((await run(() => pays.recordPayment(record)))?.ok === true && (await count("payment", "reference_no", "zz-rec")) === 1, "payment recorded");
check((await run(() => pays.recordPayment({ ...record, contactId: ct, referenceNo: "zz-rec2" })))?.ok === false, "not for another company's contact");

// ── forms ──
const forms = app(`${A}/forms/actions.ts`);
await run(() => forms.createForm(form({ name: "zzform", fields: "Name" })));
const [fm] = await client`select id from connect.form where company_id = ${demo} and name = 'zzform'`;
check(!!fm, "form created");
check((await run(() => forms.updateForm(fm?.id ?? "", "zzform2", [{ key: "name", label: "Name", type: "text", required: false }])))?.ok === true, "own form saved");
await says("publish form", () => forms.setFormStatus(fm?.id ?? "", true));
for (const fn of [() => forms.updateForm(h.id("form"), "zz", []), () => forms.setFormStatus(h.id("form"), false), () => forms.deleteForm(h.id("form")), () => forms.duplicateForm(h.id("form"))]) {
  const r = await run(fn);
  check(r?.ok !== true, `another company's form is refused (${JSON.stringify(r ?? null)})`);
}
await run(() => forms.deleteForm(fm?.id ?? ""));
check((await count("form", "id", fm?.id ?? "")) === 0, "own form deleted");

// ── keys, auto reply, auto assign, reports ──
const keys = app(`${S}/developers/actions.ts`);
const keysBefore = await count("api_key", "company_id", demo);
await says("new API key", () => keys.newApiKey("zz"));
check((await count("api_key", "company_id", demo)) === keysBefore, "no key is made");
await run(() => keys.revokeApiKey(h.id("key")));
check((await client`select revoked_at from connect.api_key where id = ${h.id("key")}`)[0].revoked_at === null, "another company's key is not revoked");
const assign = app(`${S}/auto-assign/actions.ts`);
check((await run(() => assign.saveAutoAssign(false, null)))?.ok === true, "auto assign saved");
await says("auto assign on", () => assign.saveAutoAssign(true, null));
check((await run(() => assign.saveAutoAssign(false, dept)))?.ok === false, "another company's department is refused");
check((await client`select count(*)::int as n from connect.auto_assign where company_id = ${demo} and enabled`)[0].n === 0, "never switched on");
const replies = app(`${S}/auto-replies/actions.ts`);
const reply = { ...app("src/lib/auto-reply/defaults.ts").defaultAutoReplies("zz"), welcomeEnabled: true, welcomeText: "zz welcome" };
await says("auto replies on", () => replies.saveAutoReplies(reply));
const [ar] = await client`select welcome_enabled, welcome_text from connect.auto_reply where company_id = ${demo}`;
check(ar?.welcome_enabled === false && ar?.welcome_text === "zz welcome", "words kept, nothing switched on");
const safety = app(`${A}/internal/safety-actions.ts`);
await run(() => safety.markReportDone(form({ id: h.id("rep") })));
check((await client`select done_at from connect.staff_report where id = ${h.id("rep")}`)[0].done_at === null, "another company's report stays open");
await run(() => safety.markReportDone(form({ id: mine("report") })));
const [own] = await client`select done_at from connect.staff_report where company_id = ${demo} limit 1`;
check(!!own?.done_at, "own report closed");

// ── everything that would leave the app ──
const team = app(`${S}/team/actions.ts`);
await says("remove access", () => team.removeAccess(h.mail("boss")));
const logs = app(`${A}/logs/actions.ts`);
await says("resend", () => logs.resendMessage(h.id("msg")));
const templates = app(`${A}/templates/actions.ts`);
for (const [name, fn] of [
  ["submit template", () => templates.submitTemplate({})],
  ["submit with binding", () => templates.submitTemplateWithBinding({})],
  ["media template", () => templates.submitMediaHeaderTemplate(form({}))],
  ["carousel template", () => templates.submitCarouselTemplate(form({}))],
  ["header file", () => templates.setTemplateHeaderFile(form({}))],
  ["binding", () => templates.saveBindingAction("zz", "en", [])],
  ["owner", () => templates.setTemplateOwnerAction("zz", null)],
  ["edit template", () => templates.editTemplateAction({})],
  ["remove template", () => templates.removeTemplate(form({}))],
  ["starter set", () => templates.submitStarterSet()],
  ["sync", () => templates.syncTemplates()],
]) await says(name, fn);
// The screens opened with invented content: every button on them answers the same, also for a made-up id.
const access = app(`${S}/access/actions.ts`);
const roles = app(`${S}/roles/actions.ts`);
const asks = app(`${S}/team/access-actions.ts`);
const numbers = app(`${S}/numbers/actions.ts`);
const numberProfile = app(`${S}/numbers/profile-actions.ts`);
const connector = app(`${S}/ai-connector/actions.ts`);
const aiDrafts = app(`${A}/inbox/ai-draft-actions.ts`);
for (const [name, fn] of [
  ["role permission", () => roles.setPermission("AGENT", "reply", false)],
  ["sign out everywhere", () => team.signOutPerson(h.mail("boss"))],
  ["department and manager", () => team.setOrg(h.mail("boss"), {})],
  ["ERP sign-in", () => team.setHouzsLogin(form({ email: h.mail("boss"), on: "1" }))],
  ["restore access", () => team.restoreAccess(form({ email: h.mail("boss") }))],
  ["approve request, manager", () => asks.approveAsManager(h.id("req"))],
  ["approve request, final", () => asks.approveFinal(h.id("req"), "AGENT", [demo], true)],
  ["reject request", () => asks.rejectRequest(h.id("req"), "zz")],
  ["add number", () => numbers.addPhoneNumber("60", "1111108822", "zz")],
  ["number code", () => numbers.sendVerificationCode("demo_number_new", "SMS")],
  ["number verify", () => numbers.confirmVerificationCode("demo_number_new", "123456")],
  ["number register", () => numbers.registerForCloudApi("demo_number_new", "123456")],
  ["number release", () => numbers.releaseFromCloudApi("demo_number_new")],
  ["number to company", () => numbers.assignNumberToCompany("demo_number_new", { companyId: other })],
  ["save number profile", () => numberProfile.saveBusinessProfile("demo_number_new", {})],
  ["number photo", () => numberProfile.uploadBusinessPhoto(form({}))],
  ["display name", () => numberProfile.submitDisplayName("demo_number_new", "zz")],
  ["ask for the connector", () => connector.requestMcpAccess("zz")],
  ["disconnect own app", () => connector.disconnectMyApp("demo_app_1")],
  ["decide a connector request", () => connector.decideMcpRequest("demo_request", true)],
  ["turn the connector on", () => connector.turnOnMcp(h.mail("boss"))],
  ["remove the connector", () => connector.removeMcpAccess(h.mail("boss"))],
  ["disconnect an app", () => connector.disconnectConnection("demo_app_2")],
  ["disconnect a person", () => connector.disconnectPerson(h.mail("boss"))],
  ["AI switch", () => connector.setMcpActionSwitch("main", true)],
  ["connector leak check", () => connector.leakCheck()],
  ["brief settings", () => connector.saveMyBriefSettings({})],
  ["approve AI reply", () => aiDrafts.approveAiDraft("demo_ai_draft")],
  ["reject AI reply", () => aiDrafts.rejectAiDraft("demo_ai_draft")],
  ["approve AI action", () => aiDrafts.approveAiAction("demo_ai_action")],
  ["reject AI action", () => aiDrafts.rejectAiAction("demo_ai_action")],
  ["new company", () => app("src/app/company-actions.ts").createCompany("ZZ new")],
]) await says(name, fn);
for (const [name, fn] of [
  ["module tick", () => access.toggleModule({}, form({ email: h.mail("boss"), module: "inbox" }))],
  ["module reset", () => access.resetAccess({}, form({ email: h.mail("boss") }))],
  ["company tick", () => team.toggleAccess({}, form({ email: h.mail("boss"), companyId: demo }))],
  ["role", () => team.setRoleForm({}, form({ email: h.mail("boss"), role: "VIEWER" }))],
]) {
  const r = await run(fn);
  check(r?.why === "demo" && r.error === SENT, `${name}: answers "${SENT}" (${JSON.stringify(r ?? null)})`);
}
check((await client`select role::text as role from connect.member where id = ${boss}`)[0].role === "SUPER_ADMIN" && (await count("member", "email", h.mail("boss"))) === 1, "nobody's role or company changed");
check((await client`select status from connect.access_request where id = ${h.id("req")}`)[0].status === "pending_manager", "nor a real access request");
check((await count("company", "name", "ZZ new")) === 0, "nor was a company made");
check((await run(() => connector.previewMyBrief()))?.subject === "Morning brief (demo)", "brief preview: an invented one");
check((await run(() => numberProfile.loadBusinessProfile(h.id("pn"))))?.profile?.address === "1 Demo Street (demo)", "a number's profile: an invented one, whatever number is asked for");
check((await run(() => app(`${S}/integrations/actions.ts`).testReceiptAi()))?.steps?.[0]?.detail === SENT, "test connection: answered in the app");
const post = (path) => app(path).POST(new Request("http://zz.localhost/", { method: "POST", body: "{}" }));
const allOff = await post("src/app/api/ai-connector/admin/actions/all/route.ts");
check(allOff.status === 403 && (await allOff.json()).error === SENT, "every AI switch at once: nothing changes");
const history = await (await app("src/app/api/ai-connector/admin/switch-history/route.ts").GET(new Request("http://zz.localhost/"))).json();
check(history.total === 2 && history.changes.every((c) => /demo/.test(c.note)), "switch history: invented changes");

// ── report and block: a message, a person, an AI answer ──
const reported = async (kind) => (await client`select target, excerpt from connect.staff_report where company_id = ${demo} and reporter_member_id = ${reviewer} and kind = ${kind} order by created_at desc limit 1`)[0];
const answer = (o) => run(() => safety.reportAiAnswer({ reason: "other", note: "", ...o }));
check((await answer({ conversationId: mine("chat_1"), messageId: mine("message_1_3") }))?.ok === true && (await reported("ai"))?.target === mine("message_1_3"), "an AI reply in a chat is reported");
check((await answer({ conversationId: mine("chat_0"), draftId: "demo_ai_draft" }))?.ok === true && (await reported("ai"))?.target === "demo_ai_draft", "an AI reply that waits for approval is reported");
check((await answer({ conversationId: mine("chat_1"), draftId: "demo_ai_draft" }))?.ok !== true && (await answer({ conversationId: h.id("cv"), messageId: h.id("msg") }))?.ok !== true, "not one of another chat or another company");
const [pal] = await client`select id from connect.member where company_id = ${demo} and name = 'Demo Colleague One (demo)'`;
const [line] = await client`select id from connect.internal_message where author_member_id = ${pal.id} limit 1`;
check((await run(() => safety.reportStaff({ what: "message", messageId: line.id, reason: "other", note: "" })))?.ok === true && !!(await reported("message")), "a colleague's message is reported");
check((await run(() => safety.reportStaff({ what: "person", channelId: mine("dm"), reason: "other", note: "" })))?.ok === true && !!(await reported("person")), "a colleague is reported");
check((await run(() => safety.setBlocked(mine("dm"), true)))?.ok === true && (await run(() => safety.setBlocked(mine("dm"), false)))?.ok === true, "a colleague is blocked and unblocked");
const removal = app("src/app/api/it-support/account-removal/route.ts");
h.jar.delete(NOTICE);
const posted = await removal.POST(new Request("http://zz.localhost/", { method: "POST" }));
check(posted.status === 200 && !!(await posted.json()).sentAt && h.jar.has(NOTICE), "account removal: shown as made, nothing filed");
const photos = app(`${S}/profile/actions.ts`);
check((await run(() => photos.removeMyPhoto()))?.error === "demo", "own photo: nothing is kept");
const teamPhoto = app(`${S}/team/photo-actions.ts`);
check((await run(() => teamPhoto.removePhotoFor(h.mail("boss"))))?.error === "demo", "another's photo: nothing changes");
const inbox = app("src/app/actions.ts");
h.jar.delete(NOTICE);
await run(() => inbox.sendMessage(form({ conversationId: mine("chat_0"), body: "zz reply", kind: "reply" })));
check(h.jar.has(NOTICE) && (await count("message", "body", "zz reply")) === 1, "chat reply: kept in the demo chat, said as not sent");
await run(() => inbox.sendMessage(form({ conversationId: h.id("cv"), body: "zz cross", kind: "reply" })));
check((await count("message", "body", "zz cross")) === 0, "no reply into another company's chat");

// ── a new conversation: kept in the demo company ──
const starts = app(`${A}/inbox/conversation-actions.ts`);
const pickable = await run(() => inbox.listSendableTemplates());
check(pickable?.length > 0 && calls.length === 0, `templates to start with: invented ones (${pickable?.length})`);
const start = (contactId) => run(() => starts.startConversation(form({ contactId, templateName: "sales_pic_update", language: "en", preview: "zz first line", params: "zz" })));
h.jar.delete(NOTICE);
const before = await count("message", "body", "zz first line");
const [{ contact_id: demoCustomer }] = await client`select contact_id from connect.conversation where id = ${mine("chat_1")}`;
check((await start(demoCustomer))?.id === mine("chat_1"), "new conversation: opens the demo customer's chat");
check(h.jar.has(NOTICE) && (await count("message", "body", "zz first line")) === before + 1, "new conversation: kept in the demo company, said as not sent");
await start(ct);
check((await count("message", "body", "zz first line")) === before + 1, "none with another company's customer");

// ── who a chat may be given to: somebody of the chat's own company ──
const holder = async (chat) => (await client`select assigned_agent_id as agent, assigned_department_id as team from connect.conversation where id = ${chat}`)[0];
const give = (chat, set) => run(() => inbox.assignConversation(form({ conversationId: chat, ...set })));
const real = h.id("real");
await client`insert into connect.member (id, company_id, name, email, role) values (${real}, ${demo}, 'ZZ real person', ${h.mail("real")}, 'ADMIN')`;
const chat = mine("chat_0");
// Its own chat again before each: an agent may give away only a chat that is theirs.
const reset = () => client`update connect.conversation set assigned_agent_id = ${reviewer}, assigned_department_id = null where id = ${chat}`;
await reset();
const logged = await count("activity_log", "entity_id", chat);
for (const [who, set] of [
  ["another company's person", { assignedAgentId: boss }],
  ["a real person of the demo company", { assignedAgentId: real }],
  ["an id that is nobody's", { assignedAgentId: h.id("nobody") }],
  ["another company's department", { assignedDepartmentId: dept }],
  ["the reviewer with another company's department", { assignedAgentId: reviewer, assignedDepartmentId: dept }],
]) {
  check((await give(chat, set)) === false, `assign to ${who}: refused`);
  const now = await holder(chat);
  check(now.agent === reviewer && now.team === null && (await count("activity_log", "entity_id", chat)) === logged, `assign to ${who}: nothing written`);
}
const [mate] = await client`select id from connect.member where company_id = ${demo} and name = 'Demo Colleague One (demo)'`;
const [team1] = await client`select id from connect.department where company_id = ${demo} limit 1`;
for (const [who, set, agent, team] of [
  ["an invented colleague", { assignedAgentId: mate.id }, mate.id, null],
  ["a department of its own", { assignedDepartmentId: team1.id }, reviewer, team1.id],
  ["the reviewer", { assignedAgentId: reviewer }, reviewer, null],
  ["nobody", { assignedAgentId: "", assignedDepartmentId: "" }, null, null],
]) {
  await reset();
  check((await give(chat, set)) === true, `assign to ${who}: done`);
  const now = await holder(chat);
  check(now.agent === agent && now.team === team, `assign to ${who}: written`);
}
await reset();
check((await give(h.id("cv"), { assignedAgentId: reviewer })) === false && (await holder(h.id("cv"))).agent === boss, "another company's chat is not the reviewer's to give");

// Ordinary staff: one row per company somebody works in, and the chat's company's row is the one that counts.
const branch = h.id("branch");
await client`insert into connect.company (id, name, slug) values (${branch}, 'ZZ branch', ${branch})`;
const person = async (key, company, email, role, active = true) => {
  await client`insert into connect.member (id, company_id, name, email, role, active) values (${h.id(key)}, ${company}, ${`ZZ ${key}`}, ${h.mail(email)}, ${role}, ${active})`;
  return h.id(key);
};
const both = { here: await person("both_here", other, "both", "AGENT"), there: await person("both_there", branch, "both", "AGENT") };
const owner = { here: await person("owner_here", other, "owner", "SUPER_ADMIN"), there: await person("owner_there", branch, "owner", "SUPER_ADMIN") };
const off = await person("off", other, "off", "AGENT", false);
h.jar.set(SESSION_COOKIE, await auth.signSession(boss, h.env.SESSION_SECRET));
const cv = h.id("cv");
for (const [who, set, agent] of [
  ["somebody who works in two companies", { assignedAgentId: both.here }, both.here],
  ["a Super Admin who works there too", { assignedAgentId: owner.here }, owner.here],
  ["a person who no longer signs in, as before", { assignedAgentId: off }, off],
  ["themselves", { assignedAgentId: boss, assignedDepartmentId: dept }, boss],
]) {
  check((await give(cv, set)) === true && (await holder(cv)).agent === agent, `staff assign to ${who}: done`);
}
for (const [who, set] of [
  ["the same person's row in the other company", { assignedAgentId: both.there }],
  ["the Super Admin's row in the other company", { assignedAgentId: owner.there }],
  ["the demo company's department", { assignedDepartmentId: team1.id }],
]) {
  check((await give(cv, set)) === false && (await holder(cv)).agent === boss && (await holder(cv)).team === dept, `staff assign to ${who}: refused, unchanged`);
}
h.jar.set(SESSION_COOKIE, await auth.signSession(reviewer, h.env.SESSION_SECRET));
await client`delete from connect.member where company_id = ${branch} or id in (${both.here}, ${owner.here}, ${off}, ${real})`;
await client`delete from connect.company where id = ${branch}`;

// A template by hand to a customer who said no: the only send that asked Meta for anything first.
await client`update connect.contact set marketing_opt_in = false where id = ${mine("contact_0")}`;
h.jar.delete(NOTICE);
await run(() => inbox.sendTemplateMessage(form({ conversationId: mine("chat_0"), templateName: "showroom_promo", language: "en", preview: "zz template", params: "" })));
check(h.jar.has(NOTICE) && (await count("message", "body", "zz template")) === 1, "template: kept in the demo chat, said as not sent");
const synced = await run(() => app(`${S}/sync-actions.ts`).syncFromErp());
check(synced?.kind === "demo", `sync from ERP: answered as not sent (${JSON.stringify(synced ?? null)})`);

check((await snapshot()) === theirs, "nothing of the other company changed");
check(calls.length === 0, `nothing fetched (${calls.join(" ")})`);

await client`delete from connect.company where id = ${demo}`;
done("store review writes");
