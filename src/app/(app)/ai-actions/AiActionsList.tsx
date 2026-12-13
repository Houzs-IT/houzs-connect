"use client";

// The list on /ai-actions: each high-risk action the person proposed through the
// AI connector, in full (the summary with every value, and the record as it was
// when proposed), with Approve / Reject while it waits. The server action checks
// again that the clicker proposed it, that it has not expired, and that the
// record has not changed since.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { approveAiAction, rejectAiAction } from "@/app/(app)/inbox/ai-draft-actions";
import { primaryBtn, secondaryBtn } from "@/components/inbox/HeaderActions";

export type AiActionView = {
  id: string;
  action: string;
  actionId: string;
  target: string | null;
  summary: string;
  before: string | null;
  viaApp: string;
  createdAt: string;
  expiresAt: string;
  status: string;
  decidedBy: string | null;
  note: string | null;
};

const LABEL: Record<string, string> = {
  PENDING: "Waiting for your approval",
  RUNNING: "Running",
  DONE: "Approved and done",
  FAILED: "Approved, did not go through",
  REJECTED: "Rejected",
  EXPIRED: "Expired, will not run",
};

const when = (iso: string) => new Date(iso).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function AiActionsList({ items }: { items: AiActionView[] }) {
  if (!items.length) return <p className="text-[13.5px] text-[var(--color-muted)]">Nothing is waiting for your approval.</p>;
  return (
    <div className="flex flex-col gap-3">
      {items.map((it) => (
        <Item key={it.id} it={it} />
      ))}
    </div>
  );
}

function Item({ it }: { it: AiActionView }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const open = it.status === "PENDING";
  const act = (fn: (id: string) => Promise<{ ok: true; message: string } | { ok: false; error: string }>) =>
    start(async () => {
      const r = await fn(it.id);
      setMsg(r.ok ? { ok: true, text: r.message } : { ok: false, text: r.error });
      router.refresh();
    });
  return (
    <div className="rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] p-4" data-testid="ai-action">
      <div className="mb-1 flex flex-wrap items-center gap-2 text-[12px] text-[var(--color-muted)]">
        <span className="rounded-[6px] bg-[var(--color-warning-soft)] px-1.5 py-0.5 font-semibold text-[var(--color-ink)]">High risk · {it.actionId}</span>
        <span>
          Proposed via {it.viaApp} · {when(it.createdAt)}
        </span>
        <span className="ml-auto font-semibold">{LABEL[it.status] ?? it.status}</span>
      </div>
      <p className="text-[14px] font-semibold text-[var(--color-ink)]">{it.action}</p>
      <pre className="mt-2 whitespace-pre-wrap break-words rounded-[8px] bg-[var(--color-surface-2)] p-2 text-[12.5px] text-[var(--color-ink)]">{it.summary}</pre>
      {it.before && (
        <details className="mt-2 text-[12.5px]">
          <summary className="cursor-pointer text-[var(--color-muted)]">The record when it was proposed</summary>
          <pre className="mt-1 whitespace-pre-wrap break-words rounded-[8px] bg-[var(--color-surface-2)] p-2">{it.before}</pre>
        </details>
      )}
      {open && <p className="mt-2 text-[12px] text-[var(--color-muted)]">Expires {when(it.expiresAt)}.</p>}
      {!open && it.decidedBy && <p className="mt-2 text-[12px] text-[var(--color-muted)]">By {it.decidedBy}{it.note ? ` · ${it.note}` : ""}</p>}
      {!open && !it.decidedBy && it.note && <p className="mt-2 text-[12px] text-[var(--color-muted)]">{it.note}</p>}
      {open && (
        <div className="mt-3 flex gap-2">
          <button type="button" className={primaryBtn} disabled={pending} onClick={() => act(approveAiAction)}>
            Approve
          </button>
          <button type="button" className={secondaryBtn} disabled={pending} onClick={() => act(rejectAiAction)}>
            Reject
          </button>
        </div>
      )}
      {msg && <p className={`mt-2 text-[12.5px] font-semibold ${msg.ok ? "text-[var(--color-success)]" : "text-[var(--color-danger)]"}`}>{msg.text}</p>}
    </div>
  );
}
