// Runs each ensure* module's DDL once per deploy instead of once per isolate.
//
// The ensure* modules exist because production does not run `pnpm db:migrate`:
// each applies its own IF NOT EXISTS statements the first time an isolate needs
// them. Isolates are short-lived, so "the first time" was about 130,000 times
// in six months for the busiest module, and it was not free:
//
//   - An `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` that changes nothing still
//     takes an ACCESS EXCLUSIVE lock on the table (member, contact, channel).
//   - On Supabase it also fires the `pgrst_ddl_watch` event trigger, which
//     tells PostgREST to reload its schema cache: about half a second of
//     catalog queries each time, on the database the ERP shares. Checked on
//     staging 2026-12-17: `CREATE TABLE / INDEX IF NOT EXISTS` on an existing
//     object does not cause a reload; a no-op `ALTER TABLE` does, every time.
//
// So a module's statements now run only when this build has not recorded them
// yet. "This build" is the deploy's id (next.config.ts, the commit SHA): every
// deploy applies each module once, the first time it is needed, so a column
// added in a release can never be skipped by a stale record, and nobody has to
// remember to bump a version. After that an isolate reads the list of applied
// steps once (one small query, shared by every module) and runs no DDL at all.
//
// Anything going wrong here falls back to what happened before: run the DDL.
// A build with no id (`next dev`, the smoke scripts) always runs it.

import { sql } from "drizzle-orm";
import type { DB } from "./client";
import { bypassReadCache } from "./fresh";

const BUILD = process.env.NEXT_PUBLIC_BUILD_ID || "dev";

/** The steps this build has recorded, read once per isolate. */
let applied: Promise<Set<string>> | null = null;
let tableReady: Promise<unknown> | null = null;

function readSteps(db: DB, fresh: boolean): Promise<Set<string>> {
  const bypass = fresh ? sql` and ${bypassReadCache()}` : sql``;
  return db
    .execute(sql`select "step" from "connect"."schema_applied" where "build" = ${BUILD}${bypass}`)
    .then((rows) => new Set((rows as unknown as { step: string }[]).map((r) => r.step)))
    .catch(() => new Set<string>()); // no table yet, or no access: nothing is known to be applied
}

function appliedSteps(db: DB): Promise<Set<string>> {
  // Not bypassReadCache(): rows for a build are only ever added, so a cached
  // answer can at worst say "not applied yet", and then applyOnce asks again.
  applied ??= readSteps(db, false);
  return applied;
}

/**
 * Whether this build recorded `step`, asked again of Postgres itself (past the
 * Hyperdrive cache). The list read at isolate start goes stale: an isolate that
 * read it before another isolate recorded a step re-ran that step's DDL the
 * first time it needed it, minutes later (production 2026-12-17: `contact`
 * recorded 19:15:16 MYT, its DDL run 5 more times 19:34–19:39). One small read
 * per step an isolate has not seen recorded, instead of the DDL.
 */
async function recordedNow(db: DB, step: string, done: Set<string>): Promise<boolean> {
  const fresh = await readSteps(db, true);
  for (const s of fresh) done.add(s);
  return done.has(step);
}

async function record(db: DB, step: string): Promise<void> {
  tableReady ??= db.execute(sql`
    CREATE TABLE IF NOT EXISTS "connect"."schema_applied" (
      "build" text NOT NULL,
      "step" text NOT NULL,
      "applied_at" timestamp with time zone DEFAULT now() NOT NULL,
      PRIMARY KEY ("build", "step")
    )
  `);
  try {
    await tableReady;
  } catch (e) {
    tableReady = null;
    throw e;
  }
  await db.execute(
    sql`insert into "connect"."schema_applied" ("build", "step") values (${BUILD}, ${step}) on conflict do nothing`
  );
  // Old deploys' rows. A build still live after 30 days loses its rows here only
  // when another build records, and then simply applies and records once more.
  await db.execute(
    sql`delete from "connect"."schema_applied" where "build" <> ${BUILD} and "applied_at" < now() - interval '30 days'`
  );
}

/**
 * Runs `run` unless this build already recorded `step`. Rejects when `run`
 * does, and then records nothing, so the next caller tries again.
 */
export async function applyOnce(db: DB, step: string, run: (db: DB) => Promise<void>): Promise<void> {
  if (BUILD === "dev") return run(db);
  const done = await appliedSteps(db);
  if (done.has(step) || (await recordedNow(db, step, done))) return;
  await run(db);
  done.add(step);
  await record(db, step).catch((e) => {
    console.warn(`[ensure] could not record ${step}:`, (e as Error).message);
  });
}
