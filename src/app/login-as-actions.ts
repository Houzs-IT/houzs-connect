"use server";

// "Log in as" on the Team page, and the way back (rules: lib/login-as.ts).

import { cookies, headers } from "next/headers";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type DB } from "@/db/client";
import { company, member } from "@/db/schema";
import { insertAuditEvent, memberActor, recordAuditEvent } from "@/lib/audit-trail";
import { ensureAuditTrail } from "@/db/ensure-audit-trail";
import { isSuperAdmin } from "@/lib/companies";
import { brandForCompany, companyOrigin } from "@/lib/company-brand";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { heldSessionEnd, SESSION_COOKIE, sessionCookieOptions, sessionLoginAs, signHandoff, signSession, type LoginAs } from "@/lib/erp-auth";
import { LOGIN_AS_TTL_MS, loginAsRow } from "@/lib/login-as";
import { ONLY_THEY } from "@/lib/own-only";
import { nothingSent, reviewer } from "@/lib/review-writes";
import { retireSession } from "@/lib/session-ends";

/** Where the browser goes next (a full page load, so nothing of the other person stays on screen). */
type Go = { ok: true; go: string } | { ok: false; error: string };

const SIGN_IN = "Please sign in again.";

/** Put a session on this row in place of the held one: here, or at its company's own address. */
async function stand(db: DB, row: { id: string; companyName: string }, held: string | undefined, secret: string, ends: number, loginAs: LoginAs | null, app: boolean, next: { here: string; there: string }): Promise<string> {
  const live = getCloudflareContext().env.COMPANY_DOMAINS_LIVE === "1";
  // The phone app stays where it is (login/actions.ts says why).
  const origin = app ? null : companyOrigin(brandForCompany(row.companyName).key, (await headers()).get("host"), live);
  if (origin) {
    const pass = await signHandoff(row.id, secret, ends, loginAs);
    // Both ways the session left here is over: it is not this browser's any more.
    await retireSession(db, held, secret);
    (await cookies()).delete(SESSION_COOKIE);
    return `${origin}/api/session/handoff?t=${encodeURIComponent(pass)}&next=${encodeURIComponent(next.there)}`;
  }
  await retireSession(db, held, secret);
  (await cookies()).set(SESSION_COOKIE, await signSession(row.id, secret, ends, loginAs), sessionCookieOptions(ends));
  return next.here;
}

/** Work in Connect as this person for up to an hour. Super Admin only. */
export async function logInAs(email: string, app = false): Promise<Go> {
  if (await reviewer()) return nothingSent;
  const me = await getCurrentMember();
  if (!me) return { ok: false, error: SIGN_IN };
  if (me.loginAs) return { ok: false, error: ONLY_THEY };
  if (!isSuperAdmin(me.role)) return { ok: false, error: "Only a Super Admin can do this." };
  const secret = getCloudflareContext().env.SESSION_SECRET;
  const held = (await cookies()).get(SESSION_COOKIE)?.value;
  const own = secret ? await heldSessionEnd(held, secret) : null;
  if (!secret || own === null) return { ok: false, error: SIGN_IN };

  const db = getDb();
  const found = await loginAsRow(db, me, String(email ?? ""));
  if ("error" in found) return { ok: false, error: found.error };
  const { row } = found;
  const ends = Math.min(Date.now() + LOGIN_AS_TTL_MS, own);
  // Recorded first, and not at all when it cannot be recorded.
  try {
    await ensureAuditTrail(db);
    await insertAuditEvent(db, { table: "auth", recordId: row.id, action: "log_in_as", companyId: row.companyId, detail: { name: row.name, email: row.email, until: new Date(ends).toISOString() } });
  } catch (e) {
    console.error("[log in as] not recorded, so refused", e);
    return { ok: false, error: "This could not be recorded just now, so it was not done. Try again." };
  }
  return { ok: true, go: await stand(db, row, held, secret, ends, { by: me.id, byEndsAtMs: own }, app, { here: "/", there: "/" }) };
}

/** Back to the Super Admin's own account, on the session they left. */
export async function backToMyAccount(app = false): Promise<Go> {
  const me = await getCurrentMember();
  const secret = getCloudflareContext().env.SESSION_SECRET;
  const held = (await cookies()).get(SESSION_COOKIE)?.value;
  const loginAs = sessionLoginAs(held);
  // getCurrentMember() checked the Super Admin behind it just now (loginAsState).
  if (!me?.loginAs || !secret || !loginAs || loginAs.by !== me.loginAs.memberId || !(loginAs.byEndsAtMs > Date.now())) return { ok: false, error: SIGN_IN };
  const db = getDb();
  const [own] = await db
    .select({ id: member.id, name: member.name, email: member.email, companyId: member.companyId, companyName: company.name })
    .from(member)
    .innerJoin(company, eq(company.id, member.companyId))
    .where(eq(member.id, loginAs.by));
  if (!own) return { ok: false, error: SIGN_IN };
  await recordAuditEvent(db, { table: "auth", recordId: me.id, action: "log_in_as_ended", companyId: me.companyId, actor: memberActor(own), detail: { name: me.name, email: me.email } });
  return { ok: true, go: await stand(db, own, held, secret, loginAs.byEndsAtMs, null, app, { here: "/settings/team", there: "/settings" }) };
}
