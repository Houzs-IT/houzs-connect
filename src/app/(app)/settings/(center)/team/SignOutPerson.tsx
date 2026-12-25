"use client";

import { useState, useTransition } from "react";
import { ActionConfirm } from "@/components/ActionConfirm";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";
import { signOutPerson } from "./actions";

/** "Sign out everywhere" on a person's row: their devices and AI apps, not their access. */
export function SignOutPerson({ email, name }: { email: string; name: string }) {
  const { t } = useShell();
  const L = t.set;
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setError(null);
          setDone(false);
          setOpen(true);
        }}
        className="rounded-[6px] px-2 text-[12px] font-semibold text-[var(--color-muted)] hover:bg-[var(--color-surface-2)]"
      >
        {L.signOutAll}
      </button>
      <ActionConfirm
        open={open}
        title={fmt(L.signOutAllTitle, { name })}
        confirmLabel={L.signOutAll}
        busy={busy}
        danger
        onCancel={() => setOpen(false)}
        onConfirm={() =>
          start(async () => {
            if (done) return setOpen(false);
            const res = await signOutPerson(email);
            if (!res.ok) return setError(res.error ?? "Not found.");
            setDone(true);
          })
        }
      >
        <p>{done ? L.signOutAllDone : L.signOutAllBody}</p>
        {error && <p className="mt-2 text-[var(--color-danger)]">{error}</p>}
      </ActionConfirm>
    </>
  );
}
