// The store review account (src/lib/store-review.ts): the App Store and Google
// Play reviewers sign in to a demo company and nothing they do reaches a real
// company or WhatsApp. Against a throwaway localhost Postgres, through the real
// server actions. Meta is a stand-in fetch that only counts calls, the bucket is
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
check(R.reviewRows(h.mail("staff"), rows) === rows, "anyone else keeps every row");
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
check(written.some((m) => m.email === h.mail("granted") && m.erpCompanyId === 2), "an explicit grant to the demo company still counts");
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
check(isDeepStrictEqual(await myModules(), ["inbox"]), "the reviewer opens Service only");
const hub = await hubFor();
check(hub instanceof Response && hub.status === 401, "IT Support refuses the reviewer");
check((await internal.openDm(staff)).ok === false, "the reviewer cannot message a colleague");
check((await internal.searchPeople("ZZTEST")).length === 0, "the reviewer cannot read the staff directory");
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
check((await rowsNow()).m === 1 && (await rowsNow()).n === 8, "the account and the invented messages are there");
check(run({ MODE: "apply", CONFIRM: "CREATE" }).status === 0 && (await rowsNow()).m === 1 && (await rowsNow()).n === 8, "run again without harm");
// Cloudflare says no (a preview version is newer than the live one): no data, and its words are not printed.
await client`delete from connect.message where id like 'storereview_message_%'`;
writeFileSync(fake, `if (process.argv[2] === "secret") { console.error("latest version of your Worker isn't currently deployed " + require("fs").readFileSync(0)); process.exit(1); }`);
const no2 = run({ MODE: "apply", CONFIRM: "CREATE" });
check(no2.status === 1 && /Deploy Houzs Connect/.test(no2.stderr) && (await rowsNow()).n === 0 && quiet(no2), `secrets first: none set, no data ${no2.stderr}`);
const down = run({ DATABASE_URL: "postgres://zzuser.zzref:zzpass@127.0.0.1:1/postgres?sslmode=disable" });
check(down.status === 1 && /failed \(code /.test(down.stderr) && !/zzref|zzpass|127\.0\.0\.1/.test(logOf(down)), `a database failure prints its code only ${down.stderr}`);
await client`delete from connect.message where id like 'storereview_message_%'`;
await client`delete from connect.conversation where id like 'storereview_chat_%'`;
await client`delete from connect.contact where source = 'store-review-demo'`;
await client`delete from connect.channel where id like 'storereview_channel_%'`;
await client`delete from connect.member where email = ${SETUP_EMAIL}`;
if (!hadDemo) await client`delete from connect.company where id = 'storereview_company'`;
rmSync(scratch, { recursive: true, force: true });

await h.cleanup();
done("store review");
