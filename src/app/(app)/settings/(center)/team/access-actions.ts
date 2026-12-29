"use server";

import { erpIdOfEmail, isAboutPerson, keepForFormerHolder, saveRoleOverride } from "@/lib/team-access";
import { revalidatePath } from "next/cache";
import { createId } from "@paralleldrive/cuid2";
import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { ensureAccessTables } from "@/db/ensure-access";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { can, isAdminRole } from "@/lib/permissions";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { alreadyHere, companiesOf, requestScope } from "@/lib/access-requests";
import { erpAccounts, type ErpAccount } from "@/lib/access-accounts";
import { mayJoin } from "@/lib/store-review";
import { nothingSent, reviewer } from "@/lib/review-writes";

const GRANTABLE = new Set(["ADMIN", "MANAGER", "AGENT", "SALES", "VIEWER", "DRIVER"]);

function revalidateRequests() {
  revalidatePath("/settings/team");
  revalidatePath("/settings/requests");
}

async function load(id: string) {
  const me = await getCurrentMember();
  if (!me) return null;
  const db = getDb();
  await ensureAccessTables(db);
  const all = isAdminRole(me.role) || (await can(me, "approveFinal"));
  const r = (await db.execute(sql`
    select r.id, r.name, r.email, r.status from connect.access_request r where r.id = ${id} and ${requestScope(me.id, all)}
  `)) as unknown as { id: string; name: string; email: string; status: string }[];
  return r[0] ? { me, db, req: r[0] } : null;
}

/** Step 1: a department manager vouches for the person. */
export async function approveAsManager(id: string): Promise<{ ok: boolean; error?: string }> {
  if (await reviewer()) return nothingSent;
  const x = await load(id);
  if (!x) return { ok: false, error: "Not found." };
  if (!(await can(x.me, "approveDept"))) return { ok: false, error: "Only a department manager can do this step." };
  if (x.req.status !== "pending_manager") return { ok: false, error: "This request has moved on already." };
  await x.db.execute(sql`
    update connect.access_request
    set status = 'pending_final', manager_member_id = ${x.me.id}, manager_decided_at = now()
    where id = ${id} and status = 'pending_manager'
  `);
  revalidateRequests();
  return { ok: true };
}

/**
 * Step 2: a Super Admin sets the role and the companies, which creates (or
 * reactivates) one member row per company. Signing in still needs a Houzs ERP
 * account with the same email — Connect checks the ERP password.
 */
export async function approveFinal(id: string, role: string, companyIds: string[], knowsAlreadyHere: boolean): Promise<{ ok: boolean; error?: string; accounts?: ErpAccount[] }> {
  if (await reviewer()) return nothingSent;
  const x = await load(id);
  if (!x) return { ok: false, error: "Not found." };
  if (!(await can(x.me, "approveFinal"))) return { ok: false, error: "Only a Super Admin can give final approval." };
  if (x.req.status !== "pending_final" && x.req.status !== "pending_manager") return { ok: false, error: "This request is closed." };
  if (!GRANTABLE.has(role)) return { ok: false, error: "Choose a role." };
  const companies = (await x.db.execute(sql`
    select id, name, code from connect.company where active = true
  `)) as unknown as { id: string; name: string; code: string | null }[];
  // Never the store review demo company (lib/store-review.ts).
  const valid = new Set(companies.filter((c) => mayJoin(x.req.email, c.code)).map((c) => c.id));
  const chosen = [...new Set(companyIds)].filter((c) => valid.has(c));
  if (!chosen.length) return { ok: false, error: "Choose at least one company." };
  // A Super Admin anywhere; anyone else who may approve, only into companies they hold, and never as Admin.
  if (x.me.role !== "SUPER_ADMIN") {
    const own = await companiesOf(x.db, x.me.email);
    if (chosen.some((c) => !own.has(c))) return { ok: false, error: "You can only give access to your own companies." };
    if (role === "ADMIN" && !isAdminRole(x.me.role)) return { ok: false, error: "Only an admin can make someone an admin." };
  }
  // Somebody already here, or taken out before: approving changes what they have, so it has to be said.
  const here = await alreadyHere(x.db, x.req.email);
  if (here && !knowsAlreadyHere) return { ok: false, error: here.removed ? "This person's access was removed before. Tick the box to give it back." : "This person already has access. Tick the box to change their role." };

  // Approving someone whose access was removed earlier gives it back.
  const erpId = await erpIdOfEmail(x.db, x.req.email);
  await keepForFormerHolder(x.db, "access_removed", x.req.email, erpId);
  await x.db.execute(sql`delete from connect.access_removed r where ${isAboutPerson("r", x.req.email, erpId)}`);
  for (const companyId of chosen) {
    await x.db.execute(sql`
      insert into connect.member (id, company_id, name, email, role, active)
      values (${createId()}, ${companyId}, ${x.req.name}, ${x.req.email}, ${role}::"connect"."Role", true)
      on conflict (company_id, email) do update
        set role = case when member.role::text in ('SUPER_ADMIN', 'OWNER') then member.role else excluded.role end, active = true
    `);
  }
  // The role chosen here is Connect's own choice: the nightly copy and sign-in keep it.
  // An Owner or Super Admin keeps what they have.
  const above = (await x.db.execute(sql`
    select 1 from connect.member where lower(email) = ${x.req.email.toLowerCase()} and role::text in ('SUPER_ADMIN', 'OWNER') limit 1
  `)) as unknown as unknown[];
  if (!above.length) await saveRoleOverride(x.db, x.req.email, role, x.me.id, erpId);
  await x.db.execute(sql`
    update connect.access_request
    set status = 'approved', final_member_id = ${x.me.id}, final_decided_at = now(),
      granted_role = ${role}, granted_company_ids = ${JSON.stringify(chosen)}::jsonb,
      manager_member_id = coalesce(manager_member_id, ${x.me.id}), manager_decided_at = coalesce(manager_decided_at, now())
    where id = ${id}
  `);
  revalidateRequests();
  // For the admin's message: which password opens each company, and whether that ERP knows this email.
  const accounts = await erpAccounts(x.db, getCloudflareContext().env, x.req.email, companies.filter((c) => chosen.includes(c.id)));
  return { ok: true, accounts };
}

export async function rejectRequest(id: string, reason: string): Promise<{ ok: boolean; error?: string }> {
  if (await reviewer()) return nothingSent;
  const x = await load(id);
  if (!x) return { ok: false, error: "Not found." };
  const step = x.req.status === "pending_manager" ? "approveDept" : "approveFinal";
  if (!(await can(x.me, step))) return { ok: false, error: "You cannot decide this step." };
  await x.db.execute(sql`
    update connect.access_request
    set status = 'rejected', reject_reason = ${reason.trim().slice(0, 300) || null},
      final_member_id = ${x.me.id}, final_decided_at = now()
    where id = ${id} and status in ('pending_manager', 'pending_final')
  `);
  revalidateRequests();
  return { ok: true };
}
