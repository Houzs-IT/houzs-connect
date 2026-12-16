// Which ERP vouches for which company (independent review of #277, M3).
//
// Connect signs people in with the password of one of three ERPs: Houzs ERP
// (Houzs Century and 2990's Home, with its own lockout and two-step code),
// Hookka ERP and Conts ERP. Before this, whichever ERP accepted the password,
// the person got every member row their email held — so a Hookka or Conts
// password opened Houzs Century without the Houzs ERP's two-step code. Now:
//   - a sign-in verified by one ERP lands only in that ERP's companies;
//   - switching company stays inside that ERP's rows (the session is one
//     member row, so its marker says which ERP signed it in);
//   - owner decision 2026-12-16: a Super Admin may mark one person's Hookka or
//     Conts row "houzs" (member.login_system, lib/member-login.ts): that row then
//     opens with their Houzs ERP password instead, and with nothing else;
//   - an active Houzs ERP account's password is checked by the Houzs ERP and
//     nobody else: a wrong one is a failed Houzs sign-in, never a cue to try
//     the same password at Hookka or Conts. On Hookka's or Conts's own address
//     that ERP is asked first, and it can only ever open its own companies.
// Pure (no database), pinned by scripts/smoke-login-erp.mjs.

import { brandKeyForCompany, type BrandKey } from "@/lib/company-brand";

export type LoginSystem = "houzs" | "hookka" | "conts";

export const SYSTEM_NAMES: Record<LoginSystem, string> = { houzs: "Houzs ERP", hookka: "Hookka ERP", conts: "Conts ERP" };

/**
 * The ERP whose password opens this company. By the ERP company code first,
 * then the name (Hookka is a Connect-only company with no code). Anything else,
 * Connect-only companies included, is the Houzs ERP's: the strictest sign-in.
 */
export function companyErp(c: { code?: string | null; name?: string | null }): LoginSystem {
  const code = (c.code ?? "").trim().toUpperCase();
  if (code === "HOUZS" || code === "2990") return "houzs";
  if (code === "HOOKKA") return "hookka";
  if (code === "THECONTS" || code === "CONTS") return "conts";
  const brand = brandKeyForCompany(c.name ?? "");
  if (brand === "hookka") return "hookka";
  if (brand === "conts") return "conts";
  return "houzs";
}

/** A stored member.login_system value, or null for anything that is not one (owner decision 2026-12-16). */
export function asLoginSystem(v: unknown): LoginSystem | null {
  return v === "houzs" || v === "hookka" || v === "conts" ? v : null;
}

/**
 * The ERP whose password opens this member row: its own marker
 * (member.login_system, set by a Super Admin on the Team page) when it has
 * one, else its company's ERP. So a Hookka or Conts row opens with a Houzs ERP
 * password only when it is explicitly marked "houzs".
 */
export function rowSystem(r: { loginSystem?: string | null; companyCode?: string | null; companyName?: string | null }): LoginSystem {
  return asLoginSystem(r.loginSystem) ?? companyErp({ code: r.companyCode, name: r.companyName });
}

/** The member rows a sign-in verified by `system` may use. */
export function rowsForSystem<T extends { loginSystem?: string | null; companyCode?: string | null; companyName: string }>(rows: T[], system: LoginSystem): T[] {
  return rows.filter((r) => rowSystem(r) === system);
}

/** The order the ERPs are asked for a password: the address's own Hookka / Conts first, else Houzs first. */
export function loginOrder(hostBrand: BrandKey, configured: Exclude<LoginSystem, "houzs">[]): LoginSystem[] {
  const others = [...configured.filter((k) => k === hostBrand), ...configured.filter((k) => k !== hostBrand)];
  if (others[0] && others[0] === hostBrand) return [others[0], "houzs", ...others.slice(1)];
  return ["houzs", ...others];
}

export const OTHER_ERP_COMPANY =
  "That company signs in with a different ERP account. Sign out, then sign in on its own address with that ERP's email and password.";

/**
 * Why the session standing on row `from` may not switch to row `to`, or null.
 * Rows, not companies (owner decision 2026-12-16): both must open with the same
 * ERP's password, by their markers — so a Houzs session moves between Houzs,
 * 2990 and any Hookka / Conts row marked "houzs", and back.
 */
export function switchRefusal(
  from: { loginSystem?: string | null; companyCode?: string | null; companyName?: string | null },
  to: { loginSystem?: string | null; companyCode?: string | null; companyName?: string | null }
): string | null {
  return rowSystem(from) === rowSystem(to) ? null : OTHER_ERP_COMPANY;
}

/** The markers a Super Admin may set: only on a Hookka or Conts row, and only to "houzs" or back to its own ERP (null). */
export const MARKER_ONLY_SUPER = "Only a Super Admin can allow sign-in with a Houzs ERP account.";
export const MARKER_NOT_HERE = "Houzs ERP sign-in can be allowed only on a Hookka or The Conts row.";
export function markerRefusal(me: { role: string }, row: { companyCode?: string | null; companyName?: string | null }, next: string | null): string | null {
  if (me.role !== "SUPER_ADMIN") return MARKER_ONLY_SUPER;
  if (companyErp({ code: row.companyCode, name: row.companyName }) === "houzs") return MARKER_NOT_HERE;
  if (next !== null && next !== "houzs") return MARKER_NOT_HERE;
  return null;
}

export function noCompanyFor(system: LoginSystem): string {
  return `Your ${SYSTEM_NAMES[system]} account opens no company in Connect. Sign in with the ERP account of the company you work in, or ask a Super Admin.`;
}
