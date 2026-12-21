// Real-Postgres smoke for the Shared Pooler egress count (@houzs-it/egress-tracking, wired
// in src/db/client.ts).
//
// Asserts through the app's own getDb() (Drizzle -> audit wrapper -> counter ->
// postgres.js) that every query writes one `pooler-bytes` line with its table,
// caller, rows and bytes, that results come back unchanged, that a write with an
// audit actor (its own short transaction) is still counted under the caller, and
// that a cron sweep's label (withEgressCaller) names its queries.
//
// Usage (throwaway local Postgres only):
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' \
//     node scripts/smoke-egress.mjs

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (see the usage line at the top).");
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);

  globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };

  const { setEgressLogger, withEgressCaller } = await import("@houzs-it/egress-tracking");
  const lines = [];
  setEgressLogger((l) => lines.push(l));

  const { getDb } = await import("../src/db/client.ts");
  const { setAuditActor } = await import("../src/db/audit-actor.ts");
  const { sql, eq } = await import("drizzle-orm");
  const { pgSchema, text, integer } = await import("drizzle-orm/pg-core");

  const db = getDb();
  await db.execute(sql`create schema if not exists egress_smoke`);
  await db.execute(sql`drop table if exists egress_smoke.item`);
  await db.execute(sql`create table egress_smoke.item (id integer primary key, name text not null)`);
  const item = pgSchema("egress_smoke").table("item", { id: integer("id").primaryKey(), name: text("name").notNull() });

  // 1. Outside any route or label: the caller is "-".
  lines.length = 0;
  await db.insert(item).values([{ id: 1, name: "sofa" }, { id: 2, name: "bed" }]);
  const rows = await db.select().from(item).orderBy(item.id);
  assert(JSON.stringify(rows) === JSON.stringify([{ id: 1, name: "sofa" }, { id: 2, name: "bed" }]), `rows unchanged: ${JSON.stringify(rows)}`);
  const sel = lines.find((l) => l.rows === 2);
  assert(sel, `a select line with 2 rows: ${JSON.stringify(lines)}`);
  assert(sel.msg === "pooler-bytes" && sel.table === "egress_smoke.item" && sel.caller === "-", `select line: ${JSON.stringify(sel)}`);
  assert(sel.bytes > 0, "bytes counted");
  assert(lines.every((l) => l.table === "egress_smoke.item"), `every line names the table: ${JSON.stringify(lines)}`);

  // 2. A cron sweep's label names every query under it, an audited write (its own transaction) included.
  lines.length = 0;
  setAuditActor(db, { kind: "system", via: "cron" });
  const updated = await withEgressCaller("cron:smoke", async () => {
    await db.update(item).set({ name: "sofa 3 seater" }).where(eq(item.id, 1));
    return db.select().from(item).where(eq(item.id, 1));
  });
  setAuditActor(db, null);
  assert(updated[0]?.name === "sofa 3 seater", "audited update applied");
  assert(lines.length >= 3, `set_config + update + select counted: ${JSON.stringify(lines)}`);
  assert(lines.every((l) => l.caller === "cron:smoke"), `all under cron:smoke: ${JSON.stringify(lines)}`);
  assert(lines.some((l) => l.table === "egress_smoke.item" && l.rows === 1), "the select is counted with its row");

  // 3. A failing query still rejects as before.
  let failed = false;
  try {
    await db.execute(sql`select * from egress_smoke.missing_table`);
  } catch {
    failed = true;
  }
  assert(failed, "a failing query still throws");

  await db.execute(sql`drop schema egress_smoke cascade`);
  console.log(`smoke-egress: ${n} assertions passed`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
