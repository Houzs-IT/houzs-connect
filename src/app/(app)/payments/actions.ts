"use server";

import { revalidatePath } from "next/cache";
import { and, desc, eq, ilike, or } from "drizzle-orm";
import { getDb } from "@/db/client";
import { contact, conversation, payment } from "@/db/schema";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { parseAmount } from "@/lib/amount";
import { mayConfirmPayments } from "@/lib/payment-access";
import { markKeyed, onPaymentVerified, paymentErpLock } from "@/lib/sync/erp-payments";
import { demoNotice, reviewer } from "@/lib/review-writes";
import { isReviewEmail } from "@/lib/store-review";

/** Who may work on payments here: a member with the right, or the store review account on its demo company's. */
async function payer() {
  const demo = await reviewer();
  if (demo) return demo;
  const me = await getCurrentMember();
  return me && (await mayConfirmPayments(me)) ? me : null;
}

/** The member, and the payment must belong to a contact in their company. */
async function authorize(paymentId: string) {
  if (!paymentId) return null;
  const me = await payer();
  if (!me) return null;
  const db = getDb();
  const row = await db.query.payment.findFirst({ where: eq(payment.id, paymentId), with: { contact: true } });
  if (!row || row.contact.companyId !== me.companyId) return null;
  return { db, row, me, demo: isReviewEmail(me.email) };
}

/**
 * Correct what OCR read off a receipt — amount, reference, bank, order. Only
 * while the receipt is still To check: a confirmed or rejected one is a record.
 * A field that is not given keeps its value; a blank one is cleared.
 */
export async function updatePaymentFields(
  paymentId: string,
  fields: { amount?: string; referenceNo?: string; method?: string; orderRef?: string }
): Promise<{ ok: boolean; error?: string }> {
  const auth = await authorize(paymentId);
  if (!auth) return { ok: false, error: "Not found." };
  if (auth.row.status !== "PENDING") return { ok: false, error: "Only a receipt that is still to check can be changed." };
  // A payment reopened after it reached the ERP (before this lock existed) stays read-only.
  const locked = await paymentErpLock(auth.db, paymentId);
  if (locked) return { ok: false, error: locked };
  const amount = parseAmount(fields.amount);
  if (!amount.ok) return { ok: false, error: amount.error };
  // undefined is left out of the update by Drizzle, so that column keeps its value.
  const text = (v: string | undefined) => (v === undefined ? undefined : v.trim() || null);
  const set = {
    amount: fields.amount === undefined ? undefined : amount.amount,
    referenceNo: text(fields.referenceNo),
    method: text(fields.method),
    orderRef: text(fields.orderRef),
  };
  if (Object.values(set).every((v) => v === undefined)) return { ok: false, error: "Nothing to change was given." };
  await auth.db
    .update(payment)
    .set(set)
    .where(eq(payment.id, paymentId));
  revalidatePath("/payments");
  return { ok: true };
}

/** Confirm, reject, or move back to To check. */
export async function reviewPayment(
  paymentId: string,
  status: "VERIFIED" | "REJECTED" | "PENDING"
): Promise<{ ok: boolean; error?: string }> {
  const auth = await authorize(paymentId);
  if (!auth) return { ok: false, error: "Not found." };
  // Already in the ERP: no reopen / reject here (erpLockReason). Confirming is
  // still allowed — it only puts Connect back in line with what the ERP holds.
  if (status !== "VERIFIED" && status !== auth.row.status) {
    const locked = await paymentErpLock(auth.db, paymentId);
    if (locked) return { ok: false, error: locked };
  }
  await auth.db.update(payment).set({ status }).where(eq(payment.id, paymentId));
  // Confirming is the point a payment flows into the ERP (onto its Sales Order).
  // The demo company's payment never reaches the ERP.
  if (status === "VERIFIED") await (auth.demo ? demoNotice() : onPaymentVerified(auth.db, paymentId));
  revalidatePath("/payments");
  return { ok: true };
}

/**
 * Say that a payment the ERP could not put on the order by itself was keyed in there by
 * hand, or take that back. A mark in Connect only: nothing is sent and no amount changes.
 */
export async function markPaymentKeyed(paymentId: string, keyed: boolean): Promise<{ ok: boolean; error?: string }> {
  const auth = await authorize(paymentId);
  if (!auth) return { ok: false, error: "Not found." };
  const done = !auth.demo && (await markKeyed(auth.db, paymentId, keyed ? auth.me.name : null));
  if (!done) return { ok: false, error: "This payment has changed. Open it again and look at where it stands." };
  revalidatePath("/payments");
  return { ok: true };
}

/** Contacts for the Record payment picker: by name or phone digits, this company only. */
export async function findPaymentContacts(q: string): Promise<{ id: string; name: string | null; phone: string }[]> {
  const me = await payer();
  if (!me) return [];
  const text = q.trim();
  if (text.length < 2) return [];
  const digits = text.replace(/\D/g, "");
  return getDb()
    .select({ id: contact.id, name: contact.name, phone: contact.phone })
    .from(contact)
    .where(
      and(
        eq(contact.companyId, me.companyId),
        or(ilike(contact.name, `%${text}%`), ...(digits.length >= 3 ? [ilike(contact.phone, `%${digits}%`)] : []))
      )
    )
    .limit(8);
}

/**
 * Record a payment by hand — a bank transfer seen in the statement, cash at the
 * showroom. Saved in Connect only; nothing is written to the ERP.
 */
export async function recordPayment(input: {
  contactId: string;
  amount: string;
  method: string;
  referenceNo: string;
  orderRef: string;
  confirmed: boolean;
}): Promise<{ ok: boolean; id?: string; error?: string }> {
  const demo = await reviewer();
  const me = demo ?? (await getCurrentMember());
  if (!me) return { ok: false, error: "Not signed in." };
  if (!demo && !(await mayConfirmPayments(me))) return { ok: false, error: "Your role cannot record payments." };
  const db = getDb();
  const who = await db.query.contact.findFirst({
    where: and(eq(contact.id, input.contactId), eq(contact.companyId, me.companyId)),
  });
  if (!who) return { ok: false, error: "Choose the customer first." };
  const read = parseAmount(input.amount);
  if (!read.ok) return { ok: false, error: read.error };
  const amount = read.amount;
  if (!amount) return { ok: false, error: "Enter the amount." };
  const convo = await db.query.conversation.findFirst({
    where: eq(conversation.contactId, who.id),
    orderBy: desc(conversation.lastMessageAt),
  });
  const [row] = await db
    .insert(payment)
    .values({
      contactId: who.id,
      conversationId: convo?.id ?? null,
      amount,
      method: input.method.trim() || null,
      referenceNo: input.referenceNo.trim() || null,
      orderRef: input.orderRef.trim() || null,
      status: input.confirmed ? "VERIFIED" : "PENDING",
    })
    .returning({ id: payment.id });
  // A hand-recorded payment confirmed on the spot also pushes to the ERP. It has
  // no slip image, so the push records a BLOCKED state ("no slip") for a human —
  // visible in the Payments module rather than silently dropped.
  if (input.confirmed) await (demo ? demoNotice() : onPaymentVerified(db, row.id));
  revalidatePath("/payments");
  return { ok: true, id: row.id };
}
