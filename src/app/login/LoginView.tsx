"use client";

import { useActionState, useEffect, useState } from "react";
import { useShell } from "@/components/shell/ShellProvider";
import Script from "next/script";
import { HouzsConnectMark } from "@/components/brand/HouzsConnectMark";
import { TurnstileWidget } from "./TurnstileWidget";
import { fmt } from "@/lib/i18n/dict";
import { login } from "./actions";
import { submitAccessRequest } from "./request-actions";

/*
  Sign in with a Houzs, Hookka or Conts ERP account, on the Connect palette: deep ink-blue sky,
  a teal glow, a field of faint stars, and a white glass card.
*/

/** The action's own sentences, in the viewer's language. */
const ZH_ERRORS: Record<string, string> = {
  "Verification failed. Please try again.": "人机验证未通过，请重试。",
  "Wrong email or password.": "邮箱或密码错误。",
  "Sign-in is not set up yet. Ask IT.": "登录功能尚未设置好，请联系 IT。",
  "Your access to Houzs Connect was removed. Ask an admin to restore it.": "您的 Houzs Connect 权限已被移除，请让管理员恢复。",
  "Your access could not be checked just now. Try again in a moment.": "暂时无法检查您的权限，请稍后再试。",
  "Your ERP account could not be checked. Try again in a moment, or ask an admin.": "无法检查您的 ERP 账号，请稍后再试，或联系管理员。",
  "This account cannot sign in right now.": "此账号目前无法登录。",
  "Enter your email and password.": "请输入邮箱和密码。",
  "Cannot reach the staff directory. Ask IT to grant access.": "无法连接员工目录，请联系 IT。",
  "Your account has no access to Connect yet. Request access below, or ask an admin to press Sync from ERP on the Team page.":
    "您的账号还没有 Connect 权限。请在下面申请，或请管理员在团队页面点「从 ERP 同步」。",
  "Your Houzs ERP account opens no company in Connect. Sign in with the ERP account of the company you work in, or ask a Super Admin.":
    "您的 Houzs ERP 账号无法进入 Connect 的任何公司。请用您所在公司的 ERP 账号登录，或联系超级管理员。",
  "Your Hookka ERP account opens no company in Connect. Sign in with the ERP account of the company you work in, or ask a Super Admin.":
    "您的 Hookka ERP 账号无法进入 Connect 的任何公司。请用您所在公司的 ERP 账号登录，或联系超级管理员。",
  "Your Conts ERP account opens no company in Connect. Sign in with the ERP account of the company you work in, or ask a Super Admin.":
    "您的 Conts ERP 账号无法进入 Connect 的任何公司。请用您所在公司的 ERP 账号登录，或联系超级管理员。",
  "You are signed out in this browser, but the sign-out could not be saved. On a shared computer, sign in and sign out again in a minute.": "这个浏览器已经登出，但登出没有存好。如果是共用电脑，请过一分钟再登录一次并登出。",
  "Enter the code from your authenticator app.": "请输入验证器 App 上的验证码。",
  "Too many wrong codes. Enter your email and password again.": "验证码错误次数过多，请重新输入邮箱和密码。",
  "That code is not right.": "验证码不正确。",
  "Enter your email and password again.": "请重新输入邮箱和密码。",
  "Too many attempts. Please wait a few minutes and try again.": "尝试次数过多，请等几分钟后再试。",
  "This sign-in attempt expired. Enter your email and password again.": "本次登录已过期，请重新输入邮箱和密码。",
  "That code was already used. Wait for the next one.": "此验证码已使用过，请等待下一个验证码。",
  "Enter the 6-digit code from your authenticator app. Backup codes work on the Houzs ERP only.": "请输入验证器 App 上的 6 位验证码。备用码只能在 Houzs ERP 使用。",
  "Choose a new password in the Houzs ERP first, then sign in here with it.": "请先到 Houzs ERP 设置新密码，再用新密码在这里登录。",
  "Two-step sign-in cannot be checked here right now. Sign in to the Houzs ERP, or ask IT.": "目前无法在此验证两步登录。请登录 Houzs ERP，或联系 IT。",
};

const SIGN_OUT_UNFINISHED = "You are signed out in this browser, but the sign-out could not be saved. On a shared computer, sign in and sign out again in a minute.";

/** The sentences that name an ERP. */
const ZH_PATTERNS: [RegExp, (erp: string) => string][] = [
  [/^Cannot reach (.+) right now\. Try again in a moment\.$/, (erp) => `暂时连不上 ${erp}，请稍后再试。`],
  [/^Wrong email or password, or (.+) could not be reached\. Try again in a moment\.$/, (erp) => `邮箱或密码错误，或暂时连不上 ${erp}。请稍后再试。`],
];
const inChinese = (message: string): string => {
  if (ZH_ERRORS[message]) return ZH_ERRORS[message];
  for (const [pattern, say] of ZH_PATTERNS) {
    const m = message.match(pattern);
    if (m) return say(m[1]);
  }
  return message;
};

function Eye({ off }: { off: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {off ? (
        <>
          <path d="M10.7 5.1A10.7 10.7 0 0 1 21.9 11.7a1 1 0 0 1 0 .7 10.7 10.7 0 0 1-1.4 2.5" />
          <path d="M14.1 14.2a3 3 0 0 1-4.2-4.2" />
          <path d="M17.5 17.5A10.7 10.7 0 0 1 2.1 12.3a1 1 0 0 1 0-.7 10.7 10.7 0 0 1 4.4-5.1" />
          <path d="m2 2 20 20" />
        </>
      ) : (
        <>
          <path d="M2.1 12.3a1 1 0 0 1 0-.7 10.7 10.7 0 0 1 19.8 0 1 1 0 0 1 0 .7 10.7 10.7 0 0 1-19.8 0" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
    </svg>
  );
}

// The group's companies, shown on the login hero. Each sits on a uniform white
// tile so the mixed brand colours and shapes read as one set and the dark logos
// stay legible on the dark sky.
// Group companies for the login brand row — white monochrome, no boxes, in one
// 400px row (space-between). Per-logo w×h from the design handoff, sized for
// equal visual weight (wide wordmarks short, square lockups tall); order is the
// handoff's. See design_handoff_login_brand_row/README.md.
const COMPANIES: { src: string; name: string; w: number; h: number }[] = [
  { src: "/companies/houzs-venture-white.png", name: "Houzs Venture Holding", w: 68, h: 11 },
  { src: "/companies/houzs-century-white.png", name: "Houzs Century", w: 24, h: 31 },
  { src: "/companies/2990-white.png", name: "2990", w: 43, h: 18 },
  { src: "/companies/the-conts-white.png", name: "The Conts", w: 36, h: 33 },
  { src: "/companies/carres-white.png", name: "Carres", w: 65, h: 12 },
  { src: "/companies/hookka-white.png", name: "Hookka", w: 42, h: 18 },
  { src: "/companies/dreamcrafter-white.png", name: "Dream Crafter", w: 22, h: 33 },
];
// Enlarge the left brand area so it balances the sign-in card. Scales the
// handoff's per-logo sizes; the row/tagline widths scale with it (400 → 520).
const LOGO_SCALE = 1.3;

export type ResetLink = { name: string; href: string };

export function LoginView({ openRequest = false, signOutUnfinished = false, resetLinks }: { openRequest?: boolean; signOutUnfinished?: boolean; resetLinks: ResetLink[] }) {
  const { t, lang, setLang } = useShell();
  const L = t.login;
  const [state, formAction, pending] = useActionState(login, {});
  // Signed in on another company's address: carry on there (login/actions.ts).
  useEffect(() => {
    if (state.go) window.location.assign(state.go);
  }, [state.go]);
  const [show, setShow] = useState(false);
  const [panel, setPanel] = useState<"none" | "forgot" | "request" | "sent">(openRequest ? "request" : "none");
  const [req, setReq] = useState({ name: "", email: "", phone: "", department: "", note: "" });
  const [reqErr, setReqErr] = useState<string | null>(null);
  const [reqBusy, setReqBusy] = useState(false);
  const sendRequest = async () => {
    setReqBusy(true);
    setReqErr(null);
    const res = await submitAccessRequest(req).catch(() => null);
    setReqBusy(false);
    if (!res) return setReqErr(L.errSend);
    if (res.ok) return setPanel("sent");
    setReqErr(res.error === "email" ? L.errEmail : res.error === "rate" ? L.errRate : res.error === "closed" ? L.errClosed : L.errName);
  };
  const plainInput =
    "h-[44px] w-full rounded-[10px] border border-[var(--color-border)] bg-white px-3.5 text-[14px] text-[var(--color-ink)] outline-none placeholder:text-[var(--color-faint)] focus:border-[var(--color-accent)] focus:shadow-[0_0_0_3px_var(--color-accent-ring)]";
  const message = state.error ?? (signOutUnfinished && !state.answer ? SIGN_OUT_UNFINISHED : null);
  const error = message ? (lang === "zh" ? inChinese(message) : message) : null;

  const input = `h-[44px] w-full rounded-[10px] border bg-white px-3.5 text-[14px] text-[var(--color-ink)] outline-none transition-shadow placeholder:text-[var(--color-faint)] focus:shadow-[0_0_0_3px_var(--color-accent-ring)] ${
    error ? "border-[var(--color-danger)] focus:border-[var(--color-danger)]" : "border-[var(--color-border)] focus:border-[var(--color-accent)]"
  }`;
  const label = "mb-1.5 block text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[var(--color-faint)]";

  return (
    <div
      className="relative min-h-screen overflow-hidden"
      style={{ background: "radial-gradient(120% 100% at 30% 0%, #1a2a4a 0%, #111a30 45%, #0b1020 100%)" }}
    >
      {/* Star field and two teal glows */}
      <div
        className="pointer-events-none absolute inset-0 opacity-60"
        style={{ backgroundImage: "radial-gradient(rgba(160,190,220,0.35) 1px, transparent 1.2px)", backgroundSize: "46px 46px" }}
      />
      <div className="auth-drift pointer-events-none absolute left-[8%] top-[18%] h-[520px] w-[520px] rounded-full bg-[radial-gradient(circle,rgba(56,160,184,0.22),transparent_70%)] blur-[90px]" />
      <div className="auth-drift2 pointer-events-none absolute bottom-[0%] right-[10%] h-[460px] w-[460px] rounded-full bg-[radial-gradient(circle,rgba(30,111,128,0.30),transparent_70%)] blur-[110px]" />
      {/* Faint corner watermark — the mark, white on the dark sky. */}
      <HouzsConnectMark
        variant="white"
        size={480}
        title=""
        className="pointer-events-none absolute -bottom-16 -left-10 hidden w-[480px] max-w-[64vw] opacity-[0.06] md:block"
      />

      {/* Cloudflare Turnstile script (bot-check on the sign-in form below). */}
      <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js" strategy="afterInteractive" />

      {/* Language */}
      <div className="absolute right-4 top-4 z-20 flex rounded-full border border-white/20 bg-white/5 p-0.5 md:right-8 md:top-6">
        {(["en", "zh"] as const).map((l) => (
          <button
            key={l}
            type="button"
            onClick={() => setLang(l)}
            aria-pressed={lang === l}
            className={`rounded-full px-3 py-1 text-[12px] font-semibold ${lang === l ? "bg-white text-[#0b1020]" : "text-white/80 hover:text-white"}`}
          >
            {l === "en" ? "EN" : "中文"}
          </button>
        ))}
      </div>

      <div className="relative z-10 mx-auto flex min-h-screen max-w-6xl flex-col items-center justify-center gap-10 px-5 pb-8 pt-20 lg:flex-row lg:justify-between lg:px-16 lg:py-12">
        {/* Brand */}
        <div className="flex w-full max-w-xl flex-col items-center text-center lg:items-start lg:text-left">
          {/* Houzs Connect lockup — mark + Archivo wordmark, white on the dark sky. (unchanged) */}
          <div className="animate-rise flex items-center gap-4 sm:gap-5">
            <HouzsConnectMark
              variant="white"
              size={112}
              title="Houzs Connect"
              className="h-20 w-20 shrink-0 sm:h-24 sm:w-24 xl:h-28 xl:w-28"
            />
            <div className="flex flex-col gap-2 leading-none">
              <span className="hc-wordmark-main text-[52px] sm:text-[64px] xl:text-[78px]" style={{ color: "#fff" }}>
                HOUZS
              </span>
              <span className="hc-wordmark-sub text-[24px] sm:text-[29px] xl:text-[35px]" style={{ color: "var(--hc-wordmark-accent-dark)" }}>
                CONNECT
              </span>
            </div>
          </div>

          {/* Tagline flanked by 1px rules — design handoff (brand row), enlarged. */}
          <div className="animate-rise mt-6 hidden w-[520px] max-w-full items-center gap-4 whitespace-nowrap lg:flex">
            <span className="h-px flex-1 bg-[#3A4766]" />
            <span className="text-[18px] font-normal leading-[1.3] text-[#B8C2D6]">{L.pitch}</span>
            <span className="h-px flex-1 bg-[#3A4766]" />
          </div>

          {/* Group companies — white monochrome, no boxes, one row (space-between),
              handoff per-logo w×h scaled up by LOGO_SCALE. */}
          <div className="animate-rise mt-11 hidden w-[520px] items-center justify-between lg:flex">
            {COMPANIES.map((co) => (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                key={co.name}
                src={co.src}
                alt={co.name}
                width={co.w}
                height={co.h}
                style={{ width: Math.round(co.w * LOGO_SCALE), height: Math.round(co.h * LOGO_SCALE) }}
                className="object-contain opacity-[0.85] transition-opacity duration-200 hover:opacity-100"
              />
            ))}
          </div>
        </div>

        {/* Card */}
        <div className="animate-rise w-full max-w-[362px]">
          <div className="rounded-[26px] border border-white/60 bg-[rgba(238,241,244,0.94)] px-5 py-6 shadow-[0_30px_80px_-30px_rgba(0,0,0,0.85)] backdrop-blur-xl sm:px-7 sm:py-8">
            <div className="flex items-center gap-2">
              <span className="h-px w-5 shrink-0 bg-[var(--color-brand)]" />
              <p className="text-[13px] text-[var(--color-brand)]">{L.sub}</p>
            </div>

            {state.twoStep ? (
              <form action={formAction} className="mt-6 flex flex-col gap-4">
                <div className="rounded-[12px] border border-[var(--color-border)] bg-white p-4">
                  <div className="mb-1.5 text-[13.5px] font-semibold text-[var(--color-ink)]">{L.twoStepTitle}</div>
                  <p className="text-[13px] leading-relaxed text-[var(--color-muted)]">{fmt(state.twoStep.system === "houzs" ? L.twoStepBodyHouzs : L.twoStepBody, { system: state.twoStep.systemName })}</p>
                </div>
                <input type="hidden" name="system" value={state.twoStep.system} />
                <input type="hidden" name="challenge" value={state.twoStep.challenge} />
                <div>
                  <label className={label} htmlFor="code">
                    {L.code}
                  </label>
                  <input id="code" name="code" inputMode={state.twoStep.system === "houzs" ? "numeric" : "text"} autoComplete="one-time-code" required autoFocus placeholder="123456" className={input} />
                </div>
                {error && (
                  <p role="alert" className="flex items-center gap-2 rounded-[8px] bg-[var(--color-danger-soft)] px-3 py-2 text-[12.5px] font-medium text-[var(--color-danger)]">
                    <span className="grid h-4 w-4 place-items-center rounded-full bg-[var(--color-danger)] text-[10px] text-white">!</span>
                    {error}
                  </p>
                )}
                <button
                  type="submit"
                  disabled={pending}
                  className="h-[46px] w-full rounded-[10px] bg-[var(--color-accent)] text-[14px] font-semibold text-white shadow-[var(--shadow-primary)] transition-colors hover:bg-[var(--color-accent-hi)] disabled:opacity-60"
                >
                  {pending ? L.signingIn : L.verify}
                </button>
                <a href="/login" className="text-center text-[13px] font-semibold text-[var(--color-accent)] hover:underline">
                  {L.startOver}
                </a>
              </form>
            ) : panel === "none" ? (
              <form action={formAction} className="mt-6 flex flex-col gap-4">
                <div>
                  <label className={`${label} hidden sm:block`} htmlFor="email">
                    {L.email}
                  </label>
                  <input id="email" name="email" type="email" autoComplete="username" required autoFocus placeholder="you@company.com" className={input} />
                </div>
                <div>
                  <div className="mb-1.5 hidden items-center justify-between sm:flex">
                    <label className={`${label} mb-0`} htmlFor="password">
                      {L.password}
                    </label>
                    <button type="button" onClick={() => setPanel("forgot")} className="text-[12px] font-semibold text-[var(--color-accent)] hover:underline">
                      {L.forgot}
                    </button>
                  </div>
                  <div className="relative">
                    <input
                      id="password"
                      name="password"
                      type={show ? "text" : "password"}
                      autoComplete="current-password"
                      required
                      placeholder={L.password}
                      className={`${input} pr-11`}
                    />
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={() => setShow((s) => !s)}
                      aria-label={show ? L.hide : L.show}
                      className="absolute right-1.5 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-[8px] text-[var(--color-faint)] hover:text-[var(--color-ink)]"
                    >
                      <Eye off={show} />
                    </button>
                  </div>
                </div>
                {error && (
                  <p role="alert" className="flex items-center gap-2 rounded-[8px] bg-[var(--color-danger-soft)] px-3 py-2 text-[12.5px] font-medium text-[var(--color-danger)]">
                    <span className="grid h-4 w-4 place-items-center rounded-full bg-[var(--color-danger)] text-[10px] text-white">!</span>
                    {error}
                  </p>
                )}
                {state.answer && (
                  <div role="status" className="rounded-[8px] border border-[var(--color-border)] bg-white px-3 py-2.5 text-[13px] leading-relaxed text-[var(--color-ink)]">
                    <p>{state.answer.status === "waiting" ? L.answerWaiting : state.answer.status === "approved" ? L.answerApproved : L.answerRefused}</p>
                    {state.answer.reason && <p className="mt-1 break-words text-[var(--color-muted)]">{fmt(L.answerReason, { reason: state.answer.reason })}</p>}
                  </div>
                )}
                {state.canRequest && (
                  <button
                    type="button"
                    onClick={() => {
                      setReq((r) => ({ ...r, email: state.canRequest!.email, name: state.canRequest!.name }));
                      setPanel("request");
                    }}
                    className="h-[40px] w-full rounded-[10px] border border-[var(--color-accent)] bg-white text-[13.5px] font-semibold text-[var(--color-accent)]"
                  >
                    {L.requestAccess}
                  </button>
                )}
                {/* Bot check — gates sign-in; injects cf-turnstile-response into this form. */}
                <TurnstileWidget resetSignal={state} className="min-h-[65px]" />
                <button
                  type="submit"
                  disabled={pending}
                  className="h-[46px] w-full rounded-[10px] bg-[var(--color-accent)] text-[14px] font-semibold text-white shadow-[var(--shadow-primary)] transition-colors hover:bg-[var(--color-accent-hi)] disabled:opacity-60"
                >
                  {pending ? L.signingIn : L.submit}
                </button>
                {/* "Request access" removed — the captcha above now gates sign-in.
                    Forgot-password stays reachable on mobile (desktop has it by the field). */}
                <button type="button" onClick={() => setPanel("forgot")} className="text-[13px] font-semibold text-[var(--color-accent)] sm:hidden">
                  {L.forgot}
                </button>
                <p className="text-center text-[12.5px] text-[var(--color-muted)]">{L.newHere}</p>
              </form>
            ) : panel === "forgot" ? (
              <div className="mt-6">
                <div className="rounded-[12px] border border-[var(--color-border)] bg-white p-4">
                  <div className="mb-1.5 text-[13.5px] font-semibold text-[var(--color-ink)]">{L.forgot}</div>
                  <p className="text-[13px] leading-relaxed text-[var(--color-muted)]">{L.forgotBody}</p>
                  <ul className="mt-3 flex flex-col gap-1">
                    {resetLinks.map((r) => (
                      <li key={r.name}>
                        <a href={r.href} target="_blank" rel="noreferrer" className="flex min-h-9 items-center text-[13.5px] font-semibold text-[var(--color-accent)] hover:underline">
                          {r.name} →
                        </a>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2 text-[13px] leading-relaxed text-[var(--color-muted)]">{L.forgotAsk}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setPanel("none")}
                  className="mt-4 h-[44px] w-full rounded-[10px] bg-[var(--color-accent)] text-[14px] font-semibold text-white shadow-[var(--shadow-primary)] hover:bg-[var(--color-accent-hi)]"
                >
                  {L.gotIt}
                </button>
              </div>
            ) : panel === "request" ? (
              <div className="mt-5 flex flex-col gap-3">
                <p className="text-[12.5px] leading-relaxed text-[var(--color-muted)]">{L.requestBody}</p>
                {(
                  [
                    ["name", L.fullName, "text", ""],
                    ["email", L.workEmail, "email", "you@company.com"],
                    ["phone", L.phone, "tel", "+60"],
                    ["department", L.department, "text", ""],
                    ["note", L.note, "text", L.notePh],
                  ] as [keyof typeof req, string, string, string][]
                ).map(([k, l, type, ph]) => (
                  <div key={k}>
                    <label className={label} htmlFor={`req-${k}`}>
                      {l}
                    </label>
                    <input
                      id={`req-${k}`}
                      type={type}
                      value={req[k]}
                      placeholder={ph}
                      onChange={(e) => setReq((r) => ({ ...r, [k]: e.target.value }))}
                      className={plainInput}
                    />
                  </div>
                ))}
                {reqErr && <p className="rounded-[8px] bg-[var(--color-danger-soft)] px-3 py-2 text-[12.5px] text-[var(--color-danger)]">{reqErr}</p>}
                <button
                  type="button"
                  disabled={reqBusy}
                  onClick={() => void sendRequest()}
                  className="h-[46px] w-full rounded-[10px] bg-[var(--color-accent)] text-[14px] font-semibold text-white shadow-[var(--shadow-primary)] hover:bg-[var(--color-accent-hi)] disabled:opacity-60"
                >
                  {reqBusy ? L.sending : L.send}
                </button>
                <button type="button" onClick={() => setPanel("none")} className="text-[13px] font-semibold text-[var(--color-accent)]">
                  {L.back}
                </button>
              </div>
            ) : (
              <div className="mt-6">
                <div className="flex items-center gap-2.5">
                  <span className="grid h-9 w-9 place-items-center rounded-full bg-[var(--color-success-soft)] text-[16px] text-[var(--color-success)]">✓</span>
                  <div className="text-[15px] font-semibold text-[var(--color-ink)]">{L.sentTitle}</div>
                </div>
                <p className="mt-2 text-[13px] leading-relaxed text-[var(--color-muted)]">{L.sentBody}</p>
                <ol className="mt-4 flex flex-col gap-2.5">
                  {[L.step1, L.step2].map((st, i) => (
                    <li key={st} className="flex items-center gap-3 rounded-[10px] border border-[var(--color-border)] bg-white px-3 py-2.5">
                      <span
                        className={`grid h-6 w-6 place-items-center rounded-full text-[11px] font-bold ${
                          i === 0 ? "bg-[var(--color-pastel-orange)] text-[var(--color-pastel-orange-ink)]" : "bg-[var(--color-surface-2)] text-[var(--color-faint)]"
                        }`}
                      >
                        {i + 1}
                      </span>
                      <span className="text-[13px] text-[var(--color-ink)]">{st}</span>
                    </li>
                  ))}
                </ol>
                <button
                  type="button"
                  // A fresh page: the answer to an earlier request must not read as this one's.
                  onClick={() => (state.answer ? window.location.reload() : setPanel("none"))}
                  className="mt-4 h-[44px] w-full rounded-[10px] bg-[var(--color-accent)] text-[14px] font-semibold text-white shadow-[var(--shadow-primary)] hover:bg-[var(--color-accent-hi)]"
                >
                  {L.back}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
