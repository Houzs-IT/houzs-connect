"use server";

// Settings → Access (CONNECT-0003): which modules each person opens in the
// company the viewer is working in. The role gives every tick its starting
// point (lib/module-access.ts); a Super Admin changes any of them here, and only
// the ticks that differ from the role are stored (connect.module_access), so
// "Use role" simply forgets a person's choices. Super Admins always have every
// module and are shown locked.

import { revalidatePath } from "next/cache";
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { ensureAccessTables } from "@/db/ensure-access";
import { member } from "@/db/schema";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { DONE, refused, type Said } from "@/lib/said";
import { myModules } from "@/lib/full-access";
import { aboutThem, erpIdOfEmail, isAboutPerson, keepForFormerHolder, ticksOf } from "@/lib/team-access";
import { isModule, resolveModules, roleModules, type Module } from "@/lib/module-access";
import { reviewer } from "@/lib/review-writes";

export interface AccessPerson {
  email: string;
  name: string;
  role: string;
  modules: Module[];
  /** Some tick here differs from the role. */
  custom: boolean;
}
export interface AccessView {
  /** May open this page (has the company's settings). */
  permitted: boolean;
  /** May change ticks: a Super Admin. */
  canEdit: boolean;
  people: AccessPerson[];
}

export async function fetchAccess(): Promise<AccessView> {
  const me = await getCurrentMember();
  if (!me || !(await myModules()).includes("settings")) return { permitted: false, canEdit: false, people: [] };
  const db = getDb();
  await ensureAccessTables(db);
  const [members, choices] = await Promise.all([
    db.query.member.findMany({
      columns: { email: true, name: true, role: true, erpUserId: true },
      where: and(eq(member.companyId, me.companyId), eq(member.active, true), bypassReadCache()),
    }),
    db.execute(sql`
      select email, erp_user_id, module, allowed from connect.module_access where company_id = ${me.companyId} and ${bypassReadCache()}
      order by set_at desc
    `) as unknown as Promise<{ email: string; erp_user_id: number | null; module: string; allowed: boolean }[]>,
  ]);
  const RANK = ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "AGENT", "SALES", "VIEWER", "DRIVER"];
  const rank = (r: string) => (RANK.indexOf(r) < 0 ? RANK.length : RANK.indexOf(r));
  const people = members
    .map((m) => {
      const mine = ticksOf(aboutThem(choices, m.email, m.erpUserId));
      const modules = resolveModules(m.role, mine);
      const base = roleModules(m.role);
      const custom = m.role !== "SUPER_ADMIN" && (modules.length !== base.length || modules.some((x) => !base.includes(x)));
      return { email: m.email, name: m.name, role: m.role, modules, custom };
    })
    .sort((a, b) => rank(a.role) - rank(b.role) || a.name.localeCompare(b.name));
  return { permitted: true, canEdit: me.role === "SUPER_ADMIN", people };
}

async function editor() {
  const me = await getCurrentMember();
  return me?.role === "SUPER_ADMIN" ? me : null;
}

/**
 * One tick: the row's CURRENT state is posted with it; this flips it.
 *
 * WARNING before you change that convention (bug of 24 Dec 2026). Taking the
 * state the caller WANTS is the sane design, and the next person to read this
 * will reach for it. But this function has a second caller: the AI Connector
 * (lib/mcp/write-registry.ts `toggle_module_access`), whose own `on` is the
 * wanted state — what the approval card shows the person — and which therefore
 * INVERTS it here. Change this to take the wanted state and that inversion
 * becomes the bug again, in the direction that GRANTS access: a card reading
 * "campaigns: off" would turn campaigns on. So change both together, and
 * delete the inversion in write-registry.ts in the same commit.
 * scripts/smoke-mcp-db.mjs drives both directions against real rows and will
 * fail if only one side moves.
 */
export async function toggleModule(formData: FormData): Promise<Said> {
  if (await reviewer()) return refused("demo");
  const me = await editor();
  if (!me) return refused("superOnly");
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const mod = String(formData.get("module") ?? "");
  const on = String(formData.get("on") ?? "") === "1";
  if (!email || !isModule(mod)) return refused("gone");
  const db = getDb();
  await ensureAccessTables(db);
  const target = await db.query.member.findFirst({
    columns: { role: true },
    where: and(eq(member.companyId, me.companyId), sql`lower(${member.email}) = ${email}`, eq(member.active, true)),
  });
  // Super Admins always keep everything.
  if (!target || target.role === "SUPER_ADMIN") return refused("gone");
  const want = !on;
  // The person's ERP id, whichever of their rows carries it: this one may be a manual grant.
  const erpId = await erpIdOfEmail(db, email);
  await keepForFormerHolder(db, "module_access", email, erpId, sql`r.company_id = ${me.companyId} and r.module = ${mod}`);
  if (roleModules(target.role).includes(mod) === want) {
    // Back to what the role gives: nothing to remember, under this address or an earlier one.
    await db.execute(sql`delete from connect.module_access r where r.company_id = ${me.companyId} and ${isAboutPerson("r", email, erpId)} and r.module = ${mod}`);
  } else {
    await db.execute(sql`
      insert into connect.module_access (company_id, email, module, allowed, set_by_member_id, erp_user_id)
      values (${me.companyId}, ${email}, ${mod}, ${want}, ${me.id}, ${erpId})
      on conflict (company_id, email, module) do update set allowed = excluded.allowed, erp_user_id = excluded.erp_user_id, set_by_member_id = excluded.set_by_member_id, set_at = now()
    `);
  }
  revalidatePath("/settings/access");
  return DONE;
}

/** "Use role": forget this person's ticks in this company. */
export async function resetAccess(formData: FormData): Promise<Said> {
  if (await reviewer()) return refused("demo");
  const me = await editor();
  if (!me) return refused("superOnly");
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  if (!email) return refused("gone");
  const db = getDb();
  await ensureAccessTables(db);
  const erpId = await erpIdOfEmail(db, email);
  await keepForFormerHolder(db, "module_access", email, erpId, sql`r.company_id = ${me.companyId}`);
  await db.execute(sql`delete from connect.module_access r where r.company_id = ${me.companyId} and ${isAboutPerson("r", email, erpId)}`);
  revalidatePath("/settings/access");
  return DONE;
}
