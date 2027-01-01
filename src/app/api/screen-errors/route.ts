// A screen that failed in a signed-in browser (lib/screen-errors-client.ts). Only the address pattern, the error
// type and the app version are kept; lib/health-report.ts counts them for the IT Hub.

import { getCurrentMember } from "@/lib/current-member";
import { screenReport } from "@/lib/screen-errors";
import { saveScreenError } from "@/lib/screen-errors-store";

export const dynamic = "force-dynamic";

const MAX_BYTES = 2 * 1024;

export async function POST(request: Request) {
  try {
    if (!(await getCurrentMember())) return new Response("Unauthorized", { status: 401 });
    const text = await request.text();
    if (text.length > MAX_BYTES) return new Response("Bad request", { status: 400 });
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON: refused below
    }
    const report = screenReport(body);
    if (!report) return new Response("Bad request", { status: 400 });
    await saveScreenError(report);
    return new Response(null, { status: 204 });
  } catch {
    return new Response("Unavailable", { status: 503 });
  }
}
