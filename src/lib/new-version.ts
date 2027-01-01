// When a newer build is live, this page takes it only while nothing can be lost.
// UpdateBanner feeds it what the person is doing; the pollers ask it before
// router.refresh(), because Next.js answers a refresh that finds another build
// with a full page load, and everything held in memory goes with it.

import { BUILD_ID } from "@/lib/build-id";

export const CHECK_MS = 60_000;
/** Hidden this long, then back: a moment to take the new version. */
export const AWAY_MS = 2 * 60_000;
/** Untouched this long: a moment to take the new version. */
export const IDLE_MS = 10 * 60_000;
/** A page younger than this is not reloaded by itself at a moment above. */
export const MIN_AGE_MS = 2 * 60 * 60_000;
/** The pollers (inbox, team chat, dashboard) stand still on a newer build, so for them this age is enough... */
export const POLL_MIN_AGE_MS = 10 * 60_000;
/** ...once nothing was touched, typed, scrolled or saved for this long. */
export const POLL_QUIET_MS = 30_000;
export const LATER_MS = 30 * 60_000;
export const SAVE_SETTLE_MS = 10_000;
/** After a page change or a return, how long to wait for the page to settle. */
export const ARRIVE_MS = 15_000;
/** A request that writes, started this soon after a touch or key, counts as the person's save. */
const GESTURE_MS = 5_000;
const TRIED_KEY = "hc.version.tried";

const NOT_TYPED = ["button", "submit", "reset", "image", "checkbox", "radio", "file", "hidden"];
type Field = HTMLInputElement;

/** Would a reload now lose something on this page? Any doubt is a yes. */
export function pageBusy(doc: Document, touched: Set<Element>, picking: Set<Element>, before: WeakMap<Element, string>): boolean {
  // Screens mark what they hold in memory only: picked files, a recording, unsaved steps.
  if (doc.querySelector("[data-busy]")) return true;
  for (const d of doc.querySelectorAll('[role="dialog"], dialog[open]')) {
    // A dialog that CSS does not display (a phone slide-over on a wide screen) is not open.
    if (!d.closest('[aria-hidden="true"], [inert]') && d.getClientRects().length) return true;
  }
  const at = doc.activeElement as (Field & { isContentEditable?: boolean }) | null;
  if (at && (at.isContentEditable || /^(TEXTAREA|SELECT)$/.test(at.tagName) || (at.tagName === "INPUT" && !NOT_TYPED.includes(at.type)))) return true;
  for (const set of [touched, picking]) for (const el of set) if (!el.isConnected) set.delete(el);
  if (picking.size) return true; // the file or camera picker is open
  for (const el of touched) {
    const f = el as Field;
    if (f.tagName === "SELECT" || f.type === "checkbox" || f.type === "radio") return true;
    if (f.type === "file") {
      if (f.files?.length) return true;
    } else if (typeof f.value === "string") {
      if (f.value !== "") return true;
      // Emptied. A controlled React field keeps defaultValue equal to value, so a saved value rubbed out
      // shows only against what the field held at first focus. A data-kept box loses nothing when empty.
      if (f.dataset?.kept === undefined && (f.defaultValue !== "" || before.get(f))) return true;
    } else if (f.textContent) return true;
  }
  return false;
}

/** A box marked data-scroll-hold that was scrolled away from where it opens: a reload would jump it back. */
export function scrolledAway(doc: Document): boolean {
  // A column-reverse box opens at 0 and scrolls negative, so the distance either way counts.
  return Array.from(doc.querySelectorAll("[data-scroll-hold]")).some((el) => Math.abs(el.scrollTop) >= 48);
}

/** Counts requests that write (server actions, uploads), so none is cut short. */
export function createSaves(now: () => number) {
  let inFlight = 0;
  let gestureAt = -Infinity;
  let savedAt = -Infinity;
  return {
    gesture: () => void (gestureAt = now()),
    savedAt: () => savedAt,
    busy: () => inFlight > 0 || now() - savedAt < SAVE_SETTLE_MS,
    wrap(send: typeof fetch): typeof fetch {
      return (input, init) => {
        const method = (init?.method ?? (input as Request).method ?? "GET").toUpperCase();
        if (method === "GET" || method === "HEAD") return send(input, init);
        // The once-a-minute background calls are waited for, but are not the person's save.
        const theirs = now() - gestureAt < GESTURE_MS;
        inFlight++;
        return send(input, init).finally(() => {
          inFlight--;
          if (theirs) savedAt = now();
        });
      };
    },
  };
}

export type UpdateState = { newer: string | null; held: boolean };
const NOTHING: UpdateState = { newer: null, held: false };

export function createUpdater(env: {
  /** The build this page was loaded with. */
  mine: string;
  /** The server's build, or null when it cannot be read. */
  fetchBuild: () => Promise<string | null>;
  now: () => number;
  /** How long ago this page was loaded. */
  age: () => number;
  hidden: () => boolean;
  busy: () => boolean;
  savedAt: () => number;
  storage: () => Pick<Storage, "getItem" | "setItem">;
  reload: () => void;
}) {
  let state = NOTHING;
  const listeners = new Set<() => void>();
  const set = (next: Partial<UpdateState>) => {
    const s = { ...state, ...next };
    if (s.newer === state.newer && s.held === state.held) return;
    state = s;
    for (const l of listeners) l();
  };
  let activeAt = env.now();
  let hiddenAt: number | null = null;
  let arrivingUntil = 0;
  let reloading = false;
  /** Something was done on this screen (not just scrolled or navigated): only leaving it clears this. */
  let acted = false;

  async function check() {
    if (env.mine === "dev") return null;
    const id = await env.fetchBuild().catch(() => null);
    if (id && id !== "dev") set(id === env.mine ? NOTHING : { newer: id });
    return state.newer;
  }

  /** Take the newer version now, if every rule allows it. */
  function apply(minAge = MIN_AGE_MS, touched = acted) {
    const newer = state.newer;
    if (reloading) return true;
    if (!newer || env.hidden() || env.age() < minAge || touched || env.busy()) return false;
    try {
      const storage = env.storage();
      // One try for each version: a page still old afterwards only shows the bar.
      if (storage.getItem(TRIED_KEY) === newer) return false;
      storage.setItem(TRIED_KEY, newer);
      if (storage.getItem(TRIED_KEY) !== newer) return false;
    } catch {
      return false; // nowhere to remember the try, so never by itself
    }
    reloading = true;
    env.reload();
    return true;
  }

  const lastActive = () => Math.max(activeAt, env.savedAt());

  return {
    check,
    apply,
    acted: () => acted,
    touch() {
      acted = true;
    },
    state: () => state,
    /** The server no longer knows one of this page's actions: bring up the bar, which cannot be put off. */
    async stale() {
      if (await check()) set({ held: true });
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    /**
     * For the pollers. With a newer build a refresh reloads the page, so it happens only as apply() allows.
     * keepsNothing: every choice on the screen is in its address, so a touch does not leave it standing still.
     */
    async poll(refresh: () => void, keepsNothing = false) {
      if (!(await check())) return refresh();
      if (env.now() - lastActive() >= POLL_QUIET_MS && apply(POLL_MIN_AGE_MS, !keepsNothing && acted)) return;
      // Skipped: the bar says so, and cannot be put off.
      set({ held: true });
    },
    active() {
      activeAt = env.now();
      arrivingUntil = 0;
    },
    hide() {
      hiddenAt = env.now();
    },
    show() {
      if (hiddenAt !== null && env.now() - hiddenAt >= AWAY_MS) arrivingUntil = env.now() + ARRIVE_MS;
      hiddenAt = null;
    },
    /** Another page was opened: whatever was skipped on the last one is moot. */
    moved() {
      acted = false;
      arrivingUntil = env.now() + ARRIVE_MS;
      set({ held: false });
    },
    /** Called every second: is this one of the moments, and may it happen? */
    tick() {
      if (!state.newer) return;
      const now = env.now();
      if (now < arrivingUntil || now - lastActive() >= IDLE_MS) apply();
    },
  };
}

async function fetchBuild(): Promise<string | null> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 4_000);
  try {
    const res = await fetch(`/api/version?_=${Date.now()}`, { cache: "no-store", signal: stop.signal });
    if (!res.ok) return null;
    return ((await res.json()) as { buildId?: string }).buildId ?? null;
  } finally {
    clearTimeout(timer);
  }
}

const saves = createSaves(() => Date.now());
const touched = new Set<Element>();
const picking = new Set<Element>();
const before = new WeakMap<Element, string>();

/** Something could be lost. Refresh now asks on this; a screen that was merely touched is not asked about. */
export const busyNow = () => saves.busy() || pageBusy(document, touched, picking, before);

export const updater = createUpdater({
  mine: BUILD_ID,
  fetchBuild,
  now: () => Date.now(),
  age: () => Date.now() - performance.timeOrigin,
  hidden: () => document.hidden,
  // data-hold: on screen and gone after a reload, but nothing to ask about (older chats loaded, older messages being read).
  busy: () => busyNow() || !!document.querySelector("[data-hold]") || scrolledAway(document),
  savedAt: saves.savedAt,
  storage: () => sessionStorage,
  reload: () => window.location.reload(),
});

/** Listen to what the person is doing. Returns the undo. */
export function watchPage(): () => void {
  const off = new AbortController();
  const opts = { capture: true, passive: true, signal: off.signal };
  const isFile = (t: EventTarget | null): t is HTMLInputElement => t instanceof HTMLInputElement && t.type === "file";
  const inLink = (t: EventTarget | null) => t instanceof Element && !!t.closest("a[href]");
  const act = (e: Event) => {
    // The update bar and its question are not the screen.
    if (inLink(e.target) || (e.target instanceof Element && e.target.closest("[data-update-bar]"))) return;
    if (!document.querySelector("[data-update-ask]")) updater.touch();
  };
  const gesture = () => {
    // The page is being touched, so no picker is open (iOS before 16.4 sends no cancel).
    picking.clear();
    saves.gesture();
    updater.active();
  };
  const changed = (e: Event) => {
    if (e.target instanceof Element) {
      picking.delete(e.target);
      touched.add(e.target);
    }
    updater.touch();
    updater.active();
  };
  for (const type of ["pointerdown", "keydown", "touchstart"]) document.addEventListener(type, gesture, opts);
  for (const type of ["wheel", "scroll"]) document.addEventListener(type, () => updater.active(), opts);
  document.addEventListener("input", changed, opts);
  document.addEventListener("change", changed, opts);
  document.addEventListener(
    "click",
    (e) => {
      act(e);
      if (isFile(e.target)) picking.add(e.target);
    },
    opts,
  );
  for (const type of ["paste", "drop"]) document.addEventListener(type, act, opts);
  document.addEventListener(
    "keydown",
    (e) => {
      const at = e.target as Field & { isContentEditable?: boolean };
      // A key in a field, or Enter anywhere but on a link (a pick from a list opened by keyboard).
      if (at.isContentEditable || /^(TEXTAREA|SELECT)$/.test(at.tagName) || (at.tagName === "INPUT" && !NOT_TYPED.includes(at.type)) || (e as KeyboardEvent).key === "Enter") act(e);
    },
    opts,
  );
  document.addEventListener(
    "focusin",
    (e) => {
      const f = e.target as Field;
      if (typeof f.value === "string" && !before.has(f)) before.set(f, f.value);
    },
    opts,
  );
  document.addEventListener("cancel", (e) => void (isFile(e.target) && picking.delete(e.target)), opts);
  document.addEventListener("visibilitychange", () => (document.hidden ? updater.hide() : updater.show()), opts);

  const plain = window.fetch;
  const counted = saves.wrap((input, init) => plain.call(window, input, init));
  window.fetch = counted;
  return () => {
    off.abort();
    if (window.fetch === counted) window.fetch = plain;
  };
}
