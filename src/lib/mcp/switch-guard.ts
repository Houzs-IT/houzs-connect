// Who may change the AI action switches, and from where (owner 2026-12-14, the
// AI Connector page spec). Used by the single switch (Settings → AI Connector
// actions.ts setMcpActionSwitch), "Turn all on / off"
// (POST /api/ai-connector/admin/actions/all) and the change history read
// (GET /api/ai-connector/admin/switch-history):
//
//   - never through the AI: a request carrying a bearer token (the connector's
//     hcmcp_ token, or any other) or running inside a confirmed connector
//     action (lib/acting-member.ts) is refused, whoever it names;
//   - a change only from Houzs Connect's own page: Sec-Fetch-Site when the
//     browser sends it, else an Origin equal to this site's own origin; a write
//     with neither is refused;
//   - the same permission as the single switch: a connector admin (Super Admin,
//     lib/mcp/core.ts isMcpAdminRole).
// Pure: the callers pass the request's headers and the signed-in person.

import { isMcpAdminRole } from "./core";

export type GuardInput = {
  method: string;
  authorization: string | null;
  secFetchSite: string | null;
  origin: string | null;
  /** This site's own origin(s) for this request. */
  ownOrigins: string[];
  /** Inside a confirmed AI Connector action (lib/acting-member.ts actingMember()). */
  viaConnector: boolean;
  /** The signed-in person's role, or null when nobody is signed in. */
  role: string | null;
};

export type Refusal = { status: 401 | 403; error: string };

export const NOT_THROUGH_AI = "AI action switches can only be changed on the AI Connector page, never through the AI.";
export const OWN_PAGE_ONLY = "AI action switches can only be changed from Houzs Connect's own AI Connector page.";
/** The page shows one company's switches; the session may have moved to another company in another tab since. */
export const OTHER_COMPANY_NOW = "You are now in another company in Houzs Connect, so nothing was changed. Reload this page and check which company it shows.";
export const ADMIN_ONLY = "Only the AI Connector admin can do that.";

export function switchRefusal(i: GuardInput): Refusal | null {
  if (i.viaConnector || /^\s*bearer\b/i.test(i.authorization ?? "")) return { status: 403, error: NOT_THROUGH_AI };
  const write = !["GET", "HEAD", "OPTIONS"].includes(i.method.toUpperCase());
  if (write) {
    const site = (i.secFetchSite ?? "").trim().toLowerCase();
    const own = site ? site === "same-origin" : !!i.origin && i.ownOrigins.includes(i.origin.trim().toLowerCase().replace(/\/$/, ""));
    if (!own) return { status: 403, error: OWN_PAGE_ONLY };
  }
  if (!i.role) return { status: 401, error: "Sign in again." };
  if (!isMcpAdminRole(i.role)) return { status: 403, error: ADMIN_ONLY };
  return null;
}

/** This site's own origins for a request: the Host it was routed to, and the URL it arrived on. */
export function ownOriginsOf(host: string | null, requestUrl: string | null): string[] {
  const out = new Set<string>();
  if (requestUrl) {
    try {
      out.add(new URL(requestUrl).origin.toLowerCase());
    } catch {
      // not a URL: ignore
    }
  }
  if (host) {
    const h = host.trim().toLowerCase();
    out.add(`https://${h}`);
    const name = h.replace(/:\d+$/, "");
    const local = name === "localhost" || name === "127.0.0.1" || name === "[::1]" || name.endsWith(".localhost");
    if (local) out.add(`http://${h}`);
  }
  return [...out];
}
