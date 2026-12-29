// The wiring of the page timer (lib/page-speed.ts) for this app. The App Router
// changes the address only after the new page has arrived, so a move is timed
// from its start until the target is shown and no loading skeleton is left.

import { GIVE_UP_MS, type createPageSpeed } from "./page-speed";

/** The signed-in pages (src/app/(app)). `[id]` stands for any id, so no id is ever sent. */
export const PAGES = [
  "/ai-actions", "/automations", "/automations/[id]", "/broadcast", "/campaigns", "/campaigns/new", "/campaigns/[id]",
  "/contacts", "/dashboard", "/drip-campaigns", "/inbox", "/inbox/[id]", "/internal", "/internal/browse",
  "/internal/search", "/internal/[id]", "/it-support", "/logs", "/logs/activity", "/logs/changes", "/logs/webhooks",
  "/no-access", "/payments", "/settings", "/settings/access", "/settings/ai-connector", "/settings/auto-assign",
  "/settings/auto-replies", "/settings/billing", "/settings/departments", "/settings/developers", "/settings/files",
  "/settings/integrations", "/settings/library", "/settings/notifications", "/settings/numbers", "/settings/profile",
  "/settings/reports",
  "/settings/requests", "/settings/roles", "/settings/security", "/settings/team", "/settings/forms",
  "/settings/forms/[id]", "/settings/templates", "/settings/templates/new", "/settings/templates/[id]",
];

/** A path as its page pattern (/inbox/:id); null for a page that is not measured. */
export function pageOf(path: string): string | null {
  const parts = path.replace(/\/+$/, "").split("/");
  const fits = (page: string) => {
    const want = page.split("/");
    return want.length === parts.length && want.every((w, i) => (w === "[id]" ? parts[i] !== "" : w === parts[i]));
  };
  // A named page wins over an id in the same place (/campaigns/new).
  const page = PAGES.includes(parts.join("/")) ? parts.join("/") : PAGES.find(fits);
  return page ? page.replace("[id]", ":id") : null;
}

export const LOOK_EVERY_MS = 100;

type Move = { from: string; to: string; entry: unknown; since: number; timer: unknown };

export function createMoves(deps: {
  speed: Pick<ReturnType<typeof createPageSpeed>, "openPage" | "renamePage" | "requestStarted" | "showPage">;
  /** The path of the page React is showing. */
  shown: () => string;
  /** Is a loading skeleton still on the page? */
  loading: () => boolean;
  /** The path in the address bar. */
  address: () => string;
  /** history.state: the router writes a new object each time it shows a result. */
  entry: () => unknown;
  /** Milliseconds since the page load started. */
  now: () => number;
  every: (run: () => void, ms: number) => unknown;
  stop: (timer: unknown) => void;
}) {
  let move: Move | null = null;

  const forget = () => {
    if (move) deps.stop(move.timer);
    move = null;
  };

  const drop = () => {
    forget();
    deps.speed.openPage(null);
    deps.speed.showPage(pageOf(deps.shown()));
  };

  const begin = (from: string, to: string, startedAt: number) => {
    forget();
    const page = pageOf(to);
    deps.speed.openPage(page, startedAt);
    if (!page) return;
    const done = deps.speed.requestStarted();
    const mine: Move = { from, to, entry: deps.entry(), since: deps.now(), timer: null };
    move = mine;
    mine.timer = deps.every(() => {
      // The meter has given up on it by now.
      if (deps.now() - mine.since >= GIVE_UP_MS) return forget();
      const at = deps.shown();
      if (at !== mine.to) {
        if (at === mine.from) {
          // Sent straight back to the page it started from: it will never arrive.
          if (deps.address() === at && deps.entry() !== mine.entry) drop();
          return; // not there yet
        }
        mine.to = at; // redirected
        deps.speed.renamePage(pageOf(at));
      }
      if (deps.loading()) return;
      forget();
      done();
    }, LOOK_EVERY_MS);
  };

  return {
    /** The page the browser loaded: timed from the start of the page load. */
    firstLoad(path: string) {
      begin(path, path, 0);
    },
    /** A move inside the app has started. Only the search part changing is not a move. */
    moveTo(path: string, replace = false) {
      if (move?.to === path) return;
      // The page sends the person on while it opens (/settings on a wide screen): the same wait goes on.
      if (replace && move && path !== deps.shown()) {
        const page = pageOf(path);
        deps.speed.renamePage(page);
        if (!page) return forget();
        Object.assign(move, { from: deps.shown(), to: path, entry: deps.entry() });
        return;
      }
      if (path !== deps.shown()) begin(deps.shown(), path, deps.now());
      // Back to the page on screen before the other one arrived.
      else if (move && move.from !== move.to) drop();
    },
    /** The tab was hidden, or the timer is going away. */
    drop,
  };
}
