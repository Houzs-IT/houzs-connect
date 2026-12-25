-- How many customer pictures and documents of one company went to receipt
-- reading on one day (Malaysia time), for the daily limit (src/lib/receipt-limit.ts).
-- Self-applied at runtime by src/db/ensure-receipt-reads.ts. Additive and safe to run twice.
--
-- Reversal: DROP TABLE "connect"."receipt_read_count";

CREATE TABLE IF NOT EXISTS "connect"."receipt_read_count" (
  "company_id" text NOT NULL,
  "day" date NOT NULL,
  "n" integer NOT NULL,
  CONSTRAINT "receipt_read_count_pkey" PRIMARY KEY ("company_id", "day")
);
