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

import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { company, member } from "@/db/schema";
import { rowSystem, type LoginSystem } from "@/lib/login-erp";
import { houzsAccounts } from "@/lib/member-login";
import { mayJoin } from "@/lib/store-review";

export interface CompanyChoice {
  id: string;
  name: string;
  current: boolean;
  /** No ERP counterpart — a Super Admin gets a member row on first entry. */
  connectOnly: boolean;
  /** The ERP company code (HOUZS, 2990), shown beside the name; null for Connect-only. */
  code: string | null;
  /** The ERP whose password opens this person's row there (lib/login-erp.ts rowSystem). */
  system: LoginSystem;
}

interface Who {
  /** The session's member row. */
  id?: string;
  companyId: string;
  email: string;
  role: string;
  /** "Log in as" (lib/login-as.ts): the Super Admin behind the session. */
  loginAs?: { memberId: string } | null;
}

export function isSuperAdmin(role: string): boolean {
  return role === "SUPER_ADMIN";
}

/** Where this person may work. "Log in as": only where the Super Admin behind it may work too. */
export async function companyChoices(db: DB, me: Who): Promise<CompanyChoice[]> {
  if (!me.loginAs) return choicesOf(db, me);
  const by = await db.query.member.findFirst({ columns: { id: true, companyId: true, email: true, role: true }, where: eq(member.id, me.loginAs.memberId) });
  const [theirs, mine] = await Promise.all([choicesOf(db, me), by ? choicesOf(db, by) : []]);
  const open = new Set(mine.map((c) => c.id));
  return theirs.filter((c) => open.has(c.id));
}

async function choicesOf(db: DB, me: Who): Promise<CompanyChoice[]> {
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
      columns: { id: true, companyId: true },
      where: and(eq(member.email, me.email), eq(member.active, true), ne(member.status, "disabled"), bypassReadCache()),
    }),
  ]);
  const rowIn = new Map(rows.map((r) => [r.companyId, r.id]));
  const ids = [...new Set([...(me.id ? [me.id] : []), ...rows.map((r) => r.id)])];
  const accounts = await houzsAccounts(db, ids);
  // Each company's ERP for this person (lib/login-erp.ts; owner decision 2026-12-30):
  // the Houzs ERP when they have an active account there, else the company's own. A
  // company they hold no row in (a Super Admin's first entry into a Connect-only
  // one) counts as its own ERP's: Hookka takes a tick on the Team page.
  const systemOf = (c: { id: string; code: string | null; name: string }): LoginSystem => {
    const rowId = c.id === me.companyId && me.id ? me.id : rowIn.get(c.id);
    return rowSystem({ houzsAccount: !!rowId && accounts.has(rowId), companyCode: c.code, companyName: c.name });
  };
  // Only rows the same ERP signs in to as the one the session stands on.
  const own = companies.find((c) => c.id === me.companyId);
  const mine = own ? systemOf(own) : null;
  const sameErp = (c: { id: string; code: string | null; name: string }) => !mine || systemOf(c) === mine;
  return companies
    .filter(
      (c) =>
        c.id === me.companyId ||
        (mayJoin(me.email, c.code) && sameErp(c) && (rowIn.has(c.id) || (isSuperAdmin(me.role) && c.erpCompanyId == null)))
    )
    .map((c) => ({
      id: c.id,
      name: c.name,
      current: c.id === me.companyId,
      connectOnly: c.erpCompanyId == null,
      code: c.code ?? null,
      system: systemOf(c),
    }));
}

/** The companies a person works for: the one they are in, and each with an active member row for their email. */
export async function readerCompanyIds(db: DB, me: { email: string; companyId: string }): Promise<Set<string>> {
  const rows = await db.query.member.findMany({
    columns: { companyId: true },
    where: and(sql`lower(${member.email}) = ${me.email.toLowerCase()}`, eq(member.active, true), ne(member.status, "disabled"), bypassReadCache()),
  });
  return new Set([me.companyId, ...rows.map((r) => r.companyId)]);
}

/** May this person see the one behind this email on Team and in photos? A Super Admin: anyone. */
export async function inReadersCompanies(db: DB, me: { email: string; role: string; companyId: string }, email: string): Promise<boolean> {
  if (isSuperAdmin(me.role)) return true;
  const mine = await readerCompanyIds(db, me);
  const rows = await db.query.member.findMany({ columns: { companyId: true }, where: and(sql`lower(trim(${member.email})) = ${email.trim().toLowerCase()}`, bypassReadCache()) });
  return rows.some((r) => mine.has(r.companyId));
}
