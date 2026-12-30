"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { and, asc, eq, sql, inArray } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { isAccessRemoved, roleOverride } from "@/lib/team-access";
import { getDb } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { verifyTurnstile } from "@/lib/turnstile";
import { company, member } from "@/db/schema";
import { brandForCompany, brandForHost, companyOrigin, pickLoginRow } from "@/lib/company-brand";
import { requestAnswer, type RequestAnswer } from "@/lib/access-requests";
import { ACCESS_ANSWER_COOKIE } from "@/lib/i18n/dict";
import { askErp, configuredErps, OTHER_ERPS, type OtherErp } from "@/lib/erp-logins";
import { loginOrder, noCompanyFor, rowsForSystem, type LoginSystem } from "@/lib/login-erp";
import { claimRow, houzsAccounts } from "@/lib/member-login";
import { isReviewEmail, reviewRows } from "@/lib/store-review";
import { erpAccountState, retireSession, spendToken } from "@/lib/session-ends";
import { MCP_RETURN_COOKIE } from "@/lib/mcp/core";
import { actAs, recordAuditEvent } from "@/lib/audit-trail";
import { getCurrentMember } from "@/lib/current-member";
import {
  challengeTag,
  CHOOSE_NEW_PASSWORD,
  CODE_MAX_PER_CHALLENGE,
  houzsCodeStep,
  houzsPasswordStep,
  isIpLockedOut,
  isLockedOut,
  recentFailedFromIp,
  recentFailedSignIns,
  givePasswordTryBack,
  reserveAttempt,
  takePasswordTry,
  TOO_MANY_ATTEMPTS,
  TOO_MANY_CODES,
  WRONG_CODE_REASON,
  type HouzsStep,
} from "@/lib/houzs-login";
import {
  roleFromErp,
  signHandoff,
  signSession,
  verifySession,
  SESSION_COOKIE,
  sessionCookieOptions,
  sessionExpiresAt,
  sessionTtl,
} from "@/lib/erp-auth";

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
  // Nothing they typed was wrong: it must not count towards the lock-out.
  else if (a.message === CHOOSE_NEW_PASSWORD) await signInBlocked(db, a.email ?? "", a.reason ?? undefined);
  else if (a.reason) await signInRefused(db, a.email ?? "", a.reason, "houzs");
  return { error: a.message };
}

/** Audit trail: a sign-in refused by the lockout, or until a new password is chosen in the ERP. Not a "sign_in_failed", so it never counts toward it. */
async function signInBlocked(db: ReturnType<typeof getDb>, email: string, reason = "too many failed sign-ins"): Promise<void> {
  const h = await headers();
  await recordAuditEvent(db, {
    table: "auth",
    recordId: email || null,
    action: "sign_in_blocked",
    actor: { kind: "system", email: email || null, via: "web" },
    detail: { reason, ip: h.get("cf-connecting-ip"), host: h.get("host") },
  });
}

const NO_ACCESS = "Your account has no access to Connect yet. Request access below, or ask an admin to press Sync from ERP on the Team page.";

const UNREAD = "Your access could not be checked just now. Try again in a moment.";

type LoginState = {
  error?: string;
  canRequest?: { email: string; name: string };
  /** The ERP wants its two-step code: the next submit carries the code and this challenge. */
  twoStep?: { system: OtherErp | "houzs"; systemName: string; challenge: string };
  /** Signed in, on another company's address: the browser goes here (LoginView). */
  go?: string;
  /** Where their access request stands, shown with or instead of the error. */
  answer?: RequestAnswer;
};

/** Who the password belongs to. houzs carries the Houzs ERP role, which its synced rows follow. */
type Verified = { email: string; name: string; houzs: { id: number; roleName: string | null } | null };

/**
 * Log in with a Houzs ERP, Hookka ERP or Conts ERP account (CONNECT-0003).
 * Houzs accounts are checked in the shared database with the ERP's own lockout
 * and two-step code (lib/houzs-login.ts); Hookka and Conts are asked
 * (lib/erp-logins.ts) only when the email has no active Houzs account, with their
 * two-step code when the account has one. Too many failed tries from one address stops any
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
  if (!secret) return { error: "Sign-in is not set up yet. Ask IT." };

  const db = getDb();
  const host = (await headers()).get("host");
  let who: Verified | null = null;
  /** The ERP that checked the password: it decides which companies this sign-in may open. */
  let verifiedBy: LoginSystem | null = null;

  const challenge = String(formData.get("challenge") ?? "");
  const system = String(formData.get("system") ?? "") as OtherErp | "houzs";
  const ip = (await headers()).get("cf-connecting-ip");
  // One address that keeps failing is stopped at every step (lib/houzs-login.ts).
  if (isIpLockedOut(await recentFailedFromIp(db, ip))) {
    await signInBlocked(db, String(formData.get("email") ?? "").trim().toLowerCase(), "too many failed sign-ins from one address");
    return { error: TOO_MANY_ATTEMPTS };
  }
  if (challenge && system === "houzs") {
    // The Houzs code step (lib/houzs-login.ts): Connect's own signed proof of the password, then the ERP's TOTP.
    const code = String(formData.get("code") ?? "").trim();
    if (!code) return { error: "Enter the code from your authenticator app.", twoStep: prev.twoStep };
    const a = await houzsCodeStep(db, { challenge, code, ip }, secret, env.TOTP_ENCRYPTION_KEY);
    if (a.kind === "ok") {
      who = { email: a.who.email, name: a.who.name, houzs: { id: a.who.id, roleName: a.who.roleName } };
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
    // Each sign-in gets the same number of codes as a Houzs one before the ERP is asked no more.
    const tag = await challengeTag(challenge);
    if (!(await reserveAttempt(db, `x:${system}:${tag}`, CODE_MAX_PER_CHALLENGE))) {
      await signInRefused(db, "", "too many wrong codes for one sign-in", system, { challenge: tag });
      return { error: TOO_MANY_CODES };
    }
    const a = await askErp(env, system, { challenge, code }, ip);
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
    // Bot check (Cloudflare Turnstile) on the email/password step. Enforced only
    // when the secret is set on the Worker; the code step above carries no token.
    if (env.TURNSTILE_SECRET_KEY) {
      const ok = await verifyTurnstile(
        env.TURNSTILE_SECRET_KEY,
        String(formData.get("cf-turnstile-response") ?? ""),
        (await headers()).get("cf-connecting-ip")
      );
      if (!ok) {
        // No token at all: the box had not finished, which is not a failed check.
        return { error: formData.get("cf-turnstile-response") ? "Verification failed. Please try again." : "The security check was not ready yet. Wait for it to finish, then press Sign In again." };
      }
    }
    const email = String(formData.get("email") ?? "").trim().toLowerCase();
    const password = String(formData.get("password") ?? "");
    if (!email || !password) return { error: "Enter your email and password." };

    // Too many failed tries stop every account's sign-in before any ERP is asked.
    if (isLockedOut(await recentFailedSignIns(db, email, ip))) {
      await signInBlocked(db, email);
      return { error: TOO_MANY_ATTEMPTS };
    }

    const tried = await takePasswordTry(db, email, ip);
    if (tried === "unread") return { error: UNREAD };
    if (tried === "stop") {
      await signInBlocked(db, email);
      return { error: TOO_MANY_ATTEMPTS };
    }
    const giveBack = () => givePasswordTryBack(db, email, ip);

    // Who has an active Houzs ERP account signs in with it and nothing else; everybody
    // else with their own company's ERP (lib/login-erp.ts). So the Houzs ERP goes first:
    // its lockout, password and two-step code (lib/houzs-login.ts), and an active Houzs
    // account's wrong password ends here. Then Hookka and Conts are asked
    // (lib/erp-logins.ts); a wrong password at one moves on to the other.
    let unreachable: OtherErp | null = null;
    for (const k of loginOrder(brandForHost(host).key, configuredErps(env))) {
      if (k === "houzs") {
        const h = await houzsPasswordStep(db, { email, password, ip }, secret);
        if (h.kind === "ok") {
          who = { email, name: h.who.name, houzs: { id: h.who.id, roleName: h.who.roleName } };
          verifiedBy = "houzs";
          await giveBack();
          break;
        }
        if (h.kind === "twoStep") await giveBack();
        if (h.kind === "twoStep") return { twoStep: { system: "houzs", systemName: "Houzs ERP", challenge: h.challenge } };
        if (h.kind === "wrongPassword") {
          await signInRefused(db, email, "wrong email or password", "houzs");
          return { error: "Wrong email or password." };
        }
        if (h.kind !== "notHouzs") {
          await giveBack();
          return houzsStopped(db, h);
        }
        continue;
      }
      const a = await askErp(env, k, { email, password }, ip);
      if (a.kind === "ok") {
        who = { email: a.email, name: a.name, houzs: null };
        verifiedBy = k;
        await giveBack();
        break;
      }
      if (a.kind === "twoStep") await giveBack();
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
  const unread = { error: UNREAD };
  const removed = await isAccessRemoved(db, email, null).catch(() => null);
  if (removed === null) return unread;
  // Not read: the sign-in answers as it would without a request.
  const asked = () => requestAnswer(db, email).catch(() => null);
  const told = (a: RequestAnswer): RequestAnswer => ({ status: a.status, reason: a.reason });
  const refuseRemoved = async () => {
    await signInRefused(db, email, "access removed");
    const a = await asked();
    if (a?.afterRemoval && a.status !== "approved") return { answer: told(a) };
    return { error: "Your access to Houzs Connect was removed. Ask an admin to restore it." };
  };
  if (removed) return refuseRemoved();
  const found = await db
    .select({ id: member.id, erpUserId: member.erpUserId, companyName: company.name, companyCode: company.code, companyId: member.companyId, status: member.status })
    .from(member)
    .innerJoin(company, eq(company.id, member.companyId))
    // Fresh (db/fresh.ts): access given or taken a moment ago must count now.
    // By address, and for a Houzs account by its ERP person number too: an address changed
    // in the ERP reaches Connect only with the next copy.
    .where(and(who.houzs ? sql`(lower(${member.email}) = ${email} or ${member.erpUserId} = ${who.houzs.id}::int)` : sql`lower(${member.email}) = ${email}`, eq(member.active, true), eq(company.active, true), bypassReadCache()))
    .orderBy(asc(company.createdAt));
  // The rows a Houzs ERP account opens (lib/member-login.ts): all of them, when the person has one.
  const accounts = await houzsAccounts(db, found.map((r) => r.id));
  if (accounts.failed) return unread;
  // The store review account lands in the demo company and nowhere else (lib/store-review.ts).
  const all = reviewRows(email, found.map((r) => ({ ...r, houzsAccount: accounts.has(r.id) })));
  // Only the rows the ERP that checked the password opens (review of #277, M3; owner decision 2026-12-30).
  const opened = rowsForSystem(all, verifiedBy);
  const m = pickLoginRow(opened, host);
  if (!m) {
    await signInRefused(db, email, all.length ? `no company of ${verifiedBy}` : "no company access", verifiedBy);
    const a = await asked();
    if (all.length) return { error: noCompanyFor(verifiedBy), ...(a && (a.status === "waiting" || a.news) ? { answer: told(a) } : {}) };
    // The password was right and there is nothing of theirs here: the answer to their request, or the form.
    if (a?.status === "waiting") return { answer: told(a) };
    const canRequest = { email, name: who.name };
    if (a?.status === "refused") return { answer: told(a), canRequest };
    return { error: NO_ACCESS, canRequest };
  }
  // Removed under an address the ERP has since changed.
  const removedBefore = await isAccessRemoved(db, email, m.erpUserId).catch(() => null);
  if (removedBefore === null) return unread;
  if (removedBefore) return refuseRemoved();
  // Notices a password changed since the last visit BEFORE the new session is signed,
  // so the sessions from before it end and this one stands (lib/session-ends.ts).
  // First the row is this ERP's: sessions another ERP's password signed there end (lib/member-login.ts).
  const claimed = await claimRow(db, m.id, verifiedBy).then(
    () => true,
    (e) => {
      console.error("[login] the row could not be taken over: not signed in", e);
      return false;
    }
  );
  if (!claimed) return unread;
  const account = await erpAccountState(db, m.id, "now");
  if (account !== "ok") {
    // Not a wrong password when it only could not be read: that must not count towards the lock-out.
    if (account === "ended") await signInRefused(db, email, "ERP account not active", verifiedBy);
    return { error: "Your ERP account could not be checked. Try again in a moment, or ask an admin." };
  }
  await actAs(db, { kind: "member", memberId: m.id, name: who.name, email, companyId: m.companyId, via: "web" });
  // Their ERP has just let them in, so a row it had switched off is on again.
  const off = opened.filter((r) => r.status === "disabled").map((r) => r.id);
  if (off.length) await db.update(member).set({ status: "active" }).where(inArray(member.id, off));

  // A row synced from the Houzs ERP follows it. A manual grant keeps the role set on it.
  // Never for the store review account: its ERP account has no role, which would make it read only.
  if (who.houzs && m.erpUserId != null && !isReviewEmail(email)) {
    // Not read: never write the ERP's role over one an admin picked here.
    const override = await roleOverride(db, email, m.erpUserId).catch(() => undefined);
    if (override === undefined) return unread;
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

  // Read before this sign-in is recorded: an answer is new until the first sign-in after it.
  const answered = await asked();
  const news = !!answered?.news && answered.status !== "waiting";

  const h = await headers();
  await recordAuditEvent(db, {
    table: "auth",
    recordId: m.id,
    action: "sign_in",
    detail: { company: m.companyName, ip: h.get("cf-connecting-ip"), host: h.get("host"), system: verifiedBy },
  });

  // Landed in a company with its own address (say, signed in on Houzs's with only
  // Hookka): move there, carrying the session over.
  // Never from inside the phone app: it shows its own address only, and would open
  // the other one in the phone's browser, leaving itself on the sign-in page.
  const origin = formData.get("app") === "1" ? null : companyOrigin(brandForCompany(m.companyName).key, host, env.COMPANY_DOMAINS_LIVE === "1");
  // "Remember me" (LoginView): the field is there only where the box was shown, and the two-step code form sends it too.
  const remember = formData.get("remember");
  const ends = Date.now() + sessionTtl(remember === null ? null : String(remember));
  // Returned rather than redirected: an action's redirect to another address is
  // followed in the background and the page never moves.
  // Signed in to approve an AI app (AI Connector, api/mcp/oauth/authorize): back to its Allow page, on either address.
  const jar = await cookies();
  const mcpReturn = jar.get(MCP_RETURN_COOKIE)?.value ?? "";
  const mcp = /^mcpa_[A-Za-z0-9_-]{10,64}$/.test(mcpReturn) ? mcpReturn : "";
  if (mcpReturn) jar.delete(MCP_RETURN_COOKIE);
  if (origin) return { go: `${origin}/api/session/handoff?t=${encodeURIComponent(await signHandoff(m.id, secret, ends))}&next=%2Finbox${mcp ? `&mcp=${mcp}` : ""}${news ? "&answer=1" : ""}` };

  const token = await signSession(m.id, secret, ends);
  await retireSession(db, jar.get(SESSION_COOKIE)?.value, secret);
  jar.set(SESSION_COOKIE, token, sessionCookieOptions(ends));
  if (news) jar.set(ACCESS_ANSWER_COOKIE, "1", { path: "/", maxAge: 600, sameSite: "lax", secure: true });
  else jar.delete(ACCESS_ANSWER_COOKIE);
  redirect(mcp ? `/api/mcp/oauth/authorize?request=${mcp}` : "/");
}

export async function logout() {
  // Only for the audit row: signing out must work whatever cannot be read.
  try {
    const me = await getCurrentMember();
    if (me) await recordAuditEvent(getDb(), { table: "auth", recordId: me.id, action: "sign_out" });
  } catch (e) {
    console.error("[logout] not written to the audit trail", e);
  }
  const jar = await cookies();
  // Ended on the server too, so a copy of the cookie stops working with it.
  const token = jar.get(SESSION_COOKIE)?.value;
  const secret = getCloudflareContext().env.SESSION_SECRET;
  let ended = true;
  if (token && secret && (await verifySession(token, secret))) {
    const end = () => spendToken(getDb(), token, sessionExpiresAt(token)!);
    ended = await end().catch(end).then(() => true, (e) => {
      console.error("[logout] the session could not be ended on the server", e);
      return false;
    });
  }
  jar.delete(SESSION_COOKIE);
  redirect(ended ? "/login" : "/login?signout=unfinished");
}
