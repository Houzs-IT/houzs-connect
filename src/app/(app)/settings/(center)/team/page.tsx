import { notFound } from "next/navigation";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { ReadFailed } from "@/components/ReadFailed";
import { PageChrome } from "@/components/PageChrome";
import { getCurrentMember } from "@/lib/current-member";
import { getDict } from "@/lib/i18n/server";
import { openRequests } from "@/lib/access-requests";
import { can, isAdminRole } from "@/lib/permissions";
import { reviewTeam } from "@/lib/review-standins";
import { isReviewEmail } from "@/lib/store-review";
import { SettingsHead } from "../ui";
import { fetchTeam } from "./actions";
import { InvitePerson } from "./InvitePerson";
import { StagingLogin } from "./StagingLogin";
import { AccessRequests } from "./AccessRequests";
import { TeamClient } from "./TeamClient";
import { reviewRequests } from "@/lib/review-examples";

// Membership and access change from another company's actions, so never serve a
// cached matrix.
export const dynamic = "force-dynamic";

export default async function TeamPage() {
  const me = await getCurrentMember();
  if (!me) notFound();
  const t = await getDict();
  const L = t.set;
  const demo = isReviewEmail(me.email);
  const [view, canDept, canFinal, requests] = await Promise.all([
    demo ? reviewTeam(me) : fetchTeam(),
    demo || can(me, "approveDept"),
    demo || can(me, "approveFinal"),
    demo ? reviewRequests() : openRequests(me.id, true).catch(() => null),
  ]);
  const canSuper = demo || me.role === "SUPER_ADMIN";
  const block =
    (canDept || canFinal) && !requests ? (
      <ReadFailed text={L.notRead} />
    ) : (canDept || canFinal) && requests ? (
      // Stays mounted with none waiting: it holds the message about the last decision.
      <AccessRequests requests={requests} companies={view.companies} canDept={canDept} canFinal={canFinal} />
    ) : null;

  const staging = getCloudflareContext().env.CONNECT_STAGING === "1";
  const actions = view.permitted ? (
    <div className="flex items-center gap-2">
      {staging && isAdminRole(me.role) ? <StagingLogin /> : null}
      <InvitePerson />
    </div>
  ) : undefined;

  return (
    <PageChrome section="settings" page="team" actions={actions}>
      <div className="p-4 md:p-6">
        <SettingsHead title={L.teamTitle} sub={L.teamSub} />
        {!view.permitted ? (
          <div className="flex flex-col gap-4">
            {block}
            <p className="text-[13px] text-[var(--color-muted)]">{L.onlyAdmins}</p>
          </div>
        ) : (
          <TeamClient
            companies={view.companies}
            people={view.people}
            removed={view.removed}
            meEmail={me.email}
            L={L}
            roles={t.role}
            canSuper={canSuper}
            canManage={canSuper}
            canLogInAs={canSuper && !me.loginAs}
            requests={block}
          />
        )}
      </div>
    </PageChrome>
  );
}
