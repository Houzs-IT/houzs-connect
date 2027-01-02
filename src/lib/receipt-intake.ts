import { getCloudflareContext } from "@opennextjs/cloudflare";
import { sql } from "drizzle-orm";
import { getDb, type DB } from "@/db/client";
import { ensureReceiptReads } from "@/db/ensure-receipt-reads";
import { RECEIPT_LIMIT_NOTE, RECEIPT_READS_PER_DAY } from "@/lib/receipt-limit";
import { payment as paymentTable } from "@/db/schema";
import { downloadMedia } from "@/lib/whatsapp/download";
import { paidBy, readingNote, readReceipt, receiptVisionConfigured } from "@/lib/receipt-vision";

/*
  An image or document a customer sent: does it become a payment to check?

  - Claude reads it and finds a paid amount  -> a payment, pre-filled.
  - Claude reads it and finds no paid amount -> nothing; it stays a chat
    message (posters, product photos, screenshots).
  - Claude cannot be asked (no key, Meta or API down) -> a blank payment, as
    before, so a real slip is never dropped.
  - The company's daily limit of readings is reached -> a blank payment that
    says so, for a person to fill in.
*/

type Intake = {
  contactId: string;
  conversationId: string;
  orderRef: string | null;
  mediaId: string | null;
  caption: string | null;
};

/**
 * Take one of the company's readings for today. One upsert, so pictures arriving
 * together get different counts. A counter that cannot be written lets the
 * reading through, logged: a real slip is never dropped because of it.
 */
export async function takeReceiptRead(db: DB, contactId: string): Promise<boolean> {
  try {
    await ensureReceiptReads(db);
    const r = (await db.execute(sql`
      insert into "connect"."receipt_read_count" as t (company_id, day, n)
      select company_id, (now() at time zone 'Asia/Kuala_Lumpur')::date, 1 from "connect"."contact" where id = ${contactId}
      on conflict (company_id, day) do update set n = t.n + 1
      returning n
    `)) as unknown as { n: number | string }[];
    return Number(r[0]?.n ?? 0) <= RECEIPT_READS_PER_DAY;
  } catch (e) {
    console.error("RECEIPT_LIMIT_UNAVAILABLE", e);
    return true;
  }
}

/** Waits for the reading, and fails when the payment could not be written down. */
export async function takeInSlip(p: Intake): Promise<void> {
  const db = getDb();
  const blank = (note?: string) =>
    db.insert(paymentTable).values({
      contactId: p.contactId,
      conversationId: p.conversationId,
      amount: null,
      method: null,
      referenceNo: null,
      orderRef: p.orderRef,
      receiptMediaUrl: p.mediaId ? `whatsapp-media:${p.mediaId}` : null,
      ocrRawText: [p.caption, note].filter(Boolean).join(" · ") || null,
      status: "PENDING",
    });

  if (!p.mediaId || !receiptVisionConfigured()) {
    await blank();
    return;
  }
  if (!(await takeReceiptRead(db, p.contactId))) {
    await blank(RECEIPT_LIMIT_NOTE);
    return;
  }
  const file = await downloadMedia(p.mediaId);
  if (!file.ok) {
    await blank();
    return;
  }
  const res = await readReceipt(file.bytes, file.mimeType, { contactId: p.contactId });
  if (res.status === "unavailable") {
    console.warn("RECEIPT_READ_UNAVAILABLE", res.error);
    await blank();
    return;
  }
  const r = res.reading;
  if (!r.isReceipt || r.amount == null) return;

  await db.insert(paymentTable).values({
    contactId: p.contactId,
    conversationId: p.conversationId,
    amount: r.amount,
    currency: "MYR",
    method: paidBy(r),
    // A card slip's approval code is its reference; a transfer has its own.
    referenceNo: r.method === "Card" ? (r.approvalCode ?? r.reference) : (r.reference ?? r.approvalCode),
    orderRef: p.orderRef,
    receiptMediaUrl: `whatsapp-media:${p.mediaId}`,
    ocrRawText: [p.caption, readingNote(r)].filter(Boolean).join(" · ") || null,
    status: "PENDING",
  });
}

/**
 * Run the intake after the webhook has answered (reading an image takes a few
 * seconds and Meta wants its 200 quickly). The promise settles when the payment
 * is written down, and fails when it could not be: the caller then keeps the
 * delivery unfinished, so that it is tried again.
 */
export function intakeReceipt(p: Intake): Promise<void> {
  const job = takeInSlip(p);
  const logged = job.catch((e) => console.error("RECEIPT_INTAKE_FAIL", e));
  try {
    getCloudflareContext().ctx.waitUntil(logged);
  } catch {
    // Not inside the Worker (tests, scripts): the caller waits for it.
  }
  return job;
}
