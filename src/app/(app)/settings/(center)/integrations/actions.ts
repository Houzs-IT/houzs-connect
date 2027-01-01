"use server";

import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { reviewer } from "@/lib/review-writes";
import { DEMO_NOTHING_SENT } from "@/lib/review-screens";
import { isAdminRole } from "@/lib/permissions";
import { myModules } from "@/lib/full-access";
import { probeReceiptAi, type ProbeResult } from "@/lib/receipt-vision";

/** Admins with the Settings module only: try the receipt AI's connection step by step and say what answered. The demo company gets one plain line. */
export async function testReceiptAi(): Promise<ProbeResult | string | null> {
  if (await reviewer()) return DEMO_NOTHING_SENT;
  const me = await getCurrentMember();
  if (!me || !isAdminRole(me.role) || !(await myModules()).includes("settings")) return null;
  return probeReceiptAi(me.companyId);
}
