import { Suspense } from "react";
import { redirect } from "next/navigation";
import { getCurrentMember } from "@/lib/current-member";
import { isReviewEmail } from "@/lib/store-review";
import { PageChrome } from "@/components/PageChrome";
import { ItSupport } from "@/components/it-support/ItSupport";
import { itSupportConnected } from "@/lib/it-support/hub";

/** /it-support — report a problem with Connect to IT and follow it (components/it-support). */
export default async function ItSupportPage() {
  const me = await getCurrentMember();
  if (me && isReviewEmail(me.email)) redirect("/inbox"); // lib/store-review.ts
  return (
    <PageChrome section="itSupport">
      <Suspense>
        <ItSupport connected={itSupportConnected()} />
      </Suspense>
    </PageChrome>
  );
}
