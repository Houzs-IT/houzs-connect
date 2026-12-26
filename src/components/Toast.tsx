"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

type Show = (text: string, kind?: "ok" | "error") => void;
const Ctx = createContext<Show | null>(null);

/**
 * One short message at a time, just under the header: the bottom of a phone
 * holds the composer and the tab bar. It never takes a tap, and an error stays
 * longer because it has to be read.
 */
export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [msg, setMsg] = useState<{ id: number; text: string; kind: "ok" | "error" } | null>(null);
  const seq = useRef(0);
  const show = useCallback<Show>((text, kind = "ok") => setMsg({ id: ++seq.current, text, kind }), []);

  useEffect(() => {
    if (!msg) return;
    const id = setTimeout(() => setMsg(null), msg.kind === "error" ? 6000 : 2500);
    return () => clearTimeout(id);
  }, [msg]);

  return (
    <Ctx.Provider value={show}>
      {children}
      {/* Always in the page: a screen reader only speaks changes to a region it already knows. */}
      <div
        aria-live="polite"
        className="pointer-events-none fixed inset-x-4 top-[calc(env(safe-area-inset-top)+68px)] z-[140] flex justify-center"
      >
        {msg && (
          <div
            key={msg.id}
            data-toast={msg.kind}
            className={`toast-in max-w-[420px] rounded-[10px] px-4 py-2.5 text-center text-[13.5px] font-semibold shadow-[var(--shadow-popover)] ${
              msg.kind === "error"
                ? "border border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]"
                : "bg-[var(--color-ink)] text-[var(--color-surface)]"
            }`}
          >
            {msg.text}
          </div>
        )}
      </div>
    </Ctx.Provider>
  );
}

export function useToast(): Show {
  const v = useContext(Ctx);
  if (!v) throw new Error("useToast must be used inside <ToastProvider>");
  return v;
}
