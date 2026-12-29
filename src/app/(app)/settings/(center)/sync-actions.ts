"use server";

// Pull the ERP org into Connect on demand.
//
// The org chart (roles, departments, reporting) is mirrored ONLY by the full
// sync — login just upserts the one person signing in (see app/login/actions.ts,
// "Connect does not build an org chart here"). The token-guarded /api/admin/
// sync-org route runs the same steps for an operator with the admin token; this
// server action is the in-product equivalent for an owner/admin, using the
// Worker's own ERP service token so nobody has to handle a secret to refresh.

import { revalidatePath } from "next/cache";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { reviewer } from "@/lib/review-writes";
import { DEFAULT_ERP_BASE, runErpOrg } from "@/lib/sync/erp-org-run";
import { isAdminRole } from "@/lib/permissions";
import { myModules } from "@/lib/full-access";

export type SyncResult =
  | { kind: "done"; added: number; changed: number; switchedOff: number }
  /** The safety limit held it back: nothing was changed. */
  | { kind: "held"; wouldSwitchOff: number }
  | { kind: "notSetUp" }
  | { kind: "notAllowed" }
  | { kind: "demo" }
  | { kind: "failed" };

export async function syncFromErp(): Promise<SyncResult> {
  if (await reviewer()) return { kind: "demo" };
  const me = await getCurrentMember();
  if (!me || !isAdminRole(me.role) || !(await myModules()).includes("settings")) return { kind: "notAllowed" };

  const { env } = getCloudflareContext();
  const token = env.ERP_SERVICE_TOKEN;
  if (!token) return { kind: "notSetUp" };

  try {
    // The same safety limits and System Logs row as the nightly copy.
    const r = await runErpOrg(env.ERP_API_BASE || DEFAULT_ERP_BASE, token);
    if ("blocked" in r) return { kind: "held", wouldSwitchOff: r.wouldSwitchOff };
    revalidatePath("/settings");
    revalidatePath("/inbox");
    return { kind: "done", added: r.applied.membersInserted, changed: r.applied.membersUpdated, switchedOff: r.applied.membersDeactivated };
  } catch (e) {
    console.error("[sync] Sync from ERP failed", e);
    return { kind: "failed" };
  }
}
