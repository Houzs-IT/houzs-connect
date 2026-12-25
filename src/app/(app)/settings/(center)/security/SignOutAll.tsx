"use client";

import { useState, useTransition } from "react";
import { ActionConfirm } from "@/components/ActionConfirm";
import { useShell } from "@/components/shell/ShellProvider";
import { signOutAll } from "./actions";

export function SignOutAll() {
  const { t } = useShell();
  const L = t.set;
  const [open, setOpen] = useState(false);
  const [busy, start] = useTransition();

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="h-[34px] rounded-[8px] bg-[var(--color-danger-soft)] px-3.5 text-[13px] font-semibold text-[var(--color-danger)]"
      >
        {L.signOutAll}
      </button>
      <ActionConfirm open={open} title={L.signOutAll} confirmLabel={L.signOutAll} busy={busy} danger onCancel={() => setOpen(false)} onConfirm={() => start(() => signOutAll())}>
        <p>{L.signOutAllSelfSub}</p>
      </ActionConfirm>
    </>
  );
}
