"use client";

import { useState, useTransition } from "react";
import { ActionConfirm } from "@/components/ActionConfirm";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";
import { signOutPerson } from "./actions";

/** "Sign out everywhere" for one person (PersonMenu): their devices and AI apps, not their access. */
export function SignOutPerson({ email, name, onClose }: { email: string; name: string; onClose: () => void }) {
  const { t } = useShell();
  const L = t.set;
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();

  return (
    <ActionConfirm
      open
      title={fmt(L.signOutAllTitle, { name })}
      confirmLabel={L.signOutAll}
      busy={busy}
      danger
      onCancel={onClose}
      onConfirm={() =>
        start(async () => {
          if (done) return onClose();
          const res = await signOutPerson(email);
          if (!res.ok) return setError(res.error ?? "Not found.");
          setDone(true);
        })
      }
    >
      <p>{done ? L.signOutAllDone : L.signOutAllBody}</p>
      {error && <p className="mt-2 text-[var(--color-danger)]">{error}</p>}
    </ActionConfirm>
  );
}
