import { demoAnswer, hubFetch, hubFor, itJson, type Hub } from "@/lib/it-support/hub";
import { ONLY_THEY } from "@/lib/own-only";
import { demoNotice } from "@/lib/review-writes";

// "Request account removal" (App Store 5.1.1(v), Google Play). The request is an
// IT ticket filed as the signed-in person; the hub holds it, one open at a time.
// Neither handler reads anything from the browser, and nothing here deletes,
// disables or signs anyone out.

const TITLE = "Account removal request";
const OPEN = "open,in_progress,on_hold,testing,waiting_reporter";
const FAILED = "IT Support did not answer. Your request was not sent.";

/** When this person's open request was filed, null when there is none. Throws when the hub cannot say. */
async function openSince(hub: Hub): Promise<string | null> {
  const res = await hubFetch(hub, `/tickets?status=${OPEN}`);
  const body = (await res.json()) as { tickets?: { title?: string; created_at?: string }[] };
  if (!res.ok || !Array.isArray(body.tickets)) throw new Error(`hub answered ${res.status}`);
  return body.tickets.find((t) => t.title === TITLE)?.created_at ?? null;
}

function failed(err: unknown) {
  console.warn("[it-support] account removal:", err instanceof Error ? err.message : String(err));
  return itJson({ error: FAILED }, 502);
}

export async function GET() {
  const demo = await demoAnswer(() => ({ sentAt: null }));
  if (demo) return demo;
  const hub = await hubFor();
  if (hub instanceof Response) return hub;
  try {
    return itJson({ sentAt: await openSince(hub) }, 200);
  } catch (err) {
    return failed(err);
  }
}

export async function POST() {
  // The store review account: the screen shows the request as made; nothing is filed.
  const demo = await demoAnswer(() => ({ sentAt: new Date().toISOString() }));
  if (demo) {
    await demoNotice();
    return demo;
  }
  const hub = await hubFor();
  if (hub instanceof Response) return hub;
  const me = hub.me;
  if (me.loginAs) return itJson({ error: ONLY_THEY }, 403);
  try {
    const open = await openSince(hub);
    if (open) return itJson({ sentAt: open }, 200);
    const out = new FormData();
    out.set("title", TITLE);
    out.set("description", `${me.name || me.email} (${me.email}) asks for their Houzs Connect account to be removed. Please contact them. Nothing has been deleted or switched off.`);
    out.set("type", "development");
    out.set("priority", "medium");
    out.set("reporter_name", me.name || me.email);
    out.set("reporter_email", me.email);
    if (me.department?.name) out.set("reporter_department", me.department.name);
    const res = await hubFetch(hub, "/tickets", { method: "POST", body: out });
    if (!res.ok) throw new Error(`hub answered ${res.status}`);
    return itJson({ sentAt: new Date().toISOString() }, 201);
  } catch (err) {
    return failed(err);
  }
}
