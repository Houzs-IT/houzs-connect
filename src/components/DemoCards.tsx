/** A stand-in screen for the store review account (lib/store-review.ts): titled cards, nothing to press. */
export function DemoCards({ items }: { items: { name: string; state: string; body: string }[] }) {
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {items.map((c) => (
        <section key={c.name} className="rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[14px] font-semibold text-[var(--color-ink)]">{c.name}</h3>
            <span className="rounded-full bg-[var(--color-pastel-orange)] px-[7px] py-px text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--color-warning)]">{c.state}</span>
          </div>
          <p className="mt-1 text-[12.5px] text-[var(--color-muted)]">{c.body}</p>
        </section>
      ))}
    </div>
  );
}
