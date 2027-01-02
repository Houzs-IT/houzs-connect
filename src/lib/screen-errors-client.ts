// Tells Connect that a screen failed. Sends the address without its query, the error's type and the app version:
// never its message. A few per page load at most, and it never throws.

import { BUILD_ID } from "@/lib/build-id";
import { REFUSED_WORDS } from "@/lib/system-upgrade/notice";

const MAX_PER_LOAD = 5;
const sent = new Set<string>();

export function reportScreenError(error: unknown): void {
  try {
    const name = error instanceof Error ? error.name : "Error";
    // A request cut off because the person moved on is not a fault.
    if (name === "AbortError") return;
    // Connect being closed for maintenance is not one either.
    if (error instanceof Error && error.message === REFUSED_WORDS) return;
    const path = window.location.pathname;
    const key = `${path} ${name}`;
    if (sent.size >= MAX_PER_LOAD || sent.has(key)) return;
    sent.add(key);
    void fetch("/api/screen-errors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, name, version: BUILD_ID }),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // Reporting an error must never make another one.
  }
}

/** Errors no screen caught. A script from another site gives no error object and is left out. */
export function watchScreenErrors(target: Pick<Window, "addEventListener">): void {
  target.addEventListener("error", (e) => {
    const error = (e as ErrorEvent).error;
    if (error) reportScreenError(error);
  });
  target.addEventListener("unhandledrejection", (e) => reportScreenError((e as PromiseRejectionEvent).reason));
}
