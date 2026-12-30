"use client";

import { useState, useTransition } from "react";
import { logInAs } from "@/app/login-as-actions";
import { ActionConfirm } from "@/components/ActionConfirm";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";
import { signInDevice } from "@/lib/sign-in-device";

/** "Log in as" for one person (lib/login-as.ts), after saying what it does. */
export function LogInAs({ email, name, onClose }: { email: string; name: string; onClose: () => void }) {
  const { t } = useShell();
  const L = t.set;
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  return (
    <ActionConfirm
      open
      title={fmt(L.logInAsTitle, { name })}
      confirmLabel={L.logInAs}
      busy={busy}
      onCancel={onClose}
      onConfirm={() =>
        start(async () => {
          setError(null);
          const r = await logInAs(email, signInDevice(window) === "app").catch(() => null);
          // A full load, so nothing of your own account stays on screen.
          if (r?.ok) window.location.assign(r.go);
          else setError(r?.error ?? t.shell.loginAsFailed);
        })
      }
    >
      <p>{fmt(L.logInAsBody, { name })}</p>
      <p className="mt-2">{L.logInAsLimits}</p>
      {error && (
        <p role="alert" className="mt-2 text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </ActionConfirm>
  );
}
