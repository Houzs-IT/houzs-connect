// The gate every CSV export route calls first (security audit 2026-12-15,
// CN-07): signed in, the page's module, and the Roles page's capability for
// the data (lib/export-rule.ts). Route handlers do not run their folder's
// layout.tsx, so requireModule there never protected them.

import { getDb } from "@/db/client";
import { recordAuditEvent } from "@/lib/audit-trail";
import { getCurrentMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { can } from "@/lib/permissions";
import { EXPORTS, exportRefusal, type ExportKind } from "@/lib/export-rule";

type Me = NonNullable<Awaited<ReturnType<typeof getCurrentMember>>>;

/** May the signed-in person download this export? For the pages' Export buttons. */
export async function mayExport(me: Me | null, kind: ExportKind): Promise<boolean> {
  if (!me) return false;
  const { module, cap } = EXPORTS[kind];
  const [mods, hasCap] = await Promise.all([myModules(), can(me, cap)]);
  return exportRefusal({ signedIn: true, hasModule: mods.includes(module), hasCap }) === null;
}

/** The member, or the Response to return (401 signed out, 403 without the module or capability). */
export async function exportGate(kind: ExportKind): Promise<{ me: Me } | { res: Response }> {
  const me = await getCurrentMember();
  if (!me) return { res: new Response("Unauthorized", { status: 401 }) };
  if (!(await mayExport(me, kind))) return { res: new Response("Forbidden", { status: 403 }) };
  return { me };
}

/**
 * The audit row for a download (security audit 2026-12-15, CN-27): who took
 * which export, of what and how many rows. The trigger trail only sees writes,
 * so a bulk export of customer data left no trace. Never blocks the download.
 */
export async function recordExport(me: { id: string; companyId: string }, kind: string, rows: number, detail?: Record<string, unknown>): Promise<void> {
  await recordAuditEvent(getDb(), {
    table: "export",
    recordId: kind,
    action: "export",
    companyId: me.companyId,
    detail: { kind, rows, ...detail },
  });
}
