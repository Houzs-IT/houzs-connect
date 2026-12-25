"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ActionConfirm } from "@/components/ActionConfirm";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";
import { setAutomationEnabled } from "./actions";

/**
 * Draft → Live and back, behind a confirmation that says what will pull the
 * trigger.
 *
 * `setAutomationEnabled` has existed and been authorised for a while, but
 * nothing in the app called it — there was no publish control on the list, in
 * the builder, or anywhere else, which is why every imported flow sat in Draft.
 *
 * Publishing is not a display setting: from that moment the flow fires on live
 * customer events and sends real WhatsApp messages, with nobody approving each
 * one. So the confirmation names the trigger in a full sentence, counts the
 * steps that message a customer, counts the steps that call an outside system,
 * and warns when the flow still contains placeholder steps.
 */

export interface PublishFacts {
  id: string;
  name: string;
  enabled: boolean;
  /** "every time a customer sends a message to this WhatsApp number" */
  triggerSentence: string;
  messageSteps: number;
  apiSteps: number;
  /** total placeholder steps in the flow */
  gapCount: number;
  /** how many of those stop the flow dead (Delay) */
  stopCount: number;
}

export function PublishControl({
  facts,
  size = "sm",
  liveLabel,
  draftLabel,
}: {
  facts: PublishFacts;
  /** "sm"/"md" buttons; "toggle" is the list row's Live/Draft switch — it
   *  opens the same confirmation, it never flips on its own. */
  size?: "sm" | "md" | "toggle";
  /** Labels for the toggle variant. */
  liveLabel?: string;
  draftLabel?: string;
}) {
  const router = useRouter();
  const { t } = useShell();
  const L = t.flow;
  const [open, setOpen] = useState<"publish" | "unpublish" | null>(null);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const apply = (enabled: boolean) => {
    setError(null);
    startTransition(async () => {
      const res = await setAutomationEnabled(facts.id, enabled);
      if (!res.ok) {
        setError(enabled ? L.publishFailed : L.offFailed);
        return;
      }
      setOpen(null);
      router.refresh();
    });
  };

  const pad = size === "md" ? "px-3 py-1.5 text-[12.5px]" : "px-2.5 py-1 text-[11.5px]";

  const trigger =
    size === "toggle" ? (
      <button
        type="button"
        role="switch"
        aria-checked={facts.enabled}
        onClick={() => setOpen(facts.enabled ? "unpublish" : "publish")}
        className="flex items-center gap-2"
      >
        <span
          className={`h-[22px] w-10 rounded-full p-[2px] transition-colors ${
            facts.enabled ? "bg-[var(--color-accent)]" : "bg-[var(--color-border-strong)]"
          }`}
        >
          <span
            className={`block h-[18px] w-[18px] rounded-full bg-white shadow-[0_1px_2px_rgba(17,24,16,0.2)] transition-transform ${
              facts.enabled ? "translate-x-[18px]" : ""
            }`}
          />
        </span>
        <span
          className={`text-[12px] font-semibold ${
            facts.enabled ? "text-[var(--color-success)]" : "text-[var(--color-faint)]"
          }`}
        >
          {facts.enabled ? (liveLabel ?? t.autos.badgeLive) : (draftLabel ?? t.autos.badgeDraft)}
        </span>
      </button>
    ) : null;

  return (
    <>
      {trigger ?? <button
        type="button"
        onClick={() => setOpen(facts.enabled ? "unpublish" : "publish")}
        className={
          facts.enabled
            ? `rounded-lg border border-[var(--color-border)] ${pad} text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]`
            : `rounded-lg bg-[var(--color-accent)] ${pad} font-medium text-white transition-opacity hover:opacity-90`
        }
      >
        {facts.enabled ? L.switchOff : L.publishLive}
      </button>}

      <ActionConfirm
        open={open === "publish"}
        title={fmt(L.publishNamed, { name: facts.name })}
        confirmLabel={L.publishYes}
        busyLabel={L.publishing}
        busy={pending}
        onCancel={() => setOpen(null)}
        onConfirm={() => apply(true)}
      >
        <p className="text-[var(--color-ink)]">{fmt(L.onceLive, { when: facts.triggerSentence })}</p>
        <ul className="mt-3 flex list-disc flex-col gap-1 pl-4">
          <li>{fmt(facts.messageSteps === 1 ? L.stepSendsOne : L.stepSendsMany, { n: facts.messageSteps })}</li>
          {facts.apiSteps > 0 && <li>{fmt(facts.apiSteps === 1 ? L.stepCallsOne : L.stepCallsMany, { n: facts.apiSteps })}</li>}
          <li>{L.noApprove}</li>
        </ul>
        {facts.gapCount > 0 && (
          <p className="mt-3 rounded-lg bg-[var(--color-surface-2)] px-2.5 py-2 text-[11.5px] text-[var(--color-faint)]">
            {fmt(facts.stopCount > 0 ? L.gapsStop : L.gaps, { n: facts.gapCount, stop: facts.stopCount })}
          </p>
        )}
        {error && <p className="mt-3 text-[11.5px] text-[var(--color-danger)]">{error}</p>}
        <p className="mt-3 text-[11.5px] text-[var(--color-faint)]">{L.canSwitchOff}</p>
      </ActionConfirm>

      <ActionConfirm
        open={open === "unpublish"}
        title={fmt(L.offTitle, { name: facts.name })}
        confirmLabel={L.offYes}
        busyLabel={L.switchingOff}
        busy={pending}
        danger
        onCancel={() => setOpen(null)}
        onConfirm={() => apply(false)}
      >
        <p>{fmt(L.offBody, { when: facts.triggerSentence })}</p>
        <p className="mt-2">{L.offKept}</p>
        {error && <p className="mt-2 text-[11.5px] text-[var(--color-danger)]">{error}</p>}
      </ActionConfirm>
    </>
  );
}
