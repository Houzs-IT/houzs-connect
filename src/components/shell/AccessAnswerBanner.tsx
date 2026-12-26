"use client";

import { useState } from "react";
import { useShell } from "@/components/shell/ShellProvider";
import { ACCESS_ANSWER_COOKIE, fmt } from "@/lib/i18n/dict";

/** The answer to the person's access request, once, after they sign in. OK puts it away. */
export function AccessAnswerBanner({ status, reason }: { status: "approved" | "refused"; reason: string | null }) {
  const L = useShell().t.login;
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return (
    <div role="status" className="flex shrink-0 items-center justify-center gap-3 border-b border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2 text-[13px] leading-snug text-[var(--color-ink)]">
      <span className="min-w-0 break-words">
        {status === "approved" ? L.answerApproved : L.answerRefusedKept}
        {reason ? ` ${fmt(L.answerReason, { reason })}` : ""}
      </span>
      <button
        type="button"
        onClick={() => {
          document.cookie = `${ACCESS_ANSWER_COOKIE}=; path=/; max-age=0`;
          setOpen(false);
        }}
        className="h-9 min-w-9 shrink-0 rounded-[8px] bg-[var(--color-accent)] px-3 text-[12.5px] font-semibold text-white"
      >
        OK
      </button>
    </div>
  );
}
