// The gate every CSV export route calls first (security audit 2026-12-15,
// CN-07): signed in, the page's module, and the Roles page's capability for
// the data (lib/export-rule.ts). Route handlers do not run their folder's
// layout.tsx, so requireModule there never protected them.

import { getCurrentMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { can } from "@/lib/permissions";
import { ACCESS_UNREAD, AccessUnreadError } from "@/lib/saved-access";
import { EXPORTS, exportRefusal, type ExportKind } from "@/lib/export-rule";

type Me = NonNullable<Awaited<ReturnType<typeof getCurrentMember>>>;

/** May the signed-in person download this export? For the pages' Export buttons. */
export async function mayExport(me: Me | null, kind: ExportKind): Promise<boolean> {
  if (!me) return false;
  const { module, cap } = EXPORTS[kind];
  const [mods, hasCap] = await Promise.all([myModules(), can(me, cap)]);
  return exportRefusal({ signedIn: true, hasModule: mods.includes(module), hasCap }) === null;
}

/** The member, or the Response to return (401 signed out, 403 without the module or capability, 503 when that could not be read). */
export async function exportGate(kind: ExportKind): Promise<{ me: Me } | { res: Response }> {
  const me = await getCurrentMember();
  if (!me) return { res: new Response("Unauthorized", { status: 401 }) };
  const may = await mayExport(me, kind).catch((e) => {
    if (e instanceof AccessUnreadError) return null;
    throw e;
  });
  if (may === null) return { res: new Response(ACCESS_UNREAD, { status: 503 }) };
  if (!may) return { res: new Response("Forbidden", { status: 403 }) };
  return { me };
}
