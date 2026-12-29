"use client";

import { usePathname } from "next/navigation";
import { useShell } from "./ShellProvider";

/** Where the store review account can also type and save (inside the demo company). */
const WRITES = /^\/(inbox|internal|contacts|settings\/(profile|notifications))(\/|$)/;

/** The label the store review account sees on every screen (lib/store-review.ts). */
export function DemoLabel() {
  const path = usePathname() ?? "";
  const { t } = useShell();
  return (
    <div role="note" className="shrink-0 bg-amber-400 px-3 py-0.5 text-center text-xs font-semibold text-amber-950">
      {t.demo.label}
      {WRITES.test(path) ? "" : ` ${t.demo.viewOnly}`}
    </div>
  );
}
