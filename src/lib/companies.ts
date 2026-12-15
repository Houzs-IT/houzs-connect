// Which companies a signed-in person can work in.
//
// A session is one member row, and a member row is one company, so "switching
// company" means signing in as the same person's row in another company. Login
// lands in one of them (lib/company-brand.ts); this is how anyone reaches another.
//
// Two ways to be allowed in:
//   1. An active member row in that company. The ERP org sync creates these per
//      ERP company grant, so this respects exactly what the ERP decided.
//   2. Super Admin, for a company that exists ONLY in Connect (no ERP id —
//      Hookka is the first). The ERP sync cannot grant a company the ERP does not
//      have, so without this nobody could ever open that company's inbox. Anyone
//      else needs a Super Admin's tick on the Team page.
// A Super Admin is deliberately NOT let into an ERP company the ERP has not granted:
// that grant is the ERP's call, not Connect's.

import { and, asc, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { company, member } from "@/db/schema";
import { companyErp } from "@/lib/login-erp";

export interface CompanyChoice {
  id: string;
  name: string;
  current: boolean;
  /** No ERP counterpart — a Super Admin gets a member row on first entry. */
  connectOnly: boolean;
  /** The ERP company code (HOUZS, 2990), shown beside the name; null for Connect-only. */
  code: string | null;
}

interface Who {
  companyId: string;
  email: string;
  role: string;
}

export function isSuperAdmin(role: string): boolean {
  return role === "SUPER_ADMIN";
}

export async function companyChoices(db: DB, me: Who): Promise<CompanyChoice[]> {
  // Staff switch only between companies ticked for them; with one, the switcher
  // stays hidden (it needs two choices) (CONNECT-0003).
  const [companies, rows] = await Promise.all([
    db.query.company.findMany({
      columns: { id: true, name: true, erpCompanyId: true, code: true },
      // Fresh (db/fresh.ts): a company created a moment ago must be switchable now.
      where: and(eq(company.active, true), bypassReadCache()),
      orderBy: asc(company.createdAt),
    }),
    db.query.member.findMany({
      columns: { companyId: true },
      where: and(eq(member.email, me.email), eq(member.active, true), bypassReadCache()),
    }),
  ]);
  const memberOf = new Set(rows.map((r) => r.companyId));
  // Only companies the same ERP signs in to (lib/login-erp.ts, review of #277 M3):
  // the session's company says which ERP checked the password.
  const own = companies.find((c) => c.id === me.companyId);
  const sameErp = (c: { code: string | null; name: string }) => !own || companyErp(c) === companyErp(own);
  return companies
    .filter(
      (c) =>
        c.id === me.companyId ||
        (sameErp(c) && (memberOf.has(c.id) || (isSuperAdmin(me.role) && c.erpCompanyId == null)))
    )
    .map((c) => ({
      id: c.id,
      name: c.name,
      current: c.id === me.companyId,
      connectOnly: c.erpCompanyId == null,
      code: c.code ?? null,
    }));
}
