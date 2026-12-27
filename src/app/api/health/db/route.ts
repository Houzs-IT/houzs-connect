// Is the database connection alive? Asked the way the screens ask (getDb, Hyperdrive).
// now() because Hyperdrive never answers such a statement from its cache. Public on
// purpose: no sign-in (src/lib/db-ping.ts says what it may tell).

import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { dbPing } from "@/lib/db-ping";

export const dynamic = "force-dynamic";

export function GET() {
  return dbPing(() => getDb().execute(sql`select now()`));
}
