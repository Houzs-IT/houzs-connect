// What is kept about a screen or server error: the kind of report, the address as a pattern, the error's type,
// the app version and (on the server) the status. Never the message, an id, a search text or a person.
// Pure, so scripts/smoke-screen-errors.mjs checks it; the write is screen-errors-store.ts.

import { requestPattern } from "@/lib/request-times";

export type ScreenError = { kind: "screen" | "server"; path: string; name: string; version: string; status: 500 | null };

const TYPE = /^[A-Za-z]{1,40}$/;
const VERSION = /^[0-9a-z]{1,12}$/;

export function errorPath(address: unknown): string {
  return (typeof address === "string" && requestPattern(address, "https://connect.invalid")) || "/";
}

export function errorType(name: unknown): string {
  return typeof name === "string" && TYPE.test(name) ? name : "Error";
}

/** What a browser may send. Null for anything else. */
export function screenReport(body: unknown): ScreenError | null {
  const b = body as { path?: unknown; name?: unknown; version?: unknown } | null;
  if (!b || typeof b.path !== "string" || !b.path.startsWith("/")) return null;
  return {
    kind: "screen",
    path: errorPath(b.path),
    name: errorType(b.name),
    version: typeof b.version === "string" && VERSION.test(b.version) ? b.version : "unknown",
    status: null,
  };
}
