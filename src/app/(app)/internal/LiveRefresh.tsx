"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { markChannelRead } from "./actions";
import { updater } from "@/lib/new-version";

/**
 * Keeps an open channel current: marks it read when it opens or gains
 * messages, and asks the server for new messages every few seconds while the
 * tab is visible. Workers keep no long-lived connections, so this is polling.
 */
export function LiveRefresh({ channelId, count, everyMs = 8000 }: { channelId: string; count: number; everyMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    markChannelRead(channelId).catch(() => {}); // stays unread; opening it again retries
  }, [channelId, count]);
  useEffect(() => {
    const timer = setInterval(() => {
      // Offline, a refresh would become a full page load and end on the browser's error page.
      // With a newer build live, a refresh reloads the page: lib/new-version.ts decides.
      if (document.visibilityState === "visible" && navigator.onLine) void updater.poll(() => router.refresh());
    }, everyMs);
    return () => clearInterval(timer);
  }, [router, everyMs]);
  return null;
}
