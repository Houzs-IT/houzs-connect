import { screenCovered } from "@/lib/system-upgrade/screen";

const MALAYSIA_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
/** The server's clock may be a moment behind this one, and would still answer with yesterday. */
const AFTER_MIDNIGHT_MS = 5_000;

const dayOf = (at: number) => new Date(at + MALAYSIA_OFFSET_MS).toISOString().slice(0, 10);

/**
 * Calls `onNewDay` once when Malaysia's day is no longer `shownDay`, the day the server
 * worked the page out for: just after midnight, or when a page left open is looked at again.
 * Waits while nobody is looking, the connection is down or the maintenance cover is up.
 */
export function watchDay(shownDay: string, onNewDay: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("focus", check);
    window.removeEventListener("online", check);
  };
  function check() {
    clearTimeout(timer);
    const now = Date.now();
    if (dayOf(now) <= shownDay) {
      timer = setTimeout(check, DAY_MS - ((now + MALAYSIA_OFFSET_MS) % DAY_MS) + AFTER_MIDNIGHT_MS);
      return;
    }
    if (document.visibilityState === "hidden" || !navigator.onLine) return; // the next look or connection asks again
    if (screenCovered()) {
      timer = setTimeout(check, 60_000);
      return;
    }
    stop();
    onNewDay();
  }
  document.addEventListener("visibilitychange", check);
  window.addEventListener("focus", check);
  window.addEventListener("online", check);
  check();
  return stop;
}
