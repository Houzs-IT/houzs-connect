"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { recordAuditEvent } from "@/lib/audit-trail";
import { company, member } from "@/db/schema";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { companyChoices, isSuperAdmin } from "@/lib/companies";
import { createConnectCompany } from "@/lib/whatsapp/number-assignment";
import { heldSessionEnd, SESSION_COOKIE, sessionCookieOptions, sessionLoginAs, signHandoff, signSession } from "@/lib/erp-auth";
import { brandForCompany, companyOrigin } from "@/lib/company-brand";
import { rowSystem, switchRefusal } from "@/lib/login-erp";
import { retireSession } from "@/lib/session-ends";
import { claimRow, houzsAccounts } from "@/lib/member-login";
import { moduleChoices } from "@/lib/full-access";
import { afterSwitch, resolveModules } from "@/lib/module-access";
import { nothingSent, reviewer } from "@/lib/review-writes";

/** Re-sign this browser's session as one member row, so switching and creating
 *  a company sign in the same way. It ends when the session it replaces would have. */
async function setSessionCookie(memberId: string, secret: string) {
  const jar = await cookies();
  const held = jar.get(SESSION_COOKIE)?.value;
  const ends = await heldSessionEnd(held, secret);
  if (ends === null) return;
  await retireSession(getDb(), held, secret);
  jar.set(SESSION_COOKIE, await signSession(memberId, secret, ends, sessionLoginAs(held)), sessionCookieOptions(ends));
}

/**
 * Work in another company: re-sign the session as this person's member row there.
 *
 * Every page and action in the app scopes by the session member's companyId, so
 * switching the member IS switching the company — nothing else has to know.
 * Eligibility comes from companyChoices(); a hand-posted id that is not on that
 * list does nothing.
 */
/** Sections a switch may land on: the page you were on, minus any record id
 *  (a conversation or campaign of one company does not exist in another). */
const SECTIONS = new Set([
  "inbox", "internal", "dashboard", "contacts", "automations", "campaigns",
  "templates", "forms", "payments", "logs", "settings",
]);

export async function switchCompany(formData: FormData): Promise<{ go: string } | void> {
  const targetId = String(formData.get("companyId") ?? "");
  const section = String(formData.get("next") ?? "");
  const next = SECTIONS.has(section) ? `/${section}` : "/";
  const me = await getCurrentMember();
  if (!me) redirect("/login");

  const db = getDb();
  const choices = await companyChoices(db, me);
  const choice = choices.find((c) => c.id === targetId);
  if (!choice || choice.current) redirect(next);
  // Belt and braces for companyChoices' own filter: never into another ERP's company.
  const here = choices.find((c) => c.current);
  if (!here || here.system !== choice.system) redirect(next);

  const secret = getCloudflareContext().env.SESSION_SECRET;
  if (!secret) redirect("/");

  // A Connect-only company has no ERP sync to create the row, so a Super Admin
  // gets one on first entry, carrying the role they already hold. For an
  // ERP company the row already exists (that is why it was a choice) and is left
  // exactly as the sync wrote it.
  const [row] = await db
    .insert(member)
    .values({
      companyId: choice.id,
      email: me.email,
      name: me.name,
      role: me.role,
      title: me.title,
    })
    .onConflictDoUpdate({
      target: [member.companyId, member.email],
      set: choice.connectOnly ? { active: true } : { email: me.email },
    })
    .returning({ id: member.id, active: member.active, role: member.role });

  if (!row?.active) redirect("/");
  // The session signed below comes from here.system's password (lib/member-login.ts).
  // "Log in as" is nobody's password: the person's own sessions there go on.
  if (!me.loginAs) await claimRow(db, row.id, here.system);
  await recordAuditEvent(db, { table: "auth", recordId: row.id, action: "switch_company", companyId: choice.id, detail: { from: me.companyId, to: choice.id, company: choice.name } });

  // Each company has its own address (CONNECT-0003): move there, carrying the
  // session over, and leave this address signed in where it was.
  // Land only on a page this person may open in that company; unreadable ticks mean "/".
  const land = await moduleChoices(choice.id, me.email, me.erpUserId).then(
    (ticks) => afterSwitch(SECTIONS.has(section) ? section : "", resolveModules(row.role, ticks)),
    () => "/"
  );
  const env = getCloudflareContext().env;
  // The phone app stays where it is (login/actions.ts says why).
  const origin = formData.get("app") === "1" ? null : companyOrigin(brandForCompany(choice.name).key, (await headers()).get("host"), env.COMPANY_DOMAINS_LIVE === "1");
  // Returned, not redirected: a server action's redirect to another address is
  // followed in the background and the page never moves (seen locally), so the
  // switcher sends the browser there itself (TopbarControls goToCompany).
  if (origin) {
    const held = (await cookies()).get(SESSION_COOKIE)?.value;
    const ends = await heldSessionEnd(held, secret);
    if (ends === null) redirect("/login");
    const t = await signHandoff(row.id, secret, ends, sessionLoginAs(held));
    return { go: `${origin}/api/session/handoff?t=${encodeURIComponent(t)}&next=${encodeURIComponent(land)}` };
  }

  await setSessionCookie(row.id, secret);
  redirect(land);
}

/**
 * Create a new Connect-only company and drop the owner straight into it.
 *
 * This is the "number later" path: a company can exist, take contacts and be
 * worked in before any WhatsApp number is assigned (Settings → Numbers attaches
 * one to the already-existing company afterwards). Creation is Super Admin only,
 * the same bar companyChoices() uses to let them into a Connect-only company —
 * re-checked here because this is a public endpoint, not guarded by the UI.
 *
 * Returns an error for the dialog to show (a clashing name, a bad length); on
 * success it signs the session into the new company and the client navigates.
 */
export async function createCompany(rawName: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (await reviewer()) return nothingSent;
  const me = await getCurrentMember();
  if (!me) return { ok: false, error: "Please sign in again." };
  if (!isSuperAdmin(me.role)) {
    return { ok: false, error: "Only a Super Admin can create a company." };
  }
  const secret = getCloudflareContext().env.SESSION_SECRET;
  if (!secret) return { ok: false, error: "The session is misconfigured — try again." };

  const db = getDb();
  // The new company must be one this session's ERP signs in to (lib/login-erp.ts).
  // Their Houzs ERP account, if they have one, opens the new company too.
  const here = await db.query.company.findFirst({ columns: { code: true, name: true }, where: eq(company.id, me.companyId) });
  const houzsAccount = (await houzsAccounts(db, [me.id])).has(me.id);
  const from = { houzsAccount, companyCode: here?.code ?? null, companyName: here?.name ?? null };
  const refused = switchRefusal(from, { houzsAccount, companyCode: null, companyName: rawName });
  if (refused) return { ok: false, error: refused };
  const made = await createConnectCompany(db, rawName);
  if ("error" in made) return { ok: false, error: made.error };

  // The creator's own member row in the new company, carrying their role, then
  // sign in there. onConflict covers the impossible-but-cheap re-entry.
  const [row] = await db
    .insert(member)
    .values({
      companyId: made.id,
      email: me.email,
      name: me.name,
      role: me.role,
      title: me.title,
    })
    .onConflictDoUpdate({ target: [member.companyId, member.email], set: { active: true } })
    .returning({ id: member.id });
  if (!row) return { ok: false, error: "Could not open the new company." };
  if (!me.loginAs) await claimRow(db, row.id, rowSystem(from));

  await setSessionCookie(row.id, secret);
  return { ok: true };
}
