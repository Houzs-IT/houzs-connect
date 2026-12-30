"use client";

import { useState, useTransition } from "react";
import { backToMyAccount } from "@/app/login-as-actions";
import { fmt } from "@/lib/i18n/dict";
import { signInDevice } from "@/lib/sign-in-device";
import { useShell } from "./ShellProvider";

/** On every page while a Super Admin is logged in as somebody else (lib/login-as.ts), with the way back. */
export function LoginAsBar({ name, until }: { name: string; until: number }) {
  const { t } = useShell();
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const time = new Date(until).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kuala_Lumpur" });
  return (
    <div role="status" className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 bg-amber-400 px-3 py-1 text-center text-[12.5px] font-semibold leading-snug text-amber-950">
      <span className="min-w-0 break-words">
        {fmt(t.shell.loginAsBar, { name })} <span className="font-normal">{fmt(t.shell.loginAsUntil, { time })}</span>
        {error && <span role="alert"> {error}</span>}
      </span>
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          start(async () => {
            const r = await backToMyAccount(signInDevice(window) === "app").catch(() => null);
            // A full load, so nothing of the other person stays on screen.
            if (r?.ok) window.location.assign(r.go);
            else setError(r?.error ?? t.shell.loginAsFailed);
          })
        }
        className="h-8 shrink-0 rounded-[8px] bg-amber-950 px-3 text-[12.5px] font-semibold text-white disabled:opacity-60 max-sm:h-11"
      >
        {t.shell.loginAsBack}
      </button>
    </div>
  );
}
