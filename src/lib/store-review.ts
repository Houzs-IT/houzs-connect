// The App Store / Google Play review account, and the demo company it lives in.
//
// Two settings, both Worker secrets and never written in the repository:
//   STORE_REVIEW_EMAIL         who the reviewer signs in as
//   STORE_REVIEW_COMPANY_CODE  company.code of the demo company
// An empty or missing setting matches nobody and no company, so without them
// every rule below does nothing. The reviewer with no demo company set can open
// no company at all.
//
// What the rules are (each enforced on the server):
//   - the ERP copy skips the account, sign-in and every request keep it in the
//     demo company (sync/erp-org.ts, login/actions.ts, current-member.ts);
//   - it works in Service, Team chat, Contacts and its own settings only
//     (myModules), and actions it has no need of use getStaffMember
//     (current-member.ts);
//   - it may also open the screens listed in review-screens.ts, and it is
//     never more than an agent (full-access.ts, current-member.ts);
//   - on those screens it writes only the demo company's own rows, and anything
//     that would leave the app is answered "nothing was sent" (review-writes.ts);
//   - whatever it reads of people, bills and counts is the demo company's only
//     (reviewOnly below); staff elsewhere do not find the demo company's people;
//   - nobody else can be placed in or switched into the demo company (companies.ts,
//     the Team page, access approval, the ERP copy), and its people reads show only
//     the review account and the invented colleagues (shownPerson below);
//   - a demo company payment is never sent to the ERP (sync/erp-payments.ts);
//   - a send on a demo company channel is stored and never reaches WhatsApp,
//     and nothing automatic acts there (whatsapp/transport.ts, automation).
//
// No next/* imports, so scripts/smoke-store-review.mjs runs it.

import { eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DB } from "@/db/client";
import { channel, company } from "@/db/schema";

export interface StoreReview {
  /** Trimmed, lower-cased. "" matches nobody. */
  email: string;
  /** Trimmed, upper-cased. "" matches no company. */
  companyCode: string;
}

export function storeReview(env: Record<string, string | undefined> = process.env): StoreReview {
  return {
    email: (env.STORE_REVIEW_EMAIL ?? "").trim().toLowerCase(),
    companyCode: (env.STORE_REVIEW_COMPANY_CODE ?? "").trim().toUpperCase(),
  };
}

export function isReviewEmail(email: string | null | undefined, review: StoreReview = storeReview()): boolean {
  return review.email !== "" && (email ?? "").trim().toLowerCase() === review.email;
}

export function isReviewCode(code: string | null | undefined, review: StoreReview = storeReview()): boolean {
  return review.companyCode !== "" && (code ?? "").trim().toUpperCase() === review.companyCode;
}

/** For a list or count that would span companies: the one company the reviewer may see, or null (no limit) for anyone else. */
export function reviewOnly(me: { email: string; companyId: string }, review: StoreReview = storeReview()): string | null {
  return isReviewEmail(me.email, review) ? me.companyId : null;
}

/** The invented colleagues the set-up script creates beside the review account. */
export const REVIEW_COLLEAGUES = 3;
export const reviewColleagueId = (n: number, companyId: string) => `storereview_colleague_${n}_${companyId}`;

type PersonColumns = { id: SQLWrapper; email: SQLWrapper; companyId: SQLWrapper };

/**
 * SQL over one connect.member row (its alias in raw SQL, or its columns): may this
 * person be shown in what is read of company `inCompany`? Wherever the person's
 * own company or the one being read is the demo company, only the review account
 * and the invented colleagues, by id: a positive list, so a row that got there
 * any other way is not shown. Everyone elsewhere, and everyone while the setting
 * is absent.
 */
export function shownPerson(m: string | PersonColumns, inCompany: string | SQLWrapper, review: StoreReview = storeReview()): SQL {
  if (!review.companyCode) return sql`true`;
  const c = typeof m === "string" ? { id: sql.raw(`${m}.id`), email: sql.raw(`${m}.email`), companyId: sql.raw(`${m}.company_id`) } : m;
  const invented = Array.from({ length: REVIEW_COLLEAGUES }, (_, n) => sql`${reviewColleagueId(n, "")}::text || ${c.companyId}`);
  return sql`(lower(trim(${c.email})) = ${review.email} or ${c.id} in (${sql.join(invented, sql`, `)}) or not exists (
    select 1 from connect.company demo_co where demo_co.id in (${c.companyId}, ${inCompany}) and upper(trim(coalesce(demo_co.code, ''))) = ${review.companyCode}))`;
}

/** The same rule for a member id already read: may `me` be shown who it is? Anyone but the review account: yes. */
export function reviewMaySee(me: { id: string; email: string; companyId: string }, memberId: string | null | undefined, review: StoreReview = storeReview()): boolean {
  if (!isReviewEmail(me.email, review)) return true;
  return !!memberId && (memberId === me.id || Array.from({ length: REVIEW_COLLEAGUES }, (_, n) => reviewColleagueId(n, me.companyId)).includes(memberId));
}

/** An address stored as text ("last saved by"): the review account is shown only its own and the invented ones. */
export function shownBy(me: { email: string }, by: string | null | undefined, review: StoreReview = storeReview()): string | null {
  const email = (by ?? "").trim().toLowerCase();
  if (!email) return null;
  return !isReviewEmail(me.email, review) || email === review.email || email.endsWith("@example.invalid") ? (by ?? null) : null;
}

/** SQL: chat `channelId` is not a one-to-one chat with someone who may not be shown. */
export function shownChat(channelId: SQLWrapper, review: StoreReview = storeReview()): SQL {
  if (!review.companyCode) return sql`true`;
  return sql`not exists (
    select 1 from connect.internal_channel dc
    join connect.internal_channel_member dx on dx.channel_id = dc.id
    join connect.member dp on dp.id = dx.member_id
    where dc.id = ${channelId} and dc.kind = 'dm' and not ${shownPerson("dp", sql`dc.company_id`, review)})`;
}

/** May this address be given a row in the company with this code? The demo company takes the review account only. */
export function mayJoin(email: string | null | undefined, code: string | null | undefined, review: StoreReview = storeReview()): boolean {
  return !isReviewCode(code, review) || isReviewEmail(email, review);
}

/** The member rows a sign-in may use: the reviewer's demo company ones only; anyone else's all but those. */
export function reviewRows<T extends { companyCode?: string | null }>(email: string, rows: T[], review: StoreReview = storeReview()): T[] {
  if (isReviewEmail(email, review)) return rows.filter((r) => isReviewCode(r.companyCode, review));
  return rows.some((r) => isReviewCode(r.companyCode, review)) ? rows.filter((r) => !isReviewCode(r.companyCode, review)) : rows;
}

/** Is this the demo company? Nothing is read while the setting is absent. */
export async function isReviewCompany(db: DB, companyId: string): Promise<boolean> {
  const review = storeReview();
  if (!review.companyCode) return false;
  const row = await db.query.company.findFirst({ columns: { code: true }, where: eq(company.id, companyId) });
  return isReviewCode(row?.code, review);
}

/** Is this a channel of the demo company? Nothing is read while the setting is absent. */
export async function isReviewChannel(db: DB, channelId: string): Promise<boolean> {
  if (!storeReview().companyCode) return false;
  const row = await db.query.channel.findFirst({ columns: { companyId: true }, where: eq(channel.id, channelId) });
  return row ? isReviewCompany(db, row.companyId) : false;
}
