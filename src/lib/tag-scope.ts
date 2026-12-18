// Whose tag list a company uses.
//
// `connect.company.tag_owner_company_id` (migration 0038) lets a company use
// another company's tags instead of its own: 2990's Home follows Houzs Century,
// so the two share ONE list and a Service inbox shows each tag once. Null (the
// default, and every company today) means "I own my tags".
//
// Every read or write of `connect.tag` that used to be scoped by the viewer's
// or the contact's company is scoped by `tagCompanyId()` instead. The security
// boundary is unchanged: the tag.company_id predicate stays on every query, it
// is just the resolved company's id. Resolve first, then predicate.
//
// The lookup is one small query per company per request (cached on the request's
// db client). If the column is not there yet (code deployed before the DDL was
// applied) every company resolves to itself, i.e. exactly the old behaviour.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";

const cache = new WeakMap<object, Map<string, Promise<string>>>();

function perDb(db: DB): Map<string, Promise<string>> {
  let m = cache.get(db as object);
  if (!m) cache.set(db as object, (m = new Map()));
  return m;
}

type OwnerRow = { id: string; owner: string | null };

async function lookup(db: DB, ids: string[]): Promise<OwnerRow[]> {
  try {
    const rows = await db.execute(
      sql`select "id", "tag_owner_company_id" as "owner" from "connect"."company" where "id" in (${sql.join(
        ids.map((i) => sql`${i}`),
        sql`, `
      )})`
    );
    return rows as unknown as OwnerRow[];
  } catch (e) {
    console.warn("[tag-scope] could not read tag_owner_company_id, using own tags:", (e as Error).message);
    return [];
  }
}

/** The company whose tag list `companyId` uses: its tag owner, else itself. */
export async function tagCompanyId(db: DB, companyId: string): Promise<string> {
  const m = perDb(db);
  let p = m.get(companyId);
  if (!p) {
    p = lookup(db, [companyId]).then((rows) => rows[0]?.owner || companyId);
    m.set(companyId, p);
  }
  return p;
}

/** Same for many companies at once: companyId -> tag-owner id (one query). */
export async function tagCompanyIds(db: DB, companyIds: string[]): Promise<Map<string, string>> {
  const m = perDb(db);
  const wanted = [...new Set(companyIds)];
  const missing = wanted.filter((i) => !m.has(i));
  if (missing.length) {
    const q = lookup(db, missing);
    for (const id of missing) {
      m.set(
        id,
        q.then((rows) => rows.find((r) => r.id === id)?.owner || id)
      );
    }
  }
  const out = new Map<string, string>();
  await Promise.all(wanted.map(async (i) => out.set(i, await m.get(i)!)));
  return out;
}
