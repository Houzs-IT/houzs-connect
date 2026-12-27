import { Suspense } from "react";
import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { can } from "@/lib/permissions";
import { isReviewEmail } from "@/lib/store-review";
import { viewerReadOnly } from "@/lib/inbox-guard";
import { requireModule } from "@/lib/full-access";
import { companyChoices, isSuperAdmin } from "@/lib/companies";
import { getDict } from "@/lib/i18n/server";
import { getMyPhotoSrc } from "@/lib/member-photo";
import { Topbar } from "@/components/Topbar";
import { ConversationList } from "@/components/inbox/ConversationList";
import { ConversationListSkeleton } from "@/components/inbox/ConversationListSkeleton";
import { LiveRefresh } from "@/components/inbox/LiveRefresh";
import { InboxPanes, InboxTopbarSlot } from "@/components/inbox/InboxPanes";
import { ServiceMenu } from "@/components/inbox/ServiceMenu";
import { SecondaryMenuSkeleton } from "@/components/shell/SecondaryMenu";
import { getInboxScopes, scopeChannels } from "@/lib/inbox-group";
import { fetchConversations } from "./actions";

/**
 * The conversation rail. This is the inbox's expensive query — one row per
 * conversation plus its contact, agent, tags and latest message — so it lives
 * behind its own <Suspense> instead of in the layout body.
 *
 * A `loading.tsx` cannot help here: Next nests the loading boundary *under* the
 * layout, so a blocking layout fetch would still freeze the previous screen for
 * its full duration. Suspending inside the layout is what lets the Topbar and
 * the thread pane paint first.
 *
 * The query itself lives in ./actions so that "Load more" fetches through the
 * exact same code path — a second copy of it would be free to drift.
 */
async function ConversationRail() {
  const me = await getCurrentMember();
  if (!me) return null;

  const [{ items, hasMore }, scopes] = await Promise.all([fetchConversations(0), getInboxScopes()]);
  const channels = await scopeChannels(getDb(), scopes);
  const [reply, assign] = await Promise.all([can(me, "reply"), can(me, "assign")]);
  return (
    <ConversationList
      items={items}
      hasMore={hasMore}
      // In a unified inbox the person is a different member row in each company.
      me={{ id: me.id, departmentId: me.departmentId, memberIds: scopes.map((s) => s.memberId) }}
      // Rows are told "another company" against this at render time.
      homeCompanyId={me.companyId}
      showOrigin={channels.length > 1}
      // The store review account is shown no templates, so it could not finish one.
      canStart={reply && !isReviewEmail(me.email)}
      canChange={!viewerReadOnly(me.role, { reply, assign })}
    />
  );
}

export default async function InboxLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Only for people with the Inbox module (Settings → Access, lib/full-access.ts).
  // Covers /inbox and /inbox/[id] typed in by URL, not just the rail entry.
  await requireModule("inbox");
  const me = await getCurrentMember();
  if (!me) return null; // the (app) layout redirects unauthenticated users to /login

  const t = await getDict();
  return (
    <>
      {/* Counts are their own queries; the rail and thread must not wait on them. */}
      <Suspense fallback={<SecondaryMenuSkeleton title={t.nav.inbox} />}>
        <ServiceMenu me={me} />
      </Suspense>
      <div className="flex min-w-0 flex-1 flex-col">
      {/* Poll for new customer messages — no WebSockets in this app yet. Each poll
          asks /api/inbox/pulse first and re-renders only when something changed. */}
      <LiveRefresh seconds={5} pulse="/api/inbox/pulse" />
      <InboxTopbarSlot>
        <Topbar
          crumbs={[t.nav.inbox, t.page.allConversations]}
          mobileTitle={t.nav.inbox}
          current={{ ...me, photo: await getMyPhotoSrc() }}
          companies={await companyChoices(getDb(), me)}
          canCreateCompany={isSuperAdmin(me.role)}
        />
      </InboxTopbarSlot>
      <InboxPanes
        rail={
          <Suspense fallback={<ConversationListSkeleton />}>
            <ConversationRail />
          </Suspense>
        }
      >
        {children}
      </InboxPanes>
      </div>
    </>
  );
}
