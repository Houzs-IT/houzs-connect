import { PageChrome } from "@/components/PageChrome";
import { ReadFailed } from "@/components/ReadFailed";
import { markReportDone } from "@/app/(app)/internal/safety-actions";
import { getDb } from "@/db/client";
import { ensureInternalTables } from "@/db/ensure-internal";
import { listTime } from "@/lib/format";
import { requireAdmin } from "@/lib/full-access";
import { fmt } from "@/lib/i18n/dict";
import { getDict } from "@/lib/i18n/server";
import { listReports } from "@/lib/staff-safety";
import { SettingsHead } from "../ui";

export const dynamic = "force-dynamic";

/** Team chat and AI answer reports, for those who manage users. */
export default async function ReportsPage() {
  const me = await requireAdmin("reports");
  const t = await getDict();
  const L = t.safety;
  const reports = await ensureInternalTables(getDb())
    .then(() => listReports(getDb(), me))
    .catch(() => null);
  return (
    <PageChrome section="settings" crumbs={[L.pageTitle]}>
      <div className="flex max-w-[880px] flex-col gap-3 p-4 md:p-6">
        <SettingsHead title={L.pageTitle} sub={L.pageSub} />
        {!reports ? (
          <ReadFailed text={L.pageUnread} />
        ) : (
          <>
            {reports.length === 0 && <p className="text-[13px] text-[var(--color-muted)]">{L.pageNone}</p>}
            {reports.map((r) => (
              <section key={r.id} className="rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5 text-[13px]">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-semibold text-[var(--color-ink)]">
                    {L.kinds[r.kind]}
                    {r.reported ? ` · ${r.reported}` : ""} · {L.reasons[r.reason]}
                  </span>
                  <span className="text-[12px] text-[var(--color-faint)]">{listTime(r.at)}</span>
                </div>
                <p className="mt-0.5 text-[12px] text-[var(--color-muted)]">
                  {fmt(L.reportedBy, { name: r.reporter ?? "-" })}
                  {r.channel ? ` · #${r.channel}` : ""}
                </p>
                {r.excerpt && <p className="mt-2 whitespace-pre-wrap break-words rounded-[8px] bg-[var(--color-surface-2)] p-2 text-[var(--color-ink)]">{r.excerpt}</p>}
                {r.note && <p className="mt-2 whitespace-pre-wrap break-words text-[var(--color-ink)]">{r.note}</p>}
                {r.done ? (
                  <p className="mt-2 text-[12px] font-semibold text-[var(--color-success)]">{L.closed}</p>
                ) : (
                  <form action={markReportDone} className="mt-2">
                    <input type="hidden" name="id" value={r.id} />
                    <button type="submit" className="min-h-11 rounded-[8px] border border-[var(--color-border)] px-3 text-[12.5px] text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]">
                      {L.done}
                    </button>
                  </form>
                )}
              </section>
            ))}
          </>
        )}
      </div>
    </PageChrome>
  );
}
