"use client";

// A reply or note shows in the thread the moment it is sent.
//
// Sending is a server action that hands the message to WhatsApp before it
// answers, so for a second or two nothing used to happen: the text sat in the
// box and the thread did not move. Now the composer adds the message here and
// empties the box at once.
//
// The list is React's optimistic state: it lives exactly as long as the send's
// own action, and React drops it in the same commit that brings in the server's
// render with the real message. So there is nothing to clean up, no moment with
// both or neither on screen, and a send that fails simply takes its bubble away
// (the composer puts the text back in the box).

import { createContext, useContext, useLayoutEffect, useOptimistic, useRef, type ReactNode } from "react";
import { Linkified } from "@/components/Linkified";

export type PendingSend = {
  key: string;
  kind: "reply" | "note";
  body: string;
  /** What a quoted reply shows, as the composer's reply bar had it. */
  quote: { name: string; text: string } | null;
};

const Ctx = createContext<{ pending: PendingSend[]; add: (p: PendingSend) => void }>({ pending: [], add: () => {} });

/** Wraps the thread and the composer of one conversation. */
export function PendingSendsProvider({ children }: { children: ReactNode }) {
  const [pending, add] = useOptimistic<PendingSend[], PendingSend>([], (list, p) => [...list, p]);
  return <Ctx.Provider value={{ pending, add }}>{children}</Ctx.Provider>;
}

/** For the composer: call inside the send's action, before awaiting it. */
export function useAddPendingSend(): (p: PendingSend) => void {
  return useContext(Ctx).add;
}

/** The bubbles, as the last children of the thread's scroll box. Renders nothing when nothing is being sent. */
export function PendingSends({ labels }: { labels: { sending: string; note: string } }) {
  const { pending } = useContext(Ctx);
  const last = useRef<HTMLDivElement>(null);

  // Sending is the agent's own act: show it, even if they had scrolled up.
  useLayoutEffect(() => {
    if (pending.length) last.current?.scrollIntoView({ block: "end" });
  }, [pending.length]);

  return pending.map((p, i) => {
    const ref = i === pending.length - 1 ? last : undefined;
    if (p.kind === "note") {
      return (
        <div key={p.key} ref={ref} aria-busy className="flex justify-center opacity-70">
          <div className="w-full max-w-[72%] rounded-[12px] border border-[rgba(110,77,18,0.3)] bg-[var(--color-warning-soft)] px-3.5 py-2.5 text-[13px] leading-[1.55] text-[var(--color-ink)]">
            <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--color-warning)]">
              {labels.note}
              <span className="ml-auto font-normal normal-case tracking-normal text-[var(--color-faint)]">{labels.sending}</span>
            </div>
            <p className="whitespace-pre-wrap break-words"><Linkified text={p.body} /></p>
          </div>
        </div>
      );
    }
    return (
      <div key={p.key} ref={ref} aria-busy className="flex items-start justify-end gap-1 opacity-70">
        <div className="flex max-w-[78%] flex-col items-end md:max-w-[64%]">
          <div className="rounded-[14px_14px_4px_14px] bg-[var(--color-out)] px-[13px] py-[9px] text-[13.5px] leading-[1.55] text-[var(--color-accent-ink)] shadow-[0_0_0_1px_rgba(30,111,128,0.25),0_1px_2px_rgba(0,0,0,0.05)]">
            {p.quote && (
              <span className="mb-1.5 block min-w-[160px] rounded-[8px] border-l-[3px] border-[var(--color-accent)] bg-[color-mix(in_srgb,var(--color-surface)_60%,transparent)] px-2.5 py-1.5 text-[12px] leading-[1.45]">
                <span className="block font-semibold text-[var(--color-accent-ink)]">{p.quote.name}</span>
                <span className="line-clamp-2 whitespace-pre-wrap text-[var(--color-muted)]">{p.quote.text}</span>
              </span>
            )}
            <p className="whitespace-pre-wrap break-words"><Linkified text={p.body} /></p>
          </div>
          <div className="mt-1 px-1 text-[10.5px] text-[var(--color-faint)]">{labels.sending}</div>
        </div>
      </div>
    );
  });
}
