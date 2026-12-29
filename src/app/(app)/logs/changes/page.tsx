import Link from "next/link";
import { and, eq } from "drizzle-orm";
import { company, channel, department, member } from "@/db/schema";
import { fmt } from "@/lib/i18n/dict";
import { actionWords, fieldWords, recordWords, shown, tableWords, when, type Names, type TrailWords } from "@/lib/trail-words";
import { PageChrome } from "@/components/PageChrome";
import { getCurrentMember } from "@/lib/current-member";
import { isSuperAdmin } from "@/lib/companies";
import { getDb } from "@/db/client";
import { reviewOnly, shownPerson, isReviewEmail } from "@/lib/store-review";
import { reviewTrail } from "@/lib/review-standins";
import { getDict, getLang } from "@/lib/i18n/server";
import { isLive } from "@/lib/whatsapp/cloud-api";
import { actorLabel, readTrail, type TrailRow } from "@/lib/audit-trail";
import { maskDeep } from "@/lib/mcp/audit-trail";
import { initials, tint } from "@/lib/format";
import { LiveChip, LogsTabs } from "../LogsTabs";

// The audit trail (owner 2026-12-13): every change in this company, who made
// it, when, and each field before and after. Read-only; nothing here can
// change or remove a row (connect.audit_trail is append-only).
export const dynamic = "force-dynamic";

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

function recordHref(r: TrailRow): string | null {
  if (r.conversationId) return `/inbox/${r.conversationId}`;
  if (r.table === "payment" && r.recordId) return `/payments?p=${encodeURIComponent(r.recordId)}`;
  if (r.contactId) return `/contacts?id=${encodeURIComponent(r.contactId)}`;
  return null;
}

const HIDDEN = /^(via|tier|status_code|actionId|action_id|.*(approval|confirmation|draft)_?[Ii]d)$/;

function Fields({ r, w, names, locale }: { r: TrailRow; w: TrailWords; names: Names; locale: string }) {
  const before = (maskDeep(r.before) as Record<string, unknown> | null) ?? {};
  const after = (maskDeep(r.after) as Record<string, unknown> | null) ?? {};
  // Internal ids and the connector's own bookkeeping say nothing to a person.
  const keys = (r.changed ?? Object.keys(r.action === "delete" ? before : after)).filter((k) => !HIDDEN.test(k));
  const detail = r.detail && Object.fromEntries(Object.entries(r.detail as Record<string, unknown>).filter(([k]) => !HIDDEN.test(k)));
  if (!keys.length && !detail) return null;
  const show = (v: unknown) => shown(w, v, names, locale);
  return (
    <div className="mt-1.5 flex flex-col gap-0.5 text-[11.5px] text-[var(--color-muted)]">
      {keys.slice(0, 12).map((k) => (
        <div key={k} className="truncate">
          <span className="text-[var(--color-ink)]">{fieldWords(w, k)}</span>:{" "}
          {r.action === "create" || r.action === "reply" ? show(after[k]) : r.action === "delete" ? show(before[k]) : `${show(before[k])} → ${show(after[k])}`}
        </div>
      ))}
      {keys.length > 12 && <div>{fmt(w.more, { n: keys.length - 12 })}</div>}
      {detail && Object.keys(detail).length > 0 && <div className="truncate">{show(maskDeep(detail))}</div>}
    </div>
  );
}

export default async function ChangeHistoryPage({ searchParams }: { searchParams: Promise<SP> }) {
  const me = await getCurrentMember();
  if (!me) return null;
  const t = await getDict();
  const L = t.logs;
  const w = t.trail;
  const locale = (await getLang()) === "zh" ? "zh-CN" : "en-GB";
  const sp = await searchParams;
  const record = one(sp.record).trim().slice(0, 80);
  const table = one(sp.table).trim().slice(0, 40);
  const trail = await readTrail(getDb(), { scope: { kind: "company" }, companyId: me.companyId, recordId: record || null, table: table || null, limit: 200 });
  // The store review account sees only what itself, the invented colleagues or the system did to demo rows (lib/review-standins.ts).
  const rows = reviewOnly(me) ? await reviewTrail(me, trail) : trail;
  const db = getDb();
  const [people, teams, places, numbers] = await Promise.all([
    db.query.member.findMany({ columns: { id: true, name: true }, where: and(eq(member.companyId, me.companyId), shownPerson({ id: member.id, email: member.email, companyId: member.companyId }, me.companyId)) }),
    db.query.department.findMany({ columns: { id: true, name: true }, where: eq(department.companyId, me.companyId) }),
    db.query.company.findMany({ columns: { id: true, name: true }, where: reviewOnly(me) ? eq(company.id, me.companyId) : undefined }),
    db.query.channel.findMany({ columns: { id: true, displayName: true }, where: eq(channel.companyId, me.companyId) }),
  ]);
  const names = new Map<string, string>([...people, ...teams, ...places].map((x) => [x.id, x.name]));
  for (const c of numbers) if (c.displayName) names.set(c.id, c.displayName);

  return (
    <PageChrome section="logs" page="changes" center={<LogsTabs L={L} on="changes" webhooks={isSuperAdmin(me.role) || isReviewEmail(me.email)} />} actions={<LiveChip live={isLive()} L={L} />}>
      <div className="flex flex-col gap-3 p-4">
        <p className="text-[12.5px] text-[var(--color-muted)]">{L.changesHint}</p>
        <form className="flex flex-wrap items-center gap-2">
          <input
            name="record"
            defaultValue={record}
            placeholder={L.changesFilter}
            className="h-[34px] w-full max-w-[280px] rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[13px] outline-none focus:border-[var(--color-accent)]"
          />
          {table && <input type="hidden" name="table" value={table} />}
        </form>
        {rows.length === 0 ? (
          <p className="rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-6 text-center text-[13px] text-[var(--color-faint)]">{L.changesNone}</p>
        ) : (
          <ol className="overflow-hidden rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)]">
            {rows.map((r) => {
              const who = actorLabel(r);
              const c = tint(who);
              const href = recordHref(r);
              return (
                <li key={r.id} className="flex gap-3 border-b border-[var(--color-border-subtle)] px-4 py-2.5 last:border-0">
                  <span
                    className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[10px] font-bold"
                    style={{ background: `color-mix(in srgb, ${c} 14%, white)`, color: c }}
                  >
                    {initials(who)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] text-[var(--color-ink)]">
                      <span className="font-semibold">{r.actorName || r.actorEmail ? who : w.bySystem}</span>{" "}
                      <span className="text-[var(--color-muted)]">
                        {actionWords(w, r.action)}
                        {r.table === "auth" ? "" : ` · ${tableWords(w, r.table)}`}
                        {r.table === "auth" ? "" : ` ${recordWords(w, r.recordId, r.after ?? r.before, names)}`}
                        {r.via && r.via !== "web" ? ` · ${w.via[r.via] ?? r.via}` : ""}
                      </span>
                      {href && (
                        <Link href={href} className="ml-2 text-[12px] text-[var(--color-accent)] hover:underline">
                          ↗
                        </Link>
                      )}
                    </div>
                    <Fields r={r} w={w} names={names} locale={locale} />
                  </div>
                  <span className="shrink-0 text-[11.5px] tabular-nums text-[var(--color-faint)]">{when(r.at, locale)}</span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </PageChrome>
  );
}
