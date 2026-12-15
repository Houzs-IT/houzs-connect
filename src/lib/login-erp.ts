// Which ERP vouches for which company (independent review of #277, M3).
//
// Connect signs people in with the password of one of three ERPs: Houzs ERP
// (Houzs Century and 2990's Home, with its own lockout and two-step code),
// Hookka ERP and Conts ERP. Before this, whichever ERP accepted the password,
// the person got every member row their email held — so a Hookka or Conts
// password opened Houzs Century without the Houzs ERP's two-step code. Now:
//   - a sign-in verified by one ERP lands only in that ERP's companies;
//   - switching company stays inside that ERP's companies (the session is one
//     member row, so the company it is in says which ERP signed it in);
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

/** The member rows a sign-in verified by `system` may use. */
export function rowsForSystem<T extends { companyCode?: string | null; companyName: string }>(rows: T[], system: LoginSystem): T[] {
  return rows.filter((r) => companyErp({ code: r.companyCode, name: r.companyName }) === system);
}

/** The order the ERPs are asked for a password: the address's own Hookka / Conts first, else Houzs first. */
export function loginOrder(hostBrand: BrandKey, configured: Exclude<LoginSystem, "houzs">[]): LoginSystem[] {
  const others = [...configured.filter((k) => k === hostBrand), ...configured.filter((k) => k !== hostBrand)];
  if (others[0] && others[0] === hostBrand) return [others[0], "houzs", ...others.slice(1)];
  return ["houzs", ...others];
}

export const OTHER_ERP_COMPANY =
  "That company signs in with a different ERP account. Sign out, then sign in on its own address with that ERP's email and password.";

/** Why the session in `from` may not switch into `to`, or null: both must be opened by the same ERP. */
export function switchRefusal(from: { code?: string | null; name?: string | null }, to: { code?: string | null; name?: string | null }): string | null {
  return companyErp(from) === companyErp(to) ? null : OTHER_ERP_COMPANY;
}

export function noCompanyFor(system: LoginSystem): string {
  return `Your ${SYSTEM_NAMES[system]} account opens no company in Connect. Sign in with the ERP account of the company you work in, or ask a Super Admin.`;
}
