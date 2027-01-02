import { watchScreenErrors } from "@/lib/screen-errors-client";
import { startUpgradeScreen } from "@/lib/system-upgrade/screen";

// The maintenance notice (lib/system-upgrade/screen.ts). First, so that every request of the page goes through it.
if (typeof window !== "undefined") startUpgradeScreen();

// Errors that no screen caught are counted for the IT Hub.
if (typeof window !== "undefined") watchScreenErrors(window);

// Next.js calls this as a move inside the app starts (link, router.push, back
// and forward). components/shell/PageTimer.tsx listens and times the page.

export function onRouterTransitionStart(url: string, type: string) {
  window.dispatchEvent(new CustomEvent("connect:move", { detail: { url, replace: type === "replace" } }));
}
