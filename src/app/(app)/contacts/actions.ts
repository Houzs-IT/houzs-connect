"use server";

import { isReviewEmail } from "@/lib/store-review";
import { reviewer } from "@/lib/review-writes";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, type DB } from "@/db/client";
import { ensureContactColumns as ensureColumns } from "@/db/ensure";
import {
  automationRun,
  contact,
  contactTag,
  conversation,
  conversationTag,
  driverEvent,
  formResponse,
  message,
  note,
  payment,
  tag,
} from "@/db/schema";
import { getCurrentMember } from "@/lib/current-member";
import { can } from "@/lib/permissions";
import { contactEditFacts, contactInScope, mayDeleteContacts, NOT_MINE, notMine } from "@/lib/contact-access";
import { contactIdsInScope, contactScope } from "@/lib/contact-scope";
import { CONTACT_NOT_VISIBLE, readOnlyRefusal, contactEditRefusal, mergeRefusal, waDigits } from "@/lib/contact-edit-guard";
import { recordAuditEvent } from "@/lib/audit-trail";
import { myModules } from "@/lib/full-access";
import { logActivity } from "@/lib/activity";
import { recordExport } from "@/lib/export-log";
import { saveContactRemarksCore } from "@/lib/inbox-writes";
import { saveMemberContactCols } from "@/lib/member-prefs";
import { attrs, formatPhone } from "@/lib/format";
import {
  CHUNK_ROWS,
  checkPhone,
  type ImportChunkInput,
  type ImportChunkResult,
  type PhonePreview,
  type RowOutcome,
} from "./csv";
import { tagCompanyId } from "@/lib/tag-scope";

/** Auth + company scope for every contact mutation. */
async function ctx() {
  const me = await getCurrentMember();
  if (!me) return null;
  return { db: getDb(), companyId: me.companyId, actorId: me.id, me };
}

/**
 * The inbox's profile / remarks / star (security audit 2026-12-15, CN-06): the
 * Contacts module, or a conversation with this customer the person can see in
 * Service — not just any contact id in the company. A phone change needs more
 * (lib/contact-edit-guard.ts). Returns the refusal, or null.
 */
async function editRefusal(c: NonNullable<Awaited<ReturnType<typeof ctx>>>, contactId: string, phoneChange: boolean): Promise<string | null> {
  const viewer = await viewerRefusal(c);
  if (viewer) return viewer;
  const facts = await contactEditFacts(c.db, c.me, contactId);
  // The store review account may change its demo company's own numbers, as it may delete them.
  if (facts && isReviewEmail(c.me.email)) facts.manageSettings = true;
  return facts ? contactEditRefusal(facts, phoneChange) : CONTACT_NOT_VISIBLE;
}

/** A viewer changes nothing (lib/contact-edit-guard.ts). */
async function viewerRefusal(c: NonNullable<Awaited<ReturnType<typeof ctx>>>): Promise<string | null> {
  return readOnlyRefusal(c.me.role, await can(c.me, "settings"));
}

/** For the Contacts page's own actions: also the Contacts module, the page's gate
 *  (contacts/layout.tsx). The inbox's profile / remarks / star stay on ctx(). */
async function pageCtx() {
  if (!(await myModules()).includes("contacts")) return null;
  return ctx();
}

/**
 * Persist this person's contacts columns so the choice follows them across
 * devices. The cookie already made it stick on this browser; this is the
 * cross-device half. Best-effort inside saveMemberContactCols.
 */
export async function setContactCols(cols: string[]): Promise<void> {
  const me = await getCurrentMember();
  if (!me?.email) return;
  await saveMemberContactCols(getDb(), me.email, cols.join(","));
}

/**
 * Idempotently add `blocked` / `updated_at`. They reached the Drizzle schema
 * before the live database, and Drizzle selects the full column list on every
 * contact read — so without this, a deploy that beats `pnpm db:migrate` 500s not
 * just here but anywhere a contact row is loaded.
 *
 * The DDL itself lives in db/ensure.ts, NOT here, for one reason: this module is
 * auth-gated, and the path that must not break is the WhatsApp webhook, which
 * has no session. Two copies would also mean two memo flags — the webhook's
 * would never be set by a page view, and vice versa. Migration 0003 is the real
 * fix; both callers are what makes a deploy that lands first survive.
 */
export async function ensureContactColumns(): Promise<void> {
  const c = await pageCtx();
  if (!c) return;
  await ensureColumns(c.db);
}

/**
 * Normalise a Malaysian number to the digits WhatsApp uses as a wa_id: no
 * plus, no spaces, no leading zero, country code included. "011-1110 8822"
 * and "+60 11-1110 8822" must land on the same contact, or the same customer
 * ends up duplicated across the CRM.
 */
export async function normalisePhone(raw: string): Promise<string> {
  return waDigits(raw);
}

/** Result of an add, so the form can confirm it worked (it saved silently before,
 *  which read as "nothing happened" and got clicked again). Shaped for
 *  useActionState: the first arg is the previous state. */
export interface AddContactState {
  ok?: boolean;
  /** Who was just saved, for the confirmation line. */
  saved?: string;
  error?: string;
}

export async function addContact(
  _prev: AddContactState,
  formData: FormData
): Promise<AddContactState> {
  const c = await pageCtx();
  if (!c) return { error: "Your session has expired. Sign in again." };
  const viewer = await viewerRefusal(c);
  if (viewer) return { error: viewer };
  const rawPhone = String(formData.get("phone") ?? "").trim();
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  if (!rawPhone) return { error: "Enter a phone number." };

  const phone = await normalisePhone(rawPhone);
  if (!phone) return { error: "That does not look like a phone number." };

  await ensureContactColumns();
  // Someone who sees only their own customers cannot overwrite a customer they cannot see,
  // and the customer they add is theirs from the start (Sales person = their name).
  // The store review account sees every demo contact, and those it adds are marked its own: the set-up script keeps them by that.
  const reviewing = isReviewEmail(c.me.email);
  const scoped = (await contactScope(c.db, c.me)) !== undefined;
  if (scoped) {
    const existing = await c.db.query.contact.findFirst({ columns: { id: true }, where: and(eq(contact.companyId, c.companyId), eq(contact.phone, phone)) });
    if (existing && !(await contactInScope(c.db, c.me, existing.id))) return { error: NOT_MINE[await notMine(c.db, existing.id)] };
  }
  await c.db
    .insert(contact)
    .values({
      companyId: c.companyId,
      phone,
      name: name || null,
      email: email || null,
      source: "manual",
      ...(scoped || reviewing ? { attributes: { sales_person: c.me.name } } : {}),
    })
    // Adding a number that already exists should update the name, not fail.
    .onConflictDoUpdate({
      target: [contact.companyId, contact.phone],
      set: { name: name || null, ...(email ? { email } : {}) },
    });

  revalidatePath("/contacts");
  return { ok: true, saved: name || phone };
}

/** Block / unblock — Seampify's "Mark as Block". */
export async function setContactBlocked(formData: FormData): Promise<void> {
  const c = await pageCtx();
  if (!c || (await viewerRefusal(c))) return;
  const id = String(formData.get("contactId") ?? "");
  const blocked = String(formData.get("blocked") ?? "") === "1";
  if (!id) return;
  if (!(await contactInScope(c.db, c.me, id))) return;
  await ensureContactColumns();
  await c.db
    .update(contact)
    .set({ blocked })
    .where(and(eq(contact.id, id), eq(contact.companyId, c.companyId)));
  await logActivity(c.db, {
    companyId: c.companyId,
    actorMemberId: c.actorId,
    entityType: "contact",
    entityId: id,
    action: blocked ? "blocked" : "unblocked",
  });
  revalidatePath("/contacts");
  revalidatePath("/inbox");
}

/**
 * Delete a contact and everything hanging off it.
 *
 * There are no ON DELETE CASCADE constraints in this schema — the foreign keys
 * are conventions, not database rules — so removing the contact row alone would
 * leave conversations pointing at nothing, and every page that joins through
 * `conversation -> contact` would start throwing on the orphans. Ten tables
 * reference a contact directly or through its conversations; they are deleted
 * children-first, in one transaction, so a failure half-way cannot leave the
 * inbox in that state.
 *
 * This is destructive and irreversible: the message history goes with it. It is
 * how the seeded demo customers (Wong, Esther Lee, Janice, TEOH CHOON KHIM from
 * scripts/seed.ts) get removed from a live database — they cannot simply be
 * hidden, because a campaign audience reads the contact table directly.
 */
export async function deleteContact(formData: FormData) {
  // Deleting a contact wipes their chats, messages, notes and payments with no
  // undo, so it needs more than a sign-in (before the 2026-11-28 audit fix any
  // member could do it by calling this action): see mayDeleteContacts.
  const me = await getCurrentMember();
  // The store review account may delete its demo company's own customers.
  if (!(await reviewer()) && !(await mayDeleteContacts(me))) return;
  const c = await ctx();
  if (!c) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  if (!(await contactInScope(c.db, c.me, id))) return;

  // Ownership is checked BEFORE anything is deleted: `id` arrives from the
  // browser, and every delete below keys off it.
  const target = await c.db.query.contact.findFirst({
    where: and(eq(contact.id, id), eq(contact.companyId, c.companyId)),
  });
  if (!target) return;

  await c.db.transaction(async (tx) => {
    const convos = await tx
      .select({ id: conversation.id })
      .from(conversation)
      .where(eq(conversation.contactId, id));
    const convoIds = convos.map((r) => r.id);

    if (convoIds.length) {
      await tx.delete(message).where(inArray(message.conversationId, convoIds));
      await tx.delete(note).where(inArray(note.conversationId, convoIds));
      await tx
        .delete(conversationTag)
        .where(inArray(conversationTag.conversationId, convoIds));
    }

    // payment carries both contactId and conversationId; keying on the contact
    // catches the rows whose conversation link is null.
    await tx.delete(payment).where(eq(payment.contactId, id));
    await tx.delete(driverEvent).where(eq(driverEvent.contactId, id));
    await tx.delete(contactTag).where(eq(contactTag.contactId, id));
    await tx.delete(automationRun).where(eq(automationRun.contactId, id));
    await tx.delete(formResponse).where(eq(formResponse.contactId, id));
    await tx.delete(conversation).where(eq(conversation.contactId, id));
    await tx.delete(contact).where(eq(contact.id, id));
  });

  revalidatePath("/contacts");
  revalidatePath("/inbox");
  revalidatePath("/dashboard");
  revalidatePath("/logs");
  revalidatePath("/payments");
}

/**
 * The free-text note Seampify keeps on a contact ("Remarks").
 *
 * Stored in `contact.attributes` under `remarks` rather than behind a new
 * column: attributes is already the CRM's open field bag, it needs no migration
 * on a live database, and the Contacts table can surface it the same way it
 * surfaces every other synced attribute.
 */
export async function setContactRemarks(formData: FormData) {
  const c = await ctx();
  if (!c) return;
  const id = String(formData.get("contactId") ?? "");
  const remarks = String(formData.get("remarks") ?? "").trim().slice(0, 2000);
  if (!id) return;
  if (await editRefusal(c, id, false)) return;

  // lib/inbox-writes.ts — the AI Connector's confirmed contact note saves through this same core.
  if (!(await saveContactRemarksCore(c.db, c.companyId, id, remarks))) return;
  revalidatePath("/contacts");
  revalidatePath("/inbox");
}

/**
 * Fold one contact into another — Seampify has no equivalent, but this CRM
 * needs it: WhatsApp can hand us the same human twice.
 *
 * A customer whose account has a username reaches us as `MY.3816205081852835`
 * with no phone number anywhere in Meta's payload, while the ERP sync knows them
 * as +60…. Nothing can link those automatically, so the same person ends up with
 * two contacts and two threads, and an agent answers in the one the customer is
 * not reading.
 *
 * Everything hanging off the loser moves to the keeper — conversations, and with
 * them the whole message history — then the loser row goes. Attributes merge
 * keeper-wins, so a value someone has already corrected is not overwritten by a
 * stale duplicate. Tags are unioned. One transaction: a half-merge would scatter
 * a customer's history across two records with no way back.
 */
export async function mergeContacts(formData: FormData) {
  const c = await pageCtx();
  if (!c) return { ok: false, error: "Not signed in." };
  const viewer = await viewerRefusal(c);
  if (viewer) return { ok: false, error: viewer };
  const keepId = String(formData.get("keepId") ?? "");
  const mergeId = String(formData.get("mergeId") ?? "");
  if (!keepId || !mergeId) return { ok: false, error: "Pick two contacts." };
  if (keepId === mergeId) return { ok: false, error: "That is the same contact." };
  if (!(await contactInScope(c.db, c.me, keepId)) || !(await contactInScope(c.db, c.me, mergeId))) return { ok: false, error: "One of those contacts is not one of your customers." };

  const [keep, loser] = await Promise.all([
    c.db.query.contact.findFirst({
      where: and(eq(contact.id, keepId), eq(contact.companyId, c.companyId)),
    }),
    c.db.query.contact.findFirst({
      where: and(eq(contact.id, mergeId), eq(contact.companyId, c.companyId)),
    }),
  ]);
  if (!keep || !loser) return { ok: false, error: "One of those contacts no longer exists." };
  // The loser's records move to the keeper's number (review of #277, M2).
  const refused = mergeRefusal({ contactsModule: true, manageSettings: isReviewEmail(c.me.email) || (await can(c.me, "settings")) }, keep.phone, loser.phone);
  if (refused) return { ok: false, error: refused };

  await c.db.transaction(async (tx) => {
    // Point the loser's records at the keeper.
    await tx.update(conversation).set({ contactId: keepId }).where(eq(conversation.contactId, mergeId));
    await tx.update(payment).set({ contactId: keepId }).where(eq(payment.contactId, mergeId));
    await tx.update(driverEvent).set({ contactId: keepId }).where(eq(driverEvent.contactId, mergeId));
    // Keeps each run's own time: the thread picks and dates runs by it (lib/automation/progress.ts).
    await tx.update(automationRun).set({ contactId: keepId, updatedAt: sql`${automationRun.updatedAt}` }).where(eq(automationRun.contactId, mergeId));
    await tx.update(formResponse).set({ contactId: keepId }).where(eq(formResponse.contactId, mergeId));

    // contact_tag is keyed (contact_id, tag_id), so a tag both already carry
    // would collide on the primary key — take the union, then drop the rest.
    const loserTags = await tx.select({ tagId: contactTag.tagId }).from(contactTag).where(eq(contactTag.contactId, mergeId));
    if (loserTags.length) {
      await tx
        .insert(contactTag)
        .values(loserTags.map((t) => ({ contactId: keepId, tagId: t.tagId })))
        .onConflictDoNothing();
      await tx.delete(contactTag).where(eq(contactTag.contactId, mergeId));
    }

    const merged: Record<string, unknown> = {
      ...(loser.attributes as Record<string, unknown> | null),
      ...(keep.attributes as Record<string, unknown> | null),
    };
    await tx
      .update(contact)
      .set({
        attributes: merged,
        name: keep.name ?? loser.name,
        email: keep.email ?? loser.email,
        // If either side was blocked, the merged customer stays blocked — the
        // safer of the two, since one of them asked not to be messaged.
        blocked: keep.blocked || loser.blocked,
        // Same for opt-out: an opt-out on either record wins.
        marketingOptIn: keep.marketingOptIn && loser.marketingOptIn,
      })
      .where(eq(contact.id, keepId));

    await tx.delete(contact).where(eq(contact.id, mergeId));
  });

  // Audit trail: whose chats now go to which number, the same row as a direct phone change.
  await recordAuditEvent(c.db, {
    table: "contact",
    recordId: mergeId,
    action: keep.phone !== loser.phone ? "phone_changed" : "merged",
    companyId: c.companyId,
    contactId: keepId,
    before: { contactId: mergeId, phone: loser.phone, name: loser.name },
    after: { contactId: keepId, phone: keep.phone, name: keep.name ?? loser.name },
    detail: { via: "merge" },
  });

  await logActivity(c.db, {
    companyId: c.companyId,
    actorMemberId: c.actorId,
    entityType: "contact",
    entityId: keepId,
    action: "merged",
    detail: { into: keep.name ?? keep.phone, from: loser.name ?? loser.phone },
  });

  revalidatePath("/contacts");
  revalidatePath("/inbox");
  revalidatePath("/dashboard");
  return { ok: true as const };
}

/** What the profile form gets back, so a refused phone number can say why. */
export type ProfileResult = { ok: true } | { error: string };

/**
 * Rename a contact / fix their email or phone number from the conversation panel.
 *
 * The phone is the number every send to this customer goes to (transport.ts
 * reads contact.phone at send time) and the wa_id an inbound message is matched
 * on, so correcting it here is what rescues a contact the ERP filed under the
 * wrong country code: a non-Malaysian number typed with a leading 0 gets "60"
 * from normalisePhone and every message to it fails. `phone` is optional: a
 * caller that does not send it (the AI Connector) leaves the number alone.
 */
export async function updateContactProfile(formData: FormData): Promise<ProfileResult> {
  const c = await ctx();
  if (!c) return { error: "Your session has expired. Sign in again." };
  const id = String(formData.get("contactId") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const rawPhone = String(formData.get("phone") ?? "").trim();
  if (!id) return { error: "No contact to update." };
  const mine = and(eq(contact.id, id), eq(contact.companyId, c.companyId));
  const seen = await editRefusal(c, id, false);
  if (seen) return { error: seen };

  let phoneChange: { from: string; to: string } | null = null;
  if (rawPhone) {
    const phone = await normalisePhone(rawPhone);
    const current = await c.db.query.contact.findFirst({ where: mine });
    if (!current) return { error: "That contact no longer exists." };
    if (phone !== current.phone) {
      // E.164 allows at most 15 digits; under 8 is not a full number anywhere.
      if (phone.length < 8 || phone.length > 15) {
        return { error: "Enter the full number with its country code, e.g. +60 12-345 6789." };
      }
      const clash = await c.db.query.contact.findFirst({
        where: and(eq(contact.companyId, c.companyId), eq(contact.phone, phone)),
      });
      if (clash) {
        return {
          error: `${formatPhone(phone)} already belongs to ${clash.name ?? "another contact"}. Merge the two on the Contacts page instead.`,
        };
      }
      // Every later message goes to the new number: "Manage settings" too (CN-06).
      const refused = await editRefusal(c, id, true);
      if (refused) return { error: refused };
      phoneChange = { from: current.phone, to: phone };
    }
  }

  try {
    await c.db
      .update(contact)
      // Blank clears the field rather than storing "", so an emptied box reverts
      // the row to "no name known" and the UI falls back to the phone number.
      .set({ name: name || null, email: email || null, ...(phoneChange ? { phone: phoneChange.to } : {}) })
      .where(mine);
  } catch (e) {
    // contact_company_phone_key: someone took the number between the check and the write.
    if (phoneChange) return { error: "That number was just taken by another contact. Reload and try again." };
    throw e;
  }
  if (phoneChange) {
    // Audit trail (CN-06): who moved this customer's messages to which number.
    await recordAuditEvent(c.db, {
      table: "contact",
      recordId: id,
      action: "phone_changed",
      companyId: c.companyId,
      contactId: id,
      before: { phone: phoneChange.from },
      after: { phone: phoneChange.to },
    });
    await logActivity(c.db, {
      companyId: c.companyId,
      actorMemberId: c.actorId,
      entityType: "contact",
      entityId: id,
      action: "phone_changed",
      detail: { from: formatPhone(phoneChange.from), to: formatPhone(phoneChange.to) },
    });
  }
  revalidatePath("/contacts");
  revalidatePath("/inbox");
  return { ok: true };
}

/**
 * Star a contact — Seampify's favourite on the conversation header.
 *
 * Lives in `attributes.starred` for the same reason remarks does: no migration
 * against a live database for what is a one-bit UI preference.
 */
export async function setContactStarred(formData: FormData) {
  const c = await ctx();
  if (!c) return;
  const id = String(formData.get("contactId") ?? "");
  const starred = String(formData.get("starred") ?? "") === "1";
  if (!id) return;
  if (await editRefusal(c, id, false)) return;
  const target = await c.db.query.contact.findFirst({
    where: and(eq(contact.id, id), eq(contact.companyId, c.companyId)),
  });
  if (!target) return;
  const next: Record<string, unknown> = {
    ...(target.attributes as Record<string, unknown> | null),
  };
  if (starred) next.starred = "1";
  else delete next.starred;
  await c.db
    .update(contact)
    .set({ attributes: next })
    .where(and(eq(contact.id, id), eq(contact.companyId, c.companyId)));
  revalidatePath("/contacts");
  revalidatePath("/inbox");
}

// ─────────────────────────── CSV import ───────────────────────────

/**
 * Show the operator what `normalisePhone` will actually store, before they
 * commit thousands of rows.
 *
 * The whole reason the import cannot be trusted blind is that the phone column
 * is the identity key: "011-1110 8822", "+60 11-1110 8822" and "601111108822"
 * are one customer, and a column of order references that happens to be mapped
 * to Phone is 4,000 junk contacts. Rendering the normalised value next to the
 * raw one makes both obvious in a glance at five rows.
 *
 * Auth-gated like every other action here even though it only transforms
 * strings — an unauthenticated endpoint that normalises phone numbers is a free
 * oracle, and the guard costs one memoised session read.
 */
export async function previewImportPhones(raws: string[]): Promise<PhonePreview[]> {
  const c = await pageCtx();
  if (!c || (await contactScope(c.db, c.me)) !== undefined) return [];
  const list = Array.isArray(raws) ? raws.slice(0, 20) : [];
  const out: PhonePreview[] = [];
  for (const raw of list) {
    const value = String(raw ?? "");
    const check = checkPhone(value, await normalisePhone(value));
    out.push(
      check.ok
        ? { raw: value, phone: check.phone, ok: true, message: "" }
        : { raw: value, phone: "", ok: false, message: check.message }
    );
  }
  return out;
}

/**
 * Find or create the tag the import stamps on every row it touches.
 *
 * Read-then-insert-then-read rather than an upsert with a RETURNING clause:
 * `onConflictDoUpdate` would have to set something, and the only settable
 * column is `color` — so re-running an import would repaint a tag the owner had
 * recoloured. `onConflictDoNothing` returns no row on conflict, hence the
 * second read, which only runs in the race.
 */
async function ensureTag(db: DB, contactCompanyId: string, name: string): Promise<string | null> {
  const tagCo = await tagCompanyId(db, contactCompanyId); // a company that follows another's tags stamps that list's tag
  const found = await db.query.tag.findFirst({
    where: and(eq(tag.companyId, tagCo), eq(tag.name, name)),
  });
  if (found) return found.id;
  await db.insert(tag).values({ companyId: tagCo, name }).onConflictDoNothing();
  const again = await db.query.tag.findFirst({
    where: and(eq(tag.companyId, tagCo), eq(tag.name, name)),
  });
  return again?.id ?? null;
}

interface PreparedRow {
  line: number;
  phone: string;
  name: string;
  email: string;
  attributes: Record<string, string>;
}

/**
 * Write one chunk of a CSV import, and account for every row in it.
 *
 * Called repeatedly by the Contacts import panel — the file is parsed in the
 * browser and arrives CHUNK_ROWS rows at a time, so nothing here holds a whole
 * address book in a 128 MB Worker isolate.
 *
 * Three things make this safe to run twice on the same file:
 *
 *  - The phone goes through `normalisePhone`, the same function `addContact`
 *    and the Contacts search use. One customer, one row, however their number
 *    was typed in the spreadsheet.
 *  - The write is the same `onConflictDoUpdate` on (company_id, phone) that
 *    `addContact` uses, so a number already in the CRM is updated in place.
 *  - Blank cells never overwrite. Name, email and every attribute are merged in
 *    JS against the row already in the database, so a CSV with an empty Email
 *    column does not wipe emails the inbox collected.
 *
 * The chunk is de-duplicated by normalised phone before it is written, because
 * Postgres refuses an ON CONFLICT DO UPDATE that would touch the same row twice
 * in one statement — an export listing a customer on two lines would otherwise
 * fail the entire chunk rather than folding the two lines together.
 */
export async function importContactsChunk(
  input: ImportChunkInput
): Promise<ImportChunkResult> {
  const c = await pageCtx();
  if (!c) {
    return { ok: false, error: "Your session has expired. Sign in again, then re-run the import." };
  }
  const viewer = await viewerRefusal(c);
  if (viewer) return { ok: false, error: viewer };
  if ((await contactScope(c.db, c.me)) !== undefined) {
    return { ok: false, error: "Importing a list is for admins: a file can overwrite any customer by phone number." };
  }

  const rows = Array.isArray(input?.rows) ? input.rows.slice(0, CHUNK_ROWS) : [];
  if (rows.length === 0) return { ok: true, outcomes: [] };

  const outcomes: RowOutcome[] = [];
  const prepared = new Map<string, PreparedRow>();

  for (const row of rows) {
    const line = Number(row?.line) || 0;
    const rawPhone = String(row?.phone ?? "");
    const check = checkPhone(rawPhone, await normalisePhone(rawPhone));
    if (!check.ok) {
      outcomes.push({ line, kind: "skipped", reason: check.reason, message: check.message });
      continue;
    }

    const name = String(row?.name ?? "").trim();
    const email = String(row?.email ?? "").trim();
    const attributes: Record<string, string> = {};
    for (const [k, v] of Object.entries(row?.attributes ?? {})) {
      const value = String(v ?? "").trim();
      if (value) attributes[k] = value;
    }

    const seen = prepared.get(check.phone);
    if (seen) {
      // Same customer, further down the file. The later line fills in whatever
      // the earlier one left blank and is reported as folded, not as a write.
      seen.name = seen.name || name;
      seen.email = seen.email || email;
      seen.attributes = { ...seen.attributes, ...attributes };
      outcomes.push({ line, kind: "duplicate", phone: check.phone, ofLine: seen.line });
      continue;
    }
    prepared.set(check.phone, { line, phone: check.phone, name, email, attributes });
  }

  const pending = [...prepared.values()];
  if (pending.length === 0) {
    outcomes.sort((a, b) => a.line - b.line);
    return { ok: true, outcomes };
  }

  await ensureContactColumns();

  // Read before write: ON CONFLICT cannot report which rows it inserted and
  // which it updated, and "142 created, 38 updated" is the whole answer the
  // operator is looking for. The same read supplies the values to merge against.
  const existing = await c.db.query.contact.findMany({
    where: and(
      eq(contact.companyId, c.companyId),
      inArray(
        contact.phone,
        pending.map((p) => p.phone)
      )
    ),
  });
  const before = new Map(existing.map((e) => [e.phone, e]));

  const mark: Record<string, string> = isReviewEmail(c.me.email) ? { sales_person: c.me.name } : {}; // as in addContact
  const values = pending.map((p) => {
    const prior = before.get(p.phone);
    const merged = { ...attrs(prior?.attributes), ...p.attributes, ...mark };
    return {
      companyId: c.companyId,
      phone: p.phone,
      name: p.name || prior?.name || null,
      email: p.email || prior?.email || null,
      // Only reached on a real insert: `source` is deliberately absent from the
      // conflict set below, so a contact that first arrived from WhatsApp keeps
      // saying so after a CSV touches it.
      source: "csv",
      attributes: Object.keys(merged).length > 0 ? merged : null,
      updatedAt: new Date(),
    };
  });

  const written = await c.db
    .insert(contact)
    .values(values)
    .onConflictDoUpdate({
      target: [contact.companyId, contact.phone],
      // The merge already happened in JS above, so every column here is just
      // the value this statement is carrying.
      set: {
        name: sql`excluded."name"`,
        email: sql`excluded."email"`,
        attributes: sql`excluded."attributes"`,
        updatedAt: sql`excluded."updated_at"`,
      },
    })
    .returning({ id: contact.id, phone: contact.phone });

  const writtenIds = new Map(written.map((w) => [w.phone, w.id]));
  for (const p of pending) {
    if (!writtenIds.has(p.phone)) {
      // Cannot happen with DO UPDATE, which returns a row per value. Reported
      // rather than assumed, so a row can never leave without a verdict.
      outcomes.push({
        line: p.line,
        kind: "skipped",
        reason: "not-written",
        message: `"${p.phone}" may not have been saved. Import the file again to be sure.`,
      });
      continue;
    }
    outcomes.push({
      line: p.line,
      kind: before.has(p.phone) ? "updated" : "created",
      phone: p.phone,
    });
  }

  const tagName = String(input?.tagName ?? "").trim().slice(0, 60);
  if (tagName && writtenIds.size > 0) {
    const tagId = await ensureTag(c.db, c.companyId, tagName);
    if (tagId) {
      await c.db
        .insert(contactTag)
        .values([...writtenIds.values()].map((contactId) => ({ contactId, tagId })))
        // contact_tag is keyed (contact_id, tag_id): a contact that already
        // carries the tag from an earlier run would collide on the primary key.
        .onConflictDoNothing();
    }
  }

  // Only the final chunk revalidates. Doing it per chunk would rebuild the
  // Contacts page twenty times behind an open panel for one import.
  if (input?.final) {
    revalidatePath("/contacts");
    revalidatePath("/dashboard");
    revalidatePath("/campaigns");
  }

  outcomes.sort((a, b) => a.line - b.line);
  return { ok: true, outcomes };
}

/** Bulk "Add tag" from the Contacts selection bar. Only this company's rows/tag. */
export async function bulkTagContacts(ids: string[], tagId: string): Promise<{ ok: boolean }> {
  const c = await pageCtx();
  if (!c || !tagId || !Array.isArray(ids) || ids.length === 0 || ids.length > 500 || (await viewerRefusal(c))) return { ok: false };
  const t = await c.db.query.tag.findFirst({ where: and(eq(tag.id, tagId), eq(tag.companyId, await tagCompanyId(c.db, c.companyId))) });
  if (!t) return { ok: false };
  const allowed = await contactIdsInScope(c.db, c.me, ids);
  const mine = allowed.map((id) => ({ id }));
  if (mine.length) {
    await c.db
      .insert(contactTag)
      .values(mine.map((r) => ({ contactId: r.id, tagId })))
      .onConflictDoNothing();
  }
  revalidatePath("/contacts");
  return { ok: true };
}

/** Bulk Block / Unblock from the Contacts selection bar. */
export async function bulkBlockContacts(ids: string[], blocked: boolean): Promise<{ ok: boolean }> {
  const c = await pageCtx();
  if (!c || !Array.isArray(ids) || ids.length === 0 || ids.length > 500 || (await viewerRefusal(c))) return { ok: false };
  await ensureContactColumns();
  const allowed = await contactIdsInScope(c.db, c.me, ids);
  if (allowed.length === 0) return { ok: true };
  await c.db
    .update(contact)
    .set({ blocked })
    .where(and(eq(contact.companyId, c.companyId), inArray(contact.id, allowed)));
  revalidatePath("/contacts");
  revalidatePath("/inbox");
  return { ok: true };
}

/** The log row for the contact list the screen saved as an Excel file. */
export async function recordContactsExport(rows: number): Promise<void> {
  const me = await getCurrentMember();
  if (!me || !Number.isInteger(rows) || rows < 1) return;
  await recordExport(me, "contacts", rows);
}
