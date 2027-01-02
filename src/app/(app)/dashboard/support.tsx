import { fmt, type Dict } from "@/lib/i18n/dict";
import { Skel } from "@/components/skeleton";
import { AreaChart } from "./charts";
import { READ_LIMIT, agentsReport, firstReplySeries, resolutionStats, supportStats } from "./queries";
import { Avatar, Badge, Card, EYEBROW, Empty } from "./ui";
import { delta, humanDuration, type PeriodWindow } from "./util";
import { DeptFilter } from "./DeptFilter";
import { companyPresence } from "@/lib/presence";
import { photoSrcs } from "@/lib/member-photo";

type S = Dict["dash"];

export async function SupportTab({
  companyId,
  w,
  s,
  dept,
}: {
  companyId: string;
  w: PeriodWindow;
  s: S;
  dept?: string;
}) {
  const [stats, report, people, res, prevRes, frt] = await Promise.all([
    supportStats(companyId, w),
    agentsReport(companyId, w, dept),
    companyPresence(companyId),
    resolutionStats(companyId, w.since),
    resolutionStats(companyId, w.prevSince, w.since),
    firstReplySeries(companyId, w),
  ]);
  const partial = report.replies.partial || frt.partial || res.partial || prevRes.partial;
  // Resolution time (created -> closed), forward-only from closed_at. Faster is
  // better, so a drop is the good direction.
  const resDelta = res.avgSec != null && prevRes.avgSec != null ? res.avgSec - prevRes.avgSec : null;
  const online = new Set(people.filter((p) => p.online).map((p) => p.id));
  const photos = await photoSrcs(report.list.map((a) => a.id));
  const onlineCount = report.list.filter((a) => online.has(a.id)).length;
  const kpis: { label: string; hint: string; dot: string; now: number; prev: number }[] = [
    { label: s.k1, hint: s.k1Hint, dot: "var(--color-accent)", now: stats.cur.total, prev: stats.prev.total },
    { label: s.k2, hint: s.k2Hint, dot: "#4fb0c6", now: stats.cur.open, prev: stats.prev.open },
    { label: s.k3, hint: s.k3Hint, dot: "var(--color-success)", now: stats.cur.closed, prev: stats.prev.closed },
    { label: s.k4, hint: s.k4Hint, dot: "var(--color-danger)", now: stats.cur.queue, prev: stats.prev.queue },
  ];
  const cols = "grid-cols-[minmax(0,2.2fr)_repeat(4,minmax(0,0.8fr))_repeat(2,minmax(0,1.2fr))]";

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {kpis.map((k) => {
          const d = delta(k.now, k.prev);
          return (
            <Card key={k.label} pad="px-5 py-[18px]">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full" style={{ background: k.dot }} />
                <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--color-muted)]">{k.label}</span>
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="text-[32px] font-medium tracking-[-0.02em] tabular-nums text-[var(--color-ink)]">{k.now}</span>
                {d != null && (
                  <span className={`text-[11.5px] font-semibold ${d >= 0 ? "text-[var(--color-success)]" : "text-[var(--color-danger)]"}`}>
                    {d >= 0 ? "↗" : "↘"} {Math.abs(d).toFixed(1)}%
                  </span>
                )}
              </div>
              <div className="text-[11.5px] text-[var(--color-faint)]">{k.hint}</div>
            </Card>
          );
        })}
      </div>

      <Card>
        <div className="mb-2.5 flex flex-wrap items-center gap-3.5">
          <span className={`flex-1 ${EYEBROW}`}>{s.supOverview}</span>
          <span className="flex items-center gap-1.5 text-[11.5px] text-[var(--color-muted)]">
            <span className="h-[2px] w-3.5 bg-[var(--color-accent)]" />
            {s.supTotal}
          </span>
          <span className="flex items-center gap-1.5 text-[11.5px] text-[var(--color-muted)]">
            <span className="h-[2px] w-3.5 bg-[var(--color-brand)]" />
            {s.supAssigned}
          </span>
        </div>
        <AreaChart
          id="sup"
          labels={w.buckets.map((b) => b.label)}
          series={[
            { name: s.supTotal, color: "var(--color-accent)", points: stats.series.map((d) => d.total) },
            { name: s.supAssigned, color: "var(--color-brand)", points: stats.series.map((d) => d.assigned), dashed: true },
          ]}
        />
      </Card>

      {partial && (
        <p role="status" className="text-[12px] text-[var(--color-warning)]">
          {fmt(s.replyPartial, { n: READ_LIMIT.toLocaleString("en-GB") })}
        </p>
      )}

      {/* Response timing: resolution-time stat + first-reply trend by day. */}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,2fr)]">
        <Card>
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full" style={{ background: "var(--color-success)" }} />
            <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--color-muted)]">{s.k5}</span>
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-[32px] font-medium tracking-[-0.02em] tabular-nums text-[var(--color-ink)]">
              {res.avgSec == null ? "—" : humanDuration(res.avgSec)}
            </span>
            {resDelta != null && Math.round(resDelta) !== 0 && (
              <span className={`text-[11.5px] font-semibold ${resDelta > 0 ? "text-[var(--color-danger)]" : "text-[var(--color-success)]"}`}>
                {resDelta > 0 ? "↗" : "↘"} {humanDuration(Math.abs(resDelta))}
              </span>
            )}
          </div>
          <div className="text-[11.5px] text-[var(--color-faint)]">{s.k5Hint}</div>
          <div className="mt-2 text-[11.5px] text-[var(--color-faint)]">{fmt(s.resCount, { n: res.n })}</div>
        </Card>
        <Card>
          <div className="mb-2.5 flex flex-wrap items-center gap-3.5">
            <span className={`flex-1 ${EYEBROW}`}>{s.frtTrend}</span>
            <span className="flex items-center gap-1.5 text-[11.5px] text-[var(--color-muted)]">
              <span className="h-[2px] w-3.5 bg-[var(--color-brand)]" />
              {s.frtTrendUnit}
            </span>
          </div>
          <AreaChart
            id="frt"
            labels={w.buckets.map((b) => b.label)}
            series={[{ name: s.frtTrend, color: "var(--color-brand)", points: frt.points }]}
          />
        </Card>
      </div>

      <Card pad="p-0" className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-4 px-[22px] py-[18px]">
          <span className={EYEBROW}>{s.agentsReport}</span>
          <span className="flex items-center gap-1.5 text-[12px] text-[var(--color-muted)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]" />
            {s.totalAgents} <b className="font-semibold text-[var(--color-ink)]">{report.list.length}</b>
          </span>
          <span className="flex items-center gap-1.5 text-[12px] text-[var(--color-muted)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-success)]" />
            {s.onlineAgents} <b className="font-semibold text-[var(--color-ink)]">{onlineCount}</b>
          </span>
          <span className="flex items-center gap-1.5 text-[12px] text-[var(--color-muted)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-border-strong)]" />
            {s.offlineAgents} <b className="font-semibold text-[var(--color-ink)]">{report.list.length - onlineCount}</b>
          </span>
          <DeptFilter depts={report.depts} value={dept ?? ""} allLabel={s.allDepts} />
        </div>
        <div className="overflow-x-auto">
          <div className="md:min-w-[820px]">
            <div className={`grid max-md:hidden ${cols} gap-2 border-y border-[var(--color-border-subtle)] bg-[var(--color-surface-2)] px-[22px] py-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--color-faint)]`}>
              <span>{s.colName}</span>
              <span>{s.colAssigned}</span>
              <span>{s.colOpen}</span>
              <span>{s.colClosed}</span>
              <span>{s.colReplied}</span>
              <span>{s.colFirst}</span>
              <span>{s.colAvg}</span>
            </div>
            {report.list.length === 0 ? (
              <div className="px-[22px] py-4">
                <Empty>{s.noData}</Empty>
              </div>
            ) : (
              report.list.map((a) => (
                <div
                  key={a.id}
                  className={`grid ${cols} max-md:grid-cols-3 max-md:[&>span:first-child]:col-span-3 max-md:[&>span[data-l]]:before:block max-md:[&>span[data-l]]:before:text-[10px] max-md:[&>span[data-l]]:before:font-semibold max-md:[&>span[data-l]]:before:uppercase max-md:[&>span[data-l]]:before:text-[var(--color-faint)] max-md:[&>span[data-l]]:before:content-[attr(data-l)] items-center gap-2 border-b border-[var(--color-border-subtle)] px-[22px] py-[11px] text-[12.5px] tabular-nums hover:bg-[var(--color-surface-2)]`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span className="relative">
                      <Avatar name={a.name} photo={photos.get(a.id)} />
                      <span
                        className={`absolute -bottom-px -right-px h-[9px] w-[9px] rounded-full border-2 border-white ${
                          online.has(a.id) ? "bg-[var(--color-success)]" : "bg-[var(--color-border-strong)]"
                        }`}
                      />
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-[var(--color-ink)]">{a.name}</span>
                      {a.dept && <span className="block text-[11px] text-[var(--color-faint)]">{a.dept}</span>}
                    </span>
                  </span>
                  <span data-l={s.colAssigned}>{a.assigned}</span>
                  <span data-l={s.colOpen} className="font-semibold">{a.open}</span>
                  <span data-l={s.colClosed}>{a.closed}</span>
                  <span data-l={s.colReplied}>{a.replied}</span>
                  <span data-l={s.colFirst} className="flex items-center gap-1.5 max-md:block">
                    {a.first == null ? "—" : humanDuration(a.first)}
                    {a.onTime != null && <Badge tone={a.onTime ? "success" : "danger"}>{a.onTime ? s.onTime : s.late}</Badge>}
                  </span>
                  <span data-l={s.colAvg}>{a.avg == null ? "—" : humanDuration(a.avg)}</span>
                </div>
              ))
            )}
          </div>
        </div>
        <div className="bg-[var(--color-surface-2)] px-[22px] py-2.5 text-[11.5px] text-[var(--color-faint)]">
          {s.supNote}
        </div>
      </Card>
    </div>
  );
}

export function SupportSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Card key={i} pad="px-5 py-[18px]">
            <Skel className="h-[11px] w-24" />
            <Skel className="mt-2 h-[32px] w-16" />
            <Skel className="mt-2 h-[11px] w-28" />
          </Card>
        ))}
      </div>
      <Card>
        <div className="skeleton h-[220px] rounded-[10px]" />
      </Card>
      <Card>
        <div className="skeleton h-[260px] rounded-[10px]" />
      </Card>
    </div>
  );
}
