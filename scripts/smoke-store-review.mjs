// The store review account (src/lib/store-review.ts): the App Store and Google
// Play reviewers sign in to a demo company and nothing they do reaches a real
// company or WhatsApp. It opens Service, Team chat and Contacts, on the demo
// company's people and data only. Against a throwaway localhost Postgres, through
// the real server actions. Meta is a stand-in fetch that only counts calls, the bucket is
// in memory. Every check is paired with "setting absent changes nothing".

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { harness, counter } from "./lib/db-harness.mjs";

const files = new Map();
const bucket = {
  put: async (key, value) => void files.set(key, value),
  get: async (key) => (files.has(key) ? { body: files.get(key) } : null),
};
const h = await harness({ env: { FILES: bucket, IT_HUB_URL: "https://hub.invalid", IT_HUB_API_KEY: "zztest" } });
const { check, done } = counter();
const { app, client, T } = h;

process.env.WHATSAPP_MODE = "LIVE";
process.env.WHATSAPP_TOKEN = "zztest-token";
process.env.WHATSAPP_PHONE_NUMBER_ID = "zztest-phone";
const calls = [];
globalThis.fetch = async (url) => {
  calls.push(String(url));
  return Response.json({ messages: [{ id: `wamid.${calls.length}` }], id: `media.${calls.length}` });
};

const EMAIL = h.mail("reviewer");
const CODE = `ZZD${T.slice(-8)}`.toUpperCase();
const on = () => {
  process.env.STORE_REVIEW_EMAIL = ` ${EMAIL.toUpperCase()} `;
  process.env.STORE_REVIEW_COMPANY_CODE = CODE.toLowerCase();
};
const off = () => {
  delete process.env.STORE_REVIEW_EMAIL;
  delete process.env.STORE_REVIEW_COMPANY_CODE;
};

const R = app("src/lib/store-review.ts");

// ── matching ──
off();
for (const v of ["", " ", null, undefined, EMAIL]) check(!R.isReviewEmail(v), `absent setting matches nobody (${v})`);
for (const v of ["", null, CODE]) check(!R.isReviewCode(v), `absent setting matches no company (${v})`);
process.env.STORE_REVIEW_EMAIL = "   ";
check(!R.isReviewEmail("") && !R.isReviewEmail("   "), "a blank setting matches nobody");
on();
check(R.isReviewEmail(`  ${EMAIL} `), "the email matches after trim and lower-case");
check(!R.isReviewEmail(h.mail("staff")), "another email does not match");
const rows = [{ companyCode: "REAL" }, { companyCode: CODE }];
check(R.reviewRows(EMAIL, rows).length === 1 && R.reviewRows(EMAIL, rows)[0].companyCode === CODE, "sign-in keeps only the demo company row");
check(isDeepStrictEqual(R.reviewRows(h.mail("staff"), rows), [rows[0]]), "anyone else never lands in the demo company");
const plainRows = [rows[0]];
check(R.reviewRows(h.mail("staff"), plainRows) === plainRows, "and keeps every other row");
off();
check(R.reviewRows(EMAIL, rows) === rows, "setting absent: sign-in rows unchanged");

// ── ERP copy ──
const { planOrgSync } = app("src/lib/sync/erp-org.ts");
const person = (id, email) => ({ id, email, name: `ZZTEST ${id}`, phone: null, status: "active", role_name: null });
const erp = {
  companies: [{ id: 1, code: "REAL", name: "ZZTEST Real" }, { id: 2, code: CODE, name: "ZZTEST Demo" }],
  users: [person(1, h.mail("staff")), person(2, EMAIL), person(3, h.mail("granted"))],
  grants: { 3: [2] },
};
const existing = {
  companies: [
    { id: "real", erpCompanyId: 1, code: "REAL", slug: "real", name: "ZZTEST Real" },
    { id: "demo", erpCompanyId: 2, code: CODE, slug: "demo", name: "ZZTEST Demo" },
  ],
  members: [
    { id: "own", companyId: "demo", email: EMAIL, erpUserId: 2, active: true },
    { id: "stray", companyId: "real", email: EMAIL, erpUserId: 2, active: true },
  ],
};
off();
const plain = planOrgSync(erp, existing);
check(isDeepStrictEqual(plain, planOrgSync(erp, existing, { email: "", companyCode: "" })), "setting absent: same plan as with no rule");
check(plain.members.insert.length === 3 && plain.members.update.length === 2 && plain.members.deactivate.length === 0, "setting absent: everyone is copied everywhere");
on();
const plan = planOrgSync(erp, existing);
const written = [...plan.members.insert, ...plan.members.update];
check(!written.some((m) => m.email === EMAIL), "the review account is never copied");
check(!written.some((m) => m.email === h.mail("staff") && m.erpCompanyId === 2), "'every company' does not include the demo company");
check(!written.some((m) => m.erpCompanyId === 2), "nor does an explicit grant that names it");
check(plan.members.deactivate.length === 1 && plan.members.deactivate[0].id === "stray", "its row in a real company is switched off, its demo row stays");
const { planDirectory } = app("src/lib/sync/other-erp-directory.ts");
const listed = [{ email: EMAIL, name: "ZZTEST", active: true, phone: null, position: null }];
check(planDirectory(listed, []).add.length === 0, "the Hookka / Conts copy skips it too");
off();
check(planDirectory(listed, []).add.length === 1, "setting absent: the directory adds as before");

// ── session, modules, directory ──
const real = await h.company("real");
const demo = await h.company("demo");
await client`update connect.company set code = ${CODE} where id = ${demo}`;
const staff = await h.member("staff", "real", "OWNER");
const reviewer = await h.member("reviewer", "demo", "DRIVER");
const stray = await h.member("stray", "real", "DRIVER");
await client`update connect.member set email = ${EMAIL} where id = ${stray}`;

const { getCurrentMember, getStaffMember } = app("src/lib/current-member.ts");
const { myModules } = app("src/lib/full-access.ts");
const { hubFor } = app("src/lib/it-support/hub.ts");
const { hasMcpAccess } = app("src/lib/mcp/store.ts");
const internal = app("src/app/(app)/internal/actions.ts");

await h.as("reviewer");
off();
check((await getCurrentMember())?.id === reviewer && (await getStaffMember())?.id === reviewer, "setting absent: an ordinary member");
check((await myModules()).includes("internal"), "setting absent: a driver has Internal");
check(!((await hubFor()) instanceof Response), "setting absent: IT Support answers");
on();
check((await getCurrentMember())?.id === reviewer, "the reviewer is signed in to the demo company");
check((await getStaffMember()) === null, "the reviewer is nobody to staff-only actions");
check(isDeepStrictEqual(await myModules(), ["inbox", "internal", "contacts"]), "the reviewer opens Service, Team chat and Contacts only");
const hub = await hubFor();
check(hub instanceof Response && hub.status === 403 && /nothing was sent/.test(await hub.text()), "IT Support never reaches the hub for the reviewer");
check((await internal.openDm(staff)).ok === false, "the reviewer cannot message a colleague");
check((await internal.searchPeople("ZZTEST")).length === 0, "the reviewer finds no staff of another company");
check((await hasMcpAccess(h.db, EMAIL, "OWNER")) === false, "no AI Connector, whatever the role");
await h.as("stray");
check((await getCurrentMember()) === null, "a review account row in a real company opens nothing");
process.env.STORE_REVIEW_COMPANY_CODE = "";
await h.as("reviewer");
check((await getCurrentMember()) === null, "no demo company set: the reviewer gets nowhere");
on();

await h.as("staff");
check((await getStaffMember())?.id === staff, "staff are unchanged with the setting on");
check(!(await internal.searchPeople(T)).some((p) => p.id === reviewer || p.id === stray), "staff do not find it in the directory");
check((await internal.openDm(reviewer)).ok === false, "staff cannot message it");
off();
check((await internal.searchPeople(`${T} reviewer`)).some((p) => p.id === reviewer), "setting absent: listed like anyone");
on();

// ── Team chat and Contacts: the demo company only ──
// The one colleague here is an invented one, by the set-up's id. "planted" stands for
// anyone else who got a row in the demo company some other way.
const mate = R.reviewColleagueId(0, demo);
await client`insert into connect.member (id, company_id, name, email, role) values (${mate}, ${demo}, 'ZZTEST mate', ${h.mail("mate")}, 'AGENT')`;
const planted = await h.member("planted", "demo", "SUPER_ADMIN");
const auth = app("src/lib/erp-auth.ts");
const asMate = async () => {
  h.jar.clear();
  h.jar.set(auth.SESSION_COOKIE, await auth.signSession(mate, "zztest-session-secret"));
};
const safety = app("src/app/(app)/internal/safety-actions.ts");
const tags = app("src/app/(app)/contacts/tag-actions.ts");
const contacts = app("src/app/(app)/contacts/actions.ts");

await h.as("staff");
check(!(await internal.searchPeople(T)).some((p) => p.id === mate), "staff elsewhere do not find the demo company's people");
check((await internal.openDm(mate)).ok === false, "nor can they message them");
off();
check((await internal.searchPeople(`${T} mate`)).some((p) => p.id === mate), "setting absent: the company is listed like any other");
on();

await h.as("reviewer");
const found = await internal.searchPeople("ZZTEST");
check(found.length === 1 && found[0].id === mate && found[0].sameCompany, `the reviewer finds demo colleagues only (${found.length})`);
const dm = await internal.openDm(mate);
check(dm.ok, `and can message one (${dm.error ?? ""})`);
check((await internal.postMessage({ channelId: dm.id, body: "ZZTEST first" })).ok === false, "the chat rules come first, as for anyone");
check((await safety.agreeChatRules()).ok, "the reviewer agrees to the chat rules");
check((await internal.postMessage({ channelId: dm.id, body: "ZZTEST hello colleague" })).ok, "and posts");
const room = await internal.createChannel(`zz ${T}`, "", "open", [mate, staff]);
const inRoom = async () => (await client`select member_id from connect.internal_channel_member where channel_id = ${room.id}`).map((r) => r.member_id);
const named = async () => (await client`select 1 from connect.internal_channel_event where channel_id = ${room.id} and target_member_id = ${staff}`).length;
check(room.ok && (await inRoom()).includes(mate) && !(await inRoom()).includes(staff), "a channel takes demo colleagues only");
check((await internal.addChannelMembers(room.id, [staff])).ok && !(await inRoom()).includes(staff), "adding someone else adds nobody");
check((await internal.setChannelRole(room.id, staff, "admin")).ok === false, "no role for an outsider");
check((await internal.removeChannelMember(room.id, staff)).ok === false, "no removal of an outsider");
check((await internal.decideJoinRequest(room.id, staff, true)).ok === false, "no decision on an outsider");
check((await named()) === 0, "and no outsider is written into its member changes");
await asMate();
await safety.agreeChatRules();
const theirs = await internal.postMessage({ channelId: room.id, body: "ZZTEST from a colleague" });
await h.as("reviewer");
check((await safety.reportStaff({ what: "message", messageId: theirs.id, reason: "rude", note: "" })).ok, "the reviewer can report a message");
check((await safety.reportStaff({ what: "person", channelId: dm.id, reason: "rude", note: "" })).ok, "and a person");
check((await safety.setBlocked(dm.id, true)).ok && (await internal.postMessage({ channelId: dm.id, body: "x" })).ok === false, "and block them");
check((await safety.setBlocked(dm.id, false)).ok, "and unblock");
const upload = new FormData();
upload.set("channelId", dm.id);
upload.append("files", new File([new Uint8Array(32)], "zz-team.png", { type: "image/png" }));
calls.length = 0;
const sentFile = await internal.postAttachmentMessage(upload);
const [att] = await client`select id from connect.internal_attachment where message_id = ${sentFile.id}`;
const serve = app("src/app/(app)/internal/media/[id]/route.ts").GET;
check(sentFile.ok && (await serve(new Request("http://zz.localhost/"), { params: Promise.resolve({ id: att.id }) })).status === 200 && calls.length === 0, "a file in the chat is kept and served, nothing sent out");
await client`delete from connect.internal_attachment where id = ${att.id}`;
files.clear();

// ── only the invented people are shown, even with another row in the demo company ──
const data = app("src/app/(app)/internal/data.ts");
const presence = app("src/lib/presence.ts");
const dmOld = h.id("dm_old");
const ids = (list) => list.map((x) => x.id);
check(isDeepStrictEqual(ids(await internal.searchPeople("")), [mate]), "the directory is a positive list");
check((await internal.openDm(planted)).ok === false, "no direct chat with anyone else in the company");
check((await internal.addChannelMembers(room.id, [planted])).ok && !(await inRoom()).includes(planted), "nor is anyone else added to a channel");
// Rows that were there already: a channel membership, a message, a change, a direct chat.
await client`insert into connect.internal_channel_member (channel_id, member_id, state, role) values (${room.id}, ${planted}, 'member', 'member')`;
await client`insert into connect.internal_message (id, channel_id, author_member_id, body) values (${h.id("msg_old")}, ${room.id}, ${planted}, 'ZZTEST planted line https://example.invalid/p')`;
await client`insert into connect.internal_channel_event (id, channel_id, actor_member_id, action, target_member_id) values (${h.id("ev_old")}, ${room.id}, ${planted}, 'added', ${planted})`;
await client`insert into connect.internal_channel (id, company_id, kind, name, dm_key, created_by_member_id) values (${dmOld}, ${demo}, 'dm', 'ZZTEST planted', ${dmOld}, ${planted})`;
await client`insert into connect.internal_channel_member (channel_id, member_id) values (${dmOld}, ${planted}), (${dmOld}, ${reviewer})`;
await client`insert into connect.internal_message (id, channel_id, author_member_id, body) values (${h.id("msg_dm")}, ${dmOld}, ${planted}, 'ZZTEST planted direct')`;
await presence.touchPresence(planted, "/internal");
await presence.touchPresence(mate, "/internal");
const seen = async () => ({
  org: (await data.peopleOrg(demo)).has(planted),
  online: ids(await presence.companyPresence(demo)).includes(planted),
  recent: ids(await presence.recentPresence(demo)).includes(planted),
  members: ids(await data.channelMembers(room.id)).includes(planted),
  events: (await data.channelEvents(room.id)).some((e) => e.actor === "ZZTEST planted" || e.target === "ZZTEST planted"),
  author: (await data.channelMessages(room.id, reviewer)).some((m) => m.author === "ZZTEST planted" || m.authorId === planted),
  links: (await data.channelShared(room.id)).links.some((l) => l.by === "ZZTEST planted"),
  side: (await data.sidebar(demo, reviewer)).dms.some((d) => d.otherId === planted),
  chat: (await data.channelInfo(demo, dmOld, reviewer)) !== null,
  search: (await data.searchMessages(demo, reviewer, "planted direct")).length > 0,
});
const hidden = await seen();
check(Object.values(hidden).every((v) => v === false), `no org, presence, channel or direct-chat read shows them (${JSON.stringify(hidden)})`);
check(ids(await presence.companyPresence(demo)).includes(mate) && ids(await data.channelMembers(room.id)).includes(mate), "the invented colleague is still shown");
off();
const shownAgain = await seen();
check(Object.values(shownAgain).every((v) => v === true), `setting absent: all read as before (${JSON.stringify(shownAgain)})`);
on();

// ── nobody else is placed in or switched into the demo company ──
const boss = await h.member("boss", "real", "SUPER_ADMIN");
const bossMe = { id: boss, companyId: real, email: h.mail("boss"), role: "SUPER_ADMIN" };
const { companyChoices } = app("src/lib/companies.ts");
const { switchCompany, createCompany } = app("src/app/company-actions.ts");
const { toggleAccess } = app("src/app/(app)/settings/(center)/team/actions.ts");
const { approveFinal } = app("src/app/(app)/settings/(center)/team/access-actions.ts");
const demoRows = async (email) => (await client`select 1 from connect.member where company_id = ${demo} and email = ${email} and active`).length;
const offered = async () => ids(await companyChoices(h.db, bossMe)).includes(demo);
const switchIn = async () => {
  await h.as("boss");
  const f = new FormData();
  f.set("companyId", demo);
  await switchCompany(f).catch((e) => { if (e.message !== "redirect") throw e; });
};
const tick = async () => {
  await h.as("boss");
  const f = new FormData();
  for (const [k, v] of Object.entries({ email: h.mail("ticked"), companyId: demo, on: "0", role: "AGENT" })) f.set(k, v);
  return toggleAccess(f);
};
check(!(await offered()), "a Super Admin is not offered the demo company");
await switchIn();
check((await demoRows(h.mail("boss"))) === 0, "nor switched into it by a hand-posted id");
const ticked = await tick();
check(ticked.ok === false && ticked.why === "demoCompany" && (await demoRows(h.mail("ticked"))) === 0, `the Team tick is refused (${ticked.why})`);
await client`insert into connect.access_request (id, company_id, name, email, status) values (${h.id("req_demo")}, ${real}, 'ZZTEST asker', ${h.mail("approved")}, 'pending_final')`;
await h.as("boss");
const approved = await approveFinal(h.id("req_demo"), "AGENT", [demo], false);
check(approved.ok === false && (await demoRows(h.mail("approved"))) === 0, "approving a request cannot give it either");
await h.as("boss");
const copy = await createCompany(CODE);
check(copy.ok === false && (await client`select 1 from connect.company where upper(code) = ${CODE}`).length === 1, "no second company may take its code");
off();
check(await offered(), "setting absent: offered like any Connect-only company");
await switchIn();
check((await demoRows(h.mail("boss"))) === 1, "setting absent: the switch goes through");
check((await tick()).ok && (await demoRows(h.mail("ticked"))) === 1, "setting absent: so does the tick");
on();
await client`delete from connect.member where company_id = ${demo} and email in (${h.mail("boss")}, ${h.mail("ticked")})`;
await client`delete from connect.access_request where id = ${h.id("req_demo")}`;
await client`delete from connect.role_override where email like ${`${T.toLowerCase()}%`}`;
await h.as("reviewer");

// A report sent from another company about someone here is not shown to the reviewer's side.
const { listReports } = app("src/lib/staff-safety.ts");
await client`insert into connect.staff_report (id, company_id, reporter_member_id, reporter_email, reported_member_id, reported_email, reported_company_id, kind, target, reason)
  values (${h.id("rep")}, ${real}, ${staff}, ${h.mail("staff")}, ${mate}, ${h.mail("mate")}, ${demo}, 'person', ${h.mail("mate")}, 'other')`;
const asReviewer = { id: reviewer, email: EMAIL, companyId: demo };
check(!(await listReports(h.db, asReviewer)).some((r) => r.id === h.id("rep")), "reports: only the reviewer's own company's");
check((await listReports(h.db, { ...asReviewer, email: h.mail("boss") })).some((r) => r.id === h.id("rep")), "anyone else managing that company still sees it");

// Access requests belong to no company of their own.
const { openRequests } = app("src/lib/access-requests.ts");
await client`insert into connect.access_request (id, company_id, name, email, status) values (${h.id("req")}, ${real}, 'ZZTEST asker', ${h.mail("asker")}, 'pending_manager')`;
check((await openRequests(reviewer, true)).length === 0, "the reviewer is shown no access request, whatever they could approve");
check((await openRequests(staff, true)).some((r) => r.id === h.id("req")), "staff still see them");

// Billing and the Settings counts.
const { loadBilling, pickMonth } = app("src/lib/billing.ts");
const { companyCount, channelCount } = app("src/lib/settings-counts.ts");
const only = R.reviewOnly({ email: EMAIL, companyId: demo });
check(only === demo && R.reviewOnly({ email: h.mail("staff"), companyId: real }) === null, "only the reviewer is limited");
calls.length = 0;
const bill = await loadBilling(pickMonth(undefined).month, only);
check(bill.companies.length === 1 && bill.companies[0].id === demo && bill.bill.ok && bill.bill.numbers.length <= 1 && bill.bill.unassigned.length === 0 && calls.length === 0, "billing: the demo company alone, an invented bill, Meta not asked");
check((await loadBilling(pickMonth(undefined).month, null)).companies.some((c) => c.id === real), "billing: anyone else's is unchanged");
check((await companyCount(h.db, only))[0].n === 1 && (await companyCount(h.db, null))[0].n > 1, "settings menu: one company for the reviewer");
check((await channelCount(h.db, only))[0].n === 0, "settings menu: none of another company's numbers");

// Contacts.
await client`insert into connect.contact (id, company_id, name, phone) values (${h.id("ct_other")}, ${real}, 'ZZTEST other', ${`000other${T}`})`;
await client`insert into connect.tag (id, company_id, name) values (${h.id("tag")}, ${demo}, ${`ZZTEST ${T}`})`;
const added = new FormData();
added.set("phone", "600000000099");
added.set("name", "ZZTEST added (demo)");
check((await contacts.addContact({}, added)).ok === true, "the reviewer adds a contact");
const [mine] = await client`select id from connect.contact where company_id = ${demo} and phone = '600000000099'`;
check((await tags.setContactTag(mine.id, h.id("tag"), true)).ok, "and tags it");
check((await tags.setContactTag(h.id("ct_other"), h.id("tag"), true)).ok === false, "a contact of another company is out of reach");
// Changed with the rule (December 2026): the reviewer now manages the demo company's own tags, and only those.
await client`insert into connect.tag (id, company_id, name) values (${h.id("tag_other")}, ${real}, ${`ZZTEST other ${T}`})`;
check((await tags.createTag(`zz ${T}`, "#000000")).ok === true, "the reviewer adds a tag");
check((await client`select company_id from connect.tag where name = ${`zz ${T}`}`).every((r) => r.company_id === demo), "in the demo company alone");
await tags.updateTag(h.id("tag_other"), "zz changed", "#000000");
check((await tags.deleteTagEverywhere(h.id("tag_other"))).ok === false, "another company's tag cannot be deleted");
check((await client`select name from connect.tag where id = ${h.id("tag_other")}`)[0]?.name === `ZZTEST other ${T}`, "nor renamed");
await client`delete from connect.tag where name = ${`zz ${T}`} or id = ${h.id("tag_other")}`;
await client`delete from connect.contact_tag where tag_id = ${h.id("tag")}`;
await client`delete from connect.tag where id = ${h.id("tag")}`;

// A demo company payment never goes to the ERP, and its slip is not read.
const erpPay = app("src/lib/sync/erp-payments.ts");
await erpPay.ensurePaymentErpColumns(h.db);
for (const [key, companyId] of [["pd", demo], ["pr", real]]) {
  await client`insert into connect.contact (id, company_id, name, phone) values (${h.id(`ct_${key}`)}, ${companyId}, 'ZZTEST', ${`000${key}${T}`})`;
  await client`insert into connect.payment (id, contact_id, amount, status, receipt_media_url) values (${h.id(key)}, ${h.id(`ct_${key}`)}, 1, 'VERIFIED', 'media:zz')`;
}
const syncState = async (key) => (await client`select erp_sync from connect.payment where id = ${h.id(key)}`)[0].erp_sync;
calls.length = 0;
const skipped = await erpPay.pushPaymentToErp(h.id("pd"));
await erpPay.onPaymentVerified(h.db, h.id("pd"));
check(skipped.done === "skipped" && (await syncState("pd")) === null && calls.length === 0, "the demo payment is refused at the start, nothing written or sent");
check((await erpPay.pushPaymentToErp(h.id("pr"))).done !== "skipped" && (await syncState("pr")) !== null, "a real company's payment is pushed as before");
off();
check((await erpPay.pushPaymentToErp(h.id("pd"))).done !== "skipped", "setting absent: no company is a demo one");
on();

await client`delete from connect.payment where id in (${h.id("pd")}, ${h.id("pr")})`;
await client`delete from connect.staff_report where company_id in (${demo}, ${real})`;
await client`delete from connect.staff_block where blocker_email = ${EMAIL.toLowerCase()}`;
await client`delete from connect.staff_rules_agreed where email like ${`${T.toLowerCase()}%`}`;
await client`delete from connect.access_request where id = ${h.id("req")}`;
const rooms = client`select id from connect.internal_channel where company_id in (${demo}, ${real})`;
await client`delete from connect.internal_message where channel_id in (${rooms})`;
await client`delete from connect.internal_channel_member where channel_id in (${rooms})`;
await client`delete from connect.internal_channel_event where channel_id in (${rooms})`;
await client`delete from connect.internal_channel where company_id in (${demo}, ${real})`;
await client`delete from connect.contact where company_id = ${demo} and phone = '600000000099'`;
await client`delete from connect.member where id = ${mate}`;
await h.as("staff");

// ── sends ──
for (const [key, companyId] of [["demo", demo], ["real", real]]) {
  await client`insert into connect.channel (id, company_id, display_name, phone) values (${h.id(`ch_${key}`)}, ${companyId}, 'ZZTEST', '000')`;
  await client`insert into connect.contact (id, company_id, name, phone) values (${h.id(`ct_${key}`)}, ${companyId}, 'ZZTEST (demo)', ${`000${key}`})`;
  await client`insert into connect.conversation (id, channel_id, contact_id, window_expires_at, assigned_agent_id)
    values (${h.id(`cv_${key}`)}, ${h.id(`ch_${key}`)}, ${h.id(`ct_${key}`)}, now() + interval '1 day', ${key === "demo" ? reviewer : staff})`;
}
// The real company's number is its own, so this does not depend on which company
// is first in a database other smokes have used.
await client`update connect.channel set phone_number_id = ${h.id("pn_real")} where id = ${h.id("ch_real")}`;
const chat = h.id("cv_demo");
const { sendMessage } = app("src/app/actions.ts");
const media = app("src/app/(app)/inbox/media-actions.ts");
const transport = app("src/lib/whatsapp/transport.ts");
const count = async (conversationId) => (await client`select count(*)::int as n from connect.message where conversation_id = ${conversationId}`)[0].n;
const form = (fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

on();
await h.as("reviewer");
calls.length = 0;
await sendMessage(form({ conversationId: chat, body: "ZZTEST hello", kind: "reply" }));
const voice = await media.sendVoiceNote(form({ conversationId: chat, audio: new Blob([new Uint8Array(64)], { type: "audio/ogg" }), durationMs: "2000" }));
const photo = await media.sendAttachment(form({ conversationId: chat, file: new File([new Uint8Array(64)], "zz.png", { type: "image/png" }) }));
const doc = await media.sendAttachment(form({ conversationId: chat, file: new File([new Uint8Array(64)], "zz.pdf", { type: "application/pdf" }) }));
const card = await media.sendContactCard(form({ conversationId: chat, contactId: h.id("ct_demo") }));
check(voice.ok && photo.ok && doc.ok && card.ok, `voice, photo, file and contact card send without a number (${[voice, photo, doc, card].map((r) => r.error ?? "ok")})`);
const sent = await client`select type, status, interactive_payload as p from connect.message where conversation_id = ${chat}`;
check(sent.length === 5 && sent.every((m) => m.status === "SENT"), "all five are stored as sent");
check(calls.length === 0, `nothing went to Meta (${calls})`);
check(files.size === 3 && sent.filter((m) => m.p?.r2Key && files.has(m.p.r2Key)).length === 3, "voice, photo and file are kept in our own storage");

// Nothing automatic acts there.
check((await transport.sendOutbound(chat, "ZZTEST bot")) === null && (await count(chat)) === 5 && calls.length === 0, "an automatic send is refused and leaves no row");
const { enrollContactInDrip } = app("src/lib/drip.ts");
check((await enrollContactInDrip(h.db, "zz-none", h.id("ct_demo"))) === "not_live", "no drip enrolment");
const { maybeAutoReply } = app("src/lib/auto-reply/run.ts");
check((await maybeAutoReply(h.db, { conversationId: chat, companyId: demo, inboundMessageId: "zz" })) === null, "no auto reply");

// The chat header counts down the reply window, except in the demo company,
// whose chats are kept open for years (the countdown read "87599h left").
const Page = app("src/app/(app)/inbox/[id]/page.tsx").default;
const timers = async (who, conversationId) => {
  await h.as(who);
  const found = [];
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    if (n.type?.name === "WindowTimer") found.push(n.props.expiresAt);
    walk(n.props?.children);
  };
  walk(await Page({ params: Promise.resolve({ id: conversationId }) }));
  return found;
};
check((await timers("reviewer", chat)).length === 0, "no countdown in a demo company chat");
const realTimers = await timers("staff", h.id("cv_real"));
check(realTimers.length === 2 && realTimers.every(Boolean), `a real company keeps both countdowns (${realTimers})`);
off();
check((await timers("reviewer", chat)).length === 2, "setting absent: the demo chat counts down as before");
on();
await h.as("reviewer");

// A real company still sends, and so does this one with the setting absent.
await transport.sendOutbound(h.id("cv_real"), "ZZTEST real", { isBot: false });
check(calls.length === 1, "a real company still reaches Meta with the setting on");
off();
calls.length = 0;
// As before this rule: a channel with no number fails the send, a numbered one calls Meta.
const unnumbered = await transport.sendOutbound(chat, "ZZTEST absent");
check(unnumbered.status === "FAILED" && calls.length === 0, "setting absent: a demo channel with no number fails as before");
await client`update connect.channel set phone_number_id = ${h.id("pn_demo")} where id = ${h.id("ch_demo")}`;
await transport.sendOutbound(chat, "ZZTEST absent, numbered", { isBot: false });
check(calls.length === 1 && (await count(chat)) === 7, "setting absent: the same channel sends through Meta as before");

await client`delete from connect.message where conversation_id in (${chat}, ${h.id("cv_real")})`;
await client`delete from connect.conversation where id in (${chat}, ${h.id("cv_real")})`;
// ── the one-step set-up (scripts/store-review-setup.command): answers in, account ready ──
const scratch = mkdtempSync(join(tmpdir(), "review-setup-"));
const fake = join(scratch, "wrangler.js");
const puts = join(scratch, "puts.txt");
writeFileSync(fake, `const fs = require("fs"); const a = process.argv.slice(2);
  if (a[0] === "secret") fs.appendFileSync(${JSON.stringify(puts)}, a[2] + "=" + fs.readFileSync(0) + "\\n");`);
const SETUP_EMAIL = h.mail("setup");
const setup = (...answers) => spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/store-review-demo-data.ts", "--prompt"],
  { cwd: h.root, env: { ...process.env, STORE_REVIEW_WRANGLER_JS: fake }, input: answers.join("\n"), encoding: "utf8" });
const hadDemo = (await client`select 1 from connect.company where upper(code) = 'DEMO'`).length > 0;
const no = setup(process.env.DATABASE_URL, SETUP_EMAIL, "");
check(no.status === 0 && /Nothing was changed/.test(no.stdout) && !existsSync(puts), `without CREATE nothing is set or written ${no.stderr}`);
const made = setup(process.env.DATABASE_URL, SETUP_EMAIL, "CREATE");
check(made.status === 0 && /Written/.test(made.stdout), `the set-up runs ${made.stdout}${made.stderr}`);
check(readFileSync(puts, "utf8") === `STORE_REVIEW_COMPANY_CODE=DEMO\nSTORE_REVIEW_EMAIL=${SETUP_EMAIL}\n`, "both settings are handed to the Worker");
const placed = await client`select c.code, m.role::text as role from connect.member m join connect.company c on c.id = m.company_id where m.email = ${SETUP_EMAIL}`;
check(placed.length === 1 && placed[0].code.toUpperCase() === "DEMO", "the review account is in the demo company and nowhere else");
check(!made.stdout.includes(SETUP_EMAIL) && !made.stdout.includes(process.env.DATABASE_URL), "neither answer is printed");
check(setup(process.env.DATABASE_URL, SETUP_EMAIL, "CREATE").status === 0, "it is run again without harm");
// What Team chat and Contacts show the account that was just made.
const [placedRow] = await client`select id, company_id from connect.member where email = ${SETUP_EMAIL}`;
const teamRows = async () => (await client`select
  (select count(*) from connect.member where company_id = ${placedRow.company_id} and email like 'demo-colleague-%@example.invalid')::int as people,
  (select count(*) from connect.internal_channel where company_id = ${placedRow.company_id})::int as channels,
  (select count(*) from connect.internal_message where id like 'storereview_team_%')::int as messages,
  (select count(*) from connect.contact where company_id = ${placedRow.company_id})::int as contacts`)[0];
const seeded = await teamRows();
check(isDeepStrictEqual({ ...seeded }, { people: 3, channels: 3, messages: 8, contacts: 6 }), `colleagues, channels, messages and contacts are there, once (${JSON.stringify(seeded)})`);
on();
process.env.STORE_REVIEW_EMAIL = SETUP_EMAIL;
process.env.STORE_REVIEW_COMPANY_CODE = "DEMO";
h.jar.clear();
h.jar.set(app("src/lib/erp-auth.ts").SESSION_COOKIE, await app("src/lib/erp-auth.ts").signSession(placedRow.id, "zztest-session-secret"));
const { sidebar } = app("src/app/(app)/internal/data.ts");
const side = await sidebar(placedRow.company_id, placedRow.id);
check(side.channels.length === 2 && side.dms.length === 1 && side.channels.every((c) => c.lastBody), "the account sees two channels and a direct chat with messages");
check((await internal.searchPeople("")).length === 3, "and the three invented colleagues");
const contactScope = app("src/lib/contact-scope.ts");
const scope = await contactScope.contactScope(h.db, { id: placedRow.id, role: "AGENT", companyId: placedRow.company_id, name: "Store Reviewer" });
const { contactsWhere } = app("src/app/(app)/contacts/queries.ts");
const { contact } = app("src/db/schema.ts");
check((await h.db.$count(contact, contactsWhere(placedRow.company_id, { scope }))) === 6, "and all six invented contacts");
// The account adds a contact of its own; the set-up still runs again and keeps it.
const own = new FormData();
own.set("phone", "600000000098");
own.set("name", "ZZTEST own (demo)");
check((await contacts.addContact({}, own)).ok === true, "the set-up account adds a contact");
check((await contacts.importContactsChunk({ rows: [{ line: 2, phone: "600000000097", name: "ZZTEST listed (demo)", attributes: { sales_person: "zz someone" } }], final: true })).ok === true, "and one from a file");
off();
const again = setup(process.env.DATABASE_URL, SETUP_EMAIL, "CREATE");
check(again.status === 0 && /Read back: .*6 invented contacts/.test(again.stdout) && (await teamRows()).contacts === 8, `the set-up runs again and keeps it ${again.stdout}${again.stderr}`);
// A contact that account did not add still stops it.
await client`insert into connect.contact (id, company_id, name, phone, source) values (${h.id("ct_stray")}, ${placedRow.company_id}, 'ZZTEST stray', ${`000stray${T}`}, 'manual')`;
const strayed = setup(process.env.DATABASE_URL, SETUP_EMAIL, "CREATE");
check(strayed.status === 1 && /contacts this script did not make/.test(strayed.stderr), `a contact it did not add stops the set-up ${strayed.stderr}`);
await client`delete from connect.contact where id = ${h.id("ct_stray")}`;
// Another person placed in the demo company: the set-up refuses, their name would show.
const outsider = await h.member("outsider", "demo", "AGENT");
await client`update connect.member set company_id = ${placedRow.company_id} where id = ${outsider}`;
const blocked = setup(process.env.DATABASE_URL, SETUP_EMAIL, "CREATE");
check(blocked.status === 1 && /other people/.test(blocked.stderr) && !blocked.stderr.includes("ZZTEST outsider"), `another person in the demo company stops the set-up ${blocked.stderr}`);
await client`delete from connect.member where id = ${outsider}`;
// ── the same set-up run by the workflow: no questions, nothing secret in the log ──
rmSync(puts);
await client`delete from connect.message where id like 'storereview_message_%'`;
const rowsNow = async () => (await client`select (select count(*) from connect.member where email = ${SETUP_EMAIL})::int as m, (select count(*) from connect.message where id like 'storereview_message_%')::int as n`)[0];
const run = (env) => spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/store-review-demo-data.ts", "--workflow"],
  { cwd: h.root, env: { ...process.env, STORE_REVIEW_WRANGLER_JS: fake, STORE_REVIEW_EMAIL: ` ${SETUP_EMAIL.toUpperCase()} `, STORE_REVIEW_COMPANY_CODE: "", MODE: "", CONFIRM: "", ...env }, input: "", encoding: "utf8" });
/** What a reader of the log sees: GitHub takes the ::add-mask:: lines out. */
const logOf = (r) => `${r.stdout}${r.stderr}`.split("\n").filter((l) => !l.startsWith("::add-mask::")).join("\n").toLowerCase();
const dbUrl = new URL(process.env.DATABASE_URL);
const quiet = (r) => [SETUP_EMAIL, process.env.DATABASE_URL, dbUrl.host].every((v) => !logOf(r).includes(v.toLowerCase()));
const plain0 = run({});
check(plain0.status === 0 && /Plan: nothing written/.test(plain0.stdout) && !existsSync(puts) && (await rowsNow()).n === 0 && quiet(plain0), `no mode is a plan ${plain0.stderr}`);
check(plain0.stdout.includes(`::add-mask::${SETUP_EMAIL}\n`) && plain0.stdout.includes(`::add-mask::${dbUrl.host}\n`), "the address and the database host are masked");
for (const env of [{ MODE: "apply" }, { MODE: "apply", CONFIRM: "yes" }, { MODE: "APPLY", CONFIRM: "CREATE" }, { STORE_REVIEW_EMAIL: "" }]) {
  const r = run(env);
  check(r.status === 1 && /Refused/.test(r.stderr) && !existsSync(puts) && (await rowsNow()).n === 0 && quiet(r), `refused with nothing set or written (${JSON.stringify(Object.keys(env))}) ${r.stderr}`);
}
const applied = run({ MODE: "apply", CONFIRM: "CREATE" });
check(applied.status === 0 && /Read back: /.test(applied.stdout) && quiet(applied), `the workflow writes and reads back ${applied.stdout}${applied.stderr}`);
check(readFileSync(puts, "utf8") === `STORE_REVIEW_COMPANY_CODE=DEMO\nSTORE_REVIEW_EMAIL=${SETUP_EMAIL}\n`, "it hands the Worker the same two settings");
check((await rowsNow()).m === 1 && (await rowsNow()).n === 10, "the account and the invented messages are there");
check(run({ MODE: "apply", CONFIRM: "CREATE" }).status === 0 && (await rowsNow()).m === 1 && (await rowsNow()).n === 10, "run again without harm");
// Cloudflare says no (a preview version is newer than the live one): no data, and its words are not printed.
await client`delete from connect.message where id like 'storereview_message_%'`;
writeFileSync(fake, `if (process.argv[2] === "secret") { console.error("latest version of your Worker isn't currently deployed " + require("fs").readFileSync(0)); process.exit(1); }`);
const no2 = run({ MODE: "apply", CONFIRM: "CREATE" });
check(no2.status === 1 && /Deploy Houzs Connect/.test(no2.stderr) && (await rowsNow()).n === 0 && quiet(no2), `secrets first: none set, no data ${no2.stderr}`);
const down = run({ DATABASE_URL: "postgres://zzuser.zzref:zzpass@127.0.0.1:1/postgres?sslmode=disable" });
check(down.status === 1 && /failed \(code /.test(down.stderr) && !/zzref|zzpass|127\.0\.0\.1/.test(logOf(down)), `a database failure prints its code only ${down.stderr}`);
await client`delete from connect.message where id like 'storereview_message_%'`;
await client`delete from connect.conversation where id like 'storereview_chat_%'`;
await client`delete from connect.contact_tag where contact_id like 'storereview_contact_%'`;
await client`delete from connect.tag where id like 'storereview_tag_%'`;
for (const t of ["internal_message", "internal_channel_member", "internal_channel_event"])
  await client.unsafe(`delete from connect.${t} where channel_id like 'storereview_%'`);
await client`delete from connect.internal_channel where id like 'storereview_%'`;
await client`delete from connect.member where id like 'storereview_colleague_%'`;
await client`delete from connect.contact where source = 'store-review-demo'`;
await client`delete from connect.contact where phone = '600000000098'`;
await client`delete from connect.channel where id like 'storereview_channel_%'`;
await client`delete from connect.member where email = ${SETUP_EMAIL}`;
if (!hadDemo) await client`delete from connect.company where id = 'storereview_company'`;
rmSync(scratch, { recursive: true, force: true });

await h.cleanup();
done("store review");
