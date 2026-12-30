// After a request is approved: which ERP's password opens each company, and
// whether that ERP has an account for the person's email. Approval only makes
// Connect's own record; without an ERP account they still cannot sign in.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { rowSystem, SYSTEM_NAMES, type LoginSystem } from "@/lib/login-erp";
import type { configuredErps, OtherErp } from "@/lib/erp-logins";
import { fetchDirectory } from "@/lib/sync/other-erp-run";

export type ErpAccount = {
  company: string;
  erp: string;
  /** null: it could not be checked here. */
  found: boolean | null;
};

async function inHouzs(db: DB, email: string): Promise<boolean | null> {
  try {
    const r = (await db.execute(sql`select 1 from public.users where lower(email) = ${email} and status = 'active' limit 1`)) as unknown as unknown[];
    return r.length > 0;
  } catch {
    return null;
  }
}

async function inOther(env: Parameters<typeof configuredErps>[0], erp: OtherErp, email: string): Promise<boolean | null> {
  try {
    const users = await fetchDirectory(env, erp);
    return users ? users.some((u) => u.active && u.email === email) : null;
  } catch (e) {
    console.error(`[access] the ${erp} user list could not be read`, e);
    return null;
  }
}

export async function erpAccounts(
  db: DB,
  env: Parameters<typeof configuredErps>[0],
  address: string,
  companies: { name: string; code: string | null }[]
): Promise<ErpAccount[]> {
  const email = address.trim().toLowerCase();
  const asked = new Map<LoginSystem, Promise<boolean | null>>();
  const ask = (s: LoginSystem) => {
    if (!asked.has(s)) asked.set(s, s === "houzs" ? inHouzs(db, email) : inOther(env, s, email));
    return asked.get(s)!;
  };
  return Promise.all(
    companies.map(async (c) => {
      // An active Houzs ERP account is the one they sign in with, whatever the company (lib/login-erp.ts).
      const inHouzsErp = await ask("houzs");
      const system = rowSystem({ houzsAccount: inHouzsErp === true, companyCode: c.code, companyName: c.name });
      return { company: c.name, erp: SYSTEM_NAMES[system], found: inHouzsErp === null ? null : await ask(system) };
    })
  );
}
