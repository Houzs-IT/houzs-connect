// Who confirms and records payments: the Payments module (Settings → Access,
// who is on the list) AND the Roles page's "Confirm payments". Not a
// "use server" module: it takes the member as an argument.

import { myModules } from "@/lib/full-access";
import { can } from "@/lib/permissions";

export async function mayConfirmPayments(me: { companyId: string; role: string } | null): Promise<boolean> {
  if (!me) return false;
  if (!(await myModules()).includes("payments")) return false;
  return can(me, "payments");
}
