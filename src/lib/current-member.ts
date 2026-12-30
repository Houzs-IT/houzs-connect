import { cache } from "react";
import { cookies } from "next/headers";
import { eq } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { member } from "@/db/schema";
import { SESSION_COOKIE, sessionExpiresAt, sessionIssuedAt, sessionLoginAs, verifySession } from "@/lib/erp-auth";
import { loginAsState } from "@/lib/login-as";
import { mayUse, sessionStateFor } from "@/lib/member-login";
import { erpAccountAllows, erpAccountState, tokenState } from "@/lib/session-ends";
import { isAccessRemoved } from "@/lib/team-access";
import { actAs, memberActor } from "@/lib/audit-trail";
import { actingMember, type ActingMember } from "@/lib/acting-member";
import { isReviewCompany, isReviewEmail } from "@/lib/store-review";

/**
 * The signed-in member, resolved from the session cookie (set at ERP login).
 * Returns null when there's no valid session — the (app) layout redirects to
 * /login in that case, so authenticated pages always receive a real member.
 *
 * Memoised per request with React's `cache()`. A single render calls this from
 * the layout, from `PageChrome`, from the page body and from each streamed
 * section; without memoisation that is one signature verification and one
 * `member` round-trip each time, on the critical path.
 */
const trouble = cache(() => ({ unread: false }));

/** Nobody signed in, because a check could not be read just now: "try again", never "sign in again". Ask after getCurrentMember(). */
export const sessionUnread = (): boolean => trouble().unread;

const sessionMember = cache(async () => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;

  const { env } = getCloudflareContext();
  const secret = env.SESSION_SECRET;
  if (!secret) return null;

  const memberId = await verifySession(token, secret);
  if (!memberId) return null;

  const db = getDb();
  // Signed out: this session is over wherever a copy of it is.
  const unread = () => {
    trouble().unread = true;
    return null;
  };
  const spent = await tokenState(db, token);
  if (spent !== "open") return spent === "unknown" ? unread() : null;
  const m = await db.query.member.findFirst({
    where: eq(member.id, memberId),
    with: { department: true },
  });
  // Company access taken away on the Team page, or switched off in their ERP, ends a session standing in it.
  if (!m || !mayUse(m)) return null;
  // The store review account stands in the demo company only (lib/store-review.ts).
  if (isReviewEmail(m.email) && !(await isReviewCompany(db, m.companyId))) return null;
  // Signed out everywhere since the session was signed, or the row was taken over by
  // another ERP's password (lib/member-login.ts): signed out.
  // Fails closed: a cut-off that cannot be read ends the session.
  const cutOff = await sessionStateFor(db, m.id, sessionIssuedAt(token));
  if (cutOff !== "ok") return cutOff === "unknown" ? unread() : null;
  // "Log in as": everything about the Super Admin behind it, in place of the person's own password.
  const loginAs = sessionLoginAs(token);
  if (loginAs) {
    const behind = await loginAsState(db, m, loginAs, sessionIssuedAt(token));
    if (behind.state !== "ok") return behind.state === "unknown" ? unread() : null;
    if (await isAccessRemoved(db, m.email, m.erpUserId)) return null;
    // Audit trail: written as this person, with the Super Admin's name beside it.
    await actAs(db, memberActor(m, "web", behind.by));
    return { ...m, loginAs: { ...behind.by, endsAtMs: sessionExpiresAt(token) ?? 0 } };
  }
  // The ERP account behind it: still active, password not changed since (lib/session-ends.ts).
  const account = await erpAccountState(db, m.id, sessionIssuedAt(token));
  if (account !== "ok") return account === "unknown" ? unread() : null;
  // Access removed on the Team page: signed out everywhere, not just at the next sign-in.
  if (await isAccessRemoved(db, m.email, m.erpUserId)) return null;
  // Audit trail: every write of this request is stamped with this person.
  await actAs(db, memberActor(m));
  // The store review account is never more than an agent, whatever its row says: no admin, never Super Admin.
  return { ...m, role: isReviewEmail(m.email) ? ("AGENT" as const) : m.role, loginAs: null };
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
  // The store review account has no AI Connector (lib/store-review.ts).
  if (!m || !mayUse(m) || isReviewEmail(m.email)) return null;
  if (await isAccessRemoved(db, m.email, m.erpUserId)) return null;
  // The ERP account behind them must be active now (the token or session that confirmed was checked when it was used).
  if (!(await erpAccountAllows(db, m.id, "now"))) return null;
  // Audit trail: the person, through the connector.
  await actAs(db, memberActor(m, a.via));
  return { ...m, loginAs: null };
}

/**
 * The signed-in member. Inside a confirmed AI Connector action it is the person
 * who confirmed it (checked before the cookie, and outside the per-request
 * memo, so a cookie-less answer can never stand in for them or the reverse).
 */
export async function getCurrentMember() {
  const acting = actingMember();
  if (acting) return actingAs(acting);
  return sessionMember();
}

/**
 * getCurrentMember() for actions and routes the store review account has no use
 * for (lib/store-review.ts): to them it is nobody. Everyone else is unchanged.
 */
export async function getStaffMember() {
  const me = await getCurrentMember();
  return me && isReviewEmail(me.email) ? null : me;
}

export type CurrentMember = NonNullable<Awaited<ReturnType<typeof getCurrentMember>>>;
