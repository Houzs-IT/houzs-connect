// One-off: the demo company, the review account's place in it and invented chats,
// for the App Store / Google Play reviewers.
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
// hold no WhatsApp number and no contact this script did not make. It creates no
// password: the reviewer signs in with their Houzs ERP account of the same
// address. Run it again and the existing rows are left as they are.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { and, eq, inArray, isNotNull, ne, or, isNull } from "drizzle-orm";
import { scriptDb } from "./_env";
import { channel, company, contact, conversation, member, message } from "../src/db/schema";
import { isReviewCode, isReviewEmail, storeReview } from "../src/lib/store-review";
import { ask } from "./lib/ask.mjs";

const SOURCE = "store-review-demo";
const YEARS_10 = 10 * 365 * 24 * 3600 * 1000;

// Every name and line is invented. No number starts 600 in real life: nothing
// follows Malaysia's country code with a 0.
const CHATS: { name: string; phone: string; lines: ["IN" | "OUT", string][] }[] = [
  { name: "Demo Customer One (demo)", phone: "600000000001", lines: [["IN", "Hello, when will my sofa arrive?"], ["OUT", "Good morning. It is planned for Thursday."], ["IN", "Thursday afternoon please."]] },
  { name: "Demo Customer Two (demo)", phone: "600000000002", lines: [["IN", "Can you send me the invoice again?"], ["OUT", "Sure, I will send it today."]] },
  { name: "Demo Customer Three (demo)", phone: "600000000003", lines: [["IN", "The delivery was on time, thank you."], ["OUT", "Glad to hear it."], ["IN", "One cushion is missing."]] },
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
    const wrong = [
      !(companies.length === 1 && companies[0].id === companyId) && "the demo company",
      !(held.length === 1 && held[0].companyId === companyId && held[0].active) && "the review account's place in it",
      !(channels.some((c) => c.id === channelId) && channels.every((c) => !c.phoneNumberId)) && "the channel with no number",
      !(contacts.length === CHATS.length && contacts.every((c) => c.source === SOURCE)) && "the invented contacts",
      !(chats.length === chatIds.length && chats.every((c) => c.channelId === channelId)) && "the chats",
      messages.length !== messageIds.length && "the messages",
    ].filter(Boolean);
    if (wrong.length) refuse(`read back after writing, this is not as expected: ${wrong.join(", ")}. Tell Claude.`);
    console.log(`Read back: 1 demo company, the review account in it and nowhere else, 1 channel with no number, ${contacts.length} invented contacts, ${chats.length} chats, ${messages.length} messages.`);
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
    const foreign = await db.query.contact.findFirst({ where: and(eq(contact.companyId, demo.id), or(isNull(contact.source), ne(contact.source, SOURCE))) });
    if (foreign) refuse("that company holds contacts this script did not make.");
    const held = (await db.select().from(member)).filter((m) => isReviewEmail(m.email, review));
    if (held.some((m) => m.companyId !== demo.id)) refuse("the review address already has access to another company. Remove it there first.");
    const reviewer = held[0] ?? { id: `storereview_member_${demo.id}` };

    const lines = CHATS.reduce((n, c) => n + c.lines.length, 0);
    console.log(`${matches.length ? "Company" : "New company"} ${demo.code}, ${held.length ? "review account already in it" : "review account added to it"}: 1 channel with no number, ${CHATS.length} invented contacts, ${CHATS.length} chats, ${lines} messages.`);
    if (prompt) apply = (await ask("Type CREATE and press Enter to do it (anything else changes nothing): ", { shown: true })).toUpperCase() === "CREATE";
    if (!apply) {
      console.log(prompt ? "Nothing was changed." : workflow ? "Plan: nothing written or set. Run again with mode apply and CREATE to do it." : "Dry run: nothing written. Add --apply to write.");
      return;
    }
    // Secrets first, data second: the Worker must know the account before the account exists.
    if (prompt || workflow) putSecrets(review.email, review.companyCode);

    const channelId = `storereview_channel_${demo.id}`;
    const now = Date.now();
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
        await tx.insert(contact).values({ id: contactId, companyId: demo.id, name: chat.name, phone: chat.phone, source: SOURCE, marketingOptIn: false }).onConflictDoNothing();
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
              direction,
              body,
              status: direction === "IN" ? "READ" : "SENT",
              isBot: false,
              sentByMemberId: direction === "OUT" ? reviewer.id : null,
              createdAt: new Date(last.getTime() - (chat.lines.length - 1 - j) * 60 * 1000),
            })
            .onConflictDoNothing();
        }
      }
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
