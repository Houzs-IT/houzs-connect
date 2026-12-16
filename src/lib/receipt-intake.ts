import { getCloudflareContext } from "@opennextjs/cloudflare";
import { sql } from "drizzle-orm";
import { getDb, type DB } from "@/db/client";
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
*/

type Intake = {
  contactId: string;
  conversationId: string;
  orderRef: string | null;
  mediaId: string | null;
  caption: string | null;
};

// ── Cost and flood cap (security audit 2026-12-15, CN-16) ──
// Every image or document from any WhatsApp sender was read by Claude (a paid
// call) and could leave a payment to check. Now each customer gets at most
// RECEIPT_READS_PER_DAY intakes a day (Malaysia time); past that a picture
// stays a chat message only, with nothing read and no payment row. A file too
// big to be a slip is not sent to Claude: a blank payment lets a person decide.
export const RECEIPT_READS_PER_DAY = 20;
export const RECEIPT_MAX_BYTES = 8 * 1024 * 1024;

let counterTable: Promise<void> | null = null;
export function ensureReceiptReadTable(db: DB): Promise<void> {
  if (!counterTable) {
    counterTable = db
      .execute(sql`
        CREATE TABLE IF NOT EXISTS "connect"."receipt_read_count" (
          "contact_id" text NOT NULL,
          "day" date NOT NULL,
          "n" integer NOT NULL,
          CONSTRAINT "receipt_read_count_pkey" PRIMARY KEY ("contact_id", "day")
        )
      `)
      .then(() => undefined)
      .catch((e) => {
        counterTable = null;
        throw e;
      });
  }
  return counterTable;
}

/**
 * Take one of today's intakes for this customer, atomically (one upsert, so a
 * burst of parallel images gets distinct counts). True = under the cap. A
 * counter that cannot be written lets the intake through, logged: a real slip
 * is never dropped because of the counter.
 */
export async function takeReceiptRead(db: DB, contactId: string): Promise<boolean> {
  try {
    await ensureReceiptReadTable(db);
    const r = (await db.execute(sql`
      insert into "connect"."receipt_read_count" as t (contact_id, day, n)
      values (${contactId}, (now() at time zone 'Asia/Kuala_Lumpur')::date, 1)
      on conflict (contact_id, day) do update set n = t.n + 1
      returning n
    `)) as unknown as { n: number | string }[];
    return Number(r[0]?.n ?? 0) <= RECEIPT_READS_PER_DAY;
  } catch (e) {
    console.error("RECEIPT_CAP_UNAVAILABLE", e);
    return true;
  }
}

async function intake(p: Intake): Promise<void> {
  const db = getDb();
  if (!(await takeReceiptRead(db, p.contactId))) {
    console.warn("RECEIPT_CAP_REACHED", p.contactId);
    return;
  }
  const blank = () =>
    db.insert(paymentTable).values({
      contactId: p.contactId,
      conversationId: p.conversationId,
      amount: null,
      method: null,
      referenceNo: null,
      orderRef: p.orderRef,
      receiptMediaUrl: p.mediaId ? `whatsapp-media:${p.mediaId}` : null,
      ocrRawText: p.caption,
      status: "PENDING",
    });

  if (!p.mediaId || !receiptVisionConfigured()) {
    await blank();
    return;
  }
  const file = await downloadMedia(p.mediaId);
  if (!file.ok || file.bytes.byteLength > RECEIPT_MAX_BYTES) {
    await blank();
    return;
  }
  const res = await readReceipt(file.bytes, file.mimeType);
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
 * seconds and Meta wants its 200 quickly). Outside the Worker runtime it just
 * runs inline.
 */
export async function intakeReceipt(p: Intake): Promise<void> {
  const job = intake(p).catch((e) => console.error("RECEIPT_INTAKE_FAIL", e));
  try {
    getCloudflareContext().ctx.waitUntil(job);
  } catch {
    await job;
  }
}
