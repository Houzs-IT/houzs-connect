// What this page knows about the maintenance switch. Started by src/instrumentation-client.ts
// before the app itself, drawn by components/shell/SystemUpgrade.tsx.
//
// The page is never reloaded and nothing under the cover is taken away, so typed text stays.
// For that, every request of this page goes through `fetch` here:
//   - a refusal (header X-System-Upgrade) brings the cover at once;
//   - a page part Next.js asked for and did not get waits until Connect is open. Given the
//     refusal, Next.js would load the whole page again;
//   - a refused press gets its refusal, and is never sent again by itself;
//   - saves under way are counted: the cover waits for them, and for what follows them.

import type { Dates } from "./state";
import { REFUSED_WORDS, TESTER_COOKIE, TESTER_HEADER, UPGRADE_HEADER, UPGRADE_STATUS_PATH, noticeDay } from "./notice";

const ASK_MS = 30_000;
/** A save is often several requests, one after the other. */
const QUIET_MS = 1_500;
/** Past the server's own closing nothing new gets through, so the cover waits no longer. */
const CAP_MS = 10_000;
/** Another server may still answer "open" from memory for a moment after one has refused. */
const OPEN_COUNTS_AFTER_MS = 20_000;
const PRESS_MS = 5_000;
/** How long "open again" stays after the cover has gone. */
const REOPENED_MS = 30_000;
const HOUR_MS = 3_600_000;

export interface ScreenStatus {
  state: "open" | "soon" | "closed";
  /** Grows with every change at the hub. Missing while this server is forced open. */
  changedAt?: number | null;
  startsAt: string | null;
  serverClosesAt: string | null;
  expectedEndAt: string | null;
  note: { en: string } | null;
  planned?: Dates | null;
  cancelled?: Dates | null;
  tester: boolean;
}
export interface ScreenView {
  show: "nothing" | "soon" | "cover" | "testing" | "reopened";
  status: ScreenStatus | null;
  /** A press was refused: the cover says so. */
  refused: boolean;
}

export interface ScreenDeps {
  fetch: typeof fetch;
  origin: string;
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  visible: () => boolean;
}

const NOTHING: ScreenView = { show: "nothing", status: null, refused: false };
/** Counting pages and errors is nobody's save. */
const NOT_A_SAVE = new Set(["/api/page-speed", "/api/screen-errors"]);

/**
 * The line days ahead, or null. `closed` is what this person last pressed OK on: a plan comes back
 * the next day, in its last hour and with new dates; a cancelled one does not.
 */
export function plannedLine(status: ScreenStatus | null, closed: string | null, now: number): { kind: "planned" | "cancelled"; dates: Dates; key: string } | null {
  const kind = status?.planned ? "planned" : "cancelled";
  const dates = status?.planned ?? status?.cancelled;
  if (!dates || status?.state !== "open") return null;
  const left = Date.parse(dates.startsAt) - now;
  if (left <= 0) return null;
  const key = [kind, dates.startsAt, dates.expectedEndAt, kind === "cancelled" ? "" : left <= HOUR_MS ? "last hour" : noticeDay(now)].join("|");
  return key === closed ? null : { kind, dates, key };
}

export function createScreen(deps: ScreenDeps) {
  let view = NOTHING;
  let status: ScreenStatus | null = null;
  /** Server time minus this device's: a phone with a wrong clock closes at the right moment. */
  let skew = 0;
  let refusedAt = -Infinity;
  /** When this page first heard of the change it now shows. */
  let changeHeardAt = -Infinity;
  let pressRefused = false;
  let saving = 0;
  let savedAt = -Infinity;
  let inputAt = -Infinity;
  let reopenedAt = -Infinity;
  let asking: Promise<void> | null = null;
  let wake: unknown = null;
  const listeners = new Set<() => void>();
  let waiting: (() => void)[] = [];

  const at = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);

  /** Draws the state as it is now, and comes back when it changes by time alone. */
  function update(): void {
    const now = deps.now();
    const serverNow = now + skew;
    let show: ScreenView["show"] = "nothing";
    let again = Infinity;
    if (status?.tester && status.state !== "open") show = status.state === "closed" || serverNow >= at(status.startsAt) ? "testing" : "soon";
    else if (status?.state === "closed" || refusedAt > -Infinity) show = "cover";
    else if (status?.state === "soon") {
      const left = at(status.startsAt) - serverNow;
      const quiet = saving ? QUIET_MS : savedAt + QUIET_MS - now;
      if (left > 0) {
        show = "soon";
        again = left;
      } else if (quiet > 0 && view.show !== "cover" && serverNow < at(status.serverClosesAt) + CAP_MS) {
        show = "soon";
        again = Math.min(quiet, 500);
      } else show = "cover";
    }
    if (show === "nothing" && view.show === "cover") reopenedAt = now;
    if (show === "nothing" && now < reopenedAt + REOPENED_MS) {
      show = "reopened";
      again = reopenedAt + REOPENED_MS - now;
    }
    if (wake !== null) deps.clearTimer(wake);
    wake = again === Infinity ? null : deps.setTimer(update, Math.min(again, 60_000) + 20);
    if (show !== "cover") {
      pressRefused = false;
      const go = waiting;
      waiting = [];
      go.forEach((run) => run());
    }
    const refused = show === "cover" && pressRefused;
    if (show === view.show && refused === view.refused && JSON.stringify(status) === JSON.stringify(view.status)) return;
    view = { show, status, refused };
    listeners.forEach((l) => l());
  }

  /** Asks this system's own status address. No answer changes nothing. */
  async function askOnce(pass?: string): Promise<ScreenStatus | null> {
    const askedAt = deps.now();
    try {
      const res = await deps.fetch(UPGRADE_STATUS_PATH, { cache: "no-store", credentials: "same-origin", headers: pass ? { [TESTER_HEADER]: pass } : {} });
      if (!res.ok) return null;
      const said = (await res.json()) as ScreenStatus & { now?: string };
      if (!["open", "soon", "closed"].includes(said.state)) return null;
      if (pass && !said.tester) return said;
      if (said.state === "open" && askedAt < refusedAt + OPEN_COUNTS_AFTER_MS) return said;
      // The same for a server that has not heard of the closing yet: it must not lift the cover of one that has.
      const known = status?.changedAt ?? 0;
      if (said.state === "open" && said.changedAt != null && said.changedAt < known && askedAt < changeHeardAt + OPEN_COUNTS_AFTER_MS) return said;
      if (said.changedAt !== status?.changedAt) changeHeardAt = askedAt;
      if (said.now) skew = at(said.now) - (askedAt + deps.now()) / 2;
      if (said.state === "open" || said.tester) refusedAt = -Infinity;
      const { state, changedAt, startsAt, serverClosesAt, expectedEndAt, note, planned, cancelled, tester } = said;
      status = { state, changedAt, startsAt, serverClosesAt, expectedEndAt, note, planned, cancelled, tester };
      update();
      return said;
    } catch {
      return null;
    }
  }
  const ask = (): Promise<void> => (asking ??= askOnce().then(() => void (asking = null)));

  function onRefusal(press: boolean): void {
    const first = refusedAt === -Infinity;
    refusedAt = deps.now();
    if (press) pressRefused = true;
    if (status?.tester) status = { ...status, tester: false }; // the pass has ended
    update();
    if (first) void ask();
  }

  const reopened = () => new Promise<void>((done) => (view.show === "cover" ? waiting.push(done) : done()));

  const wrapped: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, deps.origin);
    if (url.origin !== deps.origin || url.pathname === UPGRADE_STATUS_PATH) return deps.fetch(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const save = method !== "GET" && method !== "HEAD" && !NOT_A_SAVE.has(url.pathname);
    const press = save && deps.now() - inputAt < PRESS_MS;
    const pagePart = method === "GET" && headers.has("rsc") && !headers.has("next-router-prefetch");
    if (save) saving++;
    try {
      for (;;) {
        const res = await deps.fetch(input, init);
        if (res.headers.get(UPGRADE_HEADER) !== "closed") return res;
        onRefusal(press);
        if (pagePart) {
          await reopened();
          await new Promise<void>((done) => deps.setTimer(done, 500));
          continue;
        }
        // Next.js shows the words of a plain-text refusal; any other kind becomes "an unexpected response".
        if (headers.has("next-action")) return new Response(REFUSED_WORDS, { status: 503, headers: { "content-type": "text/plain", [UPGRADE_HEADER]: "closed" } });
        return res;
      }
    } finally {
      if (save) {
        saving--;
        savedAt = deps.now();
      }
    }
  };

  return {
    fetch: wrapped,
    ask,
    update,
    view: () => view,
    serverNow: () => deps.now() + skew,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Not under the cover: typing a tester code there is no press that was refused. */
    noteInput: () => {
      if (view.show !== "cover") inputAt = deps.now();
    },
    /** Asked on the clock: every 30 seconds while somebody can see the page. */
    tick: () => {
      if (deps.visible()) void ask();
    },
    /** "yes" keeps the pass in a cookie for this browser session; the caller's sign-in is untouched. */
    async tryPass(pass: string, keep: (pass: string) => void): Promise<"yes" | "no" | "no-answer"> {
      if (!/^[\x21-\x7e]{1,200}$/.test(pass)) return "no";
      const said = await askOnce(pass);
      if (!said) return "no-answer";
      if (!said.tester) return said.state === "open" ? "yes" : "no";
      keep(pass);
      return "yes";
    },
  };
}

export type Screen = ReturnType<typeof createScreen>;
let screen: Screen | null = null;

/** Once per page load, before Next.js starts. */
export function startUpgradeScreen(): void {
  if (screen) return;
  const own = window.fetch.bind(window);
  const made = createScreen({
    fetch: own,
    origin: location.origin,
    now: () => Date.now(),
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: (t) => window.clearTimeout(t as number),
    visible: () => !document.hidden,
  });
  screen = made;
  window.fetch = made.fetch;
  for (const kind of ["pointerdown", "keydown"]) window.addEventListener(kind, made.noteInput, { capture: true, passive: true });
  document.addEventListener("visibilitychange", made.tick);
  window.addEventListener("online", made.tick);
  window.setInterval(made.tick, ASK_MS);
  made.tick();
}

export const upgradeView = (): ScreenView => screen?.view() ?? NOTHING;
/** The server's time as this page knows it. */
export const upgradeNow = (): number => screen?.serverNow() ?? Date.now();
export const noUpgradeView = (): ScreenView => NOTHING;
export const watchUpgrade = (listener: () => void): (() => void) => screen?.subscribe(listener) ?? (() => {});
export const tryTesterPass = async (pass: string) =>
  (await screen?.tryPass(pass, (p) => {
    document.cookie = `${TESTER_COOKIE}=${encodeURIComponent(p)}; path=/; samesite=lax${location.protocol === "https:" ? "; secure" : ""}`;
  })) ?? "no-answer";

/** The cover is up: a screen that refreshes itself by the clock leaves it. */
export const screenCovered = (): boolean => screen?.view().show === "cover";
