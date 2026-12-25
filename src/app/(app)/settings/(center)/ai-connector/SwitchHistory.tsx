"use client";

import { useShell } from "@/components/shell/ShellProvider";
import { failWords } from "@/lib/failure-words";
import { useEffect, useState } from "react";
import type { SwitchHistoryPage } from "@/lib/mcp/admin";
import { Empty, Section } from "./connector-section";

const when = (v: string | null) =>
  v ? new Date(v).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kuala_Lumpur" }).replace("Sept", "Sep") : "—";
const onOff = (on: boolean) => (on ? "On" : "Off");
const TH = "px-4 py-2 text-left text-[11.5px] font-semibold text-[var(--color-faint)] sm:px-5";
const TD = "px-4 py-2 align-top text-[12.5px] text-[var(--color-ink)] sm:px-5";
const btn = "h-[30px] rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[12px] font-semibold text-[var(--color-ink)] disabled:opacity-50";

/** Section 4: who turned which AI action switch on or off, newest first (GET /api/ai-connector/admin/switch-history). */
export function SwitchHistory({ version }: { version: string }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<SwitchHistoryPage | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const failText = useShell().t.fail;

  useEffect(() => {
    const ctl = new AbortController();
    fetch(`/api/ai-connector/admin/switch-history?page=${page}`, { signal: ctl.signal, cache: "no-store" })
      .then(async (r) => {
        const body = (await r.json().catch(() => ({}))) as SwitchHistoryPage & { error?: string };
        if (!r.ok) throw new Error(body.error ?? `Error ${r.status}`);
        setErr(null);
        setData(body);
      })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setErr(e instanceof Error ? e.message : String(e));
      });
    return () => ctl.abort();
  }, [page, version]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <Section testId="ai-section-history" title="Change history" sub="Every AI action switch change, newest first: who, when, which switch, before and after.">
      {err && <p className="px-4 py-3 text-[13px] text-[var(--color-danger)] sm:px-5">{failWords(failText, err)}</p>}
      {!err && !data && <Empty>Loading…</Empty>}
      {data && data.changes.length === 0 && <Empty>No switch has been changed yet.</Empty>}
      {data && data.changes.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px]">
            <thead className="border-b border-[var(--color-border-subtle)]">
              <tr>
                <th className={TH}>When</th>
                <th className={TH}>Who</th>
                <th className={TH}>Switch</th>
                <th className={TH}>Change</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-border-subtle)]">
              {data.changes.map((c) => (
                <tr key={c.id}>
                  <td className={`${TD} whitespace-nowrap text-[var(--color-muted)]`}>{when(c.at)}</td>
                  <td className={TD}>{c.by}</td>
                  <td className={TD}>
                    {c.name}
                    {c.note && <span className="block text-[11.5px] text-[var(--color-faint)]">{c.note}</span>}
                  </td>
                  <td className={`${TD} whitespace-nowrap`}>
                    {onOff(c.before)} → <span className={c.after ? "font-semibold" : "text-[var(--color-muted)]"}>{onOff(c.after)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && pages > 1 && (
        <div className="flex items-center justify-end gap-2 border-t border-[var(--color-border-subtle)] px-4 py-3 sm:px-5">
          <span className="text-[12px] text-[var(--color-faint)]">
            Page {data.page} of {pages}
          </span>
          <button type="button" className={btn} disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Newer
          </button>
          <button type="button" className={btn} disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Older
          </button>
        </div>
      )}
    </Section>
  );
}
