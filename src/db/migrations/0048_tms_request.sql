-- One row per WhatsApp the Houzs TMS asked for (src/lib/automation/tms-webhook.ts),
-- by the TMS's own request id, so the same one is never sent twice. Rows are kept.
-- Self-applied at runtime by src/db/ensure-tms-request.ts, because production does
-- not run db:migrate. Additive and safe to run twice.
--   state  sending   being sent now, or cut off half-way: may have gone, never sent again
--          sent      WhatsApp gave a message id
--          unknown   WhatsApp did not answer: may have gone, never sent again
--          not_sent  surely not sent: the next request with this id tries again
--          demo      recorded in DEMO only: the next request sends it once Connect is LIVE
--   sends  what the TMS was answered, one entry per message
--
-- Reversal: DROP TABLE "connect"."tms_request"; first take TMS_WEBHOOK_SECRET off the
-- Worker, or parcels the TMS still asks about are sent again.

CREATE TABLE IF NOT EXISTS "connect"."tms_request" (
  "request_id" text PRIMARY KEY NOT NULL,
  "state" text NOT NULL,
  "sends" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'houzs_connect') THEN
    EXECUTE 'ALTER TABLE "connect"."tms_request" OWNER TO houzs_connect';
  END IF;
END $$;
