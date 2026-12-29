"use client";

import { useShell } from "./ShellProvider";

/** The label the store review account sees on every screen (lib/store-review.ts). */
export function DemoLabel() {
  const { t } = useShell();
  return (
    <div role="note" className="shrink-0 bg-amber-400 px-3 py-0.5 text-center text-xs font-semibold text-amber-950">
      {t.demo.label}
    </div>
  );
}
