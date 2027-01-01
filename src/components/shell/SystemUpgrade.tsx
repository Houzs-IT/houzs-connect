"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { NOTICE, NOTICE_CSS, REFUSED_WORDS, noticeTime } from "@/lib/system-upgrade/notice";
import { noUpgradeView, tryTesterPass, upgradeView, watchUpgrade, type ScreenView } from "@/lib/system-upgrade/screen";

const SIGNED_OUT = ["/login", "/privacy"];

const Two = ({ en, zh }: { en: string; zh: string }) => (
  <>
    {en}
    <span lang="zh">{zh}</span>
  </>
);

/** The way in for somebody who tests during maintenance. They still sign in with their own account. */
function TesterEntry() {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState<string | null>(null);
  return (
    <>
      <button type="button" className="hzu-link" aria-expanded={open} onClick={() => setOpen(!open)}>
        {NOTICE.tester} <span lang="zh">{NOTICE.testerZh}</span>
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
  const end = view.status?.expectedEndAt ?? null;
  // "A little longer than expected" appears without waiting for the next answer.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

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

  const note = [view.status?.note?.en, view.status?.note?.zh].filter(Boolean).join("\n");
  return (
    // data-busy: a newer version must not reload the page from under the cover.
    <dialog ref={box} className="hzu" data-upgrade-cover data-busy aria-labelledby="hzu-title">
      <div className="hzu-card">
        {/* eslint-disable-next-line @next/next/no-img-element -- a static file, the same one the served notice page uses */}
        <img src="/favicon.svg" alt="Houzs Connect" />
        <h1 id="hzu-title" ref={title} tabIndex={-1}>
          <Two en={NOTICE.title} zh={NOTICE.titleZh} />
        </h1>
        <p>
          <Two en={NOTICE.text} zh={NOTICE.textZh} />
        </p>
        {end && (
          <p>
            {Date.parse(end) < now ? <Two en={NOTICE.late} zh={NOTICE.lateZh} /> : <Two en={NOTICE.end(noticeTime(end, now))} zh={NOTICE.endZh(noticeTime(end, now))} />}
          </p>
        )}
        {note && <p className="hzu-note">{note}</p>}
        {view.refused && <p className="hzu-strong" role="alert">{REFUSED_WORDS}</p>}
        {signedIn && (
          <p className="hzu-strong">
            <Two en={NOTICE.typed} zh={NOTICE.typedZh} />
          </p>
        )}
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
  const soon = view.show === "soon" && view.status?.startsAt;
  const time = soon ? noticeTime(soon) : "";
  return (
    <div
      ref={bar}
      role={soon ? "alert" : "status"}
      data-upgrade-strip
      className="sticky top-0 z-[200] bg-amber-400 px-3 pb-1.5 pt-[calc(env(safe-area-inset-top)+6px)] text-center text-[12.5px] font-semibold leading-snug text-amber-950"
    >
      {soon ? NOTICE.soon(time) : NOTICE.testing} <span lang="zh">{soon ? NOTICE.soonZh(time) : NOTICE.testingZh}</span>
    </div>
  );
}

/** The maintenance notice, on every page: a strip before closing, then a cover until Connect is open again. */
export function SystemUpgrade() {
  const view = useSyncExternalStore(watchUpgrade, upgradeView, noUpgradeView);
  const path = usePathname();
  if (view.show === "nothing") return null;
  if (view.show !== "cover") return <Strip view={view} />;
  return (
    <>
      <style>{NOTICE_CSS}</style>
      <Cover view={view} signedIn={!SIGNED_OUT.some((p) => path.startsWith(p))} />
    </>
  );
}
