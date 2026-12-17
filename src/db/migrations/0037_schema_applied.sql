-- The record of which ensure* steps a deploy has applied (src/db/ensure-once.ts).
--
-- ensure-once.ts creates this table itself the first time a build records a
-- step, so it already exists on production (created there by the app on
-- 2026-12-17). This file only makes a fresh database or staging match, and puts
-- the table on record next to the others.
--
-- Production does not run db:migrate (see 0033); nothing is to be run there.
--
-- REVERSAL: dropping it only makes every ensure* step run once more per isolate.
--   DROP TABLE IF EXISTS "connect"."schema_applied";
CREATE TABLE IF NOT EXISTS "connect"."schema_applied" (
  "build" text NOT NULL,
  "step" text NOT NULL,
  "applied_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("build", "step")
);
