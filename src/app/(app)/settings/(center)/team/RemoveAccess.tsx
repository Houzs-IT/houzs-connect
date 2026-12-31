"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ActionConfirm } from "@/components/ActionConfirm";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";
import { removeAccess } from "./actions";

/** "Remove" (PersonMenu): take a person out of Houzs Connect, after saying what that does. */
export function RemoveAccess({ email, name, onClose }: { email: string; name: string; onClose: () => void }) {
  const { t } = useShell();
  const L = t.set;
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();

  return (
    <ActionConfirm
      open
      title={fmt(L.removeTitle, { name })}
      confirmLabel={L.removeConfirm}
      busy={busy}
      danger
      onCancel={onClose}
      onConfirm={() =>
        start(async () => {
          const res = await removeAccess(email);
          if (!res.ok) return setError(res.error ?? "Could not remove access.");
          onClose();
          router.refresh();
        })
      }
    >
      <p>{L.removeBody}</p>
      {error && <p className="mt-2 text-[var(--color-danger)]">{error}</p>}
    </ActionConfirm>
  );
}
