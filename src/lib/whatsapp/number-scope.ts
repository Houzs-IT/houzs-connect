// Who may change a WhatsApp number on the ONE shared WhatsApp Business Account
// (security audit 2026-12-15, CN-04). Not in numbers/actions.ts on purpose:
// everything exported from a "use server" module is a public POST endpoint.
//
// Every company's numbers sit on the same WABA, and before this any company's
// owner / admin could deregister, re-verify, re-register, reassign or rewrite
// the public profile of every company's numbers, and create a company by
// assigning a number to a new one. Now:
//   - WABA-level (add a number to the account, move a number between companies,
//     create a company that way): Super Admin only;
//   - one number (verification code, register, release, business profile,
//     photo, display name): a Super Admin, or an owner / admin of the company
//     the number is assigned to. An unassigned number is a Super Admin's.
// Pure, pinned by scripts/smoke-number-scope.mjs.

/** lib/permissions.ts isAdminRole, repeated so this file stays import-free for the smoke test. */
const isAdminRole = (role: string) => role === "SUPER_ADMIN" || role === "OWNER" || role === "ADMIN";

export type NumberActor = { role: string; companyId: string } | null | undefined;

export const NUMBERS_DENIED = "Only an owner or admin can change the company's WhatsApp numbers.";
export const WABA_SUPER_ONLY =
  "Only a Super Admin can add a number to the shared WhatsApp account or move a number between companies.";
export const NOT_YOUR_NUMBER = "That number is not assigned to your company. Ask a Super Admin.";

/** Add a number to the shared account, or assign one to a company. */
export function mayManageWaba(me: NumberActor): boolean {
  return me?.role === "SUPER_ADMIN";
}

/** Why `me` may not change the number assigned to `ownerCompanyId` (null = unassigned), or null. */
export function numberRefusal(me: NumberActor, ownerCompanyId: string | null): string | null {
  if (!me || !isAdminRole(me.role)) return NUMBERS_DENIED;
  if (me.role === "SUPER_ADMIN") return null;
  return ownerCompanyId && ownerCompanyId === me.companyId ? null : NOT_YOUR_NUMBER;
}
