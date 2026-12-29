// One-off: the demo company, the review account's place in it and invented chats,
// colleagues, Team chat messages, contacts and tags, for the App Store / Google
// Play reviewers. Run it only once the app build of the same commit is live: that
// build keeps the invented colleagues out of real staff's directory.
//
//   GitHub > Actions > "Store review account" > Run workflow   (the normal way;
//     runs this with --workflow and the stored secrets, docs/ARCHITECTURE.md 6d)
//
//   scripts/store-review-setup.command   (double-click, by hand), or
//   pnpm exec tsx scripts/store-review-demo-data.ts --prompt
//     asks for the database connection string (hidden) and the review address (shown), shows what
//     would happen, then sets the Worker's two STORE_REVIEW_* secrets and writes.
//
//   STORE_REVIEW_EMAIL=... STORE_REVIEW_COMPANY_CODE=... \
//     pnpm exec tsx scripts/store-review-demo-data.ts --company <code>          (dry run)
//     pnpm exec tsx scripts/store-review-demo-data.ts --company <code> --apply  (writes data only)
//
//   ... store-review-demo-data.ts --workflow
//     no questions, for a log anyone may read: MODE=plan (default) or apply with
//     CONFIRM=CREATE; prints no address, host or database message.
//
// Dry run unless --apply or CREATE is typed (--workflow: MODE and CONFIRM). It writes into the demo company and
// no other: --company must be STORE_REVIEW_COMPANY_CODE, and the company must
// hold no WhatsApp number, no contact other than this script's and the ones the
// review account added itself, and no other person. It creates no
// password: the reviewer signs in with their Houzs ERP account of the same
// address. Run it again and the existing rows are left as they are.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { and, eq, inArray, isNotNull, sql as q } from "drizzle-orm";
import { scriptDb } from "./_env";
import { channel, company, contact, contactTag, conversation, member, message, tag } from "../src/db/schema";
import { dmKey } from "../src/lib/internal-dm";
import { isReviewCode, isReviewEmail, REVIEW_COLLEAGUES, reviewColleagueId, storeReview } from "../src/lib/store-review";
import { ask } from "./lib/ask.mjs";
import { countReviewScreenRows, ensureReviewTables, REVIEW_SCREEN_ROWS, writeReviewScreenRows } from "./lib/review-screen-rows";

const SOURCE = "store-review-demo";
const YEARS_10 = 10 * 365 * 24 * 3600 * 1000;

// Every name and line is invented. No number starts 600 in real life: nothing
// follows Malaysia's country code with a 0. "AI" is a reply the chat marks as AI, with
// its Report button; every id is counted by place, so new lines go last.
const CHATS: { name: string; phone: string; lines: ["IN" | "OUT" | "AI", string][] }[] = [
  { name: "Demo Customer One (demo)", phone: "600000000001", lines: [["IN", "Hello, when will my sofa arrive?"], ["OUT", "Good morning. It is planned for Thursday."], ["IN", "Thursday afternoon please."]] },
  { name: "Demo Customer Two (demo)", phone: "600000000002", lines: [["IN", "Can you send me the invoice again?"], ["OUT", "Sure, I will send it today."], ["IN", "What time does the showroom close?"], ["AI", "The showroom closes at 8 pm today (demo)."]] },
  { name: "Demo Customer Three (demo)", phone: "600000000003", lines: [["IN", "The delivery was on time, thank you."], ["OUT", "Glad to hear it."], ["IN", "One cushion is missing."]] },
];

// Invented people for Team chat. Their addresses are in a domain nobody can hold,
// so none of them can sign in.
const COLLEAGUES: { name: string; phone: string; title: string }[] = [
  { name: "Demo Colleague One (demo)", phone: "600000000011", title: "Sales (demo)" },
  { name: "Demo Colleague Two (demo)", phone: "600000000012", title: "Delivery (demo)" },
  { name: "Demo Colleague Three (demo)", phone: "600000000013", title: "Service (demo)" },
];

// The app shows the review account these ids and no other person (lib/store-review.ts).
const colleagueIdsIn = (companyId: string) => Array.from({ length: REVIEW_COLLEAGUES }, (_, i) => reviewColleagueId(i, companyId));

// Who speaks: 0-2 a colleague above, "me" the review account.
type Line = [number | "me", string];
const ROOMS: { name: string; topic: string; lines: Line[] }[] = [
  { name: "general", topic: "Everyone (demo)", lines: [[0, "Good morning. The showroom opens at ten today."], [2, "Noted, thank you."], ["me", "I will be at the front desk."]] },
  { name: "delivery", topic: "Delivery runs (demo)", lines: [[1, "Two deliveries are planned for Thursday."], ["me", "Customer One asked for the afternoon."], [1, "Fine, that one goes last."]] },
];
const DIRECT: { with: number; lines: Line[] } = { with: 0, lines: [[0, "Can you follow up with Customer Three about the cushion?"], ["me", "Yes, today."]] };

// Customers without a chat: the Contacts page lists them as the review account's own (Sales person).
const CONTACTS: { name: string; phone: string; tag: number }[] = [
  { name: "Demo Contact Four (demo)", phone: "600000000021", tag: 0 },
  { name: "Demo Contact Five (demo)", phone: "600000000022", tag: 1 },
  { name: "Demo Contact Six (demo)", phone: "600000000023", tag: 0 },
];
// The one invented contact that has said no to marketing; the others may be picked for a campaign or broadcast.
const OPTED_OUT = CHATS.length + CONTACTS.length - 1;
const optedInIds = (companyId: string) => Array.from({ length: OPTED_OUT }, (_, i) => `storereview_contact_${i}_${companyId}`);
const TAGS: { name: string; color: string }[] = [
  { name: "Follow up (demo)", color: "#b45309" },
  { name: "Showroom visit (demo)", color: "#16695f" },
];

// GitHub Actions logs of this repository may be public.
const workflow = process.argv.includes("--workflow");

function refuse(why: string): never {
  console.error(`Refused: ${why}`);
  process.exit(1);
}

/** wrangler, on this repository's wrangler.toml. Values go in on its input, never as arguments. */
function wrangler(args: string[], options: { input?: string; stdio?: "inherit" } = {}) {
  const bin = process.env.STORE_REVIEW_WRANGLER_JS || resolve("node_modules/wrangler/bin/wrangler.js");
  const r = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", ...options });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function signedIn(): boolean {
  const who = wrangler(["whoami"]);
  return who.ok && !/not authenticated/i.test(who.out);
}

/** Hide these from the run's log, whatever prints them later (GitHub's ::add-mask::). */
function mask(email: string, databaseUrl: string) {
  const values = [email, email.trim(), email.trim().toLowerCase(), databaseUrl];
  try {
    const u = new URL(databaseUrl);
    const user = decodeURIComponent(u.username);
    values.push(u.host, u.hostname, u.password, decodeURIComponent(u.password));
    // The pooler login is <role>.<project ref>.
    if (user.includes(".")) values.push(user, user.slice(user.indexOf(".") + 1));
    const direct = /^db\.([a-z0-9]+)\.supabase\./.exec(u.hostname);
    if (direct) values.push(direct[1]);
  } catch {
    // Not a URL: the whole value is still masked.
  }
  for (const v of new Set(values)) if (v && !/[\r\n]/.test(v)) console.log(`::add-mask::${v}`);
}

/** The two settings that lock the account down, set before anything of the demo company exists here. */
function putSecrets(email: string, code: string) {
  // A workflow run has CLOUDFLARE_API_TOKEN and nobody to sign in.
  if (!workflow && !signedIn()) {
    console.log("Cloudflare needs a sign-in. A browser window opens: sign in to the company account and press Allow.");
    wrangler(["login"], { stdio: "inherit" });
    if (!signedIn()) refuse("Cloudflare is not signed in. Nothing was changed.");
  }
  for (const [name, value] of [["STORE_REVIEW_COMPANY_CODE", code], ["STORE_REVIEW_EMAIL", email]]) {
    const put = wrangler(["secret", "put", name], { input: value });
    if (put.ok) continue;
    // Wrangler's words are not printed; this one case has a known way out (a pull request preview is newer than the live version).
    const undeployed = /latest version of your Worker isn't currently deployed/i.test(put.out);
    refuse(`Cloudflare did not take ${name}. No data was written. ${undeployed ? 'Run the "Deploy Houzs Connect" workflow on main, then run this again.' : "Tell Claude."}`);
  }
  console.log("Set on the Worker: STORE_REVIEW_EMAIL and STORE_REVIEW_COMPANY_CODE.");
}

/** Read back on a connection of its own: what is there now, not what was sent. */
async function readBack(companyId: string) {
  const { db, sql } = scriptDb();
  try {
    const review = storeReview();
    const companies = (await db.select().from(company)).filter((c) => isReviewCode(c.code, review));
    const held = (await db.select().from(member)).filter((m) => isReviewEmail(m.email, review));
    const channels = await db.select().from(channel).where(eq(channel.companyId, companyId));
    const contacts = await db.select().from(contact).where(eq(contact.companyId, companyId));
    const chatIds = CHATS.map((_, i) => `storereview_chat_${i}_${companyId}`);
    const chats = await db.select().from(conversation).where(inArray(conversation.id, chatIds));
    const messageIds = CHATS.flatMap((c, i) => c.lines.map((_, j) => `storereview_message_${i}_${j}_${companyId}`));
    const messages = await db.select().from(message).where(inArray(message.id, messageIds));
    const channelId = `storereview_channel_${companyId}`;
    const counted = async (s: ReturnType<typeof q>) => Number(((await db.execute(s)) as unknown as { n: number }[])[0]?.n ?? 0);
    const colleagues = (await db.select().from(member).where(eq(member.companyId, companyId))).filter((m) => colleagueIdsIn(companyId).includes(m.id));
    // The reviewer may have added contacts of their own: the invented ones are looked for by id.
    const contactIds = [...CHATS, ...CONTACTS].map((_, i) => `storereview_contact_${i}_${companyId}`);
    const invented = contacts.filter((c) => contactIds.includes(c.id) && c.source === SOURCE);
    const teamLines = await counted(q`select count(*)::int as n from connect.internal_message where id like ${"storereview_team_%_" + companyId}`);
    const wanted = ROOMS.reduce((n, r) => n + r.lines.length, DIRECT.lines.length);
    const tagged = await counted(q`select count(*)::int as n from connect.contact_tag where contact_id like ${"storereview_contact_%_" + companyId}`);
    const wrong = [
      !(companies.length === 1 && companies[0].id === companyId) && "the demo company",
      !(held.length === 1 && held[0].companyId === companyId && held[0].active) && "the review account's place in it",
      !(channels.some((c) => c.id === channelId) && channels.every((c) => !c.phoneNumberId)) && "the channel with no number",
      invented.length !== contactIds.length && "the invented contacts",
      tagged < CONTACTS.length && "the contact tags",
      invented.some((c) => optedInIds(companyId).includes(c.id) && !c.marketingOptIn) && "the marketing choices",
      colleagues.length !== COLLEAGUES.length && "the invented colleagues",
      teamLines !== wanted && "the Team chat messages",
      !(chats.length === chatIds.length && chats.every((c) => c.channelId === channelId)) && "the chats",
      messages.length !== messageIds.length && "the messages",
      messages.filter((m) => m.isBot && (m.interactivePayload as { ai?: unknown } | null)?.ai === true).length !== 1 && "the AI reply",
      (await countReviewScreenRows(db, companyId)) !== REVIEW_SCREEN_ROWS && "the rows behind the other screens",
    ].filter(Boolean);
    if (wrong.length) refuse(`read back after writing, this is not as expected: ${wrong.join(", ")}. Tell Claude.`);
    console.log(`Read back: 1 demo company, the review account in it and nowhere else, 1 channel with no number, ${invented.length} invented contacts, ${chats.length} chats, ${messages.length} messages, ${colleagues.length} invented colleagues, ${teamLines} Team chat messages.`);
  } finally {
    await sql.end();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const prompt = args.includes("--prompt");
  let apply = args.includes("--apply");
  const wanted = prompt || workflow ? "DEMO" : args[args.indexOf("--company") + 1];
  if (workflow) {
    if (prompt) refuse("--workflow asks nothing: leave out --prompt.");
    process.env.STORE_REVIEW_COMPANY_CODE = wanted;
    const email = (process.env.STORE_REVIEW_EMAIL ?? "").trim();
    mask(process.env.STORE_REVIEW_EMAIL ?? "", process.env.DATABASE_URL ?? "");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) refuse("the STORE_REVIEW_EMAIL repository secret is missing or is not an email address. Nothing was changed.");
    if (!process.env.DATABASE_URL) refuse("the DATABASE_URL repository secret is empty. Nothing was changed.");
    const mode = process.env.MODE || "plan";
    if (mode !== "plan" && mode !== "apply") refuse("MODE is plan or apply. Nothing was changed.");
    apply = mode === "apply";
    if (apply && (process.env.CONFIRM ?? "").trim().toUpperCase() !== "CREATE") refuse("apply needs CREATE in the confirm box. Nothing was changed.");
  }
  if (prompt) {
    const url = (await ask("Paste the database connection string (nothing will show), then press Enter: ")).replace(/^(["'])(.*)\1$/, "$2");
    process.env.DATABASE_URL = url;
    if (/\[YOUR[-_ ]PASSWORD\]/i.test(url)) refuse("[YOUR-PASSWORD] is still in it: put the database password there. Nothing was changed.");
    // Shown as typed: the lock here is by this address alone, so a typo must be visible.
    const email = await ask("The review account's email address (it shows: check it letter by letter): ", { shown: true });
    process.env.STORE_REVIEW_EMAIL = email;
    process.env.STORE_REVIEW_COMPANY_CODE = wanted;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) refuse("that is not an email address. Nothing was changed.");
    if (!url) refuse("no connection string. Nothing was changed.");
  }
  const { db, sql } = scriptDb();
  try {
    const review = storeReview();
    if (!review.email || !review.companyCode) refuse("STORE_REVIEW_EMAIL and STORE_REVIEW_COMPANY_CODE must both be set.");
    if (!(prompt || workflow || args.includes("--company")) || !isReviewCode(wanted, review)) refuse("--company must name the store review demo company.");
    const matches = (await db.select().from(company)).filter((c) => isReviewCode(c.code, review));
    if (matches.length > 1) refuse(`expected one company with that code, found ${matches.length}.`);
    // Not there yet: made here. The ERP copy later matches it by its code.
    const demo = matches[0] ?? { id: "storereview_company", code: review.companyCode };

    const numbered = await db.query.channel.findFirst({ where: and(eq(channel.companyId, demo.id), isNotNull(channel.phoneNumberId)) });
    if (numbered) refuse("that company has a WhatsApp number. It is not a demo company.");
    const held = (await db.select().from(member)).filter((m) => isReviewEmail(m.email, review));
    if (held.some((m) => m.companyId !== demo.id)) refuse("the review address already has access to another company. Remove it there first.");
    const others = (await db.select().from(member).where(and(eq(member.companyId, demo.id), eq(member.active, true))))
      .filter((m) => !isReviewEmail(m.email, review) && !colleagueIdsIn(demo.id).includes(m.id));
    if (others.length) refuse(`that company has ${others.length} other people in it, whose names the review account would see. Take them off it on Settings, Team, then run this again.`);
    const reviewer = held[0] ?? { id: `storereview_member_${demo.id}`, name: "Store Reviewer" };
    // Contacts the review account added itself stay: added by hand or from a file, with itself as Sales person.
    const own = (c: { source: string | null; attributes: unknown }) =>
      (c.source === "manual" || c.source === "csv") && (c.attributes as { sales_person?: unknown } | null)?.sales_person === reviewer.name;
    const foreign = (await db.select().from(contact).where(eq(contact.companyId, demo.id))).some((c) => c.source !== SOURCE && !own(c));
    if (foreign) refuse("that company holds contacts this script did not make.");

    const lines = CHATS.reduce((n, c) => n + c.lines.length, 0);
    console.log(`${matches.length ? "Company" : "New company"} ${demo.code}, ${held.length ? "review account already in it" : "review account added to it"}: 1 channel with no number, ${CHATS.length + CONTACTS.length} invented contacts, ${CHATS.length} chats, ${lines} messages, ${COLLEAGUES.length} invented colleagues, ${ROOMS.length} Team chat channels and 1 direct chat.`);
    if (prompt) apply = (await ask("Type CREATE and press Enter to do it (anything else changes nothing): ", { shown: true })).toUpperCase() === "CREATE";
    if (!apply) {
      console.log(prompt ? "Nothing was changed." : workflow ? "Plan: nothing written or set. Run again with mode apply and CREATE to do it." : "Dry run: nothing written. Add --apply to write.");
      return;
    }
    // Secrets first, data second: the Worker must know the account before the account exists.
    if (prompt || workflow) putSecrets(review.email, review.companyCode);

    const channelId = `storereview_channel_${demo.id}`;
    const now = Date.now();
    await ensureReviewTables(db);
    await db.transaction(async (tx) => {
      if (!matches.length) await tx.insert(company).values({ id: demo.id, name: "Demo Company", slug: "store-review-demo", code: review.companyCode }).onConflictDoNothing({ target: company.id });
      if (!held.length) await tx.insert(member).values({ id: reviewer.id, companyId: demo.id, name: "Store Reviewer", email: review.email, role: "AGENT" });
      await tx
        .insert(channel)
        .values({ id: channelId, companyId: demo.id, displayName: "Demo channel (demo)", phone: "600000000000", mode: "DEMO", isDefault: true })
        .onConflictDoNothing();
      for (const [i, chat] of CHATS.entries()) {
        const contactId = `storereview_contact_${i}_${demo.id}`;
        const conversationId = `storereview_chat_${i}_${demo.id}`;
        const last = new Date(now - (i + 1) * 60 * 60 * 1000);
        await tx.insert(contact).values({ id: contactId, companyId: demo.id, name: chat.name, phone: chat.phone, source: SOURCE, marketingOptIn: true }).onConflictDoNothing();
        await tx
          .insert(conversation)
          // A reply window far ahead, so the reviewer can type whenever they look.
          .values({ id: conversationId, channelId, contactId, assignedAgentId: reviewer.id, lastMessageAt: last, windowExpiresAt: new Date(now + YEARS_10) })
          .onConflictDoNothing();
        for (const [j, [direction, body]] of chat.lines.entries()) {
          await tx
            .insert(message)
            .values({
              id: `storereview_message_${i}_${j}_${demo.id}`,
              conversationId,
              direction: direction === "IN" ? "IN" : "OUT",
              body,
              status: direction === "IN" ? "READ" : "SENT",
              isBot: direction === "AI",
              interactivePayload: direction === "AI" ? { ai: true } : null,
              sentByMemberId: direction === "OUT" ? reviewer.id : null,
              createdAt: new Date(last.getTime() - (chat.lines.length - 1 - j) * 60 * 1000),
            })
            .onConflictDoNothing();
        }
      }

      // Customers without a chat, and the tags they carry. A tag name already there is used as it is.
      const tagIds: string[] = [];
      for (const [i, t] of TAGS.entries()) {
        await tx.insert(tag).values({ id: `storereview_tag_${i}_${demo.id}`, companyId: demo.id, name: t.name, color: t.color }).onConflictDoNothing();
        const [row] = await tx.select({ id: tag.id }).from(tag).where(and(eq(tag.companyId, demo.id), eq(tag.name, t.name)));
        tagIds.push(row.id);
      }
      for (const [i, c] of CONTACTS.entries()) {
        const contactId = `storereview_contact_${CHATS.length + i}_${demo.id}`;
        await tx
          .insert(contact)
          .values({ id: contactId, companyId: demo.id, name: c.name, phone: c.phone, source: SOURCE, marketingOptIn: CHATS.length + i !== OPTED_OUT, attributes: { sales_person: reviewer.name } })
          .onConflictDoNothing();
        await tx.insert(contactTag).values({ contactId, tagId: tagIds[c.tag] }).onConflictDoNothing();
      }

      // Contacts written by an earlier run had all said no: the invented ids of this demo company only.
      await tx.update(contact).set({ marketingOptIn: true }).where(and(eq(contact.companyId, demo.id), eq(contact.source, SOURCE), inArray(contact.id, optedInIds(demo.id))));

      // Team chat: colleagues, two open channels and one direct chat with the review account.
      const colleagueIds = colleagueIdsIn(demo.id);
      for (const [i, c] of COLLEAGUES.entries()) {
        await tx
          .insert(member)
          .values({ id: colleagueIds[i], companyId: demo.id, name: c.name, phone: c.phone, title: c.title, email: `demo-colleague-${i + 1}@example.invalid`, role: "AGENT" })
          .onConflictDoNothing();
      }
      const say = async (channelId: string, key: string, lines: Line[], hoursAgo: number) => {
        for (const [j, [who, body]] of lines.entries()) {
          const author = who === "me" ? reviewer.id : colleagueIds[who];
          const at = new Date(now - hoursAgo * 3600_000 + j * 60_000).toISOString();
          await tx.execute(q`
            insert into connect.internal_message (id, channel_id, author_member_id, body, created_at)
            values (${`storereview_team_${key}_${j}_${demo.id}`}, ${channelId}, ${author}, ${body}, ${at}::timestamptz)
            on conflict (id) do nothing
          `);
        }
      };
      for (const [i, room] of ROOMS.entries()) {
        // A channel of this name already there (the app makes #general on a first visit) is used.
        const there = (await tx.execute(q`
          select id from connect.internal_channel where company_id = ${demo.id} and kind = 'channel' and name = ${room.name} order by created_at limit 1
        `)) as unknown as { id: string }[];
        const roomId = there[0]?.id ?? `storereview_room_${i}_${demo.id}`;
        if (!there.length) {
          await tx.execute(q`
            insert into connect.internal_channel (id, company_id, kind, name, topic, access, settled)
            values (${roomId}, ${demo.id}, 'channel', ${room.name}, ${room.topic}, 'open', 2)
          `);
        }
        for (const memberId of [reviewer.id, ...colleagueIds]) {
          await tx.execute(q`
            insert into connect.internal_channel_member (channel_id, member_id, state, role) values (${roomId}, ${memberId}, 'member', 'member')
            on conflict (channel_id, member_id) do nothing
          `);
        }
        // A channel admin there, so the channel's own settings can be opened.
        await tx.execute(q`update connect.internal_channel_member set role = 'admin' where channel_id = ${roomId} and member_id = ${reviewer.id}`);
        await say(roomId, `room${i}`, room.lines, 5 - i);
      }
      const other = colleagueIds[DIRECT.with];
      const key = dmKey(reviewer.id, other);
      await tx.execute(q`
        insert into connect.internal_channel (id, company_id, kind, name, dm_key, created_by_member_id)
        values (${`storereview_dm_${demo.id}`}, ${demo.id}, 'dm', ${COLLEAGUES[DIRECT.with].name}, ${key}, ${other})
        on conflict (company_id, dm_key) do nothing
      `);
      const [dm] = (await tx.execute(q`select id from connect.internal_channel where company_id = ${demo.id} and dm_key = ${key}`)) as unknown as { id: string }[];
      for (const memberId of [reviewer.id, other]) {
        await tx.execute(q`insert into connect.internal_channel_member (channel_id, member_id) values (${dm.id}, ${memberId}) on conflict (channel_id, member_id) do nothing`);
      }
      await say(dm.id, "dm", DIRECT.lines, 2);
      // The screens it only looks at (lib/review-screens.ts).
      await writeReviewScreenRows(tx as unknown as typeof db, { companyId: demo.id, channelId, reviewerId: reviewer.id, colleagueIds });
    });
    console.log("Written.");
    await readBack(demo.id);
  } finally {
    await sql.end();
  }
}

// One plain line, no stack: the person running this is not reading code.
main().catch((e) => {
  // A database message can name the host, the login or a row's values: in a workflow run, its code only.
  const code = String(e?.cause?.code ?? e?.code ?? "unknown").replace(/[^A-Za-z0-9_]/g, "");
  console.error(`Stopped: ${workflow ? `the database or Cloudflare step failed (code ${code}).` : (e?.cause?.message ?? e?.message ?? e)}`);
  process.exit(1);
});
