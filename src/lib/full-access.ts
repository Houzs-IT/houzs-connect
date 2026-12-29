// Who opens which modules (CONNECT-0003), for the signed-in person in the
// company they are working in. The rules are lib/module-access.ts; the ticks a
// Super Admin set on Settings → Access live in connect.module_access; Roles,
// Team and Access themselves are for admins only (requireAdmin). The menus
// show only these modules (Sidebar, MobileTabBar, SettingsMenu) and
// requireModule() turns a typed-in address away on the server.

import { cache } from "react";
import { redirect } from "next/navigation";
import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { getCurrentMember } from "@/lib/current-member";
import { actingMember } from "@/lib/acting-member";
import { MODULES, resolveModules, type Module } from "@/lib/module-access";
import { isAdminRole } from "@/lib/permissions";
import { accessTablesReady, readSavedAccess } from "@/lib/saved-access";
import { reviewMay, type ReviewScreen } from "@/lib/review-screens";
import { isReviewEmail } from "@/lib/store-review";
import { isAboutPerson } from "@/lib/team-access";

/** This person's saved ticks in one company. Throws when they cannot be read (lib/saved-access.ts): a module taken away must not open again. */
export async function moduleChoices(companyId: string, email: string, erpUserId: number | null): Promise<{ module: string; allowed: boolean }[]> {
  const db = getDb();
  await accessTablesReady(db);
  // Fresh (db/fresh.ts): a tick changed a moment ago must count on the next page.
  return readSavedAccess(db, sql`
    select distinct on (r.module) r.module, r.allowed from connect.module_access r
    where r.company_id = ${companyId} and ${isAboutPerson("r", email, erpUserId)} and ${bypassReadCache()}
    order by r.module, (r.email = ${email.toLowerCase()}) desc, r.set_at desc
  `);
}

async function modulesOfCurrent(): Promise<Module[]> {
  const me = await getCurrentMember();
  if (!me) return [];
  // The store review account: these three whatever its role or ticks say (lib/store-review.ts).
  if (isReviewEmail(me.email)) return ["inbox", "internal", "contacts"];
  // A Super Admin has every module whatever was saved: nothing to read, so nothing can lock them out.
  return resolveModules(me.role, me.role === "SUPER_ADMIN" ? [] : await moduleChoices(me.companyId, me.email, me.erpUserId));
}

const sessionModules = cache(modulesOfCurrent);

/**
 * The modules the signed-in person may open here. Once per request; inside a
 * confirmed AI Connector action (lib/acting-member.ts) worked out fresh for
 * that person, never from the request's memo.
 */
export async function myModules(): Promise<Module[]> {
  return actingMember() ? modulesOfCurrent() : sessionModules();
}

/**
 * The modules a menu lists. The same as myModules() for everyone but the store
 * review account, which also sees the screens it may only look at
 * (lib/review-screens.ts). For menus and pages, never for an action's guard.
 */
export async function shownModules(): Promise<Module[]> {
  const me = await getCurrentMember();
  if (me && isReviewEmail(me.email)) return MODULES.filter((m) => m === "settings" || reviewMay(m));
  return myModules();
}

/** Settings → Roles, Team, Access and Reports: owners, admins and Super Admins only, and only with the company's settings. */
export async function requireAdmin(screen?: ReviewScreen) {
  const me = await requireModule("settings", screen);
  if (!isReviewEmail(me.email) && !isAdminRole(me.role)) redirect("/no-access?page=admin");
  return me;
}

/**
 * For the layout or page of a module: someone without it is told the page's name
 * and whom to ask. The store review account is let in only where `screen` (else
 * the module's own name) is on its list: a page that names none stays closed.
 */
export async function requireModule(module: Module, screen?: ReviewScreen) {
  const me = await getCurrentMember();
  if (!me) redirect("/login");
  if (isReviewEmail(me.email)) {
    if (!reviewMay(screen ?? module)) redirect(`/no-access?page=${module}`);
    return me;
  }
  const mine = await myModules();
  if (!mine.includes(module)) redirect(`/no-access?page=${module}`);
  return me;
}
