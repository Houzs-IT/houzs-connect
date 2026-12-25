// The audit row for a download: who took which export and how many rows. The
// trigger trail only sees writes. Never blocks the download.

import { getDb } from "@/db/client";
import { recordAuditEvent } from "@/lib/audit-trail";

export async function recordExport(me: { companyId: string }, kind: string, rows: number, detail?: Record<string, unknown>): Promise<void> {
  await recordAuditEvent(getDb(), { table: "export", recordId: kind, action: "export", companyId: me.companyId, detail: { kind, rows, ...detail } });
}
