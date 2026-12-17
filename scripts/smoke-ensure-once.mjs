// Pure smoke (no DB) for src/db/ensure-once.ts and the org sync's use of it.
//
// Production 2026-12-17: an isolate that read the applied-step list before another
// isolate recorded a step re-ran that step's DDL minutes later (`contact` recorded
// 19:15:16 MYT, its ALTER TABLEs run 5 more times 19:34–19:39), and
// ensureErpOrgColumns ran its ALTER TABLEs on every org sync. Asserted here with a
// fake database: a step another isolate recorded is asked again of Postgres
// (past the Hyperdrive cache) before any DDL, a step nobody recorded runs once
// and is recorded, and the org sync's DDL runs once per build.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";
import { PgDialect } from "drizzle-orm/pg-core";

registerCjs();
registerEsm();

process.env.NEXT_PUBLIC_BUILD_ID = "smoke-build";

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default ? m.default : m;
};

const dialect = new PgDialect();
const recorded = new Set(["a"]);
let log = [];
const db = {
  async execute(q) {
    const text = dialect.sqlToQuery(q).sql.replace(/\s+/g, " ").trim();
    log.push(text);
    if (text.startsWith('select "step" from "connect"."schema_applied"')) {
      return [...recorded].map((step) => ({ step }));
    }
    if (text.startsWith('insert into "connect"."schema_applied"')) {
      recorded.add(dialect.sqlToQuery(q).params[1]);
    }
    return [];
  },
};
const fresh = () => log.filter((t) => t.startsWith('select "step"') && t.includes("now() is not null"));
const ddl = () => log.filter((t) => /^(ALTER|CREATE (UNIQUE )?INDEX)/.test(t));

const { applyOnce } = await load("../src/db/ensure-once.ts");
let runs = 0;
const run = async () => {
  runs++;
};

await applyOnce(db, "a", run);
assert(runs === 0, "a step in the first list does not run");
assert(fresh().length === 0, "and is not asked again");

recorded.add("b");
log = [];
await applyOnce(db, "b", run);
assert(runs === 0, "a step another isolate recorded after this isolate's first read does not run");
assert(fresh().length === 1, "it is asked again once, past the read cache");

log = [];
await applyOnce(db, "c", run);
assert(runs === 1, "a step nobody recorded runs");
assert(recorded.has("c"), "and is recorded for this build");
log = [];
await applyOnce(db, "c", run);
assert(runs === 1 && log.length === 0, "and then never runs or reads again in this isolate");

let failing = true;
await applyOnce(db, "d", async () => {
  if (failing) throw new Error("boom");
}).then(
  () => assert(false, "a failing step rejects"),
  (e) => assert(e.message === "boom", "a failing step rejects with its error")
);
assert(!recorded.has("d"), "and records nothing");
failing = false;
await applyOnce(db, "d", async () => {});
assert(recorded.has("d"), "so the next caller applies and records it");

const { ensureErpOrgColumns } = await load("../src/lib/sync/erp-org.ts");
log = [];
await ensureErpOrgColumns(db);
const first = ddl().length;
assert(first > 0 && ddl().some((t) => t.includes('DROP CONSTRAINT IF EXISTS "member_email_unique"')), "the org sync's DDL runs the first time in a build");
assert(recorded.has("erp-org"), "and is recorded as erp-org");
log = [];
await ensureErpOrgColumns(db);
assert(ddl().length === 0 && log.length === 0, "a second org sync in the build runs no DDL");

console.log(`smoke-ensure-once: ${n} assertions passed`);
