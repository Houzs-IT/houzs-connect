// The inbox's change check (lib/inbox-pulse.ts), polled by LiveRefresh instead
// of re-rendering the page. Signed-in staff only. Any failure is an error
// status, which the caller treats as "changed" and falls back to a re-render.

import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { inboxPulse } from "@/lib/inbox-pulse";

export const dynamic = "force-dynamic";

const headers = { "content-type": "application/json", "cache-control": "private, no-store" };

export async function GET() {
  const me = await getCurrentMember();
  if (!me) return new Response("Unauthorized", { status: 401, headers });
  try {
    return new Response(JSON.stringify({ v: await inboxPulse(getDb()) }), { headers });
  } catch {
    return new Response("Unavailable", { status: 503, headers });
  }
}
