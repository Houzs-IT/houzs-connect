"use client";

import { useEffect } from "react";
import { reportScreenError } from "@/lib/screen-errors-client";

/**
 * A page whose data could not be read (the member, their permissions, the page's
 * own lists). Its own words: the dictionary comes from the layout that failed.
 */
export default function PageError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => reportScreenError(error), [error]);

  return (
    <main className="grid min-h-dvh place-items-center bg-[var(--color-canvas)] p-4">
      <div role="alert" data-testid="page-error" className="w-full max-w-[420px] rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5">
        <h1 className="text-[16px] font-semibold text-[var(--color-ink)]">This page could not be opened just now</h1>
        <p className="mt-1.5 text-[13px] text-[var(--color-muted)]">If you had just pressed a button, check whether it went through before pressing it again.</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-4 h-10 w-full rounded-[8px] bg-[var(--color-accent)] text-[13px] font-semibold text-white"
        >
          Try again
        </button>
        {error.digest && <p className="mt-3 text-[11.5px] text-[var(--color-faint)]">Reference {error.digest}</p>}
      </div>
    </main>
  );
}
