// What the store review account's own actions use (lib/store-review.ts). It may
// create, change and delete its invented rows where the write stays in the
// database and in the demo company: its session is in that company only
// (current-member.ts), so a write scoped to me.companyId is scoped to it.
// Anything that would go out, cost money or change something shared is answered
// here instead. Not a "use server" module.

import { cookies } from "next/headers";
import { getCurrentMember } from "@/lib/current-member";
import { DEMO_NOTHING_SENT, DEMO_NOTICE_COOKIE } from "@/lib/review-screens";
import { isReviewEmail } from "@/lib/store-review";

/** The signed-in member when it is the store review account, else null (every other rule then applies unchanged). */
export async function reviewer() {
  const me = await getCurrentMember();
  return me && isReviewEmail(me.email) ? me : null;
}

/** For an action whose screen shows no answer of its own: the app shell says it (components/shell/DemoNotice.tsx). */
export async function demoNotice(): Promise<void> {
  (await cookies()).set(DEMO_NOTICE_COOKIE, String(Date.now()), { path: "/", maxAge: 60, sameSite: "lax" });
}

/** For an action whose screen shows the refusal it is handed. */
export const nothingSent = { ok: false as const, error: DEMO_NOTHING_SENT };
