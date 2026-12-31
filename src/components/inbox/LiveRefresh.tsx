"use client";

// Keeps a page current without a reload.
//
// Every page here is a server component, so a new customer message only
// appeared after a manual refresh — the thread felt dead, and an agent had no
// way to know a reply had arrived. There are no WebSockets in this app yet, so
// this polls: router.refresh() re-runs the server render and React reconciles,
// which keeps scroll position and does not flash.
//
// With `pulse` (the inbox), a poll first asks that URL whether anything changed
// and re-renders only when the answer differs from the last one, or when
// `quietSeconds` have passed without a re-render. Signed out, it re-renders (and
// so lands on the sign-in page); a server error waits for `quietSeconds` first.
// Without `pulse` every poll re-renders.
//
// Without a connection it never re-renders: Next.js answers a failed refresh with
// a full page load, which offline is the browser's own error page, and a
// half-typed reply is gone. The first poll that gets through catches up.
//
// With a newer build live, a re-render is a full page load too, so each one is
// asked of lib/new-version.ts first.
//
// It backs off when the tab is hidden, because a background tab polling the
// database every few seconds is pure cost for nobody's benefit.

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { updater } from "@/lib/new-version";

export function LiveRefresh({
  seconds = 5,
  pulse,
  quietSeconds = 60,
  keepsNothing = false,
}: {
  seconds?: number;
  /** URL answering `{ v: string }`, a value that differs when the page may show something new. */
  pulse?: string;
  /** With `pulse`: re-render at least this often even when nothing looks changed. */
  quietSeconds?: number;
  /** Every choice on the screen is in its address, so a newer build may reload it after a touch too. */
  keepsNothing?: boolean;
}) {
  const router = useRouter();

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    let seen: string | null = null;
    let refreshedAt = Date.now();
    let asking = false;
    let stopped = false;

    const refresh = () => {
      // Asked here, not before the poll: the connection can drop while the answer is on its way.
      if (!navigator.onLine) {
        seen = null;
        return;
      }
      refreshedAt = Date.now();
      void updater.poll(() => router.refresh(), keepsNothing);
    };

    const tick = async () => {
      if (!pulse) return refresh();
      if (asking) return;
      asking = true;
      try {
        const res = await fetch(pulse, { cache: "no-store", credentials: "same-origin" });
        // The server is in trouble: a re-render now would swap the page, and a half-typed reply, for an error.
        if (res.status >= 500 && Date.now() - refreshedAt < quietSeconds * 1000) return;
        const v = res.ok ? ((await res.json()) as { v?: unknown }).v : null;
        if (stopped) return;
        // `seen` is the value read BEFORE this re-render starts, so a change that
        // lands while it runs still differs on the next poll.
        const changed = typeof v !== "string" || v !== seen;
        seen = typeof v === "string" ? v : null;
        if (changed || Date.now() - refreshedAt >= quietSeconds * 1000) refresh();
      } catch {
        seen = null; // no connection (onLine can say otherwise): the next answer re-renders
      } finally {
        asking = false;
      }
    };

    const start = () => {
      if (timer) return;
      timer = setInterval(() => void tick(), seconds * 1000);
    };
    const stop = () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    };

    const onVisibility = () => {
      if (document.hidden) stop();
      else {
        seen = null; // whatever happened while hidden, start from a fresh render
        void tick(); // catch up immediately on return; a phone waking up may not be connected yet
        start();
      }
    };
    const onOnline = () => {
      if (!document.hidden) void tick();
    };

    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    return () => {
      stopped = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [router, seconds, pulse, quietSeconds, keepsNothing]);

  return null;
}
