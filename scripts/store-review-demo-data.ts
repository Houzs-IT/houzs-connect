// One-off: the demo company, the review account's place in it and invented chats,
// for the App Store / Google Play reviewers.
//
//   scripts/store-review-setup.command   (double-click), or
//   pnpm exec tsx scripts/store-review-demo-data.ts --prompt
//     asks for the database connection string (hidden) and the review address (shown), shows what
//     would happen, then sets the Worker's two STORE_REVIEW_* secrets and writes.
//
//   STORE_REVIEW_EMAIL=... STORE_REVIEW_COMPANY_CODE=... \
//     pnpm exec tsx scripts/store-review-demo-data.ts --company <code>          (dry run)
//     pnpm exec tsx scripts/store-review-demo-data.ts --company <code> --apply  (writes data only)
//
// Dry run unless --apply or CREATE is typed. It writes into the demo company and
// no other: --company must be STORE_REVIEW_COMPANY_CODE, and the company must
// hold no WhatsApp number and no contact this script did not make. It creates no
// password: the reviewer signs in with their Houzs ERP account of the same
// address. Run it again and the existing rows are left as they are.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { and, eq, isNotNull, ne, or, isNull } from "drizzle-orm";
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

/** The two settings that lock the account down, set before anything of the demo company exists here. */
function putSecrets(email: string, code: string) {
  if (!signedIn()) {
    console.log("Cloudflare needs a sign-in. A browser window opens: sign in to the company account and press Allow.");
    wrangler(["login"], { stdio: "inherit" });
    if (!signedIn()) refuse("Cloudflare is not signed in. Nothing was changed.");
  }
  for (const [name, value] of [["STORE_REVIEW_COMPANY_CODE", code], ["STORE_REVIEW_EMAIL", email]]) {
    if (!wrangler(["secret", "put", name], { input: value }).ok) refuse(`Cloudflare did not take ${name}. No data was written. Tell Claude.`);
  }
  console.log("Set on the Worker: STORE_REVIEW_EMAIL and STORE_REVIEW_COMPANY_CODE.");
}

async function main() {
  const args = process.argv.slice(2);
  const prompt = args.includes("--prompt");
  let apply = args.includes("--apply");
  const wanted = prompt ? "DEMO" : args[args.indexOf("--company") + 1];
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
    if (!(prompt || args.includes("--company")) || !isReviewCode(wanted, review)) refuse("--company must name the store review demo company.");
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
      console.log(prompt ? "Nothing was changed." : "Dry run: nothing written. Add --apply to write.");
      return;
    }
    if (prompt) putSecrets(review.email, review.companyCode);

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
  } finally {
    await sql.end();
  }
}

// One plain line, no stack: the person running this is not reading code.
main().catch((e) => {
  console.error(`Stopped: ${e?.cause?.message ?? e?.message ?? e}`);
  process.exit(1);
});
