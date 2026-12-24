// Reading what a Super Admin saved on Settings → Roles, Access and Team.
//
// "Nothing saved" and "could not be read" are different answers. The first leaves
// the role's defaults standing; the second must open nothing, and must not tell
// the person they have no permission either. So a failed read throws.

import type { SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ensureAccessTables } from "@/db/ensure-access";
import { pgCode } from "@/lib/member-login";

export const ACCESS_UNREAD = "Your permissions could not be checked just now. Nothing was done. Try again in a moment.";

/** The saved access could not be read: refuse, and say why. */
export class AccessUnreadError extends Error {
  constructor(cause: unknown) {
    super(ACCESS_UNREAD, { cause });
    this.name = "AccessUnreadError";
  }
}

/** The saved rows. A table that is not there yet means none; any other failure is tried once more, then thrown. */
export async function readSavedAccess<T>(db: DB, q: SQL): Promise<T[]> {
  for (let last = false; ; last = true) {
    try {
      return (await db.execute(q)) as unknown as T[];
    } catch (e) {
      if (pgCode(e) === "42P01") return [];
      if (last) {
        console.error("[access] saved access could not be read: refused", pgCode(e));
        throw new AccessUnreadError(e);
      }
    }
  }
}

/** Creating the tables may fail (a deploy holding a lock) while they are there and readable: the read decides. */
export async function accessTablesReady(db: DB): Promise<void> {
  await ensureAccessTables(db).catch((e) => console.warn("[access] tables not ensured", pgCode(e)));
}
