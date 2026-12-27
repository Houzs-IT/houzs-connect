// What the Return key does in a message box. On a computer it sends. On a phone
// or tablet keyboard it starts a new line, because there is no Shift+Return
// there and a message sent half-written cannot be taken back; the send button
// sends. While Chinese (or any) characters are still being chosen it does neither.

/** True on a device whose main pointer is a finger: its keyboard is on the screen. */
export const touchKeyboard = (): boolean => window.matchMedia("(hover: none) and (pointer: coarse)").matches;

export function enterSends(
  e: { key: string; shiftKey: boolean; keyCode?: number; nativeEvent: { isComposing?: boolean } },
  touch: boolean
): boolean {
  // Safari reports the confirming Return after composing has ended, as keyCode 229.
  if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return false;
  return !touch;
}
