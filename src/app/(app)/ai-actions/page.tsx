import Link from "next/link";
import { isReviewEmail } from "@/lib/store-review";
import { notFound } from "next/navigation";
import { PageChrome } from "@/components/PageChrome";
import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { getDict } from "@/lib/i18n/server";
import { listMyActions } from "@/lib/ai-drafts";
import { errorForLog } from "@/lib/safe-error";
import { AiActionsList } from "./AiActionsList";
import { aiActionViews, changedAudiences } from "./views";
import { reviewAiActions } from "@/lib/review-examples";

export const dynamic = "force-dynamic";

/**
 * AI actions waiting for your approval (security review round 2 A). A high-risk
 * action proposed through the AI connector is never run from the chat: the
 * person who proposed it approves or rejects it here, signed in as themselves.
 * Messages to customers wait on the chat itself (the chat's agent or a
 * supervisor approves them there).
 */
export default async function AiActionsPage() {
  const me = await getCurrentMember();
  if (!me) notFound();
  // The store review account: an invented one, and the connector's tables are not read.
  const demo = isReviewEmail(me.email);
  const items = demo ? [] : await listMyActions(getDb(), me).catch((e) => {
    console.error("[ai-actions] the list could not be read", errorForLog(e));
    return null;
  });
  const views = demo ? reviewAiActions() : items && aiActionViews(items, await changedAudiences(getDb(), me, items));
  const L = (await getDict()).aiPage;
  return (
    <PageChrome section="settings" crumbs={[L.crumb]}>
      <div className="flex max-w-[1000px] flex-col gap-4 p-4 md:p-6">
        <div>
          <h1 className="text-[20px] font-semibold text-[var(--color-ink)]">{L.title}</h1>
          <p className="mt-1 text-[13.5px] text-[var(--color-muted)]">
            {L.intro}{" "}
            <Link className="underline" href="/settings/ai-connector">
              {L.settings}
            </Link>
          </p>
        </div>
        <AiActionsList items={views} words={L} />
      </div>
    </PageChrome>
  );
}
