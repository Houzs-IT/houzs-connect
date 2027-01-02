"use client";

import { useEffect, useRef, useState } from "react";
import { BUILD_ID } from "@/lib/build-id";
import { useShell } from "@/components/shell/ShellProvider";
import { Glyph } from "@/components/LaunchSheet";

/**
 * "Update ready": a non-blocking card with one button, the Connect twin of
 * the ERP's NewVersionBanner.
 *
 * How it detects a new deploy: every build stamps a unique NEXT_PUBLIC_BUILD_ID
 * (next.config.ts) into both this bundle and the /api/version handler. This tab
 * booted with one id (BUILD_ID); it polls /api/version for the id of the server
 * answering right now, and a difference means a newer build is live. The poll
 * runs every 60s and again whenever the tab is brought back to the foreground.
 *
 * It never reloads on its own — a deploy that lands mid-typing must not wipe a
 * drafted reply. The operator clicks Update now when ready. Under `next dev` there
 * is no build stamp (BUILD_ID === "dev"), so the check skips itself.
 *
 * Mounted once in the (app) shell, just above the phone's tabs.
 */
export function UpdateBanner() {
  const { t } = useShell();
  const s = t.shell;
  const [updateReady, setUpdateReady] = useState(false);
  const [reloading, setReloading] = useState(false);
  // updateReady must not re-arm the effect each time it flips, or the 60s timer
  // would be torn down and rebuilt; read it through a ref instead.
  const ready = useRef(false);

  useEffect(() => {
    if (BUILD_ID === "dev") return; // dev server — nothing to compare against

    let stopped = false;
    const check = async () => {
      if (stopped || ready.current || document.hidden) return;
      try {
        const res = await fetch(`/api/version?_=${Date.now()}`, { cache: "no-store" });
        if (!res.ok) return; // transient / offline — try again next tick
        const { buildId } = (await res.json()) as { buildId?: string };
        if (buildId && buildId !== "dev" && buildId !== BUILD_ID) {
          ready.current = true;
          stopped = true;
          setUpdateReady(true);
        }
      } catch {
        /* network blip — ignore, the next tick retries */
      }
    };

    const timer = window.setInterval(() => void check(), 60_000);
    const onVisible = () => {
      if (!document.hidden) void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    void check(); // once on mount

    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  if (!updateReady) return null;

  return (
    <UpdateCard
      title={s.updateReady}
      action={reloading ? s.updateRefreshing : s.updateRefresh}
      busy={reloading}
      onUpdate={() => {
        setReloading(true);
        window.location.reload();
      }}
    />
  );
}

/**
 * The card takes a row of its own above the phone's tabs (bottom right on a
 * computer), so it never covers a send button or the tabs.
 */
export function UpdateCard({ title, action, busy, onUpdate }: { title: string; action: string; busy: boolean; onUpdate: () => void }) {
  return (
    <div className="shrink-0 bg-[var(--color-canvas)] px-3 py-2 last:pb-[max(8px,env(safe-area-inset-bottom))] md:flex md:justify-end md:pb-[max(8px,env(safe-area-inset-bottom))]">
      <div
        role="status"
        aria-live="polite"
        className="mx-auto flex w-full max-w-[440px] flex-wrap items-center gap-3 rounded-[20px] border border-[var(--color-border)] bg-[var(--color-surface)] p-2 shadow-[var(--shadow-popover)] md:mx-0 md:w-auto md:min-w-[320px]"
      >
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[14px] bg-[var(--color-accent-soft)] text-[var(--color-accent-ink)]">
          <Glyph icon="update" size={20} />
        </span>
        <span className="min-w-0 flex-auto text-[15px] font-semibold leading-snug text-[var(--color-ink)]">{title}</span>
        <button
          type="button"
          onClick={onUpdate}
          disabled={busy}
          className="ml-auto min-h-11 shrink-0 rounded-[14px] bg-[var(--color-accent-soft)] px-4 text-[14px] font-semibold text-[var(--color-accent-ink)] disabled:opacity-70"
        >
          {action}
        </button>
      </div>
    </div>
  );
}
