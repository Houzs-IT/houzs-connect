"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";
import { DEMO_NOTHING_SENT } from "@/lib/review-screens";
import { syncFromErp, type SyncResult } from "../sync-actions";

/** "Sync from ERP", and what came of it. */
export function SyncButton() {
  const { t } = useShell();
  const L = t.set;
  const router = useRouter();
  const [result, setResult] = useState<SyncResult | null>(null);
  const [busy, start] = useTransition();

  const said = (r: SyncResult) =>
    r.kind === "demo"
      ? DEMO_NOTHING_SENT
      : r.kind === "done"
      ? fmt(L.syncDone, { added: r.added, changed: r.changed, off: r.switchedOff })
      : r.kind === "held"
        ? fmt(L.syncHeld, { n: r.wouldSwitchOff })
        : r.kind === "notSetUp"
          ? L.syncNotSetUp
          : r.kind === "notAllowed"
            ? L.onlyAdmins
            : L.syncFailed;

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-[12px] border border-[#f0dcb4] bg-[#fdf6ea] px-4 py-3">
      <span className="grid h-8 w-8 place-items-center rounded-full bg-[var(--color-pastel-orange)] text-[14px] font-bold text-[var(--color-pastel-orange-ink)]">⇄</span>
      <span className="min-w-0 flex-1 text-[13px] text-[var(--color-ink)]">{L.syncNote}</span>
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          start(async () => {
            setResult(null);
            setResult(await syncFromErp().catch((): SyncResult => ({ kind: "failed" })));
            router.refresh();
          })
        }
        className="h-[34px] rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[13px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)] disabled:opacity-50"
      >
        ↻ {busy ? L.syncing : L.syncNow}
      </button>
      {result && (
        <p role="status" className={`w-full text-[12.5px] ${result.kind === "done" || result.kind === "demo" ? "text-[var(--color-success)]" : "text-[var(--color-danger)]"}`}>
          {said(result)}
        </p>
      )}
    </div>
  );
}
