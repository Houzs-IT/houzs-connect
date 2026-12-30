// Which ERP vouches for which company (independent review of #277, M3).
//
// Connect signs people in with the password of one of three ERPs: Houzs ERP
// (Houzs Century and 2990's Home, with its own lockout and two-step code),
// Hookka ERP and Conts ERP. Before this, whichever ERP accepted the password,
// the person got every member row their email held — so a Hookka or Conts
// password opened Houzs Century without the Houzs ERP's two-step code. Now:
//   - a sign-in verified by one ERP lands only in that ERP's companies;
//   - switching company stays inside that ERP's rows (the session is one
//     member row, and member.login_system says which ERP signed it in);
//   - owner decision 2026-12-30: somebody with an active Houzs ERP account signs
//     in with that account and nothing else, and it opens every company ticked for
//     them, Hookka and The Conts included. Everybody else signs in with the
//     account of their own company's ERP, which opens that company only. Nobody
//     sets this per person (it replaces the 2026-12-16 "Houzs ERP sign-in" button);
//   - so the Houzs ERP is asked first, on every address, and an active Houzs
//     account's password is checked by it alone: a wrong one is a failed Houzs
//     sign-in, never a cue to try the same password at Hookka or Conts.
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

/** A stored member.login_system value, or null for anything that is not one. */
export function asLoginSystem(v: unknown): LoginSystem | null {
  return v === "houzs" || v === "hookka" || v === "conts" ? v : null;
}

type CompanyOf = { companyCode?: string | null; companyName?: string | null };

/**
 * The ERP whose password opens this member row now: the Houzs ERP when its
 * person has an active account there (lib/member-login.ts houzsAccounts), else
 * the company's own.
 */
export function rowSystem(r: { houzsAccount: boolean } & CompanyOf): LoginSystem {
  return r.houzsAccount ? "houzs" : companyErp({ code: r.companyCode, name: r.companyName });
}

/**
 * The ERP whose password the row's sessions were signed with: member.login_system,
 * written when that is not the company's own ERP (lib/member-login.ts claimRow).
 * When rowSystem has since become another ERP, those sessions no longer count
 * (lib/session-ends.ts): a Hookka password must not reach Houzs Century because
 * the person was given a Houzs ERP account afterwards.
 */
export function signedBy(r: { loginSystem?: string | null } & CompanyOf): LoginSystem {
  return asLoginSystem(r.loginSystem) ?? companyErp({ code: r.companyCode, name: r.companyName });
}

/**
 * The member rows a sign-in verified by `system` may use. A row switched off by
 * its company's own ERP opens again only when that ERP itself lets the person in,
 * not with their Houzs ERP account (a Super Admin's tick turns it on, Team page).
 */
export function rowsForSystem<T extends { houzsAccount: boolean; status?: string; companyCode?: string | null; companyName: string }>(rows: T[], system: LoginSystem): T[] {
  return rows.filter((r) => rowSystem(r) === system && (r.status !== "disabled" || companyErp({ code: r.companyCode, name: r.companyName }) === system));
}

/** The order the ERPs are asked for a password: Houzs first, then the address's own Hookka / Conts. */
export function loginOrder(hostBrand: BrandKey, configured: Exclude<LoginSystem, "houzs">[]): LoginSystem[] {
  return ["houzs", ...configured.filter((k) => k === hostBrand), ...configured.filter((k) => k !== hostBrand)];
}

export const OTHER_ERP_COMPANY =
  "That company signs in with a different ERP account. Sign out, then sign in with that ERP's email and password.";

/** Why the session standing on row `from` may not move to row `to`, or null: both must open with the same ERP's password. */
export function switchRefusal(from: { houzsAccount: boolean } & CompanyOf, to: { houzsAccount: boolean } & CompanyOf): string | null {
  return rowSystem(from) === rowSystem(to) ? null : OTHER_ERP_COMPANY;
}

export function noCompanyFor(system: LoginSystem): string {
  // Theirs is the only account that lets them in: another ERP's would not.
  if (system === "houzs") return "Your Houzs ERP account opens no company in Connect. Ask a Super Admin.";
  return `Your ${SYSTEM_NAMES[system]} account opens no company in Connect. Sign in with the ERP account of the company you work in, or ask a Super Admin.`;
}
