"use client";

import { useRef, useState, type MouseEvent, type TouchEvent } from "react";
import { swipeEnd, swipeOffset } from "./swipe";

export type SwipeAction = { key: string; label: string; tone: "accent" | "warning"; run: () => void };

const ACTION_W = 84;

/**
 * A row that slides left on a touch screen to show its buttons. Swiping only
 * shows them; a tap on one acts, so a careless swipe changes nothing. One row
 * is open at a time (`open` is the list's), and a tap on the open row closes it
 * instead of opening the chat.
 */
export function SwipeRow({
  actions,
  open,
  onOpen,
  children,
}: {
  actions: SwipeAction[];
  open: boolean;
  onOpen: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const width = actions.length * ACTION_W;
  const [drag, setDrag] = useState<number | null>(null);
  const start = useRef<{ x: number; y: number; axis: "x" | "y" | null } | null>(null);
  const swiped = useRef(false);

  const onTouchStart = (e: TouchEvent) => {
    swiped.current = false;
    start.current = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, axis: null } : null;
  };
  const onTouchMove = (e: TouchEvent) => {
    const from = start.current;
    if (!from) return;
    const dx = e.touches[0].clientX - from.x;
    const dy = e.touches[0].clientY - from.y;
    if (!from.axis) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      from.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
    }
    if (from.axis === "y") return;
    swiped.current = true;
    setDrag(swipeOffset(dx, open, width));
  };
  const onTouchEnd = () => {
    start.current = null;
    if (drag === null) return;
    onOpen(swipeEnd(drag, open, width));
    setDrag(null);
  };
  const onClickCapture = (e: MouseEvent) => {
    if (!swiped.current && !open) return;
    // The tap that ended a swipe, or one on an open row, is not "open this chat".
    e.preventDefault();
    e.stopPropagation();
    if (!swiped.current) onOpen(false);
    swiped.current = false;
  };

  const x = drag ?? (open ? -width : 0);
  return (
    <div className="relative overflow-hidden">
      {(x !== 0 || open) && (
        <div className="absolute inset-y-0 right-0 flex" style={{ width }}>
          {actions.map((a) => (
            <button
              key={a.key}
              type="button"
              onClick={() => {
                onOpen(false);
                a.run();
              }}
              style={{ width: ACTION_W }}
              className={`px-1 text-center text-[13px] font-semibold leading-tight text-white ${
                a.tone === "accent" ? "bg-[var(--color-accent)]" : "bg-[var(--color-brand)]"
              }`}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
      <div
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        onClickCapture={onClickCapture}
        // Up and down stays the browser's (scrolling the list); sideways is ours.
        // Its own background: some rows are tinted see-through, over the buttons.
        style={{ transform: x ? `translateX(${x}px)` : undefined, touchAction: "pan-y" }}
        className={`relative bg-[var(--color-surface)] ${drag === null ? "transition-transform duration-200" : ""}`}
      >
        {children}
      </div>
    </div>
  );
}
