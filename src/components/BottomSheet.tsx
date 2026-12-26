"use client";

import { useEffect, useRef, useState, type TouchEvent } from "react";
import { createPortal } from "react-dom";
import { IconClose } from "@/components/icons";
import { useShell } from "@/components/shell/ShellProvider";

/** How far the sheet's head is pulled down before letting go closes it. */
const CLOSE_AT = 80;

/**
 * A sheet from the bottom of the screen. Mount it to open it. Closes on the
 * backdrop, the close button, Escape, or by pulling its head down. `onBack`
 * turns the head into "back to the previous step".
 */
export function BottomSheet({
  title,
  onClose,
  onBack,
  children,
}: {
  title: string;
  onClose: () => void;
  onBack?: () => void;
  children: React.ReactNode;
}) {
  const { t } = useShell();
  const panel = useRef<HTMLDivElement>(null);
  const startY = useRef<number | null>(null);
  const [pull, setPull] = useState(0);

  // The latest close, so a parent's re-render (the inbox refreshes itself) does not re-run the focus effect.
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault(); // Escape would otherwise also leave the chat (EscToClose)
        close.current();
        return;
      }
      if (e.key !== "Tab" || !panel.current) return;
      // Tab stays inside the sheet.
      const all = [...panel.current.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input:not([type=hidden])")];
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
  }, []);

  const onStart = (e: TouchEvent) => {
    startY.current = e.touches[0].clientY;
  };
  const onMove = (e: TouchEvent) => {
    if (startY.current !== null) setPull(Math.max(0, e.touches[0].clientY - startY.current));
  };
  const onEnd = () => {
    startY.current = null;
    if (pull > CLOSE_AT) onClose();
    else setPull(0);
  };

  return createPortal(
    <div className="fixed inset-0 z-[120]">
      <div className="sheet-fade absolute inset-0 bg-[rgba(11,16,32,0.45)]" onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        style={pull ? { transform: `translateY(${pull}px)`, transition: "none" } : undefined}
        className="sheet-up absolute inset-x-0 bottom-0 mx-auto flex max-h-[85dvh] max-w-[560px] flex-col rounded-t-[18px] bg-[var(--color-surface)] shadow-[var(--shadow-modal)] outline-none transition-transform duration-200"
      >
        <div className="shrink-0 touch-none px-4 pt-2" onTouchStart={onStart} onTouchMove={onMove} onTouchEnd={onEnd} onTouchCancel={onEnd}>
          <div className="mx-auto h-1 w-9 rounded-full bg-[var(--color-border-strong)]" />
          <div className="flex items-center gap-1">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                aria-label={t.service.sheetBack}
                className="-ml-3 grid h-11 w-11 place-items-center rounded-[8px] text-[var(--color-muted)]"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M15 18l-6-6 6-6" />
                </svg>
              </button>
            )}
            <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-[var(--color-ink)]">{title}</span>
            <button
              type="button"
              onClick={onClose}
              aria-label={t.shell.close}
              className="-mr-2 grid h-11 w-11 place-items-center rounded-[8px] text-[var(--color-muted)]"
            >
              <IconClose width={18} height={18} />
            </button>
          </div>
        </div>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[max(16px,env(safe-area-inset-bottom))] pt-1">
          {children}
        </div>
      </div>
    </div>,
    document.body
  );
}
