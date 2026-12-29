import Link from "next/link";
import type { StepLine } from "@/lib/automation/step-words";
import { fmt, type Dict } from "@/lib/i18n/dict";

/**
 * The flow as a list to read, shown instead of the Builder on phones and small
 * touch iPads (the same cutoff as the `compact` variant): the Builder is a
 * desktop tool. Pure CSS, so there is no flash and it works before any script has
 * loaded. Nothing here changes the flow.
 */
export function FlowSteps({ name, live, when, steps, L }: { name: string; live: boolean; when: string; steps: StepLine[]; L: Dict["autos"] }) {
  const last = steps.length;
  return (
    <div data-testid="flow-steps" className="hidden min-w-0 flex-1 flex-col overflow-y-auto compact:flex">
      <div className="border-b border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3">
        <Link href="/automations" className="flex min-h-11 items-center text-[13px] font-semibold text-[var(--color-accent)]">
          ← {L.stepsBack}
        </Link>
        <div className="flex items-start justify-between gap-3">
          <h1 className="min-w-0 break-words text-[17px] font-semibold text-[var(--color-ink)]">{name}</h1>
          <span
            className={`mt-1 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
              live ? "bg-[var(--color-success-soft)] text-[var(--color-success)]" : "bg-[var(--color-surface-2)] text-[var(--color-muted)]"
            }`}
          >
            {live ? L.live : L.draft}
          </span>
        </div>
        <p className="mt-1 break-words text-[13px] text-[var(--color-muted)]">{fmt(L.runsLine, { when })}</p>
        <p className="mt-2 text-[13px] text-[var(--color-muted)]">{L.stepsReadOnly}</p>
      </div>
      {last === 0 ? (
        <p className="p-4 text-[14px] text-[var(--color-muted)]">{L.stepsNone}</p>
      ) : (
        <section className="p-4">
          <h2 className="mb-3 text-[13px] font-semibold text-[var(--color-ink)]">{L.stepsTitle}</h2>
          <ol className="flex flex-col gap-2.5">
            {steps.map((x) => (
              <li key={x.id} className="flex gap-3 rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-[var(--color-accent-soft)] text-[12px] font-semibold tabular-nums text-[var(--color-accent-ink)]">
                  {x.n}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-semibold text-[var(--color-ink)]">{x.label}</div>
                  <p className="mt-0.5 whitespace-pre-line break-words text-[13px] text-[var(--color-muted)]">{x.text}</p>
                  {x.loose && <p className="mt-1.5 text-[12.5px] text-[var(--color-warning)]">{L.stepsLoose}</p>}
                  <Ways step={x} last={last} L={L} />
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

/** Where the flow goes after a step. The next step in the list needs no words. */
function Ways({ step, last, L }: { step: StepLine; last: number; L: Dict["autos"] }) {
  const cls = "mt-1.5 text-[12.5px] text-[var(--color-ink)]";
  if (step.next.length === 1 && !step.next[0].when) {
    const { to } = step.next[0];
    // A step nothing leads to is already said not to run.
    if (to === null) return step.loose || last === 1 ? null : <p className={cls}>{L.stepsEnd}</p>;
    return to === step.n + 1 ? null : <p className={cls}>{fmt(L.stepsNext, { n: to })}</p>;
  }
  if (step.next.length === 0) return null;
  return (
    <ul className={`${cls} flex flex-col gap-1`}>
      {step.next.map((w, i) => (
        <li key={i} className="break-words">
          {w.to === null ? fmt(L.stepsWhenEnd, { when: w.when }) : fmt(L.stepsWhen, { when: w.when, n: w.to })}
        </li>
      ))}
    </ul>
  );
}
