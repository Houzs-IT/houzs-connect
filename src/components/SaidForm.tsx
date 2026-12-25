"use client";

import { useState } from "react";
import { useShell } from "@/components/shell/ShellProvider";
import type { Said } from "@/lib/said";

/** A settings form that says so when the server changed nothing. */
export function SaidForm({ action, className, children }: { action: (data: FormData) => Promise<Said>; className?: string; children: React.ReactNode }) {
  const { t } = useShell();
  const L = t.set;
  const [said, setSaid] = useState<string | null>(null);
  const words = { ownCompany: L.noOwnCompany, lastSuper: L.noLastSuper, superOnly: L.noSuperOnly, erpGrant: L.noErpGrant, gone: L.noGone };
  return (
    <form
      className={className}
      action={async (data) => {
        const r = await action(data).catch((): Said => ({ ok: false }));
        setSaid(r.ok ? null : r.why ? words[r.why] : L.noFailed);
      }}
    >
      {children}
      {said && (
        <button
          type="button"
          role="alert"
          onClick={() => setSaid(null)}
          className="fixed inset-x-3 bottom-20 z-50 mx-auto max-w-[440px] rounded-[10px] border border-[var(--color-danger)] bg-[var(--color-surface)] px-4 py-3 text-left text-[13px] normal-case tracking-normal text-[var(--color-danger)] shadow-[var(--shadow-popover)] md:bottom-6"
        >
          {said}
        </button>
      )}
    </form>
  );
}
