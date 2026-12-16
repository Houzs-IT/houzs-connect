// The AI Connector page's section card (owner 2026-12-14, one layout for every
// system): title and one-line sub in a header with a bottom border, an optional
// right slot that wraps under the title on a narrow screen, then the body.

export function Section({ title, sub, right, children, testId }: { title: string; sub?: string; right?: React.ReactNode; children?: React.ReactNode; testId?: string }) {
  return (
    <section data-testid={testId} className="overflow-hidden rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)]">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--color-border-subtle)] px-4 py-3.5 sm:px-5">
        <div className="min-w-[200px] flex-1">
          <h2 className="text-[14px] font-semibold text-[var(--color-ink)]">{title}</h2>
          {sub && <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--color-faint)]">{sub}</p>}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

/** One line for an empty section. */
export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-3 text-[13px] text-[var(--color-faint)] sm:px-5">{children}</p>;
}
