import { headers } from "next/headers";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageChrome } from "@/components/PageChrome";
import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { adminOverview, myConnector } from "@/lib/mcp/admin";
import { originFor } from "@/lib/mcp/core";
import { myBriefSettings } from "@/lib/mcp/proactive-run";
import { pendingActionCount } from "@/lib/ai-drafts";
import { SettingsHead } from "../ui";
import { AiConnectorClient } from "./AiConnectorClient";
import { BriefSettings } from "./BriefSettings";

export const dynamic = "force-dynamic";

/**
 * Settings → AI Connector (owner 2026-11-25). Everyone sees their own status,
 * their connected apps and how to connect; the connector admin (Super Admin)
 * also approves people, sees every lookup, disconnects anyone and runs
 * the leak check. Personal page: no company-settings module needed. Round 4d:
 * each allowed person opts in to a morning brief / urgent alerts by email here.
 */
export default async function AiConnectorPage() {
  const me = await getCurrentMember();
  if (!me) notFound();
  const db = getDb();
  const h = await headers();
  const host = h.get("host");
  const origin = originFor(host, `${h.get("x-forwarded-proto") ?? "https"}://${host ?? "localhost"}`);
  const mine = await myConnector(db, me);
  const overview = mine.isAdmin ? await adminOverview(db) : null;
  // Round 4d: my morning brief + urgent alerts (opt-in, off by default).
  const brief = await myBriefSettings(db, getCloudflareContext().env, me, mine.allowed);
  // Round 2 A: high-risk actions proposed through the connector wait for this person's click on /ai-actions.
  const waiting = mine.allowed ? await pendingActionCount(db, me).catch(() => 0) : 0;
  return (
    <PageChrome section="settings" crumbs={["AI Connector"]}>
      <div className="flex max-w-[1000px] flex-col gap-4 p-4 md:p-6">
        <SettingsHead
          title="AI Connector"
          sub="Ask Claude or ChatGPT about Houzs Connect with your own login. It sees only what you can see. Read-only unless the admin turns on AI actions; then a change runs only after you confirm it, and a high-risk action or a message to a customer only after a click on Approve inside Houzs Connect (AI actions page, or the chat itself)."
        />
        {mine.allowed && (
          <Link href="/ai-actions" className="self-start text-[13.5px] font-semibold text-[var(--color-ink)] underline">
            AI actions waiting for your approval ({waiting})
          </Link>
        )}
        <AiConnectorClient connectorUrl={`${origin}/api/mcp`} me={{ name: me.name, email: me.email }} mine={mine} overview={overview} />
        {mine.allowed && <BriefSettings s={brief} />}
      </div>
    </PageChrome>
  );
}
