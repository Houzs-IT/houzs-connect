// Page timings from a signed-in browser (components/shell/PageTimer.tsx). Answers
// at once; lib/page-speed-hub.ts passes them on to the IT Hub afterwards.

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getCurrentMember } from "@/lib/current-member";
import { pageSpeedRows, sendPageSpeedToHub } from "@/lib/page-speed-hub";

export const dynamic = "force-dynamic";

/** 100 rows are well under this; the hub takes no more either. */
const MAX_BYTES = 64 * 1024;

export async function POST(request: Request) {
  try {
    const me = await getCurrentMember();
    if (!me) return new Response("Unauthorized", { status: 401 });
    if (Number(request.headers.get("content-length")) > MAX_BYTES) return new Response("Bad request", { status: 400 });
    const rows = pageSpeedRows(await request.json().catch(() => null));
    if (!rows) return new Response("Bad request", { status: 400 });
    const { env, ctx } = getCloudflareContext();
    ctx.waitUntil(sendPageSpeedToHub(env, me, rows));
    return new Response(null, { status: 204 });
  } catch {
    return new Response("Unavailable", { status: 503 });
  }
}
