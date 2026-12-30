// "Log in as" (owner request 2026-12-30: the same as in the Houzs ERP): a Super
// Admin opens Connect as another person and works in it as them.
//
// The ERP's rules: a Super Admin only; one hour; only somebody who may use Connect
// themselves; every change is recorded under both names (audit_trail.on_behalf_of);
// and what is the person's own to decide stays theirs (lib/own-only.ts). Added
// here: a bar on every page that says so, with a way back that needs no password.
//
// The session stands on the other person's member row and carries the Super Admin's
// (lib/erp-auth.ts LoginAs). It never counts as the person's own sign-in: their row
// is not claimed (lib/member-login.ts), they are not signed out, they do not show as
// online. It counts only while the Super Admin's own session would, and only in a
// company they may open themselves, so a Hookka or Conts password still never leads
// into Houzs Century (lib/login-erp.ts).

import { and, asc, eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { company, member } from "@/db/schema";
import { companyChoices, isSuperAdmin } from "@/lib/companies";
import type { LoginAs } from "@/lib/erp-auth";
import { mayUse, sessionStateFor } from "@/lib/member-login";
import { erpAccountAllows, erpAccountState } from "@/lib/session-ends";
import { isReviewEmail } from "@/lib/store-review";
import { isAccessRemoved } from "@/lib/team-access";

/** As long as the Houzs ERP's. Never longer than the Super Admin's own session has left. */
export const LOGIN_AS_TTL_MS = 60 * 60 * 1000;

/** The Super Admin behind a "Log in as" session. */
export type LoggedInBy = { memberId: string; name: string; email: string };

/**
 * May this "Log in as" session, signed at `issuedAtMs`, still stand on `m`? Asked
 * on every request and for a company-switch pass. "unknown" = it could not be read.
 */
export async function loginAsState(
  db: DB,
  m: { id: string; companyId: string; email: string },
  a: LoginAs,
  issuedAtMs: number | null
): Promise<{ state: "ok"; by: LoggedInBy } | { state: "ended" | "unknown" }> {
  const ended = { state: "ended" as const };
  const by = await db.query.member.findFirst({ where: and(eq(member.id, a.by), bypassReadCache()) });
  if (!by || !mayUse(by) || !isSuperAdmin(by.role) || isReviewEmail(by.email) || isReviewEmail(m.email)) return ended;
  // Signed out everywhere, or their ERP password or account changed: this ends with their own sessions.
  for (const state of [await sessionStateFor(db, by.id, issuedAtMs), await erpAccountState(db, by.id, issuedAtMs)]) {
    if (state !== "ok") return { state };
  }
  if (await isAccessRemoved(db, by.email, by.erpUserId)) return ended;
  if (!(await companyChoices(db, by)).some((c) => c.id === m.companyId)) return ended;
  const theirs = await erpAccountState(db, m.id, "may sign in");
  if (theirs !== "ok") return { state: theirs };
  return { state: "ok", by: { memberId: by.id, name: by.name, email: by.email } };
}

/**
 * The row to stand on for the person behind this address: in the company the Super
 * Admin works in when the person has it, else their first one the Super Admin may open.
 */
export async function loginAsRow(
  db: DB,
  me: { id: string; companyId: string; email: string; role: string },
  email: string
): Promise<{ row: { id: string; companyId: string; companyName: string; name: string; email: string } } | { error: string }> {
  const target = email.trim().toLowerCase();
  if (!target || isReviewEmail(target)) return { error: "Not found." };
  if (target === me.email.toLowerCase()) return { error: "That is you." };
  const rows = await db
    .select({ id: member.id, companyId: member.companyId, companyName: company.name, name: member.name, email: member.email, active: member.active, status: member.status, erpUserId: member.erpUserId })
    .from(member)
    .innerJoin(company, eq(company.id, member.companyId))
    .where(and(eq(sql`lower(${member.email})`, target), eq(company.active, true), bypassReadCache()))
    .orderBy(asc(company.createdAt));
  if (!rows.length) return { error: "Not found." };
  const usable = [];
  for (const r of rows) {
    if (mayUse(r) && !(await isAccessRemoved(db, r.email, r.erpUserId)) && (await erpAccountAllows(db, r.id, "may sign in"))) usable.push(r);
  }
  if (!usable.length) return { error: "This person cannot use Connect now, so there is nothing to log in to." };
  const open = new Set((await companyChoices(db, me)).map((c) => c.id));
  const mine = usable.filter((r) => open.has(r.companyId));
  const row = mine.find((r) => r.companyId === me.companyId) ?? mine[0];
  return row ? { row } : { error: "You cannot open this person's companies yourself, so you cannot log in as them." };
}
