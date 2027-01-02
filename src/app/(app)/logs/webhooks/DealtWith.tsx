"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { useShell } from "@/components/shell/ShellProvider";
import { failWords } from "@/lib/failure-words";
import { closeForPerson } from "../actions";

/** Closes a row that waited for a person. */
export function DealtWith({ id }: { id: string }) {
  const router = useRouter();
  const { t } = useShell();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="mt-2">
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError(null);
            const res = await closeForPerson(id).catch((e) => ({ ok: false, error: String((e as Error)?.message ?? e) }));
            if (!res.ok) return setError(failWords(t.fail, res.error));
            router.refresh();
          })
        }
        className="h-[44px] rounded-[8px] border border-[var(--color-border)] px-3 text-[12.5px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)] disabled:opacity-40 md:h-[32px]"
      >
        {pending ? t.logs.dealtSaving : t.logs.dealtWith}
      </button>
      {error && (
        <p role="alert" className="mt-1.5 text-[11.5px] text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </div>
  );
}
