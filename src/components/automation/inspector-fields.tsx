// The small pieces every step's panel in the builder is made of.

export const inputCls =
  "w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-2.5 py-1.5 text-[12.5px] outline-none focus:border-[var(--color-accent)]";

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-3.5">
      <label className="mb-1.5 block text-[12px] font-semibold text-[var(--color-ink)]">{label}</label>
      {children}
    </div>
  );
}

export function Note({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-2 rounded-lg bg-[var(--color-surface-2)] px-2.5 py-2 text-[11px] leading-snug text-[var(--color-faint)]">
      {children}
    </p>
  );
}
