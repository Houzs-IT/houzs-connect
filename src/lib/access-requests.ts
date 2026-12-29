import { sql, type SQL } from "drizzle-orm";
import { getDb, type DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { ensureAccessTables } from "@/db/ensure-access";
import { storeReview } from "@/lib/store-review";

/*
  Access requests from the sign-in page. Two steps: a department manager
  vouches for the person (pending_manager → pending_final), then a Super Admin
  picks the role and companies (→ approved), and that creates the member rows.
  Either step can reject. Stored in connect.access_request (migration 0013).
*/

export type AccessRequest = {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  department: string | null;
  note: string | null;
  status: "pending_manager" | "pending_final" | "approved" | "rejected";
  managerName: string | null;
  createdAt: Date;
  /** This email already has access, or had it taken away: approving changes that. */
  already: AlreadyHere | null;
};

export type AlreadyHere = { role: string | null; companies: string[]; removed: boolean };

/** What an email already has here; null = nobody. */
export async function alreadyHere(db: DB, email: string): Promise<AlreadyHere | null> {
  const e = email.trim().toLowerCase();
  const r = (await db.execute(sql`
    select (select array_agg(c.name order by c.name) from connect.member m join connect.company c on c.id = m.company_id
              where lower(m.email) = ${e} and m.active) as companies,
      (select m.role::text from connect.member m where lower(m.email) = ${e} and m.active
        order by (m.role::text = 'SUPER_ADMIN') desc, (m.role::text = 'OWNER') desc, (m.role::text = 'ADMIN') desc limit 1) as role,
      exists (select 1 from connect.access_removed x where x.email = ${e}) as removed
    where ${bypassReadCache()}
  `)) as unknown as { companies: string[] | null; role: string | null; removed: boolean }[];
  const x = r[0];
  return x && (x.role || x.removed) ? { role: x.role, companies: x.companies ?? [], removed: x.removed } : null;
}

export type RequestAnswer = { status: "waiting" | "approved" | "refused"; reason: string | null };

/**
 * The answer to the newest request for this email, told at sign-in (Connect
 * sends no message). `news`: decided since their last successful sign-in with a password (a
 * company switch carries a `how` and does not count).
 * `afterRemoval`: asked after any removal of their access. Only for somebody
 * whose password has just been checked.
 */
export async function requestAnswer(db: DB, email: string): Promise<(RequestAnswer & { news: boolean; afterRemoval: boolean }) | null> {
  const e = email.trim().toLowerCase();
  const r = (await db.execute(sql`
    select r.status, r.reject_reason,
      coalesce(r.final_decided_at > coalesce((
        select max(s.at) from connect.audit_trail s
        where s.table_name = 'auth' and s.action = 'sign_in' and lower(s.actor_email) = ${e} and s.detail->>'how' is null
      ), '-infinity'::timestamptz), false) as news,
      coalesce(r.created_at > (select x.removed_at from connect.access_removed x where x.email = ${e}), true) as after_removal
    from connect.access_request r
    where r.email = ${e} and ${bypassReadCache()}
    order by r.created_at desc limit 1
  `)) as unknown as { status: string; reject_reason: string | null; news: boolean; after_removal: boolean }[];
  const x = r[0];
  if (!x) return null;
  const status = x.status === "approved" ? "approved" : x.status === "rejected" ? "refused" : "waiting";
  return { status, reason: status === "refused" ? x.reject_reason : null, news: x.news, afterRemoval: x.after_removal };
}

/** The companies this person holds an active row in. */
export async function companiesOf(db: DB, email: string): Promise<Set<string>> {
  const r = (await db.execute(sql`
    select m.company_id as id from connect.member m where lower(m.email) = ${email.trim().toLowerCase()} and m.active and m.status <> 'disabled' and ${bypassReadCache()}
  `)) as unknown as { id: string }[];
  return new Set(r.map((x) => x.id));
}

/** Requests land in the home company — the first one. */
export async function homeCompanyId(): Promise<string | null> {
  const r = (await getDb().execute(sql`
    select id from connect.company order by created_at asc limit 1
  `)) as unknown as { id: string }[];
  return r[0]?.id ?? null;
}

/**
 * Which requests (access_request r) a person may see and decide. Owners, admins
 * and final approvers: all of them. A department manager: the ones naming their
 * own department, in whichever company they are (requests carry no real company:
 * they are filed under the first one). Callers check the approve capability.
 * The store review account: none of them (notReviewer).
 */
export function requestScope(memberId: string, all: boolean): SQL {
  return sql`(${notReviewer(memberId)} and ${departmentScope(memberId, all)})`;
}

/**
 * Every request is filed under the first company, so none is the store review
 * account's to see (lib/store-review.ts).
 */
export function notReviewer(memberId: string): SQL {
  const { email } = storeReview();
  if (!email) return sql`true`;
  return sql`not exists (select 1 from connect.member rv where rv.id = ${memberId} and lower(trim(rv.email)) = ${email})`;
}

function departmentScope(memberId: string, all: boolean): SQL {
  if (all) return sql`true`;
  return sql`lower(trim(r.department)) in (
    select lower(trim(d.name)) from connect.member self
    join connect.member m on lower(m.email) = lower(self.email) and m.active and m.status <> 'disabled'
    join connect.department d on d.id = m.department_id
    where self.id = ${memberId})`;
}

export async function openRequests(memberId: string, all: boolean): Promise<AccessRequest[]> {
  const db = getDb();
  await ensureAccessTables(db);
  const rows = (await db.execute(sql`
    select r.id, r.name, r.email, r.phone, r.department, r.note, r.status, r.created_at, m.name as manager_name
    from connect.access_request r
    left join connect.member m on m.id = r.manager_member_id
    where r.status in ('pending_manager', 'pending_final') and ${requestScope(memberId, all)}
    order by r.created_at asc
  `)) as unknown as {
    id: string;
    name: string;
    email: string;
    phone: string | null;
    department: string | null;
    note: string | null;
    status: AccessRequest["status"];
    created_at: string | Date;
    manager_name: string | null;
  }[];
  const already = await Promise.all(rows.map((r) => alreadyHere(db, r.email)));
  return rows.map((r, i) => ({
    already: already[i],
    id: r.id,
    name: r.name,
    email: r.email,
    phone: r.phone,
    department: r.department,
    note: r.note,
    status: r.status,
    managerName: r.manager_name,
    createdAt: new Date(r.created_at),
  }));
}
