// Connect's own say over people the ERP syncs in (migration 0021).
//
// The ERP decides who exists, which companies they hold and their role — the
// org sync and every sign-in write those back onto connect.member. Two things
// an owner needs to decide in Connect instead, and keep through every sync:
//
//  - access_removed: a person who does not need Houzs Connect. Their member
//    rows go inactive, they cannot sign in, an open session stops working, and
//    the sync keeps them inactive. Keyed by lower-cased email (one person
//    across all their company rows). member_ids remembers which rows were
//    active, so Restore puts back exactly that.
//  - role_override: the Connect role an admin picked on the Team page, which
//    wins over the role mapped from the ERP on sync and sign-in. SUPER_ADMIN
//    is not stored here; it is sticky on its own.
//
// Tables are raw SQL like access_request (not in db/schema.ts), so a deploy
// that lands before they exist never breaks a `member` query.

import { sql, type SQL } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { readSavedAccess } from "@/lib/saved-access";

// Whose choice it is: the row under the person's email, else the row with their ERP
// user id (0046). The ERP may change an email; the id stays. Nothing is moved when it
// does, so an address that later belongs to somebody else changes nothing for the
// first person. to_jsonb: a table without the column yet answers by email alone.

/** The ERP user id of saved row `r` (a table alias written in the code, never input). */
const idOf = (r: string) => `(to_jsonb(${r})->>'erp_user_id')::int`;

/** SQL: saved row `r` is about member row `m`. */
export const isAbout = (r: string, m: string): SQL => sql.raw(`(${r}.email = lower(${m}.email) or ${idOf(r)} = ${m}.erp_user_id)`);

/** SQL: saved row `r` is about this email or ERP user. */
export const isAboutPerson = (r: string, email: string, erpUserId: number | null): SQL =>
  sql`(${sql.raw(r)}.email = ${email.toLowerCase()} or ${sql.raw(idOf(r))} = ${erpUserId}::int)`;

/** The saved rows about one person, the ones under their email first (as isAbout, for lists already read). */
export function aboutThem<T extends { email: string; erp_user_id: number | null }>(rows: T[], email: string, erpUserId: number | null): T[] {
  const own = rows.filter((x) => x.email === email.toLowerCase());
  return [...own, ...rows.filter((x) => x.email !== email.toLowerCase() && erpUserId != null && x.erp_user_id === erpUserId)];
}

/** One person's module ticks from aboutThem: the first per module counts. */
export const ticksOf = <T extends { module: string }>(rows: T[]): T[] => rows.filter((x, i) => rows.findIndex((y) => y.module === x.module) === i);

/** True when this person's Connect access was removed. A missing table (before ensure ran) means no; one that cannot be read throws (lib/saved-access.ts). */
export async function isAccessRemoved(db: DB, email: string, erpUserId: number | null): Promise<boolean> {
  const r = await readSavedAccess<{ x: number }>(db, sql`select 1 as x from connect.access_removed r where ${isAboutPerson("r", email, erpUserId)} limit 1`);
  return r.length > 0;
}

/** The role an admin set in Connect for this person, if any. Throws when it cannot be read. */
export async function roleOverride(db: DB, email: string, erpUserId: number | null): Promise<string | null> {
  const r = await readSavedAccess<{ role: string }>(db, sql`
    select r.role from connect.role_override r where ${isAboutPerson("r", email, erpUserId)}
    order by (r.email = ${email.toLowerCase()}) desc, r.set_at desc limit 1`);
  return r[0]?.role ?? null;
}

type SavedTable = "access_removed" | "role_override" | "module_access";

/** What the "email" of a leftover row starts with: the ERP took that company away and the person has since changed address. */
export const LEFT = "left:";

/**
 * SQL: member row `m` says whose address its email is. A company the ERP took away
 * leaves an inactive row behind, which may still carry an address the person has
 * left, or one that somebody the ERP does not know has now.
 */
const holdsAddress = sql.raw(`m.erp_user_id is not null and (m.active or not exists (
  select 1 from connect.member o where (o.erp_user_id = m.erp_user_id and lower(o.email) <> lower(m.email) and o.email not like '${LEFT}%')
    or (o.active and o.erp_user_id is null and lower(o.email) = lower(m.email))))`);

/** The ERP user id behind an email today: what a new choice is saved with. None, or more than one: null, and the email alone decides. */
export async function erpIdOfEmail(db: DB, email: string): Promise<number | null> {
  const r = (await db.execute(sql`
    select m.erp_user_id as id, bool_or(m.active) as active from connect.member m
    where lower(m.email) = ${email.toLowerCase()} and ${holdsAddress} and ${bypassReadCache()}
    group by m.erp_user_id`)) as unknown as { id: number; active: boolean }[];
  const now = r.some((x) => x.active) ? r.filter((x) => x.active) : r;
  return now.length === 1 ? now[0].id : null;
}

/**
 * After the sync wrote everybody: an inactive row under an address its person no
 * longer has gives that address up, for whoever gets it next. It keeps the ERP id,
 * so the sync finds it again if the company comes back. Its role stays: a SUPER_ADMIN
 * nobody holds any more still keeps an admin from naming themselves the first one.
 */
export async function giveUpOldAddresses(db: DB, people: { erpUserId: number; email: string }[]): Promise<void> {
  const now = people.map((p) => ({ id: p.erpUserId, email: p.email.toLowerCase() }));
  if (!now.length) return;
  await db.execute(sql`
    update connect.member m set email = ${LEFT} || m.id
    from (select distinct id, email from jsonb_to_recordset(${JSON.stringify(now)}::text::jsonb) as x(id int, email text)) p
    where m.erp_user_id = p.id and not m.active and lower(m.email) <> p.email and m.email not like ${`${LEFT}%`}`);
}

/**
 * Before the sync writes these rows: where another row of the company becomes the
 * person's, a leftover one lets go of their ERP id. A company has one row per ERP user.
 */
export async function letGoOfErpIds(db: DB, rows: { id: string; erpUserId: number }[]): Promise<void> {
  if (!rows.length) return;
  await db.execute(sql`
    update connect.member m set erp_user_id = null
    from jsonb_to_recordset(${JSON.stringify(rows.map((x) => ({ id: x.id, erp: x.erpUserId })))}::text::jsonb) as p(id text, erp int)
    join connect.member t on t.id = p.id
    where m.erp_user_id = p.erp and m.company_id = t.company_id and m.id <> t.id and not m.active and m.email like ${`${LEFT}%`}`);
}

/**
 * Before a choice is saved or forgotten under an email: a row there about somebody
 * whose ERP address has since changed is kept for them under their id, not
 * overwritten or dropped with this person's. `rows` = only the ones about to change.
 * Each gets a name of its own, so an earlier one kept the same way is never in the way.
 */
export async function keepForFormerHolder(db: DB, table: SavedTable, email: string, erpUserId: number | null, rows: SQL = sql`true`): Promise<void> {
  const e = email.toLowerCase();
  await db.execute(sql`
    update ${sql.raw(`connect.${table}`)} r set email = ${KEPT} || r.erp_user_id || ':' || floor(extract(epoch from clock_timestamp()) * 1000)::bigint
    where r.email = ${e} and ${rows} and r.erp_user_id is distinct from ${erpUserId}::int
      and exists (select 1 from connect.member m where m.erp_user_id = r.erp_user_id and lower(m.email) <> ${e} and m.email not like ${`${LEFT}%`})
      and not exists (select 1 from connect.member m where m.erp_user_id = r.erp_user_id and lower(m.email) = ${e} and m.active)`);
}

/** Connect's own role for a person, kept through ERP syncs and sign-ins. */
export async function saveRoleOverride(db: DB, email: string, role: string, by: string, erpUserId: number | null): Promise<void> {
  await keepForFormerHolder(db, "role_override", email, erpUserId);
  await db.execute(sql`
    insert into connect.role_override (email, role, set_by_member_id, erp_user_id) values (${email.toLowerCase()}, ${role}, ${by}, ${erpUserId})
    on conflict (email) do update set role = excluded.role, erp_user_id = excluded.erp_user_id, set_by_member_id = excluded.set_by_member_id, set_at = now()
  `);
}

/** What the "email" of a row kept that way starts with. */
export const KEPT = "erp:";

/**
 * Before the ERP sync changes anyone: each saved row takes the ERP user id of the
 * person its email belongs to now. An address two ERP users have had is left alone:
 * whose choice it was is not known, and the email alone goes on deciding. It must
 * succeed, or the sync stops: an email changed without it would leave its choices behind.
 */
export async function stampErpIds(db: DB): Promise<void> {
  for (const t of ["access_removed", "role_override", "module_access"]) {
    await db.execute(sql`
      update ${sql.raw(`connect.${t}`)} r set erp_user_id = m.id
      from (select lower(m.email) as email, min(m.erp_user_id) as id from connect.member m
            where ${holdsAddress} group by lower(m.email) having count(distinct m.erp_user_id) = 1) m
      where r.erp_user_id is null and m.email = r.email`);
  }
}

/** SQL for the sync's own writes: the role and active flag of a person, Connect's choice first. */
export const syncedRole = (email: string, erpUserId: number, erpRole: string): SQL => sql`coalesce((
  select r.role from connect.role_override r where ${isAboutPerson("r", email, erpUserId)}
  order by (r.email = ${email.toLowerCase()}) desc, r.set_at desc limit 1), ${erpRole})::"connect"."Role"`;
export const syncedActive = (email: string, erpUserId: number): SQL =>
  sql`not exists (select 1 from connect.access_removed r where ${isAboutPerson("r", email, erpUserId)})`;

/**
 * After an ERP sync: keep removed people inactive (the sync reactivates every
 * row it reaffirms) and put Connect-set roles back over the ERP's.
 */
export async function enforceTeamAccess(db: DB): Promise<void> {
  await db.execute(sql`
    update connect.member m set active = false
    where m.active and exists (select 1 from connect.access_removed r where ${isAbout("r", "m")})
  `);
  await db.execute(sql`
    update connect.member m set role = o.role::"connect"."Role"
    from (
      select distinct on (x.id) x.id, r.role from connect.member x join connect.role_override r on ${isAbout("r", "x")}
      order by x.id, (r.email = lower(x.email)) desc, r.set_at desc
    ) o
    where o.id = m.id and m.role::text <> 'SUPER_ADMIN' and m.role::text <> o.role
  `);
}
