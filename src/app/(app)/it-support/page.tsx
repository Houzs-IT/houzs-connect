import { Suspense } from "react";
import { getCurrentMember } from "@/lib/current-member";
import { isReviewEmail } from "@/lib/store-review";
import { PageChrome } from "@/components/PageChrome";
import { ItSupport } from "@/components/it-support/ItSupport";
import { itSupportConnected } from "@/lib/it-support/hub";

/** /it-support — report a problem with Connect to IT and follow it (components/it-support). */
export default async function ItSupportPage() {
  const me = await getCurrentMember();
  const demo = !!me && isReviewEmail(me.email); // lib/store-review.ts: invented requests, nothing sent
  return (
    <PageChrome section="itSupport">
      <Suspense>
        <ItSupport connected={demo || itSupportConnected()} />
      </Suspense>
    </PageChrome>
  );
}
