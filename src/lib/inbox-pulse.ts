// "Has anything the inbox shows changed?" in one cheap read.
//
// The inbox polls every 5 seconds (components/inbox/LiveRefresh.tsx). A poll
// used to re-render the whole page: the rail, the open thread, the menu counts
// and the shell, 34 to 50 queries, almost always to draw the same screen again.
// Now a poll asks for this value first and only re-renders when it differs.
//
// The value moves whenever any of these do, in ANY company. It is not scoped to
// the reader: a change elsewhere costs one unneeded refresh, which is what every
// poll cost before, while a scope that missed a change would leave a screen
// stale. Missing a change is the failure that matters here, so anything added to
// the inbox that none of the four signals below covers must be added to them.
//
//   audit_trail max(id)       every insert / update / delete on the audited
//                             tables (db/audit-trail-ddl.ts): conversation
//                             status and assignment, tags, watchers, notes,
//                             contacts, payments, and the events written by
//                             recordAuditEvent (AI drafts, ERP order events).
//   conversation aggregates   last_message_at (every message in or out bumps
//                             it) and unread_count, which the audit trail
//                             ignores as clocks and counters.
//   webhook_event (whatsapp)  delivery and read ticks, and failed sends: each
//                             arrives as a webhook and updates a message row.
//   automation_run updated_at flow progress shown on the thread and the rail's
//                             "bot handling" filter.
//
// LiveRefresh also re-renders at least once a minute whatever this says, so a
// change that slips past all four is late by a minute, not missing.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";

/** An opaque value that differs whenever the inbox may show something new. */
export async function inboxPulse(db: DB): Promise<string> {
  // bypassReadCache: Hyperdrive would otherwise serve this same answer for a
  // minute, and nothing would ever look changed.
  const rows = (await db.execute(sql`
    select concat_ws('|',
      (select max(id) from connect.audit_trail),
      (select concat_ws(':', max(last_message_at), sum(unread_count), count(*)) from connect.conversation),
      (select max(created_at) from connect.webhook_event where source = 'whatsapp'),
      (select max(updated_at) from connect.automation_run)
    ) as v
    where ${bypassReadCache()}
  `)) as unknown as { v: string | null }[];
  return rows[0]?.v ?? "";
}
