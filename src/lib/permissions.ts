import { cache } from "react";
import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { accessTablesReady, readSavedAccess } from "@/lib/saved-access";

/*
  What each role may do. The defaults below are the redesign's starting
  matrix; a company can change any cell on Settings → Roles & permissions, and
  those choices live in connect.role_permission (migration 0013). SUPER_ADMIN
  always has everything — nobody can lock the last key-holder out.
*/

export const CAPABILITIES = [
  "seeAll",
  "reply",
  "assign",
  "campaigns",
  "automations",
  "payments",
  "reports",
  "delivery",
  "settings",
  "approveDept",
  "approveFinal",
  "manageSys",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** The roles shown as columns. OWNER (from the ERP) is treated as ADMIN. */
export const MATRIX_ROLES = ["SUPER_ADMIN", "ADMIN", "MANAGER", "AGENT", "SALES", "VIEWER", "DRIVER"] as const;
export type MatrixRole = (typeof MATRIX_ROLES)[number];

const S = "SUPER_ADMIN", A = "ADMIN", M = "MANAGER", G = "AGENT", SL = "SALES", V = "VIEWER", D = "DRIVER";
export const DEFAULTS: Record<Capability, MatrixRole[]> = {
  seeAll: [S, A, M, V],
  // DRIVER added 2026-11-28 when "Reply to customers" started being enforced
  // (lib/inbox-guard.ts): drivers start with the Service module to talk to
  // customers about their jobs, and could always reply — the matrix cell just
  // was not checked. Keeping them in the default means nobody loses a reply
  // they had; a company can untick it on Settings → Roles.
  reply: [S, A, M, G, SL, D],
  // AGENT and SALES added 2026-11-28 (owner) when "Assign chats" started being
  // enforced (lib/inbox-guard.ts): they could always reassign, and the owner wants
  // them to keep it. A company's saved choice (connect.role_permission) still wins.
  assign: [S, A, M, G, SL],
  campaigns: [S, A, M],
  automations: [S, A],
  payments: [S, A, M],
  reports: [S, A, M, SL, V],
  delivery: [S, A, M, D],
  settings: [S, A],
  approveDept: [S, A, M],
  approveFinal: [S],
  manageSys: [S],
};

/** Top roles: everything an admin could do before roles became editable. */
export function isAdminRole(role: string | null | undefined): boolean {
  return role === "SUPER_ADMIN" || role === "OWNER" || role === "ADMIN";
}

const columnOf = (role: string): MatrixRole => (role === "OWNER" ? "ADMIN" : (role as MatrixRole));

export type Matrix = Record<MatrixRole, Record<Capability, boolean>>;

/** What a matrix says about one role. SUPER_ADMIN always may. */
export function allowedBy(m: Matrix, role: string, cap: Capability): boolean {
  return role === "SUPER_ADMIN" || (m[columnOf(role)]?.[cap] ?? false);
}

/** The company's whole matrix: defaults with its saved choices laid over. Throws when those cannot be read (lib/saved-access.ts). */
export const companyMatrix = cache(async (companyId: string): Promise<Matrix> => {
  const m = {} as Matrix;
  for (const r of MATRIX_ROLES) {
    m[r] = {} as Record<Capability, boolean>;
    for (const c of CAPABILITIES) m[r][c] = DEFAULTS[c].includes(r);
  }
  const db = getDb();
  await accessTablesReady(db);
  const rows = await readSavedAccess<{ role: string; capability: string; allowed: boolean }>(db, sql`
    select role, capability, allowed from connect.role_permission where company_id = ${companyId}
  `);
  for (const r of rows) {
    if (r.role in m && (CAPABILITIES as readonly string[]).includes(r.capability) && r.role !== "SUPER_ADMIN") {
      m[r.role as MatrixRole][r.capability as Capability] = r.allowed;
    }
  }
  return m;
});

/** Everything a member may do in their company, from one read. */
export async function capabilities(me: { companyId: string; role: string }): Promise<(cap: Capability) => boolean> {
  if (me.role === "SUPER_ADMIN") return () => true;
  const m = await companyMatrix(me.companyId);
  return (cap) => allowedBy(m, me.role, cap);
}

/** May this member do that, in their company? */
export async function can(me: { companyId: string; role: string } | null, cap: Capability): Promise<boolean> {
  if (!me) return false;
  if (me.role === "SUPER_ADMIN") return true;
  return allowedBy(await companyMatrix(me.companyId), me.role, cap);
}
