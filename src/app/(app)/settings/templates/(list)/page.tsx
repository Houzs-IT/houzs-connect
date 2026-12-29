import { can } from "@/lib/permissions";
import { DEMO_NOTHING_SENT } from "@/lib/review-screens";
import { templateWriteRefusal } from "@/lib/whatsapp/template-scope";
import { asc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { reviewOnly, isReviewEmail } from "@/lib/store-review";
import { company as companyTable } from "@/db/schema";
import { headerKey, storedHeaders } from "@/lib/whatsapp/templateMedia";
import Link from "next/link";
import { DataTable, type DataColumn, type DataRow } from "@/components/DataTable";
import { PageChrome } from "@/components/PageChrome";
import { FilterPill } from "@/components/shell/FilterPill";
import { IconSearch } from "@/components/icons";
import { getCurrentMember } from "@/lib/current-member";
import { fmt } from "@/lib/i18n/dict";
import { getDict } from "@/lib/i18n/server";
import { isBound, positionalSlots } from "@/lib/automation/vars";
import {
  ANALYTICS_DAYS,
  editBlock,
  fetchTemplateAnalytics,
  readRate,
  templateConfig,
} from "@/lib/whatsapp/templates";
import { bindingKey } from "@/lib/whatsapp/templateBindings";
import { SHARED_OWNER, templateOwner, visibleOwners, type TemplateOwner } from "@/lib/whatsapp/templateCompany";
import { loadTemplateOwnerOverrides } from "@/lib/whatsapp/templateOwnerStore";
import { loadBindings, loadFieldsAndSample, loadTemplateList, needsMapping } from "@/app/(app)/templates/data";
import { StarterSetButton } from "@/app/(app)/templates/StarterSetButton";
import { TemplateSide } from "@/app/(app)/templates/TemplateSide";
import { AnalyticsIncompleteNote, AnalyticsRefusalBanner } from "@/app/(app)/templates/TemplateInsights";
import type { TemplateRowData } from "@/app/(app)/templates/types";

// Live, never cached — a template's status changes on Meta's side, not ours.
export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const CAT_TONE: Record<string, string> = {
  UTILITY: "bg-[var(--color-pastel-blue)] text-[var(--color-pastel-blue-ink)]",
  MARKETING: "bg-[var(--color-pastel-pink)] text-[var(--color-pastel-pink-ink)]",
  AUTHENTICATION: "bg-[var(--color-pastel-purple)] text-[var(--color-pastel-purple-ink)]",
};
const STATUS_TONE: Record<string, string> = {
  APPROVED: "bg-[var(--color-success-soft)] text-[var(--color-success)]",
  PENDING: "bg-[var(--color-pastel-orange)] text-[var(--color-pastel-orange-ink)]",
  REJECTED: "bg-[var(--color-danger-soft)] text-[var(--color-danger)]",
  PAUSED: "bg-[var(--color-danger-soft)] text-[var(--color-danger)]",
  DISABLED: "bg-[var(--color-surface-2)] text-[var(--color-muted)]",
};
const ICON_TONES = ["blue", "green", "orange", "purple", "pink", "cyan"];
// Company filter / column order: the companies first, brand-free last.
const OWNER_ORDER: TemplateOwner[] = ["HOUZS", "2990", "HOOKKA", "THECONTS", SHARED_OWNER];

export default async function TemplatesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const me = await getCurrentMember();
  if (!me) return null;
  const t = await getDict();
  const L = t.tf;
  const sp = await searchParams;
  const fCo = one(sp.company);
  const fCat = one(sp.category);
  const fLang = one(sp.language);
  const fStatus = one(sp.status);
  const fMap = one(sp.mapping);
  const tool = one(sp.tool);
  const q = one(sp.q).trim().toLowerCase();

  const [{ configured, templates: all, error }, bindings, { fields, sample }, companies, ownerOverrides] = await Promise.all([
    loadTemplateList(),
    loadBindings(me.companyId),
    loadFieldsAndSample(me.companyId),
    getDb().query.company.findMany({ columns: { id: true, code: true, name: true }, where: reviewOnly(me) ? eq(companyTable.id, me.companyId) : undefined, orderBy: asc(companyTable.createdAt) }),
    loadTemplateOwnerOverrides(),
  ]);

  // Whose template each one is: a manual override if one was set, otherwise the
  // brand guessed from its wording (`_2990` suffix, brand name). Every company's
  // templates share one WhatsApp Business Account, so Meta's list mixes them.
  // Labels are the company names the switcher shows; brand-free = shared.
  const detectedOwner = (x: (typeof all)[number]) => templateOwner(x);
  const ownerOf = new Map(all.map((x) => [x.id, ownerOverrides.get(x.name) ?? detectedOwner(x)]));
  const ownerLabel = (o: TemplateOwner) =>
    o === SHARED_OWNER ? L.companyShared : (companies.find((c) => c.code === o)?.name ?? o);

  // Scope the whole list to the brands this member works with — every company's
  // templates live on one shared WhatsApp account, so without this a member of
  // one brand sees (and is nagged to map {{n}} in) every other brand's
  // templates. HOUZS + 2990 are managed together; The Conts and Hookka each see
  // only their own. An unrecognised company (null) sees everything, as before.
  const myCode = companies.find((c) => c.id === me.companyId)?.code ?? null;
  const visible = visibleOwners(myCode);
  const scoped = visible ? all.filter((x) => visible.has(ownerOf.get(x.id) ?? SHARED_OWNER)) : all;

  const templates = scoped.filter(
    (x) =>
      (!fCo || ownerOf.get(x.id) === fCo) &&
      (!fCat || x.category === fCat) &&
      (!fLang || x.language === fLang) &&
      (!fStatus || x.status === fStatus) &&
      (fMap !== "missing" || needsMapping(x, bindings.map)) &&
      (!q || x.name.toLowerCase().includes(q) || (x.body ?? "").toLowerCase().includes(q))
  );

  // Delivered / read counts, asked for only for the templates on screen.
  // Meta is not asked for the store review account.
  const cfg = configured && !error && !reviewOnly(me) ? templateConfig() : null;
  const analytics = cfg ? await fetchTemplateAnalytics(cfg, templates.map((x) => x.id)) : null;
  const days = analytics?.days ?? ANALYTICS_DAYS;

  // The image / PDF each media-header template is sent with.
  const headers = await storedHeaders(getDb());
  const rows: TemplateRowData[] = templates.map((x) => ({
    id: x.id,
    name: x.name,
    language: x.language,
    category: x.category,
    status: x.status,
    body: x.body,
    header: x.header,
    footer: x.footer,
    buttons: x.buttons,
    mediaHeader: x.mediaHeader,
    headerFormat: x.headerFormat,
    headerFile: (() => {
      const f = headers.get(headerKey(x.name, x.language));
      return f ? { url: `/api/template-media/${f.id}?v=${f.updatedAt.getTime()}`, fileName: f.fileName, format: f.format } : null;
    })(),
    rejectedReason: x.rejectedReason,
    bindings: bindings.map.get(bindingKey(x.name, x.language))?.bindings ?? [],
    editBlocked: editBlock(x),
  }));
  const unmapped = scoped.filter((x) => needsMapping(x, bindings.map));
  // `?t` is an explicit pick (a tapped row). Without it the desktop sidebar
  // still previews the first row, but the mobile slide-over must stay shut —
  // it only opens on a real selection, never over the list on load.
  const explicitSelect = Boolean(one(sp.t));
  const selectedId = one(sp.t) || rows[0]?.id || "";
  const selected = rows.find((r) => r.id === selectedId) ?? null;
  const selStats = selected ? analytics?.stats.get(selected.id) : undefined;

  const keep = (extra: Record<string, string>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ company: fCo, category: fCat, language: fLang, status: fStatus, mapping: fMap, q, ...extra })) {
      if (v) p.set(k, v);
    }
    return `/settings/templates${p.size ? `?${p}` : ""}`;
  };

  const opts = (vals: string[], labels?: Record<string, string>) =>
    [...new Set(vals)].sort().map((v) => ({ value: v, label: labels?.[v] ?? v }));
  const scopedOwners = new Set(scoped.map((x) => ownerOf.get(x.id) ?? SHARED_OWNER));
  const ownerOpts = OWNER_ORDER.filter((o) => scopedOwners.has(o)).map((o) => ({
    value: o,
    label: ownerLabel(o),
  }));

  // The side panel's company picker: every owner is assignable (you can move a
  // template to a brand you don't normally see), plus the detected fallback for
  // the selected template so the "Auto" option can name it.
  const ownerPickOptions = OWNER_ORDER.map((o) => ({ value: o, label: ownerLabel(o) }));
  const selectedOverride = selected ? (ownerOverrides.get(selected.name) ?? null) : null;
  // Edit / delete / re-pin / header file: "Manage settings" and the template is this company's (CN-05).
  const selectedCanChange =
    !!selected && (isReviewEmail(me.email) || ((await can(me, "settings")) && !templateWriteRefusal(me, myCode, ownerOf.get(selected.id) ?? SHARED_OWNER)));
  const selectedDetectedLabel = selected ? ownerLabel(templateOwner(selected)) : "";

  // The rows the server filters above (pills, mapping, `q`) let through; the
  // table sorts them and narrows them further by its header funnels.
  const columns: DataColumn[] = [
    // max-w-0 + a width: the name / snippet truncate instead of widening the table.
    { key: "template", label: L.colTemplate, className: "w-[36%] max-w-0" },
    { key: "category", label: L.colCategory },
    { key: "status", label: L.colMeta },
    { key: "vars", label: L.colVars },
    { key: "read", label: fmt(L.colRead, { d: days }), filter: false },
  ];
  const tableRows: DataRow[] = rows.map((r, i) => {
    const slots = positionalSlots(r.body);
    const byIndex = new Map(r.bindings.map((b) => [b.index, b]));
    const missing = slots.filter((n) => !isBound(byIndex.get(n))).length;
    const stats = analytics?.stats.get(r.id);
    const rate = stats?.ok && stats.counts.delivered > 0 ? readRate(stats.counts) : null;
    const tone = ICON_TONES[i % ICON_TONES.length];
    const href = keep({ t: r.id });
    const statusLabel = L.statusL[r.status] ?? r.status;
    const reason = r.rejectedReason && r.rejectedReason !== "NONE" ? r.rejectedReason : null;
    const varsLabel =
      slots.length === 0 ? L.noVars : missing > 0 ? L.needsMapping : L.allMappedShort;
    const owner = ownerOf.get(r.id) ?? SHARED_OWNER;
    const companyLabel = ownerLabel(owner);
    return {
      id: r.id,
      href,
      active: r.id === selected?.id,
      search: [r.language, r.header, r.body, reason].filter(Boolean).join(" "),
      sort: { template: r.name, category: r.category, status: statusLabel, vars: missing, read: rate },
      text: { template: r.name, category: r.category, status: statusLabel, vars: varsLabel },
      cells: {
        template: (
          <span className="flex min-w-0 items-center gap-3">
            <span
              className="grid h-8 w-8 shrink-0 place-items-center rounded-full"
              style={{ background: `var(--color-pastel-${tone})`, color: `var(--color-pastel-${tone}-ink)` }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
                <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
                <path d="M8.5 12h7M8.5 9h4" />
              </svg>
            </span>
            <span className="min-w-0">
              {/* A real link for keyboard / new-tab use; the rest of the row opens the same URL. */}
              <Link href={href} scroll={false} className="block truncate text-[13.5px] font-semibold text-[var(--color-ink)]">
                {r.name}
              </Link>
              <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--color-faint)]">
                {/* Whose template this is — every company shares one WhatsApp account. */}
                <span
                  className={`shrink-0 whitespace-nowrap rounded-full border px-1.5 text-[10.5px] leading-[16px] font-medium ${
                    owner === SHARED_OWNER
                      ? "border-dashed border-[var(--color-border)]"
                      : "border-[var(--color-border)] bg-[var(--color-surface-2)] text-[var(--color-ink)]"
                  }`}
                >
                  {companyLabel}
                </span>
                <span className="truncate">
                  {r.language} · {r.header || r.body}
                </span>
              </span>
            </span>
          </span>
        ),
        category: (
          <span
            className={`inline-block rounded-[4px] px-1.5 py-px text-[10.5px] font-semibold uppercase tracking-[0.04em] ${
              CAT_TONE[r.category] ?? "bg-[var(--color-surface-2)] text-[var(--color-muted)]"
            }`}
          >
            {r.category}
          </span>
        ),
        status: (
          <span className="block min-w-0">
            <span
              className={`inline-block rounded-full px-[7px] py-px text-[10px] font-semibold uppercase tracking-[0.06em] ${
                STATUS_TONE[r.status] ?? STATUS_TONE.DISABLED
              }`}
            >
              {statusLabel}
            </span>
            {reason && (
              <span className="mt-0.5 block max-w-[180px] truncate text-[11px] text-[var(--color-danger)]" title={reason}>
                {reason}
              </span>
            )}
          </span>
        ),
        vars: (
          <span className="whitespace-nowrap text-[12px] font-medium">
            {slots.length === 0 ? (
              <span className="text-[var(--color-faint)]">{L.noVars}</span>
            ) : missing > 0 ? (
              <span className="flex items-center gap-1.5 text-[var(--color-danger)]">
                <span className="h-[7px] w-[7px] rounded-full bg-[var(--color-danger)]" />
                {fmt(L.notMapped, { n: missing })}
              </span>
            ) : (
              <span className="flex items-center gap-1.5 text-[var(--color-success)]">
                <span className="h-[7px] w-[7px] rounded-full bg-[var(--color-success)]" />
                {fmt(L.mapped, { a: slots.length, b: slots.length })}
              </span>
            )}
          </span>
        ),
        read:
          stats?.ok && rate != null ? (
            <span className="block">
              <span className="flex items-center gap-2">
                <span className="h-[5px] w-[88px] shrink-0 overflow-hidden rounded-full bg-[var(--color-surface-dim)]">
                  <span className="block h-full rounded-full bg-[var(--color-pastel-blue-ink)]" style={{ width: `${Math.round(rate * 100)}%` }} />
                </span>
                <span className="text-[12px] font-semibold tabular-nums text-[var(--color-ink)]">{Math.round(rate * 100)}%</span>
              </span>
              <span className="mt-0.5 block whitespace-nowrap text-[11px] text-[var(--color-faint)]">
                {fmt(L.delivered, { n: stats.counts.delivered.toLocaleString("en-US") })}
              </span>
            </span>
          ) : (
            <span className="text-[12px] text-[var(--color-faint)]">{stats && !stats.ok ? L.unavailable : "—"}</span>
          ),
      },
    };
  });

  return (
    <PageChrome
      section="templates"
      page="templates"
      crumbs={[]}
      actions={
        <>
          <Link
            href="/settings/templates?tool=sync"
            aria-label={L.sync}
            className="flex h-[34px] max-md:h-11 max-md:w-11 max-md:justify-center max-md:px-0 items-center gap-1.5 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[13px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
          >
            <span aria-hidden>↻</span>
            <span className="max-md:hidden">{L.sync}</span>
          </Link>
          <Link
            href="/settings/templates/new"
            className="flex h-[34px] max-md:h-11 whitespace-nowrap items-center gap-1.5 rounded-[8px] bg-[var(--color-accent)] px-3.5 text-[13px] font-semibold text-white shadow-[var(--shadow-primary)] hover:bg-[var(--color-accent-hi)]"
          >
            <span className="text-[16px] leading-none">+</span>
            {L.newTemplate}
          </Link>
        </>
      }
    >
      <div className="flex min-h-full">
        <div className="flex min-w-0 flex-1 flex-col gap-3.5 p-4 md:p-6">
          {tool === "sync" && (reviewOnly(me) || (configured && !error)) && (
            <p className="rounded-[10px] bg-[var(--color-success-soft)] px-3 py-2 text-[12.5px] text-[var(--color-success)]">
              {reviewOnly(me) ? DEMO_NOTHING_SENT : L.syncedNow}
            </p>
          )}
          {tool === "starter" && <StarterSetButton />}

          {!configured && (
            <div className="rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5">
              <h3 className="text-[14px] font-semibold text-[var(--color-ink)]">{L.notConnected}</h3>
              <p className="mt-1.5 text-[13px] text-[var(--color-muted)]">{L.notConnectedBody}</p>
            </div>
          )}
          {configured && error && (
            <p className="rounded-[12px] bg-[var(--color-danger-soft)] px-4 py-3 text-[13px] text-[var(--color-danger)]">
              {fmt(L.readError, { e: error })}
            </p>
          )}
          {bindings.error && (
            <p className="rounded-[12px] bg-[var(--color-danger-soft)] px-4 py-3 text-[12.5px] text-[var(--color-danger)]">
              {fmt(L.bindingError, { e: bindings.error })}
            </p>
          )}

          {configured && !error && !bindings.error && unmapped.length > 0 && (
            <div className="flex flex-wrap items-center gap-3.5 rounded-[12px] border border-[#f0c9c9] bg-[#fbeeee] px-4 py-3.5">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[#f6dada] text-[14px] font-bold text-[var(--color-danger)]">
                !
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold text-[var(--color-ink)]">
                  {fmt(unmapped.length === 1 ? L.unmappedOne : L.unmappedMany, { n: unmapped.length })}
                </div>
                <div className="text-[12px] text-[var(--color-muted)]">
                  {fmt(L.unmappedBody, { names: unmapped.slice(0, 3).map((x) => x.name).join(" / ") })}
                </div>
              </div>
              <Link
                href={keep({ mapping: "missing", t: unmapped[0].id })}
                className="flex h-[34px] items-center rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[13px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
              >
                {L.fixMapping}
              </Link>
            </div>
          )}

          {analytics?.refusal && <AnalyticsRefusalBanner refusal={analytics.refusal} days={analytics.days} />}
          {analytics?.incomplete && <AnalyticsIncompleteNote note={analytics.incomplete} />}

          {configured && !error && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <form className="flex h-[36px] w-full max-w-[280px] items-center gap-2 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 focus-within:border-[var(--color-accent)]">
                  {fCo && <input type="hidden" name="company" value={fCo} />}
                  {fCat && <input type="hidden" name="category" value={fCat} />}
                  {fLang && <input type="hidden" name="language" value={fLang} />}
                  {fStatus && <input type="hidden" name="status" value={fStatus} />}
                  {fMap && <input type="hidden" name="mapping" value={fMap} />}
                  <IconSearch width={15} height={15} className="text-[var(--color-faint)]" />
                  <input
                    name="q"
                    defaultValue={q}
                    placeholder={L.search}
                    className="w-full bg-transparent text-[13px] outline-none placeholder:text-[var(--color-faint)]"
                  />
                </form>
                <FilterPill param="company" label={L.company} anyLabel={L.any} options={ownerOpts} />
                <FilterPill param="category" label={L.category} anyLabel={L.any} options={opts(scoped.map((x) => x.category))} />
                <FilterPill param="language" label={L.language} anyLabel={L.any} options={opts(scoped.map((x) => x.language))} />
                <FilterPill param="status" label={L.status} anyLabel={L.any} options={opts(scoped.map((x) => x.status), L.statusL)} />
              </div>

              <DataTable
                columns={columns}
                rows={tableRows}
                search={false}
                minWidth={760}
                stateKey="templates"
                empty={scoped.length ? L.noMatch : L.none}
              />
            </>
          )}
        </div>

        <aside className="hidden w-[324px] shrink-0 border-l border-[var(--color-border)] bg-[var(--color-surface)] xl:block">
          {selected ? (
            <TemplateSide
              key={`${selected.id}-${JSON.stringify(selected.bindings)}`}
              template={selected}
              fields={fields}
              sample={sample}
              stats={selStats?.ok ? selStats.counts : null}
              statsOff={!!selStats && !selStats.ok}
              days={days}
              ownerOverride={selectedOverride}
              ownerOptions={ownerPickOptions}
              detectedLabel={selectedDetectedLabel}
              canChange={selectedCanChange}
            />
          ) : (
            <p className="p-5 text-[12.5px] text-[var(--color-faint)]">{L.selectHint}</p>
          )}
        </aside>
      </div>

      {/* Below xl the side panel is hidden, so a tapped template would show
          nothing. Give it a slide-over there instead — same panel, over a
          backdrop that closes it (back to the list, selection cleared). */}
      {selected && explicitSelect && (
        <div className="fixed inset-0 z-50 flex xl:hidden" role="dialog" aria-modal="true">
          <Link href={keep({})} aria-label={L.close} className="flex-1 bg-black/40" />
          <div className="flex w-full max-w-[380px] flex-col bg-[var(--color-surface)] shadow-[var(--shadow-primary)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] px-4 py-2.5">
              <span className="min-w-0 truncate text-[13px] font-semibold text-[var(--color-ink)]">{selected.name}</span>
              <Link
                href={keep({})}
                aria-label={L.close}
                className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[16px] leading-none text-[var(--color-muted)] hover:bg-[var(--color-surface-2)]"
              >
                ✕
              </Link>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <TemplateSide
                key={`drawer-${selected.id}-${JSON.stringify(selected.bindings)}`}
                template={selected}
                fields={fields}
                sample={sample}
                stats={selStats?.ok ? selStats.counts : null}
                statsOff={!!selStats && !selStats.ok}
                days={days}
                ownerOverride={selectedOverride}
                ownerOptions={ownerPickOptions}
                detectedLabel={selectedDetectedLabel}
                canChange={selectedCanChange}
              />
            </div>
          </div>
        </div>
      )}
    </PageChrome>
  );
}
