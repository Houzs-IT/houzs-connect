"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useShell } from "@/components/shell/ShellProvider";

/**
 * A link to one automation. Its page is the Builder on a computer and, on a phone
 * or a small touch iPad (the `compact` variant in globals.css), the flow's steps
 * as a list to read; without a text of its own the link says which.
 */
export function OpenBuilderLink({ id, className, children }: { id: string; className?: string; children?: ReactNode }) {
  const L = useShell().t.autos;
  return (
    <Link href={`/automations/${id}`} className={className}>
      {children ?? (
        <>
          <span className="compact:hidden">{L.open}</span>
          <span className="hidden compact:inline">{L.seeSteps}</span>
        </>
      )}
    </Link>
  );
}
