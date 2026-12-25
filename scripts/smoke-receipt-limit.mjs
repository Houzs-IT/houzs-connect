// Reading receipts with AI has a daily limit per company; past it a picture
// still becomes a payment a person fills in. The webhook's own intake, real
// Postgres; Meta and the AI are not reached.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-receipt-limit.mjs

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, id } = h;
process.env.ANTHROPIC_API_KEY = h.env.ANTHROPIC_API_KEY = "zztest-not-a-key";
process.env.WHATSAPP_TOKEN = "zztest-not-a-token";
process.env.RECEIPT_AI = "on";

let reached = 0;
globalThis.fetch = async () => {
  reached++;
  throw new Error("no network in this test");
};

const { intakeReceipt } = h.app("src/lib/receipt-intake.ts");
const { ensureReceiptReads, RECEIPT_READS_DDL } = h.app("src/db/ensure-receipt-reads.ts");
const { RECEIPT_READS_PER_DAY, RECEIPT_LIMIT_NOTE } = h.app("src/lib/receipt-limit.ts");
const send = (contact) => intakeReceipt({ contactId: id(contact), conversationId: id("cv"), orderRef: null, mediaId: "1", caption: null });
const last = async (contact) => (await client`select ocr_raw_text as note, status, amount from connect.payment where contact_id = ${id(contact)} order by created_at desc limit 1`)[0];

try {
  const flat = (s) => s.replace(/\s+/g, " ");
  check(flat(readFileSync(resolve(h.root, "src/db/migrations/0047_receipt_read_count.sql"), "utf8")).includes(flat(RECEIPT_READS_DDL)), "the runtime table is the migration's, word for word");
  await h.company("a");
  await h.company("b");
  await client`insert into connect.contact (id, company_id, name, phone) values (${id("one")}, ${id("a")}, 'ZZTEST', '60000000001'), (${id("two")}, ${id("b")}, 'ZZTEST', '60000000002')`;
  await ensureReceiptReads(h.db);
  const count = async (co) => (await client`select n from connect.receipt_read_count where company_id = ${id(co)}`)[0]?.n ?? 0;

  await send("one");
  check((await count("a")) === 1 && reached > 0, "a picture under the limit is counted and read");
  await client`update connect.receipt_read_count set n = ${RECEIPT_READS_PER_DAY} where company_id = ${id("a")}`;
  reached = 0;
  await send("one");
  const p = await last("one");
  check(reached === 0, "past the limit nothing is fetched or sent to be read");
  check(p?.status === "PENDING" && p.amount === null && p.note === RECEIPT_LIMIT_NOTE, "and it is still a payment to check, with the reason on it");
  await send("two");
  check((await count("b")) === 1 && reached > 0, "another company has its own count");
} finally {
  await client`delete from connect.receipt_read_count where company_id like ${h.T + "%"}`.catch(() => {});
  await h.cleanup();
}
done("smoke-receipt-limit");
