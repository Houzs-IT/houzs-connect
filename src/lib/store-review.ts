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
//   - it opens Service, Team chat, Contacts and its own settings only
//     (full-access.ts), and actions it has no need of use getStaffMember
//     (current-member.ts);
//   - whatever it reads of people, bills and counts is the demo company's only
//     (reviewOnly below); staff elsewhere do not find the demo company's people;
//   - a demo company payment is never sent to the ERP (sync/erp-payments.ts);
//   - a send on a demo company channel is stored and never reaches WhatsApp,
//     and nothing automatic acts there (whatsapp/transport.ts, automation).
//
// No next/* imports, so scripts/smoke-store-review.mjs runs it.

import { eq } from "drizzle-orm";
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

/** The member rows a sign-in may use: the reviewer's demo company ones only; anyone else's unchanged. */
export function reviewRows<T extends { companyCode?: string | null }>(email: string, rows: T[], review: StoreReview = storeReview()): T[] {
  return isReviewEmail(email, review) ? rows.filter((r) => isReviewCode(r.companyCode, review)) : rows;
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
