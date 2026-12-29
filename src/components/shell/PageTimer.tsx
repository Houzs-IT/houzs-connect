"use client";

// How long each signed-in page takes to show, for the IT Hub's System health
// page. Sums are sent every few minutes and when the tab is hidden; only page
// patterns leave the browser. Nothing here may disturb the page.

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { afterPaintOrWait, createPageSpeed, SEND_EVERY_MS, type PageSpeedRow } from "@/lib/page-speed";
import { createMoves } from "@/lib/page-speed-moves";
import { watchRequestTimes, type RequestTimes } from "@/lib/request-times";

/** The page load itself is timed once. */
let loadTimed = false;

/** Raw fetch: a failure is silent, never retried. */
function send(rows: PageSpeedRow[], _leaving: boolean, requests: RequestTimes | null) {
  try {
    fetch("/api/page-speed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rows, ...(requests && { requests }) }),
      keepalive: true,
    }).catch(() => {});
  } catch {}
}

/** Was this document loaded at this path? Not so after signing in, which arrives by a move from /login. */
function loadedAt(path: string) {
  try {
    const [entry] = performance.getEntriesByType("navigation");
    return !!entry && new URL(entry.name).pathname === path;
  } catch {
    return false; // an older browser gives no address here
  }
}

export function PageTimer() {
  const path = usePathname();
  const shown = useRef(path);
  useEffect(() => {
    shown.current = path;
  }, [path]);

  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    const speed = createPageSpeed({
      send,
      // Tailwind md: below it the phone tab bar shows.
      isPhone: () => window.innerWidth < 768,
      now: () => performance.now(),
      afterPaint: (run) => afterPaintOrWait((f) => requestAnimationFrame(f), (f, ms) => window.setTimeout(f, ms), run),
      setTimer: (run, ms) => window.setTimeout(run, ms),
      clearTimer: (timer) => window.clearTimeout(timer as number),
      ownOrigin: location.origin,
    });
    const moves = createMoves({
      speed,
      shown: () => shown.current,
      loading: () => document.querySelector(".skeleton") !== null,
      address: () => location.pathname,
      entry: () => history.state,
      now: () => performance.now(),
      every: (run, ms) => window.setInterval(run, ms),
      stop: (timer) => window.clearInterval(timer as number),
    });

    const onMove = (e: Event) => {
      try {
        const { url, replace } = (e as CustomEvent<{ url: string; replace: boolean }>).detail;
        const to = new URL(url, location.href);
        if (!document.hidden && to.origin === location.origin) moves.moveTo(to.pathname, replace);
      } catch {}
    };
    const leave = () => {
      moves.drop();
      speed.tabHidden();
    };
    const onVisibility = () => {
      if (document.hidden) leave();
    };
    window.addEventListener("connect:move", onMove);
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", onVisibility);
    const sender = window.setInterval(() => speed.flush(false), SEND_EVERY_MS);
    if (!loadTimed && !document.hidden && loadedAt(shown.current)) moves.firstLoad(shown.current);
    else moves.drop();
    loadTimed = true;
    const stopWatching = watchRequestTimes((entry) => {
      try {
        speed.noteRequest(entry);
      } catch {}
    });

    return () => {
      window.removeEventListener("connect:move", onMove);
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(sender);
      stopWatching();
      moves.drop();
      speed.flush(true);
    };
  }, []);
  return null;
}
