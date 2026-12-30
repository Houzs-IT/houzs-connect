"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getDb } from "@/db/client";
import { recordAuditEvent } from "@/lib/audit-trail";
import { getCurrentMember } from "@/lib/current-member";
import { SESSION_COOKIE } from "@/lib/erp-auth";
import { signOutEverywhere } from "@/lib/member-login";

/** Sign myself out on every device and AI app, this browser too. */
export async function signOutAll(): Promise<void> {
  const me = await getCurrentMember();
  if (!me) redirect("/login");
  // Logged in as them (lib/login-as.ts): the page does not offer it either.
  if (me.loginAs) redirect("/settings/security");
  const db = getDb();
  await recordAuditEvent(db, { table: "auth", recordId: me.id, action: "sign_out", detail: { everywhere: true } });
  await signOutEverywhere(db, { email: me.email, erpUserId: me.erpUserId });
  (await cookies()).delete(SESSION_COOKIE);
  redirect("/login");
}
