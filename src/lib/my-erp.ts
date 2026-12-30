// Which ERP's password signs a person in (lib/login-erp.ts): the Houzs ERP's when they
// have an active account there, else their company's own.

import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { company } from "@/db/schema";
import { rowSystem, SYSTEM_NAMES, type LoginSystem } from "@/lib/login-erp";
import { houzsAccounts } from "@/lib/member-login";

export async function myErp(me: { id: string; companyId: string }): Promise<{ system: LoginSystem; name: string }> {
  const db = getDb();
  const [co, accounts] = await Promise.all([db.query.company.findFirst({ columns: { name: true, code: true }, where: eq(company.id, me.companyId) }), houzsAccounts(db, [me.id])]);
  const system = rowSystem({ houzsAccount: accounts.has(me.id), companyCode: co?.code ?? null, companyName: co?.name ?? "" });
  return { system, name: SYSTEM_NAMES[system] };
}
