import Link from "next/link";
import { PageChrome } from "@/components/PageChrome";
import { getCurrentMember } from "@/lib/current-member";
import { getDb } from "@/db/client";
import { getDict } from "@/lib/i18n/server";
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
const TZ = "Asia/Kuala_Lumpur";

const stamp = (d: Date) =>
  d.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: TZ });

const show = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "—";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 160 ? `${s.slice(0, 157)}…` : s;
};

function recordHref(r: TrailRow): string | null {
  if (r.conversationId) return `/inbox/${r.conversationId}`;
  if (r.table === "payment" && r.recordId) return `/payments?p=${encodeURIComponent(r.recordId)}`;
  if (r.contactId) return `/contacts?id=${encodeURIComponent(r.contactId)}`;
  return null;
}

function Fields({ r }: { r: TrailRow }) {
  const before = (maskDeep(r.before) as Record<string, unknown> | null) ?? {};
  const after = (maskDeep(r.after) as Record<string, unknown> | null) ?? {};
  const keys = r.changed ?? Object.keys(r.action === "delete" ? before : after);
  if (!keys.length && !r.detail) return null;
  return (
    <div className="mt-1.5 flex flex-col gap-0.5 font-code text-[11.5px] text-[var(--color-muted)]">
      {keys.slice(0, 12).map((k) => (
        <div key={k} className="truncate">
          <span className="text-[var(--color-ink)]">{k}</span>:{" "}
          {r.action === "create" || r.action === "reply" ? show(after[k]) : r.action === "delete" ? show(before[k]) : `${show(before[k])} → ${show(after[k])}`}
        </div>
      ))}
      {keys.length > 12 && <div>+{keys.length - 12}</div>}
      {r.detail && <div className="truncate">{show(maskDeep(r.detail))}</div>}
    </div>
  );
}

export default async function ChangeHistoryPage({ searchParams }: { searchParams: Promise<SP> }) {
  const me = await getCurrentMember();
  if (!me) return null;
  const t = await getDict();
  const L = t.logs;
  const sp = await searchParams;
  const record = one(sp.record).trim().slice(0, 80);
  const table = one(sp.table).trim().slice(0, 40);
  const rows = await readTrail(getDb(), { scope: { kind: "company" }, companyId: me.companyId, recordId: record || null, table: table || null, limit: 200 });

  return (
    <PageChrome section="logs" page="changes" center={<LogsTabs L={L} on="changes" />} actions={<LiveChip live={isLive()} L={L} />}>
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
                      <span className="font-semibold">{who}</span>{" "}
                      <span className="text-[var(--color-muted)]">
                        {r.action} · {r.table}
                        {r.recordId ? ` ${r.recordId}` : ""}
                        {r.via && r.via !== "web" ? ` · ${r.via}` : ""}
                      </span>
                      {href && (
                        <Link href={href} className="ml-2 text-[12px] text-[var(--color-accent)] hover:underline">
                          ↗
                        </Link>
                      )}
                    </div>
                    <Fields r={r} />
                  </div>
                  <span className="shrink-0 text-[11.5px] tabular-nums text-[var(--color-faint)]">{stamp(r.at)}</span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </PageChrome>
  );
}
