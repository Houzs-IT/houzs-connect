// Typed reply, note and team-chat text, kept in this tab so that a reload or a
// move to another chat does not lose it. Cleared when sent (the box empties), at
// sign-out (the sign-in page clears them all) and when another person signs in.

import { useCallback, useSyncExternalStore } from "react";

const PREFIX = "hc.draft.";
/** The copy the screen reads; the only one when storage is refused. */
const held = new Map<string, string>();
const listeners = new Set<() => void>();
const tell = () => {
  for (const l of listeners) l();
};

export function readDraft(key: string): string {
  let v = held.get(key);
  if (v === undefined) {
    try {
      v = sessionStorage.getItem(PREFIX + key) ?? "";
    } catch {
      v = "";
    }
    held.set(key, v);
  }
  return v;
}

export function writeDraft(key: string, next: string | ((now: string) => string)) {
  const v = typeof next === "function" ? next(readDraft(key)) : next;
  held.set(key, v);
  try {
    if (v) sessionStorage.setItem(PREFIX + key, v);
    else sessionStorage.removeItem(PREFIX + key);
  } catch {}
  tell();
}

export function clearDrafts() {
  held.clear();
  try {
    for (const k of Object.keys(sessionStorage)) if (k.startsWith(PREFIX)) sessionStorage.removeItem(k);
  } catch {}
  tell();
}

/** Kept text belongs to one person: whoever else is signed in to this tab gets none of it. */
export function claimDrafts(who: string) {
  const owner = who.toLowerCase();
  try {
    const was = sessionStorage.getItem(`${PREFIX}owner`);
    if (was && was !== owner) clearDrafts();
    sessionStorage.setItem(`${PREFIX}owner`, owner);
  } catch {}
}

/** Reply or note is remembered only while the box holds text, so a sent note does not leave the chat in note mode. */
export function forgetMode(textKey: string, modeKey: string) {
  if (!readDraft(textKey)) writeDraft(modeKey, "");
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function useDraft(key: string) {
  const value = useSyncExternalStore(subscribe, () => readDraft(key), () => "");
  const set = useCallback((next: string | ((now: string) => string)) => writeDraft(key, next), [key]);
  return [value, set] as const;
}
