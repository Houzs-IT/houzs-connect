import { watchScreenErrors } from "@/lib/screen-errors-client";

// Errors that no screen caught are counted for the IT Hub.
if (typeof window !== "undefined") watchScreenErrors(window);

// Next.js calls this as a move inside the app starts (link, router.push, back
// and forward). components/shell/PageTimer.tsx listens and times the page.

export function onRouterTransitionStart(url: string, type: string) {
  window.dispatchEvent(new CustomEvent("connect:move", { detail: { url, replace: type === "replace" } }));
}
