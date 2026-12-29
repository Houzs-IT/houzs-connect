// The two counts on the Settings menu that span companies. `onlyCompanyId`
// (store-review.ts reviewOnly): that company's alone. No next/* imports, so
// scripts/smoke-store-review.mjs runs it.

import { and, count, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { channel, company } from "@/db/schema";

export function companyCount(db: DB, onlyCompanyId: string | null) {
  return db.select({ n: count() }).from(company).where(and(eq(company.active, true), onlyCompanyId ? eq(company.id, onlyCompanyId) : undefined));
}

export function channelCount(db: DB, onlyCompanyId: string | null) {
  return db.select({ n: count() }).from(channel).where(onlyCompanyId ? eq(channel.companyId, onlyCompanyId) : undefined);
}
