// The audit trail (migration 0030), self-applied at runtime: production does not
// run `pnpm db:migrate` (tasks/HANDOFF.md §0). One cheap check per isolate; when
// something is missing, only the statements for what is missing run, one isolate
// at a time. Never throws: a missing trail must not stop work.
//
// Why not simply re-run the whole AUDIT_DDL (it is idempotent)? Production
// 2026-12-24 did, after a table was added to AUDITED_TABLES, and logged 81
// errors in a minute:
//   - audit_trail belongs to postgres on purpose (AUDIT_HARDEN_SQL), and
//     CREATE INDEX checks the owner before IF NOT EXISTS: "must be owner of
//     table audit_trail" for every index, although all four were there.
//   - isolates replacing the same function at once: "tuple concurrently updated".

import { sql } from "drizzle-orm";
import type { DB } from "./client";
import { AUDIT_DDL, AUDIT_VERSION, AUDITED_TABLES, OWN_AUDIT_TABLES } from "./audit-trail-ddl";
import { bypassReadCache } from "./fresh";

let ensured: Promise<boolean> | null = null;
let retryAt = 0;

const RETRY_MS = 10 * 60_000;

// ── AUDIT_DDL, sorted by what each statement installs (its text is migration 0030 / 0032 / 0040 word for word) ──
const having = (text: string) => AUDIT_DDL.filter((s) => s.includes(text));
const defining = (fnName: string) => AUDIT_DDL.filter((s) => s.startsWith(`CREATE OR REPLACE FUNCTION "connect"."${fnName}"(`));
const TABLE = having(`CREATE TABLE IF NOT EXISTS "connect"."audit_trail"`);
const INDEXES = AUDIT_DDL.flatMap((stmt) => {
  const name = /^CREATE INDEX IF NOT EXISTS "(\w+)"/.exec(stmt)?.[1];
  return name ? [{ name, stmt }] : [];
});
/** audit_row, what it calls, and the version stamp: replaced together or not at all. */
const ROW_FUNCTIONS = [
  ...defining("audit_secret_key"),
  ...defining("audit_mask"),
  ...defining("audit_row"),
  ...having(`COMMENT ON FUNCTION`),
];
const GUARD_FUNCTION = defining("audit_append_only");
const GUARD_TRIGGERS = having(`CREATE TRIGGER "audit_trail_append_only"`);
const ROW_TRIGGERS = having(`CREATE TRIGGER "audit_trail_row"`);
const DROP_STRAY = having(`DROP TRIGGER IF EXISTS "audit_trail_row"`);
const MESSAGE_TRIGGERS = having(`CREATE TRIGGER "audit_trail_reply"`);

export type AuditState = {
  hasTable: boolean;
  /** Whether this login may change audit_trail itself (production: no, postgres owns it). */
  ownsTable: boolean;
  missingIndexes: string[];
  /** The stamp on audit_row, null when there is none. */
  version: string | null;
  hasRowFunctions: boolean;
  hasGuardFunction: boolean;
  hasGuardTriggers: boolean;
  /** Audited tables that exist and have no trigger. */
  missingTriggers: string[];
  missingMessageTriggers: boolean;
  /** Tables with an audit of their own that still carry the generic trigger. */
  strayTriggers: boolean;
};

const lit = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(",");
const rel = (name: string) => `to_regclass(format('"connect".%I', ${name}))`;
const trigger = (name: string, on: string) => `EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '${name}' AND tgrelid = ${on})`;
const fn = (names: string[]) =>
  `(SELECT count(DISTINCT p.proname) FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
      WHERE ns.nspname = 'connect' AND p.proname IN (${lit(names)})) = ${names.length}`;

const STATE_SQL = `SELECT
  ${rel("'audit_trail'")} IS NOT NULL AS has_table,
  coalesce((SELECT pg_has_role(current_user, c.relowner, 'USAGE') FROM pg_class c WHERE c.oid = ${rel("'audit_trail'")}), true) AS owns_table,
  (SELECT string_agg(x, ',') FROM unnest(ARRAY[${lit(INDEXES.map((i) => i.name))}]) x WHERE ${rel("x")} IS NULL) AS missing_indexes,
  (SELECT obj_description(p.oid, 'pg_proc') FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'connect' AND p.proname = 'audit_row' LIMIT 1) AS version,
  ${fn(["audit_secret_key", "audit_mask", "audit_row"])} AS has_row_functions,
  ${fn(["audit_append_only"])} AS has_guard_function,
  ${trigger("audit_trail_append_only", rel("'audit_trail'"))} AND ${trigger("audit_trail_no_truncate", rel("'audit_trail'"))} AS has_guard_triggers,
  (SELECT string_agg(x, ',') FROM unnest(ARRAY[${lit(AUDITED_TABLES)}]) x
    WHERE ${rel("x")} IS NOT NULL AND NOT ${trigger("audit_trail_row", rel("x"))}) AS missing_triggers,
  ${rel("'message'")} IS NOT NULL AND NOT (${trigger("audit_trail_reply", rel("'message'"))} AND ${trigger("audit_trail_message_delete", rel("'message'"))}) AS missing_message_triggers,
  EXISTS (SELECT 1 FROM unnest(ARRAY[${lit(OWN_AUDIT_TABLES)}]) x WHERE ${trigger("audit_trail_row", rel("x"))}) AS stray_triggers`;

async function readState(db: DB): Promise<AuditState> {
  // Past the Hyperdrive cache: a cached "missing" would send an isolate to repair what another one just did.
  const [r] = (await db.execute(sql`${sql.raw(STATE_SQL)} WHERE ${bypassReadCache()}`)) as unknown as {
    has_table: boolean;
    owns_table: boolean;
    missing_indexes: string | null;
    version: string | null;
    has_row_functions: boolean;
    has_guard_function: boolean;
    has_guard_triggers: boolean;
    missing_triggers: string | null;
    missing_message_triggers: boolean;
    stray_triggers: boolean;
  }[];
  return {
    hasTable: r.has_table,
    ownsTable: r.owns_table,
    missingIndexes: r.missing_indexes?.split(",") ?? [],
    version: r.version,
    hasRowFunctions: r.has_row_functions,
    hasGuardFunction: r.has_guard_function,
    hasGuardTriggers: r.has_guard_triggers,
    missingTriggers: r.missing_triggers?.split(",") ?? [],
    missingMessageTriggers: r.missing_message_triggers,
    strayTriggers: r.stray_triggers,
  };
}

/** The trail records everything it should. The indexes and the append-only guard do not decide this: this login may not be allowed to add them. */
function recording(s: AuditState): boolean {
  return s.hasTable && s.hasRowFunctions && s.version === AUDIT_VERSION && !s.missingTriggers.length && !s.missingMessageTriggers && !s.strayTriggers;
}

/** What to run for this state, in AUDIT_DDL's order; the statements of one step succeed or fail together. Empty = nothing to do. */
export function auditRepairSteps(s: AuditState): string[][] {
  const steps: string[][] = [];
  const stale = s.version !== AUDIT_VERSION;
  if (!s.hasTable) steps.push(TABLE);
  if (s.ownsTable) for (const i of INDEXES) if (s.missingIndexes.includes(i.name)) steps.push([i.stmt]);
  if (stale || !s.hasRowFunctions) steps.push(ROW_FUNCTIONS);
  if (stale || !s.hasGuardFunction) steps.push(GUARD_FUNCTION);
  if (s.ownsTable && !s.hasGuardTriggers) steps.push(GUARD_TRIGGERS);
  if (s.missingTriggers.length) steps.push(ROW_TRIGGERS);
  if (s.strayTriggers) steps.push(DROP_STRAY);
  if (s.missingMessageTriggers) steps.push(MESSAGE_TRIGGERS);
  return steps;
}

async function repair(db: DB): Promise<void> {
  await db.transaction(async (tx) => {
    const t = tx as unknown as DB;
    // Someone's request is waiting on this: give up rather than queue behind a busy table or another isolate.
    await t.execute(sql`SET LOCAL lock_timeout = '3s'`);
    // Transaction-level: Hyperdrive pools by transaction, so a session-level lock could outlive this client.
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext('connect.audit_trail:ensure'))`);
    // Asked again under the lock: the isolate before this one has usually done it.
    for (const step of auditRepairSteps(await readState(t))) {
      try {
        // A savepoint, so one refused step does not undo the others.
        await t.transaction(async (sp) => {
          for (const stmt of step) await sp.execute(sql.raw(stmt));
        });
      } catch (e) {
        console.warn("[audit-trail] could not apply:", step[0].slice(0, 80), reason(e));
      }
    }
  });
}

/** Drizzle's own message is the whole failed query; Postgres's reason is its cause. */
function reason(e: unknown): string {
  const err = e as Error & { cause?: unknown };
  return err.cause instanceof Error ? err.cause.message : err.message;
}

/** One isolate's check, and the repair when something is missing. ensureAuditTrail runs it once; exported for scripts/smoke-audit-trail.mjs. */
export async function checkAuditTrail(db: DB): Promise<boolean> {
  let state = await readState(db);
  if (auditRepairSteps(state).length) {
    try {
      await repair(db);
    } catch (e) {
      console.warn("[audit-trail] repair stopped:", reason(e));
    }
    state = await readState(db);
  }
  if (!state.ownsTable && (state.missingIndexes.length || !state.hasGuardTriggers)) {
    console.warn("[audit-trail] only the owner of connect.audit_trail can add:", [...state.missingIndexes, ...(state.hasGuardTriggers ? [] : ["append-only triggers"])].join(", "));
  }
  return recording(state);
}

/** True when the trail and every trigger are in place. A partial install (say, a table the Worker role does not own) is retried at most every 10 minutes. */
export async function ensureAuditTrail(db: DB): Promise<boolean> {
  if (!ensured || (retryAt && Date.now() > retryAt)) {
    retryAt = 0;
    ensured = checkAuditTrail(db)
      .catch((e) => {
        console.warn("[audit-trail] check failed:", reason(e));
        return false;
      })
      .then((ok) => {
        if (!ok) retryAt = Date.now() + RETRY_MS;
        return ok;
      });
  }
  return ensured;
}
