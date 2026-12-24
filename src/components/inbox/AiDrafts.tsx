"use client";

// Replies the AI connector drafted for this chat (owner rule "in-app approval of
// AI replies"). Nothing in a draft has been sent: Approve & send runs the normal
// send as the person who clicks it; Edit lets them change the words first (a
// plain reply only); Reject drops it. Only the chat's agent or a supervisor of
// the chat gets the buttons (lib/ai-drafts.ts mayApprove; the server action
// checks again). Expired, rejected and sent drafts stay listed so nobody wonders
// where a reply went.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { approveAiDraft, rejectAiDraft } from "@/app/(app)/inbox/ai-draft-actions";
import { AiFilePreview, type AiFileView } from "@/components/AiFilePreview";
import { primaryBtn, secondaryBtn } from "@/components/inbox/HeaderActions";

export type AiDraftView = {
  id: string;
  status: "PENDING" | "SENDING" | "SENT" | "RUNNING" | "DONE" | "FAILED" | "REJECTED" | "EXPIRED";
  text: string;
  draftedBy: string;
  viaApp: string;
  createdAt: string;
  expiresAt: string;
  editable: boolean;
  decidedBy: string | null;
  note: string | null;
  file?: AiFileView | null;
};

const STATUS_LABEL: Record<AiDraftView["status"], string> = {
  PENDING: "Waiting for approval",
  SENDING: "Sending",
  SENT: "Approved and sent",
  RUNNING: "Running",
  DONE: "Approved and done",
  FAILED: "Approved, not sent",
  REJECTED: "Rejected",
  EXPIRED: "Expired, will not be sent",
};

const when = (iso: string) => new Date(iso).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function AiDrafts({ drafts, canDecide }: { drafts: AiDraftView[]; canDecide: boolean }) {
  if (!drafts.length) return null;
  return (
    <div className="border-t border-[var(--color-border)] bg-[var(--color-surface-2)] px-4 py-3" data-testid="ai-drafts">
      {drafts.map((d) => (
        <DraftCard key={d.id} d={d} canDecide={canDecide} />
      ))}
    </div>
  );
}

function DraftCard({ d, canDecide }: { d: AiDraftView; canDecide: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(d.text);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const open = d.status === "PENDING";

  const act = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      setError(null);
      const r = await fn();
      if (!r.ok) setError(r.error ?? "Not done.");
      else setEditing(false);
      router.refresh();
    });

  return (
    <div className="mb-2 rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] p-3 last:mb-0">
      <div className="mb-1 flex flex-wrap items-center gap-2 text-[12px] text-[var(--color-muted)]">
        <span className="rounded-[6px] bg-[var(--color-warning-soft)] px-1.5 py-0.5 font-semibold text-[var(--color-ink)]">Drafted by AI for {d.draftedBy}</span>
        <span>via {d.viaApp}</span>
        <span>{when(d.createdAt)}</span>
        <span className="ml-auto font-semibold">{STATUS_LABEL[d.status]}</span>
      </div>
      {editing ? (
        <textarea
          className="min-h-[72px] w-full rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-2 text-[13.5px] text-[var(--color-ink)]"
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="Edit the AI draft"
        />
      ) : (
        <p className="whitespace-pre-wrap text-[13.5px] text-[var(--color-ink)]">{d.text}</p>
      )}
      {open && canDecide && d.file && <AiFilePreview file={d.file} />}
      {d.note && !open && <p className="mt-1 text-[12px] text-[var(--color-muted)]">{d.note}</p>}
      {d.decidedBy && !open && <p className="mt-1 text-[12px] text-[var(--color-muted)]">By {d.decidedBy}</p>}
      {open && !canDecide && (
        <p className="mt-1 text-[12px] text-[var(--color-muted)]">Not sent. Only the chat&apos;s agent or a supervisor can approve it (until {when(d.expiresAt)}).</p>
      )}
      {open && canDecide && (
        <div className="mt-2 flex flex-wrap gap-2">
          {editing ? (
            <>
              <button type="button" className={primaryBtn} disabled={pending} onClick={() => act(() => approveAiDraft(d.id, text))}>
                Send edited reply
              </button>
              <button type="button" className={secondaryBtn} disabled={pending} onClick={() => { setEditing(false); setText(d.text); }}>
                Cancel edit
              </button>
            </>
          ) : (
            <>
              <button type="button" className={primaryBtn} disabled={pending} onClick={() => act(() => approveAiDraft(d.id))}>
                Approve &amp; send
              </button>
              {d.editable && (
                <button type="button" className={secondaryBtn} disabled={pending} onClick={() => setEditing(true)}>
                  Edit
                </button>
              )}
              <button type="button" className={secondaryBtn} disabled={pending} onClick={() => act(() => rejectAiDraft(d.id))}>
                Reject
              </button>
            </>
          )}
        </div>
      )}
      {error && <p className="mt-1 text-[12px] font-semibold text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}
