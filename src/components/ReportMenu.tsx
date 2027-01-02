"use client";

// The small "⋯" beside a message or an answer: report it, report the person,
// block them. One component for phone and computer: a button (no hover needed)
// opening a sheet (a card on a computer) whose choices are buttons.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { dangerButton, Glyph, IconTile, LaunchSheet, mainButton, quietButton, type SheetIcon } from "@/components/LaunchSheet";
import { fmt } from "@/lib/i18n/dict";
import { IconDots } from "@/components/icons";
import { useShell } from "@/components/shell/ShellProvider";
import { reportAiAnswer, reportStaff, setBlocked, type ReportResult } from "@/app/(app)/internal/safety-actions";

export type ReportSubject =
  /** Someone else's Team chat message; `dmId` when it is in a one-to-one chat. */
  | { kind: "message"; messageId: string; dmId?: string | null; name: string }
  /** The other person of a one-to-one chat. */
  | { kind: "dm"; dmId: string; blocked: boolean; name: string }
  | { kind: "ai"; conversationId: string; draftId?: string; messageId?: string };

type Step = "menu" | "message" | "person" | "ai" | "block" | "thanks";

const choice = "flex min-h-14 w-full items-center gap-3 rounded-[16px] border border-[var(--color-border)] px-4 py-3 text-left text-[15px] font-semibold hover:bg-[var(--color-surface-2)] disabled:opacity-60";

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

  return (
    <>
      <button
        type="button"
        onClick={open}
        aria-label={subject.kind === "ai" ? L.reportAnswer : L.menu}
        title={subject.kind === "ai" ? L.reportAnswer : L.menu}
        aria-haspopup="dialog"
        className={`relative grid h-8 w-8 shrink-0 place-items-center rounded-[8px] text-[var(--color-muted)] after:absolute after:-inset-1.5 hover:bg-[var(--color-surface-2)] hover:text-[var(--color-ink)] ${className}`}
      >
        <IconDots width={18} height={18} />
      </button>
      {step !== null && (
        <ReportSheet
          step={step}
          name={subject.kind === "ai" ? null : subject.name}
          message={subject.kind === "message"}
          canBlock={!!dmId}
          blocked={isBlocked}
          reason={reason}
          note={note}
          error={error}
          pending={pending}
          onClose={close}
          onStep={setStep}
          onReason={setReason}
          onNote={setNote}
          onSubmit={submit}
          onBlock={(blocked) => dmId && block(dmId, blocked)}
        />
      )}
    </>
  );
}

type Reason = keyof ReturnType<typeof useShell>["t"]["safety"]["reasons"];

/** What the open sheet draws at each step. `panel` renders it without the portal (tests). */
export function ReportSheet({
  step,
  name,
  message,
  canBlock,
  blocked,
  reason,
  note,
  error,
  pending,
  onClose,
  onStep,
  onReason,
  onNote,
  onSubmit,
  onBlock,
  frame: Frame = LaunchSheet,
}: {
  step: Step;
  /** Who the report or block is about; null for an AI answer. */
  name: string | null;
  /** A message can be reported, not only the person. */
  message: boolean;
  /** A one-to-one chat. */
  canBlock: boolean;
  blocked: boolean;
  reason: Reason | null;
  note: string;
  error: string | null;
  pending: boolean;
  onClose: () => void;
  onStep: (step: Step) => void;
  onReason: (reason: Reason) => void;
  onNote: (note: string) => void;
  onSubmit: () => void;
  onBlock: (blocked: boolean) => void;
  frame?: typeof LaunchSheet;
}) {
  const { t } = useShell();
  const L = t.safety;
  const title =
    step === "menu" ? (canBlock ? L.menu : L.report) : step === "ai" ? L.reportAnswer : step === "message" ? L.reportMessage : step === "person" ? L.reportPerson : step === "block" ? L.block : L.sentTitle;
  const line = step === "thanks" ? L.thanks : step === "block" ? L.blockAsk : name ? fmt(L.about, { name }) : undefined;
  const icon: SheetIcon | undefined = step === "thanks" ? "check" : step === "block" ? "block" : undefined;
  // Just above the button that failed, so it is on screen on a short phone too.
  const problem = error && (
    <p role="alert" className="mb-3 text-[14px] font-semibold text-[var(--color-danger)]">
      {error}
    </p>
  );
  const cancel = (
    <button type="button" onClick={onClose} className={`${quietButton} mt-2`}>
      {L.cancel}
    </button>
  );

  return (
    <Frame label={title} title={title} line={line} icon={icon} danger={step === "block"} onClose={onClose}>
      {step === "menu" && (
        <div className="mt-5 flex flex-col gap-2">
          {message && (
            <button type="button" autoFocus className={`${choice} text-[var(--color-ink)]`} onClick={() => onStep("message")}>
              <Glyph icon="chat" size={20} />
              {L.reportMessage}
            </button>
          )}
          <button type="button" autoFocus={!message} className={`${choice} text-[var(--color-ink)]`} onClick={() => onStep("person")}>
            <Glyph icon="flag" size={20} />
            {L.reportPerson}
          </button>
          {problem}
          {canBlock && (
            <button type="button" className={`${choice} text-[var(--color-danger)]`} disabled={pending} onClick={() => (blocked ? onBlock(false) : onStep("block"))}>
              <Glyph icon="block" size={20} />
              {blocked ? L.unblock : L.block}
            </button>
          )}
          {cancel}
        </div>
      )}
      {step === "block" && (
        <div className="mt-4 flex flex-col">
          {name && <p className="mb-6 shrink-0 break-words rounded-[16px] bg-[var(--color-surface-2)] px-4 py-3 text-[16px] font-semibold text-[var(--color-ink)]">{name}</p>}
          {problem}
          <button type="button" autoFocus className={dangerButton} disabled={pending} onClick={() => onBlock(true)}>
            {L.block}
          </button>
          {cancel}
        </div>
      )}
      {(step === "message" || step === "person" || step === "ai") && (
        <form
          className="mt-4 flex flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}
        >
          <fieldset>
            <legend className="mb-1 text-[15px] font-semibold text-[var(--color-ink)]">{L.why}</legend>
            {(Object.keys(L.reasons) as Reason[]).map((k, i) => (
              <label key={k} className={`flex min-h-[52px] cursor-pointer items-center gap-3 border-b border-[var(--color-border)] py-2 text-[16px] text-[var(--color-ink)] ${reason === k ? "font-semibold" : ""}`}>
                <input type="radio" name="reason" autoFocus={i === 0} checked={reason === k} onChange={() => onReason(k)} className="h-5 w-5 shrink-0 cursor-pointer appearance-none rounded-full border-2 border-[var(--color-faint)] checked:border-[6px] checked:border-[var(--color-accent)]" />
                {L.reasons[k]}
              </label>
            ))}
          </fieldset>
          <textarea
            value={note}
            onChange={(e) => onNote(e.target.value)}
            maxLength={500}
            rows={2}
            aria-label={L.note}
            placeholder={L.note}
            className="mb-4 mt-4 shrink-0 rounded-[16px] border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-3.5 text-[16px] text-[var(--color-ink)] placeholder:text-[var(--color-muted)]"
          />
          {problem}
          <button type="submit" className={mainButton} disabled={pending || !reason}>
            {L.send}
          </button>
          {cancel}
        </form>
      )}
      {step === "thanks" && (
        <button type="button" autoFocus className={`${mainButton} mt-6`} onClick={onClose}>
          {L.close}
        </button>
      )}
    </Frame>
  );
}

/** Shown in place of a one-to-one chat I blocked. */
export function BlockedNotice({ dmId }: { dmId: string }) {
  const { t } = useShell();
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-col items-center px-5 py-10 text-center">
      <IconTile icon="block" />
      <p className="max-w-[360px] text-[15px] leading-normal text-[var(--color-ink)]">{t.safety.youBlocked}</p>
      <button
        type="button"
        className={`${mainButton} mt-5 max-w-[320px]`}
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
      {failed && <p role="alert" className="mt-3 text-[14px] font-semibold text-[var(--color-danger)]">{t.safety.failed}</p>}
    </div>
  );
}
