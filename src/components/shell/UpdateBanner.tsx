"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { ActionDialog } from "@/components/ActionConfirm";
import { useShell } from "@/components/shell/ShellProvider";
import { BUILD_ID } from "@/lib/build-id";
import { CHECK_MS, LATER_MS, busyNow, updater, watchPage } from "@/lib/new-version";

const serverState = () => updater.state();

/**
 * "A newer version is ready": takes it by itself when nothing can be lost, and
 * otherwise shows a small bar. The rules are in lib/new-version.ts.
 *
 * Every build stamps NEXT_PUBLIC_BUILD_ID (next.config.ts) into this bundle and
 * into /api/version; a difference means a newer build is live. Under `next dev`
 * there is no stamp, so nothing runs.
 *
 * Mounted once in the (app) shell's column, above the page.
 */
export function UpdateBanner() {
  const { t } = useShell();
  const s = t.shell;
  const { newer, held } = useSyncExternalStore(updater.subscribe, updater.state, serverState);
  const [later, setLater] = useState(false);
  const [asking, setAsking] = useState(false);
  const [reloading, setReloading] = useState(false);
  const path = usePathname();
  const shownPath = useRef(path);

  useEffect(() => {
    if (BUILD_ID === "dev") return; // dev server — nothing to compare against
    const unwatch = watchPage();
    const check = () => {
      if (!document.hidden) void updater.check();
    };
    const poll = window.setInterval(check, CHECK_MS);
    const tick = window.setInterval(() => updater.tick(), 1_000);
    document.addEventListener("visibilitychange", check);
    check(); // once on mount
    return () => {
      unwatch();
      window.clearInterval(poll);
      window.clearInterval(tick);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);

  useEffect(() => {
    if (BUILD_ID === "dev" || shownPath.current === path) return;
    shownPath.current = path;
    updater.moved();
    void updater.check();
  }, [path]);

  useEffect(() => {
    if (!later) return;
    const timer = window.setTimeout(() => setLater(false), LATER_MS);
    return () => window.clearTimeout(timer);
  }, [later]);

  if (!newer || (later && !held)) return null;

  const reload = () => {
    setReloading(true);
    window.location.reload();
  };

  if (asking) {
    return (
      <ActionDialog open title={s.updateAskTitle} onClose={() => setAsking(false)} width="w-[400px]">
        <p data-update-ask className="text-[13.5px] leading-relaxed text-[var(--color-ink)]">{s.updateAsk}</p>
        <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button type="button" onClick={() => setAsking(false)} className="min-h-11 rounded-[10px] border border-[var(--color-border)] px-4 text-[13px] text-[var(--color-ink)]">
            {s.updateStay}
          </button>
          <button type="button" onClick={reload} disabled={reloading} className="min-h-11 rounded-[10px] bg-[var(--color-accent)] px-4 text-[13px] font-semibold text-white disabled:opacity-80">
            {reloading ? s.updateRefreshing : s.updateRefresh}
          </button>
        </div>
      </ActionDialog>
    );
  }

  return (
    <div
      data-update-bar
      role="status"
      aria-live="polite"
      className="flex shrink-0 items-center justify-center gap-3 bg-[var(--color-ink)] px-3 py-2 text-[12.5px] text-white"
    >
      {/* breathing accent dot */}
      <span className="relative flex h-2 w-2 shrink-0">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--color-accent)] opacity-60" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--color-accent)]" />
      </span>
      <span className="min-w-0 leading-snug">{held ? s.updateHeld : s.updateReady}</span>
      {!held && (
        <button type="button" onClick={() => setLater(true)} className="shrink-0 px-1 py-1.5 text-[11px] font-semibold text-[var(--color-faint)] hover:text-white">
          {s.updateLater}
        </button>
      )}
      <button
        type="button"
        onClick={() => (busyNow() ? setAsking(true) : reload())}
        disabled={reloading}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--color-accent)] px-3 py-1.5 text-[11px] font-bold text-white transition-colors hover:bg-[var(--color-accent-hi)] disabled:opacity-80"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={reloading ? "animate-spin" : ""}
        >
          <path d="M23 4v6h-6" />
          <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
        </svg>
        {reloading ? s.updateRefreshing : s.updateRefresh}
      </button>
    </div>
  );
}
