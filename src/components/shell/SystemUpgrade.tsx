"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { LOGO } from "@/lib/system-upgrade/logo";
import { NOTICE, NOTICE_CSS, backAround, noticeDay, noticeSpan, noticeTime } from "@/lib/system-upgrade/notice";
import { noUpgradeView, plannedLine, tryTesterPass, upgradeNow, upgradeView, watchUpgrade, type ScreenView } from "@/lib/system-upgrade/screen";

const SIGNED_OUT = ["/login", "/privacy"];

/** The clock on a notice: drawn again every few seconds, without waiting for the next answer. */
function useNoticeClock(): number {
  const [now, setNow] = useState(upgradeNow);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(upgradeNow()), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** The way in for somebody who tests during maintenance. They still sign in with their own account. */
function TesterEntry() {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState<string | null>(null);
  return (
    <>
      <button type="button" className="hzu-link" aria-expanded={open} onClick={() => setOpen(!open)}>
        {NOTICE.tester}
      </button>
      {open && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || !code.trim()) return;
            setBusy(true);
            const answer = await tryTesterPass(code.trim());
            setBusy(false);
            setWrong(answer === "yes" ? null : answer === "no" ? NOTICE.testerWrong : NOTICE.testerNoAnswer);
          }}
        >
          <label>
            {NOTICE.testerCode}
            <input type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
          </label>
          {wrong && <p className="hzu-wrong" role="alert">{wrong}</p>}
          <button disabled={busy}>{NOTICE.testerGo}</button>
        </form>
      )}
    </>
  );
}

function Cover({ view, signedIn }: { view: ScreenView; signedIn: boolean }) {
  const box = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const back = backAround(view.status?.expectedEndAt ?? null, useNoticeClock());

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const before = document.activeElement as HTMLElement | null;
    // A modal dialog lies above everything, other dialogs included, and nothing behind it can be
    // pressed or reached with the keyboard. A browser without one still gets the cover itself.
    const raise = () => {
      if (typeof el.showModal !== "function") el.setAttribute("open", "");
      else if (!el.open) el.showModal();
    };
    raise();
    title.current?.focus();
    const stay = (e: Event) => e.preventDefault();
    // The page's own shortcuts listen on the window.
    const keep = (e: Event) => e.stopPropagation();
    const outside = (e: KeyboardEvent) => {
      if (el.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      title.current?.focus();
    };
    el.addEventListener("cancel", stay);
    el.addEventListener("close", raise);
    el.addEventListener("keydown", keep);
    window.addEventListener("keydown", outside, true);
    return () => {
      el.removeEventListener("cancel", stay);
      el.removeEventListener("close", raise);
      el.removeEventListener("keydown", keep);
      window.removeEventListener("keydown", outside, true);
      if (typeof el.close === "function" && el.open) el.close();
      before?.focus?.({ preventScroll: true });
    };
  }, []);

  const note = view.status?.note?.en;
  return (
    // data-busy: a newer version must not reload the page from under the cover.
    <dialog ref={box} className="hzu" data-upgrade-cover data-busy aria-labelledby="hzu-title">
      <div className="hzu-name">
        {/* eslint-disable-next-line @next/next/no-img-element -- a data address, there is nothing to load */}
        <img src={LOGO} alt="" />
        {NOTICE.system}
      </div>
      <div className="hzu-main">
        <h1 id="hzu-title" ref={title} tabIndex={-1}>
          {NOTICE.title}
        </h1>
        {back === "late" ? (
          <p className="hzu-back">{NOTICE.late}</p>
        ) : back ? (
          <div className="hzu-back">
            {NOTICE.back}
            {back.day && <b>{back.day}</b>}
            <strong>{back.clock}</strong>
          </div>
        ) : null}
        {view.refused && <p className="hzu-refused" role="alert">{NOTICE.refused}</p>}
        {note && <p className="hzu-note">{note}</p>}
        <p>{NOTICE.text}</p>
        {signedIn && <p className="hzu-strong">{NOTICE.typed}</p>}
      </div>
      <div>
        <TesterEntry />
      </div>
    </dialog>
  );
}

/** At the top of every page, in the page's own flow, so it hides nothing somebody still has to press. */
function Strip({ view }: { view: ScreenView }) {
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = document.documentElement;
    const fit = () => root.style.setProperty("--upgrade-strip", `${bar.current?.offsetHeight ?? 0}px`);
    fit();
    window.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("resize", fit);
      root.style.removeProperty("--upgrade-strip");
    };
  }, []);
  const now = useNoticeClock();
  const startsAt = view.show === "soon" && view.status?.startsAt ? Date.parse(view.status.startsAt) : null;
  const look = view.show === "soon" ? "bg-[#8f3d19] text-white" : "bg-[#f6efd9] text-[#4f370d]";
  return (
    <div ref={bar} data-upgrade-strip className={`sticky top-0 z-[200] flex items-center justify-between gap-4 px-4 pb-2 pt-[calc(env(safe-area-inset-top)+8px)] text-[14px] leading-snug md:px-5 ${look}`}>
      {startsAt === null ? (
        <p role="status" className="font-semibold">{view.show === "testing" ? NOTICE.testing : NOTICE.reopened}</p>
      ) : (
        <>
          <p role="alert">
            <strong className="block text-[16px] font-semibold">{NOTICE.soon}</strong>
            {NOTICE.soonText(noticeTime(startsAt, now))}
          </p>
          {/* Not read out every minute: the time is in the words beside it. */}
          <span aria-hidden className="shrink-0 text-[24px] font-semibold">{Math.max(1, Math.ceil((startsAt - now) / 60_000))} min</span>
        </>
      )}
    </div>
  );
}

const CLOSED_LINE_KEY = "hc.maintenance.ok";

/** Days ahead: one line for people who are signed in, closed with OK. Drawn by the (app) layout only. */
export function PlannedMaintenance() {
  const view = useSyncExternalStore(watchUpgrade, upgradeView, noUpgradeView);
  return view.show === "nothing" && (view.status?.planned || view.status?.cancelled) ? <PlannedLine view={view} /> : null;
}

function PlannedLine({ view }: { view: ScreenView }) {
  const now = useNoticeClock();
  const [pressed, setPressed] = useState<string | null>(null);
  let closed = pressed;
  try {
    closed = localStorage.getItem(CLOSED_LINE_KEY) ?? pressed;
  } catch {
    // No storage in this browser: closed until the page is loaded again.
  }
  const line = plannedLine(view.status, closed, now);
  if (!line) return null;
  const ok = () => {
    setPressed(line.key);
    try {
      localStorage.setItem(CLOSED_LINE_KEY, line.key);
    } catch {}
  };
  return (
    <div data-maintenance-line className="flex shrink-0 items-center justify-between gap-3 bg-[#f6efd9] px-4 pb-2 pt-[calc(env(safe-area-inset-top)+8px)] text-[13.5px] leading-snug text-[#4f370d] md:px-5">
      <p role="status">
        <strong className="block font-semibold">{line.kind === "planned" ? NOTICE.planned(noticeSpan(line.dates)) : NOTICE.cancelled(noticeDay(Date.parse(line.dates.startsAt)))}</strong>
        {line.kind === "planned" ? NOTICE.plannedText : NOTICE.cancelledText}
      </p>
      <button type="button" onClick={ok} className="h-[44px] shrink-0 rounded-[8px] border border-[#8a6a2a] px-4 text-[14px] font-semibold text-[#4f370d]">
        {NOTICE.ok}
      </button>
    </div>
  );
}

/** The maintenance notice, on every page: a strip before closing, then a cover until Connect is open again. */
export function SystemUpgrade() {
  const view = useSyncExternalStore(watchUpgrade, upgradeView, noUpgradeView);
  const path = usePathname();
  if (view.show === "nothing") return null;
  const signedIn = !SIGNED_OUT.some((p) => path.startsWith(p));
  if (view.show === "reopened" && !signedIn) return null;
  if (view.show !== "cover") return <Strip view={view} />;
  return (
    <>
      <style>{NOTICE_CSS}</style>
      <Cover view={view} signedIn={signedIn} />
    </>
  );
}
