import { redirect } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { company } from "@/db/schema";
import { ReadFailed } from "@/components/ReadFailed";
import { PageChrome } from "@/components/PageChrome";
import { openRequests } from "@/lib/access-requests";
import { getCurrentMember } from "@/lib/current-member";
import { getDict } from "@/lib/i18n/server";
import { can, isAdminRole } from "@/lib/permissions";
import { reviewOnly } from "@/lib/store-review";
import { SettingsHead } from "../ui";
import { DemoCards } from "@/components/DemoCards";
import { AccessRequests } from "../team/AccessRequests";

export const dynamic = "force-dynamic";

/** Access requests for whoever may approve: a department manager needs no Team page to do their step. */
export default async function RequestsPage() {
  const me = await getCurrentMember();
  if (!me) redirect("/login");
  const [canDept, canFinal] = await Promise.all([can(me, "approveDept"), can(me, "approveFinal")]);
  // Access requests belong to no company, so the store review account is shown none of them (lib/access-requests.ts).
  const only = reviewOnly(me);
  if (!only && !canDept && !canFinal) redirect("/settings/profile");
  const t = await getDict();
  const L = t.set;
  // Invented examples for the store review account: nothing to decide, and nobody's real request is read.
  if (only) {
    return (
      <PageChrome section="settings" crumbs={[L.reqPage]}>
        <div className="flex max-w-[880px] flex-col gap-4 p-4 md:p-6">
          <SettingsHead title={L.reqPage} sub={L.reqSub} />
          <DemoCards items={t.demo.requests.map(([name, body]) => ({ name, state: t.demo.state, body }))} />
        </div>
      </PageChrome>
    );
  }
  const [requests, companies] = await Promise.all([
    openRequests(me.id, canFinal || isAdminRole(me.role)).catch(() => null),
    getDb().query.company.findMany({ columns: { id: true, name: true }, where: and(eq(company.active, true), bypassReadCache()), orderBy: (c, { asc }) => asc(c.createdAt) }),
  ]);
  return (
    <PageChrome section="settings" crumbs={[L.reqPage]}>
      <div className="flex max-w-[880px] flex-col gap-4 p-4 md:p-6">
        <SettingsHead title={L.reqPage} sub={L.reqSub} />
        {!requests ? (
          <ReadFailed text={L.notRead} />
        ) : (
          <>
            {requests.length === 0 && <p className="text-[13px] text-[var(--color-muted)]">{L.reqNone}</p>}
            <AccessRequests requests={requests} companies={companies} canDept={canDept} canFinal={canFinal} />
          </>
        )}
      </div>
    </PageChrome>
  );
}
