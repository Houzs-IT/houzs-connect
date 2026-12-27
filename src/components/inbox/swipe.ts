/** Where a row sits while a finger drags it: never right of home, never further left than its buttons. */
export function swipeOffset(dx: number, open: boolean, width: number): number {
  return Math.max(-width, Math.min(0, (open ? -width : 0) + dx));
}

/** Whether the row stays open once the finger lifts: a third of the way towards the other side is enough. */
export function swipeEnd(offset: number, open: boolean, width: number): boolean {
  return open ? offset < -width * (2 / 3) : offset < -width / 3;
}
