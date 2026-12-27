// One-off: invented chats for the App Store / Google Play review account.
//
//   STORE_REVIEW_EMAIL=... STORE_REVIEW_COMPANY_CODE=... \
//     pnpm exec tsx scripts/store-review-demo-data.ts --company <code>          (dry run)
//     pnpm exec tsx scripts/store-review-demo-data.ts --company <code> --apply  (writes)
//
// Dry run unless --apply. It writes into the demo company and no other: --company
// must be STORE_REVIEW_COMPANY_CODE, and the company must hold no WhatsApp
// number and no contact this script did not make. It creates no account: the
// review account must already be a member of the company. Run it again and the
// existing rows are left as they are.

import { and, eq, isNotNull, ne, or, isNull } from "drizzle-orm";
import { scriptDb } from "./_env";
import { channel, company, contact, conversation, member, message } from "../src/db/schema";
import { isReviewCode, isReviewEmail, storeReview } from "../src/lib/store-review";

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

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const wanted = args[args.indexOf("--company") + 1];
  const { db, sql } = scriptDb();
  try {
    const review = storeReview();
    if (!review.email || !review.companyCode) refuse("STORE_REVIEW_EMAIL and STORE_REVIEW_COMPANY_CODE must both be set.");
    if (!args.includes("--company") || !isReviewCode(wanted, review)) refuse("--company must name the store review demo company.");
    const matches = (await db.select().from(company)).filter((c) => isReviewCode(c.code, review));
    if (matches.length !== 1) refuse(`expected one company with that code, found ${matches.length}.`);
    const demo = matches[0];

    const numbered = await db.query.channel.findFirst({ where: and(eq(channel.companyId, demo.id), isNotNull(channel.phoneNumberId)) });
    if (numbered) refuse("that company has a WhatsApp number. It is not a demo company.");
    const foreign = await db.query.contact.findFirst({ where: and(eq(contact.companyId, demo.id), or(isNull(contact.source), ne(contact.source, SOURCE))) });
    if (foreign) refuse("that company holds contacts this script did not make.");
    const reviewer = (await db.select().from(member).where(eq(member.companyId, demo.id))).find((m) => isReviewEmail(m.email, review));
    if (!reviewer) refuse("the review account is not a member of that company yet. Approve its access request first.");

    const lines = CHATS.reduce((n, c) => n + c.lines.length, 0);
    console.log(`Company ${demo.code}: 1 channel with no number, ${CHATS.length} invented contacts, ${CHATS.length} chats, ${lines} messages.`);
    if (!apply) {
      console.log("Dry run: nothing written. Add --apply to write.");
      return;
    }

    const channelId = `storereview_channel_${demo.id}`;
    const now = Date.now();
    await db.transaction(async (tx) => {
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

void main();
