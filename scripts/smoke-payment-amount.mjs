// A payment's amount is exact ringgit: connect.payment.amount is numeric(14,2)
// (migration 0050). Postgres hands a numeric to the app as a string
// ("1234.50"), so this proves every reader still gives a number, and the same
// answer it gave while the column was `double precision`. It also runs the
// migration on both kinds of column: it changes a float one and leaves a
// numeric(14,2) one alone. Real Postgres, the app's own readers.
//
// Everything happens in one transaction that is rolled back: the column is
// changed inside it and is numeric(14,2) again when the script ends, so the
// smokes that run after this one see the table as the migrations left it.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-payment-amount.mjs

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, id } = h;

const { drizzle } = await import("drizzle-orm/postgres-js");
const { and, eq, asc, sql } = await import("drizzle-orm");
const schema = h.app("src/db/schema.ts");
const { payment, contact } = schema;
const { loadPaymentForPush } = h.app("src/lib/sync/erp-payments.ts");
const { buildPaymentBody } = h.app("src/lib/sync/erp-payments-core.ts");
const { money } = h.app("src/lib/mcp/catalog-actions.ts");

const ROLLBACK = Symbol("rollback");
const columnType = async (run) => {
  const c = (await run(sql`select data_type, numeric_precision as p, numeric_scale as s from information_schema.columns where table_schema = 'connect' and table_name = 'payment' and column_name = 'amount'`))[0];
  return c.data_type === "numeric" ? `numeric(${c.p},${c.s})` : c.data_type;
};
const MIGRATION = readFileSync(resolve(h.root, "src/db/migrations/0050_payment_amount_numeric.sql"), "utf8");
const plain = drizzle(client, { schema });

// What the driver hands over for a numeric is the premise of all of this.
check(payment.amount.mapFromDriverValue("1234.50") === 1234.5 && payment.amount.mapFromDriverValue(1234.5) === 1234.5, "the schema's column turns the string of a numeric into the same number");

try {
  await plain.transaction(async (db) => {
    const run = (q) => db.execute(q);
    await run(sql`insert into connect.company (id, name, slug, erp_company_id) values (${id("co")}, 'ZZTEST amount', ${id("co")}, 2)`);
    await run(sql`insert into connect.contact (id, company_id, name, phone) values (${id("ct")}, ${id("co")}, 'ZZTEST', '60000000009')`);
    await run(sql`insert into connect.payment (id, contact_id, amount, status, order_ref, method) values
      (${id("p1")}, ${id("ct")}, 1234.5, 'VERIFIED', 'ZZTEST-SO-1', 'Cash'),
      (${id("p2")}, ${id("ct")}, 600, 'VERIFIED', 'ZZTEST-SO-2', 'Cash'),
      (${id("p3")}, ${id("ct")}, 0.1, 'PENDING', null, null),
      (${id("p4")}, ${id("ct")}, null, 'PENDING', null, null)`);

    // Every way the app reads the amount, as plain data.
    const readAll = async () => {
      const mine = eq(payment.contactId, id("ct"));
      // A select of the column: the payments list, the dashboard, the CSV export, /api/v1/payments, the AI connector's reads.
      const list = await db.select({ id: payment.id, amount: payment.amount, currency: payment.currency }).from(payment).innerJoin(contact, eq(contact.id, payment.contactId)).where(mine).orderBy(asc(payment.id));
      // The relational reads: a chat's payments, one payment with its contact.
      const many = await db.query.payment.findMany({ where: mine, orderBy: asc(payment.id) });
      const one = await db.query.payment.findFirst({ where: eq(payment.id, id("p1")), with: { contact: true } });
      const nested = await db.query.contact.findFirst({ where: eq(contact.id, id("ct")), with: { payments: { orderBy: asc(payment.id) } } });
      // The month total on the Payments screen: the same expression.
      const [kpi] = await db.select({ month: sql`coalesce(sum(${payment.amount}) filter (where ${payment.status} = 'VERIFIED'), 0)`.mapWith(Number) }).from(payment).where(mine);
      // The raw SQL behind the push to the ERP, and the body it is built into.
      const push = [];
      for (const k of ["p1", "p2", "p3", "p4"]) push.push(await loadPaymentForPush(db, id(k)));
      const body = buildPaymentBody({
        paymentId: "pay_1", erpCompanyId: push[0].erp_company_id, orderRef: push[0].order_ref, amount: push[0].amount, currency: push[0].currency,
        storedMethod: push[0].method, reference: null, reading: null, slip: { base64: "AAAA", mime: "image/jpeg", bytes: 4 }, paidAtFallback: "2026-11-03",
      });
      return {
        list,
        types: list.map((r) => (r.amount === null ? "null" : typeof r.amount)),
        many: many.map((r) => r.amount),
        one: one.amount,
        nested: nested.payments.map((r) => r.amount),
        month: kpi.month,
        push: push.map((r) => r.amount),
        pushTypes: push.map((r) => (r.amount === null ? "null" : typeof r.amount)),
        body: body.ok ? body.body : body.reason,
        // What people see and what leaves as a file or JSON.
        shown: list.map((r) => (r.amount != null ? `RM ${r.amount.toFixed(2)}` : "")),
        card: list.map((r) => money(r.amount, r.currency)),
        csv: list.map((r) => String(r.amount ?? "")).join(","),
        json: JSON.stringify(list),
        plusOne: list.map((r) => (r.amount == null ? null : r.amount + 1)),
      };
    };

    const rawAmount = async () => (await run(sql`select amount from connect.payment where id = ${id("p1")}`))[0].amount;

    check((await columnType(run)) === "numeric(14,2)", `the migrations leave the column numeric(14,2) (${await columnType(run)})`);
    check((await rawAmount()) === "1234.50", `and the driver hands it over as the string "1234.50" (${JSON.stringify(await rawAmount())})`);
    const asNumeric = await readAll();
    check(asNumeric.types.join() === "number,number,number,null" && asNumeric.pushTypes.join() === "number,number,number,null", `as numeric every reader still gives a number (${asNumeric.types} / ${asNumeric.pushTypes})`);
    check(asNumeric.month === 1834.5 && asNumeric.body.amount === 1234.5 && asNumeric.shown[0] === "RM 1234.50" && asNumeric.plusOne[0] === 1235.5, `and the figures are the ones saved (${JSON.stringify({ month: asNumeric.month, body: asNumeric.body.amount, shown: asNumeric.shown[0] })})`);

    // The migration on a column that is already numeric(14,2), as production's is: nothing to do.
    await run(sql.raw(MIGRATION));
    check((await columnType(run)) === "numeric(14,2)" && (await rawAmount()) === "1234.50", "run again, the migration changes nothing");

    // Back to the float it was, to compare: the readers give the same answers.
    await run(sql`ALTER TABLE "connect"."payment" ALTER COLUMN "amount" TYPE double precision`);
    check((await columnType(run)) === "double precision" && (await rawAmount()) === 1234.5, "as double precision the driver hands over a number");
    const asFloat = await readAll();
    for (const k of Object.keys(asNumeric)) {
      check(JSON.stringify(asFloat[k]) === JSON.stringify(asNumeric[k]), `${k}: the same as double precision as it is as numeric (${JSON.stringify(asFloat[k])?.slice(0, 200)} vs ${JSON.stringify(asNumeric[k])?.slice(0, 200)})`);
    }

    // The migration on a float column, as staging's and an older database's is: it becomes exact.
    await run(sql.raw(MIGRATION));
    check((await columnType(run)) === "numeric(14,2)" && (await rawAmount()) === "1234.50", `the migration turns a double precision column into numeric(14,2), figures kept (${await columnType(run)})`);
    const again = await readAll();
    check(JSON.stringify(again) === JSON.stringify(asNumeric), "and every reader answers as before");

    // Writing a number into the numeric column, the way the app does.
    await db.update(payment).set({ amount: 75.5 }).where(eq(payment.id, id("p3")));
    await db.insert(payment).values({ id: id("p5"), contactId: id("ct"), amount: 99 });
    const written = await db.select({ id: payment.id, amount: payment.amount }).from(payment).where(eq(payment.contactId, id("ct"))).orderBy(asc(payment.id));
    check(written.find((r) => r.id === id("p3")).amount === 75.5 && written.find((r) => r.id === id("p5")).amount === 99, `a number saved into the numeric column reads back as that number (${JSON.stringify(written)})`);
    const found = await db.select({ id: payment.id }).from(payment).where(and(eq(payment.amount, 75.5), eq(payment.contactId, id("ct"))));
    check(found.length === 1 && found[0].id === id("p3"), "and is found by that number");

    throw ROLLBACK;
  });
} catch (e) {
  if (e !== ROLLBACK) throw e;
} finally {
  check((await columnType((q) => plain.execute(q))) === "numeric(14,2)", "nothing is left behind: the column is numeric(14,2)");
  check((await client`select 1 from connect.payment where contact_id = ${id("ct")}`).length === 0, "and the test's rows are gone");
  await h.cleanup();
}
done("smoke-payment-amount");
