"use server";

// The Team module — one CENTRAL place to see everyone and assign which
// companies each person may read, across all companies at once (like the Phone
// Numbers module, not scoped to the company you happen to be standing in).
//
// Access to a company is an active member row (company x person); the ERP org
// sync creates them per ERP grant. Here a Super Admin adds EXTRA companies a
// person can read — the only way into a Connect-only company like Hookka. Extra
// grants are manual (erp_user_id null), which the org sync never deactivates, so
// they survive every sign-in; ERP-granted access is the base and is shown locked
// (the ERP decides it). One person = one row even though they hold a member row
// per company.
//
// Two decisions are Connect's own and outlive every ERP sync and sign-in
// (lib/team-access.ts): the role picked here wins over the ERP's, and a person
// who does not need Connect can be removed (and restored).

import { mcpDb, removeAccess as removeMcpAccess } from "@/lib/mcp/store";
import { aboutThem, erpIdOfEmail, isAboutPerson, KEPT, keepForFormerHolder, LEFT, saveRoleOverride } from "@/lib/team-access";
import { revalidatePath } from "next/cache";
import { and, eq, isNull, sql } from "drizzle-orm";
import { ensureAccessTables } from "@/db/ensure-access";
import { getDb } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { company, department, member } from "@/db/schema";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { readerCompanyIds } from "@/lib/companies";
import { isReviewCompany, isReviewEmail, shownPerson } from "@/lib/store-review";
import { demoNotice, nothingSent, reviewer } from "@/lib/review-writes";
import { knownErpRole, roleFromErp } from "@/lib/erp-auth";
import { photoSrcs } from "@/lib/member-photo";
import { isAdminRole } from "@/lib/permissions";
import { myModules } from "@/lib/full-access";
import { removeAccessRefusal, restoreAccessRefusal } from "@/lib/team-scope";
import { companyErp, type LoginSystem } from "@/lib/login-erp";
import { DONE, refused, type Said } from "@/lib/said";
import { memberLogins, setLoginSystem, signOutEverywhere } from "@/lib/member-login";

const GRANTABLE = ["ADMIN", "MANAGER", "AGENT", "SALES", "VIEWER", "DRIVER"] as const;
type Grantable = (typeof GRANTABLE)[number];
function cleanRole(v: string): Grantable {
  return (GRANTABLE as readonly string[]).includes(v) ? (v as Grantable) : "AGENT";
}

async function manager() {
  const me = await getCurrentMember();
  if (!me || !isAdminRole(me.role) || !(await myModules()).includes("settings")) return null;
  return me;
}

export interface TeamCompany {
  id: string;
  name: string;
  /** The ERP whose password opens this company's rows by default (lib/login-erp.ts companyErp). */
  erp: LoginSystem;
}
export interface PersonAccess {
  companyId: string;
  memberId: string;
  role: string;
  /** From the ERP grant (locked here) vs a manual grant (removable here). */
  fromErp: boolean;
  /** Their ERP switched them off: this row lets nobody in. */
  switchedOff: boolean;
  /** "houzs" when a Super Admin allowed this Hookka / Conts row to open with a Houzs ERP account. */
  loginSystem: LoginSystem | null;
}
export interface Person {
  key: string;
  name: string;
  email: string;
  /** The role shown in the row's dropdown — applied to manual grants. */
  role: string;
  department: string | null;
  /** The ERP division: a sub-group within the department. */
  division: string | null;
  reportsTo: string | null;
  /** The email of the person they report to, to pre-fill the editor. */
  reportsToEmail: string | null;
  /** companyId -> access, only for companies the person can currently read. */
  access: Record<string, PersonAccess>;
  /** Profile photo URL (lib/member-photo.ts), or null. */
  photo: string | null;
  /** The role the ERP maps this person to (null when they are not in the ERP). */
  erpRole: string | null;
  /** Connect has no role for theirs in the ERP, and none was picked here: read only. */
  erpRoleUnknown: boolean;
  /** The role was set here and wins over the ERP's. */
  roleSetHere: boolean;
}
/** Someone whose Connect access was removed. */
export interface RemovedPerson {
  /** The address to show; `email` is what Restore posts. */
  address: string;
  email: string;
  name: string;
  removedBy: string | null;
  removedAt: string;
  /** The viewer may restore them (lib/team-scope.ts): the button is shown only then. */
  canRestore: boolean;
}
export interface TeamView {
  permitted: boolean;
  companies: TeamCompany[];
  people: Person[];
  removed: RemovedPerson[];
}

export async function fetchTeam(): Promise<TeamView> {
  const me = await manager();
  if (!me) return { permitted: false, companies: [], people: [], removed: [] };
  const db = getDb();
  await ensureAccessTables(db);

  const [companies, members, departments, overrides, removedRows, divisions] = await Promise.all([
    db.query.company.findMany({
      columns: { id: true, name: true, code: true },
      // Fresh (db/fresh.ts): a grant made a moment ago must show at once — without
      // this Hyperdrive serves a stale snapshot for up to ~2 min, so a ticked box
      // reverts and looks like nothing happened.
      where: and(eq(company.active, true), bypassReadCache()),
      orderBy: (c, { asc }) => asc(c.createdAt),
    }),
    db.query.member.findMany({
      columns: {
        id: true,
        companyId: true,
        email: true,
        name: true,
        role: true,
        erpUserId: true,
        active: true,
        managerId: true,
        departmentId: true,
        title: true,
        status: true,
      },
      where: bypassReadCache(),
    }),
    db.query.department.findMany({
      columns: { id: true, name: true },
      where: bypassReadCache(),
    }),
    db.execute(sql`select email, erp_user_id from connect.role_override where ${bypassReadCache()}`) as unknown as Promise<{ email: string; erp_user_id: number | null }[]>,
    db.execute(sql`
      select r.email, r.erp_user_id, r.name, r.removed_at, b.name as removed_by, b.role::text as removed_by_role
      from connect.access_removed r
      left join connect.member b on b.id = r.removed_by_member_id
      where ${bypassReadCache()}
      order by r.removed_at desc
    `) as unknown as Promise<{ email: string; erp_user_id: number | null; name: string | null; removed_at: string; removed_by: string | null; removed_by_role: string | null }[]>,
    // Raw: division is not in db/schema.ts (migration 0022).
    db.execute(sql`select id, division from connect.member where division is not null and ${bypassReadCache()}`) as unknown as Promise<
      { id: string; division: string }[]
    >,
  ]);
  // An admin sees the people and columns of the companies they work for; a Super Admin, all.
  const mine = me.role === "SUPER_ADMIN" ? null : await readerCompanyIds(db, me);
  const inView = mine ? members.filter((m) => mine.has(m.companyId)) : members;
  const divisionOf = new Map(divisions.map((d) => [d.id, d.division]));
  const marks = await memberLogins(db, members.filter((m) => m.active).map((m) => m.id));

  const deptName = new Map(departments.map((d) => [d.id, d.name]));
  const memberName = new Map(members.map((m) => [m.id, m.name]));
  const memberEmail = new Map(members.filter((m) => !m.email.startsWith(LEFT)).map((m) => [m.id, m.email]));

  // One row per person, keyed by ERP user id when synced, else by email — the
  // same identity the sign-in upsert and sync reconcile on.
  const byKey = new Map<string, Person>();
  const activeEmails = new Set(members.filter((m) => m.active).map((m) => m.email.toLowerCase()));
  for (const m of inView) {
    // Someone whose last company was unticked here stays listed with no ticks,
    // so a Super Admin can tick them back. ERP rows the sync switched off, and
    // people removed from Connect (listed further down), stay out.
    const email = m.email.toLowerCase();
    if (email.startsWith(LEFT)) continue;
    if (!m.active && (activeEmails.has(email) || aboutThem(removedRows, email, m.erpUserId).length > 0 || m.erpUserId != null)) continue;
    // Key by email — the identity that is stable across a person's ERP-synced
    // rows and any manual grants. Keying ERP rows separately (by erp_user_id)
    // split one person into two rows, so a grant made on the manual row never
    // showed on the ERP row the operator actually clicked.
    const key = m.email.toLowerCase();
    let p = byKey.get(key);
    if (!p) {
      p = {
        key,
        name: m.name,
        email: m.email,
        role: m.role,
        department: m.departmentId ? deptName.get(m.departmentId) ?? null : null,
        division: divisionOf.get(m.id) ?? null,
        reportsTo: m.managerId ? memberName.get(m.managerId) ?? null : null,
        reportsToEmail: m.managerId ? memberEmail.get(m.managerId) ?? null : null,
        access: {},
        photo: null,
        erpRole: null,
        erpRoleUnknown: false,
        roleSetHere: false,
      };
      byKey.set(key, p);
    }
    p.roleSetHere ||= aboutThem(overrides, m.email, m.erpUserId).length > 0;
    if (m.erpUserId != null && !p.erpRole) {
      p.erpRole = roleFromErp(m.title);
      p.erpRoleUnknown = !knownErpRole(m.title);
    }
    // Prefer a real name and the richest org detail from whichever row has it.
    if ((!p.name || p.name === p.email) && m.name) p.name = m.name;
    // The role dropdown edits manual grants, so a manual row's role wins for display.
    if (m.erpUserId == null) p.role = m.role;
    if (!p.department && m.departmentId) p.department = deptName.get(m.departmentId) ?? null;
    if (!p.division && divisionOf.has(m.id)) p.division = divisionOf.get(m.id) ?? null;
    if (!p.reportsTo && m.managerId) {
      p.reportsTo = memberName.get(m.managerId) ?? null;
      p.reportsToEmail = memberEmail.get(m.managerId) ?? null;
    }
    if (m.active) {
      p.access[m.companyId] = {
        companyId: m.companyId,
        memberId: m.id,
        role: m.role,
        fromErp: m.erpUserId != null,
        switchedOff: m.status === "disabled",
        loginSystem: marks.get(m.id)?.loginSystem ?? null,
      };
    }
  }

  // Most access first (Super Admin, Owner, Admin, …), then by name.
  const RANK = ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "AGENT", "SALES", "DRIVER"];
  const rank = (r: string) => (RANK.indexOf(r) < 0 ? RANK.length : RANK.indexOf(r));
  for (const p of byKey.values()) p.erpRoleUnknown &&= !p.roleSetHere && p.role === "VIEWER";
  const people = [...byKey.values()].sort((a, b) => rank(a.role) - rank(b.role) || a.name.localeCompare(b.name));

  // A photo belongs to the person, so any one of their member rows finds it.
  // Fresh, like every read here: an admin who just set one must see it.
  const anyRow = (p: Person) => Object.values(p.access)[0]?.memberId;
  const photos = await photoSrcs(people.map(anyRow), { fresh: true });
  for (const p of people) p.photo = photos.get(anyRow(p) ?? "") ?? null;

  const removed = removedRows.filter((r) => !mine || inView.some((m) => aboutThem([r], m.email, m.erpUserId).length > 0)).map((r) => ({
    email: r.email,
    // Kept under their ERP id (lib/team-access.ts): show the address they have now.
    address: r.email.startsWith(KEPT) ? members.find((m) => m.erpUserId === r.erp_user_id && !m.email.startsWith(LEFT))?.email ?? r.name ?? "" : r.email,
    name: r.name || r.email,
    removedBy: r.removed_by,
    removedAt: new Date(r.removed_at).toISOString(),
    // Restore undoes every removal of the person, so it must be allowed for each.
    canRestore: removedRows
      .filter((x) => x === r || (r.erp_user_id != null && x.erp_user_id === r.erp_user_id))
      .every((x) => !restoreAccessRefusal(me, members.filter((m) => aboutThem([r], m.email, m.erpUserId).length > 0), x.removed_by_role ?? null)),
  }));
  return {
    permitted: true,
    companies: companies.filter((c) => !mine || mine.has(c.id)).map((c) => ({ id: c.id, name: c.name, erp: companyErp({ code: c.code, name: c.name }) })),
    people,
    removed,
  };
}

/**
 * Allow (or stop) one person's Hookka / Conts row opening with their Houzs ERP
 * account (owner decision 2026-12-16). Super Admin only (lib/login-erp.ts
 * markerRefusal); audited, and it ends that row's sessions
 * (lib/member-login.ts setLoginSystem). Deliberately not in the AI Connector's
 * write catalogue.
 */
export async function setHouzsLogin(formData: FormData): Promise<void> {
  if (await reviewer()) return demoNotice();
  const me = await getCurrentMember();
  if (!me || me.role !== "SUPER_ADMIN") return;
  const memberId = String(formData.get("memberId") ?? "");
  const on = String(formData.get("on") ?? "") === "1";
  if (!memberId) return;
  // The row's CURRENT state comes with the form: allowed -> clear, else allow.
  await setLoginSystem(getDb(), me, memberId, on ? null : "houzs");
  revalidatePath("/settings/team");
}

// Both mutations take a FormData and run from a plain <form action={...}>. That
// is the app's standard, progressively-enhanced path — it posts and works even
// before (or without) client hydration, unlike an onChange + useTransition call,
// which left the matrix inert on the deployed page.

export async function toggleAccess(formData: FormData): Promise<Said> {
  if (await reviewer()) return refused("demo");
  const me = await manager();
  // Which companies a person may open is a Super Admin's call (CONNECT-0003).
  if (me?.role !== "SUPER_ADMIN") return refused("superOnly");
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const name = String(formData.get("name") ?? "").trim();
  const asked = cleanRole(String(formData.get("role") ?? "AGENT"));
  const companyId = String(formData.get("companyId") ?? "");
  // The row's CURRENT state, submitted with the form: granted -> remove, else add.
  const on = String(formData.get("on") ?? "") === "1";
  if (!email || !companyId) return refused("gone");
  const db = getDb();

  if (on) {
    // Never let a Super Admin remove their own access to the company they are in.
    if (email === me.email.toLowerCase() && companyId === me.companyId) return refused("ownCompany");
    // Only a manual grant (erp_user_id null) can be removed; the ERP owns its own.
    const off = await db
      .update(member)
      .set({ active: false })
      .where(and(eq(member.companyId, companyId), eq(member.email, email), isNull(member.erpUserId)))
      .returning({ id: member.id });
    if (!off.length) return refused("erpGrant");
  } else {
    // The store review demo company takes nobody but the review account (lib/store-review.ts).
    if (!isReviewEmail(email) && (await isReviewCompany(db, companyId))) return refused("demoCompany");
    // Owner and Super Admin are kept: the picker's list does not hold them.
    const held = await db.query.member.findMany({ columns: { role: true }, where: and(eq(member.email, email), eq(member.active, true), bypassReadCache()) });
    const role = held.some((r) => r.role === "SUPER_ADMIN") ? "SUPER_ADMIN" : held.some((r) => r.role === "OWNER") ? "OWNER" : asked;
    await db
      .insert(member)
      .values({ companyId, email, name: name || email, role })
      .onConflictDoUpdate({
        target: [member.companyId, member.email],
        set: { active: true, role },
      });
  }
  revalidatePath("/settings/team");
  revalidatePath("/inbox");
  return DONE;
}

export async function setRoleForm(formData: FormData): Promise<Said> {
  if (await reviewer()) return refused("demo");
  const me = await manager();
  if (!me) return refused("superOnly");
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const raw = String(formData.get("role") ?? "AGENT");
  if (!email) return refused("gone");
  // Picking what they already have changes nothing, and nothing but the listed
  // choices is saved (OWNER comes from the ERP only).
  if (raw === String(formData.get("was") ?? "")) return DONE;
  if (raw !== "ERP" && raw !== "SUPER_ADMIN" && !(GRANTABLE as readonly string[]).includes(raw)) return DONE;
  // Roles are a Super Admin's call. The first Super Admin is set in the database by IT.
  if (me.role !== "SUPER_ADMIN") return refused("superOnly");
  const db = getDb();
  // SUPER_ADMIN is added to the Role enum by migration 0013 (or here, at runtime);
  // role_override by 0021.
  await ensureAccessTables(db);

  // "Use the ERP role": forget the Connect choice; ERP rows take the ERP's role
  // back now (manual-only rows keep theirs — there is no ERP role for them).
  if (raw === "ERP") {
    const rs = await db.query.member.findMany({ where: eq(member.email, email) });
    if (rs.some((r) => r.role === "SUPER_ADMIN")) return refused("superOnly");
    await forgetOverride(email, await erpIdIn(email, rs));
    for (const r of rs) {
      if (r.erpUserId != null) await db.update(member).set({ role: roleFromErp(r.title) }).where(eq(member.id, r.id));
    }
    revalidatePath("/settings/team");
    revalidatePath("/inbox");
    return DONE;
  }

  const rows = await db.query.member.findMany({ where: eq(member.email, email) });
  const wasSuper = rows.some((r) => r.role === "SUPER_ADMIN");
  const supers = await db.query.member.findMany({ columns: { email: true }, where: sql`${member.role}::text = 'SUPER_ADMIN'` });
  const superEmails = new Set(supers.map((x) => x.email.toLowerCase()));

  // Their rows, with the leftover ones, which come back with the company.
  const erpId = await erpIdIn(email, rows);
  const theirs = sql`${member.email} = ${email} or (${member.erpUserId} = ${erpId}::int and ${member.email} like ${`${LEFT}%`})`;

  if (raw === "SUPER_ADMIN" || wasSuper) {
    // Never leave the system without one. A leftover row is nobody who can sign in.
    if (wasSuper && raw !== "SUPER_ADMIN" && [...superEmails].filter((e) => !e.startsWith(LEFT)).length <= 1) return refused("lastSuper");
    // SUPER_ADMIN is held on every one of the person's rows, ERP-synced ones
    // included — sign-in and the ERP sync keep it (login/actions.ts, erp-org.ts).
    await db
      .update(member)
      .set({ role: raw === "SUPER_ADMIN" ? "SUPER_ADMIN" : cleanRole(raw) })
      .where(theirs);
    // A Super Admin stepped down keeps the role picked here, not the ERP's.
    if (raw === "SUPER_ADMIN") await forgetOverride(email, erpId);
    else await saveRoleOverride(db, email, cleanRole(raw), me.id, erpId);
  } else {
    // Every row, the ERP-synced ones too: the choice is remembered in
    // role_override, so the next ERP sync or sign-in keeps it.
    await db.update(member).set({ role: cleanRole(raw) }).where(theirs);
    await saveRoleOverride(db, email, cleanRole(raw), me.id, erpId);
  }
  revalidatePath("/settings/team");
  revalidatePath("/inbox");
  return DONE;
}

/** The ERP user id behind an address, from the rows already read when one of them is active. */
async function erpIdIn(email: string, rows: { erpUserId: number | null; active: boolean }[]): Promise<number | null> {
  const ids = new Set(rows.flatMap((r) => (r.active && r.erpUserId != null ? [r.erpUserId] : [])));
  return ids.size === 1 ? [...ids][0] : erpIdOfEmail(getDb(), email);
}

/** Under this address or an earlier one. */
async function forgetOverride(email: string, erpUserId: number | null) {
  const db = getDb();
  await keepForFormerHolder(db, "role_override", email, erpUserId);
  await db.execute(sql`delete from connect.role_override r where ${isAboutPerson("r", email, erpUserId)}`);
}

/**
 * Take someone out of Houzs Connect: every member row goes inactive, they
 * cannot sign in, an open session stops, and the ERP sync keeps them out.
 * Nothing is deleted — chats assigned to them stay assigned (reassign in
 * Service) and Restore puts back the rows that were active.
 */
export async function removeAccess(email: string): Promise<{ ok: boolean; error?: string }> {
  if (await reviewer()) return nothingSent;
  const me = await manager();
  if (!me) return { ok: false, error: "Only an admin can do this." };
  const target = email.trim().toLowerCase();
  if (!target) return { ok: false, error: "Not found." };
  if (target === me.email.toLowerCase()) return { ok: false, error: "You cannot remove your own access." };
  const db = getDb();
  await ensureAccessTables(db);
  // Every row of the person, whatever the case the sync stored the email in (review of #277).
  const rs = await db.query.member.findMany({ where: and(sql`lower(${member.email}) = ${target}`, bypassReadCache()) });
  const live = rs.filter((r) => r.active);
  if (!live.length) return { ok: false, error: "Not found." };
  // Removal is global (every company, at sign-in): an owner / admin only for
  // someone wholly in their own company, never a Super Admin (lib/team-scope.ts, CN-03).
  // Saved with the ERP id, so it holds even if the ERP changes the email this very moment.
  const erpId = await erpIdIn(target, rs);
  // Their rows under another address go too, so they count for who may do this.
  const elsewhere = erpId == null ? [] : await db.query.member.findMany({ where: and(eq(member.erpUserId, erpId), sql`lower(${member.email}) <> ${target}`, bypassReadCache()) });
  const refused = removeAccessRefusal(me, [...rs, ...elsewhere]);
  if (refused) return { ok: false, error: refused };
  await keepForFormerHolder(db, "access_removed", target, erpId);
  await db.execute(sql`
    insert into connect.access_removed (email, name, member_ids, removed_by_member_id, erp_user_id)
    values (${target}, ${live[0].name}, ${JSON.stringify(live.map((r) => r.id))}::jsonb, ${me.id}, ${erpId})
    on conflict (email) do update set name = excluded.name, erp_user_id = excluded.erp_user_id, member_ids = excluded.member_ids,
      removed_by_member_id = excluded.removed_by_member_id, removed_at = now()
  `);
  await db.update(member).set({ active: false }).where(sql`lower(${member.email}) = ${target} or ${member.erpUserId} = ${erpId}::int`);
  // Their open sessions and AI apps end for good: a later Restore does not bring them back.
  await signOutEverywhere(db, { email: target, erpUserId: erpId });
  // So does the approval to connect one: given again on Settings → AI Connector when it is wanted.
  await mcpDb(db);
  for (const address of new Set([target, ...elsewhere.map((r) => r.email.toLowerCase())])) await removeMcpAccess(db, address);
  revalidatePath("/settings/team");
  revalidatePath("/inbox");
  return { ok: true };
}

/** "Sign out everywhere" for one person (a lost phone, a shared computer). Super Admin only; their access stays. */
export async function signOutPerson(email: string): Promise<{ ok: boolean; error?: string }> {
  if (await reviewer()) return nothingSent;
  const me = await getCurrentMember();
  if (!me || me.role !== "SUPER_ADMIN") return { ok: false, error: "Only a Super Admin can do this." };
  const target = email.trim().toLowerCase();
  if (!target) return { ok: false, error: "Not found." };
  const db = getDb();
  const n = await signOutEverywhere(db, { email: target, erpUserId: await erpIdOfEmail(db, target) });
  return n ? { ok: true } : { ok: false, error: "Not found." };
}

/**
 * Give Connect access back: the rows that were active (all of them when none
 * were recorded), and the ERP's (the next sync settles those).
 */
export async function restoreAccess(formData: FormData): Promise<void> {
  if (await reviewer()) return demoNotice();
  const me = await manager();
  if (!me) return;
  const target = String(formData.get("email") ?? "").trim().toLowerCase();
  if (!target) return;
  const db = getDb();
  await ensureAccessTables(db);
  // Under the address it was saved with; the person's rows may carry a newer one.
  const [saved] = (await db.execute(sql`select erp_user_id as id from connect.access_removed where email = ${target} and ${bypassReadCache()}`)) as unknown as { id: number | null }[];
  if (!saved) return;
  const theirs = sql`(lower(${member.email}) = ${target} or ${member.erpUserId} = ${saved.id}::int)`;
  // Same scope as removeAccess, and a Super Admin's removal stays a Super Admin's to undo (lib/team-scope.ts, CN-03).
  if (me.role !== "SUPER_ADMIN") {
    const rows = await db.query.member.findMany({ columns: { companyId: true, role: true }, where: and(theirs, bypassReadCache()) });
    const by = (await db.execute(sql`
      select m.role::text as role from connect.access_removed r
      left join connect.member m on m.id = r.removed_by_member_id
      where ${isAboutPerson("r", target, saved.id)}
    `)) as unknown as { role: string | null }[];
    if (!by[0] || by.some((x) => restoreAccessRefusal(me, rows, x.role ?? null))) return;
  }
  const r = (await db.execute(sql`
    delete from connect.access_removed r where ${isAboutPerson("r", target, saved.id)} returning member_ids
  `)) as unknown as { member_ids: string[] }[];
  if (!r[0]) return;
  const ids = r.flatMap((x) => (Array.isArray(x.member_ids) ? x.member_ids : []));
  await db.execute(sql`
    update connect.member set active = true
    where (lower(email) = ${target} or (erp_user_id = ${saved.id}::int and email not like ${`${LEFT}%`})) and (${ids.length === 0} or erp_user_id is not null or id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))) and ${shownPerson("connect.member", sql`connect.member.company_id`)}
  `);
  revalidatePath("/settings/team");
  revalidatePath("/inbox");
}

/**
 * Department, division and who they report to, for someone the Houzs ERP does
 * not hold (Hookka, Conts and other manual grants). The ERP sync only ever
 * writes ERP-linked rows (lib/sync/erp-org.ts applyOrgHierarchy), so what is set
 * here stays. Written on every active row of the person; a department is found
 * or created by name in each of their companies, the way the sync does, and the
 * manager is that person's row in the same company. Super Admin only, like the
 * company ticks.
 */
export async function setOrg(input: { email: string; department: string; division: string; reportsTo: string }): Promise<{ ok: boolean; error?: string }> {
  if (await reviewer()) return nothingSent;
  const me = await getCurrentMember();
  if (me?.role !== "SUPER_ADMIN") return { ok: false, error: "Only a Super Admin can change this." };
  const email = input.email.trim().toLowerCase();
  const deptName = input.department.trim().slice(0, 80);
  const division = input.division.trim().slice(0, 80) || null;
  const bossEmail = input.reportsTo.trim().toLowerCase();
  if (!email) return { ok: false, error: "Not found." };
  if (bossEmail && bossEmail === email) return { ok: false, error: "Someone cannot report to themselves." };
  const db = getDb();
  await ensureAccessTables(db);

  const rows = await db.query.member.findMany({
    columns: { id: true, companyId: true, erpUserId: true },
    where: and(sql`lower(${member.email}) = ${email}`, eq(member.active, true), bypassReadCache()),
  });
  if (!rows.length) return { ok: false, error: "Not found." };
  // The ERP decides this for its own people; Sync from ERP would overwrite it.
  if (rows.some((r) => r.erpUserId != null)) return { ok: false, error: "This comes from the Houzs ERP. Change it there." };

  if (deptName) {
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "department_company_name_key" ON "connect"."department" ("company_id", "name")`);
  }
  for (const r of rows) {
    let departmentId: string | null = null;
    if (deptName) {
      await db.insert(department).values({ companyId: r.companyId, name: deptName }).onConflictDoNothing({ target: [department.companyId, department.name] });
      const d = await db.query.department.findFirst({
        columns: { id: true },
        where: and(eq(department.companyId, r.companyId), sql`lower(${department.name}) = ${deptName.toLowerCase()}`, bypassReadCache()),
      });
      departmentId = d?.id ?? null;
    }
    let managerId: string | null = null;
    if (bossEmail) {
      const boss = await db.query.member.findFirst({
        columns: { id: true },
        where: and(eq(member.companyId, r.companyId), sql`lower(${member.email}) = ${bossEmail}`, eq(member.active, true), bypassReadCache()),
      });
      managerId = boss?.id ?? null;
    }
    await db.update(member).set({ departmentId, managerId }).where(eq(member.id, r.id));
    await db.execute(sql`update connect.member set division = ${division} where id = ${r.id}`);
  }
  revalidatePath("/settings/team");
  revalidatePath("/inbox");
  return { ok: true };
}
