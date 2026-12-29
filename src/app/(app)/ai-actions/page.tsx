import Link from "next/link";
import { isReviewEmail } from "@/lib/store-review";
import { notFound } from "next/navigation";
import { DemoCards } from "@/components/DemoCards";
import { PageChrome } from "@/components/PageChrome";
import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { getDict } from "@/lib/i18n/server";
import { listMyActions } from "@/lib/ai-drafts";
import { errorForLog } from "@/lib/safe-error";
import { AiActionsList } from "./AiActionsList";
import { aiActionViews, changedAudiences } from "./views";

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
  // The store review account: an invented draft to look at, with nothing to approve.
  if (isReviewEmail(me.email)) {
    const t = await getDict();
    return (
      <PageChrome section="settings" crumbs={[t.aiPage.crumb]}>
        <div className="max-w-[1000px] p-4 md:p-6">
          <h1 className="mb-3 text-[20px] font-semibold text-[var(--color-ink)]">{t.aiPage.title}</h1>
          <DemoCards items={[{ name: t.demo.aiDraft, state: t.demo.state, body: t.demo.aiDraftBody }]} />
        </div>
      </PageChrome>
    );
  }
  const items = await listMyActions(getDb(), me).catch((e) => {
    console.error("[ai-actions] the list could not be read", errorForLog(e));
    return null;
  });
  const views = items && aiActionViews(items, await changedAudiences(getDb(), me, items));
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
