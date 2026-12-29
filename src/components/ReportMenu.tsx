"use client";

// The small "⋯" beside a message or an answer: report it, report the person,
// block them. One component for phone and computer: a button (no hover needed)
// opening a dialog whose choices are buttons.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ActionDialog } from "@/components/ActionConfirm";
import { IconDots } from "@/components/icons";
import { useShell } from "@/components/shell/ShellProvider";
import { reportAiAnswer, reportStaff, setBlocked, type ReportResult } from "@/app/(app)/internal/safety-actions";

export type ReportSubject =
  /** Someone else's Team chat message; `dmId` when it is in a one-to-one chat. */
  | { kind: "message"; messageId: string; dmId?: string | null }
  /** The other person of a one-to-one chat. */
  | { kind: "dm"; dmId: string; blocked: boolean }
  | { kind: "ai"; conversationId: string; draftId?: string; messageId?: string };

type Step = "menu" | "message" | "person" | "ai" | "block" | "thanks";

const row = "min-h-11 w-full rounded-[10px] border border-[var(--color-border)] px-3 text-left text-[13.5px] text-[var(--color-ink)] hover:bg-[var(--color-surface-2)] disabled:opacity-60";
const primary = "min-h-11 rounded-[10px] bg-[var(--color-accent)] px-4 text-[13px] font-semibold text-white disabled:opacity-60";

export function ReportMenu({ subject, className = "" }: { subject: ReportSubject; className?: string }) {
  const { t } = useShell();
  const L = t.safety;
  const router = useRouter();
  const [step, setStep] = useState<Step | null>(null);
  const [reason, setReason] = useState<keyof typeof L.reasons | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const open = () => {
    setReason(null);
    setNote("");
    setError(null);
    setStep(subject.kind === "ai" ? "ai" : "menu");
  };
  const close = () => setStep(null);

  const submit = () => {
    if (!reason) return;
    setError(null);
    start(async () => {
      let r: ReportResult;
      try {
        r =
          subject.kind === "ai"
            ? await reportAiAnswer({ conversationId: subject.conversationId, draftId: subject.draftId, messageId: subject.messageId, reason, note })
            : await reportStaff({
                what: step === "person" ? "person" : "message",
                messageId: subject.kind === "message" ? subject.messageId : null,
                channelId: subject.kind === "dm" ? subject.dmId : null,
                reason,
                note,
              });
      } catch {
        return setError(L.failed);
      }
      if (!r.ok) return setError(L[r.why]);
      setStep("thanks");
    });
  };

  const block = (dmId: string, blocked: boolean) =>
    start(async () => {
      setError(null);
      const r = await setBlocked(dmId, blocked).catch(() => ({ ok: false }));
      if (!r.ok) return setError(L.failed);
      close();
      router.refresh();
    });

  const dmId = subject.kind === "ai" ? null : subject.dmId;
  const isBlocked = subject.kind === "dm" && subject.blocked;
  const title = step === "ai" ? L.reportAnswer : step === "message" ? L.reportMessage : step === "person" ? L.reportPerson : step === "block" ? L.block : L.menu;

  return (
    <>
      <button
        type="button"
        onClick={open}
        aria-label={subject.kind === "ai" ? L.reportAnswer : L.menu}
        title={subject.kind === "ai" ? L.reportAnswer : L.menu}
        aria-haspopup="dialog"
        className={`grid h-8 w-8 shrink-0 place-items-center rounded-[8px] text-[var(--color-faint)] hover:bg-[var(--color-surface-2)] hover:text-[var(--color-ink)] ${className}`}
      >
        <IconDots width={15} height={15} />
      </button>
      <ActionDialog open={step !== null} title={title} onClose={close} width="w-[380px]">
        {step === "menu" && (
          <div className="flex flex-col gap-2">
            {subject.kind === "message" && (
              <button type="button" autoFocus className={row} onClick={() => setStep("message")}>
                {L.reportMessage}
              </button>
            )}
            <button type="button" autoFocus={subject.kind === "dm"} className={row} onClick={() => setStep("person")}>
              {L.reportPerson}
            </button>
            {dmId && (
              <button type="button" className={row} disabled={pending} onClick={() => (isBlocked ? block(dmId, false) : setStep("block"))}>
                {isBlocked ? L.unblock : L.block}
              </button>
            )}
          </div>
        )}
        {step === "block" && dmId && (
          <div className="flex flex-col gap-3">
            <p className="text-[13px] text-[var(--color-ink)]">{L.blockAsk}</p>
            <button type="button" autoFocus className={primary} disabled={pending} onClick={() => block(dmId, true)}>
              {L.block}
            </button>
          </div>
        )}
        {(step === "message" || step === "person" || step === "ai") && (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-[13px] font-semibold text-[var(--color-ink)]">{L.why}</legend>
              {(Object.keys(L.reasons) as (keyof typeof L.reasons)[]).map((k, i) => (
                <label key={k} className={`${row} flex cursor-pointer items-center gap-2.5`}>
                  <input type="radio" name="reason" autoFocus={i === 0} checked={reason === k} onChange={() => setReason(k)} />
                  {L.reasons[k]}
                </label>
              ))}
            </fieldset>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={500}
              rows={2}
              aria-label={L.note}
              placeholder={L.note}
              className="rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5 text-[16px] text-[var(--color-ink)] md:text-[13px]"
            />
            <button type="submit" className={primary} disabled={pending || !reason}>
              {L.send}
            </button>
          </form>
        )}
        {step === "thanks" && (
          <div className="flex flex-col gap-3">
            <p role="status" className="text-[13.5px] text-[var(--color-ink)]">{L.thanks}</p>
            <button type="button" autoFocus className={primary} onClick={close}>
              {L.close}
            </button>
          </div>
        )}
        {error && <p role="alert" className="mt-2 text-[12.5px] font-semibold text-[var(--color-danger)]">{error}</p>}
      </ActionDialog>
    </>
  );
}

/** Shown in place of a one-to-one chat I blocked. */
export function BlockedNotice({ dmId }: { dmId: string }) {
  const { t } = useShell();
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-col items-center gap-3 px-5 py-10 text-center">
      <p className="text-[13px] text-[var(--color-muted)]">{t.safety.youBlocked}</p>
      <button
        type="button"
        className={primary}
        disabled={pending}
        onClick={() =>
          start(async () => {
            setFailed(false);
            const r = await setBlocked(dmId, false).catch(() => ({ ok: false }));
            if (!r.ok) return setFailed(true);
            router.refresh();
          })
        }
      >
        {t.safety.unblock}
      </button>
      {failed && <p role="alert" className="text-[12.5px] font-semibold text-[var(--color-danger)]">{t.safety.failed}</p>}
    </div>
  );
}
