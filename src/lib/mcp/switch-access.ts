// The switch guard (switch-guard.ts) applied to the current request: its
// headers, whether it runs inside a confirmed connector action, and the
// signed-in member. Shared by the single switch (a server action) and the
// Turn all / change history routes, so all three check exactly the same thing.

import { headers } from "next/headers";
import { actingMember } from "@/lib/acting-member";
import { getStaffMember as getCurrentMember, type CurrentMember } from "@/lib/current-member"; // not the store review account
import { ONLY_THEY } from "@/lib/own-only";
import { ownOriginsOf, switchRefusal, type Refusal } from "./switch-guard";

export async function switchAdmin(method: string, requestUrl: string | null = null): Promise<{ ok: true; me: CurrentMember } | ({ ok: false } & Refusal)> {
  const h = await headers();
  const viaConnector = actingMember() !== null;
  const base = {
    method,
    authorization: h.get("authorization"),
    secFetchSite: h.get("sec-fetch-site"),
    origin: h.get("origin"),
    ownOrigins: ownOriginsOf(h.get("host"), requestUrl),
    viaConnector,
  };
  // Refuse a connector token or another origin before reading any session.
  const early = switchRefusal({ ...base, role: "SUPER_ADMIN" });
  if (early) return { ok: false, ...early };
  const me = await getCurrentMember();
  const refused = switchRefusal({ ...base, role: me?.role ?? null });
  if (refused || !me) return { ok: false, ...(refused ?? { status: 401, error: "Sign in again." }) };
  if (me.loginAs) return { ok: false, status: 403, error: ONLY_THEY };
  return { ok: true, me };
}
