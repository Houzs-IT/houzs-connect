// Auto-assign — whether a new customer chat that no automation is handling is
// handed to an available agent automatically (least open load, online first),
// instead of sitting unassigned until someone picks it up.

import { shownBy } from "@/lib/store-review";
import { notFound } from "next/navigation";
import { and, asc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { ensureAutoAssignTable } from "@/db/ensure-auto-assign";
import { autoAssign, department } from "@/db/schema";
import { ReadFailed } from "@/components/ReadFailed";
import { PageChrome } from "@/components/PageChrome";
import { getCurrentMember } from "@/lib/current-member";
import { companyPresence } from "@/lib/presence";
import { bypassReadCache } from "@/db/fresh";
import { getDict } from "@/lib/i18n/server";
import { SettingsHead } from "../ui";
import { AutoAssignForm } from "./AutoAssignForm";
import { isAdminRole } from "@/lib/permissions";
import { isReviewEmail } from "@/lib/store-review";

export const dynamic = "force-dynamic";

export default async function AutoAssignPage() {
  const me = await getCurrentMember();
  if (!me) notFound();
  const db = getDb();
  await ensureAutoAssignTable(db).catch(() => {});

  const [row, presence, depts] = await Promise.all([
    db.query.autoAssign
      .findFirst({ where: and(eq(autoAssign.companyId, me.companyId), bypassReadCache()) })
      .catch(() => "unread" as const),
    companyPresence(me.companyId).catch(() => []),
    db.query.department
      .findMany({
        where: eq(department.companyId, me.companyId),
        columns: { id: true, name: true },
        orderBy: asc(department.name),
      })
      .catch(() => "unread" as const),
  ]);
  const t = await getDict();

  return (
    <PageChrome section="settings" page="autoAssign">
      <div className="max-w-[760px] p-4 md:p-6">
        <SettingsHead title={t.set.autoAssign} sub={t.set.aaSub} />
        {/* No form on a failed read: saving it would write "off" over the real setting. */}
        {row === "unread" || depts === "unread" ? <ReadFailed text={t.set.notRead} /> : <AutoAssignForm
          enabled={!!row?.enabled}
          departmentId={row?.departmentId ?? null}
          departments={depts}
          canEdit={isAdminRole(me.role) || isReviewEmail(me.email)}
          online={presence.filter((p) => p.online).length}
          total={presence.length}
          lastSaved={row ? { at: row.updatedAt.toISOString(), by: shownBy(me, row.updatedBy) } : null}
        />}
      </div>
    </PageChrome>
  );
}
