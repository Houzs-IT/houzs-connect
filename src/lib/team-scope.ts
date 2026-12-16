// Who may take a person out of Houzs Connect, or put them back (security audit
// 2026-12-15, CN-03). Not in team/actions.ts on purpose: everything exported
// from a "use server" module is a public POST endpoint.
//
// Removing access is global: every member row of the email goes inactive and
// connect.access_removed keeps them out of every company at sign-in. Before
// this, any company ADMIN / OWNER could do it to anyone in any company, and
// restore anyone, a person a Super Admin removed included. Now:
//   - a Super Admin may remove or restore anyone (as before);
//   - an owner / admin only a person whose every member row is in their own
//     company (removing someone who also works elsewhere is a Super Admin's
//     call), never a Super Admin, and never restore a removal a Super Admin made.
// Pure, pinned by scripts/smoke-team-scope.mjs.

export type ScopeActor = { role: string; companyId: string };
export type ScopeRow = { companyId: string; role: string };

export const ONLY_SUPER_FOR_SUPER = "Only a Super Admin can remove a Super Admin.";
export const OTHER_COMPANY = "This person also works in another company. Ask a Super Admin.";
export const REMOVED_BY_SUPER = "A Super Admin removed this person. Only a Super Admin can restore them.";
export const UNKNOWN_REMOVER = "Only a Super Admin can restore this person.";

/** Why `me` may not remove this person (all their member rows), or null. */
export function removeAccessRefusal(me: ScopeActor, rows: ScopeRow[]): string | null {
  if (me.role === "SUPER_ADMIN") return null;
  if (rows.some((r) => r.role === "SUPER_ADMIN")) return ONLY_SUPER_FOR_SUPER;
  if (rows.some((r) => r.companyId !== me.companyId)) return OTHER_COMPANY;
  return null;
}

/** Why `me` may not restore this person, or null. `removedByRole` = the role of whoever removed them (null = unknown, refused). */
export function restoreAccessRefusal(me: ScopeActor, rows: ScopeRow[], removedByRole: string | null): string | null {
  if (me.role === "SUPER_ADMIN") return null;
  if (removedByRole === "SUPER_ADMIN") return REMOVED_BY_SUPER;
  if (removedByRole == null) return UNKNOWN_REMOVER;
  if (rows.some((r) => r.role === "SUPER_ADMIN")) return ONLY_SUPER_FOR_SUPER;
  if (rows.some((r) => r.companyId !== me.companyId)) return OTHER_COMPANY;
  return null;
}

// ── The Team page's directory (security audit 2026-12-15, CN-12) ──
// It listed every member row of every company (name, email, role, department,
// manager, photo) to any company's owner or admin. Now a Super Admin sees
// everyone; an owner / admin sees their own company's rows only.

/** The member rows (and companies) `me` may see on the Team page. */
export function teamRowsInView<T extends { companyId: string }>(me: ScopeActor, rows: T[]): T[] {
  return me.role === "SUPER_ADMIN" ? rows : rows.filter((r) => r.companyId === me.companyId);
}

export const PHOTO_NOT_YOURS = "forbidden";

/** Why `me` may not change this person's photo (all their member rows), or null. */
export function photoRefusal(me: ScopeActor, rows: ScopeRow[]): string | null {
  if (me.role === "SUPER_ADMIN") return rows.length ? null : PHOTO_NOT_YOURS;
  if (!rows.some((r) => r.companyId === me.companyId)) return PHOTO_NOT_YOURS;
  if (rows.some((r) => r.role === "SUPER_ADMIN")) return PHOTO_NOT_YOURS;
  return null;
}
