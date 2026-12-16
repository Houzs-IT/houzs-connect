"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { and, asc, eq, sql } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { isAccessRemoved, roleOverride } from "@/lib/team-access";
import { getDb } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { verifyTurnstile } from "@/lib/turnstile";
import { company, member } from "@/db/schema";
import { brandForCompany, brandForHost, companyOrigin, pickLoginRow } from "@/lib/company-brand";
import { askErp, configuredErps, OTHER_ERPS, type OtherErp } from "@/lib/erp-logins";
import { loginOrder, noCompanyFor, rowsForSystem, type LoginSystem } from "@/lib/login-erp";
import { memberLogins } from "@/lib/member-login";
import { MCP_RETURN_COOKIE } from "@/lib/mcp/core";
import { actAs, recordAuditEvent } from "@/lib/audit-trail";
import { getCurrentMember } from "@/lib/current-member";
import {
  challengeTag,
  CODE_MAX_PER_CHALLENGE,
  houzsCodeStep,
  houzsPasswordStep,
  isIpLockedOut,
  isLockedOut,
  recentFailedFromIp,
  recentFailedSignIns,
  reserveAttempt,
  TOO_MANY_ATTEMPTS,
  TOO_MANY_CODES,
  WRONG_CODE_REASON,
  type HouzsStep,
} from "@/lib/houzs-login";
import { turnstileRefusal } from "@/lib/turnstile";
import {
  roleFromErp,
  sessionIssuedAt,
  signHandoff,
  signSession,
  SESSION_COOKIE,
  SESSION_COOKIE_OPTIONS,
  SESSION_TTL_MS,
} from "@/lib/erp-auth";
import { endAllSessionsOf, revokeToken } from "@/lib/session-revoke";

/** Audit trail: a refused sign-in, by the email typed (never the password or code). */
async function signInRefused(db: ReturnType<typeof getDb>, email: string, reason: string, system?: string, extra?: Record<string, string>): Promise<void> {
  const h = await headers();
  await recordAuditEvent(db, {
    table: "auth",
    recordId: email || null,
    action: "sign_in_failed",
    actor: { kind: "system", email: email || null, via: "web" },
    detail: { ...extra, reason, system: system ?? null, ip: h.get("cf-connecting-ip"), host: h.get("host") },
  });
}

/** A Houzs step that ends the sign-in here (lockout, expired challenge, secret not openable, directory down). */
async function houzsStopped(db: ReturnType<typeof getDb>, a: HouzsStep): Promise<LoginState> {
  // Most likely the `houzs_connect` role lacks SELECT on public.users yet.
  if (a.kind === "directoryDown") return { error: "Cannot reach the staff directory. Ask IT to grant access." };
  if (a.kind !== "stopped") return { error: "Enter your email and password again." };
  // A lockout refusal is recorded as its own action, so refusing does not extend the lockout.
  if (a.message === TOO_MANY_ATTEMPTS) await signInBlocked(db, a.email ?? "");
  else if (a.reason) await signInRefused(db, a.email ?? "", a.reason, "houzs");
  return { error: a.message };
}

/** Audit trail: a sign-in refused by the lockout. Not a "sign_in_failed", so it never counts toward it. */
async function signInBlocked(db: ReturnType<typeof getDb>, email: string): Promise<void> {
  const h = await headers();
  await recordAuditEvent(db, {
    table: "auth",
    recordId: email || null,
    action: "sign_in_blocked",
    actor: { kind: "system", email: email || null, via: "web" },
    detail: { reason: "too many failed sign-ins", ip: h.get("cf-connecting-ip"), host: h.get("host") },
  });
}

type LoginState = {
  error?: string;
  /** The ERP wants its two-step code: the next submit carries the code and this challenge. */
  twoStep?: { system: OtherErp | "houzs"; systemName: string; challenge: string };
  /** Signed in, on another company's address: the browser goes here (LoginView). */
  go?: string;
};

/** Who the password belongs to. houzs carries the Houzs ERP role, which its synced rows follow. */
type Verified = { email: string; name: string; houzs: { roleName: string | null } | null };

/**
 * Log in with a Houzs ERP, Hookka ERP or Conts ERP account (CONNECT-0003).
 * Houzs accounts are checked in the shared database with the ERP's own lockout
 * and two-step code (lib/houzs-login.ts); Hookka and Conts are asked
 * (lib/erp-logins.ts), the web address's own ERP first, with their two-step code
 * when the account has one. Too many failed tries from one address stops any
 * account's sign-in for 15 minutes before a password is checked. Then sign in as one of the person's active member
 * rows: the web address's company when they hold it, otherwise their first.
 * Holding no company means no way in.
 */
export async function login(
  prev: LoginState,
  formData: FormData
): Promise<LoginState> {
  const { env } = getCloudflareContext();
  const secret = env.SESSION_SECRET;
  if (!secret) return { error: "Login is not configured yet (missing SESSION_SECRET)." };

  const db = getDb();
  const host = (await headers()).get("host");
  let who: Verified | null = null;
  /** The ERP that checked the password: it decides which companies this sign-in may open. */
  let verifiedBy: LoginSystem | null = null;

  const challenge = String(formData.get("challenge") ?? "");
  const system = String(formData.get("system") ?? "") as OtherErp | "houzs";
  const ip = (await headers()).get("cf-connecting-ip");
  if (challenge && system === "houzs") {
    // The Houzs code step (lib/houzs-login.ts): Connect's own signed proof of the password, then the ERP's TOTP.
    const code = String(formData.get("code") ?? "").trim();
    if (!code) return { error: "Enter the code from your authenticator app.", twoStep: prev.twoStep };
    const a = await houzsCodeStep(db, { challenge, code, ip }, secret, env.TOTP_ENCRYPTION_KEY);
    if (a.kind === "ok") {
      who = { email: a.who.email, name: a.who.name, houzs: { roleName: a.who.roleName } };
      verifiedBy = "houzs";
    }
    else if (a.kind === "wrongCode") {
      // Tagged with the challenge, so each sign-in gets CODE_MAX_PER_CHALLENGE tries (lib/houzs-login.ts).
      await signInRefused(db, a.email, WRONG_CODE_REASON, "houzs", { challenge: a.tag });
      return { error: a.message, twoStep: prev.twoStep };
    } else return houzsStopped(db, a);
  } else if (challenge) {
    // The code step. The challenge is the ERP's own proof of the password.
    if (system === "houzs" || !(system in OTHER_ERPS)) return { error: "Enter your email and password again." };
    const code = String(formData.get("code") ?? "").trim();
    if (!code) return { error: "Enter the code from your authenticator app.", twoStep: prev.twoStep };
    // Connect's own cap on this step (security audit 2026-12-15, CN-15): each
    // challenge gets CODE_MAX_PER_CHALLENGE codes passed on to the ERP, and an
    // address that keeps failing is stopped, as on the password step.
    const tag = await challengeTag(challenge);
    if (isIpLockedOut(await recentFailedFromIp(db, ip))) {
      await signInBlocked(db, "");
      return { error: TOO_MANY_ATTEMPTS };
    }
    if (!(await reserveAttempt(db, `x:${system}:${tag}`, CODE_MAX_PER_CHALLENGE))) {
      await signInRefused(db, "", "too many wrong two-step codes", system, { challenge: tag });
      return { error: TOO_MANY_CODES };
    }
    const a = await askErp(env, system, { challenge, code });
    if (a.kind === "ok") {
      who = { email: a.email, name: a.name, houzs: null };
      verifiedBy = system;
    } else if (a.kind === "wrong") {
      await signInRefused(db, "", WRONG_CODE_REASON, system, { challenge: tag });
      return { error: a.message || "That code is not right.", twoStep: prev.twoStep };
    }
    else if (a.kind === "stopped") return { error: a.message };
    else return { error: `Cannot reach ${OTHER_ERPS[system].name} right now. Try again in a moment.`, twoStep: prev.twoStep };
  } else {
    // Bot check (Cloudflare Turnstile) on the email/password step. Enforced
    // when the secret is set on the Worker; with TURNSTILE_REQUIRED=1 a missing
    // secret refuses every sign-in instead of quietly skipping the check
    // (security audit 2026-12-15, CN-15). The code step above carries no token.
    const notConfigured = turnstileRefusal(env.TURNSTILE_SECRET_KEY, env.TURNSTILE_REQUIRED);
    if (notConfigured) return { error: notConfigured };
    if (env.TURNSTILE_SECRET_KEY) {
      const ok = await verifyTurnstile(
        env.TURNSTILE_SECRET_KEY,
        String(formData.get("cf-turnstile-response") ?? ""),
        (await headers()).get("cf-connecting-ip")
      );
      if (!ok) return { error: "Verification failed. Please try again." };
    }
    const email = String(formData.get("email") ?? "").trim().toLowerCase();
    const password = String(formData.get("password") ?? "");
    if (!email || !password) return { error: "Enter your email and password." };

    // One address failing across many accounts (a password spray) is stopped too (CN-15).
    if (isIpLockedOut(await recentFailedFromIp(db, ip))) {
      await signInBlocked(db, email);
      return { error: TOO_MANY_ATTEMPTS };
    }

    // Too many failed tries stop every account's sign-in before any ERP is asked.
    if (isLockedOut(await recentFailedSignIns(db, email, ip))) {
      await signInBlocked(db, email);
      return { error: TOO_MANY_ATTEMPTS };
    }

    // Each ERP vouches only for its own companies (lib/login-erp.ts). The Houzs ERP
    // checks its lockout, password and two-step code (lib/houzs-login.ts); an active
    // Houzs account's wrong password ends here. Hookka and Conts are asked
    // (lib/erp-logins.ts) — first on their own address; a wrong password there moves on.
    let unreachable: OtherErp | null = null;
    for (const k of loginOrder(brandForHost(host).key, configuredErps(env))) {
      if (k === "houzs") {
        const h = await houzsPasswordStep(db, { email, password, ip }, secret);
        if (h.kind === "ok") {
          who = { email, name: h.who.name, houzs: { roleName: h.who.roleName } };
          verifiedBy = "houzs";
          break;
        }
        if (h.kind === "twoStep") return { twoStep: { system: "houzs", systemName: "Houzs ERP", challenge: h.challenge } };
        if (h.kind === "wrongPassword") {
          await signInRefused(db, email, "wrong email or password", "houzs");
          return { error: "Wrong email or password." };
        }
        if (h.kind !== "notHouzs") return houzsStopped(db, h);
        continue;
      }
      const a = await askErp(env, k, { email, password });
      if (a.kind === "ok") {
        who = { email: a.email, name: a.name, houzs: null };
        verifiedBy = k;
        break;
      }
      if (a.kind === "twoStep") return { twoStep: { system: k, systemName: OTHER_ERPS[k].name, challenge: a.challenge } };
      if (a.kind === "stopped") return { error: a.message };
      if (a.kind === "unreachable") unreachable ??= k;
    }
    if (!who) {
      await signInRefused(db, email, unreachable ? "wrong email or password, or an ERP unreachable" : "wrong email or password");
      return {
        error: unreachable
          ? `Wrong email or password, or ${OTHER_ERPS[unreachable].name} could not be reached. Try again in a moment.`
          : "Wrong email or password.",
      };
    }
  }
  if (!who || !verifiedBy) return { error: "Enter your email and password again." };
  const { email } = who;

  // Signing in never grants a company: member rows come from the ERP sync
  // (src/lib/sync/erp-org.ts) or a Super Admin on the Team page. member.email is
  // not globally unique (the same person recurs once per company).
  // Connect's own decisions (lib/team-access.ts): access removed here, or a
  // role an admin picked here instead of the one the ERP maps to.
  if (await isAccessRemoved(db, email)) {
    await signInRefused(db, email, "access removed");
    return { error: "Your access to Houzs Connect was removed. Ask an admin to restore it." };
  }
  const found = await db
    .select({ id: member.id, erpUserId: member.erpUserId, companyName: company.name, companyCode: company.code, companyId: member.companyId })
    .from(member)
    .innerJoin(company, eq(company.id, member.companyId))
    // Fresh (db/fresh.ts): access given or taken a moment ago must count now.
    .where(and(sql`lower(${member.email}) = ${email}`, eq(member.active, true), eq(company.active, true), bypassReadCache()))
    .orderBy(asc(company.createdAt));
  // Each row's marker (lib/member-login.ts): a Hookka / Conts row a Super Admin marked "houzs".
  const marks = await memberLogins(db, found.map((r) => r.id));
  const all = found.map((r) => ({ ...r, loginSystem: marks.get(r.id)?.loginSystem ?? null }));
  // Only the rows the ERP that checked the password opens (review of #277, M3; owner decision 2026-12-16).
  const m = pickLoginRow(rowsForSystem(all, verifiedBy), host);
  if (!m) {
    await signInRefused(db, email, all.length ? `no company of ${verifiedBy}` : "no company access", verifiedBy);
    return { error: all.length ? noCompanyFor(verifiedBy) : "Your account has no company access in Connect yet. Ask a Super Admin." };
  }
  await actAs(db, { kind: "member", memberId: m.id, name: who.name, email, companyId: m.companyId, via: "web" });

  // A row synced from the Houzs ERP follows it. A manual grant keeps the role set on it.
  if (who.houzs && m.erpUserId != null) {
    const override = await roleOverride(db, email);
    const role = (override ?? roleFromErp(who.houzs.roleName)) as ReturnType<typeof roleFromErp>;
    await db
      .update(member)
      .set({
        name: who.name,
        // SUPER_ADMIN is granted in Connect, not the ERP — signing in keeps it.
        role: sql`case when ${member.role}::text = 'SUPER_ADMIN' then ${member.role} else ${role}::"connect"."Role" end`,
        title: who.houzs.roleName ?? null,
      })
      .where(eq(member.id, m.id));
  }

  const h = await headers();
  await recordAuditEvent(db, {
    table: "auth",
    recordId: m.id,
    action: "sign_in",
    detail: { company: m.companyName, ip: h.get("cf-connecting-ip"), host: h.get("host"), system: verifiedBy },
  });

  // Landed in a company with its own address (say, signed in on Houzs's with only
  // Hookka): move there, carrying the session over.
  const origin = companyOrigin(brandForCompany(m.companyName).key, host, env.COMPANY_DOMAINS_LIVE === "1");
  // Returned rather than redirected: an action's redirect to another address is
  // followed in the background and the page never moves.
  if (origin) return { go: `${origin}/api/session/handoff?t=${encodeURIComponent(await signHandoff(m.id, secret))}&next=%2Finbox` };

  const token = await signSession(m.id, secret);
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, SESSION_COOKIE_OPTIONS);
  // Signed in to approve an AI app (AI Connector, api/mcp/oauth/authorize): back to its Allow page.
  const mcpReturn = jar.get(MCP_RETURN_COOKIE)?.value ?? "";
  if (mcpReturn) {
    jar.delete(MCP_RETURN_COOKIE);
    if (/^mcpa_[A-Za-z0-9_-]{10,64}$/.test(mcpReturn)) redirect(`/api/mcp/oauth/authorize?request=${mcpReturn}`);
  }
  redirect("/inbox");
}

export async function logout() {
  const me = await getCurrentMember();
  if (me) await recordAuditEvent(getDb(), { table: "auth", recordId: me.id, action: "sign_out" });
  const jar = await cookies();
  await spendSessionCookie(jar.get(SESSION_COOKIE)?.value);
  jar.delete(SESSION_COOKIE);
  redirect("/login");
}

/** The signed-out token stops working everywhere a copy of it is (security audit 2026-12-15, CN-13). */
async function spendSessionCookie(token: string | undefined): Promise<void> {
  if (!token) return;
  const issued = sessionIssuedAt(token);
  if (issued == null) return;
  try {
    await revokeToken(getDb(), token, issued + SESSION_TTL_MS);
  } catch (e) {
    console.error("[logout] the session could not be ended on the server; the cookie is still deleted", e);
  }
}

/**
 * Sign out on every device: every session of this person, on every company
 * row, signed until now stops working (CN-13). Their AI Connector stays connected.
 */
export async function logoutEverywhere() {
  const me = await getCurrentMember();
  const jar = await cookies();
  if (me) {
    const db = getDb();
    await endAllSessionsOf(db, me.email);
    await recordAuditEvent(db, { table: "auth", recordId: me.id, action: "sign_out", detail: { everywhere: true } });
  }
  await spendSessionCookie(jar.get(SESSION_COOKIE)?.value);
  jar.delete(SESSION_COOKIE);
  redirect("/login");
}
