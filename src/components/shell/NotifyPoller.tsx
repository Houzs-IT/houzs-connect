"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { checkNotices } from "@/app/notify-actions";
import { screenCovered } from "@/lib/system-upgrade/screen";

const SINCE_KEY = "hc.notices.since";

/**
 * Browser alerts while Connect is open in any tab: every minute ask what
 * happened since the last check, and show a system notification for each —
 * only if the person allowed notifications in this browser. Clicking one opens
 * the chat or channel it is about. Only one tab of a browser asks (a Web Lock);
 * when it closes, another takes over from where it stopped. It asks while in the
 * background too — that is when an alert is wanted.
 */
export function NotifyPoller() {
  const router = useRouter();
  const since = useRef<string>(new Date().toISOString());
  useEffect(() => {
    if (typeof Notification === "undefined") return;
    const tick = async () => {
      if (Notification.permission !== "granted") return;
      if (screenCovered()) return; // asked again from this moment once Connect is open
      const from = since.current;
      since.current = new Date().toISOString();
      try {
        localStorage.setItem(SINCE_KEY, since.current);
      } catch {}
      const notes = await checkNotices(from).catch(() => []);
      for (const n of notes) {
        const note = new Notification(n.title, { body: n.body.slice(0, 140), tag: `${n.kind}:${n.href}`, icon: "/icon-192.png" });
        note.onclick = () => {
          window.focus();
          router.push(n.href);
          note.close();
        };
      }
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    let release = () => {};
    const abort = new AbortController();
    const start = () => {
      try {
        since.current = localStorage.getItem(SINCE_KEY) ?? since.current;
      } catch {}
      timer = setInterval(() => void tick(), 60_000);
    };
    if (navigator.locks) {
      navigator.locks
        .request("hc-notify-poller", { signal: abort.signal }, () => {
          start();
          return new Promise<void>((done) => {
            release = done;
          });
        })
        .catch(() => {}); // unmounted before it was this tab's turn
    } else {
      start();
    }
    return () => {
      clearInterval(timer);
      abort.abort();
      release();
    };
  }, [router]);
  return null;
}
