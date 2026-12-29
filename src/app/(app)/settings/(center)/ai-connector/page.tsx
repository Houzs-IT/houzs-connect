import { headers } from "next/headers";
import { isReviewEmail } from "@/lib/store-review";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageChrome } from "@/components/PageChrome";
import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { adminOverview, myConnector, type AdminOverview, type MyConnector } from "@/lib/mcp/admin";
import { originFor } from "@/lib/mcp/core";
import { myBriefSettings, type MyBriefSettings } from "@/lib/mcp/proactive-run";
import { listMyActions, pendingActionCount } from "@/lib/ai-drafts";
import { AiActionsList, type AiActionView } from "@/app/(app)/ai-actions/AiActionsList";
import type { Dict } from "@/lib/i18n/dict";
import { getDict } from "@/lib/i18n/server";
import { REVIEW_CONNECTOR_URL, reviewAiActions, reviewConnector } from "@/lib/review-examples";
import { aiActionViews, changedAudiences } from "@/app/(app)/ai-actions/views";
import { SettingsHead } from "../ui";
import { AiConnectorClient } from "./AiConnectorClient";
import { BriefSettings } from "./BriefSettings";
import { AiActionSwitches } from "./AiActionSwitches";
import { Section } from "./connector-section";
import { SwitchHistory } from "./SwitchHistory";

export const dynamic = "force-dynamic";

/**
 * Settings → AI Connector (owner 2026-11-25). Everyone sees their own status,
 * their connected apps and how to connect; the connector admin (Super Admin)
 * also approves people, sees every lookup, disconnects anyone and runs
 * the leak check. Personal page: no company-settings module needed. Round 4d:
 * each allowed person opts in to a morning brief / urgent alerts, shown in the app, here.
 *
 * One layout for every system (owner 2026-12-14): for the connector admin the
 * page starts with, top to bottom, (1) "Allow AI actions" with Turn all on /
 * off, (2) "AI write actions", one switch per module and the high-risk row,
 * (3) "AI actions waiting for your approval" (the /ai-actions list) and
 * (4) "Change history"; everything the page showed before follows below.
 * Everyone else sees the page as before.
 */
export default async function AiConnectorPage() {
  const me = await getCurrentMember();
  if (!me) notFound();
  // The store review account: the same screen with invented people, apps and lookups. Its real tables hold every company's.
  if (isReviewEmail(me.email)) {
    const { mine, overview, brief } = reviewConnector(me);
    const t = await getDict();
    return <Screen sub={t.demo.aiSub} me={me} mine={mine} overview={overview} brief={brief} waiting={0} approvals={reviewAiActions()} url={REVIEW_CONNECTOR_URL} words={t.aiPage} />;
  }
  const db = getDb();
  const h = await headers();
  const host = h.get("host");
  const origin = originFor(host, `${h.get("x-forwarded-proto") ?? "https"}://${host ?? "localhost"}`);
  const mine = await myConnector(db, me);
  const overview = mine.isAdmin ? await adminOverview(db) : null;
  // Round 4d: my morning brief + urgent alerts (opt-in, off by default).
  const brief = await myBriefSettings(db, me, mine.allowed);
  // Round 2 A: high-risk actions proposed through the connector wait for this person's click on /ai-actions.
  const waiting = mine.allowed ? await pendingActionCount(db, me).catch(() => null) : 0;
  const myActions = overview ? await listMyActions(db, me).catch(() => null) : [];
  const approvals = !myActions ? null : overview ? aiActionViews(myActions, await changedAudiences(db, me, myActions)).filter((x) => x.status === "PENDING") : [];
  return (
    <Screen
      sub="Ask Claude or ChatGPT about Houzs Connect with your own login. It sees only what you can see. Read-only unless the admin turns on AI actions; then a change runs only after you confirm it, and a high-risk action or a message to a customer only after a click on Approve inside Houzs Connect (AI actions page, or the chat itself)."
      me={me}
      mine={mine}
      overview={overview}
      brief={brief}
      waiting={waiting}
      approvals={approvals}
      url={`${origin}/api/mcp`}
      words={(await getDict()).aiPage}
    />
  );
}

function Screen({ sub, me, mine, overview, brief, waiting, approvals, url, words }: {
  sub: string;
  me: { name: string; email: string };
  mine: MyConnector;
  overview: AdminOverview | null;
  brief: MyBriefSettings;
  waiting: number | null;
  approvals: AiActionView[] | null;
  url: string;
  words: Dict["aiPage"];
}) {
  const switchState = overview ? [overview.actions.switches.main, ...overview.actions.list.map((x) => x.enabled)].map((on) => (on ? 1 : 0)).join("") : "";
  return (
    <PageChrome section="settings" crumbs={["AI Connector"]}>
      <div className="flex max-w-[1000px] flex-col gap-4 p-4 md:p-6">
        <SettingsHead
          title="AI Connector"
          sub={sub}
        />
        {overview && (
          <>
            <AiActionSwitches a={overview.actions} />
            <Section testId="ai-section-approvals" title={`AI actions waiting for your approval${approvals?.length ? ` (${approvals.length})` : ""}`} sub="High-risk actions you proposed through Claude or ChatGPT run only when you click Approve. Not approved within 24 hours, they expire and never run. Replies to customers wait on the chat itself.">
              <div className="px-4 py-3 sm:px-5">
                <AiActionsList items={approvals} words={words} />
              </div>
            </Section>
            <SwitchHistory version={switchState} />
          </>
        )}
        {!overview && mine.allowed && (
          <Link href="/ai-actions" className="self-start text-[13.5px] font-semibold text-[var(--color-ink)] underline">
            AI actions waiting for your approval ({waiting ?? "could not be counted just now, open to check"})
          </Link>
        )}
        <AiConnectorClient connectorUrl={url} me={{ name: me.name, email: me.email }} mine={mine} overview={overview} />
        {mine.allowed && <BriefSettings s={brief} />}
      </div>
    </PageChrome>
  );
}
