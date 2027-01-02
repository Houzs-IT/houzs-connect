"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/*
  The frame of the screens a person meets on a phone: account removal, the chat
  rules, report and block. The forgot password panel and the update card use its icon tile. A bottom sheet on a phone, a centred card of at most
  440px from 640px up. One heading, one line, an icon tile, then the buttons.
*/

const button = "flex min-h-[52px] w-full items-center justify-center rounded-[16px] px-4 py-3 text-center text-[16px] font-semibold disabled:opacity-60";
/** The one main action. `launch-main` keeps its label readable in the dark theme (globals.css). */
export const mainButton = `${button} launch-main bg-[var(--color-accent)] text-white`;
export const dangerButton = `${button} launch-main bg-[var(--color-danger)] text-white`;
/** The second choice under it. */
export const quietButton = `${button} !min-h-11 !text-[15px] text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]`;

const ICONS = {
  trash: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />,
  check: <path d="M4 12.5l5 5L20 6.5" />,
  chat: <path d="M4 5h16v11H9l-5 4z" />,
  flag: <path d="M5 21V4h12l-2 4 2 4H5" />,
  block: <path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM5.7 5.7l12.6 12.6" />,
  user: <path d="M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 21c1-4 4-6 8-6s7 2 8 6" />,
  update: <path d="M20 5v5h-5M4 19v-5h5M19 10a7 7 0 0 0-12-3L4 10M5 14a7 7 0 0 0 12 3l3-3" />,
  shield: <path d="M12 3l8 3v5c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6z" />,
};

export type SheetIcon = keyof typeof ICONS;

export function Glyph({ icon, size = 24 }: { icon: SheetIcon; size?: number }) {
  return (
    <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      {ICONS[icon]}
    </svg>
  );
}

export function IconTile({ icon, danger = false }: { icon: SheetIcon; danger?: boolean }) {
  return (
    <span
      aria-hidden
      className={`mb-4 grid h-14 w-14 shrink-0 place-items-center rounded-[18px] ${danger ? "bg-[var(--color-danger-soft)] text-[var(--color-danger)]" : "bg-[var(--color-accent-soft)] text-[var(--color-accent-ink)]"}`}
    >
      <Glyph icon={icon} />
    </span>
  );
}

export type SheetProps = {
  /** What a screen reader calls the dialog. */
  label: string;
  title: string;
  line?: string;
  icon?: SheetIcon;
  danger?: boolean;
  onClose: () => void;
  children?: React.ReactNode;
};

/** Mount it to open it. Closes on the backdrop and Escape; focus stays inside and returns afterwards. */
export function LaunchSheet(props: SheetProps) {
  const panel = useRef<HTMLDivElement>(null);
  // Read while rendering: an autoFocus inside has already moved focus by the time an effect runs.
  const [before] = useState(() => (typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null)));
  const close = useRef(props.onClose);
  useEffect(() => {
    close.current = props.onClose;
  });

  useEffect(() => {
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault(); // Escape would otherwise also leave the chat (EscToClose)
        close.current();
        return;
      }
      if (e.key !== "Tab" || !panel.current) return;
      const all = [...panel.current.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled), textarea")];
      const first = all[0];
      const last = all[all.length - 1];
      const at = document.activeElement;
      if (e.shiftKey && (at === first || at === panel.current)) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && at === last) {
        e.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      before?.focus?.();
    };
  }, [before]);

  if (typeof document === "undefined") return null;
  return createPortal(<SheetPanel {...props} panelRef={panel} />, document.body);
}

/** What the sheet draws, apart from the portal so it can be rendered on its own. */
export function SheetPanel({ label, title, line, icon, danger, onClose, children, panelRef }: SheetProps & { panelRef?: React.Ref<HTMLDivElement> }) {
  return (
    <div className="fixed inset-0 z-[120] flex items-end justify-center sm:items-center sm:p-6">
      <div className="sheet-fade absolute inset-0 bg-[rgba(11,16,32,0.45)]" onClick={onClose} />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className="scroll-thin relative flex max-h-[92dvh] w-full flex-col overflow-y-auto overscroll-contain rounded-t-[26px] bg-[var(--color-surface)] pb-[max(20px,env(safe-area-inset-bottom))] pl-[max(20px,env(safe-area-inset-left))] pr-[max(20px,env(safe-area-inset-right))] pt-3 text-left shadow-[var(--shadow-modal)] outline-none max-sm:sheet-up sm:max-w-[440px] sm:rounded-[26px] sm:pt-6"
      >
        <span aria-hidden className="mx-auto mb-5 h-1.5 w-10 shrink-0 rounded-full bg-[var(--color-border-strong)] sm:hidden" />
        {icon && <IconTile icon={icon} danger={danger} />}
        <h2 className="break-words text-[22px] font-bold leading-tight text-[var(--color-ink)]">{title}</h2>
        {line && <p aria-live="polite" className="mt-2 text-[15px] leading-normal text-[var(--color-muted)]">{line}</p>}
        {children}
      </div>
    </div>
  );
}
