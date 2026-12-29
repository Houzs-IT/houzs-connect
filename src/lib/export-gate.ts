// The gate every CSV export route calls first (security audit 2026-12-15,
// CN-07): signed in, the page's module, and the Roles page's capability for
// the data (lib/export-rule.ts). Route handlers do not run their folder's
// layout.tsx, so requireModule there never protected them.

import { getCurrentMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { can } from "@/lib/permissions";
import { reviewMay } from "@/lib/review-screens";
import { isReviewEmail } from "@/lib/store-review";
import { ACCESS_UNREAD, AccessUnreadError } from "@/lib/saved-access";
import { EXPORTS, exportRefusal, type ExportKind } from "@/lib/export-rule";
import { NOT_ALLOWED, SIGNED_OUT } from "@/lib/plain-answers";

type Me = NonNullable<Awaited<ReturnType<typeof getCurrentMember>>>;

/** May the signed-in person download this export? For the pages' Export buttons. */
export async function mayExport(me: Me | null, kind: ExportKind): Promise<boolean> {
  if (!me) return false;
  // The store review account: its own list (lib/review-screens.ts); every export here is one company's rows.
  if (isReviewEmail(me.email)) return reviewMay(`export:${kind}`);
  const { module, cap } = EXPORTS[kind];
  const [mods, hasCap] = await Promise.all([myModules(), can(me, cap)]);
  return exportRefusal({ signedIn: true, hasModule: mods.includes(module), hasCap }) === null;
}

/** The member, or the Response to return (401 signed out, 403 without the module or capability, 503 when that could not be read). */
export async function exportGate(kind: ExportKind): Promise<{ me: Me } | { res: Response }> {
  try {
    const me = await getCurrentMember();
    if (!me) return { res: new Response(SIGNED_OUT, { status: 401 }) };
    if (!(await mayExport(me, kind))) return { res: new Response(NOT_ALLOWED, { status: 403 }) };
    return { me };
  } catch (e) {
    if (e instanceof AccessUnreadError) return { res: new Response(ACCESS_UNREAD, { status: 503 }) };
    throw e;
  }
}
