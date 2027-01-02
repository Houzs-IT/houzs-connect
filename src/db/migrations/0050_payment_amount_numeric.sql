-- connect.payment.amount: double precision -> numeric(14,2), exact ringgit.
--
-- A float cannot hold every two-decimal figure exactly; numeric(14,2) can. The
-- readers were made safe for both types first (the amount comes back from
-- Postgres as a string once it is numeric): see lib/amount.ts and
-- scripts/smoke-payment-amount.mjs.
--
-- Production does not run db:migrate (see 0033): the column was changed there
-- by hand with the ALTER below. This file makes staging and a fresh database
-- match. It does nothing where the column is already numeric(14,2), so it is
-- safe to run again. The ALTER takes ACCESS EXCLUSIVE and rewrites the table.
--
-- REVERSAL: ALTER TABLE "connect"."payment" ALTER COLUMN "amount" TYPE double precision;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'connect' AND table_name = 'payment' AND column_name = 'amount'
      AND NOT (data_type = 'numeric' AND numeric_precision = 14 AND numeric_scale = 2)
  ) THEN
    ALTER TABLE "connect"."payment" ALTER COLUMN "amount" TYPE numeric(14,2) USING round("amount"::numeric, 2);
  END IF;
END
$$;
