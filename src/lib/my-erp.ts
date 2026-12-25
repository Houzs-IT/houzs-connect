// Which ERP's password signs a person in: their row's mark, else the company's own.

import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { company } from "@/db/schema";
import { rowSystem, SYSTEM_NAMES, type LoginSystem } from "@/lib/login-erp";
import { memberLogins } from "@/lib/member-login";

export async function myErp(me: { id: string; companyId: string }): Promise<{ system: LoginSystem; name: string }> {
  const db = getDb();
  const [co, marks] = await Promise.all([db.query.company.findFirst({ columns: { name: true, code: true }, where: eq(company.id, me.companyId) }), memberLogins(db, [me.id])]);
  const system = rowSystem({ loginSystem: marks.get(me.id)?.loginSystem ?? null, companyCode: co?.code ?? null, companyName: co?.name ?? "" });
  return { system, name: SYSTEM_NAMES[system] };
}
