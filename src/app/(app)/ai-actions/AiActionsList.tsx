"use client";

// The list on /ai-actions: each high-risk action the person proposed through the
// AI connector, in full (the summary with every value, and the record as it was
// when proposed), with Approve / Reject while it waits. The server action checks
// again that the clicker proposed it, that it has not expired, and that the
// record has not changed since.

import { useShell } from "@/components/shell/ShellProvider";
import { failWords } from "@/lib/failure-words";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { approveAiAction, rejectAiAction } from "@/app/(app)/inbox/ai-draft-actions";
import { ReadFailed } from "@/components/ReadFailed";
import { AiFilePreview, type AiFileView } from "@/components/AiFilePreview";
import { label, outcomeWords } from "@/lib/mcp/words";
import { primaryBtn, secondaryBtn } from "@/components/inbox/HeaderActions";

export type AiActionView = {
  id: string;
  /** Set when this action REMOVES something: what goes, whether only part, and the undo. */
  removes: { what: string; part: string | null; undo: string } | null;
  /** The audience is no longer what the card says. */
  changed: string | null;
  /** A removal that cannot be undone: the record field the person must type, and the value it must match. */
  typedField: string | null;
  typedValue: string | null;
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
  file: AiFileView | null;
};

const when = (iso: string) => new Date(iso).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function AiActionsList({ items }: { items: AiActionView[] | null }) {
  // null = the list could not be read, which is not the same as nothing waiting.
  if (!items) return <ReadFailed text="The actions waiting for your approval could not be read just now, so there may be some. Reload the page in a minute." />;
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
  const failText = useShell().t.fail;
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [typed, setTyped] = useState("");
  const open = it.status === "PENDING";
  const outcome = outcomeWords(it.status, it.note);
  // A removal that cannot be undone: Approve stays disabled until the person has
  // typed the record's own field. The real check is on the server
  // (ai-drafts.ts decideAction); this only keeps the click from being a reflex.
  const typeOk = !it.typedField || typed.trim() === (it.typedValue ?? "");
  const act = (fn: (id: string, typed?: string | null) => Promise<{ ok: true; message: string } | { ok: false; error: string }>) =>
    start(async () => {
      const r = await fn(it.id, typed.trim());
      setMsg(r.ok ? { ok: true, text: r.message } : { ok: false, text: failWords(failText, r.error) });
      router.refresh();
    });
  return (
    <div className="rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] p-4" data-testid="ai-action">
      <div className="mb-1 flex flex-wrap items-center gap-2 text-[12px] text-[var(--color-muted)]">
        <span className="rounded-[6px] bg-[var(--color-warning-soft)] px-1.5 py-0.5 font-semibold text-[var(--color-ink)]">High risk</span>
        <span>
          Proposed via {it.viaApp} · {when(it.createdAt)}
        </span>
        <span className="ml-auto font-semibold">{outcome.label}</span>
      </div>
      <p className="text-[14px] font-semibold text-[var(--color-ink)]">{it.action}</p>
      {it.removes && (
        <div className="mt-2 rounded-[8px] border border-[var(--color-danger)] bg-[var(--color-danger-soft,var(--color-surface-2))] p-2 text-[12.5px]" data-testid="ai-action-removal">
          <p className="font-semibold text-[var(--color-ink)]">{open ? "This removes" : it.status === "DONE" ? "This removed" : "This would have removed"}: {it.removes.what}</p>
          <p className="text-[var(--color-ink)]">{it.removes.part ? `${it.removes.part} — only the part named above goes.` : "The record itself goes."}</p>
          <p className="text-[var(--color-ink)]">{it.removes.undo === "none" ? "This cannot be undone." : `Undo: ${it.removes.undo}.`}</p>
        </div>
      )}
      <pre className="mt-2 whitespace-pre-wrap break-words rounded-[8px] bg-[var(--color-surface-2)] p-2 text-[12.5px] text-[var(--color-ink)]">{it.summary}</pre>
      {open && it.changed && (
        <p className="mt-2 rounded-[8px] border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-2 text-[12.5px] font-semibold text-[var(--color-ink)]" data-testid="ai-action-changed">
          {it.changed}
        </p>
      )}
      {open && it.file && <AiFilePreview file={it.file} />}
      {it.before && (
        <details className="mt-2 text-[12.5px]">
          <summary className="cursor-pointer text-[var(--color-muted)]">The record when it was proposed</summary>
          <pre className="mt-1 whitespace-pre-wrap break-words rounded-[8px] bg-[var(--color-surface-2)] p-2">{it.before}</pre>
        </details>
      )}
      {open && <p className="mt-2 text-[12px] text-[var(--color-muted)]">Expires {when(it.expiresAt)}.</p>}
      {!open && it.decidedBy && <p className="mt-2 text-[12px] text-[var(--color-muted)]">By {it.decidedBy}{it.note ? ` · ${it.note}` : ""}</p>}
      {!open && !it.decidedBy && it.note && <p className="mt-2 text-[12px] text-[var(--color-muted)]">{it.note}</p>}
      {outcome.next && <p className="mt-1 text-[12px] font-semibold text-[var(--color-ink)]">{outcome.next}</p>}
      {open && it.typedField && (
        <label className="mt-3 block text-[12.5px] text-[var(--color-ink)]">
          <span>
            To approve, type the {label(it.typedField).toLowerCase()} of the record exactly as it is shown above.
          </span>
          <input
            type="text"
            value={typed}
            onChange={(ev) => setTyped(ev.target.value)}
            data-testid="ai-action-typed"
            aria-label={`Type the ${label(it.typedField).toLowerCase()} of the record to confirm this removal`}
            className="mt-1 w-full max-w-[360px] rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1.5 text-[13px] text-[var(--color-ink)]"
          />
        </label>
      )}
      {open && (
        <div className="mt-3 flex gap-2">
          <button type="button" className={primaryBtn} data-testid="ai-action-approve" disabled={pending || !typeOk} onClick={() => act(approveAiAction)}>
            Approve
          </button>
          <button type="button" className={secondaryBtn} data-testid="ai-action-reject" disabled={pending} onClick={() => act(rejectAiAction)}>
            Reject
          </button>
        </div>
      )}
      {msg && <p className={`mt-2 text-[12.5px] font-semibold ${msg.ok ? "text-[var(--color-success)]" : "text-[var(--color-danger)]"}`}>{msg.text}</p>}
    </div>
  );
}
