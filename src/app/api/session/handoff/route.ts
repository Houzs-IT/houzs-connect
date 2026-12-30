// GET /api/session/handoff?t=<pass>&next=/inbox — arriving on another
// company's address after switching company (CONNECT-0003, app/company-actions.ts).
// The pass (lib/erp-auth.ts signHandoff) lives one minute, works once and names one member
// row; this signs that row in on THIS address and goes on to the page. A bad,
// stale or removed pass lands on the sign-in page instead.

import { NextResponse, type NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { member } from "@/db/schema";
import { handoffIssuedAt, handoffLoginAs, handoffSessionEnd, SESSION_COOKIE, sessionCookieOptions, signSession, verifyHandoff } from "@/lib/erp-auth";
import { loginAsState } from "@/lib/login-as";
import { mayUse, sessionStillValidFor } from "@/lib/member-login";
import { erpAccountAllows, retireSession, spendToken } from "@/lib/session-ends";
import { isAccessRemoved } from "@/lib/team-access";
import { memberActor, recordAuditEvent } from "@/lib/audit-trail";
import { ACCESS_ANSWER_COOKIE } from "@/lib/i18n/dict";

export async function GET(req: NextRequest) {
  // From the address the browser asked for: under `next dev`, req.url carries
  // the server's own hostname (localhost), not hookka.localhost.
  const here = `${req.nextUrl.protocol}//${req.headers.get("host") ?? req.nextUrl.host}`;
  const login = new URL("/login", here);
  const secret = getCloudflareContext().env.SESSION_SECRET;
  const memberId = secret ? await verifyHandoff(req.nextUrl.searchParams.get("t") ?? "", secret) : null;
  if (!secret || !memberId) return NextResponse.redirect(login);

  const db = getDb();
  const m = await db.query.member.findFirst({ columns: { id: true, email: true, name: true, companyId: true, active: true, status: true, erpUserId: true }, where: eq(member.id, memberId) });
  if (!m || !mayUse(m) || (await isAccessRemoved(db, m.email, m.erpUserId).catch(() => true))) return NextResponse.redirect(login);
  // A pass signed before this row's sessions were ended (lib/member-login.ts) is spent.
  const pass = req.nextUrl.searchParams.get("t") ?? "";
  if (!(await sessionStillValidFor(db, m.id, handoffIssuedAt(pass)))) return NextResponse.redirect(login);
  // "Log in as" carried over: the Super Admin behind it is checked instead of the person's own password.
  const loginAs = handoffLoginAs(pass);
  const behind = loginAs ? await loginAsState(db, m, loginAs, handoffIssuedAt(pass)) : null;
  if (behind ? behind.state !== "ok" : !(await erpAccountAllows(db, m.id, handoffIssuedAt(pass)))) return NextResponse.redirect(login);
  // The session carried over keeps the end it had.
  const ends = handoffSessionEnd(pass);
  if (ends === null || ends < Date.now()) return NextResponse.redirect(login);
  // One use: the address (with the pass in it) stays in browser history.
  const first = await spendToken(db, pass, Date.now() + 5 * 60_000).catch((e) => {
    console.error("[handoff] the pass could not be marked used: refused", e);
    return false;
  });
  if (!first) return NextResponse.redirect(login);
  await recordAuditEvent(db, {
    table: "auth",
    recordId: m.id,
    // Never a "sign_in" of the person's own: their lockout and last sign-in are counted from those.
    action: loginAs ? "log_in_as" : "sign_in",
    actor: memberActor(m, "web", behind?.state === "ok" ? behind.by : null),
    detail: { how: "carried over to this company's address", ip: req.headers.get("cf-connecting-ip"), host: req.headers.get("host") },
  });

  // Only a page of this app, never another site.
  const next = req.nextUrl.searchParams.get("next") ?? "";
  // An AI app waiting to be allowed (login/actions.ts): on to its Allow page.
  const mcp = req.nextUrl.searchParams.get("mcp") ?? "";
  const to = /^mcpa_[A-Za-z0-9_-]{10,64}$/.test(mcp) ? `/api/mcp/oauth/authorize?request=${mcp}` : /^\/[a-z-]+$/.test(next) ? next : "/";
  const res = NextResponse.redirect(new URL(to, here));
  await retireSession(db, req.cookies.get(SESSION_COOKIE)?.value, secret);
  res.cookies.set(SESSION_COOKIE, await signSession(m.id, secret, ends, loginAs), sessionCookieOptions(ends));
  if (req.nextUrl.searchParams.get("answer") === "1") res.cookies.set(ACCESS_ANSWER_COOKIE, "1", { path: "/", maxAge: 600, sameSite: "lax", secure: true });
  // The pass rides in the address; keep it out of any page the browser might share.
  res.headers.set("referrer-policy", "no-referrer");
  return res;
}
