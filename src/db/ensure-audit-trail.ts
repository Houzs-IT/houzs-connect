// The audit trail (migration 0030), self-applied at runtime: production does not
// run `pnpm db:migrate` (tasks/HANDOFF.md §0). One cheap check per isolate; the
// DDL only runs when the table, the trigger function's version stamp or a
// table's trigger is missing. Never throws: a missing trail must not stop work.

import { sql } from "drizzle-orm";
import type { DB } from "./client";
import { AUDIT_DDL, AUDIT_VERSION, AUDITED_TABLES, OWN_AUDIT_TABLES } from "./audit-trail-ddl";

let ensured: Promise<boolean> | null = null;
let retryAt = 0;

const tables = AUDITED_TABLES.map((t) => `'${t}'`).join(",");
const own = OWN_AUDIT_TABLES.map((t) => `'${t}'`).join(",");

async function installed(db: DB): Promise<boolean> {
  const rows = (await db.execute(
    sql.raw(`SELECT
      to_regclass('"connect"."audit_trail"') IS NOT NULL AS has_table,
      (SELECT obj_description(p.oid, 'pg_proc') FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
        WHERE ns.nspname = 'connect' AND p.proname = 'audit_row' LIMIT 1) AS version,
      (SELECT count(*) FROM pg_trigger WHERE tgname = 'audit_trail_row')
        + (SELECT count(*) FROM pg_trigger WHERE tgname IN ('audit_trail_reply', 'audit_trail_message_delete')) / 2 AS triggers,
      (SELECT count(*) FROM unnest(ARRAY[${tables}, 'message']) x WHERE to_regclass(format('"connect".%I', x)) IS NOT NULL) AS wanted,
      (SELECT count(*) FROM pg_trigger WHERE tgname = 'audit_trail_row' AND tgrelid IN (SELECT to_regclass(format('"connect".%I', x)) FROM unnest(ARRAY[${own}]) x)) AS stray`)
  )) as unknown as { has_table: boolean; version: string | null; triggers: number; wanted: number; stray: number }[];
  const r = rows[0];
  return !!r && r.has_table && r.version === AUDIT_VERSION && Number(r.triggers) >= Number(r.wanted) && Number(r.stray) === 0;
}

async function run(db: DB): Promise<boolean> {
  if (await installed(db)) return true;
  for (const stmt of AUDIT_DDL) {
    try {
      await db.execute(sql.raw(stmt));
    } catch (e) {
      console.warn("[audit-trail] could not apply:", stmt.slice(0, 80), (e as Error).message);
    }
  }
  return installed(db);
}

/** True when the trail and every trigger are in place. A partial install (say, a table the Worker role does not own) is retried at most every 10 minutes. */
export async function ensureAuditTrail(db: DB): Promise<boolean> {
  if (!ensured || (retryAt && Date.now() > retryAt)) {
    retryAt = 0;
    ensured = run(db)
      .catch((e) => {
        console.warn("[audit-trail] check failed:", (e as Error).message);
        return false;
      })
      .then((ok) => {
        if (!ok) retryAt = Date.now() + 10 * 60_000;
        return ok;
      });
  }
  return ensured;
}
