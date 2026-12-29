import { and, asc, count, desc, eq, gte, ilike, lte, or, sql, type SQL } from "drizzle-orm";
import Link from "next/link";
import { getDb } from "@/db/client";
import { campaign, contact, contactTag, tag } from "@/db/schema";
import { DataTable, type DataColumn, type DataRow } from "@/components/DataTable";
import { PageChrome } from "@/components/PageChrome";
import { SecondaryMenu } from "@/components/shell/SecondaryMenu";
import { IconSearch } from "@/components/icons";
import { getCurrentMember } from "@/lib/current-member";
import { can } from "@/lib/permissions";
import { campaignCounts } from "@/lib/campaign-messages";
import { fmt } from "@/lib/i18n/dict";
import { getDict } from "@/lib/i18n/server";
import { resolveAudience } from "./audience";
import { unpackSpec, type CampaignStats } from "./spec";
import { CampaignRowMenu } from "./CampaignRowMenu";
import { ResumeButton } from "./ResumeButton";
import { DueBanner } from "./DueBanner";
import { RangePicker } from "./RangePicker";
import { CampIcon, StatusBadge, campStatus, whenLabel, type CampStatus } from "./ui";
import { tagCompanyId } from "@/lib/tag-scope";
import { isReviewEmail } from "@/lib/store-review";

// Recipient counts change whenever anyone edits a contact, and "due" is a
// question about the clock — never serve this page from a cache.
export const dynamic = "force-dynamic";

/** Campaign history rows rendered — newest first. */
const CAMPAIGN_HISTORY_LIMIT = 200;

/** `?q=` / `?from=` / `?to=` may arrive repeated; take the first. */
function one(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

const MANAGERS = new Set(["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER"]);

/** Lifecycle order when sorting by status. */
/** People a "sending" campaign has not reached yet: everyone it can message minus those already attempted. */
function leftOf(stats: CampaignStats): number {
  const reachable = (stats.total ?? 0) - (stats.skippedBlocked ?? 0) - (stats.skippedOptedOut ?? 0);
  return Math.max(0, reachable - (stats.doneIds?.length ?? 0));
}

const STATUS_RANK: Record<CampStatus, number> = { draft: 0, scheduled: 1, due: 2, sending: 3, sent: 4, failed: 5 };

export default async function CampaignsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const me = await getCurrentMember();
  if (!me) return null;
  const db = getDb();
  const sp = await searchParams;
  const t = await getDict();
  const L = t.camp;

  const q = one(sp.q).trim();
  const from = one(sp.from);
  const to = one(sp.to);
  const statusFilter = one(sp.status);

  const filters = [eq(campaign.companyId, me.companyId)];
  // The name, or the template it sends.
  if (q) filters.push(or(ilike(campaign.name, `%${q}%`), ilike(campaign.templateName, `%${q}%`)) as SQL);
  if (from) filters.push(gte(campaign.createdAt, new Date(`${from}T00:00:00+08:00`)));
  if (to) filters.push(lte(campaign.createdAt, new Date(`${to}T23:59:59+08:00`)));

  const tagCo = await tagCompanyId(db, me.companyId);
  const [rows, tagCounts, [reachable]] = await Promise.all([
    db
      .select({
        id: campaign.id,
        name: campaign.name,
        templateName: campaign.templateName,
        audience: campaign.audience,
        status: campaign.status,
        scheduleAt: campaign.scheduleAt,
        stats: campaign.stats,
        requiresApproval: campaign.requiresApproval,
        approvedByMemberId: campaign.approvedByMemberId,
        createdAt: campaign.createdAt,
        // "Has its time passed" is a clock question; Postgres answers it, on
        // the same clock `schedule_at` was written against.
        isDue: sql<boolean>`(${campaign.status} = 'scheduled' and ${campaign.scheduleAt} <= now())`,
      })
      .from(campaign)
      .where(and(...filters))
      // Newest "when" first (send time, else schedule); drafts with neither last.
      .orderBy(
        sql`coalesce(nullif(${campaign.stats} ->> 'startedAt', '')::timestamptz, ${campaign.scheduleAt}) desc nulls last`,
        desc(campaign.createdAt)
      )
      .limit(CAMPAIGN_HISTORY_LIMIT),
    // Reachable people per tag, with the same exclusions the send applies.
    db
      .select({ name: tag.name, color: tag.color, n: count(contact.id) })
      .from(tag)
      .leftJoin(contactTag, eq(contactTag.tagId, tag.id))
      .leftJoin(
        contact,
        and(eq(contact.id, contactTag.contactId), eq(contact.companyId, me.companyId), eq(contact.blocked, false), eq(contact.marketingOptIn, true))
      )
      .where(eq(tag.companyId, tagCo))
      .groupBy(tag.id, tag.name, tag.color)
      .orderBy(asc(tag.name)),
    db
      .select({ n: count() })
      .from(contact)
      .where(and(eq(contact.companyId, me.companyId), eq(contact.blocked, false), eq(contact.marketingOptIn, true))),
  ]);

  const tagBy = new Map(tagCounts.map((r) => [r.name, r]));
  const counts = await campaignCounts(rows.map((r) => r.id)).catch(() => null);

  type Row = (typeof rows)[number] & { s: CampStatus; waiting: boolean };
  const all: Row[] = rows.map((r) => {
    const s = campStatus(r.status, !!r.isDue);
    const open = s === "draft" || s === "scheduled" || s === "due";
    return { ...r, s, waiting: open && r.requiresApproval && !r.approvedByMemberId };
  });

  const n = (k: CampStatus) => all.filter((r) => r.s === k).length;
  const shown = all.filter((r) => {
    if (!statusFilter) return true;
    if (statusFilter === "approval") return r.waiting;
    if (statusFilter === "sent") return r.s === "sent";
    return r.s === statusFilter;
  });
  const due = all.filter((r) => r.s === "due");

  // Who each row reaches. Sent rows say who they matched at send time; unsent
  // rows are counted now. An attribute audience has no SQL shortcut, so it runs
  // the real resolver — only for the few unsent rows on screen.
  const attrCounts = new Map<string, number>();
  await Promise.all(
    shown
      .filter((r) => r.s !== "sent" && r.s !== "failed" && r.s !== "sending")
      .map(async (r) => {
        const spec = unpackSpec(r.audience);
        if (spec?.audience.kind === "attribute") {
          const res = await resolveAudience(db, me.companyId, spec.audience);
          attrCounts.set(r.id, res.recipients.length);
        }
      })
  );

  const audienceOf = (r: Row) => {
    const spec = unpackSpec(r.audience);
    const stats = (r.stats as CampaignStats | null) ?? {};
    const a = spec?.audience;
    let label = L.everyone;
    let dot: string | null = null;
    let people: number | null = reachable?.n ?? null;
    if (a?.kind === "tag" && a.tag) {
      const tg = tagBy.get(a.tag);
      label = fmt(L.tagAud, { tag: a.tag });
      dot = tg?.color ?? "var(--color-border-strong)";
      people = tg?.n ?? 0;
    } else if (a?.kind === "attribute" && a.attrKey) {
      label = a.attrValue ? `${a.attrKey} = ${a.attrValue}` : a.attrKey;
      people = attrCounts.get(r.id) ?? null;
    } else if (!spec) {
      // Rows from before the composer stored a spec carry only a label.
      const legacy = (r.audience ?? {}) as { kind?: string; value?: string };
      if (legacy.kind === "tag" && legacy.value) label = fmt(L.tagAud, { tag: legacy.value });
    }
    if (r.s === "sent" || r.s === "failed" || r.s === "sending") people = stats.total ?? people;
    return { label, dot, people };
  };

  const canApprove = MANAGERS.has(me.role);
  // Resume runs the same send as Send now (actions.ts ctx: the "Send campaigns" switch).
  const canSend = isReviewEmail(me.email) || (await can(me, "campaigns"));

  const columns: DataColumn[] = [
    { key: "campaign", label: L.colCampaign },
    { key: "audience", label: L.colAudience },
    { key: "result", label: L.colResult, filter: false, className: "w-[260px]" },
    { key: "when", label: L.colWhen, filter: false },
    { key: "status", label: L.colStatus },
    { key: "actions", label: "", sort: false, filter: false, align: "right", className: "w-[52px]" },
  ];

  const tableRows: DataRow[] = shown.map((r, i) => {
    const stats = (r.stats as CampaignStats | null) ?? {};
    const aud = audienceOf(r);
    const c = counts?.get(r.id);
    const sentState = r.s === "sent" || r.s === "sending" || r.s === "failed";
    const editable = r.s === "draft" || r.s === "scheduled" || r.s === "due";
    const href = editable ? `/campaigns/new?edit=${r.id}` : `/campaigns/${r.id}`;
    const at = sentState ? stats.startedAt : r.scheduleAt;
    const unread = sentState && !counts;
    const sentN = !sentState || unread ? null : c && c.sent > 0 ? c.sent : (stats.sent ?? 0);
    return {
      id: r.id,
      search: r.templateName ?? undefined,
      sort: {
        campaign: r.name,
        audience: aud.people,
        result: sentN,
        when: at ? new Date(at).getTime() : null,
        status: STATUS_RANK[r.s],
      },
      text: {
        campaign: r.name,
        audience: aud.label,
        result: unread ? "?" : sentN == null ? L.notSent : fmt(L.nSent, { n: sentN }),
        when: whenLabel(at) || null,
        status: L[r.s],
      },
      cells: {
        campaign: (
          <div className="flex min-w-0 max-w-[380px] items-center gap-3">
            <CampIcon seed={i} />
            <div className="min-w-0">
              <Link href={href} className="block truncate text-[13.5px] font-semibold text-[var(--color-ink)] hover:underline">
                {r.name}
              </Link>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11.5px]">
                <span className="rounded-[4px] border border-[var(--color-border)] px-1.5 py-px text-[11px] text-[var(--color-faint)]">
                  {r.templateName || "—"}
                </span>
                {!!stats.failed && <span className="text-[var(--color-danger)]">{fmt(L.refused, { n: stats.failed })}</span>}
                {stats.error && <span className="text-[var(--color-danger)]">{stats.error}</span>}
                {!!stats.skippedOptedOut && (
                  <span className="text-[var(--color-faint)]">{fmt(L.skippedOpt, { n: stats.skippedOptedOut })}</span>
                )}
                {!!stats.skippedBlocked && (
                  <span className="text-[var(--color-faint)]">{fmt(L.skippedBlocked, { n: stats.skippedBlocked })}</span>
                )}
              </div>
            </div>
          </div>
        ),
        audience: (
          <div className="min-w-0 max-w-[220px]">
            <div className="flex items-center gap-1.5 truncate text-[12.5px] text-[var(--color-ink)]">
              {aud.dot && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: aud.dot }} />}
              <span className="truncate">{aud.label}</span>
            </div>
            <div className="text-[11.5px] text-[var(--color-faint)]">
              {aud.people == null ? "—" : fmt(L.people, { n: aud.people.toLocaleString("en-US") })}
            </div>
          </div>
        ),
        result: !sentState ? (
          <span className="text-[12px] text-[var(--color-faint)]">{L.notSent}</span>
        ) : unread ? (
          <span className="text-[12px] text-[var(--color-danger)]" title={t.set.notRead}>{t.set.iUnknown}</span>
        ) : c && c.sent > 0 ? (
          <ResultBar sent={c.sent} read={c.read} replied={c.replied} total={Math.max(c.total, 1)} L={L} />
        ) : (stats.sent ?? 0) > 0 ? (
          // Sent before messages carried their campaign: the count only.
          <ResultBar sent={stats.sent ?? 0} read={0} replied={0} total={Math.max(stats.total ?? 0, stats.sent ?? 0, 1)} L={L} />
        ) : (
          <span className="text-[12px] text-[var(--color-muted)]">{fmt(L.nSent, { n: stats.sent ?? 0 })}</span>
        ),
        when: (
          <div className="whitespace-nowrap leading-tight">
            <div className="text-[12.5px] text-[var(--color-ink)]">{whenLabel(at) || "—"}</div>
            {!!at && <div className="mt-0.5 text-[11px] text-[var(--color-faint)]">{sentState ? L.startedL : L.scheduled}</div>}
          </div>
        ),
        status: (
          <div className="leading-tight">
            <StatusBadge s={r.s} L={L} />
            {r.s === "sending" && (
              // Audit 2026-11-28 (X3): a campaign that stopped halfway used to sit
              // under "Sent" looking finished. Say how many are left and offer Resume.
              <>
                <div className="mt-1 text-[11px] text-[var(--color-warning)]">{fmt(L.leftN, { n: leftOf(stats) })}</div>
                {canSend && <ResumeButton campaignId={r.id} />}
              </>
            )}
            {r.requiresApproval && (r.approvedByMemberId || !sentState) && (
              <div className={`mt-1 text-[11px] ${r.approvedByMemberId ? "text-[var(--color-faint)]" : "text-[var(--color-warning)]"}`}>
                {r.approvedByMemberId ? L.approved : L.waiting}
              </div>
            )}
          </div>
        ),
        actions: (
          <div className="flex justify-end">
            <CampaignRowMenu
              id={r.id}
              name={r.name}
              editable={editable}
              scheduled={r.s === "scheduled" || r.s === "due"}
              canApprove={canApprove && r.waiting}
            />
          </div>
        ),
      },
    };
  });

  return (
    <>
      <SecondaryMenu
        title={t.nav.campaigns}
        groups={[
          {
            title: L.status,
            items: [
              { href: "?", label: L.all, count: all.length },
              { href: "?status=draft", label: L.draft, count: n("draft"), dot: "var(--color-border-strong)" },
              { href: "?status=scheduled", label: L.scheduled, count: n("scheduled"), dot: "var(--color-pastel-orange-ink)" },
              { href: "?status=due", label: L.due, count: n("due"), dot: "var(--color-danger)" },
              { href: "?status=sending", label: L.sending, count: n("sending"), dot: "var(--color-accent)" },
              { href: "?status=sent", label: L.sent, count: n("sent"), dot: "var(--color-success)" },
              { href: "?status=failed", label: L.failed, count: n("failed"), dot: "var(--color-danger)" },
            ],
          },
          {
            title: L.approval,
            items: [{ href: "?status=approval", label: L.waiting, count: all.filter((r) => r.waiting).length }],
          },
        ]}
      />
      <PageChrome
        section="campaigns"
        page="allCampaigns"
        actions={
          <Link
            href="/campaigns/new"
            className="flex h-[34px] items-center gap-1.5 rounded-[8px] bg-[var(--color-accent)] px-3.5 text-[13px] font-semibold text-white shadow-[var(--shadow-primary)] hover:bg-[var(--color-accent-hi)]"
          >
            <span className="text-[16px] leading-none">+</span>
            {L.newCampaign}
          </Link>
        }
      >
        <div className="flex flex-col gap-3.5 p-4 md:p-6">
          {due.length > 0 && (
            <DueBanner
              items={due.map((d) => ({ id: d.id, name: d.name, when: whenLabel(d.scheduleAt), waiting: d.waiting }))}
            />
          )}

          <div className="flex flex-wrap items-center gap-2">
            <form className="flex h-[36px] w-full max-w-[300px] items-center gap-2 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 focus-within:border-[var(--color-accent)]">
              {statusFilter && <input type="hidden" name="status" value={statusFilter} />}
              {from && <input type="hidden" name="from" value={from} />}
              {to && <input type="hidden" name="to" value={to} />}
              <IconSearch width={15} height={15} className="text-[var(--color-faint)]" />
              <input
                name="q"
                defaultValue={q}
                placeholder={L.search}
                className="w-full bg-transparent text-[13px] outline-none placeholder:text-[var(--color-faint)]"
              />
            </form>
            <RangePicker from={from} to={to} />
          </div>

          {/* The search above runs on the server (it reaches past the rows
              loaded here); the table sorts and funnel-filters the loaded rows. */}
          <DataTable
            columns={columns}
            rows={tableRows}
            search={false}
            minWidth={980}
            stateKey="campaigns"
            cards={{ title: "campaign", actions: "actions", detail: ["status", "when", "result", "audience"] }}
            empty={q || from || to || statusFilter ? L.noMatch : L.none}
          />

          {shown.length > 0 && (
            <div className="flex flex-wrap items-center gap-4 px-1 text-[11.5px] text-[var(--color-muted)]">
              <Legend color="#a9c1f5" label={L.sentL} />
              <Legend color="var(--color-pastel-blue-ink)" label={L.readL} />
              <Legend color="var(--color-pastel-purple-ink)" label={L.repliedL} />
              <span className="ml-auto text-[11px] text-[var(--color-faint)]">{L.legendNote}</span>
            </div>
          )}
        </div>
      </PageChrome>
    </>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-2 w-2 rounded-[2px]" style={{ background: color }} />
      {label}
    </span>
  );
}

function ResultBar({
  sent,
  read,
  replied,
  total,
  L,
}: {
  sent: number;
  read: number;
  replied: number;
  total: number;
  L: { sentL: string; readL: string; repliedL: string };
}) {
  const pct = (v: number) => `${Math.min(100, (v / total) * 100)}%`;
  return (
    <div className="max-w-[262px]">
      <div className="relative h-[6px] overflow-hidden rounded-full bg-[var(--color-surface-dim)]">
        <span className="absolute inset-y-0 left-0 bg-[#a9c1f5]" style={{ width: pct(sent) }} />
        <span className="absolute inset-y-0 left-0 bg-[var(--color-pastel-blue-ink)]" style={{ width: pct(read) }} />
        <span className="absolute inset-y-0 left-0 bg-[var(--color-pastel-purple-ink)]" style={{ width: pct(replied) }} />
      </div>
      <div className="mt-1.5 flex gap-3 text-[11.5px] text-[var(--color-muted)]">
        <span>
          <b className="font-semibold text-[var(--color-ink)]">{sent}</b> {L.sentL}
        </span>
        <span>
          <b className="font-semibold text-[var(--color-ink)]">{read}</b> {L.readL}
        </span>
        <span>
          <b className="font-semibold text-[var(--color-ink)]">{replied}</b> {L.repliedL}
        </span>
      </div>
    </div>
  );
}
