import { cache } from "react";
import { cookies } from "next/headers";
import { and, eq } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { member } from "@/db/schema";
import { SESSION_COOKIE, sessionIssuedAt, verifySession } from "@/lib/erp-auth";
import { sessionStillValidFor } from "@/lib/member-login";
import { isAdminRole, mayViewAs } from "@/lib/permissions";
import { isAccessRemoved } from "@/lib/team-access";
import { actAs, memberActor } from "@/lib/audit-trail";
import { actingMember, type ActingMember } from "@/lib/acting-member";

/** Cookie holding the member id an admin is viewing as. Read only on staging. */
export const VIEW_AS_COOKIE = "connect_view_as";

/**
 * The person who actually signed in, resolved from the session cookie (set at
 * ERP login), ignoring "view as". Null when there's no valid session — the
 * (app) layout redirects to /login in that case.
 *
 * Memoised per request with React's `cache()`. A single render calls this from
 * the layout, from `PageChrome`, from the page body and from each streamed
 * section; without memoisation that is one signature verification and one
 * `member` round-trip each time, on the critical path.
 */
export const getSignedInMember = cache(async () => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;

  const { env } = getCloudflareContext();
  const secret = env.SESSION_SECRET;
  if (!secret) return null;

  const memberId = await verifySession(token, secret);
  if (!memberId) return null;

  const db = getDb();
  const m = await db.query.member.findFirst({
    where: eq(member.id, memberId),
    with: { department: true },
  });
  // Company access taken away on the Team page ends a session standing in it.
  if (!m || !m.active) return null;
  // A sign-in rule changed for this row since the session was signed (its
  // login_system marker, lib/member-login.ts): signed out.
  // Fails closed: a cut-off that cannot be read ends the session.
  if (!(await sessionStillValidFor(db, m.id, sessionIssuedAt(token)))) return null;
  // Access removed on the Team page: signed out everywhere, not just at the next sign-in.
  if (await isAccessRemoved(db, m.email)) return null;
  // Audit trail: every write of this request is stamped with this person
  // (the real signer, also while viewing as someone else on staging).
  await actAs(db, memberActor(m));
  return m;
});

type Member = NonNullable<Awaited<ReturnType<typeof getSignedInMember>>>;

/**
 * Who `real` is viewing as, or null. Never on production, never for a non-admin,
 * and only an active member of real's company who is not above real's rank and
 * whose access was not removed: the cookie is re-checked on every request.
 */
async function viewAsTarget(real: Member): Promise<Member | null> {
  if (getCloudflareContext().env.CONNECT_STAGING !== "1" || !isAdminRole(real.role)) return null;
  const id = (await cookies()).get(VIEW_AS_COOKIE)?.value;
  if (!id || id === real.id) return null;
  const db = getDb();
  const m = await db.query.member.findFirst({
    where: and(eq(member.id, id), eq(member.companyId, real.companyId)),
    with: { department: true },
  });
  if (!m || !m.active || !mayViewAs(real.role, m.role)) return null;
  return (await isAccessRemoved(db, m.email)) ? null : m;
}

/**
 * The member a cookie session acts as: the signed-in member, or on staging the
 * person an admin chose to "view as" from the banner (app/view-as-actions.ts).
 * Every page, menu and permission check reads this, so viewing as a driver
 * shows exactly what that driver gets.
 */
const sessionMember = cache(async () => {
  const real = await getSignedInMember();
  if (!real) return null;
  return (await viewAsTarget(real)) ?? real;
});

/**
 * A confirmed AI Connector action (lib/acting-member.ts): the member who
 * confirmed it, with the same checks a cookie gets (active, access not
 * removed). Never memoised: it is read once per confirmed action.
 */
async function actingAs(a: ActingMember) {
  const db = getDb();
  const m = await db.query.member.findFirst({
    where: eq(member.id, a.memberId),
    with: { department: true },
  });
  if (!m || !m.active) return null;
  if (await isAccessRemoved(db, m.email)) return null;
  // Audit trail: the person, through the connector.
  await actAs(db, memberActor(m, a.via));
  return m;
}

/**
 * The member the app acts as. Inside a confirmed AI Connector action it is the
 * person who confirmed it (checked before the cookie, and outside the
 * per-request memo, so a cookie-less answer can never stand in for them or the
 * reverse); otherwise the cookie session, with staging's "view as".
 */
export async function getCurrentMember() {
  const acting = actingMember();
  if (acting) return actingAs(acting);
  return sessionMember();
}

export type CurrentMember = NonNullable<Awaited<ReturnType<typeof getCurrentMember>>>;
