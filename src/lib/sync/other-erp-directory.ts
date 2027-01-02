// Hookka and Conts keep their people in their own systems. Once a day Connect
// reads each one's user list (GET <ERP>/api/connect/users, the same key as the
// sign-in check) so those people are searchable in Internal chat and leavers
// switch off. Pure planner + parser; the fetch and the writes are in
// other-erp-run.ts. Pinned by scripts/smoke-other-erp-directory.mjs.
//
// Rules (owner decisions 2026-12-18): a new active person is added with the
// lowest role and no department (a department would auto-join channels); a
// person the ERP marks inactive is switched off; a person absent from the
// list is left alone (Houzs staff granted access by hand are not in it);
// nobody is switched back on by this sync; phone and position only fill blanks.

import { isReviewEmail } from "@/lib/store-review";

export type DirectoryUser = { email: string; name: string; role: string; position: string | null; department: string | null; phone: string | null; active: boolean };

export type MemberRow = { id: string; email: string; status: string; active: boolean; phone: string | null; title: string | null };

export type DirectoryPlan = {
  add: { email: string; name: string; phone: string | null; title: string | null }[];
  disable: { id: string; email: string }[];
  fill: { id: string; email: string; phone: string | null; title: string | null }[];
  /** Active in the ERP but off in Connect: reported, never switched back on here. */
  stillOff: string[];
};

/** Maximum people one run may switch off before it holds everything back. */
export const MAX_DISABLE = 10;

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The ERP's answer as users, or null when it is not a user list. */
export function readDirectory(status: number, body: unknown): DirectoryUser[] | null {
  const b = body as { ok?: unknown; users?: unknown } | null;
  if (status !== 200 || b?.ok !== true || !Array.isArray(b.users)) return null;
  const out: DirectoryUser[] = [];
  for (const raw of b.users) {
    const u = raw as Record<string, unknown>;
    const email = text(u.email)?.toLowerCase();
    if (!email || !email.includes("@")) continue;
    out.push({
      email,
      name: text(u.name) ?? email,
      role: text(u.role) ?? "",
      position: text(u.position),
      department: text(u.department),
      phone: text(u.phone),
      active: u.active === true,
    });
  }
  return out;
}

export function planDirectory(users: DirectoryUser[], rows: MemberRow[]): DirectoryPlan {
  const byEmail = new Map(rows.map((r) => [r.email.toLowerCase(), r]));
  const plan: DirectoryPlan = { add: [], disable: [], fill: [], stillOff: [] };
  const seen = new Set<string>();
  for (const u of users) {
    if (seen.has(u.email) || isReviewEmail(u.email)) continue; // never copied (lib/store-review.ts)
    seen.add(u.email);
    const row = byEmail.get(u.email);
    if (!row) {
      if (u.active) plan.add.push({ email: u.email, name: u.name, phone: u.phone, title: u.position });
      continue;
    }
    if (!u.active) {
      if (row.active && row.status === "active") plan.disable.push({ id: row.id, email: u.email });
      continue;
    }
    if (!row.active || row.status !== "active") {
      plan.stillOff.push(u.email);
      continue;
    }
    const phone = row.phone ? null : u.phone;
    const title = row.title ? null : u.position;
    if (phone || title) plan.fill.push({ id: row.id, email: u.email, phone, title });
  }
  return plan;
}

export const disableBlocked = (n: number) => n > MAX_DISABLE;

/** One list stopped for safety: not a good run, even when the other one was copied. */
export const heldBack = (report: Record<string, unknown>) => Object.values(report).some((r) => (r as { blocked?: unknown } | null)?.blocked === true);
