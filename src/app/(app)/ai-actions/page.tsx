import Link from "next/link";
import { notFound } from "next/navigation";
import { PageChrome } from "@/components/PageChrome";
import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { listMyActions } from "@/lib/ai-drafts";
import { catalogEntry } from "@/lib/mcp/write-catalog";
import { AiActionsList, type AiActionView } from "./AiActionsList";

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
  const items = await listMyActions(getDb(), me).catch(() => []);
  const views: AiActionView[] = items.map((d) => ({
    id: d.id,
    action: catalogEntry(d.actionId)?.summary ?? d.actionId,
    actionId: d.actionId,
    target: d.target,
    summary: d.preview,
    before: d.before === null ? null : JSON.stringify(d.before, null, 2),
    viaApp: d.viaApp,
    createdAt: d.createdAt.toISOString(),
    expiresAt: d.expiresAt.toISOString(),
    status: d.status,
    decidedBy: d.decidedByName,
    note: d.note,
  }));
  return (
    <PageChrome section="settings" crumbs={["AI actions"]}>
      <div className="flex max-w-[1000px] flex-col gap-4 p-4 md:p-6">
        <div>
          <h1 className="text-[20px] font-semibold text-[var(--color-ink)]">AI actions waiting for your approval</h1>
          <p className="mt-1 text-[13.5px] text-[var(--color-muted)]">
            High-risk actions you proposed through Claude or ChatGPT run only when you click Approve here. Check every value; an action that is not approved within 24 hours expires and never runs. Replies to customers wait on the chat itself.{" "}
            <Link className="underline" href="/settings/ai-connector">
              AI Connector settings
            </Link>
          </p>
        </div>
        <AiActionsList items={views} />
      </div>
    </PageChrome>
  );
}
