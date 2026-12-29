"use client";

import { Fragment, useState } from "react";
import { useShell } from "@/components/shell/ShellProvider";
import type { Said } from "@/lib/said";
import { DEMO_NOTHING_SENT } from "@/lib/review-screens";

/** A settings form that says so when the server changed nothing, and shows what is saved again. */
export function SaidForm({ action, className, children }: { action: (data: FormData) => Promise<Said>; className?: string; children: React.ReactNode }) {
  const { t } = useShell();
  const L = t.set;
  const [said, setSaid] = useState<string | null>(null);
  // A picker keeps the choice it was given; a refused one starts over from the saved value.
  const [refusals, setRefusals] = useState(0);
  const words = { ownCompany: L.noOwnCompany, lastSuper: L.noLastSuper, superOnly: L.noSuperOnly, erpGrant: L.noErpGrant, gone: L.noGone, demoCompany: L.noDemoCompany, demo: DEMO_NOTHING_SENT };
  return (
    <form
      className={className}
      action={async (data) => {
        const r = await action(data).catch((): Said => ({ ok: false }));
        setSaid(r.ok ? null : r.why ? words[r.why] : L.noFailed);
        if (!r.ok) setRefusals((n) => n + 1);
      }}
    >
      <Fragment key={refusals}>{children}</Fragment>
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
